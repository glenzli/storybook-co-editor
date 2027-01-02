import type { CSSProperties } from 'react';
import type { TFunction } from 'i18next';
import type { PageComposition, PageImageRegion, PageRegionKind, PageTextRegion, RegionRect } from '../../project/model';
import { MIN_PAGE_REGION_SIZE as MIN_SIZE, normalizeTextRotation, regionHorizontalLimits } from '../../project/pageComposition';
import type { StoryPageRole } from '../../story/script';

export type CompositionRegion = ({ kind: 'image' } & PageImageRegion) | ({ kind: 'text' } & PageTextRegion);
export type RegionHandle = 'move' | 'nw' | 'ne' | 'sw' | 'se' | 'w' | 'e';
export type CenterAxis = 'horizontal' | 'vertical';

export function compositionRegions(composition: PageComposition): CompositionRegion[] {
  return [
    ...composition.image_regions.map(region => ({ ...region, kind: 'image' as const })),
    ...composition.text_regions.map(region => ({ ...region, kind: 'text' as const })),
  ];
}

export function regionForCanvasTool(tool: 'layout' | 'image' | 'text' | 'decoration', regions: CompositionRegion[], selectedId: string | null): string | null {
  if (tool === 'decoration') return null;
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

export function rectStyle(rect: RegionRect, rotation = 0): CSSProperties {
  return { left: `${rect.x * 100}%`, top: `${rect.y * 100}%`, width: `${rect.width * 100}%`, height: `${rect.height * 100}%`,
    ...(rotation && { transform: `rotate(${rotation}deg)` }) };
}

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
const snap = (value: number, enabled: boolean) => enabled ? Math.round(value * 200) / 200 : value;

type Point = { x: number; y: number };
type Size = { width: number; height: number };

function rotateOffset(x: number, y: number, degrees: number): Point {
  const radians = degrees * Math.PI / 180;
  const cosine = Math.cos(radians);
  const sine = Math.sin(radians);
  return { x: cosine * x - sine * y, y: sine * x + cosine * y };
}

export function dragRegionRotation(rotation: number, center: Point, start: Point, pointer: Point,
  step: 'free' | 'cardinal' | 'fifteen'): number {
  const x = pointer.x - center.x;
  const y = pointer.y - center.y;
  if (Math.hypot(x, y) < 8) return rotation;
  const delta = Math.atan2(y, x) - Math.atan2(start.y - center.y, start.x - center.x);
  let degrees = rotation + delta * 180 / Math.PI;
  if (step === 'fifteen') degrees = Math.round(degrees / 15) * 15;
  if (step === 'cardinal') {
    const axis = Math.round(degrees / 90) * 90;
    if (Math.abs(axis - degrees) <= 3) degrees = axis;
  }
  return normalizeTextRotation(Math.round(degrees * 10) / 10);
}

/** Work in pixels when rotating a frame on a rectangular page. */
export function rotationHandlePoint(rect: RegionRect, rotation: number, page: Size, scale: number): Point {
  const center = { x: (rect.x + rect.width / 2) * page.width, y: (rect.y + rect.height / 2) * page.height };
  const inset = 10 / scale;
  const offset = rotateOffset(0, -(rect.height * page.height / 2 + 20 / scale), rotation);
  const top = { x: center.x + offset.x, y: center.y + offset.y };
  const fits = top.x >= inset && top.y >= inset && top.x <= page.width - inset && top.y <= page.height - inset;
  const point = fits ? top : { x: center.x - offset.x, y: center.y - offset.y };
  const inside = (position: number, extent: number) => {
    const margin = Math.min(inset, extent / 2);
    return clamp(position, margin, extent - margin) / extent;
  };
  return { x: inside(point.x, page.width), y: inside(point.y, page.height) };
}

export function centerRegionRect(rect: RegionRect, axis: CenterAxis): RegionRect {
  return axis === 'horizontal' ? { ...rect, x: (1 - rect.width) / 2 } : { ...rect, y: (1 - rect.height) / 2 };
}

const GUIDE_RADIUS_PX = 6;
const anchors = [0, .5, 1] as const;

function snapAxis(position: number, extent: number, peers: Array<[number, number]>, threshold: number,
  { min, max } = { min: 0, max: 1 - extent }) {
  let best: { position: number; guide: number } | undefined;
  let distance = threshold;
  for (const [start, length] of [[0, 1], ...peers]) {
    for (const anchor of anchors) {
      const guide = start + length * anchor;
      const aligned = guide - extent * anchor;
      const difference = Math.abs(aligned - position);
      if (aligned < min - 1e-9 || aligned > max + 1e-9 || difference >= distance) continue;
      best = { position: clamp(aligned, min, max), guide };
      distance = difference;
    }
  }
  return best;
}

/** The magnet radius stays constant on screen, even when zoomed in. */
export function snapRegionToGuides(rect: RegionRect, peers: RegionRect[], bounds: { width: number; height: number }, kind: PageRegionKind = 'image') {
  const limits = regionHorizontalLimits(rect.width, kind);
  const horizontal = snapAxis(rect.x, rect.width, peers.map(peer => [peer.x, peer.width]), GUIDE_RADIUS_PX / bounds.width, limits);
  const vertical = snapAxis(rect.y, rect.height, peers.map(peer => [peer.y, peer.height]), GUIDE_RADIUS_PX / bounds.height);
  return {
    rect: { ...rect, x: horizontal?.position ?? clamp(snap(rect.x, true), limits.min, limits.max),
      y: vertical?.position ?? clamp(snap(rect.y, true), 0, 1 - rect.height) },
    guides: { x: horizontal?.guide, y: vertical?.guide },
  };
}

/** Convert pointer displacement into a normalized region with the appropriate page overlap. */
export function dragRegionRect(rect: RegionRect, handle: RegionHandle, dx: number, dy: number, snapping = true,
  kind: PageRegionKind = 'image'): RegionRect {
  const limits = regionHorizontalLimits(rect.width, kind);
  if (handle === 'move') return {
    ...rect,
    x: clamp(snap(rect.x + dx, snapping), limits.min, limits.max),
    y: clamp(snap(rect.y + dy, snapping), 0, 1 - rect.height),
  };
  let left = rect.x;
  let top = rect.y;
  let right = rect.x + rect.width;
  let bottom = rect.y + rect.height;
  if (handle.endsWith('w')) {
    left = clamp(snap(left + dx, snapping), kind === 'text' ? right - 1 : 0, Math.min(right - MIN_SIZE, limits.max));
  } else {
    right = clamp(snap(right + dx, snapping), Math.max(left + MIN_SIZE, MIN_SIZE), kind === 'text' ? left + 1 : 1);
  }
  if (handle.startsWith('n')) top = clamp(snap(top + dy, snapping), 0, bottom - MIN_SIZE);
  else if (handle.startsWith('s')) bottom = clamp(snap(bottom + dy, snapping), top + MIN_SIZE, 1);
  return { x: left, y: top, width: Math.max(MIN_SIZE, right - left), height: Math.max(MIN_SIZE, bottom - top) };
}

export function resizeRotatedRegion(rect: RegionRect, handle: Exclude<RegionHandle, 'move'>, dx: number, dy: number,
  page: Size, rotation: number, snapping: boolean, kind: PageRegionKind = 'image'): RegionRect {
  if (!rotation) return dragRegionRect(rect, handle, dx / page.width, dy / page.height, snapping, kind);
  const local = rotateOffset(dx, dy, -rotation);
  const next = dragRegionRect(rect, handle, local.x / page.width, local.y / page.height, snapping, kind);
  // Transfer the local change in center back into the page. The opposite
  // handle stays put until the unrotated storage rectangle hits the page edge.
  const halfWidth = (next.width - rect.width) / 2;
  const halfHeight = (next.height - rect.height) / 2;
  const shift = rotateOffset((next.x - rect.x + halfWidth) * page.width,
    (next.y - rect.y + halfHeight) * page.height, rotation);
  const limits = regionHorizontalLimits(next.width, kind);
  return { ...next, x: clamp(rect.x - halfWidth + shift.x / page.width, limits.min, limits.max),
    y: clamp(rect.y - halfHeight + shift.y / page.height, 0, 1 - next.height) };
}

export function editRegionRectField(rect: RegionRect, field: keyof RegionRect, value: number, kind: PageRegionKind = 'image'): RegionRect {
  if (field === 'x') {
    const limits = regionHorizontalLimits(rect.width, kind);
    return { ...rect, x: clamp(value, limits.min, limits.max) };
  }
  if (field === 'width' && kind === 'text') return { ...rect, width: clamp(value, Math.max(MIN_SIZE, MIN_SIZE - rect.x), 1) };
  const min = field === 'width' || field === 'height' ? MIN_SIZE : 0;
  const max = field === 'y' ? 1 - rect.height : field === 'width' ? 1 - rect.x : 1 - rect.y;
  return { ...rect, [field]: clamp(value, min, max) };
}

export function sameRegionRect(first: RegionRect, second: RegionRect) {
  return (['x', 'y', 'width', 'height'] as const).every(field => Math.abs(first[field] - second[field]) < .000001);
}

