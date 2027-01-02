import type { IllustrationBaseline, PageComposition, ProjectLanguage, ProjectState, Storyboard } from './model';
import { MAX_PAGE_DECORATIONS } from './decorations';
import { isProjectRecord, sameProjectValue } from './history';
import { getIllustrationBaseline, getStoryboard, LEGACY_ILLUSTRATION_SLOT } from './storyboard';
import { getActiveArtworkSources, getPageComposition, getProjectAssetSources, normalizeArtworkTrash, synchronizePageCompositionSources } from './pageComposition';
import {
  clearStoryAuthorText, clearStoryRegionText, getStoryTags, hasStoryTitle, parseStoryScript,
  remapStoryBodyPages, replaceStoryAuthorText, replaceStoryRegionText,
} from '../story/script';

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

function alignComposition(composition: PageComposition, materialized: boolean) {
  return {
    ...composition,
    materialized,
    image_regions: Object.fromEntries(composition.image_regions.map(region => [region.id, region])),
    text_regions: Object.fromEntries(composition.text_regions.map(region => [region.id, region])),
    decorations: Object.fromEntries((composition.decorations ?? []).map(layer => [layer.id, layer])),
    image_order: composition.image_regions.map(region => region.id),
    text_order: composition.text_regions.map(region => region.id),
    decoration_order: (composition.decorations ?? []).map(layer => layer.id),
    retired_region_ids: Object.fromEntries((composition.retired_region_ids || []).map(id => [id, true])),
  };
}

type AlignedComposition = ReturnType<typeof alignComposition>;

function alignProject(state: ProjectState, tracked: Set<string>, board: Storyboard) {
  const ids = board.page_ids;
  return {
    ...state,
    visible_images: Object.fromEntries(ids.map((id, index) => [id, state.visible_images[index]])),
    trashed_images: Object.fromEntries(state.trashed_images.map(image => [image, true])),
    last_modified: undefined,
    storyboard: { ...board, page_ids: undefined, illustration_baselines: undefined },
    image_adjustments: byPageId(state.image_adjustments, ids),
    page_settings: byPageId(state.page_settings, ids),
    page_text_overrides: byPageId(state.page_text_overrides, ids),
    languages: state.languages && Object.fromEntries(Object.entries(state.languages).map(([tag, language]) => [
      tag, { ...language, page_text_overrides: byPageId(language.page_text_overrides, ids) },
    ])),
    page_compositions: tracked.size ? Object.fromEntries(ids.flatMap(id => {
      if (!tracked.has(id)) return [];
      const stored = state.page_compositions?.[id];
      const composition = stored || getPageComposition(state, id);
      return composition ? [[id, alignComposition(composition, Boolean(stored))]] : [];
    })) : undefined,
  };
}

type AlignedProject = ReturnType<typeof alignProject>;

// A pin's history belongs to its reference. Merge the pair by stable slot so
// a concurrent re-pin cannot pick up accepted changes from a different image.
function reconcileBaselines(before: Storyboard, local: Storyboard, external: Storyboard,
  pageIds: string[], compositions: Record<string, PageComposition>) {
  const baselines: NonNullable<Storyboard['illustration_baselines']> = {};
  let conflict = false;
  if (!before.illustration_baselines && !local.illustration_baselines && !external.illustration_baselines) return { baselines, conflict };
  for (const pageId of pageIds) {
    const targets: Record<string, IllustrationBaseline> = {};
    const regionIds = compositions[pageId]?.image_regions.map(region => region.id) ?? [undefined];
    for (const regionId of regionIds) {
      const prior = getIllustrationBaseline(before, pageId, regionId);
      const mine = getIllustrationBaseline(local, pageId, regionId);
      const theirs = getIllustrationBaseline(external, pageId, regionId);
      const localChanged = !sameProjectValue(prior, mine);
      if (localChanged && !sameProjectValue(prior, theirs) && !sameProjectValue(mine, theirs)) conflict = true;
      const baseline = localChanged ? mine : theirs;
      if (baseline) targets[regionId ?? LEGACY_ILLUSTRATION_SLOT] = baseline;
    }
    if (Object.keys(targets).length) baselines[pageId] = targets;
  }
  return { baselines, conflict };
}

function orderedRegions<T extends { id: string }>(regions: Record<string, T>, order: string[]): T[] {
  return [...new Set([...order, ...Object.keys(regions)])].flatMap(id => regions[id] ? [regions[id]] : []);
}

function normalizeComposedScript(script: string, previous: string[], target: string[]): string | null {
  if (sameProjectValue(previous, target)) return script;
  if (previous[0] !== target[0] || hasStoryTitle(script) && previous[1] !== target[1]) return null;
  return remapStoryBodyPages(script, previous.length, target.length, oldIndex => {
    const index = target.indexOf(previous[oldIndex]);
    return index < 0 ? null : index;
  });
}

function regionContentAt(state: ProjectState, id: string, index: number) {
  const edition = (script: string, overrides: ProjectLanguage['region_text_overrides']) => {
    const parsed = parseStoryScript(script);
    return {
      slots: [...(parsed.pageRegions.get(index) || [])].sort(([a], [b]) => a - b),
      ...(index === 0 && { author: parsed.author }),
      overrides: Object.fromEntries(Object.entries(overrides || {}).filter(([key]) => key.startsWith(id + '/'))),
    };
  };
  return {
    languages: Object.fromEntries(Object.entries(state.languages || {}).map(([tag, language]) => [
      tag, edition(language.script, language.region_text_overrides),
    ])),
    legacy: state.global_script !== undefined
      ? edition(state.global_script, state.region_text_overrides) : undefined,
  };
}

/** Concurrent edits of different existing captions can be applied independently in the same edition. */
function mergeComposedScript(prior: string, mine: string, theirs: string) {
  if (sameProjectValue(prior, theirs) || mine === theirs) return { script: mine, conflict: false };
  if (prior === mine) return { script: theirs, conflict: false };
  const previous = parseStoryScript(prior);
  const local = parseStoryScript(mine);
  const external = parseStoryScript(theirs);
  if (previous.hasTitle !== local.hasTitle || local.hasTitle !== external.hasTitle) return { script: mine, conflict: true };
  const prefix = (script: string) => script.slice(0, getStoryTags(script)[0]?.index ?? script.length);
  let conflict = prefix(prior) !== prefix(theirs) && prefix(theirs) !== prefix(mine);
  let script = mine;
  let recognizedExternalChange = false;
  const pages = new Set([...previous.pageRegions.keys(), ...external.pageRegions.keys()]);
  for (const page of pages) {
    const before = previous.pageRegions.get(page);
    const after = external.pageRegions.get(page);
    for (const slot of new Set([...(before?.keys() || []), ...(after?.keys() || [])])) {
      const oldText = before?.get(slot);
      const newText = after?.get(slot);
      if (oldText === newText) continue;
      recognizedExternalChange = true;
      const localText = local.pageRegions.get(page)?.get(slot);
      if (localText === newText) continue;
      if (localText !== oldText) {
        conflict = true;
        continue;
      }
      script = newText === undefined ? clearStoryRegionText(script, page, slot)
        : replaceStoryRegionText(script, page, slot, newText, true);
    }
  }
  if (previous.author !== external.author) {
    recognizedExternalChange = true;
    if (local.author !== previous.author && local.author !== external.author) conflict = true;
    else if (local.author !== external.author) {
      script = external.author ? replaceStoryAuthorText(script, external.author) : clearStoryAuthorText(script);
    }
  }
  // An external rewrite without a parsed text change may carry intentional formatting or custom prose.
  return { script, conflict: conflict || !recognizedExternalChange };
}

/** Keep unflushed edits and rebase older native entry points against their preceding snapshot. */
export function reconcileExternalProject(base: ProjectState, local: ProjectState, external: ProjectState) {
  if (sameProjectValue(base, local)) return { state: { ...external, ...synchronizePageCompositionSources(external) }, conflict: false };
  const baseBoard = getStoryboard(base);
  const localBoard = getStoryboard(local);
  const externalBoard = getStoryboard(external);
  const baseIds = baseBoard.page_ids;
  const localIds = localBoard.page_ids;
  const externalIds = externalBoard.page_ids;
  const tracked = new Set([
    ...Object.keys(base.page_compositions || {}),
    ...Object.keys(local.page_compositions || {}),
    ...Object.keys(external.page_compositions || {}),
  ]);
  const localStructureChanged = !sameProjectValue(baseIds, localIds);
  const localDeletedPages = baseIds.some(id => !localIds.includes(id));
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

  for (const id of tracked) {
    const previous = baseIds.indexOf(id);
    if (previous < 0 || ids.includes(id)) continue;
    // A concurrent caption edit on a deleted page must not migrate to its successor.
    for (const [state, pages] of [[local, localIds], [external, externalIds]] as const) {
      const index = pages.indexOf(id);
      if (index >= 0 && !sameProjectValue(regionContentAt(base, id, previous), regionContentAt(state, id, index))) {
        conflict = true;
      }
    }
  }

  const merge = (prior: unknown, mine: unknown, theirs: unknown, key?: string): unknown => {
    if (sameProjectValue(prior, theirs) || sameProjectValue(mine, theirs)) return mine;
    // A page-only deletion deliberately leaves the raw manuscript in its
    // original numbered order. Preserve independent manuscript edits on that
    // order, without rebasing them to the new physical page collection.
    if (localDeletedPages && (key === 'script' || key === 'global_script') && sameProjectValue(prior, mine)) {
      if (sameProjectValue(baseIds, externalIds)) return theirs;
      conflict = true;
      return mine;
    }
    if (tracked.size && (key === 'script' || key === 'global_script')
      && typeof prior === 'string' && typeof mine === 'string' && typeof theirs === 'string') {
      const before = normalizeComposedScript(prior, baseIds, ids);
      const localScript = normalizeComposedScript(mine, localIds, ids);
      const externalScript = normalizeComposedScript(theirs, externalIds, ids);
      if (before !== null && localScript !== null && externalScript !== null) {
        const result = mergeComposedScript(before, localScript, externalScript);
        conflict ||= result.conflict;
        return result.script;
      }
    }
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
    if (key === 'decoration_order' && Array.isArray(mine) && Array.isArray(theirs)) {
      const before = Array.isArray(prior) ? prior : [];
      const reordered = (order: string[]) => !sameProjectValue(before.filter(id => order.includes(id)), order.filter(id => before.includes(id)));
      const localReordered = reordered(mine);
      const externalReordered = reordered(theirs);
      if (localReordered && externalReordered) conflict = true;
      return !localReordered && externalReordered ? [...new Set([...theirs, ...mine])] : [...new Set([...mine, ...theirs])];
    }
    if ((key === 'image_order' || key === 'text_order') && Array.isArray(mine) && Array.isArray(theirs)) {
      // Region creation/removal never reorders existing items. Preserve both independently added IDs.
      return [...new Set([...mine, ...theirs])];
    }
    conflict = true;
    return mine;
  };

  const prior = alignProject(base, tracked, baseBoard);
  const mine = alignProject(local, tracked, localBoard);
  const theirs = alignProject(external, tracked, externalBoard);
  const fields = new Set([...Object.keys(mine), ...Object.keys(theirs)]) as Set<keyof AlignedProject>;
  const merged = Object.fromEntries([...fields].map(field => [field, merge(prior[field], mine[field], theirs[field], field)])) as AlignedProject;
  const visibleImages = ids.map(id => merged.visible_images[id] ?? mine.visible_images[id] ?? theirs.visible_images[id]);
  const compositions: Record<string, PageComposition> = {};
  for (const id of ids) {
    const composition: AlignedComposition | undefined = merged.page_compositions?.[id];
    if (!composition?.materialized) continue;
    const { materialized: _, image_order, text_order, decoration_order, image_regions, text_regions, decorations, retired_region_ids, ...settings } = composition;
    void _;
    let images = orderedRegions(image_regions, image_order);
    let captions = orderedRegions(text_regions, text_order);
    const layers = orderedRegions(decorations, decoration_order);
    if (layers.length > MAX_PAGE_DECORATIONS) conflict = true;
    // Conflicting independent additions may claim the same custom ID or script slot.
    // Keep the local owner and report the conflict, while retaining every disjoint region.
    const localComposition = mine.page_compositions?.[id];
    const duplicateIds = new Set(images.filter(image => captions.some(caption => caption.id === image.id)).map(region => region.id));
    if (duplicateIds.size) {
      conflict = true;
      images = images.filter(region => !duplicateIds.has(region.id) || Boolean(localComposition?.image_regions[region.id]));
      captions = captions.filter(region => !duplicateIds.has(region.id) || !localComposition?.image_regions[region.id]);
    }
    const retired = new Set(Object.keys(retired_region_ids).filter(key => retired_region_ids[key]));
    const slots = new Set<number>();
    captions = captions.filter(region => {
      if (!slots.has(region.slot)) {
        slots.add(region.slot);
        return true;
      }
      conflict = true;
      retired.add(region.id);
      return false;
    });
    for (const region of [...images, ...captions]) retired.delete(region.id);
    compositions[id] = {
      ...settings, image_regions: images, text_regions: captions,
      ...(layers.length && { decorations: layers.slice(0, MAX_PAGE_DECORATIONS) }),
      ...(retired.size && { retired_region_ids: [...retired] }),
    };
  }
  const pruneOverrides = (overrides: ProjectLanguage['region_text_overrides']) => overrides
    && Object.fromEntries(Object.entries(overrides).filter(([key, value]) => {
      const [pageId, regionId] = key.split('/');
      return value && compositions[pageId]?.text_regions.some(region => region.id === regionId);
    }));
  const imageAdjustments = byPageIndex(merged.image_adjustments, ids);
  ids.forEach((id, index) => { if (compositions[id] && imageAdjustments) delete imageAdjustments[String(index)]; });
  const baselineMerge = reconcileBaselines(baseBoard, localBoard, externalBoard, ids, compositions);
  conflict ||= baselineMerge.conflict;
  const state: ProjectState = {
    ...merged,
    last_modified: external.last_modified,
    visible_images: visibleImages,
    trashed_images: Object.keys(merged.trashed_images).filter(image => merged.trashed_images[image]),
    storyboard: getStoryboard({
      visible_images: visibleImages,
      page_compositions: compositions,
      storyboard: { ...merged.storyboard, page_ids: ids, illustration_baselines: baselineMerge.baselines },
    }),
    image_adjustments: imageAdjustments,
    page_settings: byPageIndex(merged.page_settings, ids),
    page_text_overrides: byPageIndex(merged.page_text_overrides, ids),
    page_compositions: Object.keys(compositions).length ? compositions : undefined,
    region_text_overrides: pruneOverrides(merged.region_text_overrides),
    languages: merged.languages && Object.fromEntries(Object.entries(merged.languages).flatMap(([tag, language]) => (
      language ? [[tag, { ...language, page_text_overrides: byPageIndex(language.page_text_overrides, ids),
        region_text_overrides: pruneOverrides(language.region_text_overrides) }]] : []
    ))),
  };
  Object.assign(state, synchronizePageCompositionSources(state));
  // Each branch already records its own discarded artwork (and may have
  // expired older entries). Add only assets whose final owner was lost in the
  // merge itself, such as a conflicting new illustration or shared last use.
  const priorAssets = getProjectAssetSources(base);
  const localAssets = getProjectAssetSources(local);
  const externalAssets = getProjectAssetSources(external);
  const retainedAssets = getProjectAssetSources(state);
  const trash = new Set(state.trashed_images);
  const candidates = new Set([...getActiveArtworkSources(base), ...getActiveArtworkSources(local), ...getActiveArtworkSources(external)]);
  for (const source of candidates) {
    if (!retainedAssets.has(source) && (!priorAssets.has(source) || localAssets.has(source) && externalAssets.has(source))) {
      trash.add(source);
    }
  }
  state.trashed_images = normalizeArtworkTrash({ ...state, trashed_images: [...trash] });
  return { state, conflict };
}

export function nextProjectRevision(previous: string): string {
  const priorTime = Date.parse(previous);
  return new Date(Number.isFinite(priorTime) ? Math.max(Date.now(), priorTime + 1) : Date.now()).toISOString();
}
