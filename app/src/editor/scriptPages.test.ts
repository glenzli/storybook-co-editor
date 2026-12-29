import { describe, expect, it } from 'vitest';
import { buildManualPagination } from '../components/studio/studioRequests';
import type { PrintSettings, ProjectState } from '../project/model';
import { adoptPageRegionArtwork, setPageLayout } from '../project/pageComposition';
import { getStoryboard, isStoryPlaceholder } from '../project/storyboard';
import { parseStoryScript } from '../story/script';
import { parseScriptPages, planScriptPages } from './scriptPages';
import { applyScriptStructure, retainScriptBodySlots } from './scriptStructure';

const bookPrint: PrintSettings = {
  has_back_cover: true, paper_size: 'A4', paper_orientation: 'portrait', book_size: 'A5',
  layout_mode: '2-up', binding_method: 'saddle', spine_mm: 5, binding_margin_mm: 10, hardware_margin_mm: 0,
  crop_marks: true, offset_x: 0, offset_y: 0, paper_alignment: 'left', auto_snap_content: true, double_sided: true,
};

function book(script: string, sources: string[], translation?: string): ProjectState {
  const ids = sources.map((_, index) => 'old-' + index);
  return {
    project_name: 'Book', last_modified: '2026-12-24T08:00:00Z', canvas_width: 800, canvas_height: 600,
    visible_images: sources, trashed_images: [], default_language: 'en-US',
    languages: { 'en-US': { script }, ...(translation !== undefined && { 'zh-CN': { script: translation } }) },
    storyboard: { page_ids: ids, scenes: { 'old-3': 'Illustration notes' }, source: 'Manuscript', style: 'Gouache', references: [] },
  };
}

function successful(result: ReturnType<typeof planScriptPages>) {
  if (!result.ok) throw new Error(JSON.stringify(result.issue));
  return result;
}

describe('explicit script page operations', () => {
  it('inserts and moves by ID with identical captions, compositions, edition typography, notes and fixed back cover', () => {
    const text = '[Cover]Book\n[Title]Title\n[1]Same\n[1.2]Aside\n[2]Same\n[2.2]Aside\n[3]Back';
    const translation = '[封面]书\r\n[扉页]扉\r\n[1]甲\r\n[02]乙\r\n[02.2]补充\r\n[3]封底\r\n[8]未分页译文  \r\n';
    let original = { ...book(text, ['front.png', 'title.png', 'first.png', 'second.png', 'back.png'], translation), print_settings: bookPrint };
    original = { ...original, ...setPageLayout(original, 'old-3', 'columns') };
    original = { ...original, ...adoptPageRegionArtwork(original, 'old-3', 'image-2', 'second-right.png') };
    original.languages!['zh-CN'].page_text_overrides = { '3': { font_size: 26 } };
    original.page_settings = { '3': { print_only: true } };
    const { state, selectedPageId } = applyScriptStructure(original, 'zh-CN', [
      { action: 'insert', at: { pageId: 'old-2', side: 'after' }, text: '新段', scene: 'A new scene' },
      { action: 'move', pageId: 'old-3', at: { pageId: 'old-2', side: 'before' } },
    ]);

    expect(getStoryboard(state).page_ids).toEqual(['old-0', 'old-1', 'old-3', 'old-2', selectedPageId, 'old-4']);
    expect(state.visible_images.slice(0, 4)).toEqual(['front.png', 'title.png', original.visible_images[3], 'first.png']);
    expect(state.page_compositions?.['old-3']).toEqual(original.page_compositions?.['old-3']);
    expect(state.storyboard?.scenes).toEqual({ 'old-3': 'Illustration notes', [selectedPageId!]: 'A new scene' });
    expect(state.page_settings).toEqual({ '2': { print_only: true } });
    expect(state.languages?.['zh-CN'].page_text_overrides).toEqual({ '2': { font_size: 26 } });
    const translated = state.languages!['zh-CN'].script;
    expect(parseStoryScript(translated).pageRegions.get(2)).toEqual(new Map([[1, '乙'], [2, '补充']]));
    expect(parseStoryScript(translated).pageText.get(4)).toBe('新段');
    expect(translated).toContain('[8]未分页译文  \r\n');
    expect(state.languages?.['en-US'].script).toContain('[3]');
    expect(successful(planScriptPages(state, 'en-US', state.languages!['en-US'].script)).structureChanged).toBe(false);
  });

  it('deletes the addressed translated page, trashes its art, and leaves the original state as an undo snapshot', () => {
    const original = book('[1]Same\n[2]Same', ['cover.png', 'red.png', 'blue.png'], '[1]红\n[2]蓝');
    const result = applyScriptStructure(original, 'en-US', [{ action: 'delete', pageId: 'old-1' }]);
    expect(result).toMatchObject({ removed: 1, removedWithArtwork: 1, removedWithTranslations: 1 });
    expect(result.state.storyboard?.page_ids).toEqual(['old-0', 'old-2']);
    expect(result.state.visible_images).toEqual(['cover.png', 'blue.png']);
    expect(result.state.trashed_images).toEqual(['red.png']);
    expect(result.state.languages?.['zh-CN'].script).toBe('[1]蓝');
    expect(original.visible_images).toEqual(['cover.png', 'red.png', 'blue.png']);
    expect(original.languages?.['zh-CN'].script).toBe('[1]红\n[2]蓝');
  });

  it('keeps legacy artwork-only pages in the same stored tag format after inserting and reopening in Raw', () => {
    const oldBook = { ...book('', ['cover.png', 'legacy.png']), languages: undefined, storyboard: undefined, global_script: '[Cover]Old book' };
    const { state } = applyScriptStructure(oldBook, 'en-US', [{ action: 'insert', at: { pageId: 'legacy-1', side: 'after' } }]);
    expect(state.visible_images[2]).toBe('legacy.png');
    expect(state.storyboard?.page_ids[2]).toBe('legacy-2');
    expect(state.global_script).toBe(state.languages!['en-US'].script);
    expect(state.global_script).toMatch(/\[Cover\]Old book\s+\[1\]\s+\[2\]/);
    expect(successful(planScriptPages(state, 'en-US', state.global_script!)).structureChanged).toBe(false);
  });

  it('fills omitted legacy body tags when setting a caption through Pages without requiring repagination', () => {
    const old = book('[Cover]Legacy', ['cover.png', 'untitled.png', 'second.png']);
    const text = retainScriptBodySlots(old, 'en-US', '[Cover]Legacy\n\n[2]New caption');
    expect(text).toMatch(/\[1\]\s+\[2\]New caption/);
    expect(successful(planScriptPages(old, 'en-US', text)).structureChanged).toBe(false);
  });

  it('rejects protected pages and a batch that would attach orphaned translated text', () => {
    const state = { ...book('[1]First', ['cover.png', 'first.png', 'back.png'], '[4]未来'), print_settings: bookPrint };
    expect(() => applyScriptStructure(state, 'en-US', [{ action: 'delete', pageId: 'old-2' }])).toThrow('SCRIPT_FIXED_PAGE');
    expect(() => applyScriptStructure(state, 'en-US', [{ action: 'insert' }, { action: 'insert' }])).toThrow('SCRIPT_STRUCTURE_REVIEW_RAW|zh-CN');
    expect(state.visible_images).toEqual(['cover.png', 'first.png', 'back.png']);
  });
});

describe('formatted script page structure', () => {
  it('hydrates a new title plus fifteen body labels and the ninth secondary slot using existing page IDs', () => {
    const numbered = Array.from({ length: 15 }, (_, index) => '[' + (index + 1) + ']\r\nCaption ' + (index + 1));
    const original = '[Cover]\r\nBook\r\n' + numbered.join('\r\n');
    const draft = '[Cover]\r\nBook\r\n[Title]\r\n\r\n' + numbered.map((label, index) =>
      index === 8 ? label + '\r\n[9.2]\r\nSecond caption with  spaces.\r\n' : label).join('\r\n') + '\r\n ';
    const artwork = ['cover.png', ...numbered.map((_, index) => 'caption-' + (index + 1) + '.png')];
    const state = { ...book(original, artwork), print_settings: bookPrint };

    const outcome = successful(planScriptPages(state, 'en-US', draft));
    const next = { ...state, ...outcome.updates };
    expect(outcome).toMatchObject({ added: 1, removed: 0, removedWithArtwork: 0, structureChanged: true });
    expect(next.visible_images).toHaveLength(17);
    expect(next.visible_images[0]).toBe('cover.png');
    expect(isStoryPlaceholder(next.visible_images[1])).toBe(true);
    expect(next.visible_images.slice(2)).toEqual(artwork.slice(1));
    expect(getStoryboard(next).page_ids.slice(2)).toEqual(getStoryboard(state).page_ids.slice(1));
    expect(next.languages?.['en-US'].script).toBe(draft);
    expect(parseStoryScript(draft).pageRegions.get(10)?.get(2)).toBe('Second caption with  spaces.');
    expect(next.print_settings?.has_back_cover).toBe(true);
    expect(successful(planScriptPages(state, 'en-US', draft)).updates).toEqual(outcome.updates);
  });

  it('preserves every unchanged artifact and translated caption when inserting before composed art and numbered back cover', () => {
    const original = '[Cover]Book\n[Title]Title\n[1]First\n[2]Second\n[2.2]Aside\n[3]Back';
    const translation = '[封面] 书\r\n[扉页]\r\n[1] 第一\r\n\r\n[2]  第二\r\n[02.2]旁白  \r\n[3]封底\r\n';
    let state = { ...book(original, ['cover.png', 'title.png', 'first.png', 'second.png', 'back.png'], translation), print_settings: bookPrint };
    state = { ...state, ...setPageLayout(state, 'old-3', 'columns') };
    state = { ...state, ...adoptPageRegionArtwork(state, 'old-3', 'image-2', 'right.png') };
    state.image_adjustments = { '3': { offset_x: 13 } };
    state.page_settings = { '3': { print_only: true }, '4': { hide_text: true } };
    state.languages!['zh-CN'].page_text_overrides = { '3': { font_size: 26 } };

    const draft = '[Cover]Book\n[Title]Title\n[1]First\n[2]New\n[3]Second\n[3.2]Aside\n[4]Back';
    const outcome = successful(planScriptPages(state, 'en-US', draft));
    const next = { ...state, ...outcome.updates };
    expect(outcome).toMatchObject({ added: 1, removed: 0, removedWithTranslations: 0, structureChanged: true });
    expect(next.visible_images.slice(0, 3)).toEqual(state.visible_images.slice(0, 3));
    expect(isStoryPlaceholder(next.visible_images[3])).toBe(true);
    expect(next.visible_images.slice(4)).toEqual(state.visible_images.slice(3));
    expect(getStoryboard(next).page_ids.slice(4)).toEqual(['old-3', 'old-4']);
    expect(next.page_compositions?.['old-3']).toEqual(state.page_compositions?.['old-3']);
    expect(next.storyboard?.scenes['old-3']).toBe('Illustration notes');
    expect(next.image_adjustments?.['4']).toEqual({ offset_x: 13 });
    expect(next.page_settings).toEqual({ '4': { print_only: true }, '5': { hide_text: true } });
    expect(next.languages?.['en-US'].script).toBe(draft);
    expect(next.languages?.['zh-CN']).toMatchObject({
      script: translation.replace('[2]  第二', '[3]  第二').replace('[02.2]', '[03.2]').replace('[3]封底', '[4]封底'),
      page_text_overrides: { '4': { font_size: 26 } },
    });
    expect(next.trashed_images).toEqual([]);
  });

  it('counts removed translated pages and trashes only their orphaned region artwork', () => {
    const translation = '[封面]书\n[1]第一段\n[1.2]第一段附注\n[2]第二段\n[9]尚未分页';
    let state = book('[Cover]Book\n[1]First\n[2]Second', ['cover.png', 'first.png', 'second.png'], translation);
    state = { ...state, ...setPageLayout(state, 'old-1', 'columns') };
    state = { ...state, ...adoptPageRegionArtwork(state, 'old-1', 'image-2', 'extra.png') };
    const outcome = successful(planScriptPages(state, 'en-US', '[Cover]Book\n[1]Second'));
    const next = { ...state, ...outcome.updates };
    expect(outcome).toMatchObject({ added: 0, removed: 1, removedWithArtwork: 1, removedWithTranslations: 1, structureChanged: true });
    expect(next.visible_images).toEqual(['cover.png', 'second.png']);
    expect(next.storyboard?.page_ids).toEqual(['old-0', 'old-2']);
    expect(next.trashed_images).toEqual(expect.arrayContaining(['first.png', 'extra.png']));
    expect(next.languages?.['zh-CN'].script).toBe('[封面]书\n[1]第二段\n[9]尚未分页');
  });

  it('keeps a legacy caption linked to the same logical slot when only wording changes', () => {
    const state = book('[1]Before', ['cover.png', 'first.png']);
    const outcome = successful(planScriptPages(state, 'en-US', '[1]After\r\n'));
    expect(outcome).toMatchObject({ added: 0, removed: 0, structureChanged: false });
    expect(outcome.updates.visible_images).toBeUndefined();
    expect(outcome.updates.languages?.['en-US'].script).toBe('[1]After\r\n');
  });

  it('accepts sparse translations in the shared slots and prevents a different title offset', () => {
    const state = book('[Cover]Book\n[Title]\n[1]First\n[2]Second', ['cover.png', 'title.png', 'first.png', 'second.png'], '');
    const draft = '[扉页]\n[2.2]只翻译第二页第二段。\u3000';
    expect(successful(planScriptPages(state, 'zh-CN', draft))).toMatchObject({
      structureChanged: false, updates: { languages: { 'zh-CN': { script: draft } } },
    });
    expect(planScriptPages(state, 'zh-CN', '[扉页]\n[3]未创建')).toMatchObject({
      ok: false, issue: { code: 'outside-primary', line: 2, page: 3 },
    });
    expect(planScriptPages(state, 'zh-CN', '[2]缺少扉页')).toEqual({
      ok: false, issue: { code: 'title-mismatch', language: 'zh-CN', hasTitle: true },
    });
  });

  it('adds the shared title to translations and removes only their blank title markers', () => {
    const translation = '[00]旧封面\r\n[作者]署名\r\n[1]翻译\r\n[1.2]附注\r\n';
    const state = book('[Cover]Book\n[1]First', ['cover.png', 'first.png'], translation);
    const added = successful(planScriptPages(state, 'en-US', '[Cover]Book\n[Title]\n[1]First'));
    const withTitle = { ...state, ...added.updates };
    expect(added).toMatchObject({ added: 1, removed: 0, structureChanged: true });
    expect(withTitle.visible_images[2]).toBe('first.png');
    expect(withTitle.storyboard?.page_ids[2]).toBe('old-1');
    expect(withTitle.languages?.['zh-CN'].script).toBe('[封面]旧封面\r\n[作者]署名\r\n[扉页]\r\n[1]翻译\r\n[1.2]附注\r\n');
    const removed = successful(planScriptPages(withTitle, 'en-US', '[Cover]Book\n[1]First'));
    const withoutTitle = { ...withTitle, ...removed.updates };
    expect(removed).toMatchObject({ added: 0, removed: 1, removedWithTranslations: 0, structureChanged: true });
    expect(withoutTitle.visible_images).toEqual(state.visible_images);
    expect(withoutTitle.languages?.['zh-CN'].script).toBe('[封面]旧封面\r\n[作者]署名\r\n\r\n[1]翻译\r\n[1.2]附注\r\n');

    const translatedTitle = {
      ...withTitle,
      languages: { ...withTitle.languages!, 'zh-CN': { script: '[扉页.2]独立翻译的扉页\n[1]翻译' } },
    };
    expect(planScriptPages(translatedTitle, 'en-US', '[Cover]Book\n[1]First')).toEqual({
      ok: false, issue: { code: 'translated-title-content', language: 'zh-CN', line: 1, tag: '[扉页.2]' },
    });
  });

  it('protects out-of-range legacy text and fixed back-cover artwork', () => {
    const state = book('[Cover]Book\n[1]First', ['cover.png', 'first.png'], '[1]第一\n[3]未来');
    expect(planScriptPages(state, 'en-US', '[1]First\n[2]Second\n[3]Third')).toMatchObject({
      ok: false, issue: { code: 'translation-conflict', language: 'zh-CN', line: 2, page: 3 },
    });
    const back = { ...book('[1]First\n[2]Back', ['cover.png', 'first.png', 'back.png']), print_settings: bookPrint };
    expect(planScriptPages(back, 'en-US', '[1]Back\n[2]First')).toEqual({
      ok: false, issue: { code: 'back-cover-conflict', page: 1 },
    });
  });

  it('reports the exact first bad slot, gap or misplaced text', () => {
    expect(parseScriptPages('[1]A\r\n[1.2]B\r\n[01.2]C')).toEqual({
      ok: false, issue: { code: 'duplicate-slot', line: 3, tag: '[01.2]', page: 1 },
    });
    expect(parseScriptPages('[1]A\n[3]C')).toEqual({
      ok: false, issue: { code: 'missing-page', line: 2, tag: '[3]', page: 2 },
    });
    expect(parseScriptPages('[1]\n[2.0]')).toEqual({
      ok: false, issue: { code: 'invalid-tag', line: 2, tag: '[2.0]' },
    });
    expect(parseScriptPages('[1]\n[2')).toEqual({
      ok: false, issue: { code: 'invalid-tag', line: 2, tag: '[2' },
    });
    expect(parseScriptPages('\nNot yet paginated\n[1]')).toEqual({
      ok: false, issue: { code: 'unpaged-text', line: 2 },
    });
    expect(parseScriptPages('[999999]')).toEqual({
      ok: false, issue: { code: 'missing-page', line: 1, tag: '[999999]', page: 1 },
    });
    expect(parseScriptPages('[9007199254740992]')).toEqual({
      ok: false, issue: { code: 'page-limit', line: 1, tag: '[9007199254740992]' },
    });
  });

  it('applies 121 contiguous manual pages and their sparse translations while retaining the AI proposal cap', () => {
    const state = book('[Cover]Book', ['cover.png'], '');
    const script = '[Cover]Book\n' + Array.from({ length: 121 }, (_, index) => '[' + (index + 1) + ']Page ' + (index + 1)).join('\n');
    const plan = successful(planScriptPages(state, 'en-US', script));
    expect(plan).toMatchObject({ added: 121, removed: 0, structureChanged: true });
    const next = { ...state, ...plan.updates };
    expect(next.visible_images).toHaveLength(122);
    const translated = successful(planScriptPages(next, 'zh-CN', '[121.2]译文'));
    expect(translated.updates.languages?.['zh-CN'].script).toBe('[121.2]译文');
    expect(buildManualPagination(script)).toBeNull();
  });

  it('uses bilingual front matter and accepts a blank page with secondary slots only', () => {
    const result = parseScriptPages('[Cover]\n[封面.2]补充\n[作者]\n[扉页.2]\n[1.2]\n');
    expect(result).toEqual({
      ok: true, pages: { cover: new Map([[1, ''], [2, '补充']]), title: new Map([[2, '']]), author: '',
        hasTitle: true, body: new Map([[1, new Map([[2, '']])]]) },
    });
  });
});
