import { describe, expect, it } from 'vitest';
import { deletePage, movePage } from '../editor/pageCollection';
import { newDecoration } from './decorations';
import { createProjectLanguage } from './languages';
import { migrateProjectState, PROJECT_SCHEMA_VERSION } from './migrate';
import type { ProjectState } from './model';
import { nextProjectRevision, reconcileExternalProject } from './reconcile';
import { adoptPageRegionArtwork, applyPageComposition, applyPageRegionEdits, getPageComposition, getPageRegionText, setPageLayout } from './pageComposition';
import { withIllustrationBaseline, withIllustrationContinuity } from './storyboard';

const base = migrateProjectState({
  schema_version: PROJECT_SCHEMA_VERSION, project_name: 'Book', last_modified: '2026-12-15T00:00:00.000Z',
  visible_images: ['cover.png', 'a.png', 'b.png'], trashed_images: [], canvas_width: 1024, canvas_height: 1024,
  default_language: 'en-US', languages: {
    'en-US': createProjectLanguage('en-US', '[Cover]\nBook\n[1]\nFirst\n[2]\nSecond'),
    'zh-CN': createProjectLanguage('zh-CN', '[封面]\n书\n[1]\n第一段\n[2]\n第二段'),
  },
});

describe('external changes during a local debounce', () => {
  it('preserves independent raw manuscript changes without shifting labels after a page-only deletion', () => {
    const local = { ...base, ...deletePage(base, 1, 'keep-script') };
    const script = base.languages!['en-US'].script.replace('Second', 'Independently revised second') + '\r\n[4]\nUnplaced';
    const external = { ...base, languages: { ...base.languages!, 'en-US': { ...base.languages!['en-US'], script } } };
    const merged = reconcileExternalProject(base, local, external);
    expect(merged.conflict).toBe(false);
    expect(merged.state.visible_images).toEqual(['cover.png', 'b.png']);
    expect(merged.state.languages?.['en-US'].script).toBe(script);
    expect(merged.state.languages?.['zh-CN'].script).toBe(base.languages?.['zh-CN'].script);
  });

  it('combines concurrent recovery lists without exceeding the thirty latest unreferenced sources', () => {
    const start = { ...base, trashed_images: Array.from({ length: 30 }, (_, i) => `old-${i}.png`) };
    const local = { ...start, trashed_images: [...start.trashed_images.slice(1), 'local.png'] };
    const external = { ...start, trashed_images: [...start.trashed_images.slice(1), 'external.png', 'cover.png'] };
    const { state } = reconcileExternalProject(start, local, external);
    expect(state.trashed_images).toHaveLength(30);
    expect(state.trashed_images.slice(-2)).toEqual(['local.png', 'external.png']);
    expect(state.trashed_images).not.toContain('cover.png');
    expect(state.trashed_images).not.toContain('old-1.png');
  });

  it('does not revive earlier expired assets when merging a collected batch, but retains artwork lost in a conflict', () => {
    const filenames = Array.from({ length: 35 }, (_, i) => `art-${i}.png`);
    const start = migrateProjectState({ ...base, visible_images: ['cover.png', ...filenames], storyboard: undefined });
    let removed = start;
    for (let index = 0; index < filenames.length; index += 1) {
      removed = { ...removed, ...deletePage(removed, 1, 'keep-script') };
    }
    expect(removed.trashed_images).toEqual(filenames.slice(-30));
    const merged = reconcileExternalProject(start, removed, { ...start, canvas_width: 1200 }).state;
    expect(merged.trashed_images).toEqual(filenames.slice(-30));
    const local = { ...base, visible_images: ['cover.png', 'local.png', 'b.png'], trashed_images: ['a.png'] };
    const external = { ...base, visible_images: ['cover.png', 'external.png', 'b.png'], trashed_images: ['a.png'] };
    const conflict = reconcileExternalProject(base, local, external);
    expect(conflict.conflict).toBe(true);
    expect(conflict.state.visible_images[1]).toBe('local.png');
    expect(conflict.state.trashed_images).toEqual(['a.png', 'external.png']);
  });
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

  it('keeps independently edited decorations and captions on the same page', () => {
    const pageId = base.storyboard!.page_ids[1];
    const composition = getPageComposition(base, pageId)!;
    const rays = newDecoration({ shape: 'rays' });
    const sparkle = newDecoration({ shape: 'sparkle' });
    const editLayers = (project: ProjectState, decorations: NonNullable<typeof composition.decorations>) => ({
      ...project, ...applyPageComposition(project, pageId, { ...composition, decorations }),
    });
    const start = editLayers(base, [rays, sparkle]);
    const local = editLayers(start, [{ ...sparkle, rotation: 15 }, rays]);
    const external = editLayers(start, [{ ...rays, color: '#e23436' }, sparkle]);
    Object.assign(external, applyPageRegionEdits(external, pageId, 'en-US',
      [{ id: 'text-1', kind: 'text', action: 'update', text: 'Revised caption' }]));
    const { state, conflict } = reconcileExternalProject(start, local, external);
    const merged = getPageComposition(state, pageId)!;
    expect(conflict).toBe(false);
    expect(merged.decorations).toEqual([{ ...sparkle, rotation: 15 }, { ...rays, color: '#e23436' }]);
    expect(getPageRegionText(state, pageId, merged.text_regions[0], 'en-US')).toBe('Revised caption');
  });

  it('preserves approvals by exact page and frame through a reorder, project reopen, and an unrelated preset sample update', () => {
    const [, first, second] = base.storyboard!.page_ids;
    const composed = { ...base, ...setPageLayout(base, first, 'columns') };
    const start = withIllustrationContinuity(composed, first, 'image-1', 'a.png', ['Keep the bowl on the left.']);
    const local = { ...start, ...movePage(start, 1, 2) };
    const sample = `style-ref-${'a'.repeat(64)}.png`;
    const external = withIllustrationContinuity({ ...start, storyboard: { ...start.storyboard!, preset_style_sample: sample } },
      second, undefined, 'b.png', ['Keep both hands in frame.']);
    const merged = reconcileExternalProject(start, local, external);
    expect(merged.conflict).toBe(false);
    const reopened = migrateProjectState(JSON.parse(JSON.stringify(merged.state)));
    expect(reopened.storyboard).toMatchObject({ page_ids: [base.storyboard!.page_ids[0], second, first], preset_style_sample: sample,
      illustration_continuity: {
        [first]: { 'image-1': { image: 'a.png', requirements: ['Keep the bowl on the left.'] } },
        [second]: { '@page': { image: 'b.png', requirements: ['Keep both hands in frame.'] } },
      } });
    const moved = { ...reopened, ...adoptPageRegionArtwork(reopened, first, 'image-1', 'replacement.png') };
    expect(moved.storyboard?.illustration_continuity?.[first]).toBeUndefined();
    expect(moved.storyboard?.illustration_continuity?.[second]['@page'].image).toBe('b.png');
  });

  it('keeps a pin when an independent native edit materializes its original frame', () => {
    const page = base.storyboard!.page_ids[1];
    const reference = `style-ref-${'a'.repeat(64)}.png`;
    const start = withIllustrationBaseline(base, page, undefined, { reference });
    const local = withIllustrationBaseline(start, page, undefined, { reference, accepted_restyle: true });
    const external = { ...start, ...setPageLayout(start, page, 'columns') };
    const { state, conflict } = reconcileExternalProject(start, local, external);
    expect(conflict).toBe(false);
    expect(state.storyboard?.illustration_baselines).toEqual({ [page]: { 'image-1': { reference, accepted_restyle: true } } });
  });

  it('keeps a replacement pin free of clauses from a concurrently adopted result on the old pin', () => {
    const page = base.storyboard!.page_ids[1];
    const original = `style-ref-${'a'.repeat(64)}.png`;
    const reference = `style-ref-${'b'.repeat(64)}.png`;
    const start = withIllustrationBaseline(base, page, undefined, { reference: original });
    const local = withIllustrationBaseline(start, page, undefined, { reference });
    const external = withIllustrationBaseline(start, page, undefined, {
      reference: original, accepted_changes: ['Use linocut ink.'], accepted_restyle: true,
    });
    const { state, conflict } = reconcileExternalProject(start, local, external);
    expect(conflict).toBe(true);
    expect(state.storyboard?.illustration_baselines).toEqual({ [page]: { '@page': { reference } } });
  });

  it('advances the revision when edits share a clock tick or a previous revision is ahead', () => {
    expect(Date.parse(nextProjectRevision('2070-01-01T00:00:00.000Z'))).toBe(Date.parse('2070-01-01T00:00:00.001Z'));
  });
});
