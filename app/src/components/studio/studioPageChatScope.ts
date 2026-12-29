import { sameProjectValue } from '../../project/history';
import type { ProjectState } from '../../project/model';
import { getStoryboard } from '../../project/storyboard';
import type { StudioAction, StudioContext } from '../../storyboard/contract';

export function pageChatCanApply(action: StudioAction, pageId: string) {
  if (action.type === 'edit') return action.pageId === pageId && action.typographyScope !== 'bodyDefault';
  return (action.type === 'layout' || action.type === 'regions'
    || action.type === 'illustrate' || action.type === 'select') && action.pageId === pageId;
}

function pageChatBasis(state: ProjectState, context: StudioContext, pageId: string) {
  const page = context.pages.find(item => item.id === pageId && item.editable);
  if (!page) return;
  const board = getStoryboard(state);
  return {
    page: { ...page, index: undefined, number: undefined },
    artwork: state.visible_images[page.index],
    dimensions: [context.canvasWidth, context.canvasHeight],
    author: page.role !== 'body' ? context.author : undefined,
    typography: context.bodyDefaultTypography,
    style: context.style,
    references: board.references,
    preset: board.preset_style_sample,
    characters: board.characters,
    locks: board.illustration_continuity?.[pageId],
    baselines: board.illustration_baselines?.[pageId],
  };
}

/** Compare the page and shared facts it depends on before rebasing an edit onto a newer book revision. */
export function samePageChatBasis(before: ProjectState, start: StudioContext,
  after: ProjectState, current: StudioContext, pageId: string) {
  if (start.workspaceId !== current.workspaceId || start.language !== current.language) return false;
  const basis = pageChatBasis(before, start, pageId);
  return Boolean(basis && sameProjectValue(basis, pageChatBasis(after, current, pageId)));
}
