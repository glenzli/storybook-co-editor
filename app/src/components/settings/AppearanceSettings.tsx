import { Check, Monitor, Moon, Sun } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { APP_LANGUAGES, getAppLanguage, setAppLanguage, type AppLanguage } from '../../i18n';
import { APP_COLOR_MODES, APP_PALETTES, type useAppearancePreferences } from './appearancePreferences';

const MODE_ICON = { system: Monitor, light: Sun, dark: Moon };

export function AppearanceSettings({ colorMode, palette, setColorMode, setPalette }: ReturnType<typeof useAppearancePreferences>) {
  const { t } = useTranslation();
  return <div className="divide-y divide-border" data-appearance-settings>
    <fieldset className="min-w-0 pb-5">
      <legend className="mb-2 text-sm font-medium">{t('appSettings.colorMode')}</legend>
      <div className="grid grid-cols-3 gap-1 rounded-lg border border-border bg-muted/55 p-1">
        {APP_COLOR_MODES.map(mode => {
          const Icon = MODE_ICON[mode];
          return <label key={mode} className="group cursor-pointer">
            <input type="radio" name="app-color-mode" value={mode} checked={mode === colorMode}
              onChange={() => setColorMode(mode)} className="peer sr-only" />
            <span className="flex min-h-8 min-w-0 items-center justify-center gap-1.5 rounded-md px-1 text-xs text-muted-foreground group-hover:text-foreground peer-checked:bg-card peer-checked:font-medium peer-checked:text-primary peer-checked:shadow-sm peer-focus-visible:ring-2 peer-focus-visible:ring-primary">
              <Icon size={14} aria-hidden="true" className="hidden shrink-0 min-[420px]:block" />
              {t(`appSettings.colorModes.${mode}`)}
            </span>
          </label>;
        })}
      </div>
    </fieldset>

    <div className="py-5">
      <fieldset className="min-w-0">
        <legend className="mb-2 text-sm font-medium">{t('appSettings.palette')}</legend>
        <div className="grid grid-cols-2 gap-2 min-[720px]:grid-cols-5">
          {APP_PALETTES.map(option => <label key={option} className="group flex min-w-0 cursor-pointer flex-col">
            <input type="radio" name="app-palette" value={option} checked={palette === option}
              onChange={() => setPalette(option)} className="peer sr-only" />
            <span className="flex h-full flex-col items-stretch gap-1.5 rounded-lg border border-border p-1.5 text-center text-xs transition-colors group-hover:bg-muted/40 peer-checked:border-primary peer-checked:bg-muted/35 peer-checked:font-medium peer-focus-visible:ring-2 peer-focus-visible:ring-primary">
              <span data-ui-palette={option} className="app-palette-preview relative block h-7 overflow-hidden rounded border" aria-hidden="true">
                <span className="app-palette-preview-accent absolute inset-y-0 left-0 w-1/4" />
                {palette === option && <Check size={14} className="app-palette-preview-check absolute right-1 top-1/2 -translate-y-1/2" />}
              </span>
              <span className="break-words">{t(`appSettings.palettes.${option}`)}</span>
            </span>
          </label>)}
        </div>
      </fieldset>
    </div>

    <label className="flex flex-wrap items-center justify-between gap-2 py-5">
      <span className="text-sm font-medium">{t('appSettings.interfaceLanguage')}</span>
      <select data-app-interface-language value={getAppLanguage()}
        onChange={event => { void setAppLanguage(event.target.value as AppLanguage); }}
        className="h-9 rounded-md border border-border bg-card px-3 text-sm outline-none focus-visible:ring-2 focus-visible:ring-primary">
        {APP_LANGUAGES.map(language => <option key={language} value={language}>{t(language === 'zh-CN' ? 'common.chinese' : 'common.english')}</option>)}
      </select>
    </label>
  </div>;
}
