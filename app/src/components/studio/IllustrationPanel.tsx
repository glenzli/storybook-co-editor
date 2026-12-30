import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronRight, Copy, Eraser, ImagePlus, Images, Maximize2, Minimize2, Pin, PinOff, RefreshCw, Square, Workflow, X, ZoomIn, ZoomOut } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { regionLabel } from '../canvas-tools/compositionGeometry';
import { MAX_ILLUSTRATION_ATTEMPTS, type IllustrationAutoRefine, type StudioImageRegionContext, type StudioPageContext } from '../../storyboard/contract';
import type { WorkspaceAssets } from '../../project/instance';
import { isIllustrationLockedRequirements, MAX_ILLUSTRATION_REQUIREMENT_LENGTH } from '../../project/storyboard';
import { StudioElapsedTime } from './StudioElapsedTime';
import { IllustrationDirectionField, type StudioDirectionDraft, type StudioDirectionDraftControl } from './StudioPanels';
import { describeStudioPage } from './studioRequests';
import { canAdoptReviewedAttempt, canTryFullFrameIllustrationPreview, illustrationScopeHeld, renderedIllustrationAttemptCount,
  sceneForIllustrationAdoption, type IllustrationJob, type useIllustrationQueue } from './useIllustrationQueue';
import { DEFAULT_AUTO_REFINEMENT_ATTEMPTS, type IllustrationAttempt, type RefinementProgress, type RestyleDimension } from './illustrationRefinement';
import { retireMatchingIllustrationDraft } from './illustrationRestyle';
import type { IllustrationNotificationPreview } from './illustrationNotifications';

const statusKeys = {
  queued: 'studio.queued', drawing: 'studio.drawing', applying: 'studio.applying', review: 'studio.needsReview',
  applied: 'studio.complete', kept: 'studio.skipped', failed: 'studio.failed',
} as const;

export function AutoRefinementControl(props: { limit: number; onLimitChange: (limit: number) => void } & (
  { mode?: 'optional'; enabled: boolean; onToggle: (enabled: boolean) => void } | { mode: 'reviewed' }
)) {
  const { t } = useTranslation();
  const reviewed = props.mode === 'reviewed';
  const tooltipId = useId();
  const anchor = useRef<HTMLSpanElement>(null);
  const [position, setPosition] = useState<{ left: number; top: number; width: number; above: boolean } | null>(null);
  const reposition = useCallback(() => {
    const bounds = anchor.current?.getBoundingClientRect();
    if (!bounds || bounds.bottom < 0 || bounds.top > window.innerHeight) { setPosition(null); return; }
    const width = Math.min(244, Math.max(0, window.innerWidth - 24));
    const above = bounds.bottom + 100 > window.innerHeight;
    setPosition({ width, above, left: Math.max(12, Math.min(bounds.left, window.innerWidth - width - 12)),
      top: above ? bounds.top - 6 : bounds.bottom + 6 });
  }, []);
  const visible = position !== null;
  useEffect(() => {
    if (!visible) return;
    const dismissOnEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      setPosition(null);
    };
    window.addEventListener('keydown', dismissOnEscape, true);
    window.addEventListener('resize', reposition);
    document.addEventListener('scroll', reposition, true);
    return () => {
      window.removeEventListener('keydown', dismissOnEscape, true);
      window.removeEventListener('resize', reposition);
      document.removeEventListener('scroll', reposition, true);
    };
  }, [reposition, visible]);
  const tooltip = <span id={tooltipId} className="studio-auto-refine-tooltip" role="tooltip" data-studio-auto-refine-tooltip
    style={position ? { left: position.left, top: position.top, width: position.width, transform: position.above ? 'translateY(-100%)' : undefined } : undefined}
    hidden={!visible}>{t(reviewed ? 'studio.continuous.budgetHint' : 'studio.autoRefine.hint')}</span>;
  return <span ref={anchor} className="studio-auto-refine-control" onPointerEnter={reposition}
    onPointerLeave={() => { if (!anchor.current?.contains(document.activeElement)) setPosition(null); }}
    onFocus={reposition} onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setPosition(null); }}>
    {!reviewed && <label className="studio-auto-refine-label">
      <input type="checkbox" checked={props.enabled} onChange={event => props.onToggle(event.currentTarget.checked)}
        data-studio-auto-refine aria-describedby={tooltipId} />
      {t('studio.autoRefine.label')}
    </label>}
    {(reviewed || props.enabled) && <select value={props.limit} onChange={event => props.onLimitChange(Number(event.currentTarget.value))}
      data-studio-auto-refine-limit={reviewed ? undefined : true} data-studio-continuous-budget={reviewed || undefined}
      aria-label={t(reviewed ? 'studio.continuous.budgetLabel' : 'studio.autoRefine.limitLabel')} aria-describedby={tooltipId}>
      {Array.from({ length: MAX_ILLUSTRATION_ATTEMPTS }, (_, index) => <option key={index + 1} value={index + 1}>
        {t(reviewed ? 'studio.continuous.budgetShort' : 'studio.autoRefine.limitImages', { count: index + 1 })}
      </option>)}
    </select>}
    {typeof document === 'undefined' ? tooltip : createPortal(tooltip, document.body)}
  </span>;
}

interface NotificationPreviewProps {
  notificationPreview?: IllustrationNotificationPreview;
  onFinishNotificationPreview?: (request: number, failed: boolean) => void;
}

interface ArtworkPreviewImage { src: string; label: string; aspectRatio?: number }

const ARTWORK_PREVIEW_SCALES = [50, 75, 100, 125, 150, 200, 300, 400];
const ARTWORK_PREVIEW_FIT = ARTWORK_PREVIEW_SCALES.indexOf(100);

function artworkAspectRatio(image: HTMLImageElement) {
  return image.naturalWidth > 0 && image.naturalHeight > 0 ? image.naturalWidth / image.naturalHeight : undefined;
}

export function ArtworkPreviewDialog({ image, notification, close, fail }: {
  image: ArtworkPreviewImage;
  notification?: IllustrationNotificationPreview;
  close: () => void;
  fail?: () => void;
}) {
  const { t } = useTranslation();
  const dialog = useRef<HTMLDialogElement>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const [scaleIndex, setScaleIndex] = useState(ARTWORK_PREVIEW_FIT);
  const [expanded, setExpanded] = useState(false);
  const [failed, setFailed] = useState(false);
  const [aspectRatio, setAspectRatio] = useState(image.aspectRatio);
  useLayoutEffect(() => {
    if (dialog.current && !dialog.current.open) dialog.current.showModal();
  }, []);
  const scale = ARTWORK_PREVIEW_SCALES[scaleIndex];
  const sizeLabel = t(expanded ? 'studio.artworkPreview.restore' : 'studio.artworkPreview.expand');
  const style = { '--studio-preview-scale': scale / 100, '--studio-preview-aspect': aspectRatio } as CSSProperties;
  return <dialog ref={dialog} className="studio-zoom-dialog studio-artwork-preview-dialog" aria-label={image.label}
    data-studio-illustration-zoom data-studio-preview-scale={scale} data-studio-preview-expanded={expanded}
    data-studio-notification-preview={notification?.jobId} data-studio-notification-preview-request={notification?.request}
    onCancel={event => { if (event.target === event.currentTarget) event.stopPropagation(); }}
    onClose={event => {
      if (event.target !== event.currentTarget) return;
      event.stopPropagation();
      close();
    }}>
    <header>
      <strong>{image.label}</strong>
      <div className="studio-zoom-actions" role="group" aria-label={t('studio.artworkPreview.controls')}>
        <button type="button" className="studio-icon-button" title={t('studio.artworkPreview.zoomOut')}
          aria-label={t('studio.artworkPreview.zoomOut')} data-studio-preview-zoom-out
          disabled={failed || scaleIndex === 0} onClick={() => setScaleIndex(index => index - 1)}>
          <ZoomOut size={16} aria-hidden="true" />
        </button>
        <button type="button" className="studio-rail-button studio-artwork-preview-fit" title={t('editor.fitWindow')}
          aria-label={t('studio.artworkPreview.scaleAndFit', { scale })} disabled={failed} data-studio-preview-fit
          onClick={() => { setScaleIndex(ARTWORK_PREVIEW_FIT); viewport.current?.scrollTo(0, 0); }}>{scale}%</button>
        <button type="button" className="studio-icon-button" title={t('studio.artworkPreview.zoomIn')}
          aria-label={t('studio.artworkPreview.zoomIn')} data-studio-preview-zoom-in
          disabled={failed || scaleIndex === ARTWORK_PREVIEW_SCALES.length - 1} onClick={() => setScaleIndex(index => index + 1)}>
          <ZoomIn size={16} aria-hidden="true" />
        </button>
        <button type="button" className="studio-icon-button" title={sizeLabel} aria-label={sizeLabel} aria-pressed={expanded}
          data-studio-preview-expand onClick={() => setExpanded(value => !value)}>
          {expanded ? <Minimize2 size={16} aria-hidden="true" /> : <Maximize2 size={16} aria-hidden="true" />}
        </button>
        <button type="button" className="studio-icon-button" title={t('common.close')} aria-label={t('common.close')}
          onClick={() => dialog.current?.close()}><X size={16} aria-hidden="true" /></button>
      </div>
    </header>
    <div ref={viewport} className="studio-artwork-preview-scroll" role="region" aria-label={t('studio.artworkPreview.imageArea')}
      tabIndex={0} data-studio-preview-scroll>
      <div className="studio-artwork-preview-stage">
        {failed ? <p className="studio-help" role="status">{t('studio.artworkPreview.loadFailed')}</p>
          : <img src={image.src} alt={image.label} style={style} data-studio-preview-image
            onLoad={event => setAspectRatio(artworkAspectRatio(event.currentTarget))}
            onError={() => { setFailed(true); fail?.(); }} />}
      </div>
    </div>
  </dialog>;
}

export function ArtworkPreview({ src, label, showLabel = false, onLoad, onError, disabled,
  notificationPreview, onFinishNotificationPreview }: NotificationPreviewProps & {
  src: string;
  label: string;
  showLabel?: boolean;
  onLoad?: () => void;
  onError?: () => void;
  disabled?: boolean;
}) {
  const { t } = useTranslation();
  const [opened, setOpened] = useState<ArtworkPreviewImage | null>(null);
  const [load, setLoad] = useState<{ src: string; aspectRatio?: number } | null>(null);
  const preview = useRef<HTMLImageElement>(null);
  const notificationRequest = notificationPreview?.request;
  const currentImage = load?.src === src ? load : null;
  const reportLoad = useCallback((image: HTMLImageElement) => {
    const aspectRatio = artworkAspectRatio(image);
    setLoad({ src, aspectRatio });
    if (aspectRatio) onLoad?.();
    else onError?.();
  }, [onError, onLoad, src]);
  useLayoutEffect(() => {
    const image = preview.current;
    if (!currentImage && image?.complete) reportLoad(image);
    if (notificationRequest !== undefined && currentImage && !currentImage.aspectRatio) onFinishNotificationPreview?.(notificationRequest, true);
  }, [currentImage, notificationRequest, onFinishNotificationPreview, reportLoad]);
  const notified = notificationPreview && currentImage?.aspectRatio ? notificationPreview : undefined;
  const zoomImage = notified ? { src, label, aspectRatio: currentImage?.aspectRatio } : opened;
  const enlargeLabel = t('studio.enlargeImage', { image: label });
  return (
    <figure>
      <button type="button" className="studio-artwork-zoom" disabled={disabled} title={enlargeLabel} aria-label={enlargeLabel}
        data-studio-open-artwork-preview onClick={() => setOpened({ src, label, aspectRatio: currentImage?.aspectRatio })}>
        <img key={src} ref={preview} src={src} alt="" onLoad={event => reportLoad(event.currentTarget)} onError={() => {
          setLoad({ src });
          onError?.();
        }} />
        <span className="studio-zoom-icon"><ZoomIn size={15} aria-hidden="true" /></span>
      </button>
      {showLabel && <figcaption>{label}</figcaption>}
      {zoomImage && <ArtworkPreviewDialog key={notified?.request ?? 'manual'} image={zoomImage} notification={notified}
        close={() => {
          setOpened(null);
          if (notified) onFinishNotificationPreview?.(notified.request, false);
        }} fail={() => {
          onError?.();
          if (notified) onFinishNotificationPreview?.(notified.request, true);
        }} />}
    </figure>
  );
}

function refinementCompletion(progress?: RefinementProgress) {
  if (progress?.reason === 'blocked' && progress.editScope === 'hold') return 'hold';
  return progress?.reason === 'passed' && progress.checklist?.every(check => !check.required) ? 'finished' : progress?.reason;
}

function JobStatus({ job }: { job: IllustrationJob }) {
  const { t } = useTranslation();
  const inProgress = job.status === 'drawing' || job.status === 'applying';
  const auto = (job.autoRefine || job.restyle || job.continuity) && job.autoProgress;
  const autoLabel = auto && job.status !== 'applying' && (refinementCompletion(auto) ?? auto.phase);
  const stopState = job.status === 'applying' || (job.stopState === 'stopping' && job.status !== 'drawing') ? undefined : job.stopState;
  const rendered = !inProgress && renderedIllustrationAttemptCount(job);
  const label = job.stale ? t('studio.staleVersion') : stopState ? t(stopState === 'stopping' ? 'studio.stoppingIllustration' : 'studio.stoppedIllustration')
    : rendered ? t('studio.illustrationAttempts.rendered', { count: rendered })
    : autoLabel ? t(job.restyle && autoLabel === 'planning' ? 'studio.restyle.planning'
    : job.continuity ? `studio.continuous.status.${autoLabel}` : `studio.autoRefine.${autoLabel}`, {
    attempt: auto?.attempt, limit: auto?.editScope === 'split' ? 1 : job.restyle?.maxAttempts ?? job.continuity?.maxAttempts ?? job.autoRefine?.maxAttempts,
  }) : t(statusKeys[job.status]);
  return <>
    {inProgress ? <span className="studio-spinner" aria-hidden="true" />
      : job.status === 'applied' ? <Check size={15} aria-hidden="true" /> : <Images size={15} aria-hidden="true" />}
    <span className="studio-help studio-job-status" role={inProgress || auto || stopState ? 'status' : undefined}
      data-studio-illustration-stop-state={stopState}
      data-studio-auto-refine-phase={job.autoRefine ? auto?.phase ?? 'queued' : undefined}
      data-studio-auto-refine-attempt={job.autoRefine ? auto?.attempt ?? 0 : undefined}
      data-studio-restyle-phase={job.restyle ? auto?.phase ?? 'queued' : undefined}
      data-studio-restyle-attempt={job.restyle ? auto?.attempt ?? 0 : undefined}
      data-studio-continuous-phase={job.continuity ? auto?.phase ?? 'queued' : undefined}
      data-studio-continuous-attempt={job.continuity ? auto?.attempt ?? 0 : undefined}>
      {label}
    </span>
    {inProgress && job.startedAt !== undefined && <StudioElapsedTime key={job.startedAt} startedAt={job.startedAt} />}
  </>;
}

function IllustrationStopButton({ job, stop }: { job: IllustrationJob; stop: (id: string) => void }) {
  const { t } = useTranslation();
  return job.status === 'drawing' && <button type="button" className="studio-button" disabled={job.stopState === 'stopping'}
    data-studio-stop-illustration={job.id} onClick={() => stop(job.id)}>
    <Square size={12} aria-hidden="true" />{t('studio.stopIllustration')}
  </button>;
}

function IllustrationHoldRecovery({ job, ready, canDraw, tryPreview, clarify }: {
  job: IllustrationJob; ready: boolean; canDraw: boolean; tryPreview: () => void; clarify: () => void;
}) {
  const { t } = useTranslation();
  if (!illustrationScopeHeld(job)) return null;
  const canPreview = canTryFullFrameIllustrationPreview(job);
  return <div className="studio-auto-refine-feedback" data-studio-illustration-scope-hold>
    <p className="studio-help">{t('studio.continuous.holdRecovery.notDrawn')}{' '}
      {job.continuity?.protectUnchangedAreas && !job.continuity.fullFramePreview
        && <>{t('studio.continuous.holdRecovery.protectedArea')}{' '}</>}
      {job.continuity?.fullFramePreview ? t('studio.continuous.holdRecovery.stillHeld')
        : canPreview ? t('studio.continuous.holdRecovery.previewHint') : null}</p>
    <div className="studio-actions">
      {canPreview && <button type="button" className="studio-button" disabled={!canDraw} data-studio-try-full-frame-preview
        onClick={tryPreview}>{t('studio.continuous.holdRecovery.preview')}</button>}
      <button type="button" className="studio-rail-button" disabled={!ready} data-studio-clarify-illustration-edit
        onClick={clarify}>{t('studio.continuous.holdRecovery.clarify')}</button>
    </div>
  </div>;
}

export function AutoRefinementFeedback({ job, attempt, showChecklist = false }: {
  job: IllustrationJob; attempt?: IllustrationAttempt; showChecklist?: boolean;
}) {
  const { t } = useTranslation();
  const progress = job.autoProgress;
  if (!progress?.checklist) return null;
  const checklist = progress.checklist;
  const best = progress.best;
  const checks = attempt ? attempt.status === 'reviewed' ? attempt.review.checks : undefined
    : progress.phase === 'finished' ? best?.review?.checks ?? progress.latest?.checks : progress.latest?.checks;
  const missing = checks && checklist.filter((check, index) => check.required && checks[index].status === 'fix');
  const regression = attempt ? attempt.status === 'reviewed' ? attempt.regressed[0] : undefined : progress.latest?.regressed[0];
  const comparison = attempt?.status === 'reviewed' ? attempt.review.comparison : undefined;
  const assessment = attempt?.status === 'reviewed' ? attempt.review.baselineAssessment : undefined;
  const rendered = attempt ?? (progress.phase === 'finished' ? best : undefined);
  const editScope = rendered ? rendered.editRects?.length ? 'split' : rendered.editRect ? 'local' : 'full' : progress.editScope;
  const dimensionStatus = (dimension: RestyleDimension) => {
    if (!checks) return 'pending';
    const verdicts = checklist.flatMap((check, index) => check.required && check.dimension === dimension ? [checks[index].status] : []);
    return !verdicts.length ? 'reviewed' : verdicts.includes('fix') ? 'fix' : verdicts.includes('uncertain') ? 'uncertain' : 'pass';
  };
  const checkList = checks && <>
    {job.restyle && <p className="studio-help">{t(`studio.restyle.source.${job.restyle.styleSource}`)}</p>}
    {comparison && <p className="studio-help" data-studio-illustration-comparison={comparison.verdict}>
      {t(editScope === 'split' && comparison.verdict !== 'better' ? `studio.continuous.splitReview.${comparison.verdict}`
        : `studio.illustrationAttempts.comparison.${comparison.verdict}`)} · {comparison.reason}
    </p>}
    <ul>{checklist.map((check, index) => <li key={check.id}>
      <span className="studio-auto-refine-check" data-check-status={checks[index].status}>
        {t(!check.required && checks[index].status === 'fix' ? 'studio.autoRefine.difference' : `studio.autoRefine.check.${checks[index].status}`)}
      </span>
      <div className="min-w-0">
        <span>{check.requirement}</span>
        <small className="studio-help block" data-studio-check-source={check.source} data-studio-check-priority={check.required ? 'required' : 'advisory'}>
          {check.source && <>{t(`studio.autoRefine.source.${check.source}`)} · </>}{t(check.required ? 'studio.autoRefine.required' : 'studio.autoRefine.advisory')}
        </small>
        {check.source === 'request' && check.quote && <q className="studio-help block whitespace-pre-wrap" data-studio-check-quote>{check.quote}</q>}
        {checks[index].observation && <span className="studio-help block">{checks[index].observation}</span>}
      </div>
    </li>)}</ul>
  </>;
  return <div className="studio-auto-refine-feedback" data-studio-auto-refine-feedback>
    {job.continuity && editScope && <small className="studio-help" data-studio-continuous-scope={editScope}>
      {t(`studio.continuous.scope.${editScope}`)}
    </small>}
    {job.restyle && <div className="grid gap-0.5 text-xs" data-studio-restyle-checks>
      {(['structure', 'style'] as const).map(dimension => {
        const status = dimensionStatus(dimension);
        return <div className="flex items-center justify-between gap-2" key={dimension} data-studio-restyle-dimension={dimension}>
          <span>{t(`studio.restyle.dimension.${dimension}`)}</span>
          <span className="studio-auto-refine-check" data-check-status={status}>
            {t(status === 'pending' ? 'studio.restyle.notReviewed' : status === 'reviewed' ? 'studio.restyle.reviewed' : `studio.autoRefine.check.${status}`)}
          </span>
        </div>;
      })}
    </div>}
    {showChecklist && assessment && <ul aria-label={t('studio.illustrationBaseline.review')}>
      {[{ aspect: 'change', ...assessment.change }, ...assessment.aspects].map(({ aspect, status, observation }) => (
        <li key={aspect} data-studio-baseline-change={aspect === 'change' || undefined}
          data-studio-baseline-aspect={aspect === 'change' ? undefined : aspect}>
          <span className="studio-auto-refine-check" data-check-status={status}>
            {t(status === 'not_applicable' ? 'studio.illustrationBaseline.notApplicable' : `studio.autoRefine.check.${status}`)}
          </span>
          <div className="min-w-0"><span>{t(`studio.illustrationBaseline.aspect.${aspect}`)}</span>
            <small className="studio-help block">{observation}</small></div>
        </li>
      ))}
    </ul>}
    {regression && <p className="studio-help" data-studio-continuous-rollback={job.continuity || job.restyle ? true : undefined}>
      {t(attempt ? 'studio.illustrationAttempts.regression' : best ? 'studio.continuous.keptAttempt' : 'studio.continuous.keptSource',
        { attempt: best?.attempt, requirement: regression })}
    </p>}
    {!attempt && !job.baseline && progress.phase === 'finished' && !best && progress.reason === 'error' && <p className="studio-help">{t('studio.continuous.noReviewedCandidate')}</p>}
    {!attempt && !job.baseline && job.continuity && progress.phase === 'finished' && !best && checks && !regression && progress.reason !== 'error'
      && <p className="studio-help" data-studio-continuous-rollback>{t('studio.continuous.keptSourceWithoutImprovement')}</p>}
    {checks && missing && <>
      {!job.restyle && missing.length > 0 && <p className="studio-help" role="status">
        {t('studio.autoRefine.unmet', { requirement: missing[0].requirement })}
      </p>}
      {showChecklist ? checkList : <details open={job.continuity && job.status === 'failed' ? true : undefined}>
        <summary>{t('studio.autoRefine.feedback')}</summary>{checkList}
      </details>}
    </>}
  </div>;
}

function BaselineHoldNotice({ job }: { job: IllustrationJob }) {
  const { t } = useTranslation();
  const progress = job.autoProgress;
  const hold = progress?.phase === 'finished' ? progress.baselineHold : undefined;
  if (!hold || job.stale || job.status !== 'failed') return null;
  return <p className="studio-help" role="status" data-studio-baseline-hold={hold.reason}>
    {t(job.original ? 'studio.illustrationBaseline.keptArtwork' : 'studio.illustrationBaseline.noRecommendation')}{' '}
    {t(`studio.illustrationBaseline.hold.${hold.reason}`, { aspect: hold.aspect ? t(`studio.illustrationBaseline.aspect.${hold.aspect}`) : '' })}
  </p>;
}

function attemptVerdict(job: IllustrationJob, attempt: IllustrationAttempt) {
  if (wasAdoptedAttempt(job, attempt)) return job.manualAdoptedAttempt === undefined ? 'applied' : 'manuallyAdopted';
  if (attempt.status !== 'reviewed') return attempt.status;
  if (attempt.decision !== 'eligible') return attempt.decision;
  return canAdoptReviewedAttempt(job, attempt) ? 'best' : 'earlier';
}

function attemptImage(assets: WorkspaceAssets, job: IllustrationJob, attempt: IllustrationAttempt) {
  return job.status === 'applied' && job.candidate === attempt.candidate ? assets.image(attempt.candidate) : assets.generated(attempt.candidate);
}

function wasAdoptedAttempt(job: IllustrationJob, attempt: IllustrationAttempt) {
  return job.status === 'applied' && job.candidate === attempt.candidate
    && (job.manualAdoptedAttempt ?? job.autoProgress?.best?.attempt) === attempt.attempt;
}

function defaultIllustrationAttempt(job: IllustrationJob, attempts: IllustrationAttempt[]) {
  const preferred = job.autoProgress?.best ?? job.autoProgress?.preferred;
  return attempts.find(item => wasAdoptedAttempt(job, item))
    ?? attempts.find(item => item.attempt === preferred?.attempt)
    ?? attempts.find(item => item.status === 'reviewed') ?? attempts[0];
}

type CandidatePreviewQueue = Pick<ReturnType<typeof useIllustrationQueue>, 'updateCandidatePreview' | 'retry'>;

function useCandidatePreview(job: IllustrationJob, filename: string | undefined, image = '', queue?: CandidatePreviewQueue) {
  const preview = filename ? job.candidatePreviews?.[filename] : undefined;
  const src = image && preview?.revision ? `${image}?preview=${preview.revision}` : image;
  const key = `${job.id}/${src ?? ''}`;
  const [loaded, setLoaded] = useState<string | null>(null);
  const blocked = preview?.status === 'unavailable' || preview?.status === 'reloading';
  return {
    src, key, blocked, ready: loaded === key && !blocked,
    onLoad: () => {
      setLoaded(key);
      if (filename) queue?.updateCandidatePreview(job, filename, 'loaded');
    },
    onError: () => {
      setLoaded(value => value === key ? null : value);
      if (filename) queue?.updateCandidatePreview(job, filename, 'failed');
    },
  };
}

function CandidatePreviewRecovery({ job, filename, queue, canRedraw, onRedraw }: {
  job: IllustrationJob; filename: string; queue?: CandidatePreviewQueue; canRedraw: boolean; onRedraw?: () => void;
}) {
  const { t } = useTranslation();
  const unavailable = job.candidatePreviews?.[filename]?.status === 'unavailable';
  const adoptionError = job.status === 'review' && !job.stale && job.candidate === filename ? job.error : undefined;
  return <>
    {adoptionError && <p className="studio-error-text" role="alert" data-studio-adopt-image-error>{adoptionError}</p>}
    {unavailable && <>
      <p className="studio-error-text" role="alert" data-studio-candidate-unavailable>{t('studio.candidateUnavailable')}</p>
      {queue && <div className="studio-actions">
        <button type="button" className="studio-button" data-studio-reload-candidate-preview
          onClick={() => queue.updateCandidatePreview(job, filename, 'reload')}>{t('studio.reloadCandidatePreview')}</button>
        {(job.status === 'review' || job.status === 'failed') && <button type="button" className="studio-button" disabled={!canRedraw}
          data-studio-redraw-candidate onClick={() => { queue.retry(job, filename); onRedraw?.(); }}>{t('studio.redrawCandidate')}</button>}
      </div>}
    </>}
  </>;
}

interface AttemptActions {
  ready: boolean;
  busy: boolean;
  selected: boolean;
  adopt: () => void;
  continueEdit: () => void;
  draw: () => void;
}

function IllustrationAttemptActions({ job, attempt, imageReady, ready, busy, selected, adopt, continueEdit, draw }: AttemptActions & {
  job: IllustrationJob; attempt: IllustrationAttempt; imageReady: boolean;
}) {
  const { t } = useTranslation();
  if (!canAdoptReviewedAttempt(job, attempt)) return null;
  return <div className="studio-actions">
    <button type="button" className="studio-button studio-button--primary" data-studio-adopt-image disabled={!imageReady || busy}
      onClick={adopt}><Check size={14} aria-hidden="true" />{t('studio.adoptVersion')}</button>
    <button type="button" className="studio-button" data-studio-continue-edit aria-pressed={selected}
      disabled={!ready || !imageReady} onClick={continueEdit}>{t('studio.continuous.edit')}</button>
    {!job.restyle && <button type="button" className="studio-rail-button" disabled={!ready || busy || !imageReady}
      onClick={draw}>{t('studio.anotherVersion')}</button>}
  </div>;
}

type AdoptRenderedAttempt = (job: IllustrationJob, attempt: IllustrationAttempt) => void;
type PinArtwork = { pinned: boolean; pending: boolean; apply: (job: IllustrationJob, filename: string, attempt?: number) => void };

function PinAttemptButton({ pin, disabled, onClick, attempt }: { pin: PinArtwork; disabled: boolean; onClick: () => void; attempt?: number }) {
  const { t } = useTranslation();
  const label = t(pin.pinned ? 'studio.illustrationBaseline.replaceAttempt' : 'studio.illustrationBaseline.setAttempt');
  return <button type="button" className="studio-button" title={label} aria-label={label}
    disabled={disabled || pin.pending} data-studio-pin-attempt={attempt ?? true} onClick={onClick}>
    <Pin size={14} aria-hidden="true" />{t(pin.pinned ? 'studio.illustrationBaseline.replace' : 'studio.illustrationBaseline.set')}
  </button>;
}

function ManualIllustrationAttemptAction({ job, attempt, imageReady, adopt }: {
  job: IllustrationJob;
  attempt: IllustrationAttempt;
  imageReady: boolean;
  adopt: AdoptRenderedAttempt;
}) {
  const { t } = useTranslation();
  const hintId = useId();
  const adopting = job.manualAdoptingAttempt === attempt.attempt;
  const available = job.manualAdoptionAvailable && !canAdoptReviewedAttempt(job, attempt) && attempt.status !== 'reviewing';
  const error = job.manualAdoptionError?.attempt === attempt.attempt ? job.manualAdoptionError.message : undefined;
  const hint = t('studio.illustrationAttempts.manualHint');
  return <>
    {(available || adopting) && <div className="studio-actions">
      <button type="button" className="studio-button" data-studio-adopt-attempt={attempt.attempt}
        disabled={!imageReady || adopting} aria-describedby={hintId} title={hint} onClick={() => adopt(job, attempt)}>
        {t(adopting ? 'studio.applying' : 'studio.illustrationAttempts.manualAdopt')}
      </button>
      <span id={hintId} className="sr-only">{hint}</span>
    </div>}
    {error && <p className="studio-error-text" role="alert" data-studio-adopt-attempt-error>{error}</p>}
  </>;
}

export function IllustrationProcessDialog({ assets, job, runs, initialAttempt, close, actions, adoptAttempt, pin, queue }: {
  assets: WorkspaceAssets;
  job: IllustrationJob;
  runs: IllustrationJob[];
  initialAttempt: number;
  close: () => void;
  actions?: AttemptActions;
  adoptAttempt?: AdoptRenderedAttempt;
  pin?: PinArtwork;
  queue?: CandidatePreviewQueue;
}) {
  const { t } = useTranslation();
  const dialog = useRef<HTMLDialogElement>(null);
  const [selection, setSelection] = useState({ jobId: job.id, attempt: initialAttempt });
  const [showStart, setShowStart] = useState(false);
  const comparisonId = useId();
  const selectedJob = runs.find(run => run.id === selection.jobId) ?? job;
  const attempts = selectedJob.autoProgress?.attempts ?? [];
  const attempt = attempts.find(item => item.attempt === selection.attempt) ?? defaultIllustrationAttempt(selectedJob, attempts);
  const reference = selectedJob.baseline?.reference;
  const startingDraft = reference || !selectedJob.original ? selectedJob.refinement?.candidateImage : undefined;
  const start = startingDraft ? assets.generated(startingDraft) : selectedJob.original ? assets.image(selectedJob.original) : undefined;
  const compareWithBaseline = Boolean(reference && (!showStart || !start));
  const before = reference && compareWithBaseline ? assets.image(reference) : start;
  const beforeLabel = t(compareWithBaseline ? 'studio.illustrationBaseline.label' : reference ? 'studio.illustrationBaseline.startingArtwork'
    : startingDraft ? 'studio.continuous.previousDraft' : 'studio.illustrationAttempts.original');
  const image = attempt && attemptImage(assets, selectedJob, attempt);
  const preview = useCandidatePreview(selectedJob, attempt?.candidate, image, queue);
  const title = t('studio.illustrationAttempts.process');
  const finished = refinementCompletion(selectedJob.autoProgress);
  useLayoutEffect(() => {
    if (dialog.current && !dialog.current.open) dialog.current.showModal();
  }, []);
  if (!attempt || !preview.src) return null;
  const number = t('studio.illustrationAttempts.number', { number: attempt.attempt });
  const checks = selectedJob.autoProgress?.checklist;
  const noted = attempt.status === 'reviewed' && checks && (checks.findIndex(check => attempt.regressed.includes(check.requirement)));
  const unmet = attempt.status === 'reviewed' && checks ? checks.findIndex((check, index) => check.required && attempt.review.checks[index]?.status !== 'pass') : -1;
  const observation = attempt.status === 'reviewed' ? attempt.review.checks[typeof noted === 'number' && noted >= 0 ? noted : unmet]?.observation : undefined;
  const hold = selectedJob.autoProgress?.baselineHold?.reason;
  const keptArtwork = selectedJob.status === 'failed' && selectedJob.original && selectedJob.autoProgress?.attempt === attempt.attempt
    && (hold === 'uncertain' || hold === 'missing' || selectedJob.autoProgress?.editScope === 'split');
  return <dialog ref={dialog} className="studio-zoom-dialog studio-illustration-process" data-studio-illustration-process-dialog
    aria-label={title} onClose={event => { if (event.target === event.currentTarget) close(); }}>
    <header><strong>{title}</strong><button type="button" className="studio-icon-button" aria-label={t('common.close')}
      onClick={() => dialog.current?.close()}><X size={16} aria-hidden="true" /></button></header>
    <div className="studio-illustration-process-body">
      {runs.length > 1 && <label className="studio-illustration-run-select">
        <span>{t('studio.illustrationAttempts.runs')}</span>
        <select value={selectedJob.id} data-studio-illustration-run onChange={event => {
          setSelection({ jobId: event.currentTarget.value, attempt: 0 });
          setShowStart(false);
        }}>
          {runs.map(run => <option key={run.id} value={run.id}>{t('studio.illustrationAttempts.run', { number: run.variant })}</option>)}
        </select>
      </label>}
      <div className="studio-illustration-attempt-choices" role="group" aria-label={t('studio.illustrationAttempts.choose')}>
        {attempts.map(item => <button key={item.attempt} type="button" className="studio-button" data-studio-illustration-attempt-choice={item.attempt}
          aria-pressed={item.attempt === attempt.attempt} onClick={() => setSelection({ jobId: selectedJob.id, attempt: item.attempt })}>
          {t('studio.illustrationAttempts.number', { number: item.attempt })}
        </button>)}
        <span className="studio-help" data-studio-illustration-attempt-verdict={attemptVerdict(selectedJob, attempt)}>
          {t(`studio.illustrationAttempts.status.${attemptVerdict(selectedJob, attempt)}`)}
        </span>
        {pin && <PinAttemptButton pin={pin} disabled={!preview.ready} attempt={attempt.attempt}
          onClick={() => pin.apply(selectedJob, attempt.candidate, attempt.attempt)} />}
      </div>
      {reference && start && <button type="button" className="studio-rail-button w-fit" aria-pressed={showStart}
        aria-controls={comparisonId} data-studio-compare-start onClick={() => setShowStart(value => !value)}>
        {t('studio.illustrationBaseline.startingArtwork')}
      </button>}
      <div id={comparisonId} className="studio-comparison-images studio-illustration-process-images" data-studio-illustration-process-comparison
        data-studio-process-comparison-source={before && (compareWithBaseline ? 'baseline' : 'start')}>
        {before && <ArtworkPreview key={`before/${before}`} src={before} label={beforeLabel} showLabel />}
        <ArtworkPreview key={preview.key} src={preview.src} label={number} showLabel disabled={!preview.ready}
          onLoad={preview.onLoad} onError={preview.onError} />
      </div>
      <CandidatePreviewRecovery job={selectedJob} filename={attempt.candidate} queue={queue}
        canRedraw={Boolean(actions?.ready && !actions.busy)} onRedraw={() => dialog.current?.close()} />
      <details data-studio-illustration-attempt-review>
        <summary>{t(keptArtwork ? 'studio.illustrationBaseline.reviewKeptArtwork' : 'studio.autoRefine.feedback')}</summary>
        {finished && <p className="studio-help">{t(selectedJob.continuity ? `studio.continuous.status.${finished}` : `studio.autoRefine.${finished}`)}</p>}
        {attempt.status !== 'reviewed' && <p className="studio-help">{t(`studio.illustrationAttempts.status.${attempt.status}`)}</p>}
        {observation && <p className="studio-help" data-studio-illustration-attempt-observation>{observation}</p>}
        {attempt.status === 'interrupted' && selectedJob.error && <p className="studio-help">{selectedJob.error}</p>}
        <AutoRefinementFeedback job={selectedJob} attempt={attempt} showChecklist />
      </details>
      {selectedJob.id === job.id && actions && <IllustrationAttemptActions {...actions} job={job} attempt={attempt} imageReady={preview.ready}
        continueEdit={() => { dialog.current?.close(); actions.continueEdit(); }} />}
      {adoptAttempt && <ManualIllustrationAttemptAction job={selectedJob} attempt={attempt} imageReady={preview.ready} adopt={adoptAttempt} />}
    </div>
  </dialog>;
}

function IllustrationAttemptsCard({ assets, job, runs, queue, ready, busy, focusFeedback, draw, adopt, selectedBaseId, pin,
  notificationPreview, onFinishNotificationPreview }: NotificationPreviewProps & {
  assets: WorkspaceAssets;
  job: IllustrationJob;
  runs: IllustrationJob[];
  queue: ReturnType<typeof useIllustrationQueue>;
  ready: boolean;
  busy: boolean;
  focusFeedback: () => void;
  draw: () => void;
  adopt: () => void;
  selectedBaseId?: string;
  pin: PinArtwork;
}) {
  const { t } = useTranslation();
  const [selected, setSelected] = useState<number | null>(null);
  const [processOpen, setProcessOpen] = useState(false);
  const attempts = job.autoProgress?.attempts ?? [];
  const notified = notificationPreview && attempts.find(attempt => attempt.candidate === notificationPreview.image);
  const attempt = notified ?? attempts.find(item => item.attempt === selected) ?? defaultIllustrationAttempt(job, attempts);
  const preview = useCandidatePreview(job, attempt?.candidate, attempt && attemptImage(assets, job, attempt), queue);
  if (!attempt || !preview.src) return null;
  const status = attemptVerdict(job, attempt);
  const title = t(job.restyle ? 'studio.restyle.candidate' : 'studio.candidateVersion', { number: job.variant });
  const number = t('studio.illustrationAttempts.number', { number: attempt.attempt });
  const viewProcess = t('studio.illustrationAttempts.process');
  const working = job.status === 'drawing' || job.status === 'applying';
  const actions = { ready, busy, selected: selectedBaseId === job.id, adopt, continueEdit: focusFeedback, draw };
  const adoptAttempt: AdoptRenderedAttempt = (selectedJob, selectedAttempt) => {
    void queue.acceptRenderedAttempt(selectedJob.id, selectedAttempt.attempt, selectedAttempt.candidate);
  };
  return <li className="studio-queue-row studio-candidate" tabIndex={-1} aria-label={title} data-studio-job={job.id}
    data-studio-rendered-attempts={attempts.length} data-studio-candidate={job.variant} data-studio-image-model={job.selection?.model}
    data-studio-image-provider="codex" data-status={job.stale ? 'stale' : job.status} data-feedback-base={selectedBaseId === job.id || undefined}
    data-studio-restyle={Boolean(job.restyle) || undefined} data-studio-continuous-edit={Boolean(job.continuity) || undefined}
    data-studio-manual-adopted-attempt={job.manualAdoptedAttempt}>
    <div className="studio-queue-job">
      <strong>{title}</strong><JobStatus job={job} />
      <IllustrationStopButton job={job} stop={queue.stopJob} />
      {!working && <button type="button" className="studio-icon-button" title={t('studio.dismissVersion', { version: title })}
        aria-label={t('studio.dismissVersion', { version: title })} onClick={() => queue.dismiss(job)}><X size={14} aria-hidden="true" /></button>}
    </div>
    <BaselineHoldNotice job={job} />
    <div className="studio-illustration-attempt-preview" data-studio-illustration-attempt-preview={attempt.attempt}>
      <ArtworkPreview key={preview.key} src={preview.src} label={number} notificationPreview={notified ? notificationPreview : undefined}
        onFinishNotificationPreview={onFinishNotificationPreview} disabled={!preview.ready}
        onLoad={preview.onLoad} onError={preview.onError} />
      <div className="studio-illustration-attempt-controls">
        <div className="studio-illustration-attempt-picker">
          {attempts.length > 1 ? <select value={attempt.attempt} aria-label={t('studio.illustrationAttempts.choose')}
            data-studio-illustration-attempt-select onChange={event => setSelected(Number(event.currentTarget.value))}>
            {attempts.map(item => <option key={item.attempt} value={item.attempt}>
              {t('studio.illustrationAttempts.number', { number: item.attempt })} · {t(`studio.illustrationAttempts.status.${attemptVerdict(job, item)}`)}
            </option>)}
          </select> : <span className="studio-help">{number} · <span data-studio-illustration-attempt-verdict={status}>
            {t(`studio.illustrationAttempts.status.${status}`)}</span></span>}
          <button type="button" className="studio-icon-button" data-studio-view-illustration-process
            title={viewProcess} aria-label={viewProcess} onClick={() => setProcessOpen(true)}>
            <Workflow size={16} aria-hidden="true" />
          </button>
        </div>
        {!preview.blocked && (job.status === 'failed' || job.stale || (job.status === 'review' && job.stopState === 'stopped'))
          && <button type="button" className="studio-rail-button" disabled={!ready || busy}
          data-studio-retry-current-page onClick={() => queue.retry(job)}>{t('studio.retry')}</button>}
      </div>
    </div>
    <CandidatePreviewRecovery job={job} filename={attempt.candidate} queue={queue} canRedraw={ready && !busy} />
    <IllustrationAttemptActions {...actions} job={job} attempt={attempt} imageReady={preview.ready} />
    <ManualIllustrationAttemptAction job={job} attempt={attempt} imageReady={preview.ready} adopt={adoptAttempt} />
    {processOpen && <IllustrationProcessDialog assets={assets} job={job} runs={runs} initialAttempt={attempt.attempt}
      close={() => setProcessOpen(false)} actions={actions} adoptAttempt={adoptAttempt} pin={pin} queue={queue} />}
  </li>;
}

function IllustrationCandidate({ assets, job, image, artwork, canDraw, canRefine, busy, selected, refine, another, accept, keep, queue, pin,
  notificationPreview, onFinishNotificationPreview }: NotificationPreviewProps & {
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
  queue: CandidatePreviewQueue;
  pin: PinArtwork;
}) {
  const { t } = useTranslation();
  const [comparing, setComparing] = useState(false);
  const preview = useCandidatePreview(job, image, assets.generated(image), queue);
  const label = t(job.restyle ? 'studio.restyle.candidate' : 'studio.candidateVersion', { number: job.variant });
  const previousDraft = job.continuity ? job.refinement?.candidateImage : undefined;
  const before = previousDraft ? assets.generated(previousDraft) : artwork ? assets.image(artwork) : undefined;
  const showComparison = comparing && Boolean(before);
  const candidateReady = preview.ready && !job.stale;
  const direction = job.proposedScene ?? job.region?.scene ?? job.page.scene;
  return (
    <li className="studio-queue-row studio-candidate" data-studio-job={job.id} data-studio-candidate={job.variant}
      data-studio-image-model={job.selection?.model} data-studio-image-provider="codex"
      data-studio-restyle={Boolean(job.restyle) || undefined}
      data-studio-continuous-edit={Boolean(job.continuity) || undefined}
      data-status={job.stale ? 'stale' : job.status} data-feedback-base={selected || undefined} tabIndex={-1} aria-label={label}>
      <div className="studio-queue-job">
        <strong>{label}</strong>
        <JobStatus job={job} />
        <button type="button" className="studio-icon-button" title={t('studio.dismissVersion', { version: label })}
          aria-label={t('studio.dismissVersion', { version: label })} onClick={keep}><X size={14} /></button>
      </div>
      {job.stale && <>
        <p className="studio-error-text" role="status">{job.error || t('studio.staleImage')}</p>
        {!preview.blocked && <div className="studio-actions">
          <button type="button" className="studio-button studio-button--primary" disabled={!canDraw}
            data-studio-retry-current-page onClick={() => queue.retry(job)}><RefreshCw size={14} />{t('studio.retryLatestPage')}</button>
        </div>}
      </>}
      <div className="studio-comparison">
        <div className="studio-comparison-images">
          {showComparison && before && <ArtworkPreview src={before} label={t(previousDraft ? 'studio.continuous.previousDraft' : 'studio.before')} showLabel />}
          <ArtworkPreview key={preview.key} src={preview.src} label={label} showLabel={showComparison}
            notificationPreview={notificationPreview} onFinishNotificationPreview={onFinishNotificationPreview}
            disabled={!preview.ready} onLoad={preview.onLoad} onError={preview.onError} />
        </div>
      </div>
      <CandidatePreviewRecovery job={job} filename={image} queue={queue} canRedraw={canDraw} />
      <AutoRefinementFeedback job={job} />
      <div className="studio-candidate-details">
        <details>
          <summary>{t(job.proposedScene === undefined ? 'studio.scene' : 'studio.proposedScene')}</summary>
          <p>{direction || t('studio.noSceneDirection')}</p>
        </details>
        {before && <button type="button" className="studio-rail-button" aria-pressed={showComparison} data-studio-compare-image
          onClick={() => setComparing(value => !value)}>{t('studio.compare')}</button>}
      </div>
      <div className="studio-actions"><PinAttemptButton pin={pin} disabled={!preview.ready}
        onClick={() => pin.apply(job, image)} /></div>
      {!job.stale && <div className="studio-actions">
        <button type="button" className="studio-button studio-button--primary" disabled={!candidateReady || busy} data-studio-adopt-image onClick={accept}>
          <Check size={14} />{t('studio.adoptVersion')}
        </button>
        <button type="button" className="studio-button" disabled={!canRefine || !candidateReady} aria-pressed={selected} data-studio-continue-edit
          onClick={refine}>{t('studio.continuous.edit')}</button>
        {!job.restyle && <button type="button" className="studio-rail-button" disabled={!canDraw || !candidateReady} onClick={another}>
          {t('studio.anotherVersion')}
        </button>}
      </div>}
    </li>
  );
}

function IllustrationLocks({ locks, disabled, save }: { locks: string[]; disabled: boolean; save: (locks: string[]) => boolean }) {
  const { t } = useTranslation();
  const [text, setText] = useState('');
  const next = [...locks, text.trim()];
  const canAdd = !disabled && isIllustrationLockedRequirements(next);
  return <div className="studio-auto-refine-feedback" data-studio-illustration-locks>
    <details>
      <summary>{t('studio.illustrationLocks.label')}</summary>
      {locks.length > 0 && <ul>{locks.map(detail => <li key={detail}>
        <span className="min-w-0">{detail}</span>
        <button type="button" className="studio-icon-button" disabled={disabled} data-studio-remove-lock
          title={t('studio.illustrationLocks.remove', { detail })} aria-label={t('studio.illustrationLocks.remove', { detail })}
          onClick={() => save(locks.filter(item => item !== detail))}><X size={12} aria-hidden="true" /></button>
      </li>)}</ul>}
      <form className="studio-field mt-1 grid-cols-[minmax(0,1fr)_auto] items-center" onSubmit={event => {
        event.preventDefault();
        if (canAdd && save(next)) setText('');
      }}>
        <input value={text} onChange={event => setText(event.currentTarget.value)} disabled={disabled}
          aria-label={t('studio.illustrationLocks.detail')} placeholder={t('studio.illustrationLocks.detail')}
          maxLength={MAX_ILLUSTRATION_REQUIREMENT_LENGTH} data-studio-lock-detail />
        <button type="submit" className="studio-button" disabled={!canAdd} data-studio-add-lock>{t('studio.illustrationLocks.add')}</button>
      </form>
    </details>
  </div>;
}

export function PageIllustrations({ assets, page, region, artwork, jobs, queue, ready, busy, selectedBaseId, focusFeedback, draw, saveScene,
  selectRegion, copyArtwork, clearArtwork, sceneDraftControl, notificationPreview, onFinishNotificationPreview }: NotificationPreviewProps & {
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
  draw: (base?: IllustrationJob, draft?: StudioDirectionDraft, autoRefine?: IllustrationAutoRefine) => boolean;
  saveScene?: (value: string, base: string) => boolean;
  sceneDraftControl?: StudioDirectionDraftControl;
  selectRegion?: () => void;
  copyArtwork?: () => void;
  clearArtwork?: () => void;
}) {
  const { t } = useTranslation();
  const sceneDraft = useRef<(() => StudioDirectionDraft | null) | null>(null);
  const protectionHintId = useId();
  const [autoRefine, setAutoRefine] = useState(false);
  const [limit, setLimit] = useState(DEFAULT_AUTO_REFINEMENT_ATTEMPTS);
  const regionId = region?.id;
  const baseline = queue.baselineFor(page.id, regionId);
  const pinPending = queue.baselinePending(page.id, regionId);
  const pinCurrentLabel = t(baseline ? 'studio.illustrationBaseline.replaceCurrent' : 'studio.illustrationBaseline.setCurrent');
  const clearBaselineLabel = t('studio.illustrationBaseline.clear');
  const pin: PinArtwork = { pinned: Boolean(baseline), pending: pinPending, apply: (job, filename, attempt) => {
    void queue.setIllustrationBaseline(page.id, regionId, { jobId: job.id, filename, attempt });
  } };
  const outstanding = jobs.filter(job => job.status !== 'applied' && job.status !== 'kept')
    .sort((first, second) => second.variant - first.variant);
  const previous = jobs.filter(job => (job.status === 'applied' || job.status === 'kept') && renderedIllustrationAttemptCount(job) > 0)
    .sort((first, second) => second.variant - first.variant);
  const canDraw = ready && !busy;
  const requestDrawing = (base?: IllustrationJob) => {
    if (draw(base, sceneDraft.current?.() ?? undefined, !baseline && !artwork && !base && autoRefine ? { maxAttempts: limit } : undefined)) setAutoRefine(false);
  };
  const adopt = async (job: IllustrationJob) => {
    if (!await queue.accept(job)) return;
    const refinement = job.refinement;
    const captured = job.restyleDraft ?? job.continuity?.draft
      ?? (refinement?.preparedSceneIsDraft && refinement.preparedScene !== undefined
        ? { base: job.region?.scene ?? job.page.scene, text: refinement.preparedScene } : undefined);
    if (captured) {
      const savedScene = sceneForIllustrationAdoption(job);
      sceneDraftControl?.setDraft(current => retireMatchingIllustrationDraft(current, captured, savedScene));
    }
  };
  const requestFeedback = (base?: IllustrationJob) => focusFeedback(base, sceneDraft.current?.() ?? undefined);
  const attemptCard = (job: IllustrationJob) => {
    const root = job.retryRootId ?? job.id;
    const runs = jobs.filter(item => (item.retryRootId ?? item.id) === root && renderedIllustrationAttemptCount(item) > 0)
      .sort((first, second) => first.variant - second.variant);
    return <IllustrationAttemptsCard key={job.id} assets={assets} job={job} runs={runs} queue={queue} ready={ready} busy={busy} pin={pin}
      selectedBaseId={selectedBaseId} focusFeedback={() => requestFeedback(job)} draw={() => requestDrawing(job)} adopt={() => void adopt(job)}
      notificationPreview={notificationPreview?.kind === 'candidate' && notificationPreview.jobId === job.id ? notificationPreview : undefined}
      onFinishNotificationPreview={onFinishNotificationPreview} />;
  };
  const name = region ? regionLabel(region, t) : undefined;
  const currentDetails = queue.lockedDetails?.[page.id]?.[region?.id ?? '@page'];
  const locks = currentDetails?.image === artwork ? currentDetails?.locked_requirements ?? [] : [];
  const artworkFirst = Boolean(artwork || baseline || previous.length || outstanding.some(job => job.continuity || job.restyle || job.status === 'review'
    || renderedIllustrationAttemptCount(job) > 0));
  const direction = region && <IllustrationDirectionField key="image-direction" regionId={region.id} value={region.scene}
    label={t('studio.scene')} placeholder={t('studio.sceneHint')} conflict={t('studio.sceneChanged')}
    saveLabel={t('studio.saveScene')} maxLength={4000} fitContents draftRef={sceneDraft} draftControl={sceneDraftControl}
    save={saveScene ?? (() => false)} onFocus={selectRegion} />;
  return (
    <section className="studio-page-art" aria-label={region ? t('studio.regionIllustrations', { name }) : t('studio.pageIllustrations')}
      data-studio-page-art={page.id} data-studio-region-art={region?.id}>
      {name && <strong>{name}</strong>}
      {!artworkFirst && direction}
      <div className="studio-current-art">
        {artwork && <ArtworkPreview key={artwork} src={assets.image(artwork)}
          label={t(notificationPreview?.kind === 'artwork' ? 'studio.illustrationNotifications.artwork' : 'studio.before')}
          notificationPreview={notificationPreview?.kind === 'artwork' && notificationPreview.image === artwork ? notificationPreview : undefined}
          onFinishNotificationPreview={onFinishNotificationPreview} />}
        <div className="studio-current-art-summary">
          <div className="studio-current-art-heading">
            <strong>{t(artwork ? 'studio.before' : 'studio.pending')}</strong>
            {artwork && <div className="studio-actions">
              <button type="button" className="studio-icon-button" title={pinCurrentLabel} aria-label={pinCurrentLabel}
                data-studio-pin-current disabled={pinPending} onClick={() => void queue.setIllustrationBaseline(page.id, regionId, { filename: artwork })}>
                <Pin size={14} aria-hidden="true" />
              </button>
              {copyArtwork && <button type="button" className="studio-icon-button" data-studio-copy-artwork
                title={t('sidebar.copyImage')} aria-label={t('sidebar.copyImage')} onClick={copyArtwork}><Copy size={14} aria-hidden="true" /></button>}
              {clearArtwork && <button type="button" className="studio-icon-button" data-studio-clear-artwork
                title={t('layout.clearArtwork')} aria-label={t('layout.clearArtwork')} onClick={clearArtwork}><Eraser size={14} aria-hidden="true" /></button>}
            </div>}
          </div>
          <div className="studio-actions">
            {(artwork || baseline) && (
              <button type="button" className="studio-button" data-studio-continue-edit disabled={!ready} title={!ready ? t('studio.unavailableQueue') : undefined} onClick={() => requestFeedback()}>
                {t('studio.continuous.edit')}
              </button>)}
            {artwork ? (
              <button type="button" className="studio-rail-button" disabled={!canDraw} title={!ready ? t('studio.unavailableQueue') : undefined} onClick={() => requestDrawing()}>
                {t('studio.anotherVersion')}
              </button>
            ) : <button type="button" className="studio-button" disabled={!canDraw} title={!ready ? t('studio.unavailableQueue') : undefined} onClick={() => requestDrawing()}>
              <ImagePlus size={14} />{t(region ? 'studio.generateThisRegion' : 'studio.generateThisPage')}
            </button>}
            {!artwork && !baseline && <AutoRefinementControl enabled={autoRefine} limit={limit} onToggle={setAutoRefine} onLimitChange={setLimit} />}
          </div>
        </div>
      </div>
      {baseline && <div className="studio-baseline-reference" data-studio-baseline-reference>
        <ArtworkPreview key={baseline.reference} src={assets.image(baseline.reference)} label={t('studio.illustrationBaseline.label')} />
        <strong>{t('studio.illustrationBaseline.label')}</strong>
        <button type="button" className="studio-icon-button" title={clearBaselineLabel} aria-label={clearBaselineLabel}
          data-studio-clear-baseline disabled={pinPending} onClick={() => void queue.setIllustrationBaseline(page.id, regionId, null)}>
          <PinOff size={14} aria-hidden="true" />
        </button>
      </div>}
      {artwork && <IllustrationLocks key={artwork} locks={locks} disabled={busy}
        save={next => queue.setIllustrationLocks(page.id, region?.id, artwork, next)} />}
      {(artwork || outstanding.some(job => job.status === 'review' && job.candidate)) &&
        <label className="studio-auto-refine-label studio-help" title={t('studio.continuous.protectHint')}>
          <input type="checkbox" role="switch" data-studio-protect-unchanged-areas aria-describedby={protectionHintId}
            checked={queue.protectsUnchangedAreas(page.id, regionId)}
            onChange={event => queue.setProtectUnchangedAreas(page.id, regionId, event.currentTarget.checked)} />
          {t('studio.continuous.protectUnchangedAreas')}
          <span hidden id={protectionHintId}>{t('studio.continuous.protectHint')}</span>
        </label>}
      {outstanding.length > 0 && <ol className="studio-queue-list">
        {outstanding.map(job => renderedIllustrationAttemptCount(job) > 0 ? attemptCard(job) : job.status === 'review' && job.candidate ? (
          <IllustrationCandidate key={`${job.id}/${job.candidate}`} assets={assets} job={job} image={job.candidate} artwork={artwork}
            pin={pin}
            notificationPreview={notificationPreview?.kind === 'candidate' && notificationPreview.jobId === job.id
              && notificationPreview.image === job.candidate ? notificationPreview : undefined}
            onFinishNotificationPreview={onFinishNotificationPreview}
            canDraw={canDraw} canRefine={ready} busy={busy} selected={selectedBaseId === job.id}
            refine={() => requestFeedback(job)} another={() => requestDrawing(job)} accept={() => void adopt(job)} keep={() => queue.keep(job)}
            queue={queue} />
        ) : (
          <li key={job.id} className="studio-queue-row" data-studio-job={job.id} data-studio-image-model={job.selection?.model} data-studio-image-provider="codex"
            data-studio-restyle={Boolean(job.restyle) || undefined} data-studio-continuous-edit={Boolean(job.continuity) || undefined}
            data-status={job.status} tabIndex={-1}>
            <div className="studio-queue-job">
              <strong>{t(job.restyle ? 'studio.restyle.candidate' : 'studio.candidateVersion', { number: job.variant })}</strong>
              <JobStatus job={job} />
              <IllustrationStopButton job={job} stop={queue.stopJob} />
              {job.status === 'failed' && !illustrationScopeHeld(job) && (!job.autoRefine || job.stopState === 'stopped') && <button type="button" className="studio-button" disabled={!canDraw}
                data-studio-retry-current-page
                onClick={() => queue.retry(job)}><RefreshCw size={14} />{t('studio.retry')}</button>}
              {(job.status === 'queued' || job.status === 'failed') && <button type="button" className="studio-icon-button"
                title={t('studio.dismissVersion', { version: t('studio.candidateVersion', { number: job.variant }) })}
                aria-label={t('studio.dismissVersion', { version: t('studio.candidateVersion', { number: job.variant }) })}
                onClick={() => queue.dismiss(job)}><X size={14} /></button>}
            </div>
            {job.error && <p className="studio-error-text" role="status">{job.error}</p>}
            <BaselineHoldNotice job={job} />
            <AutoRefinementFeedback job={job} />
            <IllustrationHoldRecovery job={job} ready={ready} canDraw={canDraw} tryPreview={() => queue.tryFullFramePreview(job)}
              clarify={() => {
                const id = job.refinement?.candidateId;
                requestFeedback(id ? queue.getReviewCandidate(page.id, id, regionId) : undefined);
              }} />
          </li>
        ))}
      </ol>}
      {previous.length > 0 && <details className="studio-past-illustration-runs" data-studio-past-illustration-runs>
        <summary>{t('studio.illustrationAttempts.past', { count: previous.length })}</summary>
        <ol className="studio-queue-list">{previous.map(attemptCard)}</ol>
      </details>}
      {artworkFirst && direction}
    </section>
  );
}

export function UnavailableIllustrations({ jobs, dismiss, openPage }: {
  jobs: ReturnType<typeof useIllustrationQueue>['unavailableJobs'];
  dismiss: (job: IllustrationJob) => void;
  openPage: (pageId: string) => void;
}) {
  const { t } = useTranslation();
  if (!jobs.length) return null;
  return <section className="studio-page-art" aria-label={t('studio.unavailableIllustrations')}>
    <strong>{t('studio.unavailableIllustrations')}</strong>
    <ol className="studio-queue-list">
      {jobs.map(({ job, page, message }) => <li key={job.id} className="studio-queue-row" data-studio-unavailable-job={job.id}>
        <div className="studio-queue-job">
          <strong>{describeStudioPage(t, page ?? job.page)}{job.region && ` · ${regionLabel(job.region, t)}`} · {t('studio.candidateVersion', { number: job.variant })}</strong>
          <button type="button" className="studio-icon-button" disabled={job.status === 'drawing' || job.status === 'applying'}
            aria-label={t('studio.dismissVersion', { version: t('studio.candidateVersion', { number: job.variant }) })}
            onClick={() => dismiss(job)}><X size={14} /></button>
        </div>
        <p className="studio-error-text">{message}</p>
        {page && <button type="button" className="studio-turn-action" data-studio-open-job-page={page.id}
          onClick={() => openPage(page.id)}>{t('studio.viewThisPage')}<ChevronRight size={13} aria-hidden="true" /></button>}
      </li>)}
    </ol>
  </section>;
}
