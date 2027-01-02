import { invoke } from '@tauri-apps/api/core';
import type { ArtworkTransfer } from './artworkTransfer';
import { applyScriptStructure, retainScriptBodySlots } from '../editor/scriptStructure';
import { planScriptPages } from '../editor/scriptPages';
import { getPageInsertionRange } from '../editor/pageCollection';
import { clearStoryAuthorText, clearStoryRegionText, getStoryPageRole, getStoryTags, parseStoryScript,
  replaceStoryAuthorText, replaceStoryRegionText } from '../story/script';
import { buildStoryPages } from '../utils/storyPageRenderer';
import { effectsFromLegacyMode } from '../text-design/effects';
import { sameProjectValue } from './history';
import { getDefaultProjectLanguage, getProjectLanguage, getProjectLanguageTags, resolveProjectLanguageState } from './languages';
import { getPageComposition, getArtworkTrashAfterChange, MAX_PAGE_REGIONS_PER_KIND, pageCompositionSource,
  regionTextKey } from './pageComposition';
import type { PageComposition, PageTextOverride, ProjectLanguage, ProjectState, RegionTextOverride } from './model';
import { getStoryboard, IMPLICIT_IMAGE_REGION_ID, LEGACY_ILLUSTRATION_SLOT, storyPlaceholder } from './storyboard';

export type ProjectVersionKind = 'edit' | 'structure' | 'raw' | 'restore' | 'checkpoint';

export interface ProjectVersionPageChange {
  page_id: string;
  before: number | null;
  after: number | null;
  content_changed: boolean;
}

export interface ProjectVersionSummary {
  id: string;
  at: number;
  kind: ProjectVersionKind;
  changes: ProjectVersionPageChange[];
  pageIds?: string[];
  pin: { label: string; pageId: string | null } | null;
  artworkTransfer?: ArtworkTransfer;
}

export interface ProjectVersionPreview {
  summary: ProjectVersionSummary;
  state: ProjectState;
  missingAssets: string[];
}

export interface ProjectVersionCatalog {
  versions: ProjectVersionSummary[];
  limitMib: number;
}

export function getProjectVersion(workspaceId: string, id: string, pageId?: string, options?: { regionId?: string; strict?: boolean }) {
  return invoke<ProjectVersionPreview>('get_project_version', { workspaceId, id, pageId, ...options });
}

function setEntry<T>(entries: Record<string, T> | undefined, key: string, value?: T) {
  const next = { ...entries };
  if (value === undefined) delete next[key];
  else next[key] = value;
  return next;
}

function pageRole(state: ProjectState, index: number) {
  return getStoryPageRole(index, parseStoryScript(getProjectLanguage(state).script).hasTitle);
}

export function versionRestoreTarget(state: ProjectState, pageId: string, regionId?: string) {
  const board = getStoryboard(state);
  const index = board.page_ids.indexOf(pageId);
  if (index < 0) return null;
  const composition = getPageComposition(state, pageId);
  if (regionId) return composition?.image_regions.find(region => region.id === regionId) ?? null;
  const prefix = pageId + '/';
  const editions = Object.fromEntries(getProjectLanguageTags(state).map(tag => {
    const edition = getProjectLanguage(state, tag);
    const parsed = parseStoryScript(edition.script);
    return [tag, {
      captions: [...(parsed.pageRegions.get(index) ?? [])],
      author: index === 0 ? parsed.author || state.author_name : undefined,
      pageStyle: edition.page_text_overrides?.[String(index)],
      regionStyles: Object.fromEntries(Object.entries(edition.region_text_overrides ?? {}).filter(([key]) => key.startsWith(prefix))),
    }];
  }));
  return { composition, editions, scene: board.scenes[pageId], source: state.visible_images[index],
    settings: state.page_settings?.[String(index)], image: state.image_adjustments?.[String(index)] };
}

export function suggestRestoreSlot(current: ProjectState, historical: ProjectState, pageId: string) {
  const live = getStoryboard(current).page_ids;
  const old = getStoryboard(historical).page_ids;
  const previousIndex = old.indexOf(pageId);
  const right = old.slice(previousIndex + 1).find(id => live.includes(id));
  const left = old.slice(0, previousIndex).reverse().find(id => live.includes(id));
  const { first, last } = getPageInsertionRange(current);
  const slot = right ? live.indexOf(right) : left ? live.indexOf(left) + 1 : previousIndex;
  return Math.min(last, Math.max(first, slot));
}

function restoreTitle(current: ProjectState, pageId: string): ProjectState {
  const primary = getDefaultProjectLanguage(current);
  const script = getProjectLanguage(current, primary).script.replace(/\[0(\.\d+)?\]/g, '[Cover$1]');
  const at = getStoryTags(script).find(tag => /^\d/.test(tag.key))?.index ?? script.length;
  const plan = planScriptPages(current, primary, script.slice(0, at).trimEnd() + '\n\n[Title]\n\n' + script.slice(at));
  if (!plan.ok || plan.added !== 1 || plan.removed !== 0) throw new Error('VERSION_HISTORY_TITLE_CONFLICT');
  const next = { ...current, ...plan.updates };
  const storyboard = getStoryboard(next);
  storyboard.page_ids[1] = pageId;
  const visible_images = [...next.visible_images];
  visible_images[1] = storyPlaceholder(pageId);
  return { ...next, storyboard, visible_images };
}

function stateWithRestoredSlot(current: ProjectState, historical: ProjectState, pageId: string, oldIndex: number, requested?: number) {
  const ids = getStoryboard(current).page_ids;
  if (ids.includes(pageId)) return current;
  switch (pageRole(historical, oldIndex)) {
    case 'cover':
      if (ids.length) throw new Error('VERSION_HISTORY_TITLE_CONFLICT');
      return { ...current, visible_images: [storyPlaceholder(pageId)], storyboard: { ...getStoryboard(current), page_ids: [pageId] } };
    case 'title':
      if (ids.length < 1 || pageRole(current, 1) === 'title') throw new Error('VERSION_HISTORY_TITLE_CONFLICT');
      return restoreTitle(current, pageId);
    case 'body': {
      const index = requested ?? suggestRestoreSlot(current, historical, pageId);
      const { first, last } = getPageInsertionRange(current);
      if (!Number.isInteger(index) || index < first || index > last) throw new Error('STALE_PROJECT_STATE');
      const anchor = ids[index];
      return applyScriptStructure(current, getDefaultProjectLanguage(current),
        [{ action: 'insert', ...(anchor && { at: { pageId: anchor, side: 'before' } }) }], pageId).state;
    }
  }
}

function restorePageScript(script: string, historicalScript: string, index: number, oldIndex: number, legacyAuthor?: string): string {
  const prior = parseStoryScript(historicalScript);
  const saved = prior.pageRegions.get(oldIndex);
  for (const slot of parseStoryScript(script).pageRegions.get(index)?.keys() ?? []) {
    if (!saved?.has(slot)) script = clearStoryRegionText(script, index, slot);
  }
  for (const [slot, caption] of saved ?? []) script = replaceStoryRegionText(script, index, slot, caption, true);
  if (index === 0) {
    const author = prior.author || (!getStoryTags(historicalScript).some(tag => ['author', '作者'].includes(tag.key.toLowerCase())) ? legacyAuthor : undefined);
    script = author ? replaceStoryAuthorText(script, author) : clearStoryAuthorText(script);
  }
  return script;
}

function copyPageRegionOverrides(live: ProjectLanguage, historical: ProjectLanguage, pageId: string) {
  const prefix = pageId + '/';
  return Object.fromEntries([
    ...Object.entries(live.region_text_overrides ?? {}).filter(([key]) => !key.startsWith(prefix)),
    ...Object.entries(historical.region_text_overrides ?? {}).filter(([key]) => key.startsWith(prefix)),
  ]);
}

function visualDefaults(content: ProjectLanguage, role: ReturnType<typeof pageRole>) {
  if (role === 'cover') return [content.cover_text_settings, content.author_text_settings];
  if (role === 'title') return [content.title_text_settings];
  return [content.inner_text_settings];
}

function effectiveRegionStyles(historical: ProjectState, tag: string, index: number, pageId: string,
  composition: PageComposition, overrides: Record<string, RegionTextOverride>) {
  const page = buildStoryPages(resolveProjectLanguageState(historical, tag))[index];
  const layers = [...page.textLayers, ...(page.hiddenTextLayers ?? []), ...(page.emptyLegacyTextLayers ?? [])];
  for (const region of composition.text_regions) {
    const layer = layers.find(layer => layer.id === region.id)
      ?? layers.find(layer => region.role === 'author' ? layer.id === 'author' : region.slot === 1 && layer.id === 'main');
    if (!layer) continue;
    const style: PageTextOverride = {
      font_family: layer.fontFamily, font_weight: layer.fontWeight, font_size: layer.fontSize,
      simulate_bold: layer.simulateBold ?? false,
      line_height: layer.lineHeightFactor, text_color: layer.color, text_align: layer.alignment,
      punctuation_spacing: layer.punctuationSpacing,
      optical_quote_alignment: layer.opticalQuoteAlignment,
      max_width_percent: layer.maxWidthPercent, offset_x: layer.offsetX, offset_y: layer.offsetY,
      readability_mode: layer.readabilityMode, readability_strength: layer.readabilityStrength,
      text_effects: layer.effects ?? effectsFromLegacyMode(layer.readabilityMode, layer.readabilityStrength),
    };
    const key = regionTextKey(pageId, region.id);
    overrides[key] = { ...overrides[key], style };
  }
}

function retainRetiredRegions(current: PageComposition | undefined, historical: PageComposition | undefined) {
  if (!historical || !current) return historical;
  const kept = new Set([...historical.image_regions, ...historical.text_regions].map(region => region.id));
  const retired = [...new Set([
    ...(current.retired_region_ids ?? []), ...(historical.retired_region_ids ?? []),
    ...[...current.image_regions, ...current.text_regions].map(region => region.id),
  ])].filter(id => !kept.has(id));
  return { ...historical, ...(retired.length && { retired_region_ids: retired }) };
}

export function restoreVersionPage(current: ProjectState, historical: ProjectState, pageId: string, insertion?: number): ProjectState {
  const oldBoard = getStoryboard(historical);
  const oldIndex = oldBoard.page_ids.indexOf(pageId);
  if (oldIndex < 0) throw new Error('PAGE_NOT_FOUND');
  const base = stateWithRestoredSlot(current, historical, pageId, oldIndex, insertion);
  const board = getStoryboard(base);
  const index = board.page_ids.indexOf(pageId);
  const historicalTags = getProjectLanguageTags(historical);
  const currentTags = getProjectLanguageTags(base);
  const oldRole = pageRole(historical, oldIndex);
  const liveRole = pageRole(base, index);
  const defaultsChanged = new Set(currentTags.filter(tag => historicalTags.includes(tag) &&
    !sameProjectValue(visualDefaults(getProjectLanguage(historical, tag), oldRole), visualDefaults(getProjectLanguage(base, tag), liveRole))));
  const oldComposition = historical.page_compositions?.[pageId] ?? (defaultsChanged.size > 0 ? getPageComposition(historical, pageId) : undefined);
  const composition = retainRetiredRegions(base.page_compositions?.[pageId], oldComposition);
  const languages = Object.fromEntries(currentTags.map(tag => {
    const live = getProjectLanguage(base, tag);
    if (!historicalTags.includes(tag)) return [tag, live] as const;
    const saved = getProjectLanguage(historical, tag);
    const script = retainScriptBodySlots(base, tag, restorePageScript(live.script, saved.script, index, oldIndex, historical.author_name));
    const region_text_overrides = copyPageRegionOverrides(live, saved, pageId);
    if (composition && defaultsChanged.has(tag)) effectiveRegionStyles(historical, tag, oldIndex, pageId, composition, region_text_overrides);
    return [tag, { ...live, script, page_text_overrides: setEntry(live.page_text_overrides, String(index), saved.page_text_overrides?.[String(oldIndex)]),
      region_text_overrides }] as const;
  }));
  const visible_images = [...base.visible_images];
  visible_images[index] = composition ? pageCompositionSource(composition, pageId, historical.visible_images[oldIndex])
    : historical.visible_images[oldIndex];
  const next = {
    ...base, visible_images, languages,
    ...(index === 0 && { author_name: historical.author_name }),
    page_compositions: setEntry(base.page_compositions, pageId, composition),
    page_settings: setEntry(base.page_settings, String(index), historical.page_settings?.[String(oldIndex)]),
    image_adjustments: setEntry(base.image_adjustments, String(index), composition ? undefined : historical.image_adjustments?.[String(oldIndex)]),
    storyboard: {
      ...board,
      scenes: setEntry(board.scenes, pageId, oldBoard.scenes[pageId]),
      illustration_baselines: setEntry(board.illustration_baselines, pageId, oldBoard.illustration_baselines?.[pageId]),
      illustration_continuity: setEntry(board.illustration_continuity, pageId, oldBoard.illustration_continuity?.[pageId]),
    },
  };
  return { ...next, trashed_images: getArtworkTrashAfterChange(current, next) };
}

export function restoreVersionFrame(current: ProjectState, historical: ProjectState, pageId: string, regionId: string): ProjectState {
  const oldComposition = getPageComposition(historical, pageId);
  const frame = oldComposition?.image_regions.find(region => region.id === regionId);
  const currentComposition = getPageComposition(current, pageId);
  if (!frame || !currentComposition) throw new Error('REGION_NOT_FOUND');
  const board = getStoryboard(current);
  const index = board.page_ids.indexOf(pageId);
  const oldBoard = getStoryboard(historical);
  const oldKey = historical.page_compositions?.[pageId] ? regionId : LEGACY_ILLUSTRATION_SLOT;
  const legacy = !current.page_compositions?.[pageId] && regionId === IMPLICIT_IMAGE_REGION_ID;
  const owner = legacy ? LEGACY_ILLUSTRATION_SLOT : regionId;
  const baselines = setEntry(board.illustration_baselines?.[pageId], owner, oldBoard.illustration_baselines?.[pageId]?.[oldKey]);
  const continuity = setEntry(board.illustration_continuity?.[pageId], owner, oldBoard.illustration_continuity?.[pageId]?.[oldKey]);
  board.illustration_baselines = setEntry(board.illustration_baselines, pageId, baselines);
  board.illustration_continuity = setEntry(board.illustration_continuity, pageId, continuity);
  const visible_images = [...current.visible_images];
  if (legacy) {
    const source = historical.visible_images[getStoryboard(historical).page_ids.indexOf(pageId)];
    visible_images[index] = frame.source ?? (oldComposition?.image_regions.length === 1 && source?.startsWith('blank://') ? source : storyPlaceholder(pageId));
    board.scenes = setEntry(board.scenes, pageId, frame.scene || undefined);
    const next = { ...current, storyboard: board, visible_images,
      image_adjustments: setEntry(current.image_adjustments, String(index), frame.adjustments) };
    return { ...next, trashed_images: getArtworkTrashAfterChange(current, next) };
  }
  const saved = current.page_compositions?.[pageId] ?? currentComposition;
  const position = saved.image_regions.findIndex(region => region.id === regionId);
  if (position < 0 && (saved.image_regions.length >= MAX_PAGE_REGIONS_PER_KIND || saved.text_regions.some(region => region.id === regionId))) {
    throw new Error('VERSION_HISTORY_FRAME_CONFLICT');
  }
  const image_regions = [...saved.image_regions];
  if (position < 0) {
    image_regions.push(frame);
    if (!current.page_compositions?.[pageId]) {
      const previous = board.illustration_baselines?.[pageId]?.[LEGACY_ILLUSTRATION_SLOT];
      const previousContinuity = board.illustration_continuity?.[pageId]?.[LEGACY_ILLUSTRATION_SLOT];
      if (previous) baselines[IMPLICIT_IMAGE_REGION_ID] = previous;
      if (previousContinuity) continuity[IMPLICIT_IMAGE_REGION_ID] = previousContinuity;
      delete baselines[LEGACY_ILLUSTRATION_SLOT];
      delete continuity[LEGACY_ILLUSTRATION_SLOT];
    }
  } else {
    image_regions[position] = { ...frame, rect: image_regions[position].rect, name: image_regions[position].name };
  }
  const composition: PageComposition = { ...saved, image_regions,
    ...(position < 0 && { preset: 'free', retired_region_ids: saved.retired_region_ids?.filter(id => id !== regionId) }) };
  visible_images[index] = pageCompositionSource(composition, pageId, current.visible_images[index]);
  const next = { ...current, storyboard: board, visible_images,
    image_adjustments: setEntry(current.image_adjustments, String(index)),
    page_compositions: setEntry(current.page_compositions, pageId, composition) };
  return { ...next, trashed_images: getArtworkTrashAfterChange(current, next) };
}
