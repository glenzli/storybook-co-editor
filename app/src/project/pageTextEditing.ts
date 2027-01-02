import { applyCaptionStyle, resolveCaptionSpans, sliceCaptionFormatting, validCaptionSelection, type CaptionSelection } from '../story/captionFormatting';
import { getStoryTags, replaceStoryAuthorText, replaceStoryRegionText, shiftStoryRegionSlots, validateStoryScript } from '../story/script';
import { getProjectLanguage, getProjectLanguageTags, updateProjectLanguage } from './languages';
import type { CaptionFormatting, CaptionStyle, CaptionStyleSpan, PageRegionEdit, PageTextRegion, ProjectState, RegionRect, RegionTextOverride } from './model';
import {
  MAX_PAGE_REGIONS_PER_KIND, applyPageComposition, applyPageRegionEdits, canMakeLegacyTextGeometryAutomatic,
  getPageComposition, getPageRegionText, getPageRegionTextStyle, getSharedPageComposition, newPageRegionId, regionTextKey,
} from './pageComposition';
import { getStoryboard } from './storyboard';

export type { CaptionSelection } from '../story/captionFormatting';

export type PageTextGroupEdit =
  | { action: 'add'; inheritFrom?: string }
  | { action: 'duplicate'; regionId: string }
  | { action: 'split'; slot: number; selection: CaptionSelection };

interface FrameLayout {
  rects: Readonly<Record<string, RegionRect>>;
  measureHeight: (id: string, text: string, rect: RegionRect, spans?: CaptionStyleSpan[]) => number | undefined;
}

const FRAME_GAP = .018;
const DEFAULT_FRAME = { x: .1, y: .65, width: .8, height: .12 };

export function splitCaptionSelection({ text, start, end }: CaptionSelection) {
  if (!validCaptionSelection({ text, start, end }) || !text.slice(start, end).trim()) return;
  const ranges = [[0, start], [start, end], [end, text.length]].flatMap(([from, to]) => {
    const part = text.slice(from, to);
    const trimmed = part.trim();
    return trimmed ? [{ text: trimmed, trimStart: from + part.length - part.trimStart().length }] : [];
  });
  if (ranges.length < 2) return;
  return { parts: ranges.map(range => range.text), ranges, selectedIndex: text.slice(0, start).trim() ? 1 : 0 };
}

function setFormatting(overrides: Record<string, RegionTextOverride>, key: string, formatting?: CaptionFormatting) {
  const next = { ...overrides[key] };
  if (formatting) next.formatting = formatting;
  else delete next.formatting;
  if (next.style || next.rect || next.formatting) overrides[key] = next;
  else delete overrides[key];
}

/** Update the caption draft and its selected formatting in the same project revision. */
export function formatPageCaption(state: ProjectState, pageId: string, language: string, regionId: string,
  selection: CaptionSelection, style: CaptionStyle | null) {
  const page = getStoryboard(state).page_ids.indexOf(pageId);
  const region = getPageComposition(state, pageId, language)?.text_regions.find(item => item.id === regionId);
  if (!region || page < 0) throw new Error('REGION_NOT_FOUND');
  if (!getProjectLanguageTags(state).includes(language)) throw new Error('LANGUAGE_NOT_FOUND');
  const { text } = selection;
  if (!validCaptionSelection(selection) || !text.slice(selection.start, selection.end).trim()
    || text.includes('\0') || getStoryTags(text).length || validateStoryScript(text).length) throw new Error('INVALID_STORY_TAGS');
  const edition = getProjectLanguage(state, language);
  const key = regionTextKey(pageId, regionId);
  const spans = applyCaptionStyle(resolveCaptionSpans(edition.region_text_overrides?.[key]?.formatting, text),
    selection.start, selection.end, style);
  const trimmed = text.trim();
  const next = sliceCaptionFormatting(spans, trimmed, text.length - text.trimStart().length);
  const overrides = { ...edition.region_text_overrides };
  setFormatting(overrides, key, next);
  const script = trimmed === getPageRegionText(state, pageId, region, language) ? edition.script
    : region.role === 'author' ? replaceStoryAuthorText(edition.script, trimmed)
      : replaceStoryRegionText(edition.script, page, region.slot, trimmed);
  return updateProjectLanguage(state, language, { script, region_text_overrides: overrides });
}

function openFrameTop(frame: RegionRect, preferred: number, obstacles: RegionRect[]) {
  const maxTop = Math.max(0, 1 - frame.height);
  const nearby = obstacles.filter(block => block.x < frame.x + frame.width && frame.x < block.x + block.width);
  const top = Math.max(0, Math.min(maxTop, preferred));
  const positions = [top, ...nearby.flatMap(block => [block.y - frame.height - FRAME_GAP, block.y + block.height + FRAME_GAP])]
    .filter(candidate => candidate >= 0 && candidate <= maxTop)
    .sort((a, b) => Math.abs(a - preferred) - Math.abs(b - preferred));
  return positions.find(candidate => nearby.every(block => candidate + frame.height + FRAME_GAP <= block.y + 1e-8
    || candidate >= block.y + block.height + FRAME_GAP - 1e-8)) ?? top;
}

/** Keep split boxes adjacent and inherit any language-specific appearance through their stable IDs. */
export function editPageTextGroups(state: ProjectState, pageId: string, language: string, operation: PageTextGroupEdit, layout: FrameLayout) {
  const index = getStoryboard(state).page_ids.indexOf(pageId);
  const composition = getPageComposition(state, pageId, language);
  if (!composition || index < 0) throw new Error('PAGE_NOT_FOUND');
  const editions = getProjectLanguageTags(state);
  if (!editions.includes(language)) throw new Error('LANGUAGE_NOT_FOUND');
  const frames = composition.text_regions;
  const captions = frames.filter(frame => frame.role !== 'author').sort((a, b) => a.slot - b.slot);
  const last = captions[captions.length - 1];
  const duplicate = operation.action === 'duplicate' ? frames.find(frame => frame.id === operation.regionId) : undefined;
  if (operation.action === 'duplicate' && !duplicate) throw new Error('REGION_NOT_FOUND');
  const reference = operation.action === 'split' ? captions.find(frame => frame.slot === operation.slot)
    : operation.action === 'add' ? captions.find(frame => frame.id === operation.inheritFrom) ?? last : duplicate;
  const split = operation.action === 'split' ? splitCaptionSelection(operation.selection) : undefined;
  if (operation.action === 'split') {
    if (!reference || !split) throw new Error('INVALID_STORY_REGION_SLOT');
    const { text } = operation.selection;
    if (text.includes('\0') || getStoryTags(text).length || validateStoryScript(text).length) throw new Error('INVALID_STORY_TAGS');
  }

  const texts = split?.parts ?? [duplicate ? getPageRegionText(state, pageId, duplicate, language) : ''];
  const formatting = reference && (split || duplicate)
    ? getProjectLanguage(state, language).region_text_overrides?.[regionTextKey(pageId, reference.id)]?.formatting : undefined;
  const sourceSpans = operation.action === 'split' ? resolveCaptionSpans(formatting, operation.selection.text) : [];
  const partFormatting = sourceSpans.length ? split?.ranges.map(range => sliceCaptionFormatting(sourceSpans, range.text, range.trimStart)) : undefined;
  const added = split ? texts.length - 1 : 1;
  if (frames.length + added > MAX_PAGE_REGIONS_PER_KIND) throw new Error('TOO_MANY_PAGE_REGIONS');
  const slot = split ? reference!.slot : (last?.slot ?? 0) + 1;
  const effectiveRect = (frame: PageTextRegion) => layout.rects[frame.id] ?? frame.rect;
  const anchor = reference ? effectiveRect(reference) : DEFAULT_FRAME;
  const duplicateSpans = duplicate && resolveCaptionSpans(formatting, texts[0]);
  const heights = texts.map((text, index) => reference
    ? Math.max(.015, layout.measureHeight(reference.id, text, anchor, duplicateSpans ?? partFormatting?.[index]?.spans)
      ?? (duplicate ? anchor.height : Math.min(.12, anchor.height))) : anchor.height);
  const gap = FRAME_GAP * (texts.length - 1);
  const total = heights.reduce((height, value) => height + value, 0);
  const compacted = total + gap > 1;
  const fittedHeights = compacted ? heights.map(height => .01 + (height - .01) * (1 - gap - .01 * texts.length) / (total - .01 * texts.length)) : heights;
  const top = openFrameTop({ ...anchor, height: Math.min(1, total + gap) },
    !split && reference ? anchor.y + anchor.height + FRAME_GAP : anchor.y,
    frames.filter(frame => !split || frame.id !== reference?.id).map(effectiveRect));

  let preceding = top;
  const edits = texts.map((text, part): PageRegionEdit => {
    const rect = { ...anchor, y: preceding, height: fittedHeights[part] };
    preceding += rect.height + FRAME_GAP;
    if (split && reference && part === 0) {
      const local = editions.length > 1 || Boolean(getProjectLanguage(state, language).region_text_overrides?.[regionTextKey(pageId, reference.id)]?.rect);
      return { id: reference.id, kind: 'text', action: 'update', text,
        ...(local ? { language_rect: rect } : { rect }),
        ...(reference.legacy_layout && { auto_height: !compacted && canMakeLegacyTextGeometryAutomatic(state, pageId, reference.id) }),
      };
    }
    return { id: newPageRegionId('text'), kind: 'text', action: 'create', text, rect, slot: slot + part, auto_height: !compacted,
      ...(reference?.rotation && { rotation: reference.rotation }) };
  });

  const updates: Partial<ProjectState> = {};
  if (split && captions.some(frame => frame.slot > slot)) {
    const shared = getSharedPageComposition(state, pageId, language)!;
    shared.text_regions = shared.text_regions.map(frame => frame.slot <= slot ? frame : {
      ...frame, slot: frame.slot + added, name: frame.name === `Text ${frame.slot}` ? `Text ${frame.slot + added}` : frame.name,
    });
    Object.assign(updates, applyPageComposition(state, pageId, shared));
    if (state.languages) updates.languages = Object.fromEntries(Object.entries(state.languages).map(([tag, content]) => [
      tag, { ...content, script: shiftStoryRegionSlots(content.script, index, slot, added) },
    ]));
    if (state.global_script !== undefined) updates.global_script = shiftStoryRegionSlots(state.global_script, index, slot, added);
  }
  Object.assign(updates, applyPageRegionEdits({ ...state, ...updates }, pageId, language, edits));

  const created = edits.filter(edit => edit.action === 'create');
  for (const tag of editions) {
    const next = { ...state, ...updates };
    const content = getProjectLanguage(next, tag);
    const style = reference && getPageRegionTextStyle(state, pageId, reference, tag);
    const override = duplicate?.role === 'author' ? { font_size: 16, ...style?.settings, ...style?.overrides } : style?.overrides;
    const changes: Parameters<typeof updateProjectLanguage>[2] = {};
    if (override) {
      const inherited = { ...override };
      delete inherited.offset_x;
      delete inherited.offset_y;
      if (Object.keys(inherited).length) changes.region_text_overrides = {
        ...content.region_text_overrides,
        ...Object.fromEntries(created.map(edit => [regionTextKey(pageId, edit.id), { style: inherited }])),
      };
    }
    if (tag === language && split && formatting) {
      const overrides = changes.region_text_overrides ?? { ...content.region_text_overrides };
      edits.forEach((edit, index) => setFormatting(overrides, regionTextKey(pageId, edit.id), partFormatting?.[index]));
      changes.region_text_overrides = overrides;
    }
    if (duplicate) {
      const duplicateText = getPageRegionText(state, pageId, duplicate, tag);
      const overrides = changes.region_text_overrides ?? { ...content.region_text_overrides };
      const storedFormatting = overrides[regionTextKey(pageId, duplicate.id)]?.formatting;
      if (storedFormatting) {
        setFormatting(overrides, regionTextKey(pageId, created[0].id), storedFormatting);
        changes.region_text_overrides = overrides;
      }
      changes.script = replaceStoryRegionText(content.script, index, slot, duplicateText, true);
    } else if (!split && tag === language) changes.script = replaceStoryRegionText(content.script, index, slot, '', true);
    if (Object.keys(changes).length) Object.assign(updates, updateProjectLanguage(next, tag, changes));
  }
  const selected = split?.selectedIndex ?? 0;
  return { updates, regionId: edits[selected].id, slot: slot + selected };
}
