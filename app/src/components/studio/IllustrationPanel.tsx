import { useLayoutEffect, useRef, useState } from 'react';
import { Check, Images, Pause, Play, RefreshCw, X, ZoomIn } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { StudioElapsedTime } from './StudioElapsedTime';
import { describeStudioPage, studioImageUrl } from './studioRequests';
import type { IllustrationJob, useIllustrationQueue } from './useIllustrationQueue';

const statusKeys = {
  queued: 'studio.queued', drawing: 'studio.drawing', applying: 'studio.applying', review: 'studio.needsReview',
  applied: 'studio.complete', kept: 'studio.skipped', failed: 'studio.failed',
} as const;

function IllustrationComparison({ job, language, accept, keep }: {
  job: IllustrationJob;
  language: string;
  accept: () => void;
  keep: () => void;
}) {
  const { t } = useTranslation();
  const [candidateState, setCandidateState] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [zoom, setZoom] = useState<{ src: string; label: string } | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    if (zoom && dialog.current && !dialog.current.open) dialog.current.showModal();
  }, [zoom]);
  const views = [
    ...(job.original ? [{ src: studioImageUrl(job.original), label: t('studio.before') }] : []),
    {
      src: studioImageUrl(job.candidate!, true), label: t('studio.after'),
      onLoad: () => setCandidateState('ready'), onError: () => setCandidateState('failed'),
      unavailable: candidateState !== 'ready',
    },
  ];
  return (
    <div className="studio-comparison">
      <div className="studio-comparison-images">
        {views.map(view => <figure key={view.src}>
          <button type="button" className="studio-artwork-zoom" disabled={view.unavailable} onClick={() => setZoom(view)}
            aria-label={t('studio.enlargeImage', { image: view.label })}>
            <img src={view.src} alt="" onLoad={view.onLoad} onError={view.onError} />
            <span className="studio-zoom-icon"><ZoomIn size={15} /></span>
          </button>
          <figcaption>{view.label}</figcaption>
        </figure>)}
      </div>
      {candidateState === 'failed' && <p className="studio-error-text" role="alert">{t('studio.candidateLoadFailed')}</p>}
      {job.language !== language && <p className="studio-help">{t('studio.adoptInLanguage', { language: job.language })}</p>}
      <div className="studio-actions studio-actions--end">
        <button type="button" className="studio-button" onClick={keep}>{t(job.original ? 'studio.keepImage' : 'studio.dismiss')}</button>
        <button type="button" className="studio-button studio-button--primary" disabled={candidateState !== 'ready' || job.language !== language} onClick={accept}>
          <Check size={14} />{t('studio.applyImage')}
        </button>
      </div>
      {zoom && <dialog className="studio-zoom-dialog" ref={dialog} aria-modal="true" aria-label={zoom.label} onClose={() => setZoom(null)}>
        <header><strong>{zoom.label}</strong><button type="button" className="studio-icon-button" title={t('common.close')}
          aria-label={t('common.close')} onClick={() => dialog.current?.close()}><X size={16} /></button></header>
        <img src={zoom.src} alt={zoom.label} />
      </dialog>}
    </div>
  );
}

export function IllustrationPanel({ queue, connected, language, select }: {
  queue: ReturnType<typeof useIllustrationQueue>;
  connected: boolean;
  language: string;
  select: (pageId: string) => void;
}) {
  const { t } = useTranslation();
  const [comparedId, setComparedId] = useState<string | null>(null);
  const active = queue.jobs.some(job => ['queued', 'drawing', 'applying'].includes(job.status));
  const total = queue.jobs.length;
  const done = queue.jobs.filter(job => ['applied', 'review', 'kept'].includes(job.status)).length;
  const waitingForLanguage = queue.jobs.some(job => job.status === 'queued' && job.language !== language)
    && !queue.jobs.some(job => job.status === 'queued' && job.language === language);
  return (
    <>
      {total === 0 && <p className="studio-help">{t('studio.emptyQueue')}</p>}
      {total > 0 && (
        <div className="studio-queue-progress">
          <div className="studio-progress-group">
            <progress value={done} max={total} aria-label={t('studio.activeQueue', { done, total })} />
            <span className="studio-help">{t('studio.activeQueue', { done, total })}</span>
          </div>
          {queue.paused ? <div className="studio-actions">
            {queue.pausedForService && waitingForLanguage === false && queue.jobs.some(job => job.status === 'queued' && job.language === language) && (
              <button type="button" className="studio-button" disabled={!connected} onClick={() => queue.resume(true)}>{t('studio.resumeWithModel')}</button>
            )}
            <button type="button" className="studio-button" disabled={!connected} onClick={() => queue.resume()}>
              <Play size={14} />{t('studio.resumeQueue')}
            </button>
          </div> : active && <button type="button" className="studio-button" onClick={queue.pause}>
            <Pause size={14} />{t('studio.pauseQueue')}
          </button>}
        </div>
      )}
      {queue.paused && <p className="studio-help">{t('studio.paused')}</p>}
      {!connected && active && <p className="studio-help">{t('studio.unavailableQueue')}</p>}
      {waitingForLanguage && <p className="studio-help">{t('studio.queueLanguage')}</p>}
      {queue.notice && <p className="studio-error-text" role="alert">{queue.notice}</p>}
      <ol className="studio-queue-list">
        {queue.jobs.map(job => (
          <li key={job.id} className="studio-queue-row" data-status={job.status}>
            <div className="studio-queue-job">
              {job.status === 'drawing' || job.status === 'applying' ? <span className="studio-spinner" aria-hidden="true" />
                : job.status === 'applied' ? <Check size={16} /> : <Images size={16} />}
              <button type="button" className="studio-queue-page" onClick={() => select(job.page.id)}>{describeStudioPage(t, job.page)}</button>
              {job.language !== language && <span className="studio-help">{job.language}</span>}
              <span className="studio-help studio-job-status">{t(statusKeys[job.status])}</span>
              {job.startedAt !== undefined && (job.status === 'drawing' || job.status === 'applying') && <StudioElapsedTime key={job.startedAt} startedAt={job.startedAt} />}
              {job.status === 'review' && (
                <button type="button" className="studio-button" aria-expanded={comparedId === job.id}
                  onClick={() => setComparedId(current => current === job.id ? null : job.id)}>{t('studio.compare')}</button>
              )}
              {job.status === 'failed' && (
                <button type="button" className="studio-button" disabled={!connected}
                  onClick={() => queue.retry(job)}><RefreshCw size={14} />{t('studio.retry')}</button>
              )}
              {['queued', 'failed', 'kept', 'applied'].includes(job.status) && (
                <button type="button" className="studio-icon-button" title={t('studio.dismiss')} aria-label={t('studio.dismiss')}
                  onClick={() => queue.dismiss(job)}><X size={14} /></button>
              )}
            </div>
            {job.error && <p className="studio-error-text">{job.error}</p>}
            {comparedId === job.id && job.candidate && job.status === 'review' && (
              <IllustrationComparison key={job.candidate} job={job} language={language}
                accept={() => void queue.accept(job)} keep={() => queue.keep(job)} />
            )}
          </li>
        ))}
      </ol>
    </>
  );
}
