import { useEffect, useRef, useState, type DragEvent, type MouseEvent, type PointerEvent } from 'react';

interface PanGesture {
  pointerId: number;
  x: number;
  y: number;
  left: number;
  top: number;
  dragging: boolean;
}

export function useScrollPan({ canStart, spaceToPan = false }: {
  canStart?: (target: Element) => boolean;
  spaceToPan?: boolean;
} = {}) {
  const gesture = useRef<PanGesture | null>(null);
  const suppressClick = useRef(false);
  const spaceHeld = useRef(false);
  const spaceUsed = useRef(false);
  const [panning, setPanning] = useState(false);

  useEffect(() => {
    if (!spaceToPan) return;
    const keyDown = (event: KeyboardEvent) => {
      if (event.code !== 'Space' || event.ctrlKey || event.metaKey || event.altKey) return;
      const target = event.target;
      if (target instanceof HTMLElement && (target.isContentEditable || target.closest('input, textarea, select'))) return;
      if (document.querySelector('dialog[open]')) return;
      spaceHeld.current = true;
    };
    const keyUp = (event: KeyboardEvent) => {
      if (event.code !== 'Space') return;
      if (spaceUsed.current) event.preventDefault();
      resetSpace();
    };
    const resetSpace = () => { spaceHeld.current = false; spaceUsed.current = false; };
    window.addEventListener('keydown', keyDown, true);
    window.addEventListener('keyup', keyUp, true);
    window.addEventListener('blur', resetSpace);
    return () => {
      window.removeEventListener('keydown', keyDown, true);
      window.removeEventListener('keyup', keyUp, true);
      window.removeEventListener('blur', resetSpace);
      resetSpace();
    };
  }, [spaceToPan]);

  const start = (event: PointerEvent<HTMLDivElement>) => {
    if (gesture.current || !event.isPrimary || event.pointerType === 'touch' || ![0, 1].includes(event.button)) return;
    suppressClick.current = false;
    const viewport = event.currentTarget;
    if (viewport.scrollWidth <= viewport.clientWidth && viewport.scrollHeight <= viewport.clientHeight) return;
    const exclusive = event.button === 1 || (spaceToPan && spaceHeld.current);
    if (!exclusive && canStart && (!(event.target instanceof Element) || !canStart(event.target))) return;
    if (exclusive) {
      if (spaceHeld.current) spaceUsed.current = true;
      suppressClick.current = true;
      event.preventDefault();
      event.stopPropagation();
    }
    gesture.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY,
      left: viewport.scrollLeft, top: viewport.scrollTop, dragging: false };
  };

  const move = (event: PointerEvent<HTMLDivElement>) => {
    const current = gesture.current;
    if (current?.pointerId !== event.pointerId) return;
    const viewport = event.currentTarget;
    const dx = event.clientX - current.x;
    const dy = event.clientY - current.y;
    if (!current.dragging) {
      if (Math.hypot(dx, dy) < 4) return;
      current.dragging = true;
      suppressClick.current = true;
      viewport.setPointerCapture(event.pointerId);
      setPanning(true);
    }
    event.preventDefault();
    viewport.scrollLeft = current.left - dx;
    viewport.scrollTop = current.top - dy;
  };

  const stop = (event: PointerEvent<HTMLDivElement>) => {
    if (gesture.current?.pointerId !== event.pointerId) return;
    gesture.current = null;
    setPanning(false);
  };

  return { panning, handlers: {
    onPointerDownCapture: start, onPointerMoveCapture: move,
    onPointerUpCapture: stop, onPointerCancel: stop, onLostPointerCapture: stop,
    onPointerLeave: (event: PointerEvent<HTMLDivElement>) => { if (!gesture.current?.dragging) stop(event); },
    onDragStartCapture: (event: DragEvent) => { if (gesture.current) event.preventDefault(); },
    onClickCapture: (event: MouseEvent) => {
      if (!suppressClick.current || event.detail === 0) return;
      suppressClick.current = false;
      event.preventDefault();
      event.stopPropagation();
    },
  } };
}
