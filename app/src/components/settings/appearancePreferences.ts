import { useEffect, useLayoutEffect, useState } from 'react';

export const APP_PALETTES = ['monochrome', 'ocean', 'moss', 'violet', 'terracotta'] as const;
export const APP_COLOR_MODES = ['system', 'light', 'dark'] as const;

type AppPalette = (typeof APP_PALETTES)[number];
type AppColorMode = (typeof APP_COLOR_MODES)[number];

const PALETTE_KEY = 'storybook-co-editor.palette';
const COLOR_MODE_KEY = 'storybook-co-editor.color-mode';
const SYSTEM_DARK = '(prefers-color-scheme: dark)';

function readChoice<T extends string>(key: string, options: readonly [T, ...T[]]): T {
  const saved = typeof window === 'undefined' ? null : window.localStorage.getItem(key);
  return options.find(option => option === saved) ?? options[0];
}

export function useAppearancePreferences() {
  const [palette, setPaletteValue] = useState(() => readChoice(PALETTE_KEY, APP_PALETTES));
  const [colorMode, setColorModeValue] = useState(() => readChoice(COLOR_MODE_KEY, APP_COLOR_MODES));
  const [systemDark, setSystemDark] = useState(() => typeof window !== 'undefined' && window.matchMedia(SYSTEM_DARK).matches);
  const dark = colorMode === 'dark' || (colorMode === 'system' && systemDark);

  useLayoutEffect(() => {
    const root = document.documentElement;
    root.dataset.uiPalette = palette;
    root.classList.toggle('dark', dark);
  }, [palette, dark]);

  useEffect(() => {
    const query = window.matchMedia(SYSTEM_DARK);
    const refreshSystemMode = () => setSystemDark(query.matches);
    const syncStoredAppearance = (event: StorageEvent) => {
      if (event.storageArea !== window.localStorage) return;
      if (event.key === null || event.key === PALETTE_KEY) setPaletteValue(readChoice(PALETTE_KEY, APP_PALETTES));
      if (event.key === null || event.key === COLOR_MODE_KEY) setColorModeValue(readChoice(COLOR_MODE_KEY, APP_COLOR_MODES));
    };
    refreshSystemMode();
    query.addEventListener('change', refreshSystemMode);
    window.addEventListener('storage', syncStoredAppearance);
    return () => {
      query.removeEventListener('change', refreshSystemMode);
      window.removeEventListener('storage', syncStoredAppearance);
    };
  }, []);

  const setPalette = (value: AppPalette) => {
    window.localStorage.setItem(PALETTE_KEY, value);
    setPaletteValue(value);
  };
  const setColorMode = (value: AppColorMode) => {
    window.localStorage.setItem(COLOR_MODE_KEY, value);
    setColorModeValue(value);
  };

  return { palette, colorMode, setPalette, setColorMode };
}
