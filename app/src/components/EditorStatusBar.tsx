import { ChevronDown, Info, ZoomIn } from 'lucide-react';
import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { version } from '../../package.json';
import { shortcutAria, shortcutTitle } from '../editor/keyboardShortcuts';
import { normalizeProjectLanguageTag } from '../project/languages';
import { useKeyboardShortcuts } from './shortcuts/KeyboardShortcutProvider';

interface EditionControl {
  languages: readonly string[];
  language: string;
  onChange: (language: string) => void;
}

interface EditorStatusBarProps {
  image: { width: number; height: number; sizeMB?: string } | null;
  edition?: EditionControl;
  zoom?: { scale: number; minPercent: number; maxPercent: number; onChange: (scale: number) => void; onFit: () => void };
}

function EditionPicker({ languages, language, onChange }: EditionControl) {
  const { t, i18n } = useTranslation();
  const locale = i18n.resolvedLanguage ?? 'en';
  const displayNames = useMemo(() => typeof Intl.DisplayNames === 'function'
    ? new Intl.DisplayNames([locale], { type: 'language' }) : null, [locale]);
  const editionLabel = (tag: string) => {
    const normalized = normalizeProjectLanguageTag(tag);
    const name = normalized ? displayNames?.of(normalized) : undefined;
    return name && name !== tag ? `${name} · ${tag}` : tag;
  };

  if (languages.length <= 1) return <span className="max-w-[6rem] shrink-0 truncate" title={editionLabel(language)}>{language}</span>;

  const label = t('contentLanguage.quickSwitch');
  return <label title={`${label} · ${editionLabel(language)}`}
    className="relative inline-flex h-6 shrink-0 items-center gap-1 rounded-md border border-border bg-muted/40 px-1.5 font-medium text-foreground hover:bg-muted focus-within:ring-2 focus-within:ring-primary">
    <span aria-hidden="true" className="max-w-[6rem] truncate">{language}</span>
    <ChevronDown size={12} aria-hidden="true" className="shrink-0 text-muted-foreground" />
    <select data-status-content-language aria-label={label} value={language} onChange={event => onChange(event.target.value)}
      className="absolute inset-0 h-full w-full cursor-pointer opacity-0">
      {languages.map(tag => <option key={tag} value={tag}>{editionLabel(tag)}</option>)}
    </select>
  </label>;
}

export function EditorStatusBar({ image, edition, zoom }: EditorStatusBarProps) {
  const { t } = useTranslation();
  const { overrides: shortcuts } = useKeyboardShortcuts();
  return <footer data-editor-status-bar
    className="relative z-20 flex h-10 shrink-0 items-center justify-between gap-2 border-t border-border bg-card px-3 text-xs sm:px-4">
    <div className="flex min-w-0 items-center gap-2 text-muted-foreground sm:gap-4">
      {image ? <>
        <span className="hidden shrink-0 items-center gap-1 whitespace-nowrap sm:flex"><Info size={14} aria-hidden="true" /> {image.width} × {image.height}</span>
        {image.sizeMB && <span className="hidden shrink-0 whitespace-nowrap md:inline">{image.sizeMB}</span>}
      </> : <span className="hidden shrink-0 sm:inline">{t('editor.ready')}</span>}
      {edition && <EditionPicker {...edition} />}
      {zoom && <div className="flex min-w-0 items-center gap-1.5 border-s border-border ps-2 sm:ms-4 sm:gap-2 sm:ps-4">
        <ZoomIn size={14} aria-hidden="true" className="hidden shrink-0 sm:block" />
        <input type="range" min={zoom.minPercent} max={zoom.maxPercent} step="1" value={Math.round(zoom.scale * 100)} aria-label={t('editor.canvasZoom')}
          onChange={event => zoom.onChange(Number(event.target.value) / 100)} className="w-12 min-w-0 accent-primary sm:w-20" />
        <span className="w-9 shrink-0 text-right font-mono sm:w-10">{Math.round(zoom.scale * 100)}%</span>
        <button type="button" onClick={zoom.onFit} title={shortcutTitle(t('editor.fitWindow'), shortcuts, 'fitCanvas')}
          aria-keyshortcuts={shortcutAria(shortcuts, 'fitCanvas')}
          className="shrink-0 whitespace-nowrap px-1 transition-colors hover:text-foreground">
          {t('editor.fit')}
        </button>
      </div>}
    </div>
    <span className="shrink-0 whitespace-nowrap font-mono font-bold text-foreground/50">
      <span className="hidden md:inline">STORYBOOK CO-EDITOR </span>v{version}
    </span>
  </footer>;
}
