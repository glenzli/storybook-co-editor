import { describe, expect, it } from 'vitest';
import { deletePage, movePage } from '../editor/pageCollection';
import { createProjectLanguage } from './languages';
import { migrateProjectState, PROJECT_SCHEMA_VERSION } from './migrate';
import { nextProjectRevision, reconcileExternalProject } from './reconcile';
import { adoptPageRegionArtwork, applyPageRegionEdits, getPageComposition, getPageRegionText, setPageLayout } from './pageComposition';

const base = migrateProjectState({
  schema_version: PROJECT_SCHEMA_VERSION, project_name: 'Book', last_modified: '2026-12-15T00:00:00.000Z',
  visible_images: ['cover.png', 'a.png', 'b.png'], trashed_images: [], canvas_width: 1024, canvas_height: 1024,
  default_language: 'en-US', languages: {
    'en-US': createProjectLanguage('en-US', '[Cover]\nBook\n[1]\nFirst\n[2]\nSecond'),
    'zh-CN': createProjectLanguage('zh-CN', '[封面]\n书\n[1]\n第一段\n[2]\n第二段'),
  },
});

describe('external changes during a local debounce', () => {
  it('merges independent image and caption edits by stable region ID after a concurrent page move', () => {
    const page = base.storyboard!.page_ids[1];
    let start = { ...base, ...setPageLayout(base, page, 'columns') };
    start = { ...start, ...adoptPageRegionArtwork(start, page, 'image-2', 'old-right.png') };
    start = { ...start, ...applyPageRegionEdits(start, page, 'en-US', [
      { id: 'text-2', kind: 'text', action: 'update', text: 'Second region' },
    ]) };
    let local = { ...start, ...adoptPageRegionArtwork(start, page, 'image-1', 'new-left.png') };
    local = { ...local, ...applyPageRegionEdits(local, page, 'en-US', [
      { id: 'text-1', kind: 'text', action: 'update', text: 'Local first' },
    ]) };
    local = { ...local, ...movePage(local, 1, 2) };
    let external = { ...start, ...adoptPageRegionArtwork(start, page, 'image-2', 'new-right.png') };
    external = { ...external, ...applyPageRegionEdits(external, page, 'en-US', [
      { id: 'text-2', kind: 'text', action: 'update', text: 'Native second' },
    ]) };
    const { state, conflict } = reconcileExternalProject(start, local, external);
    expect(conflict).toBe(false);
    const composition = getPageComposition(state, page)!;
    expect(state.storyboard?.page_ids[2]).toBe(page);
    expect(state.visible_images[2]).toBe('new-left.png');
    expect(composition.image_regions.map(region => region.source)).toEqual(['new-left.png', 'new-right.png']);
    expect(getPageRegionText(state, page, composition.text_regions[0], 'en-US')).toBe('Local first');
    expect(getPageRegionText(state, page, composition.text_regions[1], 'en-US')).toBe('Native second');
    expect(state.trashed_images).toEqual(expect.arrayContaining(['a.png', 'old-right.png']));
  });

  it('does not resurrect a removed page or its region overrides during a concurrent region edit', () => {
    const page = base.storyboard!.page_ids[1];
    const start = { ...base, ...setPageLayout(base, page, 'columns') };
    const local = { ...start, ...deletePage(start, 1) };
    const external = { ...start, ...applyPageRegionEdits(start, page, 'en-US', [
      { id: 'text-2', kind: 'text', action: 'update', text: 'Native caption', style: { font_size: 28 } },
    ]) };
    const { state, conflict } = reconcileExternalProject(start, local, external);
    expect(conflict).toBe(true);
    expect(state.storyboard?.page_ids).not.toContain(page);
    expect(state.page_compositions?.[page]).toBeUndefined();
    expect(state.languages?.['en-US'].region_text_overrides?.[page + '/text-2']).toBeUndefined();
  });
  it('keeps a local reorder and applies a native positional edit to the same stable page', () => {
    const local = { ...base, ...movePage(base, 1, 2) };
    const external = {
      ...base,
      languages: {
        ...base.languages!,
        'en-US': { ...base.languages!['en-US'], page_text_overrides: { '1': { offset_x: 19, offset_y: 11 } } },
      },
    };
    const { state, conflict } = reconcileExternalProject(base, local, external);
    expect(conflict).toBe(false);
    expect(state.visible_images).toEqual(['cover.png', 'b.png', 'a.png']);
    expect(state.storyboard?.page_ids[2]).toBe(base.storyboard?.page_ids[1]);
    expect(state.languages?.['en-US'].page_text_overrides).toEqual({ '2': { offset_x: 19, offset_y: 11 } });
    expect(state.languages?.['zh-CN'].script).toBe(local.languages?.['zh-CN'].script);
  });

  it('retains overlapping local text and reports that it conflicted with a native edit', () => {
    const editScript = (script: string) => ({ ...base, languages: {
      ...base.languages!, 'en-US': { ...base.languages!['en-US'], script },
    } });
    const local = editScript('[Cover]\nLocal title');
    const external = { ...editScript('[Cover]\nExternal title'), canvas_width: 1200 };
    const { state, conflict } = reconcileExternalProject(base, local, external);
    expect(conflict).toBe(true);
    expect(state.languages?.['en-US'].script).toBe('[Cover]\nLocal title');
    expect(state.canvas_width).toBe(1200);
  });

  it('preserves locally edited characters alongside unrelated external artwork changes', () => {
    const characters = [{ id: 'fox', name: 'Fox', description: 'With a green coat', reference: `style-ref-${'2'.repeat(64)}.png` }];
    const local = { ...base, storyboard: { ...base.storyboard!, characters } };
    const external = { ...base, visible_images: ['cover.png', 'new-a.png', 'b.png'] };
    const { state, conflict } = reconcileExternalProject(base, local, external);
    expect(conflict).toBe(false);
    expect(state.storyboard?.characters).toEqual(characters);
    expect(state.visible_images).toEqual(external.visible_images);
  });

  it('advances the revision when edits share a clock tick or a previous revision is ahead', () => {
    expect(Date.parse(nextProjectRevision('2070-01-01T00:00:00.000Z'))).toBe(Date.parse('2070-01-01T00:00:00.001Z'));
  });
});
