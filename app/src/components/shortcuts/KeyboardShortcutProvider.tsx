import { createContext, useContext, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react';
import type { ShortcutOverrides } from '../../editor/keyboardShortcuts';
import { ShortcutSettingsStore } from '../../editor/shortcutSettingsStore';

interface KeyboardShortcutContextValue {
  overrides: ShortcutOverrides;
  store: ShortcutSettingsStore;
}

const KeyboardShortcutContext = createContext<KeyboardShortcutContextValue>({
  overrides: {}, store: new ShortcutSettingsStore(),
});

export function KeyboardShortcutProvider({ children }: { children: ReactNode }) {
  const [store] = useState(() => new ShortcutSettingsStore());
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);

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

  const value = useMemo(() => ({ overrides: state.overrides, store }), [state.overrides, store]);
  return <KeyboardShortcutContext.Provider value={value}>{children}</KeyboardShortcutContext.Provider>;
}

// Standalone component previews use the normal bindings as well.
// eslint-disable-next-line react-refresh/only-export-components
export function useKeyboardShortcuts() { return useContext(KeyboardShortcutContext); }
