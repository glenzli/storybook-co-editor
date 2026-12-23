import { describe, expect, it } from 'vitest';
import { adoptPageRegionArtwork, applyPageRegionEdits, setPageLayout } from '../project/pageComposition';
import type { ProjectInfo, ProjectState } from '../project/model';
import { migrateProjectState } from '../project/migrate';
import { getStoryboard } from '../project/storyboard';
import { captureArtworkTarget, captureUnambiguousArtworkTarget, resolveArtworkTarget } from './artworkTargets';
import { clearPageArtwork, movePage } from './pageCollection';

function project(): ProjectState {
  return migrateProjectState({
    project_name: 'Artwork selection',
    visible_images: ['cover.png', 'shared.png', 'shared.png'],
    trashed_images: [],
    canvas_width: 1024,
    canvas_height: 800,
    default_language: 'en-US',
    languages: { 'en-US': { script: '' } },
  });
}

function snapshot(state: ProjectState, workspaceId = 'book-a'): ProjectInfo {
  return { workspace_id: workspaceId, state };
}

describe('artwork action targets', () => {
  it('chooses a legacy or sole composed image but requires an exact image selection in a multi-image page', () => {
    const state = project();
    const pageId = getStoryboard(state).page_ids[1];
    const legacy = captureArtworkTarget(snapshot(state), pageId);
    expect(captureUnambiguousArtworkTarget(snapshot(state), pageId)).toEqual(legacy);
    const single = { ...state, ...setPageLayout(state, pageId, 'free') };
    expect(captureArtworkTarget(snapshot(single), pageId)).toBeUndefined();
    expect(captureUnambiguousArtworkTarget(snapshot(single), pageId)).toMatchObject({ pageId, regionId: 'image-1', source: 'shared.png' });
    const columns = { ...single, ...setPageLayout(single, pageId, 'columns') };
    expect(captureUnambiguousArtworkTarget(snapshot(columns), pageId)).toBeUndefined();
    expect(captureUnambiguousArtworkTarget(snapshot(columns), pageId, 'text-1')).toBeUndefined();
    expect(captureUnambiguousArtworkTarget(snapshot(columns), pageId, 'image-2')).toMatchObject({ pageId, regionId: 'image-2' });
    expect(captureUnambiguousArtworkTarget(snapshot(columns), 'missing')).toBeUndefined();
  });
  it('keeps duplicate legacy sources bound to the correct page through reordering', () => {
    const state = project();
    const [, firstId, secondId] = getStoryboard(state).page_ids;
    const first = captureArtworkTarget(snapshot(state), firstId)!;
    const second = captureArtworkTarget(snapshot(state), secondId)!;
    expect(first).toEqual({ workspaceId: 'book-a', pageId: firstId, source: 'shared.png' });
    expect(second).toMatchObject({ pageId: secondId, source: 'shared.png' });
    expect(first).not.toEqual(second);

    const moved = { ...state, ...movePage(state, 1, 2) };
    expect(resolveArtworkTarget(snapshot(moved), first)?.index).toBe(2);
    expect(resolveArtworkTarget(snapshot(moved), second)?.index).toBe(1);
    expect(resolveArtworkTarget(snapshot(moved, 'book-b'), first)).toBeUndefined();
    const cleared = { ...moved, ...clearPageArtwork(moved, 2) };
    expect(resolveArtworkTarget(snapshot(cleared), first)).toBeUndefined();
    expect(resolveArtworkTarget(snapshot(cleared), second)?.index).toBe(1);
    expect(captureArtworkTarget(snapshot(cleared), firstId)?.source).toBeUndefined();
  });

  it('targets precisely one composed image and rejects a changed or removed source', () => {
    const original = project();
    const pageId = getStoryboard(original).page_ids[1];
    const columns = { ...original, ...setPageLayout(original, pageId, 'columns') };
    expect(captureArtworkTarget(snapshot(columns), pageId)).toBeUndefined();
    expect(captureArtworkTarget(snapshot(columns), pageId, 'text-1')).toBeUndefined();
    const empty = captureArtworkTarget(snapshot(columns), pageId, 'image-2')!;
    expect(empty).toEqual({ workspaceId: 'book-a', pageId, regionId: 'image-2', source: undefined });
    expect(resolveArtworkTarget(snapshot(columns), empty)?.target).toEqual(empty);

    const filled = { ...columns, ...adoptPageRegionArtwork(columns, pageId, 'image-2', 'right.png') };
    const right = captureArtworkTarget(snapshot(filled), pageId, 'image-2')!;
    const left = captureArtworkTarget(snapshot(filled), pageId, 'image-1')!;
    expect(right.source).toBe('right.png');
    expect(left.source).toBe('shared.png');
    expect(resolveArtworkTarget(snapshot(filled), empty)).toBeUndefined();

    const cleared = { ...filled, ...applyPageRegionEdits(filled, pageId, 'en-US', [
      { id: 'image-2', kind: 'image', action: 'update', clear_artwork: true },
    ]) };
    expect(resolveArtworkTarget(snapshot(cleared), right)).toBeUndefined();
    expect(resolveArtworkTarget(snapshot(cleared), left)?.target).toEqual(left);
    expect(resolveArtworkTarget(snapshot(cleared), empty)?.target).toEqual(empty);
    const removed = { ...cleared, ...applyPageRegionEdits(cleared, pageId, 'en-US', [
      { id: 'image-2', kind: 'image', action: 'remove' },
    ]) };
    expect(resolveArtworkTarget(snapshot(removed), empty)).toBeUndefined();
  });
});
