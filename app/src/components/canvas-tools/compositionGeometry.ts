import type { CSSProperties } from 'react';
import type { TFunction } from 'i18next';
import type { PageComposition, PageImageRegion, PageTextRegion, RegionRect } from '../../project/model';
import type { StoryPageRole } from '../../story/script';

export type CompositionRegion = ({ kind: 'image' } & PageImageRegion) | ({ kind: 'text' } & PageTextRegion);
export type RegionHandle = 'move' | 'nw' | 'ne' | 'sw' | 'se' | 'w' | 'e';

export function compositionRegions(composition: PageComposition): CompositionRegion[] {
  return [
    ...composition.image_regions.map(region => ({ ...region, kind: 'image' as const })),
    ...composition.text_regions.map(region => ({ ...region, kind: 'text' as const })),
  ];
}

export function regionForCanvasTool(tool: 'layout' | 'image' | 'text', regions: CompositionRegion[], selectedId: string | null): string | null {
  if (tool === 'layout') return regions.some(region => region.id === selectedId) ? selectedId : null;
  const eligible = regions.filter(region => region.kind === tool);
  return eligible.some(region => region.id === selectedId) ? selectedId : eligible[0]?.id ?? null;
}

/** The domain chooses its first valid illustration when no populated image region is pinned. */
export function selectedFullPageArtwork(composition: PageComposition | undefined, selectedId: string | null): string | undefined {
  const selected = composition?.image_regions.find(region => region.id === selectedId);
  return selected?.source && !selected.source.startsWith('blank://') ? selected.id : undefined;
}

export function canClearRegionSelectionOnEscape(event: Pick<KeyboardEvent, 'key' | 'defaultPrevented' | 'isComposing'>,
  context: { editingText: boolean; modal: boolean }, menuOpen: boolean): boolean {
  return event.key === 'Escape' && !event.defaultPrevented && !event.isComposing && !context.editingText && !context.modal && !menuOpen;
}

export function regionLabel(region: CompositionRegion, t: TFunction, pageRole?: StoryPageRole): string {
  if (region.name === 'Author' && region.kind === 'text' && region.role === 'author') return t('rightSidebar.author');
  const match = /^(Image|Text) (\d+)$/.exec(region.name);
  if (match) {
    if (region.kind === 'text' && region.slot === 1) {
      if (pageRole === 'cover') return t('rightSidebar.coverTitle');
      if (pageRole === 'title') return t('studio.titlePage');
      if (pageRole === 'body') return t('layout.caption');
    }
    return t(region.kind === 'image' ? 'layout.imageNumber' : 'layout.textNumber', { number: match[2] });
  }
  return region.name;
}

export function rectStyle(rect: RegionRect): CSSProperties {
  return { left: `${rect.x * 100}%`, top: `${rect.y * 100}%`, width: `${rect.width * 100}%`, height: `${rect.height * 100}%` };
}

const MIN_SIZE = .01;
const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
const snap = (value: number, enabled: boolean) => enabled ? Math.round(value * 200) / 200 : value;

/** Convert pointer displacement into a normalized, in-page region. */
export function dragRegionRect(rect: RegionRect, handle: RegionHandle, dx: number, dy: number, snapping = true): RegionRect {
  if (handle === 'move') return {
    ...rect,
    x: clamp(snap(rect.x + dx, snapping), 0, 1 - rect.width),
    y: clamp(snap(rect.y + dy, snapping), 0, 1 - rect.height),
  };
  let left = rect.x;
  let top = rect.y;
  let right = rect.x + rect.width;
  let bottom = rect.y + rect.height;
  if (handle.endsWith('w')) left = clamp(snap(left + dx, snapping), 0, right - MIN_SIZE);
  else right = clamp(snap(right + dx, snapping), left + MIN_SIZE, 1);
  if (handle.startsWith('n')) top = clamp(snap(top + dy, snapping), 0, bottom - MIN_SIZE);
  else if (handle.startsWith('s')) bottom = clamp(snap(bottom + dy, snapping), top + MIN_SIZE, 1);
  return { x: left, y: top, width: Math.max(MIN_SIZE, right - left), height: Math.max(MIN_SIZE, bottom - top) };
}

export function editRegionRectField(rect: RegionRect, field: keyof RegionRect, value: number): RegionRect {
  const min = field === 'width' || field === 'height' ? MIN_SIZE : 0;
  const max = field === 'x' ? 1 - rect.width : field === 'y' ? 1 - rect.height
    : field === 'width' ? 1 - rect.x : 1 - rect.y;
  return { ...rect, [field]: clamp(value, min, max) };
}

export function sameRegionRect(first: RegionRect, second: RegionRect) {
  return (['x', 'y', 'width', 'height'] as const).every(field => Math.abs(first[field] - second[field]) < .000001);
}

