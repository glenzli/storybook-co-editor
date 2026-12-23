import { describe, expect, it } from 'vitest';
import type { ProjectState } from '../project/model';
import { migrateProjectState } from '../project/migrate';
import { createProjectLanguage } from '../project/languages';
import { ProjectHistory, sameProjectContent } from '../project/history';
import { getStoryboard } from '../project/storyboard';
import { adoptPageRegionArtwork, applyPageRegionEdits, getPageComposition, setPageLayout } from '../project/pageComposition';
import { parseStoryScript } from '../story/script';
import { clearPageArtwork, movePage, setStoryPageBlank } from './pageCollection';
import { planAnchoredImageImport, planImageImport, type ImportedImage } from './localImageImport';

const image = (filename: string, status: ImportedImage['status'] = 'new'): ImportedImage => (
  { filename, status, width: 1600, height: 900 }
);

function project(): ProjectState {
  return migrateProjectState({
    schema_version: '20260907.01',
    project_name: 'Import',
    visible_images: ['cover.png', 'page.png'],
    trashed_images: ['trash.png'],
    canvas_width: 1024,
    canvas_height: 1024,
    image_adjustments: { '1': { brightness: 1.2 } },
    page_settings: { '1': { print_only: true } },
    page_text_overrides: { '1': { offset_x: 2 } },
    default_language: 'zh-CN',
    languages: {
      'zh-CN': { script: '[Cover]\n封面\n[1]\n正文', page_text_overrides: { '1': { offset_x: 10 } } },
      'en-US': { script: '[Cover]\nCover\n[1]\nPage', page_text_overrides: { '1': { offset_x: 20 } } },
    },
  });
}

describe('local image import projection', () => {
  it('explicit artwork replacement accepts reused and recovered root images without inserting or altering page content', () => {
    const original = project();
    const pageId = getStoryboard(original).page_ids[1];
    const anchor = { pageId, source: 'page.png' };
    const reused = planAnchoredImageImport(original, [image('cover.png', 'duplicate')], anchor, 'artwork');
    const state = { ...original, ...reused.updates };
    expect(reused).toMatchObject({ added: 1, duplicates: 0, trashed: 0, selectedIndex: 1 });
    expect(state.visible_images).toEqual(['cover.png', 'cover.png']);
    expect(state.languages).toEqual(original.languages);
    expect(state.storyboard).toEqual(original.storyboard);
    expect(state.trashed_images).toContain('page.png');
    expect(planAnchoredImageImport(state, [image('cover.png', 'duplicate')], { pageId, source: 'cover.png' }, 'artwork'))
      .toMatchObject({ added: 0, duplicates: 1, updates: {} });
    expect(() => planAnchoredImageImport(state, [image('x.png')], anchor, 'artwork')).toThrow('STALE_PROJECT_STATE');
    expect(() => planAnchoredImageImport(state, [image('x.png')], { pageId: 'missing' }, 'artwork')).toThrow('PAGE_NOT_FOUND');
    expect(() => planAnchoredImageImport(state, [image('x.png'), image('y.png')], { pageId, source: 'cover.png' }, 'artwork')).toThrow('IMAGE_IMPORT_REGION_SINGLE');
    const cleared = { ...state, ...clearPageArtwork(state, 1) };
    const recovered = planAnchoredImageImport(cleared, [image('page.png', 'duplicate')], { pageId }, 'artwork');
    expect(recovered.updates.visible_images).toEqual(['cover.png', 'page.png']);
    expect(recovered.updates.trashed_images).not.toContain('page.png');
    const columns = { ...cleared, ...setPageLayout(cleared, pageId, 'columns') };
    expect(() => planAnchoredImageImport(columns, [image('x.png')], { pageId }, 'artwork')).toThrow('PAGE_REGION_TARGET_REQUIRED');
    const regionPaste = planAnchoredImageImport(columns, [image('cover.png', 'duplicate')], { pageId, regionId: 'image-2' }, 'artwork');
    expect(getPageComposition({ ...columns, ...regionPaste.updates }, pageId)?.image_regions[1].source).toBe('cover.png');
  });

  it('explicit new-page clipboard insertion accepts repeated root assets and restores a logical-trash source', () => {
    const state = project();
    const pageId = getStoryboard(state).page_ids[1];
    const result = planAnchoredImageImport(state, [image('page.png', 'duplicate'), image('page.png', 'duplicate'),
      image('trash.png', 'duplicate'), image('physical.png', 'trashed')], { pageId, source: 'page.png' }, 'new-pages');
    const next = { ...state, ...result.updates };
    expect(result).toMatchObject({ added: 3, duplicates: 0, trashed: 1, selectedIndex: 2 });
    expect(next.visible_images).toEqual(['cover.png', 'page.png', 'page.png', 'page.png', 'trash.png']);
    expect(new Set(getStoryboard(next).page_ids).size).toBe(5);
    expect(next.trashed_images).not.toContain('trash.png');
    expect(parseStoryScript(next.languages!['en-US'].script).pageText.get(1)).toBe('Page');
    expect(parseStoryScript(next.languages!['en-US'].script).pageText.get(2)).toBeUndefined();
    expect(() => planAnchoredImageImport(next, [image('x.png')], { pageId: 'missing' }, 'new-pages')).toThrow('PAGE_NOT_FOUND');
  });
  it('pastes an existing root asset back into a cleared region without reviving legacy physical trash or bulk imports', () => {
    const original = project();
    const pageId = getStoryboard(original).page_ids[1];
    let state = { ...original, ...setPageLayout(original, pageId, 'columns') };
    state = { ...state, ...adoptPageRegionArtwork(state, pageId, 'image-2', 'repeat.png') };
    const cleared = { ...state, ...applyPageRegionEdits(state, pageId, 'en-US', [
      { id: 'image-2', kind: 'image', action: 'update', clear_artwork: true },
    ]) };
    expect(cleared.trashed_images).toContain('repeat.png');
    const anchor = { pageId, regionId: 'image-2' };
    const restored = planAnchoredImageImport(cleared, [image('repeat.png', 'duplicate')], anchor, 'region');
    const next = { ...cleared, ...restored.updates };
    expect(restored).toMatchObject({ added: 1, duplicates: 0, trashed: 0 });
    expect(getPageComposition(next, pageId)?.image_regions[1].source).toBe('repeat.png');
    expect(next.trashed_images).not.toContain('repeat.png');
    expect(planAnchoredImageImport(cleared, [image('repeat.png', 'trashed')], anchor, 'region')).toMatchObject({ added: 0, trashed: 1, updates: {} });
    expect(planImageImport(cleared, [image('repeat.png', 'duplicate')], 1)).toMatchObject({ added: 0, trashed: 1, updates: {} });
    expect(() => planAnchoredImageImport(cleared, [image('other.png')], { ...anchor, source: 'repeat.png' }, 'region')).toThrow('REGION_IMAGE_SOURCE_CHANGED');
  });
  it('imports into the precise selected region, supports intentional asset reuse and rejects stale or multiple targets', () => {
    const original = project();
    const pageId = getStoryboard(original).page_ids[1];
    const state = { ...original, ...setPageLayout(original, pageId, 'columns') };
    const anchor = { pageId, regionId: 'image-2' };
    const plan = planAnchoredImageImport(state, [image('cover.png', 'duplicate')], anchor, 'region');
    const next = { ...state, ...plan.updates };
    expect(plan.added).toBe(1);
    expect(next.visible_images).toEqual(state.visible_images);
    expect(getPageComposition(next, pageId)?.image_regions[1].source).toBe('cover.png');
    expect(() => planAnchoredImageImport(next, [image('other.png')], anchor, 'region')).toThrow('REGION_IMAGE_SOURCE_CHANGED');
    expect(() => planAnchoredImageImport(state, [image('one.png'), image('two.png')], anchor, 'fill-or-insert'))
      .toThrow('IMAGE_IMPORT_REGION_SINGLE');
    const inserted = planAnchoredImageImport(next, [image('new.png')], { ...anchor, source: 'cover.png' }, 'new-pages');
    expect(inserted.updates.visible_images).toContain('new.png');
    expect(planAnchoredImageImport(next, [image('cover.png', 'duplicate')], { ...anchor, source: 'cover.png' }, 'region').duplicates).toBe(1);
  });
  it('inserts an ordered batch and keeps existing page styles attached in every language', () => {
    const original = project();
    const baseline = structuredClone(original);
    const plan = planImageImport(original, [image('one.png'), image('two.png')], 0);
    const next = { ...original, ...plan.updates };
    expect(next.visible_images).toEqual(['cover.png', 'one.png', 'two.png', 'page.png']);
    expect(next.image_adjustments).toEqual({ '3': { brightness: 1.2 } });
    expect(next.page_settings).toEqual({ '3': { print_only: true } });
    expect(next.languages?.['zh-CN'].page_text_overrides).toEqual({ '3': { offset_x: 10 } });
    expect(next.languages?.['en-US'].page_text_overrides).toEqual({ '3': { offset_x: 20 } });
    expect(plan.selectedIndex).toBe(1);
    expect(original).toEqual(baseline);
  });

  it('does not duplicate visible pages, repeated inputs, or resurrect trashed pages', () => {
    const plan = planImageImport(project(), [
      image('page.png', 'duplicate'), image('new.png'), image('new.png', 'duplicate'),
      image('trash.png'), image('other-trash.png', 'trashed'),
    ], null);
    expect(plan.updates.visible_images).toEqual(['cover.png', 'page.png', 'new.png']);
    expect(plan).toMatchObject({ added: 1, duplicates: 2, trashed: 2 });
    expect(planImageImport(project(), [image('page.png')], 0).updates).toEqual({});
  });

  it('fits the first artwork to an untouched empty canvas and preserves a chosen canvas', () => {
    const empty = { ...project(), visible_images: [] };
    expect(planImageImport(empty, [image('cover.png')], null).updates).toMatchObject({
      visible_images: ['cover.png'], canvas_width: 1600, canvas_height: 900,
    });
    expect(planImageImport({ ...empty, canvas_width: 1200 }, [image('cover.png')], null).updates)
      .not.toHaveProperty('canvas_width');
  });

  it('preserves an explicitly chosen square canvas when importing the first artwork', () => {
    const empty = { ...project(), visible_images: [], canvas_size_fixed: true };
    const { updates } = planImageImport(empty, [image('cover.png')], null);
    expect({ ...empty, ...updates }).toMatchObject({
      visible_images: ['cover.png'], canvas_width: 1024, canvas_height: 1024, canvas_size_fixed: true,
    });
  });

  it('fills only the selected front matter placeholder and keeps the default title throughout imports', () => {
    const fresh = { ...project(), canvas_size_fixed: false, visible_images: ['blank://story-draft-cover', 'blank://story-draft-title'],
      page_settings: {}, storyboard: { page_ids: ['draft-cover', 'draft-title'], scenes: {}, source: '', style: '', references: [] },
      default_language: 'en-US', languages: { 'en-US': createProjectLanguage('en-US', '[Cover]\n\n[Title]\n') } };
    const plan = planImageImport(fresh, [image('new-cover.png'), image('new-body.png')], 0);
    const filled = { ...fresh, ...plan.updates };
    expect(filled.visible_images).toEqual(['new-cover.png', 'blank://story-draft-title', 'new-body.png']);
    expect(getStoryboard(filled).page_ids.slice(0, 2)).toEqual(['draft-cover', 'draft-title']);
    expect(filled).toMatchObject({ canvas_width: 1600, canvas_height: 900 });
    expect(planImageImport({ ...fresh, canvas_size_fixed: true }, [image('fixed-cover.png')], 0).updates).not.toHaveProperty('canvas_width');
    const legacy = { ...fresh, visible_images: ['new-cover.png', 'blank://historic-title'], page_settings: { '1': { print_only: true } } };
    const title = getStoryboard(legacy).page_ids[1];
    const imported = planImageImport(legacy, [image('title.png')], 1);
    expect(imported.selectedIndex).toBe(1);
    const next = { ...legacy, ...imported.updates };
    expect(next.visible_images).toEqual(['new-cover.png', 'title.png']);
    expect(getStoryboard(next).page_ids[1]).toBe(title);
    expect(next.page_settings).toEqual(legacy.page_settings);
  });

  it('fills a selected generic print-only last page in place, preserving its identity, metadata, and existing art', () => {
    const original = { ...project(), visible_images: ['cover.png', 'blank://legacy-last'],
      storyboard: { page_ids: ['cover-id', 'last-id'], scenes: { 'last-id': 'An empty print page' }, source: '', style: '', references: [] } };
    const imported = planImageImport(original, [image('back-cover.png')], 1);
    expect(imported.selectedIndex).toBe(1);
    const next = { ...original, ...imported.updates };
    expect(next.visible_images).toEqual(['cover.png', 'back-cover.png']);
    expect(next.storyboard).toEqual(original.storyboard);
    expect(next.languages).toEqual(original.languages);
    expect(next.page_settings).toEqual(original.page_settings);
    expect(next.image_adjustments).toEqual(original.image_adjustments);
  });

  it('creates new image pages after a draft without filling its artwork or captions', () => {
    const original: ProjectState = {
      ...project(), visible_images: ['cover.png', 'blank://story-draft-first', 'next.png'],
      storyboard: { page_ids: ['cover', 'draft-first', 'next'], scenes: { 'draft-first': 'First scene' }, source: '', style: '', references: [] },
      languages: {
        'zh-CN': { script: '[Cover]\n封面\n[1]\n正文一\n[2]\n正文二' },
        'en-US': { script: '[Cover]\nCover\n[1]\nFirst\n[2]\nSecond' },
      },
    };
    const plan = planImageImport(original, [image('new.png')], 1, 'new-pages');
    const next = { ...original, ...plan.updates };
    expect(next.visible_images).toEqual(['cover.png', 'blank://story-draft-first', 'new.png', 'next.png']);
    expect(getStoryboard(next).page_ids.slice(0, 2)).toEqual(['cover', 'draft-first']);
    expect(getStoryboard(next).page_ids[3]).toBe('next');
    expect(next.storyboard?.scenes).toEqual(original.storyboard?.scenes);
    expect(parseStoryScript(next.languages!['en-US'].script).pageText.get(1)).toBe('First');
    expect(parseStoryScript(next.languages!['en-US'].script).pageText.get(2)).toBeUndefined();
    expect(parseStoryScript(next.languages!['en-US'].script).pageText.get(3)).toBe('Second');
    expect(parseStoryScript(next.languages!['zh-CN'].script).pageText.get(3)).toBe('正文二');
    expect(plan.selectedIndex).toBe(2);
  });

  it('resolves a delayed import by its original stable page ID and avoids filling a changed source', () => {
    const original: ProjectState = {
      ...project(), visible_images: ['cover.png', 'blank://story-draft-first', 'blank://story-draft-next'],
      storyboard: { page_ids: ['cover', 'draft-first', 'draft-next'], scenes: {}, source: '', style: '', references: [] },
    };
    const anchor = { pageId: 'draft-first', source: 'blank://story-draft-first' };
    const moved = { ...original, ...movePage(original, 1, 2) };
    const imported = planAnchoredImageImport(moved, [image('art.png')], anchor, 'fill-or-insert');
    expect(imported.updates.visible_images).toEqual(['cover.png', 'blank://story-draft-next', 'art.png']);
    expect(imported.selectedIndex).toBe(2);

    const converted = { ...original, ...setStoryPageBlank(original, 1) };
    const later = planAnchoredImageImport(converted, [image('art.png')], anchor, 'fill-or-insert');
    expect(later.updates.visible_images).toEqual(['cover.png', 'blank://empty-draft-first', 'art.png', 'blank://story-draft-next']);
    expect(later.selectedIndex).toBe(2);
  });

  it('fills or inserts before a configured final back cover without changing which page is the back cover', () => {
    const original: ProjectState = {
      ...project(), visible_images: ['cover.png', 'first.png', 'blank://last'],
      storyboard: { page_ids: ['cover', 'first', 'back'], scenes: {}, source: '', style: '', references: [] },
      page_settings: { '2': { print_only: true } },
      print_settings: { has_back_cover: true, paper_size: 'A4', paper_orientation: 'portrait', book_size: 'A5',
        layout_mode: '2-up', binding_method: 'saddle', spine_mm: 5, binding_margin_mm: 10, hardware_margin_mm: 0,
        crop_marks: true, offset_x: 0, offset_y: 0, paper_alignment: 'left', auto_snap_content: true, double_sided: true },
    };
    const added = planImageImport(original, [image('back.png'), image('second.png')], 2);
    const filled = { ...original, ...added.updates };
    expect(filled.visible_images).toEqual(['cover.png', 'first.png', 'second.png', 'back.png']);
    expect(getStoryboard(filled).page_ids[3]).toBe('back');
    expect(filled.page_settings).toEqual({ '3': { print_only: true } });
    expect(added.selectedIndex).toBe(3);

    for (const anchor of [2, null]) {
      const created = planImageImport(original, [image('second.png')], anchor, 'new-pages');
      expect(created.updates.visible_images).toEqual(['cover.png', 'first.png', 'second.png', 'blank://last']);
      expect(created.selectedIndex).toBe(2);
      expect(created.updates.storyboard?.page_ids[3]).toBe('back');
    }
  });

  it('undoes and redoes the whole batch including multilingual page settings', () => {
    const original = project();
    const history = new ProjectHistory<ProjectState>(structuredClone, 50, sameProjectContent);
    history.reset(original);
    const plan = planImageImport(original, [image('new.png'), image('other.png')], 0);
    const imported = { ...original, ...plan.updates };
    history.push(imported);
    expect(history.undo()).toEqual(original);
    expect(history.redo()).toEqual(imported);
    // The copied asset can be imported again after undo without creating another file.
    expect(planImageImport(original, [image('new.png', 'duplicate')], 0).added).toBe(1);
  });
});
