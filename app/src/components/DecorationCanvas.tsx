import { useCallback, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { RotateCw } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { isUnmodifiedDeleteKey } from '../editor/keyboardShortcuts';
import { visiblePageDecorations } from '../project/decorations';
import type { PageDecoration, RegionRect } from '../project/model';
import { normalizeTextRotation } from '../project/pageComposition';
import { decorationBrushSource } from '../decorations/brush';
import { DECORATION_PATHS } from '../decorations/presets';
import { dragRegionRect, dragRegionRotation, rectStyle, resizeRotatedRegion, rotationHandlePoint, sameRegionRect,
  snapRegionToGuides, type RegionHandle } from './canvas-tools/compositionGeometry';

export function DecorationAppearance({ layer }: { layer: PageDecoration }) {
  if (layer.source) return <img src={layer.source} alt="" draggable={false} className="block size-full object-contain" />;
  if (!layer.shape) return null;
  if (layer.stroke_variation || layer.brush_texture) return <img src={decorationBrushSource(layer.shape, layer)} alt="" draggable={false}
    className="block size-full object-fill" />;
  return <svg width="100%" height="100%" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
    <path d={DECORATION_PATHS[layer.shape]} fill="none" stroke={layer.color ?? '#252525'}
      strokeLinecap="round" strokeLinejoin="round" strokeWidth={layer.stroke_width ?? 5} />
  </svg>;
}

export function DecorationArtwork({ layers }: { layers: readonly PageDecoration[] }) {
  return layers.map(layer => <div key={layer.id} className="pointer-events-none absolute"
    data-decoration-layer={layer.id} style={{ ...rectStyle(layer.rect, normalizeTextRotation(layer.rotation)), opacity: layer.opacity }}>
    <DecorationAppearance layer={layer} />
  </div>);
}

export interface DecorationSelection {
  id: string | null;
  select: (id: string) => void;
  commit: (layer: PageDecoration, changes: Pick<Partial<PageDecoration>, 'rect' | 'rotation'>) => void;
  remove: (id: string) => void;
}

interface Gesture {
  pointer: number;
  element: HTMLButtonElement;
  layer: PageDecoration;
  handle: RegionHandle | 'rotate';
  x: number;
  y: number;
  width: number;
  height: number;
  center: { x: number; y: number };
}

export function DecorationCanvas({ layers, selection, size, scale }: {
  layers: readonly PageDecoration[];
  selection: DecorationSelection;
  size: { width: number; height: number };
  scale: number;
}) {
  const { t } = useTranslation();
  const canvas = useRef<HTMLDivElement>(null);
  const gesture = useRef<Gesture | null>(null);
  const [draft, setDraft] = useState<{ id: string; rect?: RegionRect; rotation?: number } | null>(null);
  const preview = layers.map(layer => draft?.id === layer.id ? { ...layer, ...draft } : layer);
  const visible = visiblePageDecorations(preview).layers;
  const selected = preview.find(layer => layer.id === selection.id);
  const rotation = normalizeTextRotation(selected?.rotation);

  const start = (event: ReactPointerEvent<HTMLButtonElement>, layer: PageDecoration, handle: Gesture['handle']) => {
    if (event.button !== 0 || gesture.current) return;
    event.stopPropagation();
    selection.select(layer.id);
    const bounds = canvas.current?.getBoundingClientRect();
    if (!bounds?.width || !bounds.height || layer.replaces_page) return;
    gesture.current = { pointer: event.pointerId, element: event.currentTarget, layer, handle, x: event.clientX, y: event.clientY,
      width: bounds.width, height: bounds.height, center: {
        x: bounds.left + (layer.rect.x + layer.rect.width / 2) * bounds.width,
        y: bounds.top + (layer.rect.y + layer.rect.height / 2) * bounds.height,
      } };
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const changes = (event: ReactPointerEvent<HTMLButtonElement>, current: Gesture) => {
    const original = normalizeTextRotation(current.layer.rotation);
    if (current.handle === 'rotate') return { rotation: dragRegionRotation(original, current.center, current,
      { x: event.clientX, y: event.clientY }, event.altKey ? 'free' : event.shiftKey ? 'fifteen' : 'cardinal') };
    const dx = event.clientX - current.x;
    const dy = event.clientY - current.y;
    if (current.handle !== 'move') return { rect: resizeRotatedRegion(current.layer.rect, current.handle, dx, dy, current, original, !event.altKey) };
    const rect = dragRegionRect(current.layer.rect, 'move', dx / current.width, dy / current.height, false);
    return { rect: event.altKey ? rect : snapRegionToGuides(rect, visible.filter(layer => layer.id !== current.layer.id).map(layer => layer.rect), current).rect };
  };

  const cancel = useCallback(() => {
    const current = gesture.current;
    gesture.current = null;
    setDraft(null);
    if (current?.element.hasPointerCapture(current.pointer)) current.element.releasePointerCapture(current.pointer);
  }, []);
  useLayoutEffect(() => {
    if (gesture.current && gesture.current.layer.id !== selection.id) cancel();
  }, [cancel, selection.id]);
  const events = {
    onPointerMove: (event: ReactPointerEvent<HTMLButtonElement>) => {
      const current = gesture.current;
      if (current?.pointer === event.pointerId && Math.hypot(event.clientX - current.x, event.clientY - current.y) >= 2) {
        setDraft({ id: current.layer.id, ...changes(event, current) });
      }
    },
    onPointerUp: (event: ReactPointerEvent<HTMLButtonElement>) => {
      const current = gesture.current;
      if (current?.pointer !== event.pointerId) return;
      cancel();
      if (Math.hypot(event.clientX - current.x, event.clientY - current.y) < 2) return;
      const next = changes(event, current);
      if (next.rect && !sameRegionRect(next.rect, current.layer.rect)
          || next.rotation !== undefined && next.rotation !== normalizeTextRotation(current.layer.rotation)) {
        selection.commit(current.layer, next);
      }
    },
    onPointerCancel: cancel, onLostPointerCapture: cancel,
  };
  const point = selected && !selected.replaces_page ? rotationHandlePoint(selected.rect, rotation, size, Math.max(.05, scale)) : undefined;
  const hitLayers = visible.filter(layer => !layer.replaces_page && layer.opacity !== 0);
  return <div ref={canvas} className="pointer-events-none absolute inset-0" data-decoration-canvas>
    <div className="pointer-events-none absolute inset-0 overflow-hidden">
      <DecorationArtwork layers={visible} />
    </div>
    {hitLayers.map(layer => <button key={layer.id} type="button" data-decoration-target={layer.id} data-region-kind="decoration"
      className={`composition-region-target decoration-target z-[2]${layer.source ? ' pointer-events-auto' : ''}`}
      style={rectStyle(layer.rect, normalizeTextRotation(layer.rotation))}
      aria-pressed={selection.id === layer.id} data-selected={selection.id === layer.id} data-guides={selection.id === layer.id}
      aria-label={t(layer.shape && !layer.source ? `decoration.${layer.shape}` : 'decoration.bitmap')}
      onClick={event => { if (event.detail === 0) selection.select(layer.id); }}
      onPointerDown={event => start(event, layer, 'move')} {...events}
      onKeyDown={event => {
        if (selection.id !== layer.id || !isUnmodifiedDeleteKey(event.nativeEvent)) return;
        event.preventDefault();
        if (!event.repeat) selection.remove(layer.id);
      }}>
      {layer.shape && !layer.source && <svg width="100%" height="100%" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
        <path d={DECORATION_PATHS[layer.shape]} fill="none" stroke="transparent" pointerEvents="stroke"
          strokeWidth={Math.max(12, layer.stroke_width ?? 5)} strokeLinecap="round" strokeLinejoin="round" />
      </svg>}
    </button>)}
    {selected && point && <>
      <div className="composition-resize-geometry z-[4]" data-region-kind="decoration" style={rectStyle(selected.rect, rotation)}>
        <span className="composition-rotation-center" aria-hidden="true" />
        {(['nw', 'ne', 'sw', 'se'] as const).map(handle => <button key={handle} type="button" data-region-handle={handle}
          className={`composition-resize-handle composition-resize-${handle}`}
          aria-label={t('layout.resizeRegion', { name: t('decoration.title') })} tabIndex={-1}
          onPointerDown={event => start(event, selected, handle)} {...events} />)}
      </div>
      <button type="button" data-region-handle="rotate-decoration" data-region-kind="decoration"
        className="composition-rotation-handle pointer-events-auto"
        style={{ left: `${point.x * 100}%`, top: `${point.y * 100}%` }} title={t('layout.rotateHint')}
        aria-label={t('layout.rotateRegion', { name: t('decoration.title') })} onDoubleClick={() => selection.commit(selected, { rotation: 0 })}
        onPointerDown={event => start(event, selected, 'rotate')} {...events}><RotateCw aria-hidden="true" /></button>
    </>}
  </div>;
}
