import { changePageCollection, clearPageArtwork, pageHasArtwork, replacePageArtwork, setStoryPageBlank } from '../editor/pageCollection';
import { applyScriptStructure, type ScriptPageRemoval } from '../editor/scriptStructure';
import { getProjectLanguage, getProjectLanguageTags, updateProjectLanguage } from '../project/languages';
import type { ImageAdjustments, PageTextOverride, ProjectLanguage, ProjectState, TextSettings } from '../project/model';
import { adoptPageRegionArtwork, applyPageRegionEdits, getPageComposition, getPageRegionTextStyle,
  requiresPageComposition, setPageLayout } from '../project/pageComposition';
import { canRepaginatePlaceholder, isBackCoverPage, isPagePrintOnly, isPageTextHidden, setPageTextHidden } from '../project/pageSettings';
import { getIllustrationBaseline, getIllustrationContinuity, getStoryboard, newStoryPageId, storyPlaceholder,
  withIllustrationBaseline, withIllustrationContinuity } from '../project/storyboard';
import { getStoryPageRole, hasStoryTitle, parseStoryScript, replaceStoryAuthorText, replaceStoryPageText } from '../story/script';
import { effectsFromLegacyMode, effectsFromMode, normalizeEffects, normalizeTextReadabilityStrength, resolveTextReadabilityMode } from '../text-design/effects';
import { getStudioFontOptions, type StudioFontOption } from '../utils/fonts';
import { isStudioFontEditAllowed, isStudioPageEditScopeAllowed, parseLocalStudioActions, parseStudioActions, type StudioAction, type StudioPageEdit } from './contract';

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
        return isBackCoverPage(state, index) || !canRepaginatePlaceholder(image, role, isPagePrintOnly(state, index))
          || requiresPageComposition(state, getStoryboard(state).page_ids[index], language);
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
  const collection = changePageCollection(state, images, oldIndex => kept.get(oldIndex) ?? null, ids);
  const next = {
    ...state,
    ...collection,
    storyboard: { ...(collection.storyboard ?? board), page_ids: ids, scenes },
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
  if (action.clearContent) {
    const updates = action.clearContent === 'artwork' ? clearPageArtwork(state, index) : setStoryPageBlank(state, index);
    return Object.keys(updates).length ? { ...state, ...updates } : state;
  }
  if (Math.abs(action.offsetX ?? 0) > (state.canvas_width || 1024)
      || Math.abs(action.offsetY ?? 0) > (state.canvas_height || 1024)) {
    throw new Error('STUDIO_OFFSET_OUT_OF_BOUNDS');
  }
  const key = String(index);
  const next: ProjectState = { ...state };
  const content = getProjectLanguage(state, language);
  const role = getStoryPageRole(index, hasStoryTitle(content.script));
  if (!isStudioPageEditScopeAllowed(action, role)) throw new Error('STUDIO_INVALID_ACTION');
  if (requiresPageComposition(state, action.pageId, language) && (action.resetImage
      || Object.keys(imageStyleEdit(action)).length || action.typographyScope !== 'bodyDefault'
      && Object.keys(action).some(key => !['type', 'pageId', 'text', 'scene', 'textLayer', 'typographyScope', 'hideText'].includes(key)))) {
    throw new Error('STUDIO_REGION_REQUIRED');
  }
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
  if (action.hideText !== undefined && action.hideText !== isPageTextHidden(state, index)) {
    next.page_settings = setPageTextHidden(state.page_settings, index, action.hideText);
  }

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

function editRegions(state: ProjectState, language: string, action: Extract<StudioAction, { type: 'regions' }>, fontOptions: readonly StudioFontOption[]) {
  // Apply edits to an isolated draft in order, so sparse patches to a freshly created region
  // and typography inherited from earlier edits are validated against their effective state.
  let draft = state;
  for (const edit of action.edits) {
    const changes = applyPageRegionEdits(draft, action.pageId, language, [edit]);
    let updated = Object.keys(changes).length ? { ...draft, ...changes } : draft;
    if (edit.style) {
      const region = getPageComposition(updated, action.pageId, language)?.text_regions.find(item => item.id === edit.id);
      if (!region) throw new Error('STUDIO_REGION_MISSING');
      const currentStyle = getPageRegionTextStyle(updated, action.pageId, region, language);
      const family = currentStyle.overrides?.font_family ?? currentStyle.settings?.font_family ?? 'serif';
      if (edit.style.font_size !== undefined && edit.style.font_size < 12 && region.role !== 'author'
          || !isStudioFontEditAllowed({ type: 'edit', pageId: action.pageId, fontFamily: edit.style.font_family,
            fontWeight: edit.style.font_weight as StudioPageEdit['fontWeight'] }, family, fontOptions)) {
        throw new Error('STUDIO_INVALID_ACTION');
      }
      if (edit.style.readability_mode !== undefined || edit.style.readability_strength !== undefined) {
        const settings = { ...currentStyle.settings, ...currentStyle.overrides };
        // Keep the legacy readability fields and the canonical effect descriptor in sync,
        // including regions that inherit an existing book-wide text effect.
        const changes = textStyleEdit({ type: 'edit', pageId: action.pageId, readability: edit.style.readability_mode,
          strength: edit.style.readability_strength }, settings, Math.max(1, region.slot));
        updated = { ...updated, ...applyPageRegionEdits(updated, action.pageId, language, [
          { id: edit.id, kind: 'text', action: 'update', style: { ...edit.style, ...changes } },
        ]) };
      }
    }
    draft = updated;
  }
  return draft;
}

/** Validate all targets and compute one immutable edit before any caller commits it. */
export function applyStudioBatch(
  project: ProjectState,
  language: string,
  actions: StudioAction[],
  allowRepagination = false,
  systemFonts?: readonly string[],
) {
  if (actions.length !== 1 && actions.some(action => action.type === 'scriptStructure' || action.type === 'editScenes' || action.type === 'illustrationLocks'
    || action.type === 'illustrationBaseline')) {
    throw new Error('STUDIO_INVALID_BATCH');
  }
  let state = project;
  let scriptPageRemoval: ScriptPageRemoval | undefined;
  const fontOptions = getStudioFontOptions(project, systemFonts);
  let selectedPageId: string | undefined;
  let selectedRegionId: string | undefined;
  const illustrations: IllustrationRequest[] = [];
  const queuedIds = new Set<string>();
  const clearedPages = new Set<string>();
  const clearedRegions = new Set<string>();
  for (const action of actions) {
    if (action.type === 'transferArtwork') throw new Error('STUDIO_ARTWORK_TRANSFER_REQUIRES_COMMIT');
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
      if (action.detachPresetSample) delete board.preset_style_sample;
      state = { ...state, storyboard: {
        ...board,
        source: action.source ?? board.source,
        references: action.references === undefined ? board.references : [...new Set(action.references)],
        characters: action.characters?.map(character => ({ ...character, name: character.name.trim() })) ?? board.characters,
      } };
    } else if (action.type === 'paginate') {
      state = paginate(state, language, action, allowRepagination);
      selectedPageId = state.storyboard?.page_ids[0];
    } else if (action.type === 'scriptStructure') {
      parseStudioActions([action]);
      const { state: next, selectedPageId: selection, ...removal } = applyScriptStructure(state, language, action.operations);
      state = next;
      selectedPageId = selection;
      scriptPageRemoval = removal;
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
      if (action.type === 'select') {
        selectedPageId = action.pageId;
        selectedRegionId = action.regionId;
      }
      else if (action.type === 'edit') {
        state = editPage(state, language, index, action, fontOptions);
        if (action.clearContent) clearedPages.add(action.pageId);
      }
      else if (action.type === 'layout') state = { ...state, ...setPageLayout(state, action.pageId, action.preset, action.keepImageRegionId) };
      else if (action.type === 'regions') {
        state = editRegions(state, language, action, fontOptions);
        for (const edit of action.edits) {
          if (edit.clear_artwork) clearedRegions.add(`${action.pageId}/${edit.id}`);
        }
      }
      else if (action.type === 'artwork' || action.type === 'regionArtwork') {
        const regionId = action.type === 'regionArtwork' ? action.regionId : undefined;
        const previous = getIllustrationContinuity(board, action.pageId, regionId);
        const changes = action.baselineChanges;
        if (changes && getIllustrationBaseline(board, action.pageId, regionId)?.reference !== changes.reference) {
          throw new Error('STALE_PROJECT_STATE');
        }
        if (action.type === 'artwork' && requiresPageComposition(state, action.pageId, language)) throw new Error('STUDIO_REGION_REQUIRED');
        const artwork = action.type === 'regionArtwork'
          ? adoptPageRegionArtwork(state, action.pageId, action.regionId, action.filename, action.scene)
          : replacePageArtwork(state, index, action.filename);
        state = { ...state, ...artwork };
        const locks = previous?.locked_requirements?.filter(lock => !action.supersededLocks?.includes(lock));
        if (action.continuityRequirements || previous?.locked_requirements?.length) {
          const requirements = action.continuityRequirements ?? (previous?.image === action.filename ? previous.requirements : []);
          state = withIllustrationContinuity(state, action.pageId, regionId, action.filename, requirements, locks);
        }
        if (changes) state = withIllustrationBaseline(state, action.pageId, regionId,
          { reference: changes.reference, accepted_changes: changes.quotes, ...(changes.acceptedRestyle && { accepted_restyle: true }) });
      } else if (action.type === 'illustrationBaseline') {
        parseLocalStudioActions([action]);
        if (!action.regionId && requiresPageComposition(state, action.pageId, language)) throw new Error('STUDIO_REGION_REQUIRED');
        if (action.regionId && !getPageComposition(state, action.pageId, language)?.image_regions.some(region => region.id === action.regionId)) {
          throw new Error('STUDIO_REGION_MISSING');
        }
        state = withIllustrationBaseline(state, action.pageId, action.regionId, action.reference === null ? null : { reference: action.reference });
      } else if (action.type === 'illustrationLocks') {
        parseLocalStudioActions([action]);
        if (!action.regionId && requiresPageComposition(state, action.pageId, language)) throw new Error('STUDIO_REGION_REQUIRED');
        const image = action.regionId
          ? getPageComposition(state, action.pageId, language)?.image_regions.find(region => region.id === action.regionId)?.source
          : state.visible_images[index];
        if (image !== action.image) throw new Error('STALE_PROJECT_STATE');
        const previous = getIllustrationContinuity(board, action.pageId, action.regionId);
        state = withIllustrationContinuity(state, action.pageId, action.regionId, image, previous?.requirements ?? [], action.locks);
      } else if (action.type === 'illustrate') {
        const key = `${action.pageId}/${action.regionId ?? ''}`;
        if (queuedIds.has(key)) throw new Error(`STUDIO_DUPLICATE_ILLUSTRATION: ${key}`);
        queuedIds.add(key);
        illustrations.push(action);
      }
    }
  }
  const resultIds = getStoryboard(state).page_ids;
  if (selectedPageId && selectedRegionId) {
    const composition = getPageComposition(state, selectedPageId, language);
    if (!composition || ![...composition.image_regions, ...composition.text_regions].some(region => region.id === selectedRegionId)) {
      throw new Error('STUDIO_REGION_MISSING');
    }
  }
  if (illustrations.some(action => !resultIds.includes(action.pageId))) throw new Error('STUDIO_PAGE_MISSING');
  for (const action of illustrations) {
    if (action.candidateId && (clearedPages.has(action.pageId)
        || (action.regionId && clearedRegions.has(`${action.pageId}/${action.regionId}`)))) {
      throw new Error('STUDIO_INVALID_ACTION');
    }
    if (action.regionId !== undefined) {
      const region = getPageComposition(state, action.pageId, language)?.image_regions.find(item => item.id === action.regionId);
      if (!region) throw new Error('STUDIO_REGION_MISSING');
      if (region.source && action.review === false) throw new Error('STUDIO_INVALID_ACTION');
    } else {
      if (requiresPageComposition(state, action.pageId, language)) throw new Error('STUDIO_REGION_REQUIRED');
      if (action.review === false && pageHasArtwork(state, resultIds.indexOf(action.pageId))) throw new Error('STUDIO_INVALID_ACTION');
    }
  }
  if (illustrations.length > 1 && (illustrations.some(action => action.pageId !== illustrations[0].pageId)
      || illustrations.some(action => action.regionId === undefined))) throw new Error('STUDIO_SINGLE_PAGE_ILLUSTRATION_REQUIRED');
  return { state, selectedPageId, selectedRegionId, illustrations, ...(scriptPageRemoval && { scriptPageRemoval }) };
}
