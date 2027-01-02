import type { DecorationShape, PageComposition, PageDecoration, ProjectState, RegionRect } from './model';

export const MAX_PAGE_DECORATIONS = 64;
const FULL_PAGE: RegionRect = { x: 0, y: 0, width: 1, height: 1 };

export function newDecoration(content: { shape: DecorationShape } | { source: string }, rect?: RegionRect): PageDecoration {
  return {
    id: `decoration-${crypto.randomUUID()}`,
    rect: rect ?? { x: .36, y: .31, width: .28, height: .22 },
    ...content,
    ...('shape' in content && { color: '#252525', stroke_width: 5 }),
  };
}

/** A returned paint layer can cover the scene independently of the underlying objects. */
export function pagePaintDecoration(source: string, replace: boolean): PageDecoration {
  return { ...newDecoration({ source }, { ...FULL_PAGE }), ...(replace && { replaces_page: true }) };
}

export function replaceDecorationRaster(layer: PageDecoration, source: string): PageDecoration {
  return { ...layer, source,
    ...(!layer.shape && layer.source && !layer.original_source && { original_source: layer.source }) };
}

export function restoreDecorationSource(layer: PageDecoration): PageDecoration {
  if (!layer.original_source && !layer.shape) return layer;
  const restored = { ...layer };
  delete restored.source;
  if (restored.original_source) {
    restored.source = restored.original_source;
    delete restored.original_source;
  }
  return restored;
}

export function visiblePageDecorations<T extends PageDecoration>(decorations: readonly T[] = []): { layers: T[]; replacesArt: boolean } {
  const visible = decorations.filter(layer => !layer.hidden);
  let replacement = -1;
  visible.forEach((layer, index) => { if (layer.replaces_page) replacement = index; });
  return { layers: visible.slice(Math.max(0, replacement)), replacesArt: replacement >= 0 };
}

export function decorationAssetSources(composition: PageComposition): string[] {
  return (composition.decorations ?? []).flatMap(layer => [layer.source, layer.original_source].filter((source): source is string => Boolean(source)));
}

const rectRevision = ({ x, y, width, height }: RegionRect) => [x, y, width, height];
const layerRevision = (layer: PageDecoration) => [layer.id, rectRevision(layer.rect), layer.rotation ?? 0, layer.shape,
  layer.source, layer.original_source, layer.color, layer.stroke_width, Boolean(layer.stroke_variation), Boolean(layer.brush_texture),
  layer.opacity ?? 1, Boolean(layer.hidden), Boolean(layer.replaces_page)];

/** Text, language, page numbers and other pages are outside the Paint edit. */
export function pagePaintRevision(state: ProjectState, composition: PageComposition): string {
  return JSON.stringify([state.canvas_width, state.canvas_height, composition.background_color,
    composition.image_regions.map(region => [region.id, region.source, region.fit, rectRevision(region.rect),
      Object.entries(region.adjustments ?? {}).sort(([a], [b]) => a.localeCompare(b))]),
    (composition.decorations ?? []).map(layerRevision)]);
}

export interface DecorationTarget {
  pageId: string;
  layer?: PageDecoration;
  pageRevision?: string;
}

export function decorationTargetIsCurrent(state: ProjectState, composition: PageComposition, target: DecorationTarget): boolean {
  if (target.layer) {
    const current = composition.decorations?.find(layer => layer.id === target.layer?.id);
    return Boolean(current && JSON.stringify(layerRevision(current)) === JSON.stringify(layerRevision(target.layer)));
  }
  return target.pageRevision !== undefined && pagePaintRevision(state, composition) === target.pageRevision;
}

export function adoptDecorationImage(layers: PageDecoration[], target: DecorationTarget,
  image: { source: string; width: number; height: number }, page: { width: number; height: number }, replace: boolean) {
  if (replace && target.layer) return layers.map(layer => layer.id === target.layer?.id ? replaceDecorationRaster(layer, image.source) : layer);
  if (layers.length >= MAX_PAGE_DECORATIONS) throw new Error('TOO_MANY_DECORATIONS');
  if (target.pageRevision !== undefined) return [...layers, pagePaintDecoration(image.source, replace)];
  const ratio = (image.width / image.height) / (page.width / page.height);
  const width = Math.max(.01, Math.min(.30, .28 * ratio));
  const height = Math.max(.01, Math.min(.28, .30 / ratio));
  const layer = newDecoration({ source: image.source }, target.layer ? { ...target.layer.rect } : { x: .4, y: .36, width, height });
  if (target.layer) {
    layer.rotation = target.layer.rotation;
    layer.opacity = target.layer.opacity;
  }
  return [...layers, layer];
}
