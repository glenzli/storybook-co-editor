import { useEffect, useMemo, useState } from 'react';
import type { PageRegionEdit, RegionRect } from '../../project/model';
import { getStoryTextRegionRects, type StoryPage, type StoryTextLayer } from '../../utils/storyPageRenderer';
import type { CompositionRegion } from './compositionGeometry';

export type StoryRegionRects = Readonly<Record<string, RegionRect>>;
type TextRegion = Extract<CompositionRegion, { kind: 'text' }>;

export function measureStoryRegionRects(page?: StoryPage): StoryRegionRects {
  if (!page || typeof document === 'undefined') return {};
  const context = document.createElement('canvas').getContext('2d');
  return context ? getStoryTextRegionRects(context, page) : {};
}

/** Match the same font lifecycle as StoryTextOverlay. Scale only affects the canvas display. */
export function useStoryRegionRects(page?: StoryPage): StoryRegionRects {
  const [fontRevision, setFontRevision] = useState(0);
  useEffect(() => {
    if (!document.fonts) return;
    let active = true;
    const refresh = () => { if (active) setFontRevision(revision => revision + 1); };
    void document.fonts.ready.then(refresh);
    document.fonts.addEventListener('loadingdone', refresh);
    return () => { active = false; document.fonts.removeEventListener('loadingdone', refresh); };
  }, []);
  return useMemo(() => {
    // Font loading changes measured bounds even when the logical page is unchanged.
    void fontRevision;
    return measureStoryRegionRects(page);
  }, [page, fontRevision]);
}

export function automaticTextHeight(region: CompositionRegion): boolean {
  return region.kind === 'text' && region.auto_height === true;
}

export function effectiveRegionRect(region: CompositionRegion, textRects: StoryRegionRects): RegionRect {
  return automaticTextHeight(region) ? textRects[region.id] ?? region.rect : region.rect;
}

/** Fixing an automatic box freezes its actual geometry in the current edition. */
export function textRegionHeightEdit(region: TextRegion, rect: RegionRect, local: boolean, enabled: boolean): PageRegionEdit {
  return {
    id: region.id, kind: 'text', action: 'update', auto_height: enabled,
    ...(!enabled || region.legacy_layout ? (local ? { language_rect: rect } : { rect }) : {}),
  };
}

/** A geometry edit makes a previously implicit text region explicit. Mirror that layout in the preview. */
export function storyPageWithTextRect(page: StoryPage, region: TextRegion, rect: RegionRect): StoryPage {
  const replace = (layer: StoryTextLayer): StoryTextLayer => {
    const matches = layer.id === region.id || region.legacy_layout && ((layer.id === 'main' && region.slot === 1)
      || (layer.id === 'author' && region.role === 'author'));
    return matches ? { ...layer, id: region.id, rect, autoHeight: Boolean(region.auto_height || region.legacy_layout), offsetX: 0, offsetY: 0 } : layer;
  };
  return { ...page, textLayers: page.textLayers.map(replace), ...(page.hiddenTextLayers && { hiddenTextLayers: page.hiddenTextLayers.map(replace) }) };
}

/** Persist the measured result of an actual geometry change, including any changed wrapping height. */
export function measureEditedRegionRect(page: StoryPage | undefined, region: CompositionRegion, rect: RegionRect): RegionRect {
  if (!page || region.kind !== 'text' || !region.auto_height && !region.legacy_layout) return rect;
  return measureStoryRegionRects(storyPageWithTextRect(page, region, rect))[region.id] ?? rect;
}
