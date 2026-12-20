import { changePageCollection, replacePageArtwork } from '../editor/pageCollection';
import { getProjectLanguage, getProjectLanguageTags, updateProjectLanguage } from '../project/languages';
import type { ImageAdjustments, PageTextOverride, ProjectLanguage, ProjectState, TextSettings } from '../project/model';
import { canRepaginatePlaceholder, isPagePrintOnly } from '../project/pageSettings';
import { getStoryboard, newStoryPageId, storyPlaceholder } from '../project/storyboard';
import { getStoryPageRole, hasStoryTitle, parseStoryScript, replaceStoryAuthorText, replaceStoryPageText } from '../story/script';
import { effectsFromLegacyMode, effectsFromMode, normalizeEffects, normalizeTextReadabilityStrength, resolveTextReadabilityMode } from '../text-design/effects';
import { getStudioFontOptions, type StudioFontOption } from '../utils/fonts';
import { isStudioFontEditAllowed, isStudioPageEditScopeAllowed, parseStudioActions, type StudioAction, type StudioPageEdit } from './contract';

type PageEdit = StudioPageEdit;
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
  const previous = parseStoryScript(getProjectLanguage(state, language).script);
  if (getProjectLanguageTags(state).length !== 1 || (state.visible_images.length > 0 && (!allowRepagination
      || state.visible_images.some((image, index) => {
        const role = getStoryPageRole(index, previous.hasTitle);
        return !canRepaginatePlaceholder(image, role, isPagePrintOnly(state, index));
      })))) {
    throw new Error('STUDIO_PAGINATION_WOULD_REPLACE_PAGES');
  }
  const board = getStoryboard(state);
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
  // Legacy title pages may have generic blank assets. Keep the existing placeholder with the retained title ID and settings.
  if (action.title !== null && previous.hasTitle && state.visible_images[1]?.startsWith('blank://')) images[1] = state.visible_images[1];
  const next = {
    ...state,
    ...changePageCollection(state, images, oldIndex => kept.get(oldIndex) ?? null, ids),
    storyboard: { ...board, page_ids: ids, scenes },
  };
  return { ...next, ...updateProjectLanguage(next, language, { script: formatPlan(action) }) };
}

function typographyEdit(action: PageEdit): TextSettings {
  const changes: TextSettings = {};
  if (action.fontFamily !== undefined) changes.font_family = action.fontFamily;
  if (action.fontSize !== undefined) changes.font_size = action.fontSize;
  if (action.fontWeight !== undefined) changes.font_weight = action.fontWeight;
  if (action.lineHeight !== undefined) changes.line_height = action.lineHeight;
  return changes;
}

function textStyleEdit(action: PageEdit, settings: TextSettings, seed: number): TextSettings {
  const changes: TextSettings = {};
  if (action.offsetX !== undefined) changes.offset_x = action.offsetX;
  if (action.offsetY !== undefined) changes.offset_y = action.offsetY;
  if (action.color !== undefined) changes.text_color = action.color;
  if (action.alignment !== undefined) changes.text_align = action.alignment;
  if (action.maxWidth !== undefined) changes.max_width_percent = action.maxWidth;
  if (action.strength !== undefined) changes.readability_strength = action.strength;
  if (action.readability !== undefined) changes.readability_mode = action.readability;
  const hasEffectPatch = action.outlineStrength !== undefined || action.haloStrength !== undefined
    || action.backdropTint !== undefined || action.backdropFeather !== undefined;
  if (action.readability !== undefined || hasEffectPatch || (action.strength !== undefined && settings.text_effects)) {
    const strength = normalizeTextReadabilityStrength(action.strength ?? settings.text_effects?.strength ?? settings.readability_strength);
    let effects = action.readability !== undefined
      ? { ...effectsFromMode(action.readability, strength), seed }
      : settings.text_effects ?? { ...effectsFromLegacyMode(resolveTextReadabilityMode(settings), strength), seed };
    effects = { ...effects };
    if (action.strength !== undefined) {
      effects.strength = action.strength;
      if (action.readability === undefined && effects.backdrop === 'none') {
        if (effects.outline > 0 && effects.halo === 0) effects.outline = action.strength;
        if (effects.halo > 0 && effects.outline === 0) effects.halo = action.strength;
      }
    }
    if (action.outlineStrength !== undefined) effects.outline = action.outlineStrength;
    if (action.haloStrength !== undefined) effects.halo = action.haloStrength;
    if (action.backdropTint !== undefined) effects.color = action.backdropTint;
    if (action.backdropFeather !== undefined) effects.feather = action.backdropFeather;
    changes.text_effects = normalizeEffects(effects);
  }
  return changes;
}

function effectiveBodySettings(shared?: TextSettings, override?: PageTextOverride): TextSettings {
  const explicit = Object.entries(override ?? {}).filter(([, value]) => value != null);
  return { ...shared, ...Object.fromEntries(explicit) };
}

function imageStyleEdit(action: PageEdit): ImageAdjustments {
  const changes: ImageAdjustments = {};
  if (action.brightness !== undefined) changes.brightness = action.brightness;
  if (action.exposure !== undefined) changes.exposure = action.exposure;
  if (action.temperature !== undefined) changes.temperature = action.temperature;
  if (action.scale !== undefined) changes.scale = action.scale;
  if (action.imageOffsetX !== undefined) changes.offset_x = action.imageOffsetX;
  if (action.imageOffsetY !== undefined) changes.offset_y = action.imageOffsetY;
  if (action.highlights !== undefined) changes.highlights = action.highlights;
  if (action.shadows !== undefined) changes.shadows = action.shadows;
  if (action.contrast !== undefined) changes.contrast = action.contrast;
  if (action.saturation !== undefined) changes.saturate = action.saturation;
  if (action.tint !== undefined) changes.tint = action.tint;
  if (action.canvasColor !== undefined) changes.bg_color = action.canvasColor;
  if (action.removeColor !== undefined) changes.remove_bg_color = action.removeColor;
  if (action.removeStrength !== undefined) changes.remove_white_bg = action.removeStrength;
  return changes;
}

function editPage(state: ProjectState, language: string, index: number, action: PageEdit, fontOptions: readonly StudioFontOption[]): ProjectState {
  parseStudioActions([action]);
  if (Math.abs(action.offsetX ?? 0) > (state.canvas_width || 1024)
      || Math.abs(action.offsetY ?? 0) > (state.canvas_height || 1024)) {
    throw new Error('STUDIO_OFFSET_OUT_OF_BOUNDS');
  }
  const key = String(index);
  const next: ProjectState = { ...state };
  const content = getProjectLanguage(state, language);
  const role = getStoryPageRole(index, hasStoryTitle(content.script));
  if (!isStudioPageEditScopeAllowed(action, role)) throw new Error('STUDIO_INVALID_ACTION');
  const frontKey = role === 'cover' ? action.textLayer === 'author' ? 'author_text_settings' : 'cover_text_settings'
    : role === 'title' ? 'title_text_settings' : null;
  const override = content.page_text_overrides?.[key];
  const settings = frontKey ? content[frontKey] ?? {} : effectiveBodySettings(content.inner_text_settings, override);
  const bodyDefault = action.typographyScope === 'bodyDefault';
  const fontFamily = (bodyDefault ? content.inner_text_settings?.font_family : settings.font_family) || 'serif';
  if (!isStudioFontEditAllowed(action, fontFamily, fontOptions)) throw new Error('STUDIO_INVALID_ACTION');
  const languageUpdates: Partial<ProjectLanguage> = {};
  if (action.text !== undefined) languageUpdates.script = replaceStoryPageText(content.script, index, action.text);
  const typography = typographyEdit(action);
  const style = textStyleEdit(action, settings, index + 1);
  if (bodyDefault) {
    languageUpdates.inner_text_settings = { ...content.inner_text_settings, ...typography };
  } else {
    Object.assign(style, typography);
  }
  if (Object.keys(style).length > 0) {
    if (frontKey) {
      languageUpdates[frontKey] = { ...settings, ...style };
    } else {
      const pageStyle: PageTextOverride = {
        ...override,
        ...style,
      };
      languageUpdates.page_text_overrides = { ...content.page_text_overrides, [key]: pageStyle };
    }
  }
  if (Object.keys(languageUpdates).length > 0) Object.assign(next, updateProjectLanguage(state, language, languageUpdates));

  const imageChanges = imageStyleEdit(action);
  if (action.resetImage && state.image_adjustments?.[key]) {
    next.image_adjustments = { ...state.image_adjustments };
    delete next.image_adjustments[key];
  } else if (Object.keys(imageChanges).length > 0) {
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
  systemFonts?: readonly string[],
) {
  if (actions.length !== 1 && actions.some(action => action.type === 'editScenes')) throw new Error('STUDIO_INVALID_BATCH');
  let state = project;
  const fontOptions = getStudioFontOptions(project, systemFonts);
  let selectedPageId: string | undefined;
  const illustrations: IllustrationRequest[] = [];
  const queuedIds = new Set<string>();
  for (const action of actions) {
    const board = getStoryboard(state);
    if (action.type === 'style') {
      state = { ...state, storyboard: { ...board, style: action.style } };
    } else if (action.type === 'editCharacter') {
      const card = board.characters.find(character => character.id === action.characterId);
      if (!card) throw new Error(`STUDIO_CHARACTER_MISSING: ${action.characterId}`);
      if (card.description !== action.description) {
        const characters = board.characters.map(character => character.id === card.id
          ? { ...character, description: action.description } : character);
        state = { ...state, storyboard: { ...board, characters } };
      }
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
    } else if (action.type === 'editScript') {
      // Preserve every page's identity, art and scene, and every unedited script block.
      const content = getProjectLanguage(state, language);
      let script = content.script;
      if (action.cover !== undefined || action.author !== undefined) {
        if (action.cover !== undefined) {
          if (action.edits.some(edit => edit.pageId === board.page_ids[0])) throw new Error('STUDIO_INVALID_BATCH');
          script = replaceStoryPageText(script, 0, action.cover);
        }
        if (action.author !== undefined) script = replaceStoryAuthorText(script, action.author);
      }
      for (const { pageId, text } of action.edits) {
        const index = board.page_ids.indexOf(pageId);
        if (index < 0) throw new Error(`STUDIO_PAGE_MISSING: ${pageId}`);
        script = replaceStoryPageText(script, index, text);
      }
      if (script !== content.script) state = { ...state, ...updateProjectLanguage(state, language, { script }) };
    } else if (action.type === 'editScenes') {
      parseStudioActions([action]);
      const scenes = { ...board.scenes };
      for (const { pageId, scene } of action.edits) {
        const index = board.page_ids.indexOf(pageId);
        if (index < 0) throw new Error(`STUDIO_PAGE_MISSING: ${pageId}`);
        scenes[pageId] = scene;
      }
      if (action.edits.some(({ pageId, scene }) => board.scenes[pageId] !== scene)) {
        state = { ...state, storyboard: { ...board, scenes } };
      }
    } else {
      const index = board.page_ids.indexOf(action.pageId);
      if (index < 0) throw new Error(`STUDIO_PAGE_MISSING: ${action.pageId}`);
      if (action.type === 'select') selectedPageId = action.pageId;
      else if (action.type === 'edit') state = editPage(state, language, index, action, fontOptions);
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
