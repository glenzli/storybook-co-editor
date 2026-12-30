import { Info, Keyboard, Palette, Sparkles, X } from 'lucide-react';
import { createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { canDispatchAppShortcut, readShortcutDispatchContext, shortcutActionForEvent } from '../../editor/keyboardShortcuts';
import { AiIntegrationSettings } from '../ai/AiIntegrationSettings';
import type { useAiSettings } from '../ai/aiSettings';
import { useKeyboardShortcuts } from '../shortcuts/KeyboardShortcutProvider';
import { KeyboardShortcutSettings } from '../shortcuts/KeyboardShortcutSettings';
import type { useStudioModels } from '../studio/studioModels';
import { AppearanceSettings } from './AppearanceSettings';
import { useAppearancePreferences } from './appearancePreferences';
import { LicenseNotices } from './LicenseNotices';

const CATEGORIES = [
  { id: 'appearance', Icon: Palette },
  { id: 'ai', Icon: Sparkles },
  { id: 'shortcuts', Icon: Keyboard },
  { id: 'about', Icon: Info },
] as const;

type Category = (typeof CATEGORIES)[number]['id'];
type Services = { ai: ReturnType<typeof useAiSettings>; models: ReturnType<typeof useStudioModels> };

const AppSettingsContext = createContext<{ isOpen: boolean; openSettings: (category?: Category) => void }>({
  isOpen: false, openSettings: () => {},
});

function AppSettingsDialog({ category, setCategory, onClose, appearance, ai, models }: Services & {
  category: Category;
  setCategory: (category: Category) => void;
  onClose: () => void;
  appearance: ReturnType<typeof useAppearancePreferences>;
}) {
  const { t } = useTranslation();
  const id = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const pane = useRef<HTMLDivElement>(null);
  const { store } = useKeyboardShortcuts();
  const shortcutState = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);

  useLayoutEffect(() => {
    const settingsDialog = dialog.current;
    if (settingsDialog && !settingsDialog.open) {
      settingsDialog.showModal();
      const initialFocus = settingsDialog.querySelector<HTMLElement>('[data-shortcut-search]')
        ?? settingsDialog.querySelector<HTMLElement>('[role=tab][aria-selected=true]');
      initialFocus?.focus();
    }
  }, []);

  useLayoutEffect(() => {
    if (pane.current) pane.current.scrollTop = 0;
  }, [category]);

  const navigateCategories = (event: KeyboardEvent<HTMLDivElement>) => {
    if (shortcutState.saving) return;
    const index = CATEGORIES.findIndex(item => item.id === category);
    const last = CATEGORIES.length - 1;
    let next: number;
    switch (event.key) {
      case 'ArrowUp': next = index === 0 ? last : index - 1; break;
      case 'ArrowDown': next = index === last ? 0 : index + 1; break;
      case 'Home': next = 0; break;
      case 'End': next = last; break;
      default: return;
    }
    event.preventDefault();
    const nextCategory = CATEGORIES[next].id;
    setCategory(nextCategory);
    event.currentTarget.querySelector<HTMLButtonElement>(`[data-app-settings-category="${nextCategory}"]`)?.focus();
  };

  const renderCategory = () => {
    switch (category) {
      case 'appearance': return <AppearanceSettings {...appearance} />;
      case 'ai': return <AiIntegrationSettings settings={ai.settings} models={models} onAiEnabledChange={ai.setEnabled}
        onAgyEnabledChange={ai.setAgyEnabled} onPolishModelChange={ai.setPolishModel} />;
      case 'shortcuts': return <KeyboardShortcutSettings state={shortcutState} store={store} />;
      case 'about': return <LicenseNotices />;
    }
  };

  return <dialog ref={dialog} data-app-settings aria-labelledby={`${id}-title`}
    onCancel={event => { if (shortcutState.saving) event.preventDefault(); }}
    onClose={event => { if (event.target === event.currentTarget) onClose(); }}
    className="m-auto h-[min(600px,calc(100dvh-2rem))] w-[calc(100%-2rem)] max-w-[820px] overflow-hidden rounded-xl border border-border bg-card p-0 text-foreground shadow-2xl backdrop:bg-black/45">
    <div className="flex h-full flex-col">
      <header className="flex h-14 shrink-0 items-center justify-between gap-3 border-b border-border px-4 sm:px-5">
        <h2 id={`${id}-title`} className="text-base font-semibold">{t('appSettings.title')}</h2>
        <button type="button" data-app-settings-close disabled={shortcutState.saving} onClick={() => dialog.current?.close()}
          title={t('common.close')} aria-label={t('common.close')}
          className="grid size-8 shrink-0 place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary disabled:opacity-40">
          <X size={17} aria-hidden="true" />
        </button>
      </header>

      <div className="grid min-h-0 flex-1 grid-cols-[6.5rem_minmax(0,1fr)] min-[550px]:grid-cols-[9rem_minmax(0,1fr)] min-[720px]:grid-cols-[10rem_minmax(0,1fr)]">
        <div role="tablist" aria-orientation="vertical" aria-label={t('appSettings.categories')} onKeyDown={navigateCategories}
          className="flex min-h-0 flex-col gap-0.5 overflow-auto border-r border-border bg-muted/45 px-1.5 py-3 min-[550px]:px-2.5">
          {CATEGORIES.map(({ id: item, Icon }) => <button key={item} type="button" role="tab"
            id={`${id}-${item}-tab`} aria-controls={`${id}-${item}-panel`} data-app-settings-category={item}
            aria-selected={item === category} tabIndex={item === category ? 0 : -1}
            disabled={shortcutState.saving && item !== category} onClick={() => setCategory(item)}
            className={`flex min-h-9 min-w-0 shrink-0 items-center gap-1.5 rounded-md px-1.5 py-1 text-left text-xs font-medium leading-tight focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary min-[550px]:gap-2 min-[550px]:px-2.5 ${item === category ? 'bg-primary/10 text-primary' : 'text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-50'}`}>
            <Icon size={15} className="shrink-0" aria-hidden="true" />
            <span className="min-w-0 break-words">{t(`appSettings.sections.${item}`)}</span>
          </button>)}
        </div>

        <div ref={pane} className="min-w-0 overflow-y-auto bg-background">
          {CATEGORIES.map(({ id: item }) => <section key={item} role="tabpanel" id={`${id}-${item}-panel`}
            aria-labelledby={`${id}-${item}-tab`} hidden={item !== category} tabIndex={0}
            className="px-4 pb-5 pt-4 focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary min-[550px]:px-6 min-[550px]:pt-5">
            {item === category && <>
              <h3 className="mb-4 text-lg font-semibold tracking-tight">{t(`appSettings.sections.${item}`)}</h3>
              {renderCategory()}
            </>}
          </section>)}
        </div>
      </div>
    </div>
  </dialog>;
}

export function AppSettingsProvider({ ai, models, children }: Services & { children: ReactNode }) {
  const appearance = useAppearancePreferences();
  const { overrides } = useKeyboardShortcuts();
  const [isOpen, setIsOpen] = useState(false);
  const [category, setCategory] = useState<Category>('appearance');
  const openSettings = useCallback((nextCategory?: Category) => {
    if (nextCategory) setCategory(nextCategory);
    setIsOpen(true);
  }, []);
  useEffect(() => {
    const keydown = (event: globalThis.KeyboardEvent) => {
      const action = shortcutActionForEvent(overrides, event);
      if ((action !== 'openSettings' && action !== 'openShortcuts')
        || !canDispatchAppShortcut(action, readShortcutDispatchContext(event), event)) return;
      event.preventDefault();
      if (!event.repeat) openSettings(action === 'openShortcuts' ? 'shortcuts' : undefined);
    };
    window.addEventListener('keydown', keydown);
    return () => window.removeEventListener('keydown', keydown);
  }, [openSettings, overrides]);
  const value = useMemo(() => ({ isOpen, openSettings }), [isOpen, openSettings]);

  return <AppSettingsContext.Provider value={value}>
    {children}
    {isOpen && <AppSettingsDialog category={category} setCategory={setCategory} onClose={() => setIsOpen(false)}
      appearance={appearance} ai={ai} models={models} />}
  </AppSettingsContext.Provider>;
}

// Standalone editor previews do not need to open the application settings.
// eslint-disable-next-line react-refresh/only-export-components
export function useAppSettings() { return useContext(AppSettingsContext); }
