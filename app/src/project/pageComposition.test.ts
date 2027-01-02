import { describe, expect, it } from 'vitest';
import type { PageRegionEdit, ProjectState, RegionRect } from './model';
import { createProjectLanguage, resolveProjectLanguageState } from './languages';
import { migrateProjectState, PROJECT_SCHEMA_VERSION } from './migrate';
import {
  adoptPageRegionArtwork, applyPageRegionEdits, ARTWORK_TRASH_LIMIT, canMakeLegacyTextGeometryAutomatic, getActiveArtworkSources, getPageComposition, getPageRegionText,
  getPageRegionTextStyle, hasPageComposition, requiresPageComposition, setPageLayout,
  normalizeArtworkTrash,
} from './pageComposition';
import { canSetStoryPageBlank, clearPageArtwork, deletePage, insertBlankPage, movePage, pageHasArtwork, setStoryPageBlank } from '../editor/pageCollection';
import { ProjectHistory, sameProjectContent } from './history';
import { parseStoryScript } from '../story/script';
import { getIllustrationBaseline, getStoryboard, MAX_ILLUSTRATION_BASELINE_CHANGES, withIllustrationBaseline } from './storyboard';

function book(): ProjectState {
  return migrateProjectState({
    schema_version: PROJECT_SCHEMA_VERSION,
    project_name: 'Composition fixture', last_modified: '2026-12-22T00:00:00Z',
    visible_images: ['cover.png', 'title.png', 'body.png', 'last.png'], trashed_images: [],
    storyboard: { page_ids: ['cover', 'title', 'first', 'last'], scenes: { first: 'An old scene' }, source: '', style: '', references: [] },
    canvas_width: 800, canvas_height: 600, default_language: 'en-US',
    languages: {
      'en-US': { ...createProjectLanguage('en-US', '[Cover]\nBook\n[Author]\nLin\n[Title]\nTitle\n[1]\nFirst\n[2]\nLast'),
        page_text_overrides: { '2': { font_size: 31, offset_x: 17 } } },
      'zh-CN': createProjectLanguage('zh-CN', '[封面]\n绘本\n[作者]\n林\n[扉页]\n扉页\n[1]\n第一段\n[2]\n最后'),
    },
    image_adjustments: { '2': { scale: 1.24, offset_x: 13, bg_color: '#daccbb', brightness: 11 } },
    page_settings: { '2': { print_only: true } },
  });
}

describe('persistent illustration baselines', () => {
  const reference = `style-ref-${'a'.repeat(64)}.png`;
  const secondReference = `style-ref-${'b'.repeat(64)}.png`;

  it('keeps the baseline through artwork adoption, clear, and a page move, then prunes a retired frame', () => {
    let state = withIllustrationBaseline(book(), 'first', undefined, { reference });
    state = { ...state, ...clearPageArtwork(state, 2) };
    expect(getIllustrationBaseline(getStoryboard(state), 'first')).toEqual({ reference });
    state = { ...state, ...setPageLayout(state, 'first', 'columns') };
    state = withIllustrationBaseline(state, 'first', 'image-2', { reference: secondReference });
    state = { ...state, ...adoptPageRegionArtwork(state, 'first', 'image-1', 'adopted.png') };
    state = { ...state, ...applyPageRegionEdits(state, 'first', 'en-US', [
      { id: 'image-1', kind: 'image', action: 'update', clear_artwork: true },
    ]) };
    state = { ...state, ...movePage(state, 2, 3) };
    const reopened = migrateProjectState(JSON.parse(JSON.stringify(state)));
    expect(reopened.storyboard?.illustration_baselines).toEqual({ first: {
      'image-1': { reference }, 'image-2': { reference: secondReference },
    } });
    expect(getStoryboard(reopened).references).toEqual([]);
    expect(getIllustrationBaseline(getStoryboard(reopened), 'last', 'image-1')).toBeUndefined();
    const collapsed = { ...reopened, ...setPageLayout(reopened, 'first', 'single', 'image-2') };
    expect(collapsed.storyboard?.illustration_baselines).toEqual({ first: { 'image-2': { reference: secondReference } } });
    expect(withIllustrationBaseline(collapsed, 'first', 'image-1', { reference })).toBe(collapsed);
    const removed = { ...collapsed, ...deletePage(collapsed, 3) };
    expect(removed.storyboard?.illustration_baselines).toBeUndefined();
  });

  it('keeps only recent distinct accepted clauses for the same reference and clears them on a new pin', () => {
    let state = book();
    expect(getStoryboard(state).illustration_baselines).toBeUndefined();
    expect(withIllustrationBaseline(state, 'missing', undefined, { reference })).toBe(state);
    expect(withIllustrationBaseline(state, 'first', 'image-2', { reference })).toBe(state);
    state = withIllustrationBaseline(state, 'first', 'image-1', { reference });
    state = withIllustrationBaseline(state, 'first', undefined, { reference, accepted_restyle: true });
    expect(getIllustrationBaseline(getStoryboard(state), 'first')).toEqual({ reference, accepted_restyle: true });
    const clauses = Array.from({ length: MAX_ILLUSTRATION_BASELINE_CHANGES + 2 }, (_, i) => `Change ${i}`);
    state = withIllustrationBaseline(state, 'first', undefined, { reference, accepted_changes: [
      ...clauses, clauses[5], ' ', 'a\0b', 'x'.repeat(501),
    ] });
    state = withIllustrationBaseline(state, 'first', 'image-1', { reference });
    expect(getIllustrationBaseline(getStoryboard(state), 'first')).toEqual({
      reference, accepted_changes: clauses.slice(2), accepted_restyle: true,
    });
    state = withIllustrationBaseline(state, 'first', undefined, { reference: secondReference });
    expect(getIllustrationBaseline(getStoryboard(state), 'first')).toEqual({ reference: secondReference });
    state = withIllustrationBaseline(state, 'first', undefined, null);
    expect(getStoryboard(state).illustration_baselines).toBeUndefined();
  });
});

describe('canonical page compositions', () => {
  it('keeps the latest thirty unique unreferenced assets in deterministic page/region order', () => {
    let state = book();
    state = { ...state, ...setPageLayout(state, 'first', 'columns') };
    state = { ...state, ...adoptPageRegionArtwork(state, 'first', 'image-2', 'right.png') };
    const ref = `style-ref-${'a'.repeat(64)}.png`;
    state.storyboard = { ...getStoryboard(state), references: ['style.png'], characters: [{ id: 'bird', name: 'Bird', description: 'Blue', reference: ref }] };
    state.trashed_images = [...Array.from({ length: 35 }, (_, i) => `old-${i}.png`), 'old-10.png', 'body.png', 'right.png', 'style.png', ref, 'blank://empty-old'];
    state.trashed_images = normalizeArtworkTrash(state);
    expect(state.trashed_images).toHaveLength(ARTWORK_TRASH_LIMIT);
    expect(state.trashed_images[state.trashed_images.length - 1]).toBe('old-10.png');
    for (const source of ['body.png', 'right.png', 'style.png', ref]) expect(state.trashed_images).not.toContain(source);
    const cleared = { ...state, ...clearPageArtwork(state, 2) };
    expect(cleared.trashed_images).toHaveLength(ARTWORK_TRASH_LIMIT);
    expect(cleared.trashed_images.slice(-2)).toEqual(['body.png', 'right.png']);
    expect(new Set(cleared.trashed_images).size).toBe(ARTWORK_TRASH_LIMIT);
    const history = new ProjectHistory<ProjectState>(structuredClone, 10, sameProjectContent);
    history.reset(state);
    history.push(cleared);
    expect(history.undo()?.trashed_images).toEqual(state.trashed_images);
    expect(history.redo()?.trashed_images).toEqual(cleared.trashed_images);
  });
  it('keeps the selected full-page artwork, merges editions by slot, retains primary style and trashes only unowned assets', () => {
    let state = book();
    state = { ...state, ...setPageLayout(state, 'first', 'grid') };
    for (const [id, source] of [['image-2', 'right.png'], ['image-3', 'cover.png'], ['image-4', 'discard.png']]) {
      state = { ...state, ...adoptPageRegionArtwork(state, 'first', id, source) };
    }
    state = { ...state, storyboard: { ...getStoryboard(state), references: ['body.png'] },
      page_settings: { '2': { print_only: true, hide_text: true } }, global_script: '[Cover]\nLegacy\n[Title]\nTitle\n[1.3]\nThird\n[1]\nBase\n[1.2]\nSecond\n[2]\nLast',
      languages: { ...state.languages!, 'en-US': { ...state.languages!['en-US'],
        script: '[Cover]\nBook\n[Author]\nLin\n[Title]\nTitle\n[1.3]\nThird\n[1]\nFirst\n[1.2]\nSuperseded\n[1.2]\nSecond\n[2]\nLast' },
        'zh-CN': { ...state.languages!['zh-CN'], script: '[封面]\n绘本\n[作者]\n林\n[扉页]\n扉页\n[1.3]\n第三\n[1]\n第一\n[1.2]\n第二\n[2]\n最后' } } };
    state = { ...state, ...applyPageRegionEdits(state, 'first', 'en-US', [
      { id: 'image-2', kind: 'image', action: 'update', scene: 'Right scene', fit: 'contain', adjustments: { scale: 1.3, brightness: 14 } },
      { id: 'text-1', kind: 'text', action: 'update', auto_height: false, style: { font_size: 33 }, language_rect: { x: 0.1, width: 0.3 } },
      { id: 'text-2', kind: 'text', action: 'update', style: { font_size: 41 } },
    ]) };
    state = { ...state, ...applyPageRegionEdits(state, 'first', 'zh-CN', [
      { id: 'text-1', kind: 'text', action: 'update', style: { text_color: '#123456' }, language_rect: { x: 0.15, width: 0.2 } },
    ]) };
    const survivor = state.page_compositions!.first.image_regions[1];
    const collapsed = { ...state, ...setPageLayout(state, 'first', 'single', 'image-2') };
    const composition = collapsed.page_compositions!.first;
    expect(composition.image_regions).toEqual([{ ...survivor, rect: { x: 0, y: 0, width: 1, height: 1 } }]);
    expect(composition.text_regions).toMatchObject([{ id: 'text-1', slot: 1, auto_height: false, rect: { x: 0.05, y: 0.68, width: 0.9, height: 0.28 } }]);
    expect(composition.retired_region_ids).toEqual(expect.arrayContaining(['image-1', 'image-3', 'image-4', 'text-2', 'text-3', 'text-4']));
    expect(collapsed.visible_images).toEqual(['cover.png', 'title.png', 'right.png', 'last.png']);
    expect(collapsed.trashed_images).toContain('discard.png');
    expect(collapsed.trashed_images).not.toContain('cover.png');
    expect(collapsed.trashed_images).not.toContain('body.png');
    expect(collapsed.storyboard!.scenes.first).toBe('An old scene');
    expect(collapsed.page_settings).toEqual(state.page_settings);
    for (const [script, expected] of [[collapsed.languages!['en-US'].script, 'First\nSecond\nThird'],
      [collapsed.languages!['zh-CN'].script, '第一\n第二\n第三'], [collapsed.global_script!, 'Base\nSecond\nThird']]) {
      const parsed = parseStoryScript(script);
      expect(parsed.pageText.get(2)).toBe(expected);
      expect([...parsed.pageRegions.get(2)!.keys()]).toEqual([1]);
      expect(parsed.pageText.get(3)).toBeTruthy();
    }
    expect(collapsed.languages!['en-US'].region_text_overrides?.['first/text-1']).toEqual({ style: { font_size: 33 } });
    expect(collapsed.languages!['en-US'].region_text_overrides?.['first/text-2']).toBeUndefined();
    expect(collapsed.languages!['zh-CN'].region_text_overrides?.['first/text-1']).toEqual({ style: { text_color: '#123456' } });
    const expanded = { ...collapsed, ...setPageLayout(collapsed, 'first', 'columns') };
    expect(expanded.page_compositions!.first.image_regions[0].id).toBe('image-2');
    expect(composition.retired_region_ids).not.toContain(expanded.page_compositions!.first.image_regions[1].id);
    expect(composition.retired_region_ids).not.toContain(expanded.page_compositions!.first.text_regions[1].id);
    const history = new ProjectHistory<ProjectState>(structuredClone, 10, sameProjectContent);
    history.reset(state); history.push(collapsed);
    expect(history.undo()).toEqual(state);
    expect(history.redo()).toEqual(collapsed);
    expect(() => setPageLayout(collapsed, 'first', 'columns', 'image-2')).toThrow('INVALID_PAGE_LAYOUT');
    expect(() => setPageLayout(collapsed, 'first', 'single', 'image-1')).toThrow('REGION_NOT_FOUND');
    expect(() => setPageLayout(collapsed, 'first', 'single', 'text-1')).toThrow('REGION_NOT_FOUND');
  });

  it('retains the independent cover author and promotes a title-only secondary caption without losing title identity', () => {
    let state = book();
    state = { ...state, ...setPageLayout(state, 'cover', 'columns') };
    state = { ...state, ...applyPageRegionEdits(state, 'cover', 'en-US', [
      { id: 'text-2', kind: 'text', action: 'update', text: 'Subtitle' },
      { id: 'author', kind: 'text', action: 'update', style: { font_size: 14 }, language_rect: { x: 0.1, width: 0.8 } },
    ]) };
    const author = getPageComposition(state, 'cover', 'en-US')!.text_regions.find(region => region.role === 'author');
    state = { ...state, ...setPageLayout(state, 'cover', 'single') };
    expect(parseStoryScript(state.languages!['en-US'].script)).toMatchObject({ author: 'Lin', hasTitle: true });
    expect(parseStoryScript(state.languages!['en-US'].script).pageText.get(0)).toBe('Book\nSubtitle');
    expect(getPageComposition(state, 'cover', 'en-US')!.text_regions.find(region => region.role === 'author')).toEqual(author);
    expect(state.languages!['en-US'].region_text_overrides?.['cover/author']?.style?.font_size).toBe(14);
    const title = getPageComposition(state, 'title')!;
    state = { ...state, page_compositions: { ...state.page_compositions, title: { ...title,
      text_regions: [{ id: 'subtitle', name: 'Half title', slot: 2, rect: { x: 0.1, y: 0.2, width: 0.5, height: 0.2 }, auto_height: false }] } },
      languages: { ...state.languages!, 'en-US': { ...state.languages!['en-US'], script: '[Cover]\nBook\n[Author]\nLin\n[Title.2]\nHalf title\n[1]\nFirst\n[2]\nLast' },
        'zh-CN': { ...state.languages!['zh-CN'], script: '[封面]\n绘本\n[作者]\n林\n[扉页.2]\n半标题\n[1]\n第一段\n[2]\n最后' } } };
    const singleTitle = { ...state, ...setPageLayout(state, 'title', 'single') };
    expect(getPageComposition(singleTitle, 'title')!.text_regions).toMatchObject([{ id: 'subtitle', slot: 1, auto_height: false }]);
    for (const [language, expected] of [['en-US', 'Half title'], ['zh-CN', '半标题']]) {
      const parsed = parseStoryScript(singleTitle.languages![language].script);
      expect(parsed.hasTitle).toBe(true);
      expect(parsed.pageText.get(1)).toBe(expected);
      expect([...parsed.pageRegions.get(1)!.keys()]).toEqual([1]);
      expect(parsed.pageText.get(2)).toBeTruthy();
    }
  });

  it('defaults to the first region with real artwork even when the first region is empty', () => {
    let state = book();
    state = { ...state, ...setPageLayout(state, 'first', 'columns') };
    state = { ...state, ...adoptPageRegionArtwork(state, 'first', 'image-2', 'right.png') };
    state = { ...state, ...applyPageRegionEdits(state, 'first', 'en-US', [
      { id: 'image-1', kind: 'image', action: 'update', clear_artwork: true },
    ]) };
    const next = { ...state, ...setPageLayout(state, 'first', 'single') };
    expect(next.visible_images[2]).toBe('right.png');
    expect(next.page_compositions!.first.image_regions.map(region => region.id)).toEqual(['image-2']);
    const empty = { ...state, ...setPageLayout(state, 'first', 'single', 'image-1') };
    expect(empty.visible_images[2]).toBe('blank://story-first');
    expect(empty.trashed_images).toContain('right.png');
  });

  it('preserves legacy and old explicit fixed height while new text and geometry default to automatic', () => {
    const original = book();
    const implicit = getPageComposition(original, 'first', 'en-US')!.text_regions[0];
    expect(implicit.legacy_layout).toBe(true);
    expect(implicit.auto_height).toBeUndefined();
    let state = { ...original, ...applyPageRegionEdits(original, 'first', 'en-US', [
      { id: 'text-1', kind: 'text', action: 'update', auto_height: true },
    ]) };
    expect(getPageComposition(state, 'first', 'en-US')!.text_regions[0]).toMatchObject({ rect: implicit.rect, auto_height: true });
    expect(state.page_compositions!.first.text_regions[0].legacy_layout).toBeUndefined();
    state = { ...state, ...setPageLayout(state, 'first', 'columns') };
    expect(state.page_compositions!.first.text_regions.map(region => region.auto_height)).toEqual([true, true]);
    // Old canonical layouts stored no flag for explicitly positioned text.
    const old = structuredClone(state);
    delete old.page_compositions!.first.text_regions[0].auto_height;
    state = { ...old, ...setPageLayout(old, 'first', 'grid') };
    expect(state.page_compositions!.first.text_regions.map(region => region.auto_height)).toEqual([undefined, true, true, true]);
    const shared = state.page_compositions!.first.text_regions[1].rect;
    const changed = { ...state, ...applyPageRegionEdits(state, 'first', 'en-US', [
      { id: 'text-2', kind: 'text', action: 'update', auto_height: false, language_rect: { height: 0.1 } },
      { id: 'new-caption', kind: 'text', action: 'create', name: 'New', rect: { x: 0, y: 0, width: 0.3, height: 0.1 } },
    ]) };
    expect(changed.page_compositions!.first.text_regions[1]).toMatchObject({ rect: shared, auto_height: false });
    expect(getPageComposition(changed, 'first', 'en-US')!.text_regions[1].rect.height).toBe(0.1);
    expect(getPageComposition(changed, 'first', 'zh-CN')!.text_regions[1].rect).toEqual(shared);
    expect(changed.page_compositions!.first.text_regions.find(region => region.id === 'new-caption')?.auto_height).toBe(true);
    const migrated = migrateProjectState(JSON.parse(JSON.stringify(changed)));
    expect(migrated.page_compositions!.first.text_regions.map(region => region.auto_height)).toEqual([undefined, false, true, true, true]);
    const preset = { ...migrated, ...setPageLayout(migrated, 'first', 'rows') };
    expect(preset.page_compositions!.first.text_regions.slice(0, 2).map(region => region.auto_height)).toEqual([undefined, false]);
    for (const invalid of [
      { id: 'image-1', kind: 'image', action: 'update', auto_height: false },
      { id: 'text-1', kind: 'text', action: 'remove', auto_height: true },
      { id: 'text-1', kind: 'text', action: 'update', auto_height: 'yes' },
    ]) expect(() => applyPageRegionEdits(state, 'first', 'en-US', [invalid as PageRegionEdit])).toThrow('INVALID_REGION_EDIT');
  });

  it('keeps legacy placement in other editions until their geometry is explicitly changed', () => {
    const state = book();
    const original = getPageComposition(state, 'first', 'zh-CN')!.text_regions[0];
    const rect = { x: .1, y: .27, width: .45, height: .12 };
    const next = { ...state, ...applyPageRegionEdits(state, 'first', 'en-US', [
      { id: 'text-1', kind: 'text', action: 'update', language_rect: rect, auto_height: true },
    ]) };
    expect(next.page_compositions!.first.text_regions[0]).toMatchObject({ legacy_layout: true, auto_height: true, rect: original.rect });
    expect(getPageComposition(next, 'first', 'en-US')!.text_regions[0]).toMatchObject({ rect, auto_height: true });
    expect(getPageComposition(next, 'first', 'en-US')!.text_regions[0].legacy_layout).toBeUndefined();
    expect(getPageComposition(next, 'first', 'zh-CN')!.text_regions[0]).toMatchObject({ legacy_layout: true, rect: original.rect });

    const olderFixed = { ...state, ...applyPageRegionEdits(state, 'first', 'en-US', [
      { id: 'text-1', kind: 'text', action: 'update', language_rect: rect },
    ]) };
    expect(canMakeLegacyTextGeometryAutomatic(olderFixed, 'first', 'text-1')).toBe(false);
    expect(getPageComposition(olderFixed, 'first', 'en-US')!.text_regions[0].auto_height).toBeUndefined();
  });

  it('clears exact image sources without retiring the regions or losing shared assets or layout', () => {
    const original = book();
    let state = { ...original, ...setPageLayout(original, 'first', 'columns') };
    state = { ...state, ...adoptPageRegionArtwork(state, 'first', 'image-2', 'right.png', 'A far bank') };
    state = { ...state, storyboard: { ...getStoryboard(state), references: ['body.png'] } };
    const before = structuredClone(state);
    const composition = state.page_compositions!.first;
    const clear = { id: 'image-1', kind: 'image', action: 'update', clear_artwork: true } as const;
    const first = { ...state, ...applyPageRegionEdits(state, 'first', 'en-US', [clear]) };
    const emptyFirst = { ...composition.image_regions[0] };
    delete emptyFirst.source;
    expect(first.page_compositions!.first.image_regions[0]).toEqual(emptyFirst);
    expect(first.page_compositions!.first.image_regions[1]).toEqual(composition.image_regions[1]);
    expect(first.page_compositions!.first.text_regions).toEqual(composition.text_regions);
    expect(first.page_compositions!.first.preset).toBe('columns');
    expect(first.visible_images[2]).toBe('right.png');
    expect(first.trashed_images).not.toContain('body.png'); // still a shared style reference
    expect(applyPageRegionEdits(first, 'first', 'en-US', [clear])).toEqual({});
    const all = { ...first, ...clearPageArtwork(first, 2) };
    expect(all.visible_images[2]).toBe('blank://story-first');
    expect(pageHasArtwork(all, 2)).toBe(false);
    expect(all.page_compositions!.first.image_regions.map(region => [region.id, region.source])).toEqual([['image-1', undefined], ['image-2', undefined]]);
    expect(all.page_compositions!.first.preset).toBe('columns');
    expect(all.page_compositions!.first.background_color).toBe(composition.background_color);
    expect(all.trashed_images).toContain('right.png');
    expect(all.trashed_images).not.toContain('body.png');
    expect(all.languages).toEqual(before.languages);
    expect(all.storyboard).toEqual(before.storyboard);
    expect(clearPageArtwork(all, 2)).toEqual({});
    expect(state).toEqual(before);
  });

  it('only trashes a shared source after the final clear and rejects combining clear with unrelated region fields', () => {
    const original = book();
    let state = { ...original, ...setPageLayout(original, 'first', 'columns') };
    state = { ...state, ...adoptPageRegionArtwork(state, 'first', 'image-2', 'body.png') };
    const first = { ...state, ...applyPageRegionEdits(state, 'first', 'en-US', [
      { id: 'image-1', kind: 'image', action: 'update', clear_artwork: true },
    ]) };
    expect(first.visible_images[2]).toBe('body.png');
    expect(first.trashed_images).not.toContain('body.png');
    const last = { ...first, ...applyPageRegionEdits(first, 'first', 'en-US', [
      { id: 'image-2', kind: 'image', action: 'update', clear_artwork: true },
    ]) };
    expect(last.trashed_images.filter(source => source === 'body.png')).toHaveLength(1);
    for (const invalid of [
      { id: 'text-1', kind: 'text', action: 'update', clear_artwork: true },
      { id: 'image-1', kind: 'image', action: 'remove', clear_artwork: true },
      { id: 'new', kind: 'image', action: 'create', clear_artwork: true },
      { id: 'image-1', kind: 'image', action: 'update', clear_artwork: false },
      { id: 'image-1', kind: 'image', action: 'update', clear_artwork: true, scene: 'Replacement direction' },
      { id: 'image-1', kind: 'image', action: 'update', source: 'arbitrary.png' },
    ]) expect(() => applyPageRegionEdits(state, 'first', 'en-US', [invalid as PageRegionEdit])).toThrow('INVALID_REGION_EDIT');
  });
  it.each(['diagonal-down', 'diagonal-up'] as const)('projects %s as two mirrored rectangular illustrations and opposite captions', preset => {
    const original = book();
    const state = { ...original, ...setPageLayout(original, 'first', preset) };
    const composition = getPageComposition(state, 'first')!;
    const left = preset === 'diagonal-down';
    const assertRect = (actual: RegionRect, expected: RegionRect) => {
      (['x', 'y', 'width', 'height'] as const).forEach(key => expect(actual[key]).toBeCloseTo(expected[key], 12));
    };
    expect(composition.preset).toBe(preset);
    expect(composition.image_regions.map(region => region.id)).toEqual(['image-1', 'image-2']);
    expect(composition.text_regions.map(region => region.id)).toEqual(['text-1', 'text-2']);
    assertRect(composition.image_regions[0].rect, { x: left ? 0.035 : 0.405, y: 0.035, width: 0.56, height: 0.459 });
    assertRect(composition.image_regions[1].rect, { x: left ? 0.405 : 0.035, y: 0.506, width: 0.56, height: 0.459 });
    assertRect(composition.text_regions[0].rect, { x: left ? 0.63 : 0.035, y: 0.09008, width: 0.335, height: 0.34884 });
    assertRect(composition.text_regions[1].rect, { x: left ? 0.035 : 0.63, y: 0.56108, width: 0.335, height: 0.34884 });
    expect(composition.image_regions[0]).toMatchObject({ source: 'body.png', scene: 'An old scene', adjustments: original.image_adjustments!['2'] });
    expect(state.visible_images).toEqual(original.visible_images);
  });

  it('mirrors existing diagonal layouts while retaining region identity, artwork, scenes, scripts and language geometry', () => {
    const initial = book();
    let state = { ...initial, ...setPageLayout(initial, 'first', 'diagonal-down') };
    state = { ...state, ...adoptPageRegionArtwork(state, 'first', 'image-2', 'second.png', 'Another scene') };
    state = { ...state, ...applyPageRegionEdits(state, 'first', 'en-US', [
      { id: 'text-2', kind: 'text', action: 'update', text: 'Second caption', style: { font_size: 24 },
        language_rect: { x: 0.07, y: 0.64, width: 0.26, height: 0.2 } },
    ]) };
    state = { ...state, ...applyPageRegionEdits(state, 'first', 'zh-CN', [
      { id: 'text-2', kind: 'text', action: 'update', text: '第二段' },
    ]) };
    const before = state.page_compositions!.first;
    const englishRect = getPageComposition(state, 'first', 'en-US')!.text_regions[1].rect;
    const next = { ...state, ...setPageLayout(state, 'first', 'diagonal-up') };
    const after = next.page_compositions!.first;
    const withoutRect = <T extends { rect: RegionRect }>(regions: T[]) => regions.map(({ rect, ...content }) => {
      void rect;
      return content;
    });
    expect(withoutRect(after.image_regions)).toEqual(withoutRect(before.image_regions));
    expect(withoutRect(after.text_regions)).toEqual(withoutRect(before.text_regions));
    expect(next.visible_images).toEqual(state.visible_images);
    expect(next.trashed_images).toEqual(state.trashed_images);
    expect(next.languages).toBe(state.languages);
    expect(getPageComposition(next, 'first', 'en-US')!.text_regions[1].rect).toEqual(englishRect);
    expect(getPageComposition(next, 'first', 'zh-CN')!.text_regions[1].rect.x).toBe(0.63);
    expect(getPageRegionText(next, 'first', after.text_regions[1], 'zh-CN')).toBe('第二段');
  });

  it('alternates all existing regions on diagonal covers, with shared row heights and clear byline space', () => {
    const initial = book();
    let state = { ...initial, ...setPageLayout(initial, 'cover', 'grid') };
    state = { ...state, ...applyPageRegionEdits(state, 'cover', 'en-US', [
      { id: 'image-4', kind: 'image', action: 'remove' },
      { id: 'text-4', kind: 'text', action: 'update', text: 'Fourth chapter' },
    ]) };
    state = { ...state, ...adoptPageRegionArtwork(state, 'cover', 'image-3', 'third.png') };
    const before = state.page_compositions!.cover;
    const next = { ...state, ...setPageLayout(state, 'cover', 'diagonal-down') };
    const after = getPageComposition(next, 'cover')!;
    const captions = after.text_regions.filter(region => region.role !== 'author');
    const author = after.text_regions.find(region => region.role === 'author')!;
    expect(after.image_regions.map(region => region.id)).toEqual(before.image_regions.map(region => region.id));
    expect(after.text_regions.map(region => region.id)).toEqual(before.text_regions.map(region => region.id));
    expect(after.image_regions.map(region => region.rect.x)).toEqual([0.035, 0.405, 0.035]);
    expect(captions.map(region => region.rect.x)).toEqual([0.63, 0.035, 0.63, 0.035]);
    after.image_regions.forEach((region, index) => {
      expect(region.rect.height).toBeCloseTo(0.20475, 12);
      expect(captions[index].rect.y).toBeCloseTo(region.rect.y + region.rect.height * 0.12, 12);
    });
    expect(captions[3].rect.y + captions[3].rect.height).toBeLessThan(0.89);
    expect(author.rect.y).toBeGreaterThan(0.89);
    expect(after.image_regions[2].source).toBe('third.png');
    expect(getPageRegionText(next, 'cover', author, 'en-US')).toBe('Lin');
    expect(getPageRegionText(next, 'cover', captions[3], 'en-US')).toBe('Fourth chapter');
    const rects = [...after.image_regions, ...after.text_regions].map(region => region.rect);
    for (const [index, a] of rects.entries()) {
      expect(a.x).toBeGreaterThanOrEqual(0);
      expect(a.y).toBeGreaterThanOrEqual(0);
      expect(a.x + a.width).toBeLessThanOrEqual(1);
      expect(a.y + a.height).toBeLessThanOrEqual(1);
      expect(a.width).toBeGreaterThanOrEqual(0.01);
      expect(a.height).toBeGreaterThanOrEqual(0.01);
      for (const b of rects.slice(index + 1)) {
        const overlap = a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
        expect(overlap).toBe(false);
      }
    }
  });

  it('materializes legacy illustration, caption, author and indexed settings without losing them', () => {
    const state = book();
    const cover = getPageComposition(state, 'cover')!;
    expect(hasPageComposition(state, 'cover')).toBe(false);
    expect(cover.image_regions[0]).toMatchObject({ id: 'image-1', source: 'cover.png', fit: 'contain' });
    expect(cover.text_regions.map(region => [region.id, region.legacy_layout])).toEqual([['text-1', true], ['author', true]]);
    expect(getPageRegionText(state, 'cover', cover.text_regions[1], 'zh-CN')).toBe('林');
    const first = getPageComposition(state, 'first')!;
    expect(first.image_regions[0]).toMatchObject({
      source: 'body.png', scene: 'An old scene', adjustments: state.image_adjustments!['2'],
    });
    const next = { ...state, ...setPageLayout(state, 'first', 'free') };
    expect(hasPageComposition(next, 'first')).toBe(true);
    expect(next.page_compositions?.first.image_regions[0].adjustments).toEqual(state.image_adjustments!['2']);
    expect(next.image_adjustments?.['2']).toBeUndefined();
    expect(next.visible_images).toEqual(state.visible_images);
    expect(next.page_settings).toBe(state.page_settings);
    expect(next.languages).toBe(state.languages);
    expect(getPageRegionTextStyle(next, 'first', first.text_regions[0], 'en-US').overrides).toMatchObject({ font_size: 31, offset_x: 17 });
  });

  it('keeps explicit image regions independent and languages address the same caption slots', () => {
    const initial = book();
    let state = { ...initial, ...setPageLayout(initial, 'first', 'columns') };
    const split = getPageComposition(state, 'first')!;
    expect(split.image_regions.map(region => region.id)).toEqual(['image-1', 'image-2']);
    expect(split.text_regions.map(region => region.id)).toEqual(['text-1', 'text-2']);
    expect(split.image_regions[0].rect).toEqual({ x: 0, y: 0, width: 0.495, height: 1 });
    expect(split.image_regions[1].rect).toEqual({ x: 0.505, y: 0, width: 0.495, height: 1 });
    state = { ...state, ...applyPageRegionEdits(state, 'first', 'en-US', [
      { id: 'image-2', kind: 'image', action: 'update', scene: 'A second scene', fit: 'contain' },
      { id: 'text-2', kind: 'text', action: 'update', text: 'Second caption', style: { font_size: 22 },
        language_rect: { x: 0.52, width: 0.4 } },
    ]) };
    state = { ...state, ...applyPageRegionEdits(state, 'first', 'zh-CN', [
      { id: 'text-2', kind: 'text', action: 'update', text: '另一段文字', style: { text_color: '#ffccaa' } },
    ]) };
    state = { ...state, ...adoptPageRegionArtwork(state, 'first', 'image-2', 'right.png', 'Adopted second scene') };
    expect(state.visible_images[2]).toBe('body.png');
    expect(state.page_compositions?.first.image_regions[0]).toEqual(split.image_regions[0]);
    expect(state.page_compositions?.first.image_regions[1]).toMatchObject({ source: 'right.png', scene: 'Adopted second scene' });
    expect(getActiveArtworkSources(state)).toContain('right.png');
    const englishRegion = getPageComposition(state, 'first', 'en-US')!.text_regions[1];
    const chineseRegion = getPageComposition(state, 'first', 'zh-CN')!.text_regions[1];
    expect(englishRegion.rect.x).toBe(0.52);
    expect(chineseRegion.rect).toEqual(split.text_regions[1].rect);
    expect(getPageRegionText(state, 'first', englishRegion, 'en-US')).toBe('Second caption');
    expect(getPageRegionText(resolveProjectLanguageState(state, 'zh-CN'), 'first', chineseRegion)).toBe('另一段文字');
    expect(getPageRegionTextStyle(state, 'first', englishRegion, 'en-US').overrides?.font_size).toBe(22);
    expect(getPageRegionTextStyle(state, 'first', chineseRegion, 'zh-CN').overrides?.text_color).toBe('#ffccaa');
    const cleared = { ...state, ...applyPageRegionEdits(state, 'first', 'en-US', [
      { id: 'text-2', kind: 'text', action: 'update', clear_language_rect: true },
    ]) };
    expect(getPageComposition(cleared, 'first', 'en-US')!.text_regions[1].rect).toEqual(split.text_regions[1].rect);
    expect(getPageRegionTextStyle(cleared, 'first', englishRegion, 'en-US').overrides?.font_size).toBe(22);
    const smaller = { ...cleared, ...setPageLayout(cleared, 'first', 'single') };
    expect(smaller.page_compositions?.first.preset).toBe('single');
    expect(smaller.page_compositions?.first.image_regions).toEqual([{ ...state.page_compositions!.first.image_regions[0],
      rect: { x: 0, y: 0, width: 1, height: 1 } }]);
    expect(smaller.page_compositions?.first.retired_region_ids).toContain('image-2');
    expect(smaller.trashed_images).toContain('right.png');
    expect(parseStoryScript(smaller.languages!['en-US'].script).pageText.get(2)).toBe('First\nSecond caption');
    expect(parseStoryScript(smaller.languages!['zh-CN'].script).pageText.get(2)).toBe('第一段\n另一段文字');
    expect(getPageComposition(smaller, 'first')!.text_regions.map(region => region.id)).toEqual(['text-1']);
  });

  it('retires deleted identities and trashes shared artwork only after its final region is removed', () => {
    const initial = book();
    let state = { ...initial, ...setPageLayout(initial, 'first', 'rows') };
    state = { ...state, ...adoptPageRegionArtwork(state, 'first', 'image-2', 'body.png') };
    state = { ...state, ...adoptPageRegionArtwork(state, 'first', 'image-1', 'replacement.png') };
    expect(state.trashed_images).not.toContain('body.png');
    state = { ...state, ...applyPageRegionEdits(state, 'first', 'en-US', [
      { id: 'image-2', kind: 'image', action: 'remove' },
    ]) };
    expect(state.trashed_images).toContain('body.png');
    expect(state.page_compositions?.first.retired_region_ids).toEqual(['image-2']);
    const next = { ...state, ...setPageLayout(state, 'first', 'columns') };
    expect(next.page_compositions?.first.image_regions.map(region => region.id)).toEqual(['image-1', 'image-3']);
    expect(() => adoptPageRegionArtwork(next, 'first', 'image-2', 'stale.png')).toThrow('REGION_NOT_FOUND');
  });

  it('projects manually authored secondary tags without requiring stored geometry', () => {
    const initial = book();
    initial.languages!['en-US'].script += '\n[1.8]\nEighth box';
    initial.languages!['zh-CN'].script += '\n[封面.3]\n封面补充\n[1.2]\n第二框';
    expect(requiresPageComposition(initial, 'first')).toBe(true);
    const first = getPageComposition(initial, 'first', 'en-US')!;
    expect(first.text_regions.map(region => region.slot)).toEqual([1, 2, 8]);
    expect(getPageComposition(initial, 'first', 'zh-CN')).toEqual(first);
    expect(getPageRegionText(initial, 'first', first.text_regions[2], 'en-US')).toBe('Eighth box');
    expect(getPageRegionText(initial, 'first', first.text_regions[1], 'zh-CN')).toBe('第二框');
    expect(getPageComposition(initial, 'cover')!.text_regions.some(region => region.slot === 3)).toBe(true);
  });

  it('removes only the selected text slot from every edition in one undoable edit', () => {
    const original = book();
    let state = { ...original, ...setPageLayout(original, 'first', 'columns') };
    for (const language of ['en-US', 'zh-CN']) {
      state = { ...state, ...applyPageRegionEdits(state, 'first', language, [
        { id: 'text-2', kind: 'text', action: 'update', text: language + ' caption', style: { font_size: 30 } },
      ]) };
    }
    const history = new ProjectHistory<ProjectState>(snapshot => structuredClone(snapshot), 10, sameProjectContent);
    history.reset(state);
    const removed = { ...state, ...applyPageRegionEdits(state, 'first', 'en-US', [{ id: 'text-2', kind: 'text', action: 'remove' }]) };
    history.push(removed);
    for (const language of ['en-US', 'zh-CN']) {
      expect(parseStoryScript(removed.languages![language].script).pageRegions.get(2)?.has(2)).toBe(false);
      expect(removed.languages![language].region_text_overrides?.['first/text-2']).toBeUndefined();
    }
    expect(getPageComposition(removed, 'first')!.text_regions.map(region => region.id)).toEqual(['text-1']);
    expect(history.undo()).toEqual(state);
    expect(history.redo()).toEqual(removed);
    expect(() => applyPageRegionEdits(state, 'first', 'en-US', [
      { id: 'image-1', kind: 'image', action: 'update', scene: 'Should roll back' },
      { id: 'image-2', kind: 'image', action: 'update', rect: { x: 0.99 } },
    ])).toThrow('INVALID_REGION_RECT');
    expect(state.page_compositions?.first.image_regions[0].scene).toBe('An old scene');
    expect(() => applyPageRegionEdits(state, 'first', 'en-US', [
      { id: 'constructor', kind: 'image', action: 'create' },
    ])).toThrow('INVALID_REGION_EDIT');
  });

  it('keeps horizontal caption overflow through project reload and language-specific geometry', () => {
    const original = book();
    const shared = { ...original, ...applyPageRegionEdits(original, 'first', 'en-US', [
      { id: 'text-1', kind: 'text', action: 'update', rect: { x: .17, width: .9 } },
    ]) };
    const local = { ...shared, ...applyPageRegionEdits(shared, 'first', 'en-US', [
      { id: 'text-1', kind: 'text', action: 'update', language_rect: { x: -.12 } },
    ]) };
    const reopened = migrateProjectState(JSON.parse(JSON.stringify(local)));
    expect(getPageComposition(reopened, 'first', 'en-US')!.text_regions[0].rect).toMatchObject({ x: -.12, width: .9 });
    expect(getPageComposition(reopened, 'first', 'zh-CN')!.text_regions[0].rect).toMatchObject({ x: .17, width: .9 });
    expect(reopened.languages?.['en-US'].script).toBe(original.languages?.['en-US'].script);
    expect(() => applyPageRegionEdits(reopened, 'first', 'en-US', [
      { id: 'text-1', kind: 'text', action: 'update', rect: { x: -1 } },
    ])).toThrow('INVALID_REGION_RECT');
    expect(() => applyPageRegionEdits(reopened, 'first', 'en-US', [
      { id: 'image-1', kind: 'image', action: 'update', rect: { x: .17, width: .9 } },
    ])).toThrow('INVALID_REGION_RECT');
  });

  it('reorders and inserts physical pages with multi-caption content, and releases all assets on deletion', () => {
    const initial = book();
    let state = { ...initial, ...setPageLayout(initial, 'first', 'columns') };
    state = { ...state, ...adoptPageRegionArtwork(state, 'first', 'image-2', 'right.png') };
    state = { ...state, ...applyPageRegionEdits(state, 'first', 'zh-CN', [
      { id: 'text-2', kind: 'text', action: 'update', text: '第二文字框', style: { font_size: 24 } },
    ]) };
    state = { ...state, ...movePage(state, 2, 3) };
    expect(getStoryboard(state).page_ids[3]).toBe('first');
    expect(parseStoryScript(state.languages!['zh-CN'].script).pageRegions.get(3)?.get(2)).toBe('第二文字框');
    state = { ...state, ...insertBlankPage(state, 2, 'before').updates };
    const index = getStoryboard(state).page_ids.indexOf('first');
    expect(getPageRegionText(state, 'first', getPageComposition(state, 'first')!.text_regions[1], 'zh-CN')).toBe('第二文字框');
    state = { ...state, ...deletePage(state, index) };
    expect(state.page_compositions?.first).toBeUndefined();
    expect(state.languages!['zh-CN'].region_text_overrides?.['first/text-2']).toBeUndefined();
    expect(state.trashed_images).toEqual(expect.arrayContaining(['body.png', 'right.png']));
    expect(parseStoryScript(state.languages!['zh-CN'].script).pageRegions.get(index)?.has(2)).not.toBe(true);
  });

  it('converts an unillustrated composed draft to an intentional blank page and retires its geometry', () => {
    const initial = book();
    initial.visible_images[2] = 'blank://story-first';
    let state = { ...initial, ...setPageLayout(initial, 'first', 'columns') };
    state = { ...state, ...applyPageRegionEdits(state, 'first', 'en-US', [
      { id: 'text-2', kind: 'text', action: 'update', text: 'Second caption' },
    ]) };
    const next = { ...state, ...setStoryPageBlank(state, 2) };
    expect(next.visible_images[2]).toBe('blank://empty-first');
    expect(next.page_compositions?.first).toMatchObject({ image_regions: [], text_regions: [],
      retired_region_ids: ['image-1', 'image-2', 'text-1', 'text-2'] });
    expect(next.storyboard?.scenes.first).toBeUndefined();
    expect(parseStoryScript(next.languages!['en-US'].script).pageRegions.get(2)?.get(1)).toBe('');
    expect(parseStoryScript(next.languages!['en-US'].script).pageRegions.get(2)?.get(2)).toBeUndefined();
    expect(getPageComposition(next, 'first')!.text_regions).toEqual([]);
    expect(() => adoptPageRegionArtwork(next, 'first', 'image-1', 'stale.png')).toThrow('REGION_NOT_FOUND');
  });

  it('makes a drawn composed page entirely blank, including every language, while retaining its retired identities', () => {
    const original = book();
    let state = { ...original, ...setPageLayout(original, 'first', 'columns') };
    state = { ...state, ...adoptPageRegionArtwork(state, 'first', 'image-2', 'right.png', 'A second illustration') };
    for (const [language, text] of [['en-US', 'Second caption'], ['zh-CN', '第二文字框']]) {
      state = { ...state, ...applyPageRegionEdits(state, 'first', language, [
        { id: 'text-2', kind: 'text', action: 'update', text, style: { font_size: 24 } },
      ]) };
    }
    state = { ...state, page_compositions: { ...state.page_compositions, first: {
      ...state.page_compositions!.first, retired_region_ids: ['retired-art'],
    } },
    region_text_overrides: { 'first/stale': { style: { font_size: 30 } }, 'last/text-1': { style: { font_size: 18 } } },
    languages: { ...state.languages!, 'zh-CN': { ...state.languages!['zh-CN'], region_text_overrides: {
      ...state.languages!['zh-CN'].region_text_overrides, 'first/stale': { style: { font_size: 33 } }, 'last/text-1': { style: { font_size: 19 } },
    } } } };
    expect(canSetStoryPageBlank(state, 2)).toBe(true);
    const next = { ...state, ...setStoryPageBlank(state, 2) };
    expect(next.page_compositions!.first).toEqual({ image_regions: [], text_regions: [],
      retired_region_ids: ['retired-art', 'image-1', 'image-2', 'text-1', 'text-2'] });
    expect(next.visible_images).toEqual(['cover.png', 'title.png', 'blank://empty-first', 'last.png']);
    expect(getStoryboard(next).page_ids).toEqual(getStoryboard(state).page_ids);
    expect(next.storyboard?.scenes.first).toBeUndefined();
    expect(next.page_settings).toEqual(state.page_settings);
    for (const language of Object.values(next.languages!)) {
      expect(parseStoryScript(language.script).pageRegions.get(2)?.get(1)).toBe('');
      expect(parseStoryScript(language.script).pageRegions.get(2)?.has(2)).toBe(false);
      expect(parseStoryScript(language.script).pageRegions.get(3)?.get(1)).toBeTruthy();
      expect(Object.keys(language.region_text_overrides || {}).some(key => key.startsWith('first/'))).toBe(false);
    }
    expect(next.region_text_overrides).toEqual({ 'last/text-1': { style: { font_size: 18 } } });
    expect(next.languages!['zh-CN'].region_text_overrides).toEqual({ 'last/text-1': { style: { font_size: 19 } } });
    expect(next.trashed_images).toEqual(expect.arrayContaining(['body.png', 'right.png']));
    expect(canSetStoryPageBlank(next, 2)).toBe(false);
    expect(setStoryPageBlank(next, 2)).toEqual({});
    const relaid = { ...next, ...setPageLayout(next, 'first', 'columns') };
    expect(getPageComposition(relaid, 'first')!.image_regions.map(region => region.id)).toEqual(['image-3', 'image-4']);
    expect(() => adoptPageRegionArtwork(relaid, 'first', 'image-1', 'old-candidate.png')).toThrow('REGION_NOT_FOUND');
  });
});
