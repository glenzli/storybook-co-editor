import { sameProjectValue } from '../../project/history';
import type { ProjectState } from '../../project/model';
import { getIllustrationBaseline, getStoryboard } from '../../project/storyboard';
import { studioTargetPageId, type StudioAction, type StudioContext, type StudioTarget } from '../../storyboard/contract';
import type { StudioChatResult } from './studioRequests';

function pageChatActionPageId(action: StudioAction): string | undefined {
  if (action.type === 'editScenes') return action.edits.length === 1 ? action.edits[0].pageId : undefined;
  if (action.type === 'edit') return action.typographyScope === 'bodyDefault' ? undefined : action.pageId;
  if (action.type === 'layout' || action.type === 'regions' || action.type === 'illustrate' || action.type === 'select') {
    return action.pageId;
  }
}

export function pageChatCanApply(action: StudioAction, pageId: string) {
  if (action.type === 'transferArtwork') return action.from.pageId === pageId || action.to.pageId === pageId;
  return pageChatActionPageId(action) === pageId;
}

/** Use the model's validated plan to find the one page a book conversation can update independently. */
export function pageLocalResultTarget(result: StudioChatResult, explicitTarget?: StudioTarget) {
  const first = result.actions.find(action => action.type !== 'select');
  const pageId = result.pageFeedback?.pageId ?? (first && pageChatActionPageId(first));
  if (!pageId || result.actions.some(action => !pageChatCanApply(action, pageId))
    || [explicitTarget, result.target, result.revealTarget].some(target => target && studioTargetPageId(target) !== pageId)
    || result.characterExtraction || result.characterDesign || result.styleReferences || result.styleDesign || result.styleProfileApply) {
    return undefined;
  }
  return pageId;
}

/** Only planned operations confined to existing image regions may ignore changes to sibling artwork. */
export function plannedImageRegions(result: StudioChatResult) {
  const ids = new Set<string>();
  for (const action of result.actions) {
    if (action.type === 'select') continue;
    if (action.type === 'illustrate' && action.regionId !== undefined) ids.add(action.regionId);
    else if (action.type === 'regions' && action.edits.every(edit => edit.kind === 'image' && edit.action === 'update')) {
      for (const edit of action.edits) ids.add(edit.id);
    } else return undefined;
  }
  return ids.size && !result.pageFeedback ? [...ids] : undefined;
}

function pageChatBasis(state: ProjectState, context: StudioContext, pageId: string, regionIds?: string[]) {
  const page = context.pages.find(item => item.id === pageId && item.editable);
  if (!page || regionIds?.some(id => !page.regions?.some(region => region.kind === 'image' && region.id === id))) return;
  const board = getStoryboard(state);
  const locks = board.illustration_continuity?.[pageId];
  const baselines = board.illustration_baselines?.[pageId];
  const regions = regionIds ? page.regions?.map(region => region.kind === 'image' && !regionIds.includes(region.id)
    ? { id: region.id, kind: region.kind, rect: region.rect } : region) : page.regions;
  return {
    page: { ...page, index: undefined, number: undefined, hasImage: regionIds ? undefined : page.hasImage, regions },
    artwork: regionIds ? undefined : state.visible_images[page.index],
    dimensions: [context.canvasWidth, context.canvasHeight],
    author: page.role !== 'body' ? context.author : undefined,
    typography: context.bodyDefaultTypography,
    style: context.style,
    references: board.references,
    preset: board.preset_style_sample,
    characters: board.characters,
    locks: regionIds ? regionIds.map(id => locks?.[id]) : locks,
    baselines: regionIds ? regionIds.map(id => getIllustrationBaseline(board, pageId, id)) : baselines,
  };
}

/** Compare the page and shared facts it depends on before rebasing an edit onto a newer book revision. */
export function samePageChatBasis(before: ProjectState, start: StudioContext,
  after: ProjectState, current: StudioContext, pageId: string, regionIds?: string[]) {
  if (start.workspaceId !== current.workspaceId || start.language !== current.language) return false;
  const basis = pageChatBasis(before, start, pageId, regionIds);
  return Boolean(basis && sameProjectValue(basis, pageChatBasis(after, current, pageId, regionIds)));
}
