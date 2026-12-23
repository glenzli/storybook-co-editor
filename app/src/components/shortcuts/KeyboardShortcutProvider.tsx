import { createContext, useCallback, useContext, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react';
import type { ShortcutOverrides } from '../../editor/keyboardShortcuts';
import { ShortcutSettingsStore } from '../../editor/shortcutSettingsStore';
import { KeyboardShortcutDialog } from './KeyboardShortcutDialog';

interface KeyboardShortcutContextValue {
  overrides: ShortcutOverrides;
  dialogOpen: boolean;
  openDialog: () => void;
}

const KeyboardShortcutContext = createContext<KeyboardShortcutContextValue>({
  overrides: {}, dialogOpen: false, openDialog: () => {},
});

export function KeyboardShortcutProvider({ children }: { children: ReactNode }) {
  const [store] = useState(() => new ShortcutSettingsStore());
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  const [dialogOpen, setDialogOpen] = useState(false);
  const openDialog = useCallback(() => setDialogOpen(true), []);
  const closeDialog = useCallback(() => setDialogOpen(false), []);

  useEffect(() => {
    const refresh = () => { void store.refresh(); };
    const visibility = () => { if (document.visibilityState === 'visible') refresh(); };
    refresh();
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', visibility);
    const timer = window.setInterval(visibility, 4_000);
    return () => {
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', visibility);
      window.clearInterval(timer);
    };
  }, [store]);

  useEffect(() => {
    if (dialogOpen) void store.refresh();
  }, [dialogOpen, store]);

  const value = useMemo(() => ({ overrides: state.overrides, dialogOpen, openDialog }), [state.overrides, dialogOpen, openDialog]);
  return <KeyboardShortcutContext.Provider value={value}>
    {children}
    {dialogOpen && <KeyboardShortcutDialog state={state} store={store} onClose={closeDialog} />}
  </KeyboardShortcutContext.Provider>;
}

// Standalone component previews use the normal bindings as well.
// eslint-disable-next-line react-refresh/only-export-components
export function useKeyboardShortcuts() { return useContext(KeyboardShortcutContext); }
