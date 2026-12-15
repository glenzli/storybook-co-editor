import { useId, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { BookOpen, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { getAppLanguage, localizeAppError } from '../i18n';
import { normalizeProjectLanguageTag } from '../project/languages';
import { CANVAS_ASPECT_RATIOS, DEFAULT_CANVAS_SIZE, isValidCanvasDimension, MAX_CANVAS_SIZE } from '../project/canvasSize';
import type { NewStorybookOptions } from '../project/newStorybook';
import { ContentLanguageChoices, type ContentLanguageChoice } from './ContentLanguageChoices';

const canvasOptions = [
  { value: 'square', label: 'newStorybook.square', width: DEFAULT_CANVAS_SIZE, height: DEFAULT_CANVAS_SIZE, ratio: CANVAS_ASPECT_RATIOS[0].label, shape: 'size-8' },
  { value: 'landscape', label: 'newStorybook.landscape', width: 1280, height: 960, ratio: CANVAS_ASPECT_RATIOS[1].label, shape: 'w-10 aspect-[4/3]' },
  { value: 'portrait', label: 'newStorybook.portrait', width: 960, height: 1280, ratio: CANVAS_ASPECT_RATIOS[2].label, shape: 'w-6 aspect-[3/4]' },
  { value: 'custom', label: 'newStorybook.customCanvas', shape: 'h-7 w-9 border-dashed' },
] as const;

type ValidationField = 'languageTag' | 'canvasWidth' | 'canvasHeight';

interface NewStorybookDialogProps {
  onClose: () => void;
  onCreate: (options: NewStorybookOptions) => Promise<void>;
}

const choiceClass = 'rounded-md border border-border bg-background text-center text-sm font-medium transition-colors hover:bg-muted peer-checked:border-primary peer-checked:bg-primary/5 peer-focus-visible:ring-2 peer-focus-visible:ring-primary peer-disabled:opacity-50';
const inputClass = 'h-9 w-full min-w-0 rounded-md border border-border bg-background px-3 text-sm outline-none focus:ring-2 focus:ring-primary aria-[invalid=true]:border-destructive';
const buttonClass = 'inline-flex h-9 items-center justify-center rounded-md px-4 text-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:opacity-50';

export function NewStorybookDialog({ onClose, onCreate }: NewStorybookDialogProps) {
  const { t, i18n } = useTranslation();
  const titleId = useId();
  const errorId = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const creating = useRef(false);
  const [isCreating, setIsCreating] = useState(false);
  const [language, setLanguage] = useState<ContentLanguageChoice>(getAppLanguage);
  const [languageTag, setLanguageTag] = useState('');
  const [canvas, setCanvas] = useState<(typeof canvasOptions)[number]>(canvasOptions[0]);
  const [width, setWidth] = useState(String(DEFAULT_CANVAS_SIZE));
  const [height, setHeight] = useState(String(DEFAULT_CANVAS_SIZE));
  const [invalidField, setInvalidField] = useState<ValidationField | null>(null);
  const [createError, setCreateError] = useState('');

  useLayoutEffect(() => {
    if (dialog.current && !dialog.current.open) {
      dialog.current.showModal();
      dialog.current.querySelector<HTMLInputElement>('input[name="storybook-language"]:checked')?.focus();
    }
  }, []);

  const error = invalidField === 'languageTag'
    ? t('contentLanguage.invalid')
    : invalidField
      ? t('newStorybook.invalidDimension', { max: MAX_CANVAS_SIZE.toLocaleString(i18n.resolvedLanguage) })
      : createError;

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (creating.current) return;
    const form = event.currentTarget;
    setCreateError('');
    setInvalidField(null);

    const reportInvalid = (field: ValidationField) => {
      setInvalidField(field);
      const input = form.elements.namedItem(field);
      if (input instanceof HTMLInputElement) input.focus();
    };

    const contentLanguage = language === 'custom' ? normalizeProjectLanguageTag(languageTag) : language;
    if (!contentLanguage) return reportInvalid('languageTag');
    const canvasWidth = canvas.value === 'custom' ? Number(width) : canvas.width;
    const canvasHeight = canvas.value === 'custom' ? Number(height) : canvas.height;
    if (!isValidCanvasDimension(canvasWidth)) return reportInvalid('canvasWidth');
    if (!isValidCanvasDimension(canvasHeight)) return reportInvalid('canvasHeight');

    creating.current = true;
    setIsCreating(true);
    try {
      await onCreate({ language: contentLanguage, canvasWidth, canvasHeight });
    } catch (reason) {
      console.error('Failed to create project', reason);
      setCreateError(t('newStorybook.createFailed', { error: localizeAppError(reason) }));
    } finally {
      creating.current = false;
      setIsCreating(false);
    }
  };

  return (
    <dialog
      ref={dialog}
      aria-modal="true"
      aria-labelledby={titleId}
      className="m-auto max-h-[90vh] w-11/12 max-w-md overflow-y-auto rounded-lg border border-border bg-background p-0 text-foreground shadow-2xl backdrop:bg-black/45"
      onCancel={event => { if (creating.current) event.preventDefault(); }}
      onClose={onClose}
    >
      <header className="flex items-center justify-between gap-3 border-b border-border px-5 py-4">
        <div className="flex items-center gap-2.5">
          <BookOpen size={18} aria-hidden="true" />
          <h2 id={titleId} className="text-base font-semibold">{t('newStorybook.title')}</h2>
        </div>
        <button type="button" onClick={() => dialog.current?.close()} disabled={isCreating}
          aria-label={t('common.close')} title={t('common.close')}
          className="rounded-md p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary disabled:opacity-50">
          <X size={16} aria-hidden="true" />
        </button>
      </header>
      <form noValidate onSubmit={submit} aria-busy={isCreating} onChange={() => {
        setInvalidField(null);
        setCreateError('');
      }}>
        <div className="space-y-5 px-5 py-4">
          <ContentLanguageChoices name="storybook-language" choice={language} tag={languageTag} onChoice={setLanguage} onTag={setLanguageTag}
            disabled={isCreating} errorId={invalidField === 'languageTag' ? errorId : undefined} />

          <fieldset className="min-w-0" disabled={isCreating}>
            <legend className="mb-2 text-sm font-semibold">{t('newStorybook.canvasRatio')}</legend>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
              {canvasOptions.map(option => (
                <label key={option.value} className="relative cursor-pointer">
                  <input type="radio" name="storybook-canvas" value={option.value} checked={canvas.value === option.value}
                    onChange={() => setCanvas(option)} className="peer sr-only" />
                  <span className={`${choiceClass} flex h-full min-h-24 flex-col items-center gap-1 px-1.5 py-2`}>
                    <span className="mb-0.5 grid h-9 place-items-center" aria-hidden="true">
                      <span className={`${option.shape} rounded-[3px] border border-current`} />
                    </span>
                    <span>{t(option.label)}</span>
                    {'ratio' in option && (
                      <span className="flex flex-col whitespace-nowrap text-[11px] font-normal tabular-nums text-muted-foreground">
                        <span>{option.ratio}</span>
                        <span>{option.width} × {option.height}</span>
                      </span>
                    )}
                  </span>
                </label>
              ))}
            </div>
            {canvas.value === 'custom' && (
              <div className="mt-3 grid grid-cols-2 gap-2">
                <label className="grid gap-1.5">
                  <span className="text-xs font-medium text-muted-foreground">{t('newStorybook.canvasWidth')}</span>
                  <input name="canvasWidth" type="number" min={1} max={MAX_CANVAS_SIZE} step={1} value={width} inputMode="numeric"
                    onChange={event => setWidth(event.target.value)} aria-invalid={invalidField === 'canvasWidth'}
                    aria-describedby={invalidField === 'canvasWidth' ? errorId : undefined} className={inputClass} />
                </label>
                <label className="grid gap-1.5">
                  <span className="text-xs font-medium text-muted-foreground">{t('newStorybook.canvasHeight')}</span>
                  <input name="canvasHeight" type="number" min={1} max={MAX_CANVAS_SIZE} step={1} value={height} inputMode="numeric"
                    onChange={event => setHeight(event.target.value)} aria-invalid={invalidField === 'canvasHeight'}
                    aria-describedby={invalidField === 'canvasHeight' ? errorId : undefined} className={inputClass} />
                </label>
              </div>
            )}
          </fieldset>
          {error && <p id={errorId} role="alert" className="text-sm text-destructive">{error}</p>}
        </div>
        <footer className="flex flex-wrap justify-end gap-2 border-t border-border px-5 py-3">
          <button type="button" onClick={() => dialog.current?.close()} disabled={isCreating}
            className={`${buttonClass} border border-border hover:bg-muted`}>{t('common.cancel')}</button>
          <button type="submit" aria-disabled={isCreating}
            className={`${buttonClass} bg-primary text-primary-foreground hover:bg-primary/90 aria-disabled:opacity-50`}>
            {t(isCreating ? 'newStorybook.creating' : 'newStorybook.create')}
          </button>
        </footer>
      </form>
    </dialog>
  );
}
