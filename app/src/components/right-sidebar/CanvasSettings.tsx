import { useId, useState, type FormEvent } from 'react';
import { ChevronDown, Maximize2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { CANVAS_ASPECT_RATIOS, getCanvasAspectRatio, isValidCanvasDimension, MAX_CANVAS_SIZE, resizeCanvasToAspect } from '../../project/canvasSize';

interface CanvasSettingsProps {
  width: number;
  height: number;
  fixed: boolean;
  imageSize: { width: number; height: number } | null;
  open: boolean;
  onToggle: () => void;
  onApply: (width: number, height: number) => void;
}

type CanvasField = 'canvasWidth' | 'canvasHeight';

interface CanvasDraft {
  base: string;
  width: string;
  height: string;
  invalidField?: CanvasField;
}

const fieldClass = 'h-8 w-full min-w-0 rounded-md border border-border bg-background px-2 text-sm tabular-nums outline-none focus:ring-1 focus:ring-primary aria-[invalid=true]:border-destructive';

export function CanvasSettings({ width, height, fixed, imageSize, open, onToggle, onApply }: CanvasSettingsProps) {
  const { t, i18n } = useTranslation();
  const formId = useId();
  const errorId = useId();
  const base = `${width}x${height}/${fixed}`;
  const [draft, setDraft] = useState<CanvasDraft>({ base, width: String(width), height: String(height) });
  if (draft.base !== base) setDraft({ base, width: String(width), height: String(height) });

  const draftWidth = Number(draft.width);
  const draftHeight = Number(draft.height);
  const draftRatio = getCanvasAspectRatio({ width: draftWidth, height: draftHeight });
  const unchanged = fixed && width === draftWidth && height === draftHeight;
  const stage = (nextWidth: number, nextHeight: number) => setDraft({ base, width: String(nextWidth), height: String(nextHeight) });
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const invalidField = !isValidCanvasDimension(draftWidth) ? 'canvasWidth'
      : !isValidCanvasDimension(draftHeight) ? 'canvasHeight' : undefined;
    if (invalidField) {
      setDraft({ ...draft, invalidField });
      const input = event.currentTarget.elements.namedItem(invalidField);
      if (input instanceof HTMLInputElement) input.focus();
      return;
    }
    if (!unchanged) onApply(draftWidth, draftHeight);
  };

  return (
    <div className="border-b border-border pb-2">
      <button type="button" onClick={onToggle} aria-expanded={open} aria-controls={formId}
        className="flex w-full items-center gap-2 rounded py-1.5 text-left hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary">
        <Maximize2 size={14} className="shrink-0 text-emerald-500" aria-hidden="true" />
        <span className="flex-1 text-sm font-bold">{t('newStorybook.canvasRatio')}</span>
        <span className="whitespace-nowrap text-xs tabular-nums text-muted-foreground">{width} × {height}</span>
        <ChevronDown size={14} aria-hidden="true" className={`shrink-0 text-muted-foreground transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>
      <form id={formId} hidden={!open} noValidate onSubmit={submit} className={open ? 'space-y-3 pt-2' : undefined}>
        <div className="grid grid-cols-3 gap-2" role="group" aria-label={t('newStorybook.canvasRatio')}>
          {CANVAS_ASPECT_RATIOS.map(ratio => (
            <button type="button" key={ratio.label} data-canvas-ratio={ratio.label} aria-pressed={draftRatio === ratio}
              onClick={() => {
                const resized = resizeCanvasToAspect({ width, height }, ratio);
                stage(resized.width, resized.height);
              }}
              className="rounded-md border border-border bg-background px-2 py-1.5 text-xs font-medium tabular-nums hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary aria-pressed:border-primary aria-pressed:bg-primary/5">
              {ratio.label}
            </button>
          ))}
        </div>
        <div className="grid grid-cols-2 gap-2">
          <label className="grid min-w-0 gap-1">
            <span className="text-xs text-muted-foreground">{t('newStorybook.canvasWidth')}</span>
            <input name="canvasWidth" type="number" min={1} max={MAX_CANVAS_SIZE} step={1} inputMode="numeric" value={draft.width}
              onChange={event => setDraft({ base, width: event.target.value, height: draft.height })}
              aria-invalid={draft.invalidField === 'canvasWidth'} aria-describedby={draft.invalidField === 'canvasWidth' ? errorId : undefined}
              className={fieldClass} />
          </label>
          <label className="grid min-w-0 gap-1">
            <span className="text-xs text-muted-foreground">{t('newStorybook.canvasHeight')}</span>
            <input name="canvasHeight" type="number" min={1} max={MAX_CANVAS_SIZE} step={1} inputMode="numeric" value={draft.height}
              onChange={event => setDraft({ base, width: draft.width, height: event.target.value })}
              aria-invalid={draft.invalidField === 'canvasHeight'} aria-describedby={draft.invalidField === 'canvasHeight' ? errorId : undefined}
              className={fieldClass} />
          </label>
        </div>
        {draft.invalidField && (
          <p id={errorId} role="alert" className="text-xs text-destructive">
            {t('newStorybook.invalidDimension', { max: MAX_CANVAS_SIZE.toLocaleString(i18n.resolvedLanguage) })}
          </p>
        )}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <button type="button" disabled={!imageSize} onClick={() => { if (imageSize) stage(imageSize.width, imageSize.height); }}
            className="rounded-md border border-border px-2.5 py-1.5 text-xs hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary disabled:opacity-50">
            {t('rightSidebar.matchImage')}{imageSize && <span className="ml-1.5 text-muted-foreground">{imageSize.width} × {imageSize.height}</span>}
          </button>
          <button type="submit" disabled={unchanged}
            className="rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:opacity-50">
            {t('rightSidebar.applyCanvas')}
          </button>
        </div>
      </form>
    </div>
  );
}
