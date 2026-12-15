import { changePageCollection, replacePageArtwork } from '../editor/pageCollection';
import { getProjectLanguage, getProjectLanguageTags, updateProjectLanguage } from '../project/languages';
import type { ImageAdjustments, PageTextOverride, ProjectLanguage, ProjectState, TextSettings } from '../project/model';
import { isPagePrintOnly } from '../project/pageSettings';
import { getStoryboard, isStoryPlaceholder, newStoryPageId, storyPlaceholder } from '../project/storyboard';
import { hasStoryTitle, parseStoryScript, replaceStoryPageText } from '../story/script';
import { effectsFromMode, normalizeTextReadabilityStrength } from '../text-design/effects';
import type { StudioAction } from './contract';

type PageEdit = Extract<StudioAction, { type: 'edit' }>;
export type IllustrationRequest = Extract<StudioAction, { type: 'illustrate' }>;
type PagePlan = Extract<StudioAction, { type: 'paginate' }>;

function formatPlan(action: PagePlan): string {
  const blocks = [`[Cover]\n${action.cover.trim()}`];
  if (action.author.trim()) blocks.push(`[Author]\n${action.author.trim()}`);
  if (action.title !== null) blocks.push(`[Title]\n${action.title.trim()}`);
  action.pages.forEach((page, i) => blocks.push(`[${i + 1}]\n${page.text.trim()}`));
  return blocks.join('\n\n');
}

function paginate(state: ProjectState, language: string, action: PagePlan, allowRepagination: boolean): ProjectState {
  if (getProjectLanguageTags(state).length !== 1 || (state.visible_images.length > 0 && (!allowRepagination
      || state.visible_images.some((image, index) => !isStoryPlaceholder(image) || isPagePrintOnly(state, index))))) {
    throw new Error('STUDIO_PAGINATION_WOULD_REPLACE_PAGES');
  }
  const board = getStoryboard(state);
  const previous = parseStoryScript(getProjectLanguage(state, language).script);
  const previousBodyStart = previous.hasTitle ? 2 : 1;
  const byText = new Map<string, number[]>();
  for (let i = previousBodyStart; i < board.page_ids.length; i += 1) {
    const text = previous.pageText.get(i) || '';
    const indexes = byText.get(text) || [];
    indexes.push(i);
    byText.set(text, indexes);
  }

  const kept = new Map<number, number>();
  const ids: string[] = [];
  const scenes: Record<string, string> = {};
  const append = (oldIndex: number | undefined, scene?: string) => {
    const oldId = oldIndex === undefined ? undefined : board.page_ids[oldIndex];
    const id = oldId || newStoryPageId(true);
    if (oldId && oldIndex !== undefined) kept.set(oldIndex, ids.length);
    ids.push(id);
    const description = scene ?? board.scenes[id];
    if (description) scenes[id] = description;
  };

  append(0);
  if (action.title !== null) append(previous.hasTitle ? 1 : undefined);
  action.pages.forEach(page => {
    const candidates = byText.get(page.text.trim());
    const matchingScene = candidates?.findIndex(i => (board.scenes[board.page_ids[i]] || '') === page.scene) ?? -1;
    const priorIndex = matchingScene >= 0 ? candidates!.splice(matchingScene, 1)[0]
      : candidates?.length === 1 ? candidates.shift() : undefined;
    append(priorIndex, page.scene);
  });
  const images = ids.map(storyPlaceholder);
  const next = {
    ...state,
    ...changePageCollection(state, images, oldIndex => kept.get(oldIndex) ?? null, ids),
    storyboard: { ...board, page_ids: ids, scenes },
  };
  return { ...next, ...updateProjectLanguage(next, language, { script: formatPlan(action) }) };
}

function textStyleEdit(action: PageEdit, settings: TextSettings, seed: number): TextSettings {
  const changes: TextSettings = {};
  if (action.offsetX !== undefined) changes.offset_x = action.offsetX;
  if (action.offsetY !== undefined) changes.offset_y = action.offsetY;
  if (action.color !== undefined) changes.text_color = action.color;
  if (action.maxWidth !== undefined) changes.max_width_percent = action.maxWidth;
  if (action.strength !== undefined) changes.readability_strength = action.strength;
  if (action.readability !== undefined) {
    changes.readability_mode = action.readability;
    const strength = normalizeTextReadabilityStrength(action.strength ?? settings.readability_strength);
    changes.text_effects = { ...effectsFromMode(action.readability, strength), seed };
  } else if (action.strength !== undefined && settings.text_effects) {
    changes.text_effects = { ...settings.text_effects, strength: action.strength };
  }
  return changes;
}

function editPage(state: ProjectState, language: string, index: number, action: PageEdit): ProjectState {
  if (Math.abs(action.offsetX ?? 0) > (state.canvas_width || 1024)
      || Math.abs(action.offsetY ?? 0) > (state.canvas_height || 1024)) {
    throw new Error('STUDIO_OFFSET_OUT_OF_BOUNDS');
  }
  const key = String(index);
  const next: ProjectState = { ...state };
  const content = getProjectLanguage(state, language);
  const languageUpdates: Partial<ProjectLanguage> = {};
  if (action.text !== undefined) languageUpdates.script = replaceStoryPageText(content.script, index, action.text);
  const frontKey = index === 0 ? 'cover_text_settings' : index === 1 && hasStoryTitle(content.script) ? 'title_text_settings' : null;
  const override = content.page_text_overrides?.[key];
  const settings = frontKey ? content[frontKey] : { ...content.inner_text_settings, ...override };
  const style = textStyleEdit(action, settings || {}, index + 1);
  if (Object.keys(style).length > 0) {
    if (frontKey) {
      languageUpdates[frontKey] = { ...settings, ...style };
    } else {
      const pageStyle: PageTextOverride = {
        offset_x: content.inner_text_settings?.offset_x ?? 0,
        offset_y: content.inner_text_settings?.offset_y ?? 0,
        ...override,
        ...style,
      };
      languageUpdates.page_text_overrides = { ...content.page_text_overrides, [key]: pageStyle };
    }
  }
  if (Object.keys(languageUpdates).length > 0) Object.assign(next, updateProjectLanguage(state, language, languageUpdates));

  const imageChanges: ImageAdjustments = {};
  if (action.brightness !== undefined) imageChanges.brightness = action.brightness;
  if (action.exposure !== undefined) imageChanges.exposure = action.exposure;
  if (action.temperature !== undefined) imageChanges.temperature = action.temperature;
  if (action.scale !== undefined) imageChanges.scale = action.scale;
  if (Object.keys(imageChanges).length > 0) {
    next.image_adjustments = { ...state.image_adjustments, [key]: { ...state.image_adjustments?.[key], ...imageChanges } };
  }
  if (action.scene !== undefined) {
    const board = getStoryboard(state);
    const scenes = { ...board.scenes };
    if (action.scene.trim()) scenes[action.pageId] = action.scene;
    else delete scenes[action.pageId];
    next.storyboard = { ...board, scenes };
  }
  return next;
}

/** Validate all targets and compute one immutable edit before any caller commits it. */
export function applyStudioBatch(
  project: ProjectState,
  language: string,
  actions: StudioAction[],
  allowRepagination = false,
) {
  let state = project;
  let selectedPageId: string | undefined;
  const illustrations: IllustrationRequest[] = [];
  const queuedIds = new Set<string>();
  for (const action of actions) {
    const board = getStoryboard(state);
    if (action.type === 'style') {
      state = { ...state, storyboard: { ...board, style: action.style } };
    } else if (action.type === 'materials') {
      state = { ...state, storyboard: {
        ...board,
        source: action.source ?? board.source,
        references: action.references === undefined ? board.references : [...new Set(action.references)],
        characters: action.characters?.map(character => ({ ...character, name: character.name.trim() })) ?? board.characters,
      } };
    } else if (action.type === 'paginate') {
      state = paginate(state, language, action, allowRepagination);
      selectedPageId = state.storyboard?.page_ids[0];
    } else {
      const index = board.page_ids.indexOf(action.pageId);
      if (index < 0) throw new Error(`STUDIO_PAGE_MISSING: ${action.pageId}`);
      if (action.type === 'select') selectedPageId = action.pageId;
      else if (isPagePrintOnly(state, index)) throw new Error(`STUDIO_PRINT_ONLY_PAGE: ${action.pageId}`);
      else if (action.type === 'edit') state = editPage(state, language, index, action);
      else if (action.type === 'artwork') state = { ...state, ...replacePageArtwork(state, index, action.filename) };
      else if (!queuedIds.has(action.pageId)) {
        queuedIds.add(action.pageId);
        illustrations.push(action);
      } else {
        throw new Error(`STUDIO_DUPLICATE_ILLUSTRATION: ${action.pageId}`);
      }
    }
  }
  const resultIds = getStoryboard(state).page_ids;
  if (illustrations.some(action => !resultIds.includes(action.pageId))) throw new Error('STUDIO_PAGE_MISSING');
  return { state, selectedPageId, illustrations };
}
