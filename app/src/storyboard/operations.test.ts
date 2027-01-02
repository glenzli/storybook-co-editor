import { describe, expect, it, vi } from 'vitest';
import { deletePage, insertStoryPage, movePage } from '../editor/pageCollection';
import { planImageImport } from '../editor/localImageImport';
import { createProjectLanguage } from '../project/languages';
import { ProjectHistory, sameProjectContent } from '../project/history';
import { migrateProjectState, PROJECT_SCHEMA_VERSION } from '../project/migrate';
import type { ProjectState } from '../project/model';
import { getElectronicStoryPageCount } from '../project/pageSettings';
import { getStoryboard, isStoryPlaceholder } from '../project/storyboard';
import { buildManualPagination, canPaginateStudio } from '../components/studio/studioRequests';
import { parseStoryScript } from '../story/script';
import { effectsFromLegacyMode, getStoryTextReadabilityPaint } from '../text-design/effects';
import { isStudioRegionEdit, parseLocalStudioActions, parseStudioActions, requireStudioLanguage, type StudioAction } from './contract';
import { applyStudioBatch } from './operations';
import { buildStudioContext } from './preview';

vi.mock('../i18n', () => ({ default: { t: (key: string) => key } }));

const plan: Extract<StudioAction, { type: 'paginate' }> = {
  type: 'paginate', cover: 'The Lantern', author: 'M. Ash', title: 'A story about light',
  pages: [{ text: 'Mica crossed the river.', scene: 'Wide river in morning light' },
    { text: 'At dusk she saw a lantern.', scene: 'Close view of a lantern' }],
};
const mica = { id: 'mica', name: 'Mica', description: 'Blue coat', reference: `style-ref-${'a'.repeat(64)}.png` };

const initial = (patch: Partial<ProjectState> = {}): ProjectState => ({
  schema_version: PROJECT_SCHEMA_VERSION,
  project_name: 'The Lantern', last_modified: '2026-12-15T00:00:00Z',
  canvas_width: 1024, canvas_height: 768, visible_images: [], trashed_images: [],
  default_language: 'en-US', languages: { 'en-US': createProjectLanguage('en-US') },
  ...patch,
});

describe('story studio action admission', () => {
  it('admits horizontal text overlap through shared and language-specific rectangles', () => {
    expect(isStudioRegionEdit({ id: 'text-1', kind: 'text', action: 'update', rect: { x: .16, width: .9 } })).toBe(true);
    expect(isStudioRegionEdit({ id: 'text-1', kind: 'text', action: 'update', language_rect: { x: -.11, width: .9 } })).toBe(true);
    expect(isStudioRegionEdit({ id: 'text-1', kind: 'text', action: 'update', language_rect: { x: -.11, width: .1 } })).toBe(false);
    expect(isStudioRegionEdit({ id: 'image-1', kind: 'image', action: 'update', rect: { x: .16, width: .9 } })).toBe(false);
  });
  it('admits reference changes locally and atomically rejects adoption against a replaced reference', () => {
    const start = applyStudioBatch(initial(), 'en-US', [plan]).state;
    const pageId = start.storyboard!.page_ids[2];
    const pin = { type: 'illustrationBaseline', pageId, reference: mica.reference } satisfies StudioAction;
    expect(() => parseStudioActions([pin])).toThrow('STUDIO_LOCAL_ACTION_ONLY');
    expect(() => parseLocalStudioActions([{ ...pin, reference: 'mutable.png' }])).toThrow('STUDIO_INVALID_ACTION');
    const pinned = applyStudioBatch(start, 'en-US', parseLocalStudioActions([pin])).state;
    const actions = parseLocalStudioActions([{ type: 'edit', pageId, scene: 'A verified new scene.' },
      { type: 'artwork', pageId, filename: 'approved.png', baselineChanges: { reference: mica.reference, quotes: ['Make the coat red.'] } }]);
    const history = new ProjectHistory<ProjectState>(structuredClone, 10, sameProjectContent);
    history.reset(pinned);
    const adopted = applyStudioBatch(pinned, 'en-US', actions).state;
    history.push(adopted);
    expect(adopted.visible_images[2]).toBe('approved.png');
    expect(adopted.storyboard?.scenes[pageId]).toBe('A verified new scene.');
    expect(adopted.storyboard?.illustration_baselines?.[pageId]?.['@page']).toEqual({ reference: mica.reference, accepted_changes: ['Make the coat red.'] });
    expect(history.undo()).toEqual(pinned);
    const replaced = applyStudioBatch(pinned, 'en-US', [{ ...pin, reference: `style-ref-${'b'.repeat(64)}.png` }]).state;
    expect(() => applyStudioBatch(replaced, 'en-US', actions)).toThrow('STALE_PROJECT_STATE');
    expect(replaced.storyboard?.scenes[pageId]).toBe(pinned.storyboard?.scenes[pageId]);
    expect(replaced.visible_images).toEqual(pinned.visible_images);
  });

  it('stores and undoes the approved legacy image, full scene and advisory hints together and keeps curated references on preset detach', () => {
    const start = applyStudioBatch(initial(), 'en-US', [plan]).state;
    const pageId = start.storyboard!.page_ids[2];
    const sample = `style-ref-${'b'.repeat(64)}.png`;
    const state = { ...start, storyboard: { ...start.storyboard!, style: 'Dry ink', preset_style_sample: sample, references: [sample] } };
    const history = new ProjectHistory<ProjectState>(structuredClone, 10, sameProjectContent);
    history.reset(state);
    const art = { type: 'artwork', pageId, filename: 'approved.png', continuityRequirements: ['Keep the same coat.'] } as const;
    expect(() => parseStudioActions([art])).toThrow('STUDIO_LOCAL_ACTION_ONLY');
    const actions = parseLocalStudioActions([{ type: 'edit', pageId, scene: 'A full direction.' }, art]);
    const adopted = applyStudioBatch(state, 'en-US', actions).state;
    history.push(adopted);
    expect(adopted.storyboard).toMatchObject({ scenes: { [pageId]: 'A full direction.' },
      illustration_continuity: { [pageId]: { '@page': { image: 'approved.png', requirements: ['Keep the same coat.'] } } } });
    expect(history.undo()).toEqual(state);
    const detached = applyStudioBatch(adopted, 'en-US', parseLocalStudioActions([{ type: 'materials', detachPresetSample: true }])).state;
    expect(detached.storyboard).toMatchObject({ references: [sample], style: 'Dry ink' });
    expect(detached.storyboard?.preset_style_sample).toBeUndefined();
    const replaced = applyStudioBatch(detached, 'en-US', [{ type: 'artwork', pageId, filename: 'replacement.png' }]).state;
    expect(replaced.storyboard?.illustration_continuity).toBeUndefined();
  });

  it('updates only the targeted image locks and retains old advisory hints through round-trip, undo, and image-only replacement', () => {
    const start = applyStudioBatch(initial(), 'en-US', [plan]).state;
    const [cover, , pageId] = start.storyboard!.page_ids;
    const hints = Array.from({ length: 12 }, (_, index) => `Prior hint ${index + 1}`);
    const withArt = applyStudioBatch(start, 'en-US', [
      { type: 'artwork', pageId: cover, filename: 'cover.png' },
      { type: 'layout', pageId, preset: 'columns' },
      { type: 'regionArtwork', pageId, regionId: 'image-1', filename: 'first.png', continuityRequirements: hints },
      { type: 'regionArtwork', pageId, regionId: 'image-2', filename: 'second.png' },
    ]).state;
    const change = { type: 'illustrationLocks', pageId, regionId: 'image-1', image: 'first.png',
      locks: ['  Keep the amber glass.  '] } as const;
    const history = new ProjectHistory<ProjectState>(structuredClone, 5, sameProjectContent);
    history.reset(withArt);
    expect(() => parseStudioActions([change])).toThrow('STUDIO_LOCAL_ACTION_ONLY');
    expect(() => parseLocalStudioActions([change, { type: 'select', pageId }])).toThrow('STUDIO_INVALID_BATCH');
    expect(() => parseLocalStudioActions([{ ...change, locks: [' Keep this. ', 'Keep this.'] }])).toThrow('STUDIO_INVALID_ACTION');
    const added = applyStudioBatch(withArt, 'en-US', parseLocalStudioActions([change])).state;
    history.push(added);
    expect(history.undo()).toEqual(withArt);
    expect(added.storyboard?.illustration_continuity?.[pageId]?.['image-1']).toEqual({
      image: 'first.png', requirements: hints, locked_requirements: ['Keep the amber glass.'],
    });
    const reopened = migrateProjectState(JSON.parse(JSON.stringify(added)));
    expect(reopened.storyboard?.illustration_continuity).toEqual(added.storyboard?.illustration_continuity);
    expect(reopened.storyboard?.illustration_continuity?.[pageId]?.['image-2']).toBeUndefined();
    const partiallyValid = JSON.parse(JSON.stringify(added));
    partiallyValid.storyboard.illustration_continuity[pageId]['image-1'].locked_requirements = [
      ' Keep the amber glass. ', 'Keep the amber glass.', null, ' ', 'x'.repeat(501), '🌙',
    ];
    expect(migrateProjectState(partiallyValid).storyboard?.illustration_continuity?.[pageId]?.['image-1']?.locked_requirements)
      .toEqual(['Keep the amber glass.', '🌙']);
    const next = applyStudioBatch(reopened, 'en-US', [{ type: 'regionArtwork', pageId, regionId: 'image-1', filename: 'next.png' }]).state;
    expect(next.storyboard?.scenes).toEqual(added.storyboard?.scenes);
    expect(next.storyboard?.illustration_continuity?.[pageId]?.['image-1']).toEqual({
      image: 'next.png', requirements: [], locked_requirements: ['Keep the amber glass.'],
    });
    expect(() => applyStudioBatch(next, 'en-US', parseLocalStudioActions([change]))).toThrow('STALE_PROJECT_STATE');
    const cleared = applyStudioBatch(next, 'en-US', parseLocalStudioActions([{ ...change, image: 'next.png', locks: [] }])).state;
    expect(cleared.storyboard?.illustration_continuity).toBeUndefined();
  });

  it('admits a single-layout survivor through the typed batch and rejects stale generation to retired regions', () => {
    let state = applyStudioBatch(initial(), 'en-US', [plan]).state;
    const pageId = state.storyboard!.page_ids[2];
    state = applyStudioBatch(state, 'en-US', [
      { type: 'layout', pageId, preset: 'columns' },
      { type: 'regionArtwork', pageId, regionId: 'image-1', filename: 'left.png' },
      { type: 'regionArtwork', pageId, regionId: 'image-2', filename: 'right.png' },
      { type: 'regions', pageId, edits: [{ id: 'text-2', kind: 'text', action: 'update', text: 'Second caption' }] },
    ]).state;
    const collapse = { type: 'layout', pageId, preset: 'single', keepImageRegionId: 'image-2' } as const;
    expect(parseStudioActions([collapse])).toEqual([collapse]);
    for (const change of [{ preset: 'columns', keepImageRegionId: 'image-2' }, { keepImageRegionId: '../image' }, { keepImageRegionId: null }]) {
      expect(() => parseStudioActions([{ ...collapse, ...change }])).toThrow('STUDIO_INVALID_ACTION');
    }
    expect(() => applyStudioBatch(state, 'en-US', [{ ...collapse, keepImageRegionId: 'text-1' }])).toThrow('REGION_NOT_FOUND');
    const result = applyStudioBatch(state, 'en-US', [collapse]);
    expect(result.state.visible_images[2]).toBe('right.png');
    expect(buildStudioContext({ workspace_id: 'book', state: result.state }, 'en-US', pageId).pages[2]).toMatchObject({
      layoutPreset: 'single', text: 'Mica crossed the river.\nSecond caption', retiredRegionIds: expect.arrayContaining(['image-1', 'text-2']),
    });
    expect(() => applyStudioBatch(state, 'en-US', [collapse, { type: 'illustrate', pageId, regionId: 'image-1', instructions: 'Draw' }])).toThrow('STUDIO_REGION_MISSING');
    expect(applyStudioBatch(state, 'en-US', [collapse, { type: 'illustrate', pageId, regionId: 'image-2', instructions: 'Draw' }]).illustrations).toHaveLength(1);
  });

  it('uses the shared edit batch for page visibility and region auto height without changing text or print flags', () => {
    let state = applyStudioBatch(initial(), 'en-US', [plan]).state;
    const pageId = state.storyboard!.page_ids[2];
    state = { ...state, page_settings: { '2': { print_only: true } }, languages: { ...state.languages,
      'zh-CN': createProjectLanguage('zh-CN', '[Cover]\n灯笼\n[Author]\n作者\n[Title]\n书名\n[1]\n河流\n[2]\n灯光'),
    } };
    for (const hideText of [true, false]) {
      const action = { type: 'edit', pageId, hideText } as const;
      expect(parseStudioActions([action])).toEqual([action]);
    }
    for (const fields of [{ hideText: 'true' }, { hideText: true, clearContent: 'all' },
      { hideText: true, textLayer: 'author', fontSize: 12 }, { hideText: false, typographyScope: 'bodyDefault', fontSize: 20 }]) {
      expect(() => parseStudioActions([{ type: 'edit', pageId, ...fields }])).toThrow('STUDIO_INVALID_ACTION');
    }
    for (const edit of [{ id: 'image-1', kind: 'image', action: 'update', auto_height: false },
      { id: 'text-1', kind: 'text', action: 'remove', auto_height: true },
      { id: 'image-1', kind: 'image', action: 'update', rotation: 30 },
      { id: 'text-1', kind: 'text', action: 'update', rotation: 181 }]) {
      expect(() => parseStudioActions([{ type: 'regions', pageId, edits: [edit] }])).toThrow('STUDIO_INVALID_ACTION');
    }
    const hidden = applyStudioBatch(state, 'en-US', parseStudioActions([
      { type: 'layout', pageId, preset: 'columns' },
      { type: 'edit', pageId, hideText: true },
      { type: 'regions', pageId, edits: [{ id: 'text-1', kind: 'text', action: 'update', auto_height: false, rotation: 17.5 }] },
    ])).state;
    expect(hidden.page_settings).toEqual({ '2': { print_only: true, hide_text: true } });
    expect(hidden.languages).toEqual(state.languages);
    expect(hidden.visible_images).toEqual(state.visible_images);
    const en = buildStudioContext({ workspace_id: 'workspace', state: hidden }, 'en-US', pageId).pages[2];
    const zh = buildStudioContext({ workspace_id: 'workspace', state: hidden }, 'zh-CN', pageId).pages[2];
    expect(en).toMatchObject({ hideText: true, printOnly: true, text: 'Mica crossed the river.' });
    expect(zh).toMatchObject({ hideText: true, text: '河流' });
    expect(en.textStyle).toBeDefined();
    expect(en.regions?.find(region => region.id === 'text-1')).toMatchObject({ auto_height: false, text: 'Mica crossed the river.' });
    expect(zh.regions?.find(region => region.id === 'text-1')).toMatchObject({ rotation: 17.5 });
    const visible = applyStudioBatch(hidden, 'zh-CN', [{ type: 'edit', pageId, hideText: false }]).state;
    expect(visible.page_settings).toEqual(state.page_settings);
    expect(visible.languages).toEqual(state.languages);
    expect(visible.page_compositions).toEqual(hidden.page_compositions);
  });

  it('accepts exclusive page and region clearing actions and rejects mixed changes or injected artwork', () => {
    const pageId = 'legacy-2';
    const edit = (changes: object) => ({ type: 'edit', pageId, ...changes });
    const region = (changes: object) => ({ type: 'regions', pageId, edits: [{ id: 'image-1', kind: 'image', action: 'update', ...changes }] });
    for (const action of [edit({ clearContent: 'artwork' }), edit({ clearContent: 'all' }), region({ clear_artwork: true })]) {
      expect(parseStudioActions([action])).toEqual([action]);
    }
    for (const action of [edit({ clearContent: 'all', text: 'mixed' }), edit({ clearContent: 'artwork', resetImage: true }),
      edit({ clearContent: 'artwork', typographyScope: 'page' }), edit({ clearContent: true }),
      region({ clear_artwork: false }), region({ clear_artwork: true, scene: 'mixed' }),
      region({ clear_artwork: true, action: 'remove' }), region({ clear_artwork: true, kind: 'text' }),
      region({ clear_artwork: true, action: 'create' }), region({ source: 'arbitrary.png' }),
    ]) expect(() => parseStudioActions([action])).toThrow('STUDIO_INVALID_ACTION');
  });

  it('executes clearing through the shared batch and admits new generation after clearing without a stale candidate basis', () => {
    let state = applyStudioBatch(initial(), 'en-US', [plan]).state;
    const pageId = state.storyboard!.page_ids[2];
    state = applyStudioBatch(state, 'en-US', [{ type: 'artwork', pageId, filename: 'drawn.png' }]).state;
    const direct = { type: 'illustrate', pageId, instructions: 'Draw fresh art', review: false } as const;
    expect(() => applyStudioBatch(state, 'en-US', [direct])).toThrow('STUDIO_INVALID_ACTION');
    expect(applyStudioBatch(state, 'en-US', [{ type: 'edit', pageId, clearContent: 'artwork' }, direct]).illustrations).toEqual([direct]);
    state = applyStudioBatch(state, 'en-US', [{ type: 'layout', pageId, preset: 'columns' },
      { type: 'regionArtwork', pageId, regionId: 'image-2', filename: 'right.png' }]).state;
    const clearRegion = { type: 'regions', pageId, edits: [{ id: 'image-1', kind: 'image', action: 'update', clear_artwork: true }] } as const;
    const clearPage = { type: 'edit', pageId, clearContent: 'artwork' } as const;
    const fresh = { type: 'illustrate', pageId, regionId: 'image-1', instructions: 'Draw a fresh image', review: false } as const;
    const stale = { ...fresh, candidateId: 'old-candidate', review: true } as const;
    for (const clearing of [clearRegion, clearPage]) {
      const result = applyStudioBatch(state, 'en-US', parseStudioActions([clearing, fresh]));
      expect(result.state.page_compositions![pageId].image_regions[0].source).toBeUndefined();
      expect(result.illustrations).toEqual([fresh]);
      expect(() => applyStudioBatch(state, 'en-US', parseStudioActions([clearing, stale]))).toThrow('STUDIO_INVALID_ACTION');
    }
    const all = applyStudioBatch(state, 'en-US', parseStudioActions([{ type: 'edit', pageId, clearContent: 'all' }])).state;
    expect(all.visible_images[2]).toBe(`blank://empty-${pageId}`);
    expect(all.page_compositions![pageId].image_regions).toEqual([]);
    expect(parseStoryScript(all.languages!['en-US'].script).pageText.get(2)).toBe('');
    expect(() => applyStudioBatch(state, 'en-US', parseStudioActions([{ type: 'edit', pageId, clearContent: 'all' }, fresh]))).toThrow('STUDIO_REGION_MISSING');
    expect(state.page_compositions![pageId].image_regions[0].source).toBe('drawn.png');
  });

  it.each(['diagonal-down', 'diagonal-up'] as const)('admits and projects %s before subsequent region edits and independent illustration requests', preset => {
    const original = applyStudioBatch(initial(), 'en-US', [plan]).state;
    const pageId = original.storyboard!.page_ids[2];
    const actions = parseStudioActions([
      { type: 'layout', pageId, preset },
      { type: 'regions', pageId, edits: [
        { id: 'text-2', action: 'update', kind: 'text', text: 'Across the river.' },
      ] },
      { type: 'illustrate', pageId, regionId: 'image-2', instructions: 'Draw the far bank.' },
    ]);
    const result = applyStudioBatch(original, 'en-US', actions);
    const context = buildStudioContext({ workspace_id: 'book', state: result.state }, 'en-US', pageId);
    const page = context.pages.find(item => item.id === pageId)!;
    expect(page.layoutPreset).toBe(preset);
    expect(page.regions?.find(region => region.id === 'image-1')?.rect.x).toBe(preset === 'diagonal-down' ? 0.035 : 0.405);
    expect(page.regions?.find(region => region.id === 'text-2')).toMatchObject({ text: 'Across the river.' });
    expect(result.illustrations).toEqual([actions[2]]);
    expect(original.page_compositions?.[pageId]).toBeUndefined();
    expect(() => parseStudioActions([{ type: 'layout', pageId, preset: 'diagonal' }])).toThrow('STUDIO_INVALID_ACTION');
  });

  it('admits a bounded, typed edit and rejects paths and material writes from a model', () => {
    expect(parseStudioActions([plan])).toEqual([plan]);
    expect(parseStudioActions([{ type: 'edit', pageId: 'legacy-12', color: '#223344', strength: 0, scale: 0.1 }])).toHaveLength(1);
    expect(parseStudioActions([{ type: 'edit', pageId: 'legacy-12', alignment: 'right' }])).toHaveLength(1);
    for (const invalid of [
      { type: 'artwork', pageId: 'legacy-1', filename: 'image.png' },
      { type: 'materials', source: 'An original manuscript' },
      { type: 'edit', pageId: '../legacy-1', text: 'Mica' },
      { type: 'edit', pageId: 'legacy-1', text: '[2]\nWrong page' },
      { type: 'edit', pageId: 'legacy-1', color: 'url(https://example.org)' },
      { type: 'edit', pageId: 'legacy-1', scale: Infinity },
      { type: 'edit', pageId: 'legacy-1', alignment: 'justify' },
      { type: 'edit', pageId: 'legacy-1', text: 'Mica', path: 'source.jpg' },
      { ...plan, pages: new Array(1) },
    ]) expect(() => parseStudioActions([invalid])).toThrow();
    expect(() => parseLocalStudioActions([{ type: 'materials', references: ['../art.png'] }])).toThrow();
    expect(() => requireStudioLanguage('zh-CN', 'en-US')).toThrow('STUDIO_LANGUAGE_CHANGED');
    expect(() => requireStudioLanguage(undefined, 'en-US')).toThrow('STUDIO_LANGUAGE_CHANGED');
    expect(() => requireStudioLanguage('en-US', 'en-US')).not.toThrow();
  });

  it('admits independent bounded typography and image edits and rejects conflicting scopes and reset patches', () => {
    const pageId = 'legacy-12';
    const edit = { type: 'edit', pageId, fontFamily: 'Yozai', fontSize: 20, fontWeight: 300, lineHeight: 2.2,
      outlineStrength: 0, haloStrength: 100, backdropTint: '#bbaacc', backdropFeather: 0, imageOffsetX: -100, imageOffsetY: 100,
      highlights: -20, shadows: 30, contrast: 12, saturation: -15, tint: 17, canvasColor: 'transparent',
      removeColor: '#ffffff', removeStrength: 40 };
    expect(parseStudioActions([edit])).toEqual([edit]);
    expect(parseStudioActions([{ type: 'edit', pageId, textLayer: 'author', fontSize: 8 }])).toHaveLength(1);
    expect(parseStudioActions([{ type: 'edit', pageId, typographyScope: 'bodyDefault', lineHeight: 1.2, alignment: 'left' }])).toHaveLength(1);
    expect(parseStudioActions([{ type: 'edit', pageId, resetImage: true, color: '#000000' }])).toHaveLength(1);
    for (const patch of [
      { fontSize: 11 }, { fontSize: 101 }, { fontWeight: 600 }, { fontFamily: 'bad\0font' }, { fontFamily: 'x'.repeat(129) },
      { lineHeight: 0.99 }, { lineHeight: 2.21 }, { outlineStrength: -1 }, { haloStrength: 101 }, { backdropTint: '#123' },
      { backdropFeather: Infinity }, { imageOffsetX: -101 }, { saturation: 101 }, { canvasColor: 'red' },
      { removeColor: 'url(example)' }, { removeStrength: -1 }, { resetImage: false }, { resetImage: true, contrast: 0 },
      { typographyScope: 'bodyDefault', color: '#112233' }, { textLayer: 'author', text: 'Credit' },
      { textLayer: 'author', scene: 'New scene' }, { textLayer: 'author', fontSize: 7 }, { textLayer: 'author', tint: 12 },
      { textLayer: 'author', typographyScope: 'bodyDefault', fontSize: 16 },
    ]) expect(() => parseStudioActions([{ type: 'edit', pageId, ...patch }])).toThrow('STUDIO_INVALID_ACTION');
  });

  it('applies per-page fonts, inherited body defaults and independent cover author style in one language', () => {
    const base = applyStudioBatch(initial(), 'en-US', [plan]).state;
    const [cover, title, first, second] = base.storyboard!.page_ids;
    const en = base.languages!['en-US'];
    const zh = createProjectLanguage('zh-CN', '[封面]\n灯\n\n[作者]\n作者\n\n[Title]\n扉页\n\n[1]\n故事\n\n[2]\n夜晚');
    const original: ProjectState = {
      ...base, languages: { 'en-US': {
        ...en, inner_text_settings: { font_family: 'serif', font_size: 20, font_weight: 400, line_height: 1.5, offset_x: 14, offset_y: -9 },
      }, 'zh-CN': zh },
    };
    const edited = applyStudioBatch(original, 'en-US', [
      { type: 'edit', pageId: first, fontFamily: 'Yozai', fontSize: 28, fontWeight: 300, lineHeight: 2 },
      { type: 'edit', pageId: first, typographyScope: 'bodyDefault', fontFamily: 'sans', fontWeight: 700, fontSize: 24, lineHeight: 1.25, alignment: 'left' },
      { type: 'edit', pageId: cover, textLayer: 'author', fontSize: 10, fontFamily: 'Local System Font', fontWeight: 400, lineHeight: 1.8, color: '#224466' },
    ], false, ['Local System Font']).state;
    const saved = migrateProjectState(JSON.parse(JSON.stringify(edited)));
    const language = saved.languages!['en-US'];
    expect(language.script).toBe(en.script);
    expect(language.cover_text_settings).toEqual(en.cover_text_settings);
    expect(language.title_text_settings).toEqual(en.title_text_settings);
    expect(language.author_text_settings).toMatchObject({ font_size: 10, font_family: 'Local System Font', font_weight: 400, line_height: 1.8, text_color: '#224466' });
    expect(language.inner_text_settings).toEqual({ font_family: 'sans', font_size: 24, font_weight: 700, line_height: 1.25, offset_x: 14, offset_y: -9 });
    expect(language.page_text_overrides?.['2']).toEqual({ font_family: 'Yozai', font_size: 28, font_weight: 300, line_height: 2, text_align: 'left' });
    expect(language.page_text_overrides?.['3']).toBeUndefined();
    expect(saved.languages!['zh-CN']).toEqual(zh);
    const context = buildStudioContext({ workspace_id: 'book', state: saved }, 'en-US', first, ['Local System Font']);
    expect(context.bodyDefaultTypography).toEqual({ fontFamily: 'sans', fontSize: 24, fontWeight: 700, lineHeightFactor: 1.25 });
    expect(context.pages.find(page => page.id === first)?.textStyle).toMatchObject({
      fontFamily: 'Yozai', fontSize: 28, fontWeight: 300, lineHeightFactor: 2, offsetX: 14, offsetY: -9, alignment: 'left',
    });
    expect(context.pages.find(page => page.id === second)?.textStyle).toMatchObject({
      fontFamily: 'sans', fontSize: 24, fontWeight: 700, lineHeightFactor: 1.25, offsetX: 14, offsetY: -9, alignment: 'center',
    });
    expect(context.pages.find(page => page.id === cover)?.authorTextStyle).toMatchObject({
      fontFamily: 'Local System Font', fontSize: 10, lineHeightFactor: 1.8, color: '#224466',
    });
    expect(context.pages.find(page => page.id === title)?.authorTextStyle).toBeUndefined();
    expect(context.fontOptions).toContainEqual({ family: 'Local System Font', weights: [400] });

    const history = new ProjectHistory<ProjectState>(structuredClone, 10, sameProjectContent);
    history.reset(original);
    history.push(saved);
    expect(history.undo()).toEqual(original);
    for (const invalid of [
      { type: 'edit', pageId: first, fontFamily: 'Imagined Font' },
      { type: 'edit', pageId: first, fontFamily: 'Yozai', fontWeight: 700 },
      { type: 'edit', pageId: cover, typographyScope: 'bodyDefault', fontSize: 30 },
      { type: 'edit', pageId: second, textLayer: 'author', lineHeight: 1.3 },
    ]) expect(() => applyStudioBatch(original, 'en-US', [{ type: 'edit', pageId: first, fontSize: 22 }, ...parseStudioActions([invalid])]))
      .toThrow('STUDIO_INVALID_ACTION');
    expect(original.languages!['en-US'].page_text_overrides).toEqual(en.page_text_overrides);
  });

  it('modifies independent old visual effects and all image adjustments without replacing unrelated data', () => {
    const base = applyStudioBatch(initial(), 'en-US', [plan]).state;
    const [, , first, second] = base.storyboard!.page_ids;
    const previous = { ...effectsFromLegacyMode('wash', 63), seed: 87, roughness: 66, outline: 12, halo: 32, color: '#112233' };
    const selection = [{ id: 'orange', target_hue: 30, d_hue: 10, d_sat: 3, d_lum: 5 }];
    const original: ProjectState = {
      ...base,
      languages: { 'en-US': { ...base.languages!['en-US'], page_text_overrides: { '2': { offset_y: -13, text_effects: previous } } } },
      image_adjustments: { '2': { brightness: 10, selective_colors: selection }, '3': { scale: 1.2 } },
    };
    const edited = applyStudioBatch(original, 'en-US', [{
      type: 'edit', pageId: first, haloStrength: 45, backdropTint: '#eeddcc', backdropFeather: 90,
      exposure: 23, temperature: -15, scale: 1.4, imageOffsetX: 10, imageOffsetY: -11,
      highlights: 28, shadows: -8, contrast: 20, saturation: -12, tint: 15,
      canvasColor: '#aabbcc', removeColor: '#ffffff', removeStrength: 42,
    }]).state;
    expect(edited.languages!['en-US'].page_text_overrides?.['2']).toEqual({
      offset_y: -13, text_effects: { ...previous, halo: 45, color: '#eeddcc', feather: 90 },
    });
    expect(edited.image_adjustments).toEqual({
      '2': { brightness: 10, selective_colors: selection, exposure: 23, temperature: -15, scale: 1.4, offset_x: 10, offset_y: -11,
        highlights: 28, shadows: -8, contrast: 20, saturate: -12, tint: 15, bg_color: '#aabbcc', remove_bg_color: '#ffffff', remove_white_bg: 42 },
      '3': { scale: 1.2 },
    });
    const reset = applyStudioBatch(edited, 'en-US', [{ type: 'edit', pageId: first, resetImage: true, fontSize: 21 }]).state;
    expect(reset.image_adjustments).toEqual({ '3': { scale: 1.2 } });
    expect(reset.languages!['en-US'].page_text_overrides?.['2']?.font_size).toBe(21);
    expect(edited.image_adjustments?.['2']).toBeDefined();
    const printOnly = applyStudioBatch({ ...edited, page_settings: { '3': { print_only: true } } }, 'en-US',
      [{ type: 'edit', pageId: second, resetImage: true }]).state;
    expect(printOnly.image_adjustments?.['3']).toBeUndefined();
    expect(printOnly.page_settings?.['3']?.print_only).toBe(true);
    expect(edited.visible_images).toEqual(original.visible_images);
    expect(edited.storyboard).toEqual(original.storyboard);
  });

  it.each(['outline', 'halo'] as const)('changes the actual %s-only composite when generic strength is requested', mode => {
    const base = applyStudioBatch(initial(), 'en-US', [plan]).state;
    const first = base.storyboard!.page_ids[2];
    const original = applyStudioBatch(base, 'en-US', [{ type: 'edit', pageId: first, readability: mode, strength: 30 }]).state;
    const edited = applyStudioBatch(original, 'en-US', [{ type: 'edit', pageId: first, strength: 85 }]).state;
    const before = original.languages!['en-US'].page_text_overrides!['2'].text_effects!;
    const after = edited.languages!['en-US'].page_text_overrides!['2'].text_effects!;
    expect(after[mode]).toBe(85);
    const paint = (effects: typeof before) => getStoryTextReadabilityPaint(mode, '#ffffff', 30, 55, effects);
    const size = (effects: typeof before) => mode === 'outline' ? paint(effects).stroke!.width : paint(effects).shadow!.spread;
    expect(size(after)).toBeGreaterThan(size(before));

    const explicit = mode === 'outline' ? { outlineStrength: 10 } : { haloStrength: 10 };
    const override = applyStudioBatch(original, 'en-US', [{ type: 'edit', pageId: first, strength: 85, ...explicit }]).state;
    expect(override.languages!['en-US'].page_text_overrides!['2'].text_effects![mode]).toBe(10);
    const other = mode === 'outline' ? { haloStrength: 45 } : { outlineStrength: 45 };
    const combined = applyStudioBatch(original, 'en-US', [{ type: 'edit', pageId: first, ...other }]).state;
    const changed = applyStudioBatch(combined, 'en-US', [{ type: 'edit', pageId: first, strength: 85 }]).state;
    expect(changed.languages!['en-US'].page_text_overrides!['2'].text_effects![mode]).toBe(30);
  });

  it('keeps independent cover/author alignment, inherited body alignment, and explicit page overrides through migration', () => {
    let state = applyStudioBatch(initial(), 'en-US', [plan]).state;
    const [cover, title, first, second] = state.storyboard!.page_ids;
    state = {
      ...state,
      languages: {
        ...state.languages,
        'en-US': {
          ...state.languages!['en-US'],
          inner_text_settings: { text_align: 'left' },
          author_text_settings: { text_align: 'right', font_size: 16 },
        },
        'zh-CN': createProjectLanguage('zh-CN', '[封面]\n原封面\n\n[作者]\n作者\n\n[1]\n故事'),
      },
    };
    state = applyStudioBatch(state, 'en-US', [
      { type: 'edit', pageId: cover, alignment: 'left' },
      { type: 'edit', pageId: title, alignment: 'right' },
      { type: 'edit', pageId: first, alignment: 'center' },
    ]).state;
    const persisted = migrateProjectState(JSON.parse(JSON.stringify(state)));
    const language = persisted.languages!['en-US'];
    expect(language.author_text_settings?.text_align).toBe('right');
    expect(language.cover_text_settings?.text_align).toBe('left');
    expect(language.title_text_settings?.text_align).toBe('right');
    expect(language.inner_text_settings?.text_align).toBe('left');
    expect(language.page_text_overrides?.['2']?.text_align).toBe('center');
    const context = buildStudioContext({ workspace_id: 'book', state: persisted }, 'en-US', first);
    expect(context.pages.map(page => [page.id, page.textStyle?.alignment])).toEqual([
      [cover, 'left'], [title, 'right'], [first, 'center'], [second, 'left'],
    ]);
    expect(buildStudioContext({ workspace_id: 'book', state: persisted }, 'zh-CN', cover).pages[0].textStyle?.alignment).toBe('center');
  });

  it('admits bounded character cards only through local materials edits', () => {
    const materials = (characters: unknown) => [{ type: 'materials', characters }];
    expect(parseLocalStudioActions(materials([mica, { id: 'fox', name: 'Fox', description: '' }]))).toHaveLength(1);
    expect(() => parseStudioActions(materials([mica]))).toThrow('STUDIO_LOCAL_ACTION_ONLY');
    const invalid = [
      [mica, mica], [{ ...mica, id: 'constructor' }], [{ ...mica, name: '  ' }],
      [{ ...mica, name: '🦊'.repeat(41) }], [{ ...mica, description: 'x'.repeat(1001) }],
      [{ ...mica, description: 'coat\0' }], [{ ...mica, reference: '../ref.png' }],
      [{ ...mica, reference: 'ordinary-page.png' }], Array.from({ length: 17 }, (_, index) => ({ ...mica, id: `mica-${index}` })),
    ];
    for (const characters of invalid) expect(() => parseLocalStudioActions(materials(characters))).toThrow('STUDIO_INVALID_ACTION');
    const styleReferences = Array.from({ length: 7 }, (_, index) => `ref-${index}.png`);
    expect(parseLocalStudioActions([{ type: 'materials', references: styleReferences.slice(0, 6) }])).toHaveLength(1);
    expect(() => parseLocalStudioActions([{ type: 'materials', references: styleReferences }])).toThrow('STUDIO_INVALID_ACTION');
  });

  it('allows a role description edit by stable ID without permitting card replacement or reference changes', () => {
    const edit = { type: 'editCharacter', characterId: mica.id, description: 'Yellow scarf' };
    expect(parseStudioActions([edit])).toEqual([edit]);
    for (const invalid of [
      { ...edit, characterId: '../mica' }, { ...edit, description: 'x'.repeat(1001) },
      { ...edit, description: 'yellow\0scarf' }, { ...edit, reference: mica.reference }, { ...edit, name: 'Other' },
    ]) expect(() => parseStudioActions([invalid])).toThrow('STUDIO_INVALID_ACTION');
  });

  it('admits only one typed text-polish batch with distinct page identities', () => {
    const polish = { type: 'editScript', edits: [{ pageId: 'paper-1', text: 'A quiet morning.' }, { pageId: 'paper-2', text: 'Evening.' }] };
    expect(parseStudioActions([polish])).toEqual([polish]);
    for (const edits of [
      [], [{ pageId: '../paper', text: 'Text' }], [{ pageId: 'paper-1', text: '[2]\nNew page' }],
      [{ pageId: 'paper-1', text: 'Text', scene: 'New picture' }],
      [polish.edits[0], polish.edits[0]],
    ]) expect(() => parseStudioActions([{ ...polish, edits }])).toThrow();
    expect(() => parseStudioActions([polish, { type: 'style', style: 'New style' }])).toThrow('STUDIO_INVALID_BATCH');
  });

  it('admits one bounded scene-edit action with unique stable page identities and complete scene text', () => {
    const edits = Array.from({ length: 120 }, (_, index) => ({ pageId: `paper-${index}`, scene: `Scene ${index}` }));
    const action = { type: 'editScenes', edits };
    expect(parseStudioActions([action])).toEqual([action]);
    expect(parseLocalStudioActions([{ type: 'editScenes', edits: [{ pageId: 'paper-1', scene: '灯'.repeat(4000) }] }])).toHaveLength(1);
    for (const invalid of [
      [], [...edits, { pageId: 'paper-extra', scene: 'Extra' }], [edits[0], edits[0]],
      [{ pageId: '../paper', scene: 'A lamp' }], [{ pageId: 'paper-1', scene: ' ' }],
      [{ pageId: 'paper-1', scene: 'A\0lamp' }], [{ pageId: 'paper-1', scene: '灯'.repeat(4001) }],
      [{ pageId: 'paper-1', scene: 'A lamp', text: 'New reader caption' }],
    ]) expect(() => parseStudioActions([{ ...action, edits: invalid }])).toThrow('STUDIO_INVALID_ACTION');
    expect(() => parseStudioActions([action, { type: 'illustrate', pageId: 'paper-1', instructions: 'Draw' }])).toThrow('STUDIO_INVALID_BATCH');
    expect(() => parseStudioActions([action, { type: 'select', pageId: 'paper-1' }])).toThrow('STUDIO_INVALID_BATCH');
    expect(() => parseStudioActions([action, plan])).toThrow('STUDIO_INVALID_BATCH');
    expect(() => parseLocalStudioActions([action, { type: 'style', style: 'Ink' }])).toThrow('STUDIO_INVALID_BATCH');
  });

  it('admits independent cover and author display fields only inside a bounded script batch', () => {
    const author = { type: 'editScript', edits: [], author: '' };
    const both = { ...author, cover: 'The new title', author: 'R. Bell\nIllustrations by Mica' };
    expect(parseStudioActions([author])).toEqual([author]);
    expect(parseStudioActions([both])).toEqual([both]);
    for (const invalid of [
      { ...both, author: '[Cover]\nInjected' }, { ...both, cover: '[作者]\nInjected' },
      { ...both, author: null }, { ...both, cover: 72 }, { ...both, author: 'x'.repeat(8001) },
      { ...both, projectName: 'Unrelated' }, { ...both, publicationMetadata: {} },
    ]) expect(() => parseStudioActions([invalid])).toThrow('STUDIO_INVALID_ACTION');
  });
});

describe('storybook editor operations', () => {
  it('preserves the new blank title and its stable ID through manual pagination, insertion, and reopening', () => {
    const fresh = initial({ visible_images: ['blank://story-draft-cover', 'blank://story-draft-title'],
      languages: { 'en-US': createProjectLanguage('en-US', '[Cover]\n\n[Title]\n') } });
    const context = buildStudioContext({ workspace_id: 'fresh', state: fresh }, 'en-US', 'draft-title');
    expect(context.pages.map(({ id, role, number, printOnly, editable }) => ({ id, role, number, printOnly, editable }))).toEqual([
      { id: 'draft-cover', role: 'cover', number: null, printOnly: false, editable: true },
      { id: 'draft-title', role: 'title', number: null, printOnly: false, editable: true },
    ]);
    expect(canPaginateStudio(fresh, context)).toBe(true);
    const insertion = insertStoryPage(fresh, 0, 'en-US');
    expect(getStoryboard({ ...fresh, ...insertion.updates }).page_ids).toEqual(['draft-cover', 'draft-title', insertion.id]);
    expect(parseStoryScript(insertion.updates.languages!['en-US'].script)).toMatchObject({ hasTitle: true, pageText: new Map([[0, ''], [1, ''], [2, '']]) });
    const pagination = buildManualPagination('[Cover]\nA River Journey\n[1]\nFirst caption', context.pages[1].text)!;
    expect(pagination.title).toBe('');
    const paginated = applyStudioBatch(fresh, 'en-US', [pagination], true).state;
    expect(getStoryboard(paginated).page_ids.slice(0, 2)).toEqual(['draft-cover', 'draft-title']);
    expect(paginated.visible_images.slice(0, 2)).toEqual(fresh.visible_images);
    expect(buildStudioContext({ workspace_id: 'fresh', state: migrateProjectState(JSON.parse(JSON.stringify(paginated))) }, 'en-US', null)
      .pages.map(({ role, number }) => [role, number])).toEqual([['cover', null], ['title', null], ['body', 1]]);
    const removed = applyStudioBatch(paginated, 'en-US', [{ ...pagination, title: null }], true).state;
    expect(getStoryboard(removed).page_ids).not.toContain('draft-title');
    expect(parseStoryScript(removed.languages!['en-US'].script).hasTitle).toBe(false);
  });

  it('edits every print-only page without altering output flags and independently protects repagination', () => {
    const original = applyStudioBatch(initial(), 'en-US', [plan]).state;
    const [, titleId, bodyId] = getStoryboard(original).page_ids;
    const legacy = { ...original, visible_images: original.visible_images.map((source, index) => index === 1 ? 'blank://old-title' : source),
      page_settings: { '1': { print_only: true }, '2': { print_only: true } } };
    const context = buildStudioContext({ workspace_id: 'legacy', state: legacy }, 'en-US', titleId);
    expect(context.pages[1]).toMatchObject({ id: titleId, role: 'title', number: null, printOnly: true, editable: true, hasImage: false });
    expect(context.pages[2]).toMatchObject({ id: bodyId, role: 'body', printOnly: true, editable: true });
    expect(canPaginateStudio(legacy, context)).toBe(false);
    expect(() => applyStudioBatch(legacy, 'en-US', [plan], true)).toThrow('STUDIO_PAGINATION_WOULD_REPLACE_PAGES');
    const titleEdit = applyStudioBatch(legacy, 'en-US', [{ type: 'editScript', edits: [{ pageId: titleId, text: 'A new title' }] }]).state;
    const sceneEdit = applyStudioBatch(titleEdit, 'en-US', [{ type: 'editScenes', edits: [{ pageId: titleId, scene: 'A small lantern' }] }]).state;
    const generated = applyStudioBatch(sceneEdit, 'en-US', [{ type: 'illustrate', pageId: titleId, instructions: 'Draw the title page.', review: true }]);
    expect(generated.illustrations).toHaveLength(1);
    const adopted = applyStudioBatch(sceneEdit, 'en-US', [{ type: 'artwork', pageId: titleId, filename: 'title-art.png' }]).state;
    expect(buildStudioContext({ workspace_id: 'legacy', state: adopted }, 'en-US', titleId).pages[1]).toMatchObject({
      role: 'title', text: 'A new title', scene: 'A small lantern', hasImage: true, printOnly: true, editable: true,
    });
    expect(adopted.page_settings).toEqual(legacy.page_settings);
    expect(getElectronicStoryPageCount(adopted)).toBe(getElectronicStoryPageCount(legacy));
    const body = applyStudioBatch(adopted, 'en-US', [{ type: 'edit', pageId: bodyId, text: 'Print caption', scene: 'Print direction' },
      { type: 'artwork', pageId: bodyId, filename: 'print-art.png' }, { type: 'select', pageId: bodyId }]);
    expect(body.selectedPageId).toBe(bodyId);
    expect(body.state.page_settings).toEqual(legacy.page_settings);
    expect(buildStudioContext({ workspace_id: 'legacy', state: body.state }, 'en-US', bodyId).pages[2]).toMatchObject({
      text: 'Print caption', scene: 'Print direction', hasImage: true, printOnly: true, editable: true,
    });
    const repaginable = { ...legacy, page_settings: { '1': { print_only: true } } };
    expect(canPaginateStudio(repaginable, buildStudioContext({ workspace_id: 'legacy', state: repaginable }, 'en-US', titleId))).toBe(true);
    const configuredBack: ProjectState = { ...repaginable, print_settings: { ...repaginable.print_settings, has_back_cover: true } as ProjectState['print_settings'] };
    expect(canPaginateStudio(configuredBack, buildStudioContext({ workspace_id: 'legacy', state: configuredBack }, 'en-US', titleId))).toBe(false);
    expect(() => applyStudioBatch(configuredBack, 'en-US', [plan], true)).toThrow('STUDIO_PAGINATION_WOULD_REPLACE_PAGES');
    const repaginated = applyStudioBatch(repaginable, 'en-US', [plan], true).state;
    expect(getStoryboard(repaginated).page_ids[1]).toBe(titleId);
    expect(repaginated.visible_images[1]).toBe('blank://old-title');
    expect(repaginated.page_settings?.['1']?.print_only).toBe(true);
    const genericBody = { ...repaginable, visible_images: repaginable.visible_images.map((source, index) => index === 2 ? 'blank://ordinary' : source) };
    expect(canPaginateStudio(genericBody, buildStudioContext({ workspace_id: 'legacy', state: genericBody }, 'en-US', null))).toBe(false);
    expect(() => applyStudioBatch(genericBody, 'en-US', [plan], true)).toThrow('STUDIO_PAGINATION_WOULD_REPLACE_PAGES');
    expect(() => applyStudioBatch(adopted, 'en-US', [plan], true)).toThrow('STUDIO_PAGINATION_WOULD_REPLACE_PAGES');
  });

  it('builds distinct visible draft pages and keeps materials across repagination and reopening', () => {
    const base = applyStudioBatch(initial(), 'en-US', [
      { type: 'materials', source: 'Mica crossed the river at dusk.', references: ['style-ref.png'], characters: [mica] },
      { type: 'style', style: 'Transparent watercolor' }, plan,
    ]).state;
    expect(base.visible_images.every(isStoryPlaceholder)).toBe(true);
    expect(new Set(base.visible_images).size).toBe(4);
    expect(base.page_settings).toEqual({});
    const context = buildStudioContext({ workspace_id: 'book', state: base }, 'en-US', base.storyboard!.page_ids[2]);
    expect(context.pages.map(page => [page.role, page.number])).toEqual([
      ['cover', null], ['title', null], ['body', 1], ['body', 2],
    ]);
    expect(context.pages[2]).toMatchObject({ id: context.selectedPageId, hasImage: false, printOnly: false, scene: plan.pages[0].scene });
    expect(context.characters).toEqual([{ id: mica.id, name: mica.name, description: mica.description }]);
    expect(JSON.stringify(context)).not.toContain('style-ref.png');
    expect(JSON.stringify(context)).not.toContain(mica.reference);
    expect(JSON.stringify(context)).not.toContain('at dusk.');

    const nextPlan = { ...plan, title: null, pages: [plan.pages[1], { ...plan.pages[0], text: 'Mica crossed.' }] };
    const revised = applyStudioBatch(base, 'en-US', [nextPlan], true).state;
    expect(revised.storyboard).toMatchObject({ ...base.storyboard, page_ids: expect.any(Array), scenes: expect.any(Object) });
    expect(revised.storyboard?.page_ids[0]).toBe(base.storyboard?.page_ids[0]);
    expect(revised.storyboard?.page_ids[1]).toBe(base.storyboard?.page_ids[3]);
    expect(revised.visible_images.length).toBe(3);
    expect(migrateProjectState(JSON.parse(JSON.stringify(revised))).storyboard).toEqual(revised.storyboard);
    expect(() => applyStudioBatch(base, 'en-US', [nextPlan])).toThrow('STUDIO_PAGINATION_WOULD_REPLACE_PAGES');
  });

  it('saves and removes a shared character as reversible materials edits', () => {
    const original = applyStudioBatch(initial(), 'en-US', [{ type: 'materials', source: 'Original', characters: [mica] }]).state;
    const languages = { ...original.languages, 'zh-CN': createProjectLanguage('zh-CN', '[封面]\n灯') };
    const before = { ...original, languages };
    const history = new ProjectHistory<ProjectState>(structuredClone, 50, sameProjectContent);
    history.reset(before);
    const editedCard = { id: mica.id, name: '  Mica Ash  ', description: 'Green coat' };
    const edited = applyStudioBatch(before, 'zh-CN', [{ type: 'materials', characters: [editedCard] }]).state;
    history.push(edited);
    expect(edited.storyboard?.source).toBe('Original');
    expect(edited.languages).toEqual(languages);
    expect(edited.storyboard?.characters).toEqual([{ ...editedCard, name: 'Mica Ash' }]);
    const removed = applyStudioBatch(edited, 'en-US', [{ type: 'materials', characters: [] }]).state;
    history.push(removed);
    expect(removed.storyboard?.characters).toEqual([]);
    expect(history.undo()).toEqual(edited);
    expect(history.undo()).toEqual(before);
    expect(history.redo()).toEqual(edited);
  });

  it('scopes a role description edit to one existing card and rejects a missing card atomically', () => {
    const sameName = { ...mica, id: 'other-mica', description: 'Red coat' };
    const before = applyStudioBatch(initial(), 'en-US', [
      { type: 'materials', characters: [mica, sameName], references: ['style.png'], source: 'Original' },
      { type: 'style', style: 'Watercolor' },
    ]).state;
    const edit = { type: 'editCharacter' as const, characterId: sameName.id, description: 'Yellow scarf' };
    const updated = applyStudioBatch(before, 'en-US', [edit]).state;
    expect(updated).toEqual({ ...before, storyboard: { ...before.storyboard, characters: [mica, { ...sameName, description: 'Yellow scarf' }] } });
    expect(applyStudioBatch(updated, 'en-US', [edit]).state).toBe(updated);
    expect(() => applyStudioBatch(before, 'en-US', [edit, { ...edit, characterId: 'missing' }])).toThrow('STUDIO_CHARACTER_MISSING');
    expect(before.storyboard?.characters).toEqual([mica, sameName]);
  });

  it('keeps both languages and the drawing target tied to a page during a reorder', () => {
    let state = applyStudioBatch(initial(), 'en-US', [plan]).state;
    const id = state.storyboard!.page_ids[2];
    state = { ...state, languages: { ...state.languages, 'zh-CN': createProjectLanguage('zh-CN', '[封面]\n灯\n[扉页]\n河\n[1]\n米卡过河\n[2]\n米卡见灯') } };
    state = applyStudioBatch(state, 'en-US', [{ type: 'edit', pageId: id, offsetX: 45, color: '#123456', brightness: 12 }]).state;
    const remapped = { ...state, ...movePage(state, 2, 3) };
    expect(remapped.storyboard?.page_ids[3]).toBe(id);
    expect(parseStoryScript(remapped.languages!['en-US'].script).pageText.get(3)).toBe(plan.pages[0].text);
    expect(parseStoryScript(remapped.languages!['zh-CN'].script).pageText.get(3)).toBe('米卡过河');
    expect(remapped.languages?.['en-US'].page_text_overrides?.['3']).toMatchObject({ offset_x: 45, text_color: '#123456' });
    expect(remapped.image_adjustments?.['3']).toEqual({ brightness: 12 });

    const history = new ProjectHistory<ProjectState>(structuredClone, 50, sameProjectContent);
    history.reset(remapped);
    const illustrated = applyStudioBatch(remapped, 'en-US', [
      { type: 'artwork', pageId: id, filename: 'river.png' }, { type: 'edit', pageId: id, text: 'Mica waded across.' },
    ]).state;
    history.push(illustrated);
    expect(illustrated.visible_images[3]).toBe('river.png');
    expect(illustrated.languages?.['zh-CN'].script).toBe(remapped.languages?.['zh-CN'].script);
    expect(history.undo()).toEqual(remapped);
    expect(history.redo()).toEqual(illustrated);
    expect(() => applyStudioBatch(illustrated, 'en-US', [plan], true)).toThrow('STUDIO_PAGINATION_WOULD_REPLACE_PAGES');
  });

  it('polishes the active script in one undo while preserving illustrated pages, scenes, and another edition', () => {
    let state = applyStudioBatch(initial(), 'en-US', [plan]).state;
    const [, , first, second] = state.storyboard!.page_ids;
    state = { ...state, languages: { ...state.languages, 'zh-CN': createProjectLanguage('zh-CN', '[封面]\n灯\n[扉页]\n河\n[1]\n米卡过河\n[2]\n米卡见灯') } };
    state = applyStudioBatch(state, 'en-US', [{ type: 'artwork', pageId: first, filename: 'river.png' }, { type: 'artwork', pageId: second, filename: 'lantern.png' }]).state;
    const history = new ProjectHistory<ProjectState>(structuredClone, 10, sameProjectContent);
    history.reset(state);
    const polished = applyStudioBatch(state, 'en-US', [{ type: 'editScript', edits: [
      { pageId: first, text: 'Mica carefully crossed the river.' }, { pageId: second, text: 'At dusk, one lantern glowed.' },
    ] }]).state;
    expect(polished.storyboard).toEqual(state.storyboard);
    expect(polished.visible_images).toEqual(state.visible_images);
    expect(polished.languages?.['zh-CN']).toEqual(state.languages?.['zh-CN']);
    expect(parseStoryScript(polished.languages!['en-US'].script)).toMatchObject({
      author: plan.author, hasTitle: true, pageText: new Map([[0, plan.cover], [1, plan.title], [2, 'Mica carefully crossed the river.'], [3, 'At dusk, one lantern glowed.']]),
    });
    history.push(polished);
    expect(history.undo()).toEqual(state);
    expect(() => applyStudioBatch(state, 'en-US', [{ type: 'editScript', edits: [{ pageId: first, text: 'New' }, { pageId: 'missing', text: 'Oops' }] }])).toThrow('STUDIO_PAGE_MISSING');
  });

  it('commits four scene texts atomically with one undo and keeps captions, art, typography, material, and page order', () => {
    let state = applyStudioBatch(initial(), 'en-US', [{ ...plan, pages: [...plan.pages,
      { text: 'Mica went home.', scene: 'A forest path at dawn' }, { text: 'She opened the door.', scene: 'Warm interior' },
      { text: 'The end.', scene: 'A sleeping village' }] }, { type: 'style', style: 'Ink wash' },
      { type: 'materials', characters: [mica], source: 'Original story', references: ['style-ref.png'] }]).state;
    const [cover, , first, second, third, fourth, fifth] = state.storyboard!.page_ids;
    state = applyStudioBatch(state, 'en-US', [
      { type: 'edit', pageId: cover, scene: 'Original cover', fontSize: 36 },
      { type: 'artwork', pageId: first, filename: 'river.png' }, { type: 'artwork', pageId: third, filename: 'forest.png' },
      { type: 'edit', pageId: second, color: '#aabbcc', offsetX: 30, saturation: -10 },
    ]).state;
    state = { ...state, languages: { ...state.languages, 'zh-CN': createProjectLanguage('zh-CN', '[Cover]\n灯\n[1]\n米卡过河') } };
    const before = structuredClone(state);
    const history = new ProjectHistory<ProjectState>(structuredClone, 10, sameProjectContent);
    history.reset(state);
    const action: StudioAction = { type: 'editScenes', edits: [
      { pageId: fourth, scene: 'A warm room.' }, { pageId: first, scene: 'Morning river.' },
      { pageId: third, scene: 'Forest path.' }, { pageId: second, scene: 'Dusk lantern.' },
    ] };
    const result = applyStudioBatch(state, 'en-US', [action]);
    const scenes = { ...state.storyboard!.scenes, [first]: 'Morning river.', [second]: 'Dusk lantern.',
      [third]: 'Forest path.', [fourth]: 'A warm room.' };
    expect(result.state).toEqual({ ...state, storyboard: { ...state.storyboard!, scenes } });
    expect(result.state.storyboard?.scenes[fifth]).toBe('A sleeping village');
    expect(result.selectedPageId).toBeUndefined();
    expect(result.illustrations).toEqual([]);
    expect(state).toEqual(before);
    history.push(result.state);
    expect(history.undo()).toEqual(before);
    expect(history.redo()).toEqual(result.state);
    expect(applyStudioBatch(result.state, 'en-US', [action]).state).toBe(result.state);
  });

  it('rejects a whole scene edit if a target is missing or mixed with another operation and permits print-only targets', () => {
    const state = applyStudioBatch(initial(), 'en-US', [plan]).state;
    const [, , first, second] = state.storyboard!.page_ids;
    const before = structuredClone(state);
    const valid = { pageId: first, scene: 'Updated river.' };
    expect(() => applyStudioBatch(state, 'en-US', [{ type: 'editScenes', edits: [valid, { pageId: 'missing', scene: 'Other page' }] }]))
      .toThrow('STUDIO_PAGE_MISSING');
    const printOnly = { ...state, page_settings: { '3': { print_only: true } } };
    const revisedPrint = applyStudioBatch(printOnly, 'en-US', [{ type: 'editScenes', edits: [valid, { pageId: second, scene: 'Other page' }] }]).state;
    expect(revisedPrint.storyboard?.scenes[second]).toBe('Other page');
    expect(revisedPrint.page_settings).toEqual(printOnly.page_settings);
    expect(() => applyStudioBatch(state, 'en-US', [{ type: 'style', style: 'Different style' }, { type: 'editScenes', edits: [valid] }]))
      .toThrow('STUDIO_INVALID_BATCH');
    expect(() => applyStudioBatch(state, 'en-US', [{ type: 'editScenes', edits: [valid, valid] }])).toThrow('STUDIO_INVALID_ACTION');
    expect(state).toEqual(before);
    const cleared = applyStudioBatch(state, 'en-US', [{ type: 'edit', pageId: first, scene: '' }]).state;
    expect(cleared.storyboard?.scenes[first]).toBeUndefined();
  });

  it('changes cover title and author independently and atomically without touching any other project material', () => {
    let state = applyStudioBatch(initial(), 'en-US', [plan, { type: 'materials', characters: [mica] }]).state;
    const [cover, , first] = state.storyboard!.page_ids;
    const metadata = { version: 1, language: 'en-US', title: 'Bibliographic title', copyright_holder: 'Original publisher' };
    state = { ...state, languages: {
      'en-US': { ...state.languages!['en-US'], publication_metadata: metadata },
      'zh-CN': createProjectLanguage('zh-CN', '[封面]\n书名\n\n[作者]\n原作者\n\n[1]\n正文'),
    } };
    state = applyStudioBatch(state, 'en-US', [
      { type: 'artwork', pageId: cover, filename: 'cover.png' }, { type: 'artwork', pageId: first, filename: 'river.png' },
    ]).state;
    const history = new ProjectHistory<ProjectState>(structuredClone, 10, sameProjectContent);
    history.reset(state);
    const revised = applyStudioBatch(state, 'en-US', [{ type: 'editScript', edits: [], cover: 'The Golden Lantern', author: 'L. Chen' }]).state;
    const parsed = parseStoryScript(revised.languages!['en-US'].script);
    expect(parsed.author).toBe('L. Chen');
    expect(parsed.pageText).toEqual(new Map([[0, 'The Golden Lantern'], [1, plan.title], [2, plan.pages[0].text], [3, plan.pages[1].text]]));
    expect(revised.project_name).toBe(state.project_name);
    expect(revised.storyboard).toEqual(state.storyboard);
    expect(revised.visible_images).toEqual(state.visible_images);
    expect(revised.languages!['zh-CN']).toEqual(state.languages!['zh-CN']);
    expect(revised.languages!['en-US'].publication_metadata).toEqual(metadata);
    expect(revised.languages!['en-US'].author_text_settings).toEqual(state.languages!['en-US'].author_text_settings);
    history.push(revised);
    expect(history.undo()).toEqual(state);

    const cleared = applyStudioBatch(revised, 'en-US', [{ type: 'editScript', edits: [], author: '' }]).state;
    expect(parseStoryScript(cleared.languages!['en-US'].script)).toMatchObject({ author: '', pageText: parsed.pageText });
    expect(() => applyStudioBatch(revised, 'en-US', [{ type: 'editScript', cover: 'Duplicate', edits: [{ pageId: cover, text: 'Other' }] }])).toThrow('STUDIO_INVALID_BATCH');
    const printCover = applyStudioBatch({ ...revised, page_settings: { '0': { print_only: true } } }, 'en-US',
      [{ type: 'editScript', edits: [], author: 'Print cover' }]).state;
    expect(parseStoryScript(printCover.languages!['en-US'].script).author).toBe('Print cover');
    expect(printCover.page_settings?.['0']?.print_only).toBe(true);
  });

  it('sets and reads the two independent front matter fields before page identities exist', () => {
    const state = applyStudioBatch(initial(), 'en-US', [{ type: 'editScript', edits: [], author: 'A. Chen' }]).state;
    const withTitle = applyStudioBatch(state, 'en-US', [{ type: 'editScript', edits: [], cover: 'The Lantern' }]).state;
    expect(withTitle.languages!['en-US'].script).toBe('[Cover]\nThe Lantern\n\n[Author]\nA. Chen');
    expect(withTitle.visible_images).toEqual([]);
    expect(buildStudioContext({ workspace_id: 'empty', state: withTitle }, 'en-US', null))
      .toMatchObject({ author: 'A. Chen', coverText: 'The Lantern', pages: [] });
  });

  it('retains the matching page identities for repeated captions with different scenes', () => {
    const repeated = { ...plan, pages: plan.pages.map(page => ({ ...page, text: 'Another day.' })) };
    const book = applyStudioBatch(initial(), 'en-US', [repeated]).state;
    const [cover, title, first, second] = book.storyboard!.page_ids;
    const moved = applyStudioBatch(book, 'en-US', [{ ...repeated, pages: [...repeated.pages].reverse() }], true).state;
    expect(moved.storyboard?.page_ids).toEqual([cover, title, second, first]);
    expect(moved.storyboard?.scenes).toEqual(book.storyboard?.scenes);
  });

  it('inserts a tagged empty body page after front matter, then reorders and removes it with its scene', () => {
    const state = applyStudioBatch(initial(), 'en-US', [plan]).state;
    const insertion = insertStoryPage(state, 0, 'en-US');
    const inserted = { ...state, ...insertion.updates };
    const script = parseStoryScript(inserted.languages!['en-US'].script);
    expect(script.pageText.get(1)).toBe(plan.title);
    expect(script.pageText.get(2)).toBe('');
    expect(script.pageText.get(3)).toBe(plan.pages[0].text);
    expect(inserted.languages?.['en-US'].script.match(/\[\d+\]/g)).toEqual(['[1]', '[2]', '[3]']);
    expect(inserted.storyboard?.page_ids[2]).toBe(insertion.id);
    const revised = applyStudioBatch(inserted, 'en-US', [{ type: 'edit', pageId: insertion.id, text: 'Prologue', scene: 'Dawn' }]).state;
    const moved = { ...revised, ...movePage(revised, 2, 4) };
    expect(moved.storyboard?.page_ids[4]).toBe(insertion.id);
    expect(parseStoryScript(moved.languages!['en-US'].script).pageText.get(4)).toBe('Prologue');
    const deleted = { ...moved, ...deletePage(moved, 4) };
    expect(deleted.storyboard?.scenes[insertion.id]).toBeUndefined();
    expect(parseStoryScript(deleted.languages!['en-US'].script).pageText.get(4)).toBeUndefined();
  });

  it('fills a pending illustration in place and preserves a legacy script when first importing artwork', () => {
    const script = '[Cover]\nCover\n\n[Title]\nTitle\n\n[1]\nAlready written';
    const legacy = initial({ languages: { 'en-US': createProjectLanguage('en-US', script) } });
    const files = ['cover.png', 'title.png', 'body.png'].map(filename => ({ filename, width: 1200, height: 1200, status: 'new' as const }));
    const imported = { ...legacy, ...planImageImport(legacy, files, null).updates };
    expect(imported.languages?.['en-US'].script).toBe(script);
    const draft = applyStudioBatch(initial(), 'en-US', [plan]).state;
    const filled = { ...draft, ...planImageImport(draft, files.slice(2), 2).updates };
    expect(filled.visible_images[2]).toBe('body.png');
    expect(filled.visible_images).toHaveLength(draft.visible_images.length);
    expect(filled.storyboard).toEqual(draft.storyboard);
  });
});
