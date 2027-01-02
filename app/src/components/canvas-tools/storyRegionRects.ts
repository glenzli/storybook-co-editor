import { useEffect, useMemo, useState } from 'react';
import { getProjectLanguage, getProjectLanguageTags } from '../../project/languages';
import type { CaptionStyleSpan, PageRegionEdit, ProjectState, RegionRect } from '../../project/model';
import { canMakeLegacyTextGeometryAutomatic, regionTextKey } from '../../project/pageComposition';
import { getStoryTextRegionRects, type StoryPage, type StoryTextLayer } from '../../utils/storyPageRenderer';
import type { CompositionRegion } from './compositionGeometry';

export type StoryRegionRects = Readonly<Record<string, RegionRect>>;
type TextRegion = Extract<CompositionRegion, { kind: 'text' }>;

export function measureStoryRegionRects(page?: StoryPage): StoryRegionRects {
  if (!page || typeof document === 'undefined') return {};
  const context = document.createElement('canvas').getContext('2d');
  return context ? getStoryTextRegionRects(context, page) : {};
}

export function measureNewCaptionHeight(page: StoryPage | undefined, id: string, text: string, rect: RegionRect,
  spans?: CaptionStyleSpan[]): number | undefined {
  if (!page) return;
  const source = [...(page.hiddenTextLayers ?? page.textLayers), ...(page.emptyLegacyTextLayers ?? [])]
    .find(layer => layer.id === id || layer.id === 'main' && id === 'text-1');
  if (!source) return;
  return measureStoryRegionRects({
    ...page, hiddenTextLayers: undefined, emptyLegacyTextLayers: undefined,
    textLayers: [{ ...source, id, text, spans, rect: { ...rect, y: 0, height: 1 }, autoHeight: true }],
  })[id]?.height;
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
  return region.kind === 'text' && (region.auto_height === true || region.legacy_layout === true);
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

function updateStoryTextRegion(page: StoryPage, region: TextRegion, update: (layer: StoryTextLayer) => StoryTextLayer): StoryPage {
  const replace = (layer: StoryTextLayer) => {
    const matches = layer.id === region.id || region.legacy_layout && ((layer.id === 'main' && region.slot === 1)
      || (layer.id === 'author' && region.role === 'author'));
    return matches ? update(layer) : layer;
  };
  return {
    ...page,
    textLayers: page.textLayers.map(replace),
    ...(page.hiddenTextLayers && { hiddenTextLayers: page.hiddenTextLayers.map(replace) }),
    ...(page.emptyLegacyTextLayers && { emptyLegacyTextLayers: page.emptyLegacyTextLayers.map(replace) }),
  };
}

/** A geometry edit makes a previously implicit text region explicit. Mirror that layout in the preview. */
export function storyPageWithTextRect(page: StoryPage, region: TextRegion, rect: RegionRect): StoryPage {
  return updateStoryTextRegion(page, region, layer => ({ ...layer, id: region.id, rect, offsetX: 0, offsetY: 0,
    autoHeight: region.legacy_layout ? !layer.legacyFixedFrame : region.auto_height === true }));
}

export function storyPageWithTextRotation(page: StoryPage, region: TextRegion, rotation: number): StoryPage {
  return updateStoryTextRegion(page, region, layer => ({ ...layer, rotation }));
}

/** Persist the measured result of an actual geometry change, including any changed wrapping height. */
export function measureEditedRegionRect(page: StoryPage | undefined, region: CompositionRegion, rect: RegionRect): RegionRect {
  if (!page || region.kind !== 'text' || !automaticTextHeight(region)) return rect;
  return measureStoryRegionRects(storyPageWithTextRect(page, region, rect))[region.id] ?? rect;
}

/** Commit the same measured frame from numeric controls and canvas gestures. */
export function regionGeometryEdit(state: ProjectState, pageId: string, language: string, page: StoryPage | undefined,
  region: CompositionRegion, rect: RegionRect, scope?: 'language' | 'shared'): PageRegionEdit {
  const measured = measureEditedRegionRect(page, region, rect);
  if (region.kind === 'image') return { id: region.id, kind: 'image', action: 'update', rect: measured };
  const existingLocal = getProjectLanguage(state, language).region_text_overrides?.[regionTextKey(pageId, region.id)]?.rect;
  const local = scope ? scope === 'language' : Boolean(existingLocal || region.legacy_layout && getProjectLanguageTags(state).length > 1);
  return {
    id: region.id, kind: 'text', action: 'update',
    ...(local ? { language_rect: measured } : { rect: measured }),
    ...(region.legacy_layout && { auto_height: canMakeLegacyTextGeometryAutomatic(state, pageId, region.id) }),
  };
}
