import { invoke } from '@tauri-apps/api/core';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { localizeAppError } from '../../i18n';
import { isStudioImageFilename, type StudioContext, type StudioDockProps, type StudioPageContext } from '../../storyboard/contract';
import type { StudioModelSelection } from './studioModels';
import type { IllustrationRequest } from './studioRequests';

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
  selection?: StudioModelSelection;
  status: JobStatus;
  startedAt?: number;
  candidate?: string;
  appearance?: string;
  error?: string;
}

interface RunningJob {
  requestId: string;
  cancelled: boolean;
  phase: 'drawing' | 'applying';
}

function captureJob(props: StudioDockProps, request: IllustrationRequest, selection?: StudioModelSelection): IllustrationJob | null {
  const context = props.context();
  const page = context.pages.find(candidate => candidate.id === request.pageId);
  if (!page || page.printOnly) return null;
  const original = props.project.visible_images[page.index];
  if (page.hasImage && !isStudioImageFilename(original)) return null;
  return {
    id: crypto.randomUUID(),
    workspaceId: context.workspaceId,
    language: context.language,
    page,
    original: page.hasImage ? original : undefined,
    instructions: request.instructions,
    selection: selection?.model ? { ...selection } : undefined,
    status: 'queued',
  };
}

function illustrationAppearance(props: StudioDockProps, context: StudioContext) {
  return JSON.stringify([context.style, props.project.storyboard?.references ?? [], context.canvasWidth, context.canvasHeight]);
}

function illustrationTargetMatches(job: IllustrationJob, props: StudioDockProps) {
  let current: StudioContext;
  try {
    current = props.context();
  } catch {
    return false;
  }
  const page = current.pages.find(candidate => candidate.id === job.page.id);
  if (current.workspaceId !== job.workspaceId || current.language !== job.language || !page || page.printOnly) {
    return false;
  }
  const image = page.hasImage ? props.project.visible_images[page.index] : undefined;
  return image === job.original && page.scene === job.page.scene && page.text === job.page.text
    && (!job.appearance || job.appearance === illustrationAppearance(props, current));
}

export function useIllustrationQueue(getProps: () => StudioDockProps, selection: StudioModelSelection, connected: boolean) {
  const { t } = useTranslation();
  const [jobs, setJobs] = useState<IllustrationJob[]>([]);
  const liveJobs = useRef<IllustrationJob[]>([]);
  const [paused, setPaused] = useState(false);
  const [pausedForService, setPausedForService] = useState(false);
  const [notice, setNotice] = useState('');
  const inflight = useRef<RunningJob | null>(null);
  const promoting = useRef(new Set<string>());
  const mounted = useRef(false);

  const replaceJobs = useCallback((next: IllustrationJob[]) => {
    liveJobs.current = next;
    setJobs(next);
  }, []);

  const updateJob = useCallback((jobId: string, updates: Partial<IllustrationJob>) => {
    replaceJobs(liveJobs.current.map(job => job.id === jobId ? { ...job, ...updates } : job));
  }, [replaceJobs]);

  const enqueue = useCallback((actions: IllustrationRequest[], selection: StudioModelSelection) => {
    const live = getProps();
    setNotice('');
    if (!live.enabled || !live.available || !selection.model) {
      setNotice(t('studio.unavailableQueue'));
      return 0;
    }
    const additions = actions.map(action => captureJob(live, action, selection)).filter(job => job !== null);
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
      || !next.some(newJob => newJob.page.id === job.page.id)), ...next]);
    return next.length;
  }, [getProps, replaceJobs, t]);

  const cancelDrawing = useCallback(() => {
    const current = inflight.current;
    if (current?.phase !== 'drawing' || current.cancelled) return;
    current.cancelled = true;
    void invoke('storyboard_cancel', { requestId: current.requestId }).catch(() => {});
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

  const promote = useCallback(async (job: IllustrationJob, candidate: string, automatic = false) => {
    if (!illustrationTargetMatches(job, getProps())) throw new Error(t('studio.staleImage'));
    const filename = await invoke<string>('storyboard_promote', { workspaceId: job.workspaceId, filename: candidate });
    const live = getProps();
    if (!mounted.current || (automatic && !live.enabled) || !illustrationTargetMatches(job, live)) {
      throw new Error(t('studio.staleImage'));
    }
    live.apply([{ type: 'artwork', pageId: job.page.id, filename }], live.context().lastModified);
  }, [getProps, t]);

  useEffect(() => {
    if (!connected || paused || inflight.current) return;
    const live = getProps();
    const context = live.context();
    const queued = jobs.find(item => item.status === 'queued' && item.language === context.language);
    if (!queued) return;
    const chosen = queued.selection ?? selection;
    if (!chosen.model) return;
    if (!illustrationTargetMatches(queued, live)) {
      setPaused(true);
      updateJob(queued.id, { status: 'failed', error: t('studio.staleImage') });
      return;
    }

    const job = { ...queued, selection: chosen, appearance: illustrationAppearance(live, context) };
    const pageIndex = context.pages.find(page => page.id === job.page.id)!.index;
    const precedingImage = live.project.visible_images.slice(0, pageIndex).reverse().find(isStudioImageFilename);
    const references = [...new Set([...(live.project.storyboard?.references ?? []), precedingImage])]
      .filter(isStudioImageFilename).filter(filename => filename !== job.original).slice(0, 4);
    const instructions = [
      context.style && `Art direction:\n${context.style}`,
      job.page.scene && `Scene:\n${job.page.scene}`,
      job.page.text && `Page caption for context only. Do not letter it into the illustration:\n${job.page.text}`,
      job.instructions || 'Illustrate this picture-book page.',
    ].filter(Boolean).join('\n\n');
    const current: RunningJob = { requestId: crypto.randomUUID(), cancelled: false, phase: 'drawing' };
    inflight.current = current;
    updateJob(job.id, { status: 'drawing', startedAt: performance.now(), selection: chosen, appearance: job.appearance, error: undefined });

    void (async () => {
      let updates: Partial<IllustrationJob>;
      let candidate: string | undefined;
      try {
        const image = await invoke<{ filename: string }>('storyboard_illustrate', {
          workspaceId: job.workspaceId,
          requestId: current.requestId,
          model: chosen.model,
          effort: chosen.effort,
          instructions,
          language: job.language,
          width: context.canvasWidth,
          height: context.canvasHeight,
          sourceImage: job.original,
          references,
        });
        if (!isStudioImageFilename(image.filename)) throw new Error(t('studio.invalidReply'));
        candidate = image.filename;
        if (current.cancelled || !mounted.current) {
          updates = { status: 'queued', appearance: undefined };
        } else if (job.original) {
          const error = illustrationTargetMatches(job, getProps()) ? undefined : t('studio.staleImage');
          if (error) setPaused(true);
          updates = { status: 'review', candidate, error };
        } else {
          current.phase = 'applying';
          updateJob(job.id, { status: 'applying' });
          await promote(job, candidate, true);
          updates = { status: 'applied' };
        }
      } catch (error) {
        if (mounted.current && !current.cancelled) {
          const code = String(error instanceof Error ? error.message : error).split('|', 1)[0];
          if (SERVICE_ERRORS.has(code)) {
            setPausedForService(true);
            setPaused(true);
          } else if (candidate && !illustrationTargetMatches(job, getProps())) setPaused(true);
        }
        updates = current.cancelled ? { status: 'queued', appearance: undefined } : {
          status: candidate ? 'review' : 'failed',
          candidate,
          error: localizeAppError(error),
        };
      } finally {
        if (inflight.current === current) inflight.current = null;
      }
      if (mounted.current) updateJob(job.id, updates);
    })();
  }, [connected, getProps, jobs, paused, promote, selection, t, updateJob]);

  const retry = (job: IllustrationJob) => {
    const live = getProps();
    if (live.context().language !== job.language) {
      updateJob(job.id, { error: t('studio.staleImage') });
      return;
    }
    const next = captureJob(live, { type: 'illustrate', pageId: job.page.id, instructions: job.instructions }, selection);
    if (!next) {
      updateJob(job.id, { error: t('studio.discardedImage') });
      return;
    }
    updateJob(job.id, { ...next, id: job.id, appearance: undefined, candidate: undefined, error: undefined });
  };

  const accept = async (job: IllustrationJob) => {
    if (job.status !== 'review' || !job.candidate || promoting.current.has(job.id)) return;
    promoting.current.add(job.id);
    updateJob(job.id, { status: 'applying', startedAt: performance.now(), error: undefined });
    try {
      await promote(job, job.candidate);
      if (mounted.current) updateJob(job.id, { status: 'applied' });
    } catch (error) {
      if (mounted.current) updateJob(job.id, { status: 'review', error: localizeAppError(error) });
    } finally {
      promoting.current.delete(job.id);
    }
  };

  return {
    jobs, paused, pausedForService, notice, enqueue, pause, retry, accept,
    resume: (useCurrentModel = false) => {
      if (useCurrentModel && selection.model) {
        const language = getProps().context().language;
        replaceJobs(liveJobs.current.map(job => job.status === 'queued' && job.language === language
          ? { ...job, selection: { ...selection } } : job));
      }
      setPausedForService(false);
      setPaused(false);
    },
    keep: (job: IllustrationJob) => updateJob(job.id, { status: 'kept', error: undefined }),
    dismiss: (job: IllustrationJob) => replaceJobs(liveJobs.current.filter(item => item.id !== job.id)),
  };
}
