import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { AlignCenter, AlignLeft, AlignRight, Pipette } from 'lucide-react';
import { HexColorPicker } from 'react-colorful';
import { useTranslation } from 'react-i18next';
import type { TextAlignment, TextSettings } from '../../project/model';
import { BUILT_IN_FONT_OPTIONS, getAvailableFontWeights, normalizeFontWeight } from '../../utils/fonts';

const useEyedropper = () => {
  const [isSupported] = useState(() => typeof window !== 'undefined' && 'EyeDropper' in window);

  const open = async (): Promise<string | null> => {
    if (isSupported) {
      try {
        const EyeDropper = (window as Window & { EyeDropper?: new () => { open: () => Promise<{ sRGBHex: string }> } }).EyeDropper;
        if (!EyeDropper) return null;
        const dropper = new EyeDropper();
        const result = await dropper.open();
        return result.sRGBHex;
      } catch {
        return null;
      }
    } else {
      return new Promise((resolve) => {
        import('html2canvas').then(({ default: html2canvas }) => {
          html2canvas(document.body, { useCORS: true }).then((canvas) => {
            const overlay = document.createElement('div');
            const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" stroke-linecap="round" stroke-linejoin="round"><g stroke="white" stroke-width="4" fill="none"><path d="m2 22 1-1h3l9-9"/><path d="M3 21v-3l9-9"/><path d="m15 6 3.4-3.4a2.1 2.1 0 1 1 3 3L18 9l-3-3Z" fill="white"/></g><g stroke="black" stroke-width="2" fill="none"><path d="m2 22 1-1h3l9-9"/><path d="M3 21v-3l9-9"/><path d="m15 6 3.4-3.4a2.1 2.1 0 1 1 3 3L18 9l-3-3Z" fill="white"/></g></svg>`;
            const cursorUrl = `url('data:image/svg+xml;utf8,${encodeURIComponent(svg)}') 2 22, crosshair`;
            Object.assign(overlay.style, {
              position: 'fixed', top: '0', left: '0', width: '100vw', height: '100vh',
              cursor: cursorUrl, zIndex: '999999'
            });
            const onKeyDown = (event: KeyboardEvent) => {
              if (event.key === 'Escape') { resolve(null); cleanup(); }
            };
            const cleanup = () => {
              overlay.remove();
              document.removeEventListener('keydown', onKeyDown);
            };
            overlay.onclick = (e) => {
              const ctx = canvas.getContext('2d');
              if (ctx) {
                const ratio = window.devicePixelRatio || 1;
                const px = ctx.getImageData(e.clientX * ratio, e.clientY * ratio, 1, 1).data;
                const hex = '#' + [px[0], px[1], px[2]].map(x => x.toString(16).padStart(2, '0')).join('');
                resolve(hex);
              } else resolve(null);
              cleanup();
            };
            overlay.oncontextmenu = (e) => { e.preventDefault(); resolve(null); cleanup(); };
            document.addEventListener('keydown', onKeyDown);
            document.body.appendChild(overlay);
          }).catch(() => resolve(null));
        }).catch(() => resolve(null));
      });
    }
  };
  return { open };
};

export function ColorEyedropperButton({ label, onColor, isCurrent, className = '' }: {
  label: string;
  onColor: (color: string) => void;
  isCurrent?: () => boolean;
  className?: string;
}) {
  const { open } = useEyedropper();
  const active = useRef(true);
  useEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);
  const pick = async () => {
    const color = await open();
    if (color && active.current && (!isCurrent || isCurrent())) onColor(color);
  };
  return <button type="button" title={label} aria-label={label} onClick={() => { void pick(); }}
    className={`inline-flex size-6 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary ${className}`}>
    <Pipette size={14} aria-hidden="true" />
  </button>;
}

export function InspectorGroup({ id, title, action, children }: {
  id: string;
  title: string;
  action?: ReactNode;
  children: ReactNode;
}) {
  return <section data-canvas-inspector-section={id} className="grid min-w-0 gap-2.5 border-t border-border pt-2.5">
    <div className="flex min-w-0 items-center justify-between gap-2">
      <h3 className="min-w-0 text-xs font-semibold text-foreground">{title}</h3>{action}
    </div>
    {children}
  </section>;
}

export function SliderControl({ label, value, min, max, step = 1, defaultValue, unit = '', onChange, field,
  valueFormat = value => String(value), stacked = false }: {
  label: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  defaultValue: number;
  unit?: string;
  onChange: (value: number) => void;
  field?: string;
  valueFormat?: (value: number) => string;
  stacked?: boolean;
}) {
  const { t } = useTranslation();
  const id = useId();
  const [draft, setDraft] = useState<string | null>(null);
  const applyDraft = (raw: string, clamp = false) => {
    if (raw.trim() === '') return;
    const number = Number(raw);
    if (!Number.isFinite(number)) return;
    if (number >= min && number <= max) onChange(number);
    else if (clamp) onChange(Math.min(max, Math.max(min, number)));
  };

  return <div className={`grid min-w-0 items-center gap-x-1.5 ${stacked ? 'grid-cols-[minmax(0,1fr)_auto] gap-y-0.5' : 'grid-cols-[minmax(3.4rem,.85fr)_minmax(1rem,1fr)_auto]'}`}>
    <label htmlFor={id} className="min-w-0 break-words text-[11px] leading-4 text-muted-foreground">{label}</label>
    <input id={id} data-inspector-field={field} type="range" min={min} max={max} step={step} value={value}
      onChange={event => onChange(Number(event.target.value))} onDoubleClick={() => onChange(defaultValue)}
      title={t('rightSidebar.doubleClickReset')} className={`w-full min-w-0 cursor-pointer accent-primary ${stacked ? 'order-last col-span-2' : ''}`} />
    <div className="flex shrink-0 items-center gap-0.5">
      <input type="number" aria-label={label} data-inspector-value={field} min={min} max={max} step={step}
        value={draft ?? valueFormat(value)}
        onChange={event => { setDraft(event.currentTarget.value); applyDraft(event.currentTarget.value); }}
        onBlur={event => { if (draft !== null) applyDraft(event.currentTarget.value, true); setDraft(null); }}
        onKeyDown={event => { if (event.key === 'Enter') event.currentTarget.blur(); }}
        className="h-6 w-[3.15rem] min-w-0 rounded border border-border bg-background px-1 text-right font-mono text-[11px] text-foreground outline-none focus:ring-1 focus:ring-primary" />
      {unit && <span className="text-[10px] text-muted-foreground">{unit}</span>}
    </div>
  </div>;
}

export function FontControls({ fontFamily, fontWeight, systemFonts, onChange }: {
  fontFamily: string;
  fontWeight: number;
  systemFonts: string[];
  onChange: (updates: Pick<TextSettings, 'font_family' | 'font_weight'>) => void;
}) {
  const { t } = useTranslation();
  const fontId = useId();
  const weightId = useId();
  const availableWeights = getAvailableFontWeights(fontFamily);
  return <div className="grid min-w-0 grid-cols-[minmax(0,1.6fr)_minmax(4rem,1fr)] gap-2">
    <div className="grid min-w-0 gap-1">
      <label htmlFor={fontId} className="text-[11px] text-muted-foreground">{t('rightSidebar.font')}</label>
      <select id={fontId} data-text-font-family value={fontFamily}
        className="h-7 w-full min-w-0 rounded border border-border bg-background px-1 text-xs outline-none focus:ring-1 focus:ring-primary"
        onChange={event => onChange({ font_family: event.target.value, font_weight: normalizeFontWeight(event.target.value, fontWeight) })}>
        <FontFamilyOptions current={fontFamily} systemFonts={systemFonts} />
      </select>
    </div>
    <div className="grid min-w-0 gap-1">
      <label htmlFor={weightId} className="text-[11px] text-muted-foreground">{t('rightSidebar.fontWeight')}</label>
      <select id={weightId} data-text-font-weight value={normalizeFontWeight(fontFamily, fontWeight)}
        disabled={availableWeights.length < 2} className="h-7 w-full min-w-0 rounded border border-border bg-background px-1 text-xs outline-none focus:ring-1 focus:ring-primary disabled:text-muted-foreground"
        onChange={event => onChange({ font_weight: Number(event.target.value) })}>
        {availableWeights.map(weight => <option key={weight} value={weight}>{t(`rightSidebar.fontWeights.${weight}`, { defaultValue: String(weight) })}</option>)}
      </select>
    </div>
  </div>;
}

export function FontFamilyOptions({ current, systemFonts }: { current?: string; systemFonts: string[] }) {
  const { t } = useTranslation();
  const saved = current && !BUILT_IN_FONT_OPTIONS.some(font => font.value === current) && !systemFonts.includes(current);
  return <>
    {saved && <option value={current}>{current}</option>}
    <optgroup label={t('rightSidebar.bundledFonts')}>
      {BUILT_IN_FONT_OPTIONS.map(font => <option key={font.value} value={font.value}>{t(`rightSidebar.fonts.${font.translationKey}`)}</option>)}
    </optgroup>
    {systemFonts.length > 0 && <optgroup label={t('rightSidebar.systemFonts')}>
      {systemFonts.map(font => <option key={font} value={font}>{font}</option>)}
    </optgroup>}
  </>;
}

const TEXT_ALIGNMENT_OPTIONS = [
  { value: 'left', Icon: AlignLeft },
  { value: 'center', Icon: AlignCenter },
  { value: 'right', Icon: AlignRight },
] as const;

export function TextAlignmentControl({ value, onChange }: {
  value: TextAlignment;
  onChange: (alignment: TextAlignment) => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="grid min-w-0 gap-1.5">
      <span className="text-xs text-muted-foreground">{t('rightSidebar.textAlignment')}</span>
      <div role="group" aria-label={t('rightSidebar.textAlignment')} data-text-alignment-controls
        className="grid min-w-0 grid-cols-3 gap-0.5 rounded-md border border-border bg-muted/50 p-0.5">
        {TEXT_ALIGNMENT_OPTIONS.map(({ value: alignment, Icon }) => {
          const label = t(`rightSidebar.textAlignments.${alignment}`);
          return (
            <button key={alignment} type="button" data-text-alignment={alignment}
              aria-pressed={value === alignment} title={label}
              onClick={() => onChange(alignment)}
              className={`flex min-w-0 items-center justify-center gap-1 rounded px-0.5 py-1 text-[11px] font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary ${value === alignment ? 'bg-background text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'}`}>
              <Icon size={14} className="shrink-0" aria-hidden="true" />
              <span className="truncate">{label}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

export function ColorPickerPanel({
  colors,
  value,
  onChange,
  allowTransparent = false,
  title,
  isCurrent,
  className = ""
}: {
  colors: string[],
  value: string,
  onChange: (c: string) => void,
  allowTransparent?: boolean,
  title?: React.ReactNode,
  isCurrent?: () => boolean,
  className?: string
}) {
  const { t } = useTranslation();
  const colorId = useId();
  const [isOpen, setIsOpen] = useState(false);
  const popoverRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const listener = (e: MouseEvent | TouchEvent) => {
      if (!popoverRef.current || popoverRef.current.contains(e.target as Node)) return;
      setIsOpen(false);
    };
    if (isOpen) document.addEventListener('mousedown', listener);
    return () => document.removeEventListener('mousedown', listener);
  }, [isOpen]);

  return (
    <div ref={popoverRef} className={`flex min-w-0 flex-col gap-1.5 ${className}`}>
      <span id={colorId} className="text-xs text-muted-foreground">{title ?? t('rightSidebar.color')}</span>
      <div className="flex gap-1 items-center flex-wrap">
        {allowTransparent && (
          <button
            type="button"
            onClick={() => onChange('transparent')}
            className={`w-5 h-5 rounded-full border-2 transition-transform hover:scale-125 ${value === 'transparent' ? 'border-primary ring-2 ring-primary/30 scale-110' : 'border-border'}`}
            style={{
              backgroundImage: 'linear-gradient(45deg, #ccc 25%, transparent 25%), linear-gradient(-45deg, #ccc 25%, transparent 25%), linear-gradient(45deg, transparent 75%, #ccc 75%), linear-gradient(-45deg, transparent 75%, #ccc 75%)',
              backgroundSize: '8px 8px',
              backgroundPosition: '0 0, 0 4px, 4px -4px, -4px 0px'
            }}
            title={t('rightSidebar.transparent')}
            aria-label={t('rightSidebar.transparent')}
            aria-pressed={value === 'transparent'}
          />
        )}
        {[...new Set(['#ffffff','#000000', ...colors])].map((c, i) => (
          <button
            type="button"
            key={`${c}-${i}`}
            onClick={() => onChange(c)}
            className={`w-5 h-5 rounded-full border-2 transition-transform hover:scale-125 ${value === c ? 'border-primary ring-2 ring-primary/30 scale-110' : 'border-border'}`}
            style={{ backgroundColor: c }}
            title={c}
            aria-label={c}
            aria-pressed={value === c}
          />
        ))}
        <button
          type="button"
          onClick={() => setIsOpen(!isOpen)}
          className="w-5 h-5 rounded-full border-2 border-border cursor-pointer transition-transform hover:scale-125 flex items-center justify-center bg-[conic-gradient(red,yellow,lime,aqua,blue,magenta,red)] overflow-hidden"
          title={t('rightSidebar.customColor')}
          aria-label={t('rightSidebar.customColor')}
          aria-expanded={isOpen}
        >
          <div className="w-3 h-3 rounded-full border border-black/10" style={{ backgroundColor: value === 'transparent' ? '#ffffff' : value }} />
        </button>
        <ColorEyedropperButton label={t('rightSidebar.pickColor')} isCurrent={isCurrent} onColor={color => { setIsOpen(false); onChange(color); }} />
      </div>
      {isOpen && (
        <div className="mt-1 flex min-w-0 flex-col gap-2 rounded-md border border-border bg-background p-2">
          <HexColorPicker style={{ width: '100%', maxWidth: 240, height: 150 }} color={value === 'transparent' ? '#ffffff' : value} onChange={onChange} />
          <input type="text" aria-labelledby={colorId}
            value={value === 'transparent' ? '#ffffff' : value}
            onChange={e => onChange(e.target.value)}
            className="min-w-0 rounded border border-border bg-muted px-2 py-1 text-xs font-mono uppercase focus:outline-none focus:ring-1 focus:ring-primary"
          />
        </div>
      )}
    </div>
  );
}

