import { useEffect, useId, useRef, useState } from 'react';
import { open } from '@tauri-apps/plugin-dialog';
import { FolderOpen, Loader2, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { localizeAppError } from '../i18n';
import { PUBLICATION_WATERMARK_PDF_PASSWORD, verifyPublicationWatermark, type PublicationWatermarkMatch } from '../publication/watermark';
import { useWatermarkAvailability } from '../publication/useWatermarkAvailability';

type Verification =
  | { status: 'idle' }
  | { status: 'verifying' }
  | { status: 'password'; path: string; retried: boolean }
  | { status: 'result'; match: PublicationWatermarkMatch | null }
  | { status: 'error'; message: string };

export function PublicationWatermarkDialog({ onClose }: { onClose: () => void }) {
  const { t, i18n } = useTranslation();
  const titleId = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const [verification, setVerification] = useState<Verification>({ status: 'idle' });
  const [password, setPassword] = useState('');
  const { availability, refresh } = useWatermarkAvailability();

  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);

  const verify = async (path: string, openPassword?: string) => {
    setPassword('');
    setVerification({ status: 'verifying' });
    try {
      const match = await verifyPublicationWatermark(path, openPassword);
      setVerification({ status: 'result', match });
    } catch (error) {
      if (String(error) === PUBLICATION_WATERMARK_PDF_PASSWORD) {
        setVerification({ status: 'password', path, retried: openPassword !== undefined });
      } else {
        setVerification({ status: 'error', message: localizeAppError(error) });
      }
    }
  };

  const chooseFile = async () => {
    try {
      const path = await open({
        title: t('watermark.verify'),
        filters: [{ name: t('watermark.supportedFiles'), extensions: ['pdf', 'scpub', 'zip', 'png', 'jpg', 'jpeg', 'webp'] }],
      });
      if (typeof path === 'string') await verify(path);
    } catch (error) {
      setVerification({ status: 'error', message: localizeAppError(error) });
    }
  };

  return <dialog ref={dialog} aria-labelledby={titleId}
    onCancel={event => { event.preventDefault(); onClose(); }}
    className="m-auto w-[min(27rem,calc(100vw-2rem))] rounded-lg border border-border bg-popover text-foreground shadow-lg backdrop:bg-black/45">
    <header className="flex items-center justify-between border-b border-border px-4 py-3">
      <h2 id={titleId} className="text-sm font-semibold">{t('watermark.verify')}</h2>
      <button type="button" aria-label={t('common.close')} onClick={onClose} className="rounded p-1 text-muted-foreground hover:bg-muted">
        <X size={16} aria-hidden="true" />
      </button>
    </header>
    <div className="grid gap-3 p-4 text-sm">
      <p className="text-muted-foreground">{t('watermark.verifyHint')}</p>
      {availability.status === 'checking' && <p role="status" className="text-muted-foreground">{t('watermark.checking')}</p>}
      {availability.status === 'unavailable' && <div className="flex items-start gap-2">
        <p role="alert" className="grow text-muted-foreground">{localizeAppError(availability.reason)}</p>
        <button type="button" onClick={refresh} className="shrink-0 rounded border border-border px-2 py-1 hover:bg-muted">{t('watermark.recheck')}</button>
      </div>}
      {verification.status === 'verifying' && <p role="status" className="flex items-center gap-2">
        <Loader2 size={16} className="animate-spin" aria-hidden="true" />{t('watermark.verifying')}
      </p>}
      {verification.status === 'result' && <div role="status" data-publication-watermark-result>
        {verification.match ? <>
          <div>{t('watermark.found')}</div>
          <output className="font-mono text-lg" data-publication-watermark-code>{verification.match.code}</output>
          {verification.match.page !== null && <p className="text-xs text-muted-foreground">{t('watermark.foundPage', { page: verification.match.page })}</p>}
          {verification.match.records?.length ? <ul className="mt-3 max-h-40 divide-y divide-border overflow-y-auto rounded-md border border-border">
            {verification.match.records.map(record => <li key={`${record.exportedAt}-${record.format}-${record.projectTitle}-${record.note}`} className="space-y-0.5 p-2 [overflow-wrap:anywhere]">
              <div className="font-medium">{record.note || record.projectTitle}</div>
              <div className="text-xs text-muted-foreground">
                {record.note && record.projectTitle && <span>{record.projectTitle} · </span>}
                {t(`watermark.records.${record.format}`)} · {new Date(record.exportedAt).toLocaleString(i18n.language)}
              </div>
            </li>)}
          </ul> : <p className="mt-2 text-xs text-muted-foreground">
            {t(verification.match.records === null ? 'watermark.recordLookupFailed' : 'watermark.noLocalRecord')}
          </p>}
        </> : t('watermark.notDetected')}
      </div>}
      {verification.status === 'error' && <p role="alert" className="text-destructive">{verification.message}</p>}
      {verification.status === 'password' && <form className="grid gap-2" onSubmit={event => {
        event.preventDefault();
        if (password) void verify(verification.path, password);
      }}>
        <label className="grid gap-1">{t('watermark.password')}
          <input type="password" value={password} autoComplete="off" maxLength={128} onChange={event => setPassword(event.target.value)}
            className="rounded border border-border bg-background px-2 py-1.5 outline-none focus:ring-2 focus:ring-primary" />
        </label>
        {verification.retried && <p role="alert" className="text-destructive">{t('watermark.passwordRetry')}</p>}
        <button type="submit" disabled={!password} className="justify-self-end rounded-md bg-primary px-3 py-1.5 text-primary-foreground disabled:opacity-40">
          {t('watermark.verify')}
        </button>
      </form>}
      {verification.status !== 'verifying' && <button type="button" data-publication-watermark-choose onClick={() => { void chooseFile(); }}
        disabled={availability.status !== 'ready'}
        className="flex items-center justify-center gap-2 justify-self-start rounded-md border border-border px-3 py-1.5 hover:bg-muted disabled:opacity-40">
        <FolderOpen size={15} aria-hidden="true" />{t('watermark.chooseFile')}
      </button>}
    </div>
  </dialog>;
}
