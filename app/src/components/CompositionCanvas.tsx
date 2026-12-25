import { useCallback, useLayoutEffect, useRef, useState, type CSSProperties, type MouseEventHandler, type PointerEvent as ReactPointerEvent } from 'react';
import { ImageIcon, Type } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { PageComposition, RegionRect } from '../project/model';
import type { StoryImageLayer, StoryPage } from '../utils/storyPageRenderer';
import { useThumbnail } from '../hooks/useThumbnail';
import { ProImage } from './ProImage';
import { StoryTextOverlay } from './StoryTextOverlay';
import { compositionRegions, dragRegionRect, rectStyle, regionLabel, sameRegionRect, type CompositionRegion, type RegionHandle } from './canvas-tools/compositionGeometry';
import { automaticTextHeight, effectiveRegionRect, measureStoryRegionRects, storyPageWithTextRect,
  type StoryRegionRects } from './canvas-tools/storyRegionRects';

function RegionThumbnail({ layer }: { layer: StoryImageLayer }) {
  const thumbnail = useThumbnail(layer.source, layer.adjustments, 1, 0, 0, 'transparent');
  return <img src={thumbnail || layer.source} alt="" draggable={false}
    className="block h-full w-full" style={{ objectFit: layer.fit ?? 'contain' }} />;
}

/** Shared image-layer DOM, using the same local crop transform as the artwork rasterizer. */
export function CompositionArtwork({ page, thumbnail = false, emptyRegions = false, checkerboard = false }: {
  page: StoryPage;
  thumbnail?: boolean;
  emptyRegions?: boolean;
  checkerboard?: boolean;
}) {
  const { t } = useTranslation();
  const background = page.backgroundColor || '#ffffff';
  return <div data-composition-artwork className="absolute inset-0 overflow-hidden rounded-[inherit]"
    style={{ backgroundColor: background === 'transparent' ? '#ffffff' : background }}>
    {(page.imageLayers ?? [page.image]).map((layer, index) => {
      const blank = !layer.source || layer.source.startsWith('blank://');
      return <div key={layer.id || index} data-image-region={layer.id}
        className={`absolute overflow-hidden ${checkerboard && !blank && layer.backgroundColor === 'transparent' ? 'composition-transparency' : ''}`}
        style={{ ...rectStyle(layer.rect ?? { x: 0, y: 0, width: 1, height: 1 }), backgroundColor: layer.backgroundColor }}>
        {!blank ? <div className="h-full w-full" style={{ transform: `translate(${layer.offsetX}%, ${layer.offsetY}%) scale(${layer.scale})` }}>
          {thumbnail ? <RegionThumbnail layer={layer} /> : <ProImage src={layer.source}
            adjustments={layer.adjustments} className="block h-full w-full" style={{ objectFit: layer.fit ?? 'contain' }} />}
        </div> : emptyRegions && <div className="composition-empty-image" aria-label={t('layout.emptyImage')}>
          <ImageIcon aria-hidden="true" />
        </div>}
      </div>;
    })}
  </div>;
}

interface CanvasGesture {
  pointer: number;
  element: HTMLButtonElement;
  region: CompositionRegion;
  startRect: RegionRect;
  handle: RegionHandle;
  x: number;
  y: number;
  width: number;
  height: number;
}

interface CompositionCanvasProps {
  page: StoryPage;
  composition: PageComposition;
  scale: number;
  tool: 'layout' | 'image' | 'text' | null;
  selectedRegionId: string | null;
  textRegionRects: StoryRegionRects;
  onSelect: (region: CompositionRegion) => void;
  onClearSelection?: () => void;
  onOpenTool: (region: CompositionRegion) => void;
  onRectCommit: (region: CompositionRegion, rect: RegionRect) => void;
  onContextMenu?: MouseEventHandler<HTMLDivElement>;
  editingPlaceholder?: boolean;
}

export function CompositionCanvas({ page, composition, scale, tool, selectedRegionId, textRegionRects, onSelect, onClearSelection,
  onOpenTool, onRectCommit, onContextMenu, editingPlaceholder = false }: CompositionCanvasProps) {
  const { t } = useTranslation();
  const canvas = useRef<HTMLDivElement>(null);
  const gesture = useRef<CanvasGesture | null>(null);
  const [draft, setDraft] = useState<{ id: string; rect: RegionRect } | null>(null);
  const legacyPage = !page.imageLayers;
  const regions = compositionRegions(composition).filter(region => tool || region.kind === 'image' || page.textLayers.some(layer => layer.text
    && (layer.id === region.id || layer.id === 'main' && region.slot === 1)));
  const selected = regions.find(region => region.id === selectedRegionId);
  const draftRegion = draft && regions.find(region => region.id === draft.id);
  const previewPage = draft && draftRegion?.kind === 'text' ? storyPageWithTextRect(page, draftRegion, draft.rect) : page;
  const previewRects = previewPage === page ? textRegionRects : measureStoryRegionRects(previewPage);
  const rectFor = (region: CompositionRegion) => draft?.id === region.id
    ? (region.kind === 'text' ? previewRects[region.id] ?? draft.rect : draft.rect)
    : effectiveRegionRect(region, textRegionRects);
  const previewImages = (page.imageLayers ?? composition.image_regions.slice(0, 1).map(region => ({
    ...page.image, id: region.id, rect: region.rect, fit: region.fit,
  }))).map(layer => draft && draft.id === layer.id ? { ...layer, rect: draft.rect } : layer);
  const start = (event: ReactPointerEvent<HTMLButtonElement>, region: CompositionRegion, handle: RegionHandle) => {
    if (event.button !== 0 || gesture.current) return;
    event.stopPropagation();
    onSelect(region);
    const bounds = canvas.current?.getBoundingClientRect();
    if (!tool || !bounds || !bounds.width || !bounds.height) return;
    gesture.current = { pointer: event.pointerId, element: event.currentTarget, region, startRect: effectiveRegionRect(region, textRegionRects),
      handle, x: event.clientX, y: event.clientY,
      width: bounds.width, height: bounds.height };
    event.currentTarget.setPointerCapture(event.pointerId);
  };
  const nextRect = (event: ReactPointerEvent<HTMLButtonElement>, current: CanvasGesture) => dragRegionRect(
    current.startRect, current.handle, (event.clientX - current.x) / current.width,
    (event.clientY - current.y) / current.height, !event.altKey,
  );
  const move = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const current = gesture.current;
    if (current?.pointer !== event.pointerId) return;
    if (Math.hypot(event.clientX - current.x, event.clientY - current.y) >= 2) {
      setDraft({ id: current.region.id, rect: nextRect(event, current) });
    } else setDraft(null);
  };
  const cancel = useCallback(() => {
    const current = gesture.current;
    gesture.current = null;
    setDraft(null);
    if (current?.element.hasPointerCapture(current.pointer)) current.element.releasePointerCapture(current.pointer);
  }, []);
  useLayoutEffect(() => {
    if (gesture.current && (!tool || gesture.current.region.id !== selectedRegionId)) cancel();
  }, [cancel, selectedRegionId, tool]);
  const end = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const current = gesture.current;
    if (current?.pointer !== event.pointerId) return;
    cancel();
    if (Math.hypot(event.clientX - current.x, event.clientY - current.y) < 2) return;
    const rect = nextRect(event, current);
    if (sameRegionRect(current.startRect, effectiveRegionRect(current.region, textRegionRects))
        && !sameRegionRect(current.startRect, rect)) onRectCommit(current.region, rect);
  };
  const pointerEvents = {
    onPointerMove: move, onPointerUp: end, onPointerCancel: cancel, onLostPointerCapture: cancel,
  };
  const guides = {
    '--composition-outline': `${1.5 / Math.max(.05, scale)}px`,
    '--composition-handle': `${10 / Math.max(.05, scale)}px`,
    '--composition-label': `${11 / Math.max(.05, scale)}px`,
  } as CSSProperties;

  return <div ref={canvas} data-composition-canvas className="absolute inset-0" style={guides} onContextMenu={onContextMenu}>
    <CompositionArtwork page={{ ...page, imageLayers: previewImages, backgroundColor: editingPlaceholder ? '#7b7b7b' : composition.background_color }}
      emptyRegions={Boolean(tool) && (!legacyPage || tool === 'layout')} checkerboard={legacyPage} />
    <div className="pointer-events-none absolute inset-0 overflow-hidden rounded-[inherit]">
      {previewPage.textLayers.map(layer => <StoryTextOverlay key={layer.id} layer={layer} pageWidth={page.width} pageHeight={page.height}
        overflowLabel={tool ? t('layout.textOverflow') : undefined} />)}
    </div>
    <div className="absolute inset-0" data-composition-hit-area onClick={event => {
      if (event.button === 0 && event.target === event.currentTarget) onClearSelection?.();
    }}>
      {regions.map(region => <button key={region.id} type="button" data-composition-region={region.id} data-region-kind={region.kind}
        className="composition-region-target" style={rectStyle(rectFor(region))}
        title={t('layout.doubleClickToEdit', { name: regionLabel(region, t, page.role) })}
        data-guides={Boolean(tool)} data-selected={Boolean(tool) && selectedRegionId === region.id}
        aria-label={t('layout.openRegionInspector', { name: regionLabel(region, t, page.role) })}
        data-region-height-mode={region.kind === 'text' ? automaticTextHeight(region) ? 'auto' : 'fixed' : undefined}
        aria-pressed={selectedRegionId === region.id} onPointerDown={event => start(event, region, 'move')}
        {...pointerEvents} onClick={event => { if (event.detail === 0) onOpenTool(region); }} onDoubleClick={() => onOpenTool(region)}
        onKeyDown={event => {
          if (!tool || selectedRegionId !== region.id || !['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return;
          event.preventDefault(); event.stopPropagation();
          const step = event.shiftKey ? .02 : .005;
          const base = effectiveRegionRect(region, textRegionRects);
          const rect = dragRegionRect(base, 'move', event.key === 'ArrowLeft' ? -step : event.key === 'ArrowRight' ? step : 0,
            event.key === 'ArrowUp' ? -step : event.key === 'ArrowDown' ? step : 0, false);
          if (!sameRegionRect(base, rect)) onRectCommit(region, rect);
        }}>
        {tool && selectedRegionId === region.id && <span className="composition-region-label">
          {region.kind === 'image' ? <ImageIcon aria-hidden="true" /> : <Type aria-hidden="true" />}
          {regionLabel(region, t, page.role)}
        </span>}
      </button>)}
      {selected && tool && <div className="composition-resize-geometry" data-resize-region={selected.id} style={rectStyle(rectFor(selected))}>
        {(automaticTextHeight(selected) ? ['w', 'e'] as const : ['nw', 'ne', 'sw', 'se'] as const).map(handle => <button key={handle} type="button" data-region-handle={handle}
          className={`composition-resize-handle composition-resize-${handle}`} aria-label={t('layout.resizeRegion', { name: regionLabel(selected, t, page.role) })}
          tabIndex={-1} onPointerDown={event => start(event, selected, handle)} {...pointerEvents} />)}
      </div>}
    </div>
  </div>;
}
