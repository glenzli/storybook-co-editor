import type { ProjectState } from './model';
import { isProjectRecord, sameProjectValue } from './history';
import { getStoryboard } from './storyboard';

function byPageId<T>(record: Record<string, T> | undefined, ids: string[]): Record<string, T> | undefined {
  if (!record) return undefined;
  return Object.fromEntries(ids.flatMap((id, index) => {
    const item = record[String(index)];
    return item === undefined ? [] : [[id, item]];
  }));
}

function byPageIndex<T>(record: Record<string, T> | undefined, ids: string[]): Record<string, T> | undefined {
  if (!record) return undefined;
  return Object.fromEntries(ids.flatMap((id, index) => {
    const item = record[id];
    return item === undefined ? [] : [[String(index), item]];
  }));
}

function alignProject(state: ProjectState) {
  const board = getStoryboard(state);
  const ids = board.page_ids;
  return {
    ...state,
    visible_images: Object.fromEntries(ids.map((id, index) => [id, state.visible_images[index]])),
    trashed_images: Object.fromEntries(state.trashed_images.map(image => [image, true])),
    last_modified: undefined,
    storyboard: { ...board, page_ids: undefined },
    image_adjustments: byPageId(state.image_adjustments, ids),
    page_settings: byPageId(state.page_settings, ids),
    page_text_overrides: byPageId(state.page_text_overrides, ids),
    languages: state.languages && Object.fromEntries(Object.entries(state.languages).map(([tag, language]) => [
      tag, { ...language, page_text_overrides: byPageId(language.page_text_overrides, ids) },
    ])),
  };
}

type AlignedProject = ReturnType<typeof alignProject>;

/** Keep unflushed edits and rebase older native entry points against their preceding snapshot. */
export function reconcileExternalProject(base: ProjectState, local: ProjectState, external: ProjectState) {
  if (sameProjectValue(base, local)) return { state: external, conflict: false };
  const baseIds = getStoryboard(base).page_ids;
  const localIds = getStoryboard(local).page_ids;
  const externalIds = getStoryboard(external).page_ids;
  const localStructureChanged = !sameProjectValue(baseIds, localIds);
  let ids = externalIds;
  let conflict = false;
  if (localStructureChanged) {
    if (sameProjectValue(localIds, externalIds) || sameProjectValue(baseIds, externalIds)) {
      ids = localIds;
    } else if (sameProjectValue(externalIds.slice(0, baseIds.length), baseIds)) {
      ids = [...new Set([...localIds, ...externalIds.slice(baseIds.length)])];
    } else {
      ids = localIds;
      conflict = true;
    }
  }

  const merge = (prior: unknown, mine: unknown, theirs: unknown, key?: string): unknown => {
    if (sameProjectValue(prior, theirs) || sameProjectValue(mine, theirs)) return mine;
    // An old script replaced concurrently describes the old position order.
    if (localStructureChanged && (key === 'script' || key === 'global_script')) {
      conflict = true;
      return mine;
    }
    if (isProjectRecord(mine) && isProjectRecord(theirs) && (prior === undefined || isProjectRecord(prior))) {
      const previous = isProjectRecord(prior) ? prior : {};
      const keys = new Set([...Object.keys(mine), ...Object.keys(theirs)]);
      return Object.fromEntries([...keys].map(field => [field, merge(previous[field], mine[field], theirs[field], field)]));
    }
    if (sameProjectValue(prior, mine)) return theirs;
    conflict = true;
    return mine;
  };

  const prior = alignProject(base);
  const mine = alignProject(local);
  const theirs = alignProject(external);
  const fields = new Set([...Object.keys(mine), ...Object.keys(theirs)]) as Set<keyof AlignedProject>;
  const merged = Object.fromEntries([...fields].map(field => [field, merge(prior[field], mine[field], theirs[field], field)])) as AlignedProject;
  const visibleImages = ids.map(id => merged.visible_images[id] ?? mine.visible_images[id] ?? theirs.visible_images[id]);
  const assets = new Set([...visibleImages, ...merged.storyboard.references]);
  const state: ProjectState = {
    ...merged,
    last_modified: external.last_modified,
    visible_images: visibleImages,
    trashed_images: Object.keys(merged.trashed_images).filter(image => merged.trashed_images[image] && !assets.has(image)),
    storyboard: getStoryboard({
      visible_images: visibleImages,
      storyboard: { ...merged.storyboard, page_ids: ids },
    }),
    image_adjustments: byPageIndex(merged.image_adjustments, ids),
    page_settings: byPageIndex(merged.page_settings, ids),
    page_text_overrides: byPageIndex(merged.page_text_overrides, ids),
    languages: merged.languages && Object.fromEntries(Object.entries(merged.languages).flatMap(([tag, language]) => (
      language ? [[tag, { ...language, page_text_overrides: byPageIndex(language.page_text_overrides, ids) }]] : []
    ))),
  };
  return { state, conflict };
}

export function nextProjectRevision(previous: string): string {
  const priorTime = Date.parse(previous);
  return new Date(Number.isFinite(priorTime) ? Math.max(Date.now(), priorTime + 1) : Date.now()).toISOString();
}
