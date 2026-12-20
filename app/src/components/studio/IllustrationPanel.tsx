import { useLayoutEffect, useRef, useState } from 'react';
import { Check, ImagePlus, Images, Pause, Play, RefreshCw, X, ZoomIn } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { StudioPageContext } from '../../storyboard/contract';
import { StudioElapsedTime } from './StudioElapsedTime';
import { studioImageUrl } from './studioRequests';
import type { IllustrationJob, useIllustrationQueue } from './useIllustrationQueue';

const statusKeys = {
  queued: 'studio.queued', drawing: 'studio.drawing', applying: 'studio.applying', review: 'studio.needsReview',
  applied: 'studio.complete', kept: 'studio.skipped', failed: 'studio.failed',
} as const;

function ArtworkPreview({ src, label, showLabel = false, onLoad, onError, disabled }: {
  src: string;
  label: string;
  showLabel?: boolean;
  onLoad?: () => void;
  onError?: () => void;
  disabled?: boolean;
}) {
  const { t } = useTranslation();
  const [zoomed, setZoomed] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    if (zoomed && dialog.current && !dialog.current.open) dialog.current.showModal();
  }, [zoomed]);
  return (
    <figure>
      <button type="button" className="studio-artwork-zoom" disabled={disabled} onClick={() => setZoomed(true)}
        aria-label={t('studio.enlargeImage', { image: label })}>
        <img src={src} alt="" onLoad={onLoad} onError={onError} />
        <span className="studio-zoom-icon"><ZoomIn size={15} aria-hidden="true" /></span>
      </button>
      {showLabel && <figcaption>{label}</figcaption>}
      {zoomed && <dialog className="studio-zoom-dialog" ref={dialog} aria-label={label} onClose={() => setZoomed(false)}>
        <header><strong>{label}</strong><button type="button" className="studio-icon-button" title={t('common.close')}
          aria-label={t('common.close')} onClick={() => dialog.current?.close()}><X size={16} /></button></header>
        <img src={src} alt={label} />
      </dialog>}
    </figure>
  );
}

function JobStatus({ job, paused = false }: { job: IllustrationJob; paused?: boolean }) {
  const { t } = useTranslation();
  const inProgress = job.status === 'drawing' || job.status === 'applying';
  return <>
    {inProgress ? <span className="studio-spinner" aria-hidden="true" />
      : job.status === 'applied' ? <Check size={15} aria-hidden="true" /> : <Images size={15} aria-hidden="true" />}
    <span className="studio-help studio-job-status" role={inProgress ? 'status' : undefined}>
      {t(job.stale ? 'studio.staleVersion' : paused ? 'studio.paused' : statusKeys[job.status])}
    </span>
    {inProgress && job.startedAt !== undefined && <StudioElapsedTime key={job.startedAt} startedAt={job.startedAt} />}
  </>;
}

function IllustrationCandidate({ job, image, artwork, canDraw, canRefine, busy, selected, refine, another, accept, keep }: {
  job: IllustrationJob;
  image: string;
  artwork?: string;
  canDraw: boolean;
  canRefine: boolean;
  busy: boolean;
  selected: boolean;
  refine: () => void;
  another: () => void;
  accept: () => void;
  keep: () => void;
}) {
  const { t } = useTranslation();
  const [candidateState, setCandidateState] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [comparing, setComparing] = useState(false);
  const [previewAttempt, setPreviewAttempt] = useState(0);
  const label = t('studio.candidateVersion', { number: job.variant });
  const showComparison = comparing && Boolean(artwork);
  const candidateReady = candidateState === 'ready' && !job.stale;
  const direction = job.proposedScene ?? job.page.scene;
  return (
    <li className="studio-queue-row studio-candidate" data-studio-job={job.id} data-studio-candidate={job.variant}
      data-status={job.stale ? 'stale' : job.status} data-feedback-base={selected || undefined} tabIndex={-1} aria-label={label}>
      <div className="studio-queue-job">
        <strong>{label}</strong>
        <JobStatus job={job} />
        <button type="button" className="studio-icon-button" title={t('studio.dismissVersion', { version: label })}
          aria-label={t('studio.dismissVersion', { version: label })} onClick={keep}><X size={14} /></button>
      </div>
      <div className="studio-comparison">
        <div className="studio-comparison-images">
          {showComparison && artwork && <ArtworkPreview src={studioImageUrl(artwork)} label={t('studio.before')} showLabel />}
          <ArtworkPreview key={`${image}/${previewAttempt}`} src={studioImageUrl(image, true)} label={label} showLabel={showComparison}
            disabled={candidateState !== 'ready'} onLoad={() => setCandidateState('ready')} onError={() => setCandidateState('failed')} />
        </div>
      </div>
      {candidateState === 'failed' && <div className="studio-actions">
        <p className="studio-error-text" role="alert">{t('studio.candidateLoadFailed')}</p>
        <button type="button" className="studio-button" onClick={() => {
          setCandidateState('loading');
          setPreviewAttempt(attempt => attempt + 1);
        }}>{t('studio.retry')}</button>
      </div>}
      {(job.error || job.stale) && <p className="studio-error-text" role="status">{job.error || t('studio.staleImage')}</p>}
      <div className="studio-candidate-details">
        <details>
          <summary>{t(job.proposedScene === undefined ? 'studio.scene' : 'studio.proposedScene')}</summary>
          <p>{direction || t('studio.noSceneDirection')}</p>
        </details>
        {artwork && <button type="button" className="studio-rail-button" aria-pressed={showComparison}
          onClick={() => setComparing(value => !value)}>{t('studio.compare')}</button>}
      </div>
      <div className="studio-actions">
        <button type="button" className="studio-button studio-button--primary" disabled={!candidateReady || busy} onClick={accept}>
          <Check size={14} />{t('studio.adoptVersion')}
        </button>
        <button type="button" className="studio-button" disabled={!canRefine || !candidateReady} aria-pressed={selected}
          onClick={refine}>{t('studio.refineVersion')}</button>
        <button type="button" className="studio-rail-button" disabled={!canDraw || !candidateReady} onClick={another}>
          {t('studio.anotherVersion')}
        </button>
      </div>
    </li>
  );
}

export function PageIllustrations({ page, artwork, jobs, queue, ready, busy, selectedBaseId, focusFeedback, draw }: {
  page: StudioPageContext;
  artwork?: string;
  jobs: IllustrationJob[];
  queue: ReturnType<typeof useIllustrationQueue>;
  ready: boolean;
  busy: boolean;
  selectedBaseId?: string;
  focusFeedback: (base?: IllustrationJob) => void;
  draw: (base?: IllustrationJob) => void;
}) {
  const { t } = useTranslation();
  const outstanding = jobs.filter(job => job.status !== 'applied' && job.status !== 'kept')
    .sort((first, second) => second.variant - first.variant);
  const canDraw = ready && !busy;
  return (
    <section className="studio-page-art" aria-label={t('studio.pageIllustrations')} data-studio-page-art={page.id}>
      <div className="studio-current-art">
        {artwork && <ArtworkPreview key={artwork} src={studioImageUrl(artwork)} label={t('studio.before')} />}
        <div className="studio-current-art-summary">
          <strong>{t(artwork ? 'studio.before' : 'studio.pending')}</strong>
          <div className="studio-actions">
            {artwork ? <>
              <button type="button" className="studio-button" disabled={!ready} onClick={() => focusFeedback()}>
                {t('studio.refineVersion')}
              </button>
              <button type="button" className="studio-rail-button" disabled={!canDraw} onClick={() => draw()}>
                {t('studio.anotherVersion')}
              </button>
            </> : <button type="button" className="studio-button" disabled={!canDraw} onClick={() => draw()}>
              <ImagePlus size={14} />{t('studio.generateThisPage')}
            </button>}
          </div>
        </div>
      </div>
      {queue.notice && <p className="studio-error-text" role="alert">{queue.notice}</p>}
      {outstanding.length > 0 && <ol className="studio-queue-list">
        {outstanding.map(job => job.status === 'review' && job.candidate ? (
          <IllustrationCandidate key={`${job.id}/${job.candidate}`} job={job} image={job.candidate} artwork={artwork}
            canDraw={canDraw} canRefine={ready} busy={busy} selected={selectedBaseId === job.id}
            refine={() => focusFeedback(job)} another={() => draw(job)} accept={() => void queue.accept(job)} keep={() => queue.keep(job)} />
        ) : (
          <li key={job.id} className="studio-queue-row" data-studio-job={job.id} data-status={job.status} tabIndex={-1}>
            <div className="studio-queue-job">
              <strong>{t('studio.candidateVersion', { number: job.variant })}</strong>
              <JobStatus job={job} paused={job.status === 'queued' && queue.paused} />
              {job.status === 'drawing' && !queue.paused && <button type="button" className="studio-button" onClick={queue.pause}>
                <Pause size={14} />{t('studio.pauseIllustration')}
              </button>}
              {job.status === 'queued' && queue.paused && <button type="button" className="studio-button" disabled={!ready}
                onClick={() => queue.resume()}><Play size={14} />{t('studio.resumeIllustration')}</button>}
              {job.status === 'failed' && <button type="button" className="studio-button" disabled={!canDraw}
                onClick={() => queue.retry(job)}><RefreshCw size={14} />{t('studio.retry')}</button>}
              {(job.status === 'queued' || job.status === 'failed') && <button type="button" className="studio-icon-button"
                title={t('studio.dismissVersion', { version: t('studio.candidateVersion', { number: job.variant }) })}
                aria-label={t('studio.dismissVersion', { version: t('studio.candidateVersion', { number: job.variant }) })}
                onClick={() => queue.dismiss(job)}><X size={14} /></button>}
            </div>
            {job.error && <p className="studio-error-text" role="status">{job.error}</p>}
          </li>
        ))}
      </ol>}
    </section>
  );
}
