import { useEffect, useId, useRef, useState } from 'react';
import { open, save } from '@tauri-apps/plugin-dialog';
import { X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { localizeAppError } from '../i18n';
import type { ProjectState } from '../project/model';
import type { ExportPage } from '../utils/exportPages';
import { getDefaultExportFilename } from '../utils/storyPageRenderer';
import { exportPublicationImages, imageExtension, type ImageDestination, type ImageExportProgress } from '../publication/images';
import type { PublicationImageFormat, PublicationWatermarkOptions } from '../publication/watermark';

export interface PublicationImagesPlan {
  workspaceId: string;
  project: ProjectState;
  pages: ExportPage[];
  electronicPages?: ExportPage[];
  current?: ExportPage;
  currentLabel?: string;
  single: boolean;
}

const FIELD = 'min-w-0 rounded-md border border-border bg-background px-3 py-2 outline-none focus:ring-2 focus:ring-primary';
const ACTION = 'rounded-md border border-border px-3 py-2 hover:bg-muted disabled:opacity-40';
const PRIMARY = 'rounded-md bg-primary px-3 py-2 text-primary-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary disabled:opacity-40';

export function PublicationImagesDialog({ plan, watermark, isCurrent, onClose, onComplete }: {
  plan: PublicationImagesPlan;
  watermark: PublicationWatermarkOptions;
  isCurrent: () => boolean;
  onClose: () => void;
  onComplete: (result: { path: string; watermarkCode?: string }, kind: ImageDestination['kind']) => void;
}) {
  const { t } = useTranslation();
  const id = useId();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const active = useRef<AbortController | null>(null);
  const [scope, setScope] = useState<'current' | 'all' | 'range' | 'electronic'>(plan.single ? 'current' : 'all');
  const [format, setFormat] = useState<PublicationImageFormat>('png');
  const [destination, setDestination] = useState<'zip' | 'folder'>('zip');
  const [folderName, setFolderName] = useState(() => getDefaultExportFilename(plan.project, t('imageExport.suffix')));
  const [first, setFirst] = useState('1');
  const [last, setLast] = useState(String(plan.pages.length));
  const [progress, setProgress] = useState<ImageExportProgress | null>(null);
  const [busy, setBusy] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [error, setError] = useState('');
  const rangeValid = /^[0-9]+$/.test(first) && /^[0-9]+$/.test(last)
    && Number(first) >= 1 && Number(last) <= plan.pages.length && Number(first) <= Number(last);
  const pages = scope === 'current' ? (plan.current ? [plan.current] : [])
    : scope === 'range' ? (rangeValid ? plan.pages.slice(Number(first) - 1, Number(last)) : [])
    : scope === 'electronic' ? plan.electronicPages ?? [] : plan.pages;
  const kind = scope === 'current' ? 'image' : destination;

  useEffect(() => {
    const dialog = dialogRef.current;
    dialog?.showModal();
    return () => {
      active.current?.abort();
      dialog?.close();
    };
  }, []);

  const cancel = () => {
    if (progress?.finalizing) return;
    if (active.current) {
      active.current.abort();
      setCancelling(true);
    } else {
      onClose();
    }
  };

  const start = async () => {
    if (active.current || !pages.length) return;
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    setError('');
    try {
      let output: ImageDestination;
      if (kind === 'folder') {
        const parent = await open({ title: t('imageExport.chooseParent'), directory: true });
        if (typeof parent !== 'string') return;
        output = { kind, parent, name: folderName.trim() };
      } else {
        const extension = kind === 'zip' ? 'zip' : imageExtension(format);
        const name = kind === 'zip' ? getDefaultExportFilename(plan.project, t('imageExport.suffix'))
          : `page-${String(pages[0].exportIndex + 1).padStart(4, '0')}`;
        const path = await save({ defaultPath: `${name}.${extension}`,
          filters: [{ name: kind === 'zip' ? 'ZIP' : t('common.imageFile'), extensions: [extension] }] });
        if (!path) return;
        output = { kind, path };
      }
      controller.signal.throwIfAborted();
      if (!isCurrent()) throw new Error('PROJECT_WORKSPACE_CHANGED');
      const result = await exportPublicationImages({
        workspaceId: plan.workspaceId, project: plan.project, destination: output, format, pages, watermark,
        signal: controller.signal, onProgress: setProgress,
      });
      active.current = null;
      onComplete(result, kind);
    } catch (failure) {
      if (!controller.signal.aborted) setError(localizeAppError(failure));
    } finally {
      active.current = null;
      setBusy(false);
      setCancelling(false);
      setProgress(null);
    }
  };

  return <dialog ref={dialogRef} aria-labelledby={id} data-publication-images-dialog
    onCancel={event => { event.preventDefault(); cancel(); }}
    className="m-auto w-[min(28rem,calc(100vw-2rem))] rounded-lg border border-border bg-popover text-foreground shadow-lg backdrop:bg-black/45">
    <header className="flex items-center justify-between border-b border-border px-4 py-3">
      <h2 id={id} className="text-sm font-semibold">{t(plan.single ? 'imageExport.singleTitle' : 'imageExport.title')}</h2>
      <button type="button" aria-label={t('common.close')} onClick={cancel} disabled={Boolean(progress?.finalizing)}
        className="rounded p-1 text-muted-foreground hover:bg-muted disabled:opacity-40"><X size={16} aria-hidden="true" /></button>
    </header>
    <form className="text-sm" onSubmit={event => { event.preventDefault(); void start(); }}>
      <fieldset disabled={busy} className="grid gap-3 p-4">
        {!plan.single && <>
          <label className="grid gap-1.5">{t('imageExport.scope')}
            <select className={FIELD} value={scope} onChange={event => setScope(event.currentTarget.value as typeof scope)}>
              <option value="all" disabled={plan.pages.length === 0}>{t('imageExport.all')}</option>
              <option value="range" disabled={plan.pages.length === 0}>{t('imageExport.range')}</option>
              {plan.electronicPages && <option value="electronic">{t('imageExport.electronic')}</option>}
              <option value="current" disabled={!plan.current}>{plan.currentLabel
                ? `${t('imageExport.current')} · ${plan.currentLabel}` : t('imageExport.current')}</option>
            </select>
          </label>
          {scope === 'range' && <div className="grid grid-cols-2 gap-3">
            <label className="grid gap-1.5">{t('imageExport.first')}
              <input type="number" min={1} max={plan.pages.length} className={FIELD} value={first} onChange={event => setFirst(event.currentTarget.value)} />
            </label>
            <label className="grid gap-1.5">{t('imageExport.last')}
              <input type="number" min={1} max={plan.pages.length} className={FIELD} value={last} onChange={event => setLast(event.currentTarget.value)} />
            </label>
            <p className="col-span-2 text-xs text-muted-foreground">{t('imageExport.rangeHint', { count: plan.pages.length })}</p>
          </div>}
          {scope === 'electronic' && pages.some(page => page.kind === 'copyright')
            && <p className="text-xs text-muted-foreground">{t('imageExport.copyrightIncluded')}</p>}
        </>}
        {plan.single && plan.currentLabel && <p className="font-medium">{plan.currentLabel}</p>}
        <div className={scope === 'current' ? 'grid gap-3' : 'grid grid-cols-2 gap-3'}>
          <label className="grid gap-1.5">{t('imageExport.format')}
            <select className={FIELD} value={format} onChange={event => setFormat(event.currentTarget.value as PublicationImageFormat)}>
              <option value="png">PNG</option><option value="jpeg">JPEG</option><option value="webp">WebP</option>
            </select>
          </label>
          {scope !== 'current' && <label className="grid gap-1.5">{t('imageExport.destination')}
            <select className={FIELD} value={destination} onChange={event => setDestination(event.currentTarget.value as typeof destination)}>
              <option value="zip">ZIP</option><option value="folder">{t('imageExport.folder')}</option>
            </select>
          </label>}
        </div>
        {kind === 'folder' && <label className="grid gap-1.5">{t('imageExport.folderName')}
          <input className={FIELD} type="text" required maxLength={120} value={folderName} onChange={event => setFolderName(event.currentTarget.value)} />
        </label>}
        <p className="text-xs text-muted-foreground">
          {t('imageExport.count', { count: pages.length })} · {t(watermark.enabled ? 'imageExport.watermarkOn' : 'imageExport.watermarkOff')}
        </p>
      </fieldset>
      {progress && <div className="grid gap-1 px-4 pb-3" role="status">
        <p className="text-xs text-muted-foreground">{cancelling ? t('imageExport.cancelling')
          : progress.finalizing ? t('imageExport.finalizing') : t('imageExport.progress', progress)}</p>
        <progress className="h-1.5 w-full accent-primary" max={progress.total} value={progress.current} />
      </div>}
      {error && <p className="px-4 pb-3 text-sm text-destructive" role="alert">{error}</p>}
      <footer className="flex justify-end gap-2 border-t border-border px-4 py-3">
        <button type="button" className={ACTION} onClick={cancel} disabled={cancelling || Boolean(progress?.finalizing)}>{t('common.cancel')}</button>
        <button type="submit" className={PRIMARY} disabled={busy || !pages.length || kind === 'folder' && !folderName.trim()}>{t('imageExport.action')}</button>
      </footer>
    </form>
  </dialog>;
}
