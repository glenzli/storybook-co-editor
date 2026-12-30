import { describe, expect, it, vi } from 'vitest';
import { applyArtworkTransfer, artworkTransferBasis } from './artworkTransfer';
import { ProjectHistory, sameProjectContent } from './history';
import { createProjectLanguage } from './languages';
import { migrateProjectState } from './migrate';
import type { PageImageRegion, ProjectState } from './model';
import { blankPageSource } from './pageSettings';
import { getIllustrationBaseline, getIllustrationContinuity, getStoryboard, LEGACY_ILLUSTRATION_SLOT } from './storyboard';

vi.mock('../i18n', () => ({ getPublicationLanguage: () => 'en-US' }));

const baseline = { reference: `style-ref-${'a'.repeat(64)}.png`, accepted_changes: ['The shadow is longer.'], accepted_restyle: true };
const continuity = { image: 'ship.png', requirements: ['Keep the sail.'], locked_requirements: ['Keep the wind direction.'] };
const left: PageImageRegion = { id: 'left', name: 'Left', source: 'ship.png', scene: 'A ship in rough water',
  rect: { x: 0, y: 0, width: .4, height: 1 }, fit: 'cover', adjustments: { brightness: 8 } };
const right: PageImageRegion = { id: 'right', name: 'Right', source: 'island.png', scene: 'A distant island',
  rect: { x: .4, y: 0, width: .6, height: 1 }, fit: 'contain' };

function book(): ProjectState {
  return {
    project_name: 'Picture book', last_modified: '2026-12-30T01:00:00Z',
    visible_images: ['cover.png', 'ship.png', 'harbor.png', blankPageSource('blank')], trashed_images: [],
    canvas_width: 1024, canvas_height: 768, default_language: 'en-US',
    languages: { 'en-US': createProjectLanguage('en-US', '[1]\nAt sea\n\n[2]\nAt home\n\n[3]'),
      'zh-CN': createProjectLanguage('zh-CN', '[1]\n海上\n\n[2]\n到家\n\n[3]') },
    storyboard: { page_ids: ['cover', 'one', 'two', 'blank'], scenes: { two: 'An empty harbor' }, source: '', style: '', references: [],
      illustration_baselines: { one: { left: baseline } }, illustration_continuity: { one: { left: continuity } } },
    image_adjustments: { '2': { bg_color: '#F0F0F0', contrast: 14 } },
    page_compositions: {
      one: { preset: 'columns', image_regions: [left, right], text_regions: [
        { id: 'text-1', slot: 1, name: 'Text', rect: { x: .06, y: .04, width: .8, height: .18 } },
      ] },
    },
  };
}

describe('moving and swapping illustration content', () => {
  it('swaps a single exact frame with legacy page artwork and places one entry on Undo', () => {
    const before = book();
    const { state, transfer } = applyArtworkTransfer(before, { mode: 'swap', from: { pageId: 'one', regionId: 'left' }, to: { pageId: 'two' } });
    expect(transfer).toMatchObject({ from: { pageId: 'one', regionId: 'left' }, to: { pageId: 'two' } });
    expect(state.visible_images).toEqual(['cover.png', 'harbor.png', 'ship.png', blankPageSource('blank')]);
    expect(state.page_compositions?.one.image_regions).toEqual([
      { ...left, source: 'harbor.png', scene: 'An empty harbor', adjustments: { contrast: 14 } }, right,
    ]);
    expect(state.page_compositions?.one.text_regions).toEqual(before.page_compositions?.one.text_regions);
    expect(state.languages).toEqual(before.languages);
    expect(state.image_adjustments?.['2']).toEqual({ bg_color: '#F0F0F0', brightness: 8 });
    expect(state.storyboard?.scenes.two).toBe(left.scene);
    expect(state.storyboard?.illustration_baselines?.two[LEGACY_ILLUSTRATION_SLOT]).toEqual(baseline);
    expect(state.storyboard?.illustration_continuity?.two[LEGACY_ILLUSTRATION_SLOT]).toEqual(continuity);
    expect(state.trashed_images).toEqual([]);
    expect(before.page_compositions?.one.image_regions[0]).toBe(left);
    const history = new ProjectHistory<ProjectState>(structuredClone, 50, sameProjectContent);
    history.reset(before);
    history.push(state);
    expect(history.undo()).toEqual(before);
    expect(history.canUndo).toBe(false);
    expect(history.redo()).toEqual(state);
  });

  it.each([false, true])('moves artwork into a blank page without changing its identity (explicit layout: %s)', explicit => {
    const before = book();
    if (explicit) before.page_compositions!.blank = { preset: 'free', background_color: '#FFF4EC',
      image_regions: [], text_regions: [], retired_region_ids: ['image-1'] };
    const { state, transfer } = applyArtworkTransfer(before, { mode: 'move', from: { pageId: 'one', regionId: 'left' }, to: { pageId: 'blank' } });
    const loaded = migrateProjectState(JSON.parse(JSON.stringify(state)));
    const board = getStoryboard(loaded);
    expect(loaded.visible_images).toEqual(['cover.png', 'island.png', 'harbor.png', 'ship.png']);
    expect(board.page_ids).toEqual(['cover', 'one', 'two', 'blank']);
    expect(getIllustrationContinuity(board, 'blank', transfer.to.regionId)).toEqual(continuity);
    expect(getIllustrationBaseline(board, 'blank', transfer.to.regionId)).toEqual(baseline);
    expect(getIllustrationBaseline(board, 'one', 'left')).toBeUndefined();
    expect(loaded.page_compositions?.one.image_regions[0]).toMatchObject({ id: 'left', scene: '' });
    expect(loaded.page_compositions?.one.image_regions[0].source).toBeUndefined();
    if (explicit) {
      expect(transfer.to.regionId).toBe('image-2');
      expect(loaded.page_compositions?.blank).toMatchObject({ background_color: '#FFF4EC', retired_region_ids: ['image-1'],
        image_regions: [{ id: 'image-2', source: 'ship.png', scene: left.scene, rect: { x: 0, y: 0, width: 1, height: 1 } }] });
    } else expect(board.scenes.blank).toBe(left.scene);
    expect(loaded.trashed_images).toEqual([]);
  });

  it('supports same-page frames and rejects ambiguous or mismatched targets', () => {
    const before = book();
    const from = { pageId: 'one', regionId: 'left' };
    const to = { pageId: 'one', regionId: 'right' };
    const { state } = applyArtworkTransfer(before, { mode: 'swap', from, to });
    expect(state.page_compositions?.one.image_regions.map(({ id, source }) => [id, source]))
      .toEqual([['left', 'island.png'], ['right', 'ship.png']]);
    expect(artworkTransferBasis(state, { mode: 'swap', from, to })).not.toEqual(artworkTransferBasis(before, { mode: 'swap', from, to }));
    expect(() => applyArtworkTransfer(before, { mode: 'swap', from, to: { pageId: 'one' } })).toThrow('ARTWORK_TRANSFER_TARGET');
    expect(() => applyArtworkTransfer(before, { mode: 'move', from, to })).toThrow('ARTWORK_TRANSFER_DESTINATION');
    expect(() => applyArtworkTransfer(before, { mode: 'swap', from, to: from })).toThrow('ARTWORK_TRANSFER_SAME_TARGET');
  });
});
