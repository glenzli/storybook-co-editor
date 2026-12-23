import { useLayoutEffect, useRef, useState } from 'react';
import { Check, Copy, Eraser, ImagePlus, Images, Pause, Play, RefreshCw, X, ZoomIn } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { regionLabel } from '../canvas-tools/compositionGeometry';
import type { StudioImageRegionContext, StudioPageContext } from '../../storyboard/contract';
import type { WorkspaceAssets } from '../../project/instance';
import { StudioElapsedTime } from './StudioElapsedTime';
import { DirectionField, type StudioDirectionDraft } from './StudioPanels';
import { describeStudioPage } from './studioRequests';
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

function IllustrationCandidate({ assets, job, image, artwork, canDraw, canRefine, busy, selected, refine, another, accept, keep, retry }: {
  assets: WorkspaceAssets;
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
  retry: () => void;
}) {
  const { t } = useTranslation();
  const [candidateState, setCandidateState] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [comparing, setComparing] = useState(false);
  const [previewAttempt, setPreviewAttempt] = useState(0);
  const label = t('studio.candidateVersion', { number: job.variant });
  const showComparison = comparing && Boolean(artwork);
  const candidateReady = candidateState === 'ready' && !job.stale;
  const direction = job.proposedScene ?? job.region?.scene ?? job.page.scene;
  return (
    <li className="studio-queue-row studio-candidate" data-studio-job={job.id} data-studio-candidate={job.variant}
      data-studio-image-model={job.selection?.model} data-studio-image-provider="codex"
      data-status={job.stale ? 'stale' : job.status} data-feedback-base={selected || undefined} tabIndex={-1} aria-label={label}>
      <div className="studio-queue-job">
        <strong>{label}</strong>
        <JobStatus job={job} />
        <button type="button" className="studio-icon-button" title={t('studio.dismissVersion', { version: label })}
          aria-label={t('studio.dismissVersion', { version: label })} onClick={keep}><X size={14} /></button>
      </div>
      {job.stale && <>
        <p className="studio-error-text" role="status">{job.error || t('studio.staleImage')}</p>
        <div className="studio-actions">
          <button type="button" className="studio-button studio-button--primary" disabled={!canDraw}
            data-studio-retry-current-page onClick={retry}><RefreshCw size={14} />{t('studio.retryLatestPage')}</button>
        </div>
      </>}
      <div className="studio-comparison">
        <div className="studio-comparison-images">
          {showComparison && artwork && <ArtworkPreview src={assets.image(artwork)} label={t('studio.before')} showLabel />}
          <ArtworkPreview key={`${image}/${previewAttempt}`} src={assets.generated(image)} label={label} showLabel={showComparison}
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
      {job.error && !job.stale && <p className="studio-error-text" role="status">{job.error}</p>}
      <div className="studio-candidate-details">
        <details>
          <summary>{t(job.proposedScene === undefined ? 'studio.scene' : 'studio.proposedScene')}</summary>
          <p>{direction || t('studio.noSceneDirection')}</p>
        </details>
        {artwork && <button type="button" className="studio-rail-button" aria-pressed={showComparison}
          onClick={() => setComparing(value => !value)}>{t('studio.compare')}</button>}
      </div>
      {!job.stale && <div className="studio-actions">
        <button type="button" className="studio-button studio-button--primary" disabled={!candidateReady || busy} onClick={accept}>
          <Check size={14} />{t('studio.adoptVersion')}
        </button>
        <button type="button" className="studio-button" disabled={!canRefine || !candidateReady} aria-pressed={selected}
          onClick={refine}>{t('studio.refineVersion')}</button>
        <button type="button" className="studio-rail-button" disabled={!canDraw || !candidateReady} onClick={another}>
          {t('studio.anotherVersion')}
        </button>
      </div>}
    </li>
  );
}

export function PageIllustrations({ assets, page, region, artwork, jobs, queue, ready, busy, selectedBaseId, focusFeedback, draw, saveScene,
  selectRegion, copyArtwork, clearArtwork }: {
  assets: WorkspaceAssets;
  page: StudioPageContext;
  region?: StudioImageRegionContext;
  artwork?: string;
  jobs: IllustrationJob[];
  queue: ReturnType<typeof useIllustrationQueue>;
  ready: boolean;
  busy: boolean;
  selectedBaseId?: string;
  focusFeedback: (base?: IllustrationJob, draft?: StudioDirectionDraft) => void;
  draw: (base?: IllustrationJob, draft?: StudioDirectionDraft) => void;
  saveScene?: (value: string, base: string) => boolean;
  selectRegion?: () => void;
  copyArtwork?: () => void;
  clearArtwork?: () => void;
}) {
  const { t } = useTranslation();
  const sceneDraft = useRef<(() => StudioDirectionDraft | null) | null>(null);
  const outstanding = jobs.filter(job => job.status !== 'applied' && job.status !== 'kept')
    .sort((first, second) => second.variant - first.variant);
  const canDraw = ready && !busy;
  const requestDrawing = (base?: IllustrationJob) => draw(base, sceneDraft.current?.() ?? undefined);
  const requestFeedback = (base?: IllustrationJob) => focusFeedback(base, sceneDraft.current?.() ?? undefined);
  const name = region ? regionLabel(region, t) : undefined;
  return (
    <section className="studio-page-art" aria-label={region ? t('studio.regionIllustrations', { name }) : t('studio.pageIllustrations')}
      data-studio-page-art={page.id} data-studio-region-art={region?.id}>
      {region && <>
        <strong>{name}</strong>
        <DirectionField regionId={region.id} value={region.scene} label={t('studio.scene')} placeholder={t('studio.sceneHint')}
          conflict={t('studio.sceneChanged')} saveLabel={t('studio.saveScene')} maxLength={4000}
          fitContents draftRef={sceneDraft} save={saveScene ?? (() => false)} onFocus={selectRegion} />
      </>}
      <div className="studio-current-art">
        {artwork && <ArtworkPreview key={artwork} src={assets.image(artwork)} label={t('studio.before')} />}
        <div className="studio-current-art-summary">
          <div className="studio-current-art-heading">
            <strong>{t(artwork ? 'studio.before' : 'studio.pending')}</strong>
            {artwork && (copyArtwork || clearArtwork) && <div className="studio-actions">
              {copyArtwork && <button type="button" className="studio-icon-button" data-studio-copy-artwork
                title={t('sidebar.copyImage')} aria-label={t('sidebar.copyImage')} onClick={copyArtwork}><Copy size={14} aria-hidden="true" /></button>}
              {clearArtwork && <button type="button" className="studio-icon-button" data-studio-clear-artwork
                title={t('layout.clearArtwork')} aria-label={t('layout.clearArtwork')} onClick={clearArtwork}><Eraser size={14} aria-hidden="true" /></button>}
            </div>}
          </div>
          <div className="studio-actions">
            {artwork ? <>
              <button type="button" className="studio-button" disabled={!ready} title={!ready ? t('studio.unavailableQueue') : undefined} onClick={() => requestFeedback()}>
                {t('studio.refineVersion')}
              </button>
              <button type="button" className="studio-rail-button" disabled={!canDraw} title={!ready ? t('studio.unavailableQueue') : undefined} onClick={() => requestDrawing()}>
                {t('studio.anotherVersion')}
              </button>
            </> : <button type="button" className="studio-button" disabled={!canDraw} title={!ready ? t('studio.unavailableQueue') : undefined} onClick={() => requestDrawing()}>
              <ImagePlus size={14} />{t(region ? 'studio.generateThisRegion' : 'studio.generateThisPage')}
            </button>}
          </div>
        </div>
      </div>
      {queue.notice && <p className={queue.noticeSuccess ? 'studio-help' : 'studio-error-text'}
        role={queue.noticeSuccess ? 'status' : 'alert'}>{queue.notice}</p>}
      {outstanding.length > 0 && <ol className="studio-queue-list">
        {outstanding.map(job => job.status === 'review' && job.candidate ? (
          <IllustrationCandidate key={`${job.id}/${job.candidate}`} assets={assets} job={job} image={job.candidate} artwork={artwork}
            canDraw={canDraw} canRefine={ready} busy={busy} selected={selectedBaseId === job.id}
            refine={() => requestFeedback(job)} another={() => requestDrawing(job)} accept={() => void queue.accept(job)} keep={() => queue.keep(job)}
            retry={() => queue.retry(job)} />
        ) : (
          <li key={job.id} className="studio-queue-row" data-studio-job={job.id} data-studio-image-model={job.selection?.model} data-studio-image-provider="codex" data-status={job.status} tabIndex={-1}>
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

/** Deleted pages and jobs from the previous content language remain dismissible. */
export function UnavailableIllustrations({ jobs, queue, language }: {
  jobs: IllustrationJob[];
  queue: ReturnType<typeof useIllustrationQueue>;
  language: string;
}) {
  const { t } = useTranslation();
  if (!jobs.length) return null;
  return <section className="studio-page-art" aria-label={t('studio.unavailableIllustrations')}>
    <strong>{t('studio.unavailableIllustrations')}</strong>
    <ol className="studio-queue-list">
      {jobs.map(job => <li key={job.id} className="studio-queue-row" data-studio-unavailable-job={job.id}>
        <div className="studio-queue-job">
          <strong>{describeStudioPage(t, job.page)}{job.region && ` · ${regionLabel(job.region, t)}`} · {t('studio.candidateVersion', { number: job.variant })}</strong>
          <button type="button" className="studio-icon-button" disabled={job.status === 'drawing' || job.status === 'applying'}
            aria-label={t('studio.dismissVersion', { version: t('studio.candidateVersion', { number: job.variant }) })}
            onClick={() => queue.dismiss(job)}><X size={14} /></button>
        </div>
        <p className="studio-error-text">{job.language !== language
          ? t('studio.illustrationRetryLanguage', { language: job.language })
          : t(job.region ? 'studio.illustrationRegionMissing' : 'studio.illustrationPageMissing')}</p>
      </li>)}
    </ol>
  </section>;
}
