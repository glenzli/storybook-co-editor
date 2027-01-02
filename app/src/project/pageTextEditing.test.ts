import { describe, expect, it } from 'vitest';
import { parseStoryScript } from '../story/script';
import { getProjectLanguage, resolveProjectLanguageState } from './languages';
import { migrateProjectState } from './migrate';
import type { ProjectState } from './model';
import { applyPageRegionEdits, getPageComposition, getPageRegionTextStyle, regionTextKey } from './pageComposition';
import { editPageTextGroups, formatPageCaption, splitCaptionSelection } from './pageTextEditing';
import { getStoryboard } from './storyboard';

const english = '[Cover]\r\nMom’s Board\r\n\r\n[Author]\r\nLin\r\n\r\n[1]\r\nBefore chosen text after.\r\n\r\n[1.2]\r\nFollowing caption\r\n\r\n[2]\r\nNext page.';
const chinese = '[封面]\n妈妈的小木牌\n\n[作者]\n林\n\n[1]\n原来的整段译文。\n\n[1.2]\n后面的译文。\n\n[2]\n下一页。';
const layout = { rects: { 'text-1': { x: .1, y: .38, width: .76, height: .12 },
  'text-2': { x: .1, y: .18, width: .76, height: .08 } }, measureHeight: () => .08 };

function book(): ProjectState {
  return migrateProjectState({
    project_name: 'Text groups', last_modified: '1', visible_images: ['cover.png', 'main.png', 'next.png'], trashed_images: [],
    storyboard: { page_ids: ['cover', 'first', 'second'], scenes: { first: 'Forest scene' }, source: '', style: '', references: [] },
    canvas_width: 1000, canvas_height: 1000, default_language: 'en-US',
    languages: {
      'en-US': { script: english, page_text_overrides: { '1': { font_size: 32, offset_y: -42, compact_apostrophes: false } } },
      'zh-CN': { script: chinese, page_text_overrides: { '1': { font_size: 26, text_color: '#123456' } } },
    },
  });
}

describe('same-page text groups', () => {
  it('appends an empty script slot and inherits the selected frame’s styles separately in each edition', () => {
    const state = book();
    const result = editPageTextGroups(state, 'first', 'en-US', { action: 'add', inheritFrom: 'text-1' }, layout);
    const after = { ...state, ...result.updates };
    const frame = getPageComposition(after, 'first')!.text_regions.find(frame => frame.id === result.regionId)!;
    expect(frame.slot).toBe(3);
    expect(frame.rect).toMatchObject({ x: .1, width: .76 });
    expect(frame.rect.y).toBeCloseTo(.518);
    expect(getPageRegionTextStyle(after, 'first', frame, 'en-US').overrides).toEqual({ font_size: 32, compact_apostrophes: false });
    expect(getPageRegionTextStyle(after, 'first', frame, 'zh-CN').overrides).toEqual({ font_size: 26, text_color: '#123456' });
    expect(parseStoryScript(getProjectLanguage(after, 'en-US').script).pageRegions.get(1)?.get(3)).toBe('');
    expect(getProjectLanguage(after, 'zh-CN').script).toBe(chinese);
    expect(getStoryboard(after).page_ids).toEqual(getStoryboard(state).page_ids);
  });

  it('duplicates a rotated caption with its translations and inline styling', () => {
    let state = book();
    const pageId = 'first';
    const key = regionTextKey(pageId, 'text-1');
    const formatting = { source: 'Before chosen text after.', spans: [{ start: 7, end: 13, bold: true, text_color: '#b23456' }] };
    state = { ...state, ...applyPageRegionEdits(state, pageId, 'en-US', [{ id: 'text-1', kind: 'text', action: 'update', rotation: 42.5 }]) };
    state.languages!['en-US'].region_text_overrides = { [key]: { formatting } };
    const copy = editPageTextGroups(state, pageId, 'en-US', { action: 'duplicate', regionId: 'text-1' }, layout);
    const reopened = migrateProjectState(JSON.parse(JSON.stringify({ ...state, ...copy.updates })));
    const frames = getPageComposition(reopened, pageId)!.text_regions;
    expect(frames.find(frame => frame.id === copy.regionId)).toMatchObject({ slot: 3, rotation: 42.5 });
    expect(frames.find(frame => frame.id === 'text-1')?.rotation).toBe(42.5);
    const copyKey = regionTextKey(pageId, copy.regionId);
    expect(getProjectLanguage(reopened, 'en-US').region_text_overrides?.[copyKey]?.formatting).toEqual(formatting);
    expect(parseStoryScript(getProjectLanguage(reopened, 'en-US').script).pageRegions.get(1)?.get(3)).toBe(formatting.source);
    expect(parseStoryScript(getProjectLanguage(reopened, 'zh-CN').script).pageRegions.get(1)?.get(3)).toBe('原来的整段译文。');
  });

  it('stores selection color separately from the RAW script and from translations', () => {
    const state = book();
    const text = 'Before chosen text after.';
    const key = regionTextKey('first', 'text-1');
    const changes = formatPageCaption(state, 'first', 'en-US', 'text-1', { text, start: 7, end: 13 }, { text_color: '#b23456' });
    const reopen = migrateProjectState(JSON.parse(JSON.stringify({ ...state, ...changes })));
    expect(getProjectLanguage(reopen, 'en-US').script).toBe(english);
    expect(getProjectLanguage(reopen, 'en-US').region_text_overrides?.[key]?.formatting).toEqual({
      source: text, spans: [{ start: 7, end: 13, text_color: '#b23456' }],
    });
    expect(getProjectLanguage(reopen, 'zh-CN')).toEqual(getProjectLanguage(state, 'zh-CN'));
  });

  it('splits edited text in order without moving other translations or losing a later frame’s identity', () => {
    let state = book();
    const second = getPageComposition(state, 'first')!.text_regions.find(frame => frame.slot === 2)!;
    state = { ...state, ...applyPageRegionEdits(state, 'first', 'zh-CN', [{ id: second.id, kind: 'text', action: 'update',
      style: { text_color: '#334455' }, language_rect: { x: .55, y: .08, width: .4, height: .1 } }]) };
    const selected = 'chosen new text';
    const text = 'Before ' + selected + ' after.';
    const result = editPageTextGroups(state, 'first', 'en-US', { action: 'split', slot: 1, selection: {
      text, start: 7, end: 7 + selected.length,
    } }, layout);
    const after = migrateProjectState(JSON.parse(JSON.stringify({ ...state, ...result.updates })));
    const script = getProjectLanguage(after, 'en-US').script;
    expect([...parseStoryScript(script).pageRegions.get(1)!]).toEqual([
      [1, 'Before'], [2, selected], [3, 'after.'], [4, 'Following caption'],
    ]);
    expect(script).toContain('[1.4]\r\nFollowing caption\r\n\r\n[2]\r\nNext page.');
    expect(getProjectLanguage(after, 'zh-CN').script).toBe(chinese.replace('[1.2]', '[1.4]'));
    const frames = getPageComposition(after, 'first', 'en-US')!.text_regions;
    expect(result.slot).toBe(2);
    expect(frames.find(frame => frame.slot === 2)?.id).toBe(result.regionId);
    expect(frames.find(frame => frame.id === second.id)?.slot).toBe(4);
    const ranges = frames.filter(frame => frame.slot < 4).sort((a, b) => a.slot - b.slot).map(frame => frame.rect);
    expect(ranges[0].y + ranges[0].height).toBeLessThan(ranges[1].y);
    expect(ranges[1].y + ranges[1].height).toBeLessThan(ranges[2].y);
    const edition = getProjectLanguage(after, 'zh-CN');
    expect(edition.region_text_overrides?.[regionTextKey('first', second.id)]).toEqual({
      style: { text_color: '#334455' }, rect: { x: .55, y: .08, width: .4, height: .1 },
    });
    expect(edition.region_text_overrides?.['first/text-1']?.rect).toBeUndefined();
    expect(resolveProjectLanguageState(after, 'en-US').global_script).toBe(script);
    expect(after.visible_images).toEqual(state.visible_images);
    expect(getStoryboard(after).scenes).toEqual(getStoryboard(state).scenes);
  });

  it('requires a nonempty partial selection and keeps grapheme clusters together', () => {
    expect(splitCaptionSelection({ text: '🌥️ up', start: 1, end: 4 })).toBeUndefined();
    expect(splitCaptionSelection({ text: 'all', start: 0, end: 3 })).toBeUndefined();
    expect(splitCaptionSelection({ text: '🌥️ up', start: 0, end: 3 })).toMatchObject({ parts: ['🌥️', 'up'], selectedIndex: 0 });
  });
});
