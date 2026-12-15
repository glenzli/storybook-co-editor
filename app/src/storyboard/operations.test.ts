import { describe, expect, it, vi } from 'vitest';
import { deletePage, insertStoryPage, movePage } from '../editor/pageCollection';
import { planImageImport } from '../editor/localImageImport';
import { createProjectLanguage } from '../project/languages';
import { ProjectHistory, sameProjectContent } from '../project/history';
import { migrateProjectState, PROJECT_SCHEMA_VERSION } from '../project/migrate';
import type { ProjectState } from '../project/model';
import { isStoryPlaceholder } from '../project/storyboard';
import { parseStoryScript } from '../story/script';
import { parseLocalStudioActions, parseStudioActions, requireStudioLanguage, type StudioAction } from './contract';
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
  it('admits a bounded, typed edit and rejects paths and material writes from a model', () => {
    expect(parseStudioActions([plan])).toEqual([plan]);
    expect(parseStudioActions([{ type: 'edit', pageId: 'legacy-12', color: '#223344', strength: 0, scale: 0.1 }])).toHaveLength(1);
    for (const invalid of [
      { type: 'artwork', pageId: 'legacy-1', filename: 'image.png' },
      { type: 'materials', source: 'An original manuscript' },
      { type: 'edit', pageId: '../legacy-1', text: 'Mica' },
      { type: 'edit', pageId: 'legacy-1', text: '[2]\nWrong page' },
      { type: 'edit', pageId: 'legacy-1', color: 'url(https://example.org)' },
      { type: 'edit', pageId: 'legacy-1', scale: Infinity },
      { type: 'edit', pageId: 'legacy-1', text: 'Mica', path: 'source.jpg' },
      { ...plan, pages: new Array(1) },
    ]) expect(() => parseStudioActions([invalid])).toThrow();
    expect(() => parseLocalStudioActions([{ type: 'materials', references: ['../art.png'] }])).toThrow();
    expect(() => requireStudioLanguage('zh-CN', 'en-US')).toThrow('STUDIO_LANGUAGE_CHANGED');
    expect(() => requireStudioLanguage(undefined, 'en-US')).toThrow('STUDIO_LANGUAGE_CHANGED');
    expect(() => requireStudioLanguage('en-US', 'en-US')).not.toThrow();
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
});

describe('storybook editor operations', () => {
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
