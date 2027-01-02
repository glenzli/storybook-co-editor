import { useEffect, useRef } from 'react';
import { ArrowDown, ArrowUp, Bold, Eraser, RotateCcw } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { CaptionStyle, CaptionStyleSpan } from '../../project/model';
import { MAX_CAPTION_BASELINE_SHIFT, MAX_CAPTION_FONT_SIZE, MIN_CAPTION_FONT_SIZE, type CaptionSelection } from '../../story/captionFormatting';
import { getAvailableFontWeights } from '../../utils/fonts';
import { FontFamilyOptions } from './InspectorControls';

const fieldClass = 'h-7 w-full min-w-0 rounded border border-border bg-background px-1.5 text-xs text-foreground';
const buttonClass = 'inline-flex h-7 items-center gap-1.5 rounded border border-border px-2 text-xs hover:bg-muted focus-visible:ring-2 focus-visible:ring-primary';

export function CaptionRangeControls({ selection, spans, family, weight, size, color, simulateBold, systemFonts, onChange }: {
  selection: CaptionSelection;
  spans: CaptionStyleSpan[];
  family: string;
  weight: number;
  size: number;
  color: string;
  simulateBold: boolean;
  systemFonts: string[];
  onChange: (style: CaptionStyle | null) => void;
}) {
  const { t } = useTranslation();
  const current = spans.find(span => span.start <= selection.start && span.end >= selection.end);
  const bold = current?.bold ?? (simulateBold || weight >= 600);
  const simulated = current?.bold === undefined && simulateBold
    || !getAvailableFontWeights(current?.font_family ?? family).some(value => value >= 600);
  const selectedColor = (current?.text_color ?? color).replace(/^#([0-9a-f])([0-9a-f])([0-9a-f])$/i, '#$1$1$2$2$3$3');
  const hasColor = spans.some(span => span.text_color && span.start < selection.end && span.end > selection.start);
  const colorInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const input = colorInput.current;
    if (!input) return;
    // Commit the native picker once when the choice is accepted.
    const commit = () => { if (input.value !== selectedColor.toLowerCase()) onChange({ text_color: input.value }); };
    input.addEventListener('change', commit);
    return () => input.removeEventListener('change', commit);
  }, [onChange, selectedColor, selection.start, selection.end]);
  const shift = current?.baseline_shift ?? 0;
  const shiftBy = (amount: number) => {
    const next = Math.round((shift + amount) * 100) / 100;
    onChange({ baseline_shift: Math.max(-MAX_CAPTION_BASELINE_SHIFT, Math.min(MAX_CAPTION_BASELINE_SHIFT, next)) });
  };
  return <fieldset data-caption-selection-tools className="grid min-w-0 gap-1.5 rounded-md border border-border px-2 pb-2">
    <legend className="px-1 text-[11px] text-muted-foreground">{t('rightSidebar.selectionTypography')}</legend>
    <div className="grid grid-cols-[minmax(0,1fr)_minmax(4.5rem,0.45fr)] gap-2">
      <label className="grid min-w-0 gap-1 text-[11px] text-muted-foreground">{t('rightSidebar.selectionFont')}
        <select data-caption-range-font value={current?.font_family ?? ''} className={fieldClass}
          onChange={event => onChange({ font_family: event.currentTarget.value || undefined })}>
          <option value="">{t('rightSidebar.inheritCaptionStyle')}</option>
          <FontFamilyOptions current={current?.font_family} systemFonts={systemFonts} />
        </select>
      </label>
      <label className="grid gap-1 text-[11px] text-muted-foreground">{t('rightSidebar.selectionFontSize')}
        <input key={`${selection.start}/${selection.end}/${current?.font_size ?? ''}`} data-caption-range-size
          type="number" inputMode="decimal" min={MIN_CAPTION_FONT_SIZE} max={MAX_CAPTION_FONT_SIZE} step="any"
          placeholder={String(size)} defaultValue={current?.font_size ?? ''} className={fieldClass}
          onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); event.currentTarget.blur(); } }}
          onBlur={event => {
            const input = event.currentTarget;
            const next = input.value === '' ? undefined : input.valueAsNumber;
            if (input.validity.valid && next !== current?.font_size) onChange({ font_size: next });
          }} />
      </label>
    </div>
    <div className="flex flex-wrap items-center gap-1.5">
      <button type="button" data-caption-range-bold aria-pressed={bold} title={t(simulated ? 'rightSidebar.simulatedBold' : 'rightSidebar.selectionBold')}
        className={`${buttonClass} ${bold ? 'bg-muted' : ''}`} onClick={() => onChange({ bold: !bold })}>
        <Bold size={13} aria-hidden="true" />{t(simulated ? 'rightSidebar.simulatedBold' : 'rightSidebar.selectionBold')}
      </button>
      <button type="button" data-caption-range-raise className={buttonClass} disabled={shift >= MAX_CAPTION_BASELINE_SHIFT}
        onClick={() => shiftBy(.1)}><ArrowUp size={12} aria-hidden="true" />{t('rightSidebar.raiseSelection')}</button>
      <button type="button" data-caption-range-lower className={buttonClass} disabled={shift <= -MAX_CAPTION_BASELINE_SHIFT}
        onClick={() => shiftBy(-.1)}><ArrowDown size={12} aria-hidden="true" />{t('rightSidebar.lowerSelection')}</button>
      <span data-caption-range-baseline className="font-mono text-[11px] text-muted-foreground">{shift > 0 ? '+' : ''}{shift.toFixed(1)} em</span>
      <label className="flex h-7 items-center gap-1.5 text-xs text-muted-foreground">
        {t('rightSidebar.selectionColor')}
        <input key={`${selection.start}/${selection.end}/${selectedColor}`} ref={colorInput} data-caption-range-color type="color"
          defaultValue={selectedColor} className="h-7 w-8 cursor-pointer rounded border border-border bg-background p-0.5 focus-visible:ring-2 focus-visible:ring-primary" />
      </label>
      {hasColor && <button type="button" data-caption-range-inherit-color className={buttonClass}
        aria-label={t('rightSidebar.inheritSelectionColor')} title={t('rightSidebar.inheritSelectionColor')}
        onClick={() => onChange({ text_color: undefined })}><RotateCcw size={12} aria-hidden="true" /></button>}
      <button type="button" data-caption-range-clear className={`${buttonClass} ms-auto`}
        aria-label={t('rightSidebar.clearSelectionStyle')} title={t('rightSidebar.clearSelectionStyle')}
        onClick={() => onChange(null)}><Eraser size={13} aria-hidden="true" /></button>
    </div>
  </fieldset>;
}
