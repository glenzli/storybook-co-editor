import { invoke } from '@tauri-apps/api/core';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { localizeAppError } from '../../i18n';
import { resolveProjectLanguageState } from '../../project/languages';
import type { ProjectState } from '../../project/model';
import {
  isStudioAttachments, isStudioGeneratedImageFilename, isStudioImageFilename, isStudioSceneText,
  type StudioAction, type StudioContext, type StudioDockProps, type StudioPageContext,
} from '../../storyboard/contract';
import type { StudioModelSelection } from './studioModels';
import { storyIllustrationReferences, type IllustrationRequest } from './studioRequests';
import { buildStoryPages, layoutStoryPageText } from '../../utils/storyPageRenderer';

type JobStatus = 'queued' | 'drawing' | 'applying' | 'review' | 'applied' | 'kept' | 'failed';
const SERVICE_ERRORS = new Set([
  'CODEX_LOGIN_REQUIRED', 'CODEX_ISOLATION_UNAVAILABLE', 'CODEX_MODEL_INVALID', 'CODEX_MODELS_UNAVAILABLE',
  'CODEX_NOT_FOUND', 'CODEX_TOOL_BLOCKED', 'CODEX_IMAGE_PERMISSION_REQUIRED', 'CODEX_IMAGE_OUTPUT_MISSING',
]);

export interface IllustrationJob {
  id: string;
  workspaceId: string;
  language: string;
  page: StudioPageContext;
  original?: string;
  instructions: string;
  review?: boolean;
  originRequestId?: string;
  decisionRevision?: string;
  attachments?: string[];
  variant: number;
  selection?: StudioModelSelection;
  plannedScene?: string;
  refinement?: { scene: string; candidateImage?: string; preparedScene?: string };
  status: JobStatus;
  startedAt?: number;
  candidate?: string;
  proposedScene?: string;
  appearance?: string;
  stale?: boolean;
  error?: string;
}

interface IllustrationCandidate {
  candidate: string;
  proposedScene?: string;
}

interface IllustrationSnapshot {
  project: ProjectState;
  context: StudioContext;
}

type IllustrationEditor = Pick<StudioDockProps, 'context' | 'project' | 'apply' | 'enabled'>
  & Partial<Pick<StudioDockProps, 'getProjectSnapshot'>>;

interface RunningJob {
  id: string;
  requestId: string;
  cancelled: boolean;
  sent: boolean;
  phase: 'drawing' | 'applying';
}

function readStudioContext(props: Pick<StudioDockProps, 'context'>) {
  try {
    return props.context();
  } catch {
    return null;
  }
}

function captureJob(
  project: ProjectState, context: StudioContext, request: IllustrationRequest, selection: StudioModelSelection,
): Omit<IllustrationJob, 'variant'> | null {
  const page = context.pages.find(candidate => candidate.id === request.pageId);
  if (!page || (request.attachments !== undefined && !isStudioAttachments(request.attachments))) return null;
  const original = project.visible_images[page.index];
  if (page.hasImage && !isStudioImageFilename(original)) return null;
  return {
    id: crypto.randomUUID(),
    workspaceId: context.workspaceId,
    language: context.language,
    page,
    original: page.hasImage ? original : undefined,
    instructions: request.instructions,
    review: request.review,
    originRequestId: request.originRequestId,
    ...(request.attachments?.length && { attachments: [...request.attachments] }),
    plannedScene: request.proposedScene,
    selection: selection.model ? { ...selection } : undefined,
    status: 'queued',
  };
}

function illustrationAppearance(job: Pick<IllustrationJob, 'original' | 'attachments'>, snapshot: IllustrationSnapshot, pageIndex: number) {
  const { context, project } = snapshot;
  const { references, characters } = storyIllustrationReferences(project, pageIndex, job.original);
  return JSON.stringify([context.style, references, characters, context.canvasWidth, context.canvasHeight, job.attachments ?? []]);
}

function illustrationTargetMatches(job: IllustrationJob, snapshot: IllustrationSnapshot) {
  const { context, project } = snapshot;
  const page = context.pages.find(candidate => candidate.id === job.page.id);
  if (context.workspaceId !== job.workspaceId || context.language !== job.language || !page) {
    return false;
  }
  const image = page.hasImage ? project.visible_images[page.index] : undefined;
  return image === job.original && page.role === job.page.role && page.isBackCover === job.page.isBackCover
    && page.scene === job.page.scene && page.text === job.page.text
    && (!job.appearance || job.appearance === illustrationAppearance(job, snapshot, page.index));
}

function matchingLiveContext(job: IllustrationJob, live: IllustrationEditor) {
  const context = readStudioContext(live);
  const project = live.getProjectSnapshot ? live.getProjectSnapshot() : context && { workspace_id: context.workspaceId, state: live.project };
  if (!context || project?.workspace_id !== context.workspaceId || context.lastModified !== project.state.last_modified) return null;
  return illustrationTargetMatches(job, { project: project.state, context }) ? context : null;
}

function findCapturedReviewCandidate(jobs: IllustrationJob[], base: IllustrationJob) {
  const source = jobs.find(item => item.id === base.id && item.status === 'review' && item.page.id === base.page.id
    && item.workspaceId === base.workspaceId && item.language === base.language && item.variant === base.variant);
  return source?.candidate && source.candidate === base.candidate && source.proposedScene === base.proposedScene
    ? source : undefined;
}

function findReviewCandidate(jobs: IllustrationJob[], base: IllustrationJob, snapshot: IllustrationSnapshot) {
  const source = findCapturedReviewCandidate(jobs, base);
  return source && illustrationTargetMatches(source, snapshot) ? source : undefined;
}

const isWorking = (job: IllustrationJob) => job.status === 'queued' || job.status === 'drawing' || job.status === 'applying';

export function requiresStudioIllustrationReview(job: Pick<IllustrationJob, 'review' | 'original' | 'refinement'>): boolean {
  return job.review === true || Boolean(job.refinement || job.original);
}

function pageTextReadingRegions(project: ProjectState, language: string, pageIndex: number) {
  if (typeof document === 'undefined') return [];
  try {
    const page = buildStoryPages(resolveProjectLanguageState(project, language))[pageIndex];
    if (!page?.textLayers.length || !(page.width > 0) || !(page.height > 0)) return [];
    const ctx = document.createElement('canvas').getContext('2d');
    if (!ctx) return [];
    return layoutStoryPageText(ctx, page).flatMap(({ id, sourceText, bounds }) => {
      if (!sourceText.trim()) return [];
      const left = Math.max(0, bounds.x / page.width);
      const top = Math.max(0, bounds.y / page.height);
      const right = Math.min(1, (bounds.x + bounds.width) / page.width);
      const bottom = Math.min(1, (bounds.y + bounds.height) / page.height);
      if (![left, top, right, bottom].every(Number.isFinite) || right <= left || bottom <= top) return [];
      return [{ layer: id, x: left, y: top, width: right - left, height: bottom - top }];
    });
  } catch {
    // Illustration generation still works when a layout-measurement canvas is unavailable.
    return [];
  }
}

export async function drawStudioIllustration(
  job: IllustrationJob & { selection: StudioModelSelection }, snapshot: IllustrationSnapshot,
  pageIndex: number, requestId: string, invalidReply: string,
): Promise<IllustrationCandidate> {
  const { project, context } = snapshot;
  const textRegions = pageTextReadingRegions(project, job.language, pageIndex);
  const params = {
    workspaceId: job.workspaceId,
    requestId,
    ...job.selection,
    language: job.language,
    width: context.canvasWidth,
    height: context.canvasHeight,
    ...storyIllustrationReferences(project, pageIndex, job.original),
    ...(job.attachments?.length && { attachments: [...job.attachments] }),
    ...(textRegions.length && { textRegions }),
  };
  if (job.refinement) {
    const { scene, candidateImage, preparedScene } = job.refinement;
    const expectedScene = preparedScene ?? (job.instructions ? undefined : scene);
    const image = await invoke<{ filename: string; scene: string }>('storyboard_refine_page', {
      request: {
        ...params,
        scene,
        caption: job.page.text,
        style: context.style,
        feedback: job.instructions,
        sourceImage: candidateImage ? undefined : job.original,
        candidateImage,
        ...(preparedScene !== undefined ? { preparedScene } : {}),
      },
    });
    if (!isStudioImageFilename(image?.filename) || !isStudioSceneText(image.scene)
      || (expectedScene !== undefined && image.scene !== expectedScene)) {
      throw new Error(invalidReply);
    }
    return { candidate: image.filename, proposedScene: image.scene };
  }
  const scene = job.plannedScene ?? job.page.scene;
  const instructions = [
    context.style && `Art direction:\n${context.style}`,
    job.page.isBackCover ? 'Page role: back cover (configured final page).' : job.page.role === 'title' && 'Page role: title page (front matter).',
    scene && `Scene:\n${scene}`,
    job.page.text && `Page caption for context only. Do not letter it into the illustration:\n${job.page.text}`,
    job.instructions || 'Illustrate this picture-book page.',
  ].filter(Boolean).join('\n\n');
  const image = await invoke<{ filename: string }>('storyboard_illustrate', { ...params, instructions, sourceImage: job.original });
  if (!isStudioImageFilename(image?.filename)) throw new Error(invalidReply);
  return { candidate: image.filename, proposedScene: job.plannedScene };
}

export async function promoteStudioIllustration(
  job: IllustrationJob, { candidate, proposedScene }: IllustrationCandidate,
  getProps: () => IllustrationEditor, mayApply: (live: IllustrationEditor) => boolean, staleMessage: string,
) {
  if (!matchingLiveContext(job, getProps())) throw new Error(staleMessage);
  const filename = await invoke<string>('storyboard_promote', { workspaceId: job.workspaceId, filename: candidate });
  if (filename !== candidate) throw new Error('CODEX_IMAGE_VARIANT_INVALID');
  const live = getProps();
  const context = mayApply(live) ? matchingLiveContext(job, live) : null;
  if (!context) throw new Error(staleMessage);
  const actions: StudioAction[] = [];
  if (proposedScene !== undefined) actions.push({ type: 'edit', pageId: job.page.id, scene: proposedScene });
  actions.push({ type: 'artwork', pageId: job.page.id, filename });
  live.apply(actions, context.lastModified);
}

export function useIllustrationQueue(
  getProps: () => StudioDockProps, selection: StudioModelSelection, connected: boolean, snapshot: IllustrationSnapshot,
) {
  const { t } = useTranslation();
  const [jobs, setJobs] = useState<IllustrationJob[]>([]);
  const liveJobs = useRef<IllustrationJob[]>([]);
  const jobOutcomes = useRef(new Map<string, IllustrationJob>());
  const [paused, setPaused] = useState(false);
  const [pausedForService, setPausedForService] = useState(false);
  const [notice, setNotice] = useState('');
  const inflight = useRef<RunningJob | null>(null);
  const promoting = useRef(new Set<string>());
  const variants = useRef(new Map<string, number>());
  const mounted = useRef(false);

  const replaceJobs = useCallback((next: IllustrationJob[]) => {
    const retained = new Set(next.map(job => job.id));
    for (const job of liveJobs.current) {
      if (job.originRequestId && !retained.has(job.id) && job.status !== 'applied' && job.status !== 'kept') {
        jobOutcomes.current.set(job.originRequestId, { ...job, status: 'kept', decisionRevision: getProps().getProjectSnapshot()?.state.last_modified });
      }
    }
    for (const job of next) {
      if (job.originRequestId) jobOutcomes.current.set(job.originRequestId, job);
    }
    if (jobOutcomes.current.size > 64) {
      const oldest = jobOutcomes.current.keys().next().value;
      if (oldest !== undefined) jobOutcomes.current.delete(oldest);
    }
    liveJobs.current = next;
    setJobs(next);
  }, [getProps]);

  const updateJob = useCallback((jobId: string, updates: Partial<IllustrationJob>, expected?: JobStatus) => {
    replaceJobs(liveJobs.current.map(job => job.id === jobId && (!expected || job.status === expected) ? { ...job, ...updates } : job));
  }, [replaceJobs]);

  const assignVariant = useCallback((job: Omit<IllustrationJob, 'variant'>): IllustrationJob => {
    const key = JSON.stringify([job.workspaceId, job.page.id, job.language]);
    const variant = (variants.current.get(key) ?? 0) + 1;
    variants.current.set(key, variant);
    return { ...job, variant };
  }, []);

  const enqueue = useCallback((actions: IllustrationRequest[], selection: StudioModelSelection) => {
    const live = getProps();
    setNotice('');
    if (!live.enabled || !live.available || !selection.model) {
      setNotice(t('studio.unavailableQueue'));
      return 0;
    }
    if (actions.some(action => action.candidateId)) {
      setNotice(t('studio.feedbackCandidateUnavailable'));
      return 0;
    }
    const context = readStudioContext(live);
    const project = live.getProjectSnapshot();
    const additions = context && project?.workspace_id === context.workspaceId && project.state.last_modified === context.lastModified
      ? actions.map(action => captureJob(project.state, context, action, selection)).filter(job => job !== null) : [];
    if (additions.length === 0) {
      if (actions.length > 0) setNotice(t('studio.discardedImage'));
      return 0;
    }
    const outstanding = liveJobs.current.filter(job => job.status !== 'applied' && job.status !== 'kept');
    // A page's illustration is shared across content languages.
    const activePages = new Set(outstanding.filter(job => job.status !== 'failed').map(job => job.page.id));
    const next = additions.filter(job => {
      if (activePages.has(job.page.id)) return false;
      activePages.add(job.page.id);
      return true;
    });
    if (!next.length) {
      setNotice(t('studio.alreadyQueued'));
      return 0;
    }
    replaceJobs([...outstanding.filter(job => job.status !== 'failed'
      || !next.some(newJob => newJob.page.id === job.page.id)), ...next.map(assignVariant)]);
    return next.length;
  }, [assignVariant, getProps, replaceJobs, t]);

  const isReviewCandidate = useCallback((base: IllustrationJob) => {
    const live = getProps();
    const context = readStudioContext(live);
    const project = live.getProjectSnapshot();
    return Boolean(context && project?.workspace_id === context.workspaceId && context.lastModified === project.state.last_modified
      && findReviewCandidate(liveJobs.current, base, { project: project.state, context }));
  }, [getProps]);

  const refine = useCallback((pageId: string, feedback: string, base?: IllustrationJob, preparedScene?: string, attachments?: string[],
    options?: { originRequestId?: string; selection?: StudioModelSelection; capturedBasis?: boolean }) => {
    const live = getProps();
    const chosen = options?.selection ?? selection;
    setNotice('');
    if (!live.enabled || !live.available || !chosen.model) {
      setNotice(t('studio.unavailableQueue'));
      return false;
    }
    const context = readStudioContext(live);
    const project = live.getProjectSnapshot();
    const job = context && project?.workspace_id === context.workspaceId && captureJob(project.state, context, { type: 'illustrate', pageId, instructions: feedback.trim(), attachments,
      originRequestId: options?.originRequestId }, chosen);
    if (!job || !context || !project || context.lastModified !== project.state.last_modified) {
      setNotice(t('studio.discardedImage'));
      return false;
    }
    if (preparedScene !== undefined && (!isStudioSceneText(preparedScene) || !preparedScene.trim())) {
      setNotice(t('studio.invalidReply'));
      return false;
    }
    const retained = liveJobs.current;
    if (retained.some(item => item.page.id === pageId && isWorking(item))) {
      setNotice(t('studio.alreadyQueued'));
      return false;
    }
    const snapshot = { project: project.state, context };
    // A common tool transaction can update a caption or formatting immediately before staging the
    // already verified candidate. Its artwork and committed scene must still be the captured ones.
    const source = base?.page.id === pageId ? options?.capturedBasis && base.original === job.original && base.page.scene === job.page.scene
      ? findCapturedReviewCandidate(retained, base) : findReviewCandidate(retained, base, snapshot) : undefined;
    if (base && !source) {
      setNotice(t('studio.staleImage'));
      return false;
    }
    replaceJobs([...retained.filter(item => item.page.id !== pageId || item.status !== 'failed'), assignVariant({
      ...job,
      appearance: illustrationAppearance(job, snapshot, job.page.index),
      refinement: { scene: source?.proposedScene ?? job.page.scene, candidateImage: source?.candidate, preparedScene },
    })]);
    return true;
  }, [assignVariant, getProps, replaceJobs, selection, t]);

  const getReviewCandidate = useCallback((pageId: string, id: string) => {
    const live = getProps();
    const context = readStudioContext(live);
    const project = live.getProjectSnapshot();
    const base = liveJobs.current.find(job => job.id === id && job.page.id === pageId && job.status === 'review');
    if (!context || project?.workspace_id !== context.workspaceId || !base || !isStudioGeneratedImageFilename(base.candidate)
        || context.lastModified !== project.state.last_modified) return undefined;
    return findReviewCandidate(liveJobs.current, base, { project: project.state, context });
  }, [getProps]);

  const prepareRequests = useCallback((actions: IllustrationRequest[], chosen: StudioModelSelection): (() => number) | null => {
    if (!actions.length) return () => 0;
    if (actions.length !== 1) return null;
    const request = actions[0];
    const live = getProps();
    const context = readStudioContext(live);
    const project = live.getProjectSnapshot();
    if (!live.enabled || !live.available || !chosen.model || !context || project?.workspace_id !== context.workspaceId
        || project.state.last_modified !== context.lastModified || !captureJob(project.state, context, request, chosen)) return null;
    if (request.candidateId) {
      const base = getReviewCandidate(request.pageId, request.candidateId);
      if (!base || liveJobs.current.some(job => job.page.id === request.pageId && isWorking(job))) return null;
      return () => refine(request.pageId, request.instructions, base, request.proposedScene, request.attachments,
        { selection: chosen, capturedBasis: true, originRequestId: request.originRequestId }) ? 1 : 0;
    }
    if (liveJobs.current.some(job => job.page.id === request.pageId && !['applied', 'kept', 'failed'].includes(job.status))) return null;
    return () => enqueue(actions, chosen);
  }, [enqueue, getProps, getReviewCandidate, refine]);

  const getJobOutcome = useCallback((originRequestId: string) => jobOutcomes.current.get(originRequestId), []);
  const getPendingJobs = useCallback(() => {
    const live = getProps();
    const context = readStudioContext(live);
    const project = live.getProjectSnapshot();
    if (!context || project?.workspace_id !== context.workspaceId || context.lastModified !== project.state.last_modified) return [];
    return liveJobs.current.filter(job => (job.status === 'review' || isWorking(job))
      && illustrationTargetMatches(job, { project: project.state, context })
      && (job.status !== 'review' || isStudioGeneratedImageFilename(job.candidate)));
  }, [getProps]);

  const cancelDrawing = useCallback(() => {
    const current = inflight.current;
    if (current?.phase !== 'drawing' || current.cancelled) return;
    current.cancelled = true;
    if (current.sent) void invoke('storyboard_cancel', { requestId: current.requestId }).catch(() => {});
  }, []);

  const pause = useCallback(() => {
    setPaused(true);
    // Keep the interrupted job in the queue, with its original position and target.
    cancelDrawing();
  }, [cancelDrawing]);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      cancelDrawing();
    };
  }, [cancelDrawing]);

  useEffect(() => {
    if (!connected) cancelDrawing();
  }, [connected, cancelDrawing]);

  const promote = useCallback(async (job: IllustrationJob, candidate: IllustrationCandidate, automatic = false) => {
    const pageId = job.page.id;
    if (promoting.current.has(pageId)) throw new Error(t('studio.alreadyQueued'));
    promoting.current.add(pageId);
    try {
      await promoteStudioIllustration(job, candidate, getProps,
        live => mounted.current && (!automatic || live.enabled), t('studio.staleImage'));
    } finally {
      promoting.current.delete(pageId);
    }
  }, [getProps, t]);

  const finishApplying = useCallback((job: IllustrationJob, candidate: IllustrationCandidate) => {
    const samePage = (item: IllustrationJob) => item.workspaceId === job.workspaceId && item.page.id === job.page.id;
    if (liveJobs.current.some(item => item.id === inflight.current?.id && item.id !== job.id && samePage(item))) cancelDrawing();
    const decisionRevision = getProps().getProjectSnapshot()?.state.last_modified;
    replaceJobs(liveJobs.current.map(item => {
      if (item.id === job.id) return { ...item, ...candidate, status: 'applied', decisionRevision, error: undefined };
      if (samePage(item) && item.status !== 'applied' && item.status !== 'kept') {
        return { ...item, status: 'kept', decisionRevision, error: undefined };
      }
      return item;
    }));
  }, [cancelDrawing, getProps, replaceJobs]);

  useEffect(() => {
    if (!connected || paused || inflight.current) return;
    const live = getProps();
    const context = readStudioContext(live);
    if (!context || context.lastModified !== live.project.last_modified) return;
    const queued = jobs.find(item => item.status === 'queued' && item.language === context.language
      && !promoting.current.has(item.page.id));
    if (!queued) return;
    const chosen = queued.selection ?? selection;
    if (!chosen.model) return;
    const drawingSnapshot = { project: live.project, context };
    if (!illustrationTargetMatches(queued, drawingSnapshot)) {
      setPaused(true);
      updateJob(queued.id, { status: 'failed', error: t('studio.staleImage') });
      return;
    }

    const pageIndex = context.pages.find(page => page.id === queued.page.id)!.index;
    const job = { ...queued, selection: chosen, appearance: illustrationAppearance(queued, drawingSnapshot, pageIndex) };
    const current: RunningJob = { id: job.id, requestId: crypto.randomUUID(), cancelled: false, sent: false, phase: 'drawing' };
    inflight.current = current;
    updateJob(job.id, { status: 'drawing', startedAt: performance.now(), selection: chosen, appearance: job.appearance, error: undefined });

    void (async () => {
      let updates: Partial<IllustrationJob> | undefined;
      let candidate: IllustrationCandidate | undefined;
      let applied = false;
      try {
        if (job.refinement && job.original && !job.refinement.candidateImage) {
          await live.prepareGeneration(job.workspaceId, context.lastModified);
          if (current.cancelled || !mounted.current) return;
          if (!matchingLiveContext(job, getProps())) throw new Error(t('studio.staleImage'));
        }
        current.sent = true;
        candidate = await drawStudioIllustration(job, drawingSnapshot, pageIndex, current.requestId, t('studio.invalidReply'));
        if (current.cancelled || !mounted.current) return;
        if (requiresStudioIllustrationReview(job)) {
          if (!job.refinement && !matchingLiveContext(job, getProps())) setPaused(true);
          updates = { status: 'review', ...candidate };
        } else {
          current.phase = 'applying';
          updateJob(job.id, { status: 'applying' });
          await promote(job, candidate, true);
          applied = true;
        }
      } catch (error) {
        if (mounted.current && !current.cancelled) {
          const code = String(error instanceof Error ? error.message : error).split('|', 1)[0];
          if (SERVICE_ERRORS.has(code)) {
            setPausedForService(true);
            setPaused(true);
          } else if (candidate && !matchingLiveContext(job, getProps())) setPaused(true);
        }
        updates = {
          status: candidate ? 'review' : 'failed',
          ...candidate,
          error: localizeAppError(error),
        };
      } finally {
        if (inflight.current === current) inflight.current = null;
        if (mounted.current) {
          if (applied && candidate) finishApplying(job, candidate);
          else if (current.cancelled) updateJob(job.id, { status: 'queued', appearance: queued.appearance }, 'drawing');
          else if (updates) updateJob(job.id, updates, current.phase);
        }
      }
    })();
  }, [connected, finishApplying, getProps, jobs, paused, promote, selection, snapshot.context.language, snapshot.project, t, updateJob]);

  const retry = (failed: IllustrationJob) => {
    const job = liveJobs.current.find(item => item.id === failed.id && item.status === 'failed');
    if (!job) return;
    const live = getProps();
    const context = readStudioContext(live);
    if (!context || context.workspaceId !== job.workspaceId || context.language !== job.language) {
      updateJob(job.id, { error: t('studio.staleImage') });
      return;
    }
    if (liveJobs.current.some(item => item.page.id === job.page.id && isWorking(item))) {
      setNotice(t('studio.alreadyQueued'));
      return;
    }
    if (job.refinement) {
      if (!matchingLiveContext(job, live)) {
        updateJob(job.id, { error: t('studio.staleImage') });
        return;
      }
      updateJob(job.id, { status: 'queued', selection: selection.model ? { ...selection } : undefined, error: undefined });
      return;
    }
    const project = live.getProjectSnapshot();
    const next = project?.workspace_id === context.workspaceId && project.state.last_modified === context.lastModified && captureJob(project.state, context, {
      type: 'illustrate', pageId: job.page.id, instructions: job.instructions, review: job.review,
      proposedScene: job.plannedScene, attachments: job.attachments, originRequestId: job.originRequestId,
    }, selection);
    if (!next) {
      updateJob(job.id, { error: t('studio.discardedImage') });
      return;
    }
    updateJob(job.id, { ...next, id: job.id, appearance: undefined, candidate: undefined, proposedScene: undefined, error: undefined });
  };

  const accept = async (reviewed: IllustrationJob) => {
    const job = liveJobs.current.find(item => item.id === reviewed.id && item.status === 'review');
    if (!job?.candidate || job.candidate !== reviewed.candidate || promoting.current.has(job.page.id)) return;
    const candidate = { candidate: job.candidate, proposedScene: job.proposedScene };
    updateJob(job.id, { status: 'applying', startedAt: performance.now(), error: undefined });
    try {
      await promote(job, candidate);
      if (mounted.current) finishApplying(job, candidate);
    } catch (error) {
      if (mounted.current) updateJob(job.id, { status: 'review', error: localizeAppError(error) }, 'applying');
    }
  };

  return {
    jobs: jobs.map(job => job.status === 'review' && !illustrationTargetMatches(job, snapshot) ? { ...job, stale: true } : job),
    paused, pausedForService, notice, enqueue, refine, isReviewCandidate, prepareRequests, getReviewCandidate, getJobOutcome, getPendingJobs,
    pause, retry, accept,
    resume: (useCurrentModel = false) => {
      if (useCurrentModel && selection.model) {
        const language = getProps().context().language;
        replaceJobs(liveJobs.current.map(job => job.status === 'queued' && job.language === language
          ? { ...job, selection: { ...selection } } : job));
      }
      setPausedForService(false);
      setPaused(false);
    },
    keep: (job: IllustrationJob) => updateJob(job.id, { status: 'kept', error: undefined,
      decisionRevision: getProps().getProjectSnapshot()?.state.last_modified }, 'review'),
    dismiss: (job: IllustrationJob) => replaceJobs(liveJobs.current.filter(item => item.id !== job.id
      || item.status === 'drawing' || item.status === 'applying')),
  };
}
