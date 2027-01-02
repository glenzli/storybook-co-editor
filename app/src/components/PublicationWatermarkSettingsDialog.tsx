import { useEffect, useId, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { localizeAppError } from '../i18n';
import { useWatermarkAvailability } from '../publication/useWatermarkAvailability';
import { isPublicationWatermarkCode, newPublicationWatermarkCode, type PublicationWatermarkOptions } from '../publication/watermark';

const FIELD_CLASS = 'min-w-0 rounded-md border border-border bg-background px-3 py-2 outline-none focus:ring-2 focus:ring-primary';
const SECONDARY_BUTTON_CLASS = 'rounded-md border border-border px-3 py-2 hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary';

export function PublicationWatermarkSettingsDialog({ options, onApply, onClose }: {
  options: PublicationWatermarkOptions;
  onApply: (options: PublicationWatermarkOptions) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const dialog = useRef<HTMLDialogElement>(null);
  const id = useId();
  const [enabled, setEnabled] = useState(options.enabled);
  const [code, setCode] = useState(options.fixedCode);
  const [note, setNote] = useState(options.note);
  const { availability, refresh } = useWatermarkAvailability();
  const ready = availability.status === 'ready';
  const trimmedCode = code.trim();
  const validCode = !trimmedCode || isPublicationWatermarkCode(trimmedCode);

  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);

  return <dialog ref={dialog} aria-labelledby={`${id}-title`}
    onCancel={event => { event.preventDefault(); onClose(); }}
    className="m-auto w-[min(28rem,calc(100vw-2rem))] rounded-lg border border-border bg-popover text-foreground shadow-lg backdrop:bg-black/45">
    <header className="flex items-center justify-between border-b border-border px-4 py-3">
      <h2 id={`${id}-title`} className="text-sm font-semibold">{t('watermark.settings')}</h2>
      <button type="button" aria-label={t('common.close')} onClick={onClose} className="rounded p-1 text-muted-foreground hover:bg-muted">
        <X size={16} aria-hidden="true" />
      </button>
    </header>
    <form className="text-sm" onSubmit={event => {
      event.preventDefault();
      if (enabled && (!ready || !validCode)) return;
      onApply({ enabled, fixedCode: validCode ? trimmedCode.toUpperCase() : options.fixedCode, note: note.trim() });
    }}>
      <div className="grid gap-4 p-4">
        <div className="grid gap-1">
          <label className="flex items-center gap-2 font-medium">
            <input type="checkbox" checked={enabled} disabled={!ready && !enabled} onChange={event => setEnabled(event.currentTarget.checked)}
              data-publication-watermark-option aria-describedby={`${id}-scope`} className="size-4 shrink-0 accent-primary" />
            {t('watermark.option')}
          </label>
          <p id={`${id}-scope`} className="text-xs text-muted-foreground">{t('watermark.optionHint')}</p>
          {availability.status === 'checking' && <p role="status" className="text-xs text-muted-foreground">{t('watermark.checking')}</p>}
          {availability.status === 'unavailable' && <div className="flex items-start gap-2 pt-1 text-xs">
            <p role="alert" className="grow text-muted-foreground">{t('watermark.plainAvailable', { reason: localizeAppError(availability.reason) })}</p>
            <button type="button" onClick={refresh} className="shrink-0 rounded border border-border px-2 py-1 hover:bg-muted">{t('watermark.recheck')}</button>
          </div>}
        </div>
        <fieldset disabled={!enabled || !ready} className="grid min-w-0 gap-3 disabled:opacity-50">
          <div className="grid gap-1.5">
            <label htmlFor={`${id}-code`}>{t('watermark.code')}</label>
            <div className="flex flex-wrap gap-2">
              <input id={`${id}-code`} className={`${FIELD_CLASS} grow basis-28 font-mono`} type="text" value={code}
                onChange={event => setCode(event.currentTarget.value)} spellCheck={false} autoComplete="off"
                data-publication-watermark-code-input aria-invalid={!validCode || undefined} aria-describedby={`${id}-code-hint`}
                placeholder={t('watermark.automatic')} />
              <button type="button" className={SECONDARY_BUTTON_CLASS} onClick={() => setCode(newPublicationWatermarkCode())}>
                {t('watermark.generateCode')}
              </button>
            </div>
            <p id={`${id}-code-hint`} className={`text-xs ${validCode ? 'text-muted-foreground' : 'text-destructive'}`}>
              {t(validCode ? 'watermark.codeHint' : 'watermark.invalidCode')}
            </p>
          </div>
          <div className="grid gap-1.5">
            <label htmlFor={`${id}-note`}>{t('watermark.note')}</label>
            <input id={`${id}-note`} type="text" value={note} onChange={event => setNote(event.currentTarget.value)} maxLength={120}
              data-publication-watermark-note aria-describedby={`${id}-note-hint`} className={FIELD_CLASS} />
            <p id={`${id}-note-hint`} className="text-xs text-muted-foreground">{t('watermark.noteHint')}</p>
          </div>
        </fieldset>
      </div>
      <footer className="flex justify-end gap-2 border-t border-border px-4 py-3">
        <button type="button" onClick={onClose} className={SECONDARY_BUTTON_CLASS}>{t('common.cancel')}</button>
        <button type="submit" disabled={enabled && (!ready || !validCode)}
          className="rounded-md bg-primary px-3 py-2 text-primary-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2 focus-visible:ring-offset-popover disabled:opacity-40">
          {t('common.confirm')}
        </button>
      </footer>
    </form>
  </dialog>;
}
