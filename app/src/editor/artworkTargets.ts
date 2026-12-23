import type { ProjectInfo } from '../project/model';
import { getPageComposition, requiresPageComposition } from '../project/pageComposition';
import { getStoryboard } from '../project/storyboard';

/** The source visible when an image-specific UI action was chosen. */
export interface ArtworkTarget {
  workspaceId: string;
  pageId: string;
  regionId?: string;
  source?: string;
}

export function captureArtworkTarget(snapshot: ProjectInfo, pageId: string, regionId?: string): ArtworkTarget | undefined {
  const { state, workspace_id: workspaceId } = snapshot;
  const index = getStoryboard(state).page_ids.indexOf(pageId);
  if (index < 0) return;
  if (requiresPageComposition(state, pageId)) {
    const region = regionId && getPageComposition(state, pageId)?.image_regions.find(item => item.id === regionId);
    if (!region) return;
    return { workspaceId, pageId, regionId: region.id, source: region.source };
  }
  if (regionId) return;
  const source = state.visible_images[index];
  return { workspaceId, pageId, source: source && !source.startsWith('blank://') ? source : undefined };
}

/** An explicit selection or single available image region makes the target unambiguous. */
export function captureUnambiguousArtworkTarget(snapshot: ProjectInfo, pageId: string, preferredRegionId?: string): ArtworkTarget | undefined {
  if (!requiresPageComposition(snapshot.state, pageId)) return captureArtworkTarget(snapshot, pageId);
  const regions = getPageComposition(snapshot.state, pageId)?.image_regions || [];
  if (preferredRegionId && regions.some(region => region.id === preferredRegionId)) {
    return captureArtworkTarget(snapshot, pageId, preferredRegionId);
  }
  return regions.length === 1 ? captureArtworkTarget(snapshot, pageId, regions[0].id) : undefined;
}

export function resolveArtworkTarget(snapshot: ProjectInfo | null, target: ArtworkTarget) {
  if (!snapshot || snapshot.workspace_id !== target.workspaceId) return;
  const current = captureArtworkTarget(snapshot, target.pageId, target.regionId);
  if (!current || current.source !== target.source) return;
  return { snapshot, index: getStoryboard(snapshot.state).page_ids.indexOf(target.pageId), target: current };
}
