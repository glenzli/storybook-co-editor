import { ImageIcon, Palette, RefreshCw, X, ZoomIn } from 'lucide-react';
import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { localizeAppError } from '../../i18n';
import { getStyleFitAsset, getStyleProfilePreview } from './styleToolsApi';

export function StyleToolDialog({ title, className = '', busy = false, close, children }: {
  title: string;
  className?: string;
  busy?: boolean;
  close: () => void;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const id = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    if (dialog.current && !dialog.current.open) dialog.current.showModal();
  }, []);
  return <dialog ref={dialog} className={`studio-style-tool-dialog ${className}`} aria-labelledby={id} aria-modal="true"
    onCancel={event => { if (busy && event.target === dialog.current) event.preventDefault(); }}
    onClose={event => { if (event.target === dialog.current) close(); }}>
    <header className="studio-style-dialog-header">
      <h2 id={id}>{title}</h2>
      <button type="button" className="studio-icon-button" aria-label={t('common.close')} title={t('common.close')}
        onClick={() => dialog.current?.close()} disabled={busy}><X size={18} aria-hidden="true" /></button>
    </header>
    {children}
  </dialog>;
}

export type StyleToolAsset =
  | { kind: 'profile'; profileId: string }
  | { kind: 'fit'; workspaceId: string; jobId: string; assetId: string };
export type StyleToolZoom = { src: string; label: string };

function AssetImage({ src, label, zoom }: { src: string; label: string; zoom?: (image: StyleToolZoom) => void }) {
  const { t } = useTranslation();
  const [failed, setFailed] = useState(false);
  if (failed) return <span className="studio-style-image-empty" title={t('studio.candidateLoadFailed')}>
    <ImageIcon size={19} aria-hidden="true" />
  </span>;
  if (!zoom) return <img src={src} alt="" loading="lazy" onError={() => setFailed(true)} />;
  return <button type="button" className="studio-style-tool-image-zoom" title={label}
    aria-label={t('studio.enlargeImage', { image: label })} onClick={() => zoom({ src, label })}>
    <img src={src} alt={label} loading="lazy" onError={() => setFailed(true)} />
    <span className="studio-zoom-icon"><ZoomIn size={13} aria-hidden="true" /></span>
  </button>;
}

export function StyleToolImage({ asset, label, zoom, lazy = false }: {
  asset?: StyleToolAsset;
  label: string;
  zoom?: (image: StyleToolZoom) => void;
  lazy?: boolean;
}) {
  const { t } = useTranslation();
  const root = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(!lazy);
  const [attempt, retry] = useState(0);
  const [result, setResult] = useState<{ key: string; src?: string; error?: string } | null>(null);
  const kind = asset?.kind;
  const profileId = asset?.kind === 'profile' ? asset.profileId : undefined;
  const workspaceId = asset?.kind === 'fit' ? asset.workspaceId : undefined;
  const jobId = asset?.kind === 'fit' ? asset.jobId : undefined;
  const assetId = asset?.kind === 'profile' ? 'preview' : asset?.assetId;
  const key = JSON.stringify([kind, profileId, workspaceId, jobId, assetId, attempt]);
  const current = result?.key === key ? result : undefined;
  useEffect(() => {
    if (visible || !lazy) return;
    if (!root.current || typeof IntersectionObserver === 'undefined') {
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) {
        setVisible(true);
        observer.disconnect();
      }
    });
    observer.observe(root.current);
    return () => observer.disconnect();
  }, [lazy, visible]);

  useEffect(() => {
    if (!assetId || (!visible && lazy)) return;
    const request = kind === 'profile' && profileId ? getStyleProfilePreview(profileId)
      : kind === 'fit' && workspaceId && jobId ? getStyleFitAsset(workspaceId, jobId, assetId) : undefined;
    if (!request) return;
    let disposed = false;
    void request.then(src => {
      if (!disposed) setResult({ key, src });
    }).catch(error => {
      if (!disposed) setResult({ key, error: localizeAppError(error) });
    });
    return () => { disposed = true; };
  }, [assetId, jobId, key, kind, lazy, profileId, visible, workspaceId]);

  return <div ref={root} className="studio-style-tool-image" data-style-asset={assetId}>
    {current?.src ? <AssetImage key={key} src={current.src} label={label} zoom={zoom} />
      : current?.error && zoom ? <button type="button" className="studio-style-image-empty studio-style-retry-image"
        title={current.error} aria-label={t('studio.retry')} onClick={() => retry(value => value + 1)}>
        <RefreshCw size={15} aria-hidden="true" /><span>{t('studio.retry')}</span>
      </button> : <span className="studio-style-image-empty" title={current?.error}>
        {asset ? <ImageIcon size={19} aria-hidden="true" /> : <Palette size={19} aria-hidden="true" />}
      </span>}
  </div>;
}
