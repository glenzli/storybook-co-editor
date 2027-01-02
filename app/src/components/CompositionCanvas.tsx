import { useCallback, useLayoutEffect, useRef, useState, type CSSProperties, type MouseEventHandler, type PointerEvent as ReactPointerEvent } from 'react';
import { ImageIcon, RotateCw, Type } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { isUnmodifiedDeleteKey } from '../editor/keyboardShortcuts';
import type { PageComposition, RegionRect } from '../project/model';
import { normalizeTextRotation } from '../project/pageComposition';
import type { StoryImageLayer, StoryPage } from '../utils/storyPageRenderer';
import { useThumbnail } from '../hooks/useThumbnail';
import { ProImage } from './ProImage';
import { StoryTextOverlay } from './StoryTextOverlay';
import type { CanvasTool } from './CanvasTools';
import { DecorationArtwork, DecorationCanvas, type DecorationSelection } from './DecorationCanvas';
import { visiblePageDecorations } from '../project/decorations';
import { compositionRegions, dragRegionRect, dragRegionRotation, rectStyle, regionLabel, resizeRotatedRegion,
  rotationHandlePoint, sameRegionRect, snapRegionToGuides,
  type CompositionRegion, type RegionHandle } from './canvas-tools/compositionGeometry';
import { automaticTextHeight, effectiveRegionRect, measureStoryRegionRects, storyPageWithTextRect, storyPageWithTextRotation,
  type StoryRegionRects } from './canvas-tools/storyRegionRects';

function RegionThumbnail({ layer }: { layer: StoryImageLayer }) {
  const thumbnail = useThumbnail(layer.source, layer.adjustments, 1, 0, 0, 'transparent');
  return <img src={thumbnail || layer.source} alt="" draggable={false}
    className="block h-full w-full" style={{ objectFit: layer.fit ?? 'contain' }} />;
}

/** Shared image-layer DOM, using the same local crop transform as the artwork rasterizer. */
export function CompositionArtwork({ page, thumbnail = false, emptyRegions = false, checkerboard = false, editingDecorations = false }: {
  page: StoryPage;
  thumbnail?: boolean;
  emptyRegions?: boolean;
  checkerboard?: boolean;
  editingDecorations?: boolean;
}) {
  const { t } = useTranslation();
  const background = page.backgroundColor || '#ffffff';
  const { layers, replacesArt } = visiblePageDecorations(page.decorations);
  return <div data-composition-artwork className="absolute inset-0 overflow-hidden rounded-[inherit]"
    style={{ backgroundColor: background === 'transparent' ? '#ffffff' : background }}>
    {(replacesArt ? [] : page.imageLayers ?? [page.image]).map((layer, index) => {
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
    {!editingDecorations && <DecorationArtwork layers={layers} />}
  </div>;
}

interface CanvasGesture {
  pointer: number;
  element: HTMLButtonElement;
  region: CompositionRegion;
  startRect: RegionRect;
  handle: RegionHandle | 'rotate';
  rotation: number;
  center: { x: number; y: number };
  x: number;
  y: number;
  width: number;
  height: number;
  peers: RegionRect[];
}

type CanvasDraft = { id: string; rect?: RegionRect; rotation?: number; guides?: { x?: number; y?: number } };
const textRotation = (region: CompositionRegion) => region.kind === 'text' ? normalizeTextRotation(region.rotation) : 0;

interface CompositionCanvasProps {
  page: StoryPage;
  composition: PageComposition;
  scale: number;
  tool: CanvasTool | null;
  selectedRegionId: string | null;
  textRegionRects: StoryRegionRects;
  onSelect: (region: CompositionRegion) => void;
  onClearSelection?: () => void;
  onOpenTool: (region: CompositionRegion) => void;
  onRemoveRegion: (region: CompositionRegion) => void;
  onRectCommit: (region: CompositionRegion, rect: RegionRect) => void;
  onRotationCommit: (region: CompositionRegion, rotation: number) => void;
  decorationSelection?: DecorationSelection;
  onContextMenu?: MouseEventHandler<HTMLDivElement>;
  editingPlaceholder?: boolean;
}

export function CompositionCanvas({ page, composition, scale, tool, selectedRegionId, textRegionRects, onSelect, onClearSelection,
  onOpenTool, onRemoveRegion, onRectCommit, onRotationCommit, decorationSelection, onContextMenu, editingPlaceholder = false }: CompositionCanvasProps) {
  const { t } = useTranslation();
  const canvas = useRef<HTMLDivElement>(null);
  const gesture = useRef<CanvasGesture | null>(null);
  const [draft, setDraft] = useState<CanvasDraft | null>(null);
  const legacyPage = !page.imageLayers;
  const editingRegions = tool !== null && tool !== 'decoration';
  const regions = compositionRegions(composition).filter(region => tool === 'layout' || tool === 'text'
    || region.kind === 'image' || region.id === selectedRegionId || page.textLayers.some(layer => layer.text
    && (layer.id === region.id || layer.id === 'main' && region.slot === 1)));
  const selected = regions.find(region => region.id === selectedRegionId);
  const draftRegion = draft && regions.find(region => region.id === draft.id);
  const previewPage = draft && draftRegion?.kind === 'text'
    ? draft.rect ? storyPageWithTextRect(page, draftRegion, draft.rect)
      : storyPageWithTextRotation(page, draftRegion, draft.rotation ?? textRotation(draftRegion))
    : page;
  const previewRects = previewPage !== page && draft?.rect ? measureStoryRegionRects(previewPage) : textRegionRects;
  const rectFor = (region: CompositionRegion) => draft?.rect && draft.id === region.id
    ? (region.kind === 'text' ? previewRects[region.id] ?? draft.rect : draft.rect)
    : effectiveRegionRect(region, textRegionRects);
  const rotationFor = (region: CompositionRegion) => draft?.id === region.id ? draft.rotation ?? textRotation(region) : textRotation(region);
  const styleFor = (region: CompositionRegion) => rectStyle(rectFor(region), rotationFor(region));
  const previewImages = (page.imageLayers ?? composition.image_regions.slice(0, 1).map(region => ({
    ...page.image, id: region.id, rect: region.rect, fit: region.fit,
  }))).map(layer => draft?.rect && draft.id === layer.id ? { ...layer, rect: draft.rect } : layer);
  const start = (event: ReactPointerEvent<HTMLButtonElement>, region: CompositionRegion, handle: CanvasGesture['handle']) => {
    if (event.button !== 0 || gesture.current || !tool) return;
    event.stopPropagation();
    onSelect(region);
    const bounds = canvas.current?.getBoundingClientRect();
    if (!bounds || !bounds.width || !bounds.height) return;
    const startRect = effectiveRegionRect(region, textRegionRects);
    gesture.current = { pointer: event.pointerId, element: event.currentTarget, region, startRect,
      handle, x: event.clientX, y: event.clientY, rotation: textRotation(region),
      center: { x: bounds.left + (startRect.x + startRect.width / 2) * bounds.width,
        y: bounds.top + (startRect.y + startRect.height / 2) * bounds.height },
      width: bounds.width, height: bounds.height,
      peers: regions.filter(peer => peer.id !== region.id && peer.kind === region.kind).map(peer => effectiveRegionRect(peer, textRegionRects)) };
    event.currentTarget.setPointerCapture(event.pointerId);
  };
  const nextPosition = (event: ReactPointerEvent<HTMLButtonElement>, current: CanvasGesture): CanvasDraft => {
    const id = current.region.id;
    if (current.handle === 'rotate') {
      const step = event.altKey ? 'free' : event.shiftKey ? 'fifteen' : 'cardinal';
      return { id, rotation: dragRegionRotation(current.rotation, current.center, current, { x: event.clientX, y: event.clientY }, step) };
    }
    const dx = event.clientX - current.x;
    const dy = event.clientY - current.y;
    if (current.handle !== 'move') {
      return { id, rect: resizeRotatedRegion(current.startRect, current.handle, dx, dy, current, current.rotation, !event.altKey, current.region.kind) };
    }
    const rect = dragRegionRect(current.startRect, 'move', dx / current.width, dy / current.height, false, current.region.kind);
    return event.altKey ? { id, rect } : { id, ...snapRegionToGuides(rect, current.peers, current, current.region.kind) };
  };
  const move = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const current = gesture.current;
    if (current?.pointer !== event.pointerId) return;
    if (Math.hypot(event.clientX - current.x, event.clientY - current.y) >= 2) {
      setDraft(nextPosition(event, current));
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
    const latest = regions.find(region => region.id === current.region.id && region.kind === current.region.kind);
    if (!latest || textRotation(latest) !== current.rotation
        || !sameRegionRect(current.startRect, effectiveRegionRect(latest, textRegionRects))) return;
    const { rect, rotation } = nextPosition(event, current);
    if (rotation !== undefined && rotation !== current.rotation) onRotationCommit(current.region, rotation);
    if (rect && !sameRegionRect(current.startRect, rect)) onRectCommit(current.region, rect);
  };
  const pointerEvents = {
    onPointerMove: move, onPointerUp: end, onPointerCancel: cancel, onLostPointerCapture: cancel,
  };
  const handleScale = Math.max(.05, scale);
  const rotationPoint = selected?.kind === 'text' && tool ? rotationHandlePoint(rectFor(selected), rotationFor(selected), page, handleScale) : undefined;
  const guides = {
    '--composition-outline': `${1.5 / handleScale}px`,
    '--composition-handle': `${10 / handleScale}px`,
    '--composition-rotation-handle': `${20 / handleScale}px`,
    '--composition-label': `${11 / handleScale}px`,
  } as CSSProperties;

  return <div ref={canvas} data-composition-canvas className="absolute inset-0" style={guides} onContextMenu={onContextMenu}>
    <CompositionArtwork page={{ ...page, imageLayers: previewImages, backgroundColor: editingPlaceholder ? '#7b7b7b' : composition.background_color }}
      emptyRegions={editingRegions && (!legacyPage || tool === 'layout')} checkerboard={legacyPage} editingDecorations={Boolean(decorationSelection)} />
    {decorationSelection && <DecorationCanvas layers={page.decorations ?? []} size={page} scale={scale} selection={decorationSelection} />}
    <div className="pointer-events-none absolute inset-0 overflow-hidden rounded-[inherit]">
      {previewPage.textLayers.map(layer => <StoryTextOverlay key={layer.id} layer={layer} pageWidth={page.width} pageHeight={page.height}
        overflowLabel={tool ? t('layout.textOverflow') : undefined} />)}
    </div>
    {draft?.guides?.x !== undefined && <div aria-hidden="true" data-canvas-snap-guide="x"
      className="pointer-events-none absolute inset-y-0 z-20 w-px bg-sky-500"
      style={{ left: `${100 * draft.guides.x}%` }} />}
    {draft?.guides?.y !== undefined && <div aria-hidden="true" data-canvas-snap-guide="y"
      className="pointer-events-none absolute inset-x-0 z-20 h-px bg-sky-500"
      style={{ top: `${100 * draft.guides.y}%` }} />}
    <div className="absolute inset-0" data-composition-hit-area onClick={event => {
      if (event.button === 0 && event.target === event.currentTarget) onClearSelection?.();
    }}>
      {regions.map(region => <button key={region.id} type="button" data-composition-region={region.id} data-region-kind={region.kind}
        className="composition-region-target" style={styleFor(region)}
        title={t('layout.doubleClickToEdit', { name: regionLabel(region, t, page.role) })}
        data-guides={editingRegions} data-selected={Boolean(tool) && selectedRegionId === region.id}
        aria-label={t('layout.openRegionInspector', { name: regionLabel(region, t, page.role) })}
        data-region-height-mode={region.kind === 'text' ? automaticTextHeight(region) ? 'auto' : 'fixed' : undefined}
        aria-pressed={selectedRegionId === region.id} aria-keyshortcuts={tool && selectedRegionId === region.id ? 'Backspace Delete' : undefined}
        onPointerDown={event => start(event, region, 'move')}
        {...pointerEvents} onClick={event => {
          if (event.detail === 0) onOpenTool(region);
          else if (!tool) onSelect(region);
        }} onDoubleClick={() => onOpenTool(region)}
        onKeyDown={event => {
          if (!tool || selectedRegionId !== region.id) return;
          if (isUnmodifiedDeleteKey(event.nativeEvent)) {
            event.preventDefault();
            if (!event.repeat) onRemoveRegion(region);
            return;
          }
          if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return;
          event.preventDefault(); event.stopPropagation();
          const step = event.shiftKey ? .02 : .005;
          const base = effectiveRegionRect(region, textRegionRects);
          const rect = dragRegionRect(base, 'move', event.key === 'ArrowLeft' ? -step : event.key === 'ArrowRight' ? step : 0,
            event.key === 'ArrowUp' ? -step : event.key === 'ArrowDown' ? step : 0, false, region.kind);
          if (!sameRegionRect(base, rect)) onRectCommit(region, rect);
        }}>
        {tool && selectedRegionId === region.id && <span className="composition-region-label">
          {region.kind === 'image' ? <ImageIcon aria-hidden="true" /> : <Type aria-hidden="true" />}
          {regionLabel(region, t, page.role)}
        </span>}
      </button>)}
      {selected && tool && <div className="composition-resize-geometry z-[4]" data-region-kind={selected.kind}
        data-resize-region={selected.id} style={styleFor(selected)}>
        {(automaticTextHeight(selected) ? ['w', 'e'] as const : ['nw', 'ne', 'sw', 'se'] as const).map(handle => <button key={handle} type="button" data-region-handle={handle}
          className={`composition-resize-handle composition-resize-${handle}`} aria-label={t('layout.resizeRegion', { name: regionLabel(selected, t, page.role) })}
          tabIndex={-1} onPointerDown={event => start(event, selected, handle)} {...pointerEvents} />)}
        {selected.kind === 'text' && <span className="composition-rotation-center" data-rotation-center aria-hidden="true" />}
      </div>}
      {rotationPoint && selected && <button type="button" data-region-handle="rotate" data-region-kind="text" className="composition-rotation-handle"
        style={{ left: `${rotationPoint.x * 100}%`, top: `${rotationPoint.y * 100}%` }}
        aria-label={t('layout.rotateRegion', { name: regionLabel(selected, t, page.role) })}
        title={t('layout.rotateHint')} aria-keyshortcuts="ArrowLeft ArrowRight Home"
        onPointerDown={event => start(event, selected, 'rotate')} {...pointerEvents}
        onDoubleClick={() => onRotationCommit(selected, 0)} onKeyDown={event => {
          if (!['ArrowLeft', 'ArrowRight', 'Home'].includes(event.key)) return;
          event.preventDefault();
          event.stopPropagation();
          const delta = (event.shiftKey ? 15 : 1) * (event.key === 'ArrowLeft' ? -1 : 1);
          onRotationCommit(selected, event.key === 'Home' ? 0 : normalizeTextRotation(rotationFor(selected) + delta));
        }}>
        <RotateCw aria-hidden="true" />
        {draft?.rotation !== undefined && <span className="composition-rotation-angle" aria-hidden="true">{draft.rotation}°</span>}
      </button>}
    </div>
  </div>;
}
