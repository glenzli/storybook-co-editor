import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ArrowRight, ArrowRightLeft, Image as ImageIcon, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { localizeAppError } from '../i18n';
import { applyArtworkTransfer, getArtworkSlots, sameArtworkLocation, type ArtworkLocation, type ArtworkTransfer } from '../project/artworkTransfer';
import { resolveProjectLanguageState } from '../project/languages';
import type { ProjectState } from '../project/model';
import { isBackCoverPage } from '../project/pageSettings';
import { buildStoryPages, type StoryPage } from '../utils/storyPageRenderer';
import { StoryPageThumbnail } from './StoryPageThumbnail';

interface Props {
  source: ArtworkLocation;
  state: ProjectState;
  language: string;
  pageIds: string[];
  pages: StoryPage[];
  imageUrl: (source: string) => string;
  onTransfer: (operation: ArtworkTransfer, revision: string) => Promise<void>;
  onClose: () => void;
}

const option = 'overflow-hidden rounded-md border border-border bg-background outline-none hover:border-primary/60 focus-visible:ring-2 focus-visible:ring-ring aria-pressed:border-primary aria-pressed:bg-accent';

export function ArtworkTransferDialog({ source, state, language, pageIds, pages, imageUrl, onTransfer, onClose }: Props) {
  const { t } = useTranslation();
  const dialog = useRef<HTMLDialogElement>(null);
  const [targetPageId, setTargetPageId] = useState('');
  const [targetRegionId, setTargetRegionId] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const sourceIndex = pageIds.indexOf(source.pageId);
  const targetIndex = pageIds.indexOf(targetPageId);
  const sourceSlots = getArtworkSlots(state, source.pageId);
  const targetSlots = useMemo(() => targetPageId ? getArtworkSlots(state, targetPageId) : [], [state, targetPageId]);
  const target = targetSlots.length === 1 ? targetSlots[0]
    : targetSlots.find(slot => slot.location.regionId === targetRegionId);
  const mode = target?.frame.source ? 'swap' : 'move';
  const plan = useMemo(() => {
    if (!targetPageId || !target || sameArtworkLocation(source, target.location)) return;
    const transfer: ArtworkTransfer = { mode, from: source, to: target.location };
    try {
      const { state: after } = applyArtworkTransfer(state, transfer);
      const rendered = buildStoryPages(resolveProjectLanguageState(after, language), undefined, imageUrl);
      return { transfer, from: rendered[sourceIndex], to: rendered[targetIndex], error: '' };
    } catch (reason) {
      return { error: localizeAppError(reason) };
    }
  }, [state, source, sourceIndex, target, targetPageId, targetIndex, mode, language, imageUrl]);

  useLayoutEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);

  const pageLabel = (index: number) => {
    if (pages[index]?.role === 'cover') return t('studio.cover');
    if (pages[index]?.role === 'title') return t('studio.titlePage');
    if (isBackCoverPage(state, index)) return t('studio.backCover');
    return t('studio.page', { number: index - Number(pages[1]?.role === 'title') });
  };
  const sourceName = sourceSlots.length > 1 ? sourceSlots.find(slot => sameArtworkLocation(slot.location, source))?.frame.name : undefined;
  const sourceLabel = [pageLabel(sourceIndex), sourceName].filter(Boolean).join(' · ');
  const targetLabel = [pageLabel(targetIndex), targetSlots.length > 1 && target?.frame.name].filter(Boolean).join(' · ');
  const previewPages = plan?.transfer ? [
    { label: sourceLabel, page: plan.from },
    ...(sourceIndex === targetIndex ? [] : [{ label: targetLabel, page: plan.to }]),
  ] : [];

  const confirm = async () => {
    if (busy || !plan?.transfer) return;
    setBusy(true);
    setError('');
    try {
      await onTransfer(plan.transfer, state.last_modified);
    } catch (reason) {
      setError(localizeAppError(reason));
      setBusy(false);
    }
  };

  return <dialog ref={dialog} aria-labelledby="artwork-transfer-title" data-artwork-transfer-dialog
    onCancel={event => { event.preventDefault(); if (!busy) onClose(); }}
    className="m-auto max-h-[90vh] w-[min(720px,94vw)] max-w-none overflow-auto rounded-xl border border-border bg-card p-0 text-card-foreground shadow-xl backdrop:bg-black/40">
    <header className="flex items-center gap-2.5 border-b border-border px-4 py-3">
      <ArrowRightLeft size={18} className="shrink-0 text-muted-foreground" aria-hidden="true" />
      <h2 id="artwork-transfer-title" className="text-sm font-semibold">{t('artworkTransfer.title')}</h2>
      <span className="text-xs text-muted-foreground">{sourceLabel}</span>
      <button type="button" className="ml-auto rounded-md p-1.5 text-muted-foreground hover:bg-muted" onClick={onClose}
        disabled={busy} aria-label={t('common.close')} autoFocus><X size={16} aria-hidden="true" /></button>
    </header>
    <div className="flex flex-col gap-3 px-4 py-3">
      <div>
        <h3 className="mb-2 text-xs font-medium">{t('artworkTransfer.destination')}</h3>
        <div className="grid max-h-44 grid-cols-[repeat(auto-fill,minmax(76px,1fr))] gap-2 overflow-auto p-0.5">
          {pageIds.map((pageId, index) => (pageId !== source.pageId || sourceSlots.length > 1) && pages[index] &&
            <button type="button" key={pageId} data-transfer-page={pageId} disabled={busy}
              aria-pressed={targetPageId === pageId} className={option}
              onClick={() => { setTargetPageId(pageId); setTargetRegionId(undefined); setError(''); }}>
              <span className="block bg-white"><StoryPageThumbnail page={pages[index]} /></span>
              <span className="block truncate px-1 py-1.5 text-[11px]">{pageLabel(index)}</span>
            </button>)}
        </div>
      </div>
      {targetSlots.length > 1 && <div>
        <h3 className="mb-2 text-xs font-medium">{t('artworkTransfer.destinationFrame')}</h3>
        <div className="flex flex-wrap gap-2">
          {targetSlots.filter(slot => !sameArtworkLocation(source, slot.location)).map(({ location, frame }) =>
            <button type="button" key={frame.id} disabled={busy} data-transfer-region={frame.id}
              aria-pressed={targetRegionId === frame.id} className={option + ' inline-flex items-center gap-2 px-2 py-1.5 text-xs'}
              onClick={() => { setTargetRegionId(location.regionId); setError(''); }}>
              {frame.source ? <img src={imageUrl(frame.source)} alt="" className="size-8 rounded-sm object-contain" />
                : <ImageIcon size={17} aria-hidden="true" className="mx-1.5 text-muted-foreground" />}
              {frame.name}
            </button>)}
        </div>
      </div>}
      {plan?.transfer && <div data-transfer-preview>
        <h3 className="mb-2 text-xs font-medium">{t('artworkTransfer.after')}</h3>
        <div className="grid grid-cols-2 gap-3">
          {previewPages.map(({ label, page }) => page && <figure key={label} className="min-w-0">
              <figcaption className="mb-1.5 text-xs text-muted-foreground">{label}</figcaption>
              <div className="overflow-hidden rounded-md border border-border bg-white">
                <StoryPageThumbnail page={page} />
              </div>
            </figure>)}
        </div>
        {mode === 'move' && target?.frame.scene.trim() && <p className="mt-2 text-xs text-muted-foreground">{t('artworkTransfer.sceneHistory')}</p>}
      </div>}
      {(error || plan?.error) && <p role="alert" className="text-xs text-destructive">{error || plan?.error}</p>}
    </div>
    <footer className="sticky bottom-0 flex justify-end gap-2 border-t border-border bg-card px-4 py-3">
      <button type="button" disabled={busy} className="rounded-md border border-border px-3 py-1.5 text-sm hover:bg-muted" onClick={onClose}>
        {t('common.cancel')}
      </button>
      <button type="button" disabled={busy || !plan?.transfer} data-confirm-transfer={mode} onClick={() => { void confirm(); }}
        className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-40">
        {mode === 'swap' ? <ArrowRightLeft size={15} aria-hidden="true" /> : <ArrowRight size={15} aria-hidden="true" />}
        {t(busy ? 'artworkTransfer.committing' : 'artworkTransfer.' + mode)}
      </button>
    </footer>
  </dialog>;
}
