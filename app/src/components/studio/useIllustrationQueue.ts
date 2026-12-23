import { invoke } from '@tauri-apps/api/core';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { localizeAppError } from '../../i18n';
import { resolveProjectLanguageState } from '../../project/languages';
import type { ProjectState } from '../../project/model';
import { getStoryboard } from '../../project/storyboard';
import {
  getStudioImageRegion, isStudioAttachments, isStudioGeneratedImageFilename, isStudioImageFilename, isStudioSceneText,
  type StudioAction, type StudioContext, type StudioDockProps, type StudioImageRegionContext, type StudioPageContext,
} from '../../storyboard/contract';
import { codexModelParams, type CodexStudioSelection } from './studioModels';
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
  region?: StudioImageRegionContext;
  /** The stored page source, including its blank or storyboard-placeholder marker. */
  pageSource?: string;
  original?: string;
  instructions: string;
  review?: boolean;
  originRequestId?: string;
  decisionRevision?: string;
  attachments?: string[];
  variant: number;
  selection?: CodexStudioSelection;
  plannedScene?: string;
  refinement?: { scene: string; candidateId?: string; candidateImage?: string; preparedScene?: string; preparedSceneIsDraft?: boolean };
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

export interface IllustrationSnapshot {
  project: ProjectState;
  context: StudioContext;
}

type IllustrationEditor = Pick<StudioDockProps, 'context' | 'project' | 'apply' | 'enabled'>
  & Partial<Pick<StudioDockProps, 'getProjectSnapshot' | 'prepareGeneration'>>;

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
  project: ProjectState, context: StudioContext, request: IllustrationRequest, selection: CodexStudioSelection,
): Omit<IllustrationJob, 'variant'> | null {
  const page = context.pages.find(candidate => candidate.id === request.pageId);
  if (!page || (request.attachments !== undefined && !isStudioAttachments(request.attachments))) return null;
  const region = getStudioImageRegion(context, page.id, request.regionId);
  if (request.regionId !== undefined ? !region : page.composed) return null;
  const original = region ? region.source : page.hasImage ? project.visible_images[page.index] : undefined;
  if (original !== undefined && !isStudioImageFilename(original)) return null;
  if (request.review === false && region && original) return null;
  const job: Omit<IllustrationJob, 'variant'> = {
    id: crypto.randomUUID(),
    workspaceId: context.workspaceId,
    language: context.language,
    page,
    region,
    pageSource: region ? undefined : project.visible_images[page.index],
    original,
    instructions: request.instructions,
    review: request.review,
    originRequestId: request.originRequestId,
    ...(request.attachments?.length && { attachments: [...request.attachments] }),
    plannedScene: request.proposedScene ?? request.scene,
    selection: selection.model ? { ...selection } : undefined,
    status: 'queued',
  };
  if (region) job.appearance = illustrationAppearance(job, { project, context }, page.index);
  return job;
}

function targetKey(job: Pick<IllustrationJob, 'page' | 'region'>) {
  return JSON.stringify([job.page.id, job.region?.id]);
}

function sameTarget(job: Pick<IllustrationJob, 'page' | 'region'>, pageId: string, regionId?: string) {
  return job.page.id === pageId && job.region?.id === regionId;
}

function regionAspect(region: StudioImageRegionContext, context: Pick<StudioContext, 'canvasWidth' | 'canvasHeight'>) {
  return region.rect.width * context.canvasWidth / (region.rect.height * context.canvasHeight);
}

function sameRegionBasis(left: StudioImageRegionContext, right: StudioImageRegionContext) {
  return left.id === right.id && left.source === right.source && left.scene === right.scene
    && Math.abs(left.rect.width / left.rect.height - right.rect.width / right.rect.height) <= 1e-9;
}

function illustrationAppearance(job: Pick<IllustrationJob, 'original' | 'attachments' | 'region'>, snapshot: IllustrationSnapshot, pageIndex: number) {
  const { context, project } = snapshot;
  const { references, characters } = storyIllustrationReferences(project, pageIndex, job.original);
  const stableReferences = job.region ? getStoryboard(project).references : references;
  return JSON.stringify([context.style, stableReferences, characters, job.region ? regionAspect(job.region, context) : [context.canvasWidth, context.canvasHeight],
    !job.region && context.pages[pageIndex]?.role === 'cover' ? context.author : '', job.attachments ?? []]);
}

function illustrationTargetMatches(job: Pick<IllustrationJob, 'workspaceId' | 'language' | 'page' | 'region' | 'original' | 'pageSource' | 'appearance' | 'attachments'>,
  snapshot: IllustrationSnapshot) {
  const { context, project } = snapshot;
  const page = context.pages.find(candidate => candidate.id === job.page.id);
  if (context.workspaceId !== job.workspaceId || context.language !== job.language || !page) {
    return false;
  }
  if (job.region) {
    const region = getStudioImageRegion(context, page.id, job.region.id);
    return Boolean(region && sameRegionBasis(job.region, region)
      && (!job.appearance || job.appearance === illustrationAppearance(job, snapshot, page.index)));
  }
  if (page.composed) return false;
  const image = page.hasImage ? project.visible_images[page.index] : undefined;
  return image === job.original && page.role === job.page.role && page.isBackCover === job.page.isBackCover
    && (job.pageSource === undefined || project.visible_images[page.index] === job.pageSource)
    && page.scene === job.page.scene && page.text === job.page.text
    && (!job.appearance || job.appearance === illustrationAppearance(job, snapshot, page.index));
}

function readIllustrationSnapshot(live: IllustrationEditor): IllustrationSnapshot | null {
  const context = readStudioContext(live);
  const project = live.getProjectSnapshot ? live.getProjectSnapshot() : context && { workspace_id: context.workspaceId, state: live.project };
  if (!context || project?.workspace_id !== context.workspaceId || context.lastModified !== project.state.last_modified) return null;
  return { project: project.state, context };
}

function matchingLiveContext(job: IllustrationJob, live: IllustrationEditor) {
  const snapshot = readIllustrationSnapshot(live);
  return snapshot && illustrationTargetMatches(job, snapshot) ? snapshot.context : null;
}

function findCapturedReviewCandidate(jobs: IllustrationJob[], base: IllustrationJob) {
  const source = jobs.find(item => item.id === base.id && item.status === 'review' && item.page.id === base.page.id
    && item.region?.id === base.region?.id
    && item.workspaceId === base.workspaceId && item.language === base.language && item.variant === base.variant);
  return source?.candidate && source.candidate === base.candidate && source.proposedScene === base.proposedScene
    ? source : undefined;
}

function findReviewCandidate(jobs: IllustrationJob[], base: IllustrationJob, snapshot: IllustrationSnapshot) {
  const source = findCapturedReviewCandidate(jobs, base);
  return source && illustrationTargetMatches(source, snapshot) ? source : undefined;
}

const isWorking = (job: IllustrationJob) => job.status === 'queued' || job.status === 'drawing' || job.status === 'applying';

function refinementSourceAvailable(job: IllustrationJob, jobs: IllustrationJob[]) {
  const { candidateId, candidateImage } = job.refinement ?? {};
  if (!candidateImage) return true;
  return jobs.some(source => source.id === candidateId && source.status === 'review'
    && source.workspaceId === job.workspaceId && source.language === job.language
    && sameTarget(source, job.page.id, job.region?.id) && source.candidate === candidateImage);
}

function drawingTargetMatches(job: IllustrationJob, snapshot: IllustrationSnapshot, jobs: IllustrationJob[]) {
  return illustrationTargetMatches(job, snapshot) && refinementSourceAvailable(job, jobs);
}

function blocksPage(job: IllustrationJob, snapshot: IllustrationSnapshot, jobs: IllustrationJob[], includeReview = false) {
  return job.workspaceId === snapshot.context.workspaceId && (
    job.status === 'drawing' || job.status === 'applying'
      || (job.status === 'queued' && drawingTargetMatches(job, snapshot, jobs))
      || (includeReview && job.status === 'review' && illustrationTargetMatches(job, snapshot))
  );
}

export function requiresStudioIllustrationReview(job: Pick<IllustrationJob, 'review' | 'original' | 'refinement'>): boolean {
  return job.review === true || Boolean(job.refinement || job.original);
}

function pageTextReadingRegions(project: ProjectState, language: string, pageIndex: number, imageRegion?: StudioImageRegionContext) {
  if (typeof document === 'undefined') return [];
  try {
    const page = buildStoryPages(resolveProjectLanguageState(project, language))[pageIndex];
    if (!page?.textLayers.length || !(page.width > 0) || !(page.height > 0)) return [];
    const ctx = document.createElement('canvas').getContext('2d');
    if (!ctx) return [];
    const frame = imageRegion?.rect ?? { x: 0, y: 0, width: 1, height: 1 };
    const regions = layoutStoryPageText(ctx, page).flatMap(({ id, sourceText, bounds }) => {
      if (!sourceText.trim()) return [];
      const left = Math.max(frame.x, bounds.x / page.width);
      const top = Math.max(frame.y, bounds.y / page.height);
      const right = Math.min(frame.x + frame.width, (bounds.x + bounds.width) / page.width);
      const bottom = Math.min(frame.y + frame.height, (bounds.y + bounds.height) / page.height);
      if (![left, top, right, bottom].every(Number.isFinite) || right <= left || bottom <= top) return [];
      return [{ layer: imageRegion ? `region/${id === 'main' ? 'text-1' : id}` : id,
        x: (left - frame.x) / frame.width, y: (top - frame.y) / frame.height,
        width: (right - left) / frame.width, height: (bottom - top) / frame.height }];
    });
    return imageRegion ? regions.sort((a, b) => b.width * b.height - a.width * a.height).slice(0, 16) : regions;
  } catch {
    // Illustration generation still works when a layout-measurement canvas is unavailable.
    return [];
  }
}

export async function drawStudioIllustration(
  job: IllustrationJob & { selection: CodexStudioSelection }, snapshot: IllustrationSnapshot,
  pageIndex: number, requestId: string, invalidReply: string,
): Promise<IllustrationCandidate> {
  const { project, context } = snapshot;
  const frame = job.region && (getStudioImageRegion(context, job.page.id, job.region.id) ?? job.region);
  const textRegions = pageTextReadingRegions(project, job.language, pageIndex, frame);
  const scene = job.region?.scene ?? job.page.scene;
  const caption = job.region ? (job.page.regions ?? []).flatMap(region => region.kind === 'text' ? [region.text] : [])
    .filter(Boolean).join('\n\n').slice(0, 8000) : job.page.text;
  const regionTarget = frame && { pageId: job.page.id, regionId: frame.id,
    source: frame.source, rect: frame.rect, scene: frame.scene };
  const params = {
    workspaceId: job.workspaceId,
    requestId,
    pageId: job.page.id,
    ...codexModelParams(job.selection),
    language: job.language,
    width: frame ? Math.max(1, Math.round(context.canvasWidth * frame.rect.width)) : context.canvasWidth,
    height: frame ? Math.max(1, Math.round(context.canvasHeight * frame.rect.height)) : context.canvasHeight,
    ...storyIllustrationReferences(project, pageIndex, job.original, job.region?.id),
    ...(job.attachments?.length && { attachments: [...job.attachments] }),
    ...(textRegions.length && { textRegions }),
    ...(regionTarget && { regionTarget }),
  };
  if (job.refinement) {
    const { scene, candidateImage, preparedScene } = job.refinement;
    const expectedScene = preparedScene ?? (job.instructions ? undefined : scene);
    const image = await invoke<{ filename: string; scene: string }>('storyboard_refine_page', {
      request: {
        ...params,
        scene,
        caption,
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
  const direction = job.plannedScene ?? scene;
  const instructions = [
    context.style && `Art direction:\n${context.style}`,
    job.page.isBackCover ? 'Page role: back cover (configured final page).' : job.page.role === 'title' && 'Page role: title page (front matter).',
    job.region && `Illustrate only the individual image region "${job.region.name}". It is one art asset placed independently in a multi-region page. Do not draw the surrounding layout or neighboring panels.`,
    direction && `Scene:\n${direction}`,
    caption && `Page caption for context only. Do not letter it into the illustration:\n${caption}`,
    job.instructions || (job.region ? 'Illustrate this image region.' : 'Illustrate this picture-book page.'),
  ].filter(Boolean).join('\n\n');
  const image = await invoke<{ filename: string }>('storyboard_illustrate', { ...params, instructions, sourceImage: job.original });
  if (!isStudioImageFilename(image?.filename)) throw new Error(invalidReply);
  return { candidate: image.filename, proposedScene: job.plannedScene };
}

export async function promoteStudioIllustration(
  job: IllustrationJob, { candidate, proposedScene }: IllustrationCandidate,
  getProps: () => IllustrationEditor, mayApply: (live: IllustrationEditor) => boolean, staleMessage: string,
) {
  const verify = async () => {
    const live = getProps();
    const context = mayApply(live) ? matchingLiveContext(job, live) : null;
    if (!context) throw new Error(staleMessage);
    if (live.prepareGeneration) await live.prepareGeneration(job.workspaceId, context.lastModified);
    const fresh = getProps();
    const current = mayApply(fresh) ? matchingLiveContext(job, fresh) : null;
    if (!current) throw new Error(staleMessage);
    return { live: fresh, context: current };
  };
  await verify();
  const filename = await invoke<string>('storyboard_promote', { workspaceId: job.workspaceId, filename: candidate });
  if (filename !== candidate) throw new Error('CODEX_IMAGE_VARIANT_INVALID');
  const { live, context } = await verify();
  const actions: StudioAction[] = [];
  if (job.region) actions.push({ type: 'regionArtwork', pageId: job.page.id, regionId: job.region.id, filename,
    ...(proposedScene !== undefined && { scene: proposedScene }) });
  else {
    if (proposedScene !== undefined) actions.push({ type: 'edit', pageId: job.page.id, scene: proposedScene });
    actions.push({ type: 'artwork', pageId: job.page.id, filename });
  }
  live.apply(actions, context.lastModified);
}

export function useIllustrationQueue(
  getProps: () => StudioDockProps, selection: CodexStudioSelection, connected: boolean, snapshot: IllustrationSnapshot,
) {
  const { t } = useTranslation();
  const [jobs, setJobs] = useState<IllustrationJob[]>([]);
  const liveJobs = useRef<IllustrationJob[]>([]);
  const jobOutcomes = useRef(new Map<string, IllustrationJob[]>());
  const [paused, setPaused] = useState(false);
  const [pausedForService, setPausedForService] = useState(false);
  const [notice, setNotice] = useState<{ text: string; success?: boolean }>({ text: '' });
  const inflight = useRef<RunningJob | null>(null);
  const promoting = useRef(new Set<string>());
  const variants = useRef(new Map<string, number>());
  const mounted = useRef(false);

  const targetError = useCallback((job: IllustrationJob, context: StudioContext) => {
    if (job.workspaceId !== context.workspaceId) return t('studio.targetUnavailable');
    if (job.language !== context.language) return t('studio.illustrationRetryLanguage', { language: job.language });
    if (!context.pages.some(page => page.id === job.page.id)) return t('studio.illustrationPageMissing');
    if (job.region && !getStudioImageRegion(context, job.page.id, job.region.id)) return t('studio.illustrationRegionMissing');
    return t('studio.staleImage');
  }, [t]);

  const replaceJobs = useCallback((next: IllustrationJob[]) => {
    const record = (job: IllustrationJob) => {
      if (!job.originRequestId) return;
      const outcomes = jobOutcomes.current.get(job.originRequestId) ?? [];
      // Retrying the same requested region replaces its earlier outcome; other
      // regions from the same conversation retain their own records.
      jobOutcomes.current.set(job.originRequestId, [...outcomes.filter(item => targetKey(item) !== targetKey(job)), job]);
    };
    const retained = new Set(next.map(job => job.id));
    for (const job of liveJobs.current) {
      if (job.originRequestId && !retained.has(job.id) && job.status !== 'applied' && job.status !== 'kept') {
        record({ ...job, status: 'kept', decisionRevision: getProps().getProjectSnapshot()?.state.last_modified });
      }
    }
    for (const job of next) record(job);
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
    const key = JSON.stringify([job.workspaceId, targetKey(job), job.language]);
    const variant = (variants.current.get(key) ?? 0) + 1;
    variants.current.set(key, variant);
    return { ...job, variant };
  }, []);

  const enqueue = useCallback((actions: IllustrationRequest[], selection: CodexStudioSelection) => {
    const live = getProps();
    setNotice({ text: '' });
    if (!live.enabled || !live.models.canUse(selection)) {
      setNotice({ text: t('studio.unavailableQueue') });
      return 0;
    }
    if (actions.some(action => action.candidateId)) {
      setNotice({ text: t('studio.feedbackCandidateUnavailable') });
      return 0;
    }
    const current = readIllustrationSnapshot(live);
    const additions = current ? actions.map(action => captureJob(current.project, current.context, action, selection)).filter(job => job !== null) : [];
    if (!current || additions.length === 0) {
      if (actions.length > 0) setNotice({ text: t('studio.discardedImage') });
      return 0;
    }
    const outstanding = liveJobs.current.filter(job => job.status !== 'applied' && job.status !== 'kept');
    // A page's illustration is shared across content languages.
    const activePages = new Set(outstanding.filter(job => blocksPage(job, current, outstanding, true)).map(targetKey));
    const next = additions.filter(job => {
      const key = targetKey(job);
      if (activePages.has(key)) return false;
      activePages.add(key);
      return true;
    });
    if (!next.length) {
      setNotice({ text: t('studio.alreadyQueued') });
      return 0;
    }
    replaceJobs([...outstanding.filter(job => job.status !== 'failed' || job.workspaceId !== current.context.workspaceId
      || job.language !== current.context.language || !next.some(newJob => targetKey(newJob) === targetKey(job))), ...next.map(assignVariant)]);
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
    options?: { regionId?: string; originRequestId?: string; selection?: CodexStudioSelection; capturedBasis?: boolean; preparedSceneIsDraft?: boolean }) => {
    const live = getProps();
    const chosen = options?.selection ?? selection;
    setNotice({ text: '' });
    if (!live.enabled || !live.models.canUse(chosen)) {
      setNotice({ text: t('studio.unavailableQueue') });
      return false;
    }
    const context = readStudioContext(live);
    const project = live.getProjectSnapshot();
    const regionId = options?.regionId ?? base?.region?.id;
    const job = context && project?.workspace_id === context.workspaceId && captureJob(project.state, context, { type: 'illustrate', pageId, regionId, instructions: feedback.trim(), attachments,
      originRequestId: options?.originRequestId }, chosen);
    if (!job || !context || !project || context.lastModified !== project.state.last_modified) {
      setNotice({ text: t('studio.discardedImage') });
      return false;
    }
    if (preparedScene !== undefined && (!isStudioSceneText(preparedScene) || !preparedScene.trim())) {
      setNotice({ text: t('studio.invalidReply') });
      return false;
    }
    const retained = liveJobs.current;
    const snapshot = { project: project.state, context };
    if (retained.some(item => sameTarget(item, pageId, regionId) && blocksPage(item, snapshot, retained))) {
      setNotice({ text: t('studio.alreadyQueued') });
      return false;
    }
    // A common tool transaction can update a caption or formatting immediately before staging the
    // already verified candidate. Its artwork and committed scene must still be the captured ones.
    const source = base && sameTarget(base, pageId, regionId) && base.workspaceId === job.workspaceId && base.language === job.language
      ? options?.capturedBasis && base.original === job.original && base.pageSource === job.pageSource
        && (base.region && job.region ? sameRegionBasis(base.region, job.region) : base.page.scene === job.page.scene)
      ? findCapturedReviewCandidate(retained, base) : findReviewCandidate(retained, base, snapshot) : undefined;
    if (base && !source) {
      setNotice({ text: t('studio.staleImage') });
      return false;
    }
    replaceJobs([...retained.filter(item => !sameTarget(item, pageId, regionId) || item.status !== 'failed'
      || item.workspaceId !== job.workspaceId || item.language !== job.language), assignVariant({
      ...job,
      appearance: illustrationAppearance(job, snapshot, job.page.index),
      refinement: { scene: source?.proposedScene ?? job.region?.scene ?? job.page.scene, candidateId: source?.id, candidateImage: source?.candidate, preparedScene,
        ...(options?.preparedSceneIsDraft && { preparedSceneIsDraft: true }) },
    })]);
    return true;
  }, [assignVariant, getProps, replaceJobs, selection, t]);

  const getReviewCandidate = useCallback((pageId: string, id: string, regionId?: string) => {
    const live = getProps();
    const context = readStudioContext(live);
    const project = live.getProjectSnapshot();
    const base = liveJobs.current.find(job => job.id === id && sameTarget(job, pageId, regionId) && job.status === 'review');
    if (!context || project?.workspace_id !== context.workspaceId || !base || !isStudioGeneratedImageFilename(base.candidate)
        || context.lastModified !== project.state.last_modified) return undefined;
    return findReviewCandidate(liveJobs.current, base, { project: project.state, context });
  }, [getProps]);

  const prepareRequests = useCallback((actions: IllustrationRequest[], chosen: CodexStudioSelection, projected?: IllustrationSnapshot): (() => number) | null => {
    if (!actions.length) return () => 0;
    if (actions.every(action => action.regionId !== undefined)) {
      if (actions.some(action => action.pageId !== actions[0].pageId)
          || new Set(actions.map(action => action.regionId)).size !== actions.length) return null;
      const live = getProps();
      const current = readIllustrationSnapshot(live);
      if (!live.enabled || !live.models.canUse(chosen) || !current) return null;
      const draft = projected ?? current;
      const retained = liveJobs.current;
      const additions: Omit<IllustrationJob, 'variant'>[] = [];
      for (const request of actions) {
        const job = captureJob(draft.project, draft.context, request, chosen);
        if (!job || retained.some(item => sameTarget(item, request.pageId, request.regionId)
            && blocksPage(item, draft, retained, !request.candidateId))) return null;
        if (request.candidateId) {
          const base = getReviewCandidate(request.pageId, request.candidateId, request.regionId);
          if (!base || !illustrationTargetMatches(base, draft)) return null;
          job.refinement = { scene: base.proposedScene ?? job.region!.scene, candidateId: base.id,
            candidateImage: base.candidate, preparedScene: request.proposedScene ?? request.scene,
            ...(request.preparedSceneIsDraft && { preparedSceneIsDraft: true }) };
        }
        additions.push(job);
      }
      // The caller has already verified and committed all structural edits.
      // Check every projected region against the actual snapshot before adding any jobs.
      return () => {
        const fresh = getProps();
        const actual = readIllustrationSnapshot(fresh);
        const outstanding = liveJobs.current;
        if (!actual || !fresh.enabled || !fresh.models.canUse(chosen) || additions.some(job => !illustrationTargetMatches(job, actual)
            || outstanding.some(item => targetKey(item) === targetKey(job) && blocksPage(item, actual, outstanding, !job.refinement))
            || (job.refinement && !outstanding.some(item => item.id === job.refinement?.candidateId
              && item.candidate === job.refinement?.candidateImage && item.status === 'review')))) return 0;
        setNotice({ text: '' });
        replaceJobs([...outstanding.filter(item => item.status !== 'failed' || item.workspaceId !== actual.context.workspaceId
          || item.language !== actual.context.language || !additions.some(job => targetKey(job) === targetKey(item))),
        ...additions.map(assignVariant)]);
        return additions.length;
      };
    }
    if (actions.length !== 1) return null;
    const request = actions[0];
    const live = getProps();
    const context = readStudioContext(live);
    const project = live.getProjectSnapshot();
    if (!live.enabled || !live.models.canUse(chosen) || !context || project?.workspace_id !== context.workspaceId
        || project.state.last_modified !== context.lastModified || !captureJob(project.state, context, request, chosen)) return null;
    const snapshot = { project: project.state, context };
    const retained = liveJobs.current;
    if (request.candidateId) {
      const base = getReviewCandidate(request.pageId, request.candidateId);
      if (!base || retained.some(job => sameTarget(job, request.pageId) && blocksPage(job, snapshot, retained))) return null;
      return () => refine(request.pageId, request.instructions, base, request.proposedScene, request.attachments,
        { selection: chosen, capturedBasis: true, originRequestId: request.originRequestId }) ? 1 : 0;
    }
    if (retained.some(job => sameTarget(job, request.pageId) && blocksPage(job, snapshot, retained, true))) return null;
    return () => enqueue(actions, chosen);
  }, [assignVariant, enqueue, getProps, getReviewCandidate, refine, replaceJobs]);

  const getJobOutcomes = useCallback((originRequestId: string) => {
    const jobs = jobOutcomes.current.get(originRequestId) ?? [];
    const current = readIllustrationSnapshot(getProps());
    return jobs.map(job => job.status === 'review' && (!current || !illustrationTargetMatches(job, current))
      ? { ...job, status: 'failed' as const, error: current ? targetError(job, current.context) : t('studio.staleImage') } : job);
  }, [getProps, t, targetError]);
  const getJobOutcome = useCallback((originRequestId: string) => {
    const outcomes = getJobOutcomes(originRequestId);
    return outcomes[outcomes.length - 1];
  }, [getJobOutcomes]);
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
    const key = targetKey(job);
    if (promoting.current.has(key)) throw new Error(t('studio.alreadyQueued'));
    promoting.current.add(key);
    try {
      await promoteStudioIllustration(job, candidate, getProps,
        live => mounted.current && (!automatic || live.enabled), t('studio.staleImage'));
    } finally {
      promoting.current.delete(key);
    }
  }, [getProps, t]);

  const finishApplying = useCallback((job: IllustrationJob, candidate: IllustrationCandidate) => {
    const samePage = (item: IllustrationJob) => item.workspaceId === job.workspaceId && targetKey(item) === targetKey(job);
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
    const live = getProps();
    const drawingSnapshot = readIllustrationSnapshot(live);
    if (!drawingSnapshot) return;
    const { context } = drawingSnapshot;
    const retained = liveJobs.current;
    // Outdated requests are individual failures. A moved, removed or changed page must
    // never stop the rest of the queue, including work in the now-active language.
    const stale = retained.filter(item => item.status === 'queued' && !drawingTargetMatches(item, drawingSnapshot, retained));
    if (stale.length) {
      const invalid = new Set(stale.map(item => item.id));
      replaceJobs(retained.map(item => invalid.has(item.id)
        ? { ...item, status: 'failed', error: targetError(item, context) } : item));
      return;
    }
    if (!connected || paused || inflight.current) return;
    const queued = retained.find(item => item.status === 'queued' && item.language === context.language
      && !promoting.current.has(targetKey(item)));
    if (!queued) return;
    const chosen = queued.selection ?? selection;
    if (!live.models.canUse(chosen)) {
      updateJob(queued.id, { status: 'failed', error: localizeAppError('CODEX_MODEL_INVALID') });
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
        await live.prepareGeneration(job.workspaceId, context.lastModified);
        if (current.cancelled || !mounted.current) return;
        if (!matchingLiveContext(job, getProps()) || !refinementSourceAvailable(job, liveJobs.current)) throw new Error(t('studio.staleImage'));
        current.sent = true;
        candidate = await drawStudioIllustration(job, drawingSnapshot, pageIndex, current.requestId, t('studio.invalidReply'));
        if (current.cancelled || !mounted.current) return;
        if (requiresStudioIllustrationReview(job)) {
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
          }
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
  }, [connected, finishApplying, getProps, jobs, paused, promote, replaceJobs, selection, snapshot.context.language, snapshot.project, t, targetError, updateJob]);

  const retry = (previous: IllustrationJob) => {
    const job = liveJobs.current.find(item => item.id === previous.id
      && (item.status === 'failed' || (item.status === 'review' && previous.stale && item.candidate === previous.candidate)));
    if (!job) return;
    const live = getProps();
    const current = readIllustrationSnapshot(live);
    const chosen = job.selection ?? selection;
    if (!live.enabled || !live.models.canUse(chosen)) {
      setNotice({ text: t(live.enabled && live.models.codexAvailable ? 'studio.illustrationModelUnavailable' : 'studio.unavailableQueue', { model: chosen.model }) });
      return;
    }
    if (!current || current.context.workspaceId !== job.workspaceId || current.context.language !== job.language
        || !current.context.pages.some(page => page.id === job.page.id)
        || (job.region && !getStudioImageRegion(current.context, job.page.id, job.region.id))) {
      updateJob(job.id, { error: current ? targetError(job, current.context) : t('studio.staleImage') });
      return;
    }
    const retained = liveJobs.current;
    if (retained.some(item => item.id !== job.id && targetKey(item) === targetKey(job) && blocksPage(item, current, retained))) {
      setNotice({ text: t('studio.alreadyQueued') });
      return;
    }
    const rebased = job.status === 'review' || !drawingTargetMatches(job, current, retained);
    const latestPage = current.context.pages.find(item => item.id === job.page.id)!;
    const latestSource = current.project.visible_images[latestPage.index];
    const latestRegion = getStudioImageRegion(current.context, job.page.id, job.region?.id);
    const directionUnchanged = job.region ? latestRegion?.scene === job.region.scene : latestPage.scene === job.page.scene
      && !(latestSource.startsWith('blank://empty-') && latestSource !== job.pageSource);
    const next = captureJob(current.project, current.context, {
      type: 'illustrate', pageId: job.page.id, regionId: job.region?.id, instructions: job.instructions, review: rebased || job.review,
      proposedScene: !rebased || directionUnchanged ? job.plannedScene : undefined,
      attachments: job.attachments, originRequestId: job.originRequestId,
    }, chosen);
    if (!next) {
      updateJob(job.id, { error: t('studio.discardedImage') });
      return;
    }
    if (job.refinement) {
      // The old candidate and planned scene cannot be input to a retry after the basis changed.
      // A direction explicitly drafted by the user is still their requested direction.
      next.refinement = rebased ? {
        scene: next.region?.scene ?? next.page.scene,
        ...(directionUnchanged && job.refinement.preparedSceneIsDraft
          && { preparedScene: job.refinement.preparedScene, preparedSceneIsDraft: true }),
      } : job.refinement;
      next.appearance = illustrationAppearance(next, current, next.page.index);
    }
    if (job.status === 'review') {
      // A new candidate must not inherit an obsolete candidate's ID or be reachable through an old pin.
      replaceJobs([...retained.map(item => item.id === job.id ? { ...item, status: 'kept' as const,
        decisionRevision: current.context.lastModified } : item), assignVariant(next)]);
    } else {
      updateJob(job.id, { ...next, id: job.id, appearance: next.appearance, refinement: next.refinement,
        candidate: undefined, proposedScene: undefined, stale: undefined, error: undefined });
    }
    setNotice({ text: rebased ? t('studio.retryUsingLatestPage') : '', success: rebased });
    setPausedForService(false);
    setPaused(false);
  };

  const accept = async (reviewed: IllustrationJob) => {
    const job = liveJobs.current.find(item => item.id === reviewed.id && item.status === 'review');
    if (!job?.candidate || job.candidate !== reviewed.candidate || promoting.current.has(targetKey(job))) return;
    if (!matchingLiveContext(job, getProps())) {
      updateJob(job.id, { error: t('studio.staleImage') });
      return;
    }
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
    jobs: jobs.map(job => job.status === 'review' && !illustrationTargetMatches(job, snapshot)
      ? { ...job, stale: true, error: targetError(job, snapshot.context) } : job),
    paused, pausedForService, notice: notice.text, noticeSuccess: notice.success, enqueue, refine, isReviewCandidate, prepareRequests, getReviewCandidate, getJobOutcome, getJobOutcomes, getPendingJobs,
    pause, retry, accept,
    resume: (useCurrentModel = false) => {
      if (useCurrentModel && selection.model) {
        const language = readStudioContext(getProps())?.language;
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
