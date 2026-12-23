import { resolveProjectLanguageState } from '../project/languages';
import type { ProjectState } from '../project/model';
import type { WorkspaceImageResolver } from '../project/instance';
import { getStoryboard } from '../project/storyboard';
import { sampleNaturalBackdropTint } from '../text-design/backdropTint';
import { buildStoryPages, type StoryPage, type StoryTextLayer } from '../utils/storyPageRenderer';
import type { StudioAction, StudioPageEdit } from './contract';
import { applyStudioBatch } from './operations';

export const STUDIO_STYLE_SAMPLING_TIMEOUT_MS = 1750;
const MAX_CONCURRENT_SAMPLES = 2;

interface StylePreparationOptions {
  allowRepagination?: boolean;
  systemFonts?: readonly string[];
  signal?: AbortSignal;
  deadlineMs?: number;
}

interface TintRequest {
  index: number;
  action: StudioPageEdit;
  page: StoryPage;
  layerId: StoryTextLayer['id'];
}

function finalWashEdits(actions: StudioAction[]) {
  const decisions = new Set<string>();
  const candidates: { index: number; action: StudioPageEdit }[] = [];
  for (let index = actions.length - 1; index >= 0; index--) {
    const action = actions[index];
    if (action.type !== 'edit' || (action.readability === undefined && action.backdropTint === undefined)) continue;
    const layerKey = `${action.pageId}/${action.textLayer ?? 'main'}`;
    if (decisions.has(layerKey)) continue;
    decisions.add(layerKey);
    if (action.readability === 'wash' && action.backdropTint === undefined) candidates.push({ index, action });
  }
  return candidates.reverse();
}

async function sampleRequests(actions: StudioAction[], requests: TintRequest[], signal?: AbortSignal,
  deadlineMs = STUDIO_STYLE_SAMPLING_TIMEOUT_MS): Promise<StudioAction[]> {
  signal?.throwIfAborted();
  const controller = new AbortController();
  const abort = () => controller.abort(signal?.reason);
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  const cancelled = controller.signal.aborted ? Promise.resolve() : new Promise<void>(resolve => {
    controller.signal.addEventListener('abort', () => resolve(), { once: true });
  });
  const timeout = setTimeout(() => controller.abort(), Math.max(0, Math.min(deadlineMs, STUDIO_STYLE_SAMPLING_TIMEOUT_MS)));
  let prepared = actions;
  let next = 0;

  const worker = async () => {
    while (!controller.signal.aborted && next < requests.length) {
      const { index, action, page, layerId } = requests[next++];
      let color: string | undefined;
      try {
        color = await sampleNaturalBackdropTint(page, layerId, controller.signal);
      } catch {
        // The untouched action keeps the renderer's normal fallback palette.
      }
      if (!controller.signal.aborted && color && /^#[0-9a-f]{6}$/i.test(color)) {
        if (prepared === actions) prepared = [...actions];
        prepared[index] = { ...action, backdropTint: color };
      }
    }
  };

  try {
    await Promise.race([Promise.all(Array.from({ length: Math.min(requests.length, MAX_CONCURRENT_SAMPLES) }, worker)), cancelled]);
    signal?.throwIfAborted();
    return prepared;
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener('abort', abort);
    controller.abort();
  }
}

/** Keep ordinary Studio edits synchronous. Sample only new, surviving, untinted soft washes. */
export function prepareStudioStyleActions(project: ProjectState, language: string, actions: StudioAction[],
  resolveImageSource: WorkspaceImageResolver, options: StylePreparationOptions = {}): StudioAction[] | Promise<StudioAction[]> {
  options.signal?.throwIfAborted();
  if (options.deadlineMs !== undefined && options.deadlineMs <= 0) return actions;
  const candidates = finalWashEdits(actions);
  if (!candidates.length) return actions;

  const predicted = applyStudioBatch(project, language, actions, options.allowRepagination, options.systemFonts).state;
  const state = resolveProjectLanguageState(predicted, language);
  const board = getStoryboard(predicted);
  const pages = buildStoryPages(state, predicted.visible_images.map(resolveImageSource), resolveImageSource);
  const requests: TintRequest[] = [];
  for (const { index, action } of candidates) {
    const page = pages[board.page_ids.indexOf(action.pageId)];
    const layerId = action.textLayer ?? 'main';
    if (!page || page.image.source.startsWith('blank://')) continue;
    const layer = page.textLayers.find(text => text.id === layerId);
    if (!layer?.text.trim() || layer.effects?.wash_style !== 'soft' || layer.effects.backdrop !== 'wash'
        || layer.effects.color !== undefined || layer.effects.strength === 0) continue;
    requests.push({ index, action, page, layerId });
  }
  return requests.length ? sampleRequests(actions, requests, options.signal, options.deadlineMs) : actions;
}
