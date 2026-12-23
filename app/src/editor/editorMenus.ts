import { createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useState, useSyncExternalStore,
  type RefObject, type SetStateAction } from 'react';

type MenuArea = 'editor' | 'studio';
type MenuOwner = { id: string; area: MenuArea };

/** A window has one active transient menu. Dismissing an old owner cannot affect its successor. */
export class EditorMenuStore {
  private active: { owner: MenuOwner; value: unknown } | null = null;
  private readonly listeners = new Set<() => void>();

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  read<T>(owner: MenuOwner): T | null {
    return this.active?.owner.id === owner.id && this.active.owner.area === owner.area ? this.active.value as T : null;
  }

  hasActive() { return this.active !== null; }

  update<T>(owner: MenuOwner, next: SetStateAction<T | null>) {
    const previous = this.read<T>(owner);
    const value = typeof next === 'function' ? (next as (current: T | null) => T | null)(previous) : next;
    if (Object.is(previous, value)) return;
    this.active = value === null ? null : { owner, value };
    this.notify();
  }

  closeArea(area: MenuArea) {
    if (this.active?.owner.area !== area) return;
    this.active = null;
    this.notify();
  }

  private notify() { this.listeners.forEach(listener => listener()); }
}

export const EditorMenuContext = createContext<EditorMenuStore | null>(null);

/** Isolated previews can use the same component without mounting an entire editor window. */
export function useEditorMenu<T>(area: MenuArea = 'editor') {
  const shared = useContext(EditorMenuContext);
  const [store] = useState(() => shared ?? new EditorMenuStore());
  const id = useId();
  const read = useCallback(() => store.read<T>({ id, area }), [area, id, store]);
  const set = useCallback((next: SetStateAction<T | null>) => store.update<T>({ id, area }, next), [area, id, store]);
  const menu = useSyncExternalStore(store.subscribe, read, () => null);
  useEffect(() => () => set(null), [set]);
  return [menu, set] as const;
}

export function useEditorMenuFlag(area: MenuArea = 'editor') {
  const [menu, setMenu] = useEditorMenu<true>(area);
  const set = useCallback((next: SetStateAction<boolean>) => {
    setMenu(current => (typeof next === 'function' ? next(current === true) : next) ? true : null);
  }, [setMenu]);
  return [menu === true, set] as const;
}

export function useCloseMenuArea(area: MenuArea) {
  const store = useContext(EditorMenuContext);
  return useCallback(() => store?.closeArea(area), [area, store]);
}

/** Observe the initiating pointer or context-menu event before any React handler opens another menu. */
export function useMenuDismissal(open: boolean, root: RefObject<HTMLElement | null>, dismiss: () => void,
  escape: () => void, trigger?: HTMLElement) {
  useLayoutEffect(() => {
    if (!open) return;
    const outside = (event: Event) => {
      if (!(event.target instanceof Node) || (!root.current?.contains(event.target) && !trigger?.contains(event.target))) dismiss();
    };
    const keyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      escape();
    };
    const keyboardClick = (event: MouseEvent) => { if (event.detail === 0) outside(event); };
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('contextmenu', outside, true);
    document.addEventListener('click', keyboardClick, true);
    document.addEventListener('focusin', outside);
    document.addEventListener('keydown', keyDown);
    return () => {
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('contextmenu', outside, true);
      document.removeEventListener('click', keyboardClick, true);
      document.removeEventListener('focusin', outside);
      document.removeEventListener('keydown', keyDown);
    };
  }, [dismiss, escape, open, root, trigger]);
}
