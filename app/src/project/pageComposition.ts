import { decorationAssetSources, MAX_PAGE_DECORATIONS } from './decorations';
import type {
  PageComposition, PageImageRegion, PageLayoutPreset, PageRegionEdit, PageRegionKind,
  PageTextOverride, PageTextRegion, ProjectLanguage, ProjectState, RegionRect, RegionTextOverride, TextSettings,
} from './model';
import { PAGE_LAYOUT_PRESETS } from './model';
import { getProjectLanguage, getProjectLanguageTags, updateProjectLanguage } from './languages';
import { getIllustrationBaseline, getStoryboard, IMPLICIT_IMAGE_REGION_ID, storyboardStyleReferences, storyPlaceholder } from './storyboard';
import { blankPageSource } from './pageSettings';
import {
  clearStoryAuthorText, clearStoryRegionText, getStoryPageRole, getStoryTags, parseStoryScript,
  replaceStoryAuthorText, replaceStoryRegionText,
} from '../story/script';

export type {
  PageComposition, PageImageRegion, PageLayoutPreset, PageRegionEdit, PageRegionKind, PageTextRegion,
  RegionRect, RegionTextOverride,
} from './model';

export const MAX_PAGE_REGIONS_PER_KIND = 16;
export const MIN_PAGE_REGION_SIZE = .01;
const FULL_PAGE: RegionRect = { x: 0, y: 0, width: 1, height: 1 };
const CAPTION_RECT: RegionRect = { x: 0.05, y: 0.68, width: 0.9, height: 0.28 };
const AUTHOR_RECT: RegionRect = { x: 0.05, y: 0.91, width: 0.9, height: 0.07 };
const NEW_IMAGE_RECT: RegionRect = { x: 0.15, y: 0.15, width: 0.7, height: 0.7 };
const LAYOUTS = new Set<string>(PAGE_LAYOUT_PRESETS);
// Both the canvas and publication renderer resolve many regions from the same immutable script.
// Keep cache entries private so callers cannot mutate the parsed text maps.
const scriptCache = new Map<string, ReturnType<typeof parseStoryScript>>();
const pageIndexes = new WeakMap<ProjectState, Map<string, number>>();

function parsedStory(script: string) {
  const cached = scriptCache.get(script);
  if (cached) return cached;
  const parsed = parseStoryScript(script);
  if (scriptCache.size >= 16) {
    const oldest = scriptCache.keys().next().value;
    if (oldest !== undefined) scriptCache.delete(oldest);
  }
  scriptCache.set(script, parsed);
  return parsed;
}

export function isPageRegionId(id: unknown): id is string {
  return typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(id)
    && !Object.prototype.hasOwnProperty.call(Object.prototype, id);
}

export function newPageRegionId(kind: PageRegionKind): string {
  return kind + '-' + crypto.randomUUID();
}

/** A caption can cross a side of the page while retaining a selectable overlap. */
export function regionHorizontalLimits(width: number, kind: PageRegionKind = 'image') {
  return kind === 'text' ? { min: MIN_PAGE_REGION_SIZE - width, max: 1 - MIN_PAGE_REGION_SIZE }
    : { min: 0, max: 1 - width };
}

/** Reject out-of-bounds geometry instead of quietly replacing a different area. */
export function getRegionRect(previous: RegionRect, changes?: Partial<RegionRect>, kind: PageRegionKind = 'image'): RegionRect {
  if (!changes) return { ...previous };
  if (Object.keys(changes).some(key => !['x', 'y', 'width', 'height'].includes(key))) {
    throw new Error('INVALID_REGION_RECT');
  }
  const { x, y, width, height } = { ...previous, ...changes };
  const limits = regionHorizontalLimits(Math.min(width, 1), kind);
  if (![x, y, width, height].every(Number.isFinite) || y < 0 || width < MIN_PAGE_REGION_SIZE || height < MIN_PAGE_REGION_SIZE
    || width > 1 + 1e-9 || x < limits.min - (kind === 'text' ? 1e-9 : 0) || x > limits.max + 1e-9 || y + height > 1 + 1e-9) {
    throw new Error('INVALID_REGION_RECT');
  }
  const boundedWidth = Math.min(width, 1);
  const boundedHeight = Math.min(height, 1);
  return { x: Math.max(limits.min, Math.min(x, limits.max)), y: Math.min(y, 1 - boundedHeight),
    width: boundedWidth, height: boundedHeight };
}

export function regionTextKey(pageId: string, regionId: string): string {
  return pageId + '/' + regionId;
}

function languageContent(state: ProjectState, language?: string): ProjectLanguage {
  // Rendering also accepts a state returned by resolveProjectLanguageState for a non-default edition.
  if (!language && typeof state.global_script === 'string') {
    return {
      script: state.global_script, cover_text_settings: state.cover_text_settings,
      title_text_settings: state.title_text_settings, inner_text_settings: state.inner_text_settings,
      author_text_settings: state.author_text_settings, page_text_overrides: state.page_text_overrides,
      region_text_overrides: state.region_text_overrides, publication_metadata: state.publication_metadata,
    };
  }
  return getProjectLanguage(state, language);
}

function pageIndex(state: ProjectState, pageId: string): number {
  let indexes = pageIndexes.get(state);
  if (!indexes) {
    indexes = new Map(getStoryboard(state).page_ids.map((id, index) => [id, index]));
    pageIndexes.set(state, indexes);
  }
  return indexes.get(pageId) ?? -1;
}

function allScripts(state: ProjectState): string[] {
  return [...new Set([
    ...Object.values(state.languages || {}).map(content => content.script),
    ...(typeof state.global_script === 'string' ? [state.global_script] : []),
  ])];
}

export function isArtworkSource(source?: string): source is string {
  return typeof source === 'string' && Boolean(source) && !source.startsWith('blank://');
}

function existingIds(composition: PageComposition): Set<string> {
  return new Set([
    ...(composition.retired_region_ids || []),
    ...composition.image_regions.map(region => region.id),
    ...composition.text_regions.map(region => region.id),
  ]);
}

function availableId(composition: PageComposition, kind: PageRegionKind, start = 1): string {
  const used = existingIds(composition);
  let index = start;
  let id = kind + '-' + index;
  while (used.has(id)) id = kind + '-' + ++index;
  return id;
}

function availableSlot(regions: PageTextRegion[]): number {
  const slots = new Set(regions.map(region => region.slot));
  let slot = 1;
  while (slots.has(slot)) slot += 1;
  return slot;
}

function defaultImageRegion(id: string, name: string, rect: RegionRect = NEW_IMAGE_RECT): PageImageRegion {
  return { id, name, rect: { ...rect }, scene: '', fit: 'cover' };
}

function defaultTextRegion(id: string, slot: number, rect: RegionRect = CAPTION_RECT, explicit = true): PageTextRegion {
  return { id, name: 'Text ' + slot, rect: { ...rect }, slot, ...(explicit && { auto_height: true }) };
}

function defaultAuthorRegion(id: string, explicit = true): PageTextRegion {
  return { ...defaultTextRegion(id, 0, AUTHOR_RECT, explicit), name: 'Author', role: 'author' };
}

export function hasPageComposition(state: ProjectState, pageId: string): boolean {
  return Object.prototype.hasOwnProperty.call(state.page_compositions || {}, pageId);
}

export function requiresPageComposition(state: ProjectState, pageId: string, language?: string): boolean {
  if (hasPageComposition(state, pageId)) return true;
  const index = pageIndex(state, pageId);
  if (index < 0) return false;
  const scripts = new Set([...allScripts(state), languageContent(state, language).script]);
  return [...scripts].some(script => [...(parsedStory(script).pageRegions.get(index)?.keys() || [])].some(slot => slot > 1));
}

function implicitComposition(state: ProjectState, pageId: string, index: number): PageComposition {
  const source = state.visible_images[index];
  const adjustments = state.image_adjustments?.[String(index)];
  const storedScene = state.storyboard?.scenes?.[pageId];
  const scene = typeof storedScene === 'string' ? storedScene : '';
  const image: PageImageRegion = {
    id: IMPLICIT_IMAGE_REGION_ID, name: 'Image 1', rect: { ...FULL_PAGE }, scene, fit: 'contain',
    ...(isArtworkSource(source) && { source }), ...(adjustments && { adjustments: { ...adjustments } }),
  };
  const text: PageTextRegion[] = [{ ...defaultTextRegion('text-1', 1, CAPTION_RECT, false), legacy_layout: true }];
  if (index === 0) text.push({ ...defaultAuthorRegion('author', false), legacy_layout: true });
  return {
    image_regions: [image], text_regions: text, preset: 'single',
    ...(adjustments?.bg_color && { background_color: adjustments.bg_color }),
  };
}

function cloneComposition(composition: PageComposition): PageComposition {
  return {
    ...composition,
    image_regions: composition.image_regions.map(region => ({ ...region, rect: { ...region.rect },
      ...(region.adjustments && { adjustments: { ...region.adjustments } }) })),
    text_regions: composition.text_regions.map(region => ({ ...region, rect: { ...region.rect } })),
    ...(composition.decorations && { decorations: composition.decorations.map(layer => ({ ...layer, rect: { ...layer.rect } })) }),
    ...(composition.retired_region_ids && { retired_region_ids: [...composition.retired_region_ids] }),
  };
}

/** Missing script-only slots remain visible even before their geometry has been saved. */
function addScriptRegions(state: ProjectState, index: number, composition: PageComposition, language?: string) {
  const slots = new Set<number>();
  let hasAuthor = index === 0 && Boolean(state.author_name);
  for (const script of new Set([...allScripts(state), languageContent(state, language).script])) {
    const parsed = parsedStory(script);
    for (const [slot, text] of parsed.pageRegions.get(index) || []) {
      if (slot > 1 || text) slots.add(slot);
    }
    if (index === 0 && parsed.author) hasAuthor = true;
  }
  const missing = [...slots].sort((a, b) => a - b).filter(slot => !composition.text_regions.some(region => region.slot === slot));
  const columns = Math.max(1, Math.ceil(Math.sqrt(missing.length / 3)));
  const rows = Math.max(1, Math.ceil(missing.length / columns));
  missing.forEach((slot, i) => {
    const width = 0.96 / columns;
    const height = 0.62 / rows;
    const rect = {
      x: 0.02 + (i % columns) * width,
      y: 0.02 + Math.floor(i / columns) * height,
      width: width * 0.96,
      height: height * 0.94,
    };
    const id = availableId(composition, 'text', slot);
    // Read-only script-derived geometry remains compatible with older books.
    composition.text_regions.push(defaultTextRegion(id, slot, rect, false));
  });
  if (hasAuthor && !composition.text_regions.some(region => region.role === 'author')) {
    const id = existingIds(composition).has('author') ? availableId(composition, 'text') : 'author';
    composition.text_regions.push(defaultAuthorRegion(id, false));
  }
}

/** Logical slots and shared geometry, before the edition's individual rectangles are applied. */
export function getSharedPageComposition(state: ProjectState, pageId: string, language?: string): PageComposition | undefined {
  const index = pageIndex(state, pageId);
  if (index < 0) return undefined;
  const stored = state.page_compositions?.[pageId];
  const composition = stored ? cloneComposition(stored) : implicitComposition(state, pageId, index);
  addScriptRegions(state, index, composition, language);
  return composition;
}

/** Effective canonical or legacy composition, with geometry resolved for the selected edition. */
export function getPageComposition(state: ProjectState, pageId: string, language?: string): PageComposition | undefined {
  const composition = getSharedPageComposition(state, pageId, language);
  if (!composition) return undefined;
  const overrides = languageContent(state, language).region_text_overrides;
  for (const region of composition.text_regions) {
    const rect = overrides?.[regionTextKey(pageId, region.id)]?.rect;
    if (rect) {
      region.rect = { ...rect };
      delete region.legacy_layout;
    }
  }
  return composition;
}

/** A legacy frame can grow automatically unless an older local box relies on its fixed height. */
export function canMakeLegacyTextGeometryAutomatic(state: ProjectState, pageId: string, regionId: string): boolean {
  const stored = state.page_compositions?.[pageId]?.text_regions.find(region => region.id === regionId);
  if (!stored || stored.auto_height === true) return true;
  const key = regionTextKey(pageId, regionId);
  return !getProjectLanguageTags(state).some(language => Boolean(getProjectLanguage(state, language).region_text_overrides?.[key]?.rect));
}

export function getPageRegionText(state: ProjectState, pageId: string, region: PageTextRegion, language?: string): string {
  const index = pageIndex(state, pageId);
  if (index < 0) return '';
  const script = languageContent(state, language).script;
  const parsed = parsedStory(script);
  if (region.role === 'author') {
    return parsed.author || (!getStoryTags(script).some(tag => ['author', '作者'].includes(tag.key.toLowerCase())) ? state.author_name || '' : '');
  }
  return parsed.pageRegions.get(index)?.get(region.slot) ?? '';
}

export function getPageRegionTextStyle(state: ProjectState, pageId: string, region: PageTextRegion, language?: string): {
  settings?: TextSettings;
  overrides?: PageTextOverride;
} {
  const index = pageIndex(state, pageId);
  const content = languageContent(state, language);
  const role = getStoryPageRole(index, parsedStory(content.script).hasTitle);
  const settings = region.role === 'author' ? content.author_text_settings
    : role === 'cover' ? content.cover_text_settings
    : role === 'title' ? content.title_text_settings : content.inner_text_settings;
  const legacy = region.slot === 1 && role === 'body' ? content.page_text_overrides?.[String(index)] : undefined;
  const local = content.region_text_overrides?.[regionTextKey(pageId, region.id)]?.style;
  return { settings, overrides: legacy || local ? { ...legacy, ...local } : undefined };
}

/** The representative is only used for physical ordering and legacy entry points. */
export function pageCompositionSource(composition: PageComposition, pageId: string, previousSource?: string): string {
  return composition.image_regions.find(region => isArtworkSource(region.source))?.source
    || (previousSource?.startsWith('blank://') ? previousSource
      : pageId.startsWith('draft-') ? storyPlaceholder(pageId) : blankPageSource(pageId));
}

export function getActiveArtworkSources(state: ProjectState): Set<string> {
  const sources = new Set<string>();
  getStoryboard(state).page_ids.forEach((id, index) => {
    const composition = state.page_compositions?.[id];
    if (composition) {
      composition.image_regions.forEach(region => { if (isArtworkSource(region.source)) sources.add(region.source); });
      decorationAssetSources(composition).forEach(source => sources.add(source));
    } else if (isArtworkSource(state.visible_images[index])) {
      sources.add(state.visible_images[index]);
    }
  });
  return sources;
}

export function getProjectAssetSources(state: ProjectState): Set<string> {
  const storyboard = getStoryboard(state);
  return new Set([
    ...getActiveArtworkSources(state), ...storyboardStyleReferences(storyboard),
    ...storyboard.characters.flatMap(character => character.reference ? [character.reference] : []),
    ...Object.values(storyboard.illustration_baselines || {}).flatMap(page => Object.values(page).map(pin => pin.reference)),
  ]);
}

/** Trash is ordered from oldest to newest; only the latest unreferenced assets are recoverable. */
export const ARTWORK_TRASH_LIMIT = 30;

function recentArtworkTrash(sources: string[], active: Set<string>): string[] {
  return [...new Set([...sources].reverse().filter(source => isArtworkSource(source) && !active.has(source)))]
    .slice(0, ARTWORK_TRASH_LIMIT).reverse();
}

export function normalizeArtworkTrash(state: ProjectState): string[] {
  return recentArtworkTrash(state.trashed_images || [], getProjectAssetSources(state));
}

/** Keep all shared region assets live, and trash artwork only after its last owner is gone. */
export function getArtworkTrashAfterChange(before: ProjectState, after: ProjectState): string[] {
  const active = getProjectAssetSources(after);
  const recorded = new Set(after.trashed_images || []);
  const discarded = [...getActiveArtworkSources(before)].filter(source => !active.has(source) && !recorded.has(source));
  return recentArtworkTrash([...(after.trashed_images || []), ...discarded], active);
}

/** Restore the physical page projection after merging or migrating a project. */
export function synchronizePageCompositionSources(state: ProjectState): Pick<ProjectState, 'visible_images' | 'trashed_images'> {
  if (!state.page_compositions) return { visible_images: state.visible_images, trashed_images: normalizeArtworkTrash(state) };
  const visible_images = getStoryboard(state).page_ids.map((id, i) => {
    const composition = state.page_compositions?.[id];
    return composition ? pageCompositionSource(composition, id, state.visible_images[i]) : state.visible_images[i];
  });
  return { visible_images, trashed_images: normalizeArtworkTrash({ ...state, visible_images }) };
}

export function applyPageComposition(state: ProjectState, pageId: string, composition: PageComposition): Partial<ProjectState> {
  const index = pageIndex(state, pageId);
  if (index < 0) throw new Error('PAGE_NOT_FOUND');
  validatePageComposition(composition, index);
  const imageAdjustments = { ...state.image_adjustments };
  // The original page adjustments are inherited by the first image when materialized.
  delete imageAdjustments[String(index)];
  const storyboard = getStoryboard(state);
  const implicitBaseline = !hasPageComposition(state, pageId) && getIllustrationBaseline(storyboard, pageId);
  if (implicitBaseline && composition.image_regions.some(region => region.id === IMPLICIT_IMAGE_REGION_ID)) {
    storyboard.illustration_baselines = { ...storyboard.illustration_baselines, [pageId]: { [IMPLICIT_IMAGE_REGION_ID]: implicitBaseline } };
  }
  const next = {
    ...state,
    storyboard,
    page_compositions: { ...state.page_compositions, [pageId]: composition },
    visible_images: [...state.visible_images],
    image_adjustments: imageAdjustments,
  };
  next.visible_images[index] = pageCompositionSource(composition, pageId, state.visible_images[index]);
  if (next.storyboard.illustration_continuity || next.storyboard.illustration_baselines) next.storyboard = getStoryboard(next);
  return {
    storyboard: next.storyboard, page_compositions: next.page_compositions, visible_images: next.visible_images,
    image_adjustments: next.image_adjustments, trashed_images: getArtworkTrashAfterChange(state, next),
  };
}

function validatePageComposition(composition: PageComposition, index: number) {
  const ids = new Set<string>();
  const slots = new Set<number>();
  for (const id of composition.retired_region_ids || []) {
    if (!isPageRegionId(id) || ids.has(id)) throw new Error('INVALID_PAGE_COMPOSITION');
    ids.add(id);
  }
  for (const [kind, regions] of [['image', composition.image_regions], ['text', composition.text_regions]] as const) {
    for (const region of regions) {
      if (!isPageRegionId(region.id) || ids.has(region.id)) throw new Error('INVALID_PAGE_COMPOSITION');
      ids.add(region.id);
      checkedName(region.name);
      getRegionRect(FULL_PAGE, region.rect, kind);
    }
  }
  for (const region of composition.text_regions) {
    if (!Number.isSafeInteger(region.slot) || region.slot < 0 || slots.has(region.slot)
      || (region.role === 'author') !== (region.slot === 0) || region.slot === 0 && index !== 0
      || region.auto_height !== undefined && typeof region.auto_height !== 'boolean') {
      throw new Error('INVALID_PAGE_COMPOSITION');
    }
    slots.add(region.slot);
  }
  if ((composition.decorations?.length ?? 0) > MAX_PAGE_DECORATIONS) throw new Error('TOO_MANY_DECORATIONS');
  for (const layer of composition.decorations ?? []) {
    if (!isPageRegionId(layer.id) || ids.has(layer.id) || (!layer.shape && !layer.source)) throw new Error('INVALID_PAGE_COMPOSITION');
    ids.add(layer.id);
    getRegionRect(FULL_PAGE, layer.rect);
  }
}

function layoutCell(preset: PageLayoutPreset, count: number, position: number): RegionRect {
  const columns = preset === 'columns' ? count : preset === 'rows' ? 1 : Math.ceil(Math.sqrt(count));
  const rows = Math.ceil(count / columns);
  const column = position % columns;
  const row = Math.floor(position / columns);
  const left = column === 0 ? 0 : 0.005;
  const right = column === columns - 1 ? 0 : 0.005;
  const top = row === 0 ? 0 : 0.005;
  const bottom = row === rows - 1 ? 0 : 0.005;
  return { x: column / columns + left, y: row / rows + top,
    width: 1 / columns - left - right, height: 1 / rows - top - bottom };
}

function captionInCell(cell: RegionRect, author: boolean): RegionRect {
  const bottom = cell.y + cell.height >= 0.999 && author;
  return {
    x: cell.x + cell.width * 0.05,
    y: cell.y + cell.height * (bottom ? 0.59 : 0.68),
    width: cell.width * 0.9,
    height: cell.height * (bottom ? 0.22 : 0.28),
  };
}

export function isPageLayoutPreset(value: unknown): value is PageLayoutPreset {
  return typeof value === 'string' && LAYOUTS.has(value);
}

type DiagonalLayoutPreset = Extract<PageLayoutPreset, 'diagonal-down' | 'diagonal-up'>;

export function isDiagonalLayoutPreset(preset: PageLayoutPreset): preset is DiagonalLayoutPreset {
  return preset === 'diagonal-down' || preset === 'diagonal-up';
}

/** Alternate a rectangular illustration and an opposite caption from top to bottom. */
export function diagonalLayoutRects(preset: DiagonalLayoutPreset, count: number, position: number, author = false) {
  const top = 0.035;
  const end = author ? 0.89 : 0.965;
  const gap = 0.012;
  const rowHeight = (end - top - (count - 1) * gap) / count;
  if (rowHeight * 0.76 < 0.01) throw new Error('TOO_MANY_PAGE_REGIONS');
  const y = top + position * (rowHeight + gap);
  const imageLeft = (position % 2 === 0) === (preset === 'diagonal-down');
  return {
    image: { x: imageLeft ? 0.035 : 0.405, y, width: 0.56, height: rowHeight },
    text: { x: imageLeft ? 0.63 : 0.035, y: y + rowHeight * 0.12, width: 0.335, height: rowHeight * 0.76 },
  };
}

function consolidatePageCaptions(script: string, index: number): string {
  const slots = [...(parsedStory(script).pageRegions.get(index)?.entries() || [])].sort(([left], [right]) => left - right);
  const secondary = slots.filter(([slot]) => slot > 1);
  if (!secondary.length) return script;
  const merged = slots.map(([, text]) => text.trim()).filter(Boolean).join('\n');
  let next = replaceStoryRegionText(script, index, 1, merged);
  for (const [slot] of secondary) next = clearStoryRegionText(next, index, slot);
  return next;
}

function collapseRegionOverrides(overrides: ProjectLanguage['region_text_overrides'], pageId: string,
  retired: string[], primaryId: string): ProjectLanguage['region_text_overrides'] {
  if (!overrides) return overrides;
  const next = { ...overrides };
  for (const id of retired) delete next[regionTextKey(pageId, id)];
  const key = regionTextKey(pageId, primaryId);
  if (next[key]?.rect) {
    const primary = { ...next[key] };
    delete primary.rect;
    if (primary.style || primary.formatting) next[key] = primary;
    else delete next[key];
  }
  return next;
}

function collapseSingleLayout(state: ProjectState, pageId: string, composition: PageComposition,
  keepImageRegionId?: string): Partial<ProjectState> {
  const index = pageIndex(state, pageId);
  const image = composition.image_regions.find(region => region.id === keepImageRegionId)
    ?? composition.image_regions.find(region => isArtworkSource(region.source))
    ?? composition.image_regions[0] ?? defaultImageRegion(availableId(composition, 'image'), 'Image 1');
  const captions = composition.text_regions.filter(region => region.role !== 'author').sort((left, right) => left.slot - right.slot);
  const author = composition.text_regions.find(region => region.role === 'author');
  const primary = captions[0] ?? defaultTextRegion(availableId(composition, 'text'), 1);
  const discarded = composition.image_regions.filter(region => region.id !== image.id);
  const retired = [...discarded.map(region => region.id), ...captions.filter(region => region.id !== primary.id).map(region => region.id)];
  image.rect = { ...FULL_PAGE };
  primary.slot = 1;
  primary.rect = captionInCell(FULL_PAGE, Boolean(author));
  makeTextGeometryExplicit(primary, state.page_compositions?.[pageId]?.text_regions.some(region => region.id === primary.id) === true);
  composition.image_regions = [image];
  composition.text_regions = author ? [primary, author] : [primary];
  if (retired.length) composition.retired_region_ids = [...(composition.retired_region_ids || []), ...retired];
  const updates = applyPageComposition(state, pageId, composition);
  if (!isArtworkSource(image.source) && discarded.some(region => isArtworkSource(region.source))) {
    updates.visible_images![index] = storyPlaceholder(pageId);
  }
  return {
    ...updates,
    ...(state.languages && { languages: Object.fromEntries(Object.entries(state.languages).map(([tag, content]) => [
      tag, { ...content, script: consolidatePageCaptions(content.script, index),
        ...(content.region_text_overrides && { region_text_overrides: collapseRegionOverrides(content.region_text_overrides, pageId, retired, primary.id) }) },
    ])) }),
    ...(typeof state.global_script === 'string' && { global_script: consolidatePageCaptions(state.global_script, index) }),
    ...(state.region_text_overrides && { region_text_overrides: collapseRegionOverrides(state.region_text_overrides, pageId, retired, primary.id) }),
  };
}

export function setPageLayout(state: ProjectState, pageId: string, preset: PageLayoutPreset,
  keepImageRegionId?: string): Partial<ProjectState> {
  if (!isPageLayoutPreset(preset)) throw new Error('INVALID_PAGE_LAYOUT');
  if (keepImageRegionId !== undefined && (preset !== 'single' || !isPageRegionId(keepImageRegionId))) throw new Error('INVALID_PAGE_LAYOUT');
  const composition = getSharedPageComposition(state, pageId);
  if (!composition) throw new Error('PAGE_NOT_FOUND');
  if (keepImageRegionId !== undefined && !composition.image_regions.some(region => region.id === keepImageRegionId)) {
    throw new Error('REGION_NOT_FOUND');
  }
  const storedTextIds = new Set(state.page_compositions?.[pageId]?.text_regions.map(region => region.id));
  composition.preset = preset;
  if (preset === 'free') return applyPageComposition(state, pageId, composition);
  if (preset === 'single' && (composition.image_regions.length > 1
    || composition.text_regions.filter(region => region.role !== 'author').length > 1
    || composition.text_regions.some(region => region.role !== 'author' && region.slot !== 1))) {
    return collapseSingleLayout(state, pageId, composition, keepImageRegionId);
  }
  const count = preset === 'single' ? 1 : preset === 'grid' ? 4 : 2;
  while (composition.image_regions.length < count) {
    const id = availableId(composition, 'image');
    composition.image_regions.push(defaultImageRegion(id, 'Image ' + (composition.image_regions.length + 1)));
  }
  while (composition.text_regions.filter(region => region.role !== 'author').length < count) {
    const slot = availableSlot(composition.text_regions);
    composition.text_regions.push(defaultTextRegion(availableId(composition, 'text', slot), slot));
  }
  const captions = composition.text_regions.filter(region => region.role !== 'author');
  const author = composition.text_regions.find(region => region.role === 'author');
  const cells = Math.max(composition.image_regions.length, captions.length);
  const hasAuthor = Boolean(author);
  composition.image_regions.forEach((region, i) => {
    region.rect = isDiagonalLayoutPreset(preset)
      ? diagonalLayoutRects(preset, cells, i, hasAuthor).image : layoutCell(preset, cells, i);
  });
  captions.forEach((region, i) => {
    if (preset === 'single' && region.legacy_layout) return;
    region.rect = isDiagonalLayoutPreset(preset)
      ? diagonalLayoutRects(preset, cells, i, hasAuthor).text : captionInCell(layoutCell(preset, cells, i), hasAuthor);
    makeTextGeometryExplicit(region, storedTextIds.has(region.id));
  });
  if (author && preset !== 'single') {
    author.rect = { ...AUTHOR_RECT };
    makeTextGeometryExplicit(author, storedTextIds.has(author.id));
  }
  return applyPageComposition(state, pageId, composition);
}

function makeTextGeometryExplicit(region: PageTextRegion, wasStored: boolean) {
  if (region.auto_height === undefined && (region.legacy_layout || !wasStored)) region.auto_height = true;
  delete region.legacy_layout;
}

function checkedName(name: string): string {
  if (typeof name !== 'string' || !name.trim() || name.length > 120 || name.includes('\0')) {
    throw new Error('INVALID_REGION_NAME');
  }
  return name.trim();
}

function validateTextEdit(edit: PageRegionEdit) {
  if (edit.text !== undefined && (typeof edit.text !== 'string' || getStoryTags(edit.text).length)) {
    throw new Error('INVALID_STORY_TAGS');
  }
}

export function normalizeTextRotation(rotation = 0): number {
  if (!Number.isFinite(rotation)) return 0;
  const degrees = rotation % 360;
  return degrees < -180 ? degrees + 360 : degrees >= 180 ? degrees - 360 : degrees || 0;
}

function cleanRegionOverride(overrides: ProjectLanguage['region_text_overrides'], key: string) {
  if (!overrides || !Object.prototype.hasOwnProperty.call(overrides, key)) return overrides;
  const result = { ...overrides };
  delete result[key];
  return result;
}

function clearTextRegion(state: ProjectState, pageId: string, index: number, region: PageTextRegion): ProjectState {
  const key = regionTextKey(pageId, region.id);
  const clear = (script: string) => region.role === 'author'
    ? clearStoryAuthorText(script) : clearStoryRegionText(script, index, region.slot);
  return {
    ...state,
    ...(state.languages && { languages: Object.fromEntries(Object.entries(state.languages).map(([tag, content]) => [
      tag, { ...content, script: clear(content.script), region_text_overrides: cleanRegionOverride(content.region_text_overrides, key) },
    ])) }),
    ...(typeof state.global_script === 'string' && { global_script: clear(state.global_script) }),
    ...(state.region_text_overrides && { region_text_overrides: cleanRegionOverride(state.region_text_overrides, key) }),
    ...(region.role === 'author' && state.author_name && { author_name: '' }),
  };
}

function editTextRegion(
  state: ProjectState, pageId: string, index: number, language: string, region: PageTextRegion, edit: PageRegionEdit,
): ProjectState {
  validateTextEdit(edit);
  const content = getProjectLanguage(state, language);
  const key = regionTextKey(pageId, region.id);
  const previous = content.region_text_overrides?.[key];
  const changes: Partial<ProjectLanguage> = {};
  if (edit.text !== undefined) {
    changes.script = region.role === 'author' ? replaceStoryAuthorText(content.script, edit.text)
      : replaceStoryRegionText(content.script, index, region.slot, edit.text);
  }
  if (edit.clear_language_rect && edit.language_rect) throw new Error('INVALID_REGION_RECT');
  if (edit.style || edit.language_rect || edit.clear_language_rect) {
    const override: RegionTextOverride = {
      ...previous,
      ...(edit.style && { style: { ...previous?.style, ...edit.style } }),
      ...(edit.language_rect && { rect: getRegionRect(previous?.rect || region.rect, edit.language_rect, 'text') }),
    };
    if (edit.clear_language_rect) delete override.rect;
    changes.region_text_overrides = { ...content.region_text_overrides };
    if (override.rect || override.style || override.formatting) changes.region_text_overrides[key] = override;
    else delete changes.region_text_overrides[key];
  }
  if (!Object.keys(changes).length) return state;
  if (state.languages && Object.keys(state.languages).length) {
    return { ...state, ...updateProjectLanguage(state, language, changes) };
  }
  return {
    ...state,
    ...(changes.script !== undefined && { global_script: changes.script }),
    ...(changes.region_text_overrides && { region_text_overrides: changes.region_text_overrides }),
    ...(region.role === 'author' && edit.text === '' && state.author_name && { author_name: '' }),
  };
}

/** Apply a batch of explicitly targeted region edits as one undoable project patch. */
export function applyPageRegionEdits(
  state: ProjectState, pageId: string, language: string, edits: PageRegionEdit[],
): Partial<ProjectState> {
  const index = pageIndex(state, pageId);
  const composition = getSharedPageComposition(state, pageId, language);
  if (!composition || index < 0) throw new Error('PAGE_NOT_FOUND');
  if (!getProjectLanguageTags(state).includes(language)) throw new Error('LANGUAGE_NOT_FOUND');
  const storedTextIds = new Set(state.page_compositions?.[pageId]?.text_regions.map(region => region.id));
  let next = state;
  let artworkCleared = false;
  for (const edit of edits) {
    if (!isPageRegionId(edit.id) || !['image', 'text'].includes(edit.kind)
      || !['create', 'update', 'remove'].includes(edit.action)) throw new Error('INVALID_REGION_EDIT');
    if (edit.auto_height !== undefined && (typeof edit.auto_height !== 'boolean'
      || edit.kind !== 'text' || edit.action === 'remove')) throw new Error('INVALID_REGION_EDIT');
    if (edit.rotation !== undefined && (!Number.isFinite(edit.rotation) || Math.abs(edit.rotation) > 180
      || edit.kind !== 'text' || edit.action === 'remove')) throw new Error('INVALID_REGION_EDIT');
    if (Object.prototype.hasOwnProperty.call(edit, 'source') || (edit.clear_artwork !== undefined
      && (edit.clear_artwork !== true || edit.kind !== 'image' || edit.action !== 'update'
        || Object.keys(edit).some(key => !['id', 'kind', 'action', 'clear_artwork'].includes(key))))) {
      throw new Error('INVALID_REGION_EDIT');
    }
    const image = composition.image_regions.find(region => region.id === edit.id);
    const text = composition.text_regions.find(region => region.id === edit.id);
    const existing = edit.kind === 'image' ? image : text;
    if (edit.action === 'create') {
      if (existingIds(composition).has(edit.id)) throw new Error('REGION_ID_ALREADY_USED');
    } else if (!existing) {
      throw new Error('REGION_NOT_FOUND');
    }
    if (edit.clear_artwork) {
      if (image && image.source !== undefined) {
        delete image.source;
        artworkCleared = true;
      }
      continue;
    }
    if (edit.action === 'remove') {
      composition.image_regions = composition.image_regions.filter(region => region.id !== edit.id);
      composition.text_regions = composition.text_regions.filter(region => region.id !== edit.id);
      composition.retired_region_ids = [...(composition.retired_region_ids || []), edit.id];
      if (text) next = clearTextRegion(next, pageId, index, text);
      composition.preset = 'free';
      continue;
    }
    if (edit.kind === 'image') {
      if (edit.text !== undefined || edit.style || edit.language_rect || edit.clear_language_rect || edit.role || edit.slot !== undefined) {
        throw new Error('INVALID_IMAGE_REGION_EDIT');
      }
      if (edit.fit !== undefined && edit.fit !== 'cover' && edit.fit !== 'contain') throw new Error('INVALID_REGION_FIT');
      if (edit.scene !== undefined && (typeof edit.scene !== 'string' || edit.scene.includes('\0'))) throw new Error('INVALID_REGION_SCENE');
      if (edit.adjustments && Object.values(edit.adjustments).some(value => typeof value === 'number' && !Number.isFinite(value))) {
        throw new Error('INVALID_IMAGE_ADJUSTMENTS');
      }
      if (!image && composition.image_regions.length >= MAX_PAGE_REGIONS_PER_KIND) throw new Error('TOO_MANY_PAGE_REGIONS');
      const region = image || defaultImageRegion(edit.id, 'Image ' + (composition.image_regions.length + 1));
      if (edit.name !== undefined) region.name = checkedName(edit.name);
      if (edit.rect) region.rect = getRegionRect(region.rect, edit.rect);
      if (edit.scene !== undefined) region.scene = edit.scene;
      if (edit.fit !== undefined) region.fit = edit.fit;
      if (edit.adjustments) region.adjustments = { ...region.adjustments, ...edit.adjustments };
      if (!image) composition.image_regions.push(region);
    } else {
      if (edit.scene !== undefined || edit.fit !== undefined || edit.adjustments) throw new Error('INVALID_TEXT_REGION_EDIT');
      if (!text && composition.text_regions.length >= MAX_PAGE_REGIONS_PER_KIND) throw new Error('TOO_MANY_PAGE_REGIONS');
      const role = text?.role || edit.role;
      const slot = text?.slot ?? (role === 'author' ? 0 : edit.slot ?? availableSlot(composition.text_regions));
      if ((edit.slot !== undefined && edit.slot !== slot) || (edit.role && edit.role !== role)
        || (text && edit.role && text.role !== edit.role) || (role && role !== 'author')
        || (role === 'author' ? index !== 0 || slot !== 0 : !Number.isSafeInteger(slot) || slot < 1)
        || (!text && composition.text_regions.some(region => region.slot === slot))) throw new Error('INVALID_STORY_REGION_SLOT');
      const region = text || (role === 'author' ? defaultAuthorRegion(edit.id) : defaultTextRegion(edit.id, slot));
      if (edit.name !== undefined) region.name = checkedName(edit.name);
      if (edit.rect) {
        region.rect = getRegionRect(region.rect, edit.rect, 'text');
        makeTextGeometryExplicit(region, storedTextIds.has(region.id));
      }
      if (edit.auto_height !== undefined) {
        region.auto_height = edit.auto_height;
        // Local geometry activates only the selected edition. Other editions
        // without their own rect still render their saved legacy positions.
        if (!edit.language_rect) delete region.legacy_layout;
      }
      if (edit.rotation !== undefined) {
        const rotation = normalizeTextRotation(edit.rotation);
        if (rotation) region.rotation = rotation;
        else delete region.rotation;
      }
      if (!text) composition.text_regions.push(region);
      next = editTextRegion(next, pageId, index, language, region, edit);
    }
    if (edit.action === 'create' || edit.rect) composition.preset = 'free';
  }
  if (!artworkCleared && edits.length > 0 && edits.every(edit => edit.clear_artwork)) return {};
  const changes = applyPageComposition(state, pageId, composition);
  if (artworkCleared && !composition.image_regions.some(region => isArtworkSource(region.source))) {
    // The layout remains available for drawing again, including a legacy page
    // whose last artwork was just detached from its implicit image region.
    changes.visible_images![index] = storyPlaceholder(pageId);
  }
  return {
    ...changes,
    ...(next.languages !== state.languages && { languages: next.languages }),
    ...(next.global_script !== state.global_script && { global_script: next.global_script }),
    ...(next.region_text_overrides !== state.region_text_overrides && { region_text_overrides: next.region_text_overrides }),
    ...(next.author_name !== state.author_name && { author_name: next.author_name }),
  };
}

/** Candidate/import adoption changes only the exact image region that owns the target. */
export function adoptPageRegionArtwork(
  state: ProjectState, pageId: string, regionId: string, source: string, scene?: string,
): Partial<ProjectState> {
  if (!isArtworkSource(source) || /[\\/\0]/.test(source) || source === '.' || source === '..') {
    throw new Error('INVALID_REGION_ARTWORK');
  }
  const composition = getSharedPageComposition(state, pageId);
  const region = composition?.image_regions.find(item => item.id === regionId);
  if (!composition || !region) throw new Error('REGION_NOT_FOUND');
  region.source = source;
  if (scene !== undefined) region.scene = scene;
  return applyPageComposition(state, pageId, composition);
}
