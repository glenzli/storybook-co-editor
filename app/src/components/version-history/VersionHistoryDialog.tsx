import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { invoke } from '@tauri-apps/api/core';
import { save } from '@tauri-apps/plugin-dialog';
import { ArrowDownToLine, Copy, History, Pin, RotateCcw, X } from 'lucide-react';
import { useProject } from '../../ProjectContext';
import { getPageInsertionRange } from '../../editor/pageCollection';
import { localizeAppError } from '../../i18n';
import { sameProjectValue } from '../../project/history';
import { getProjectLanguage, getProjectLanguageTags, resolveProjectLanguageState } from '../../project/languages';
import { getPageComposition } from '../../project/pageComposition';
import { isBackCoverPage } from '../../project/pageSettings';
import type { ProjectState } from '../../project/model';
import { getStoryboard } from '../../project/storyboard';
import { getProjectVersion, restoreVersionFrame, restoreVersionPage, suggestRestoreSlot, versionRestoreTarget,
  type ProjectVersionCatalog, type ProjectVersionPreview, type ProjectVersionSummary } from '../../project/versionHistory';
import { parseStoryScript } from '../../story/script';
import { buildStoryPages } from '../../utils/storyPageRenderer';
import { VersionPagePreview } from './VersionPagePreview';

type HistoryView = 'book' | 'page' | 'deleted' | 'pinned' | 'trash';

interface Props {
  workspaceId: string;
  currentPageId: string | null;
  initialPageId?: string;
  language: string;
  imageUrl: (source: string) => string;
  trashedImages: string[];
  onCopyTrash: (filename: string) => void;
  copyDisabled: boolean;
  copyMessage?: string;
  onClose: () => void;
  onRestore: (pageId: string) => void;
}

const action = 'inline-flex items-center justify-center gap-1.5 rounded-md border border-border px-2.5 py-1.5 text-xs font-medium hover:bg-muted disabled:opacity-40';
const selectStyle = 'min-w-0 rounded-md border border-border bg-background px-2 py-1.5 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring';
const spaceLimits = [256, 512, 1024, 2048];
const spaceLabel = (mib: number) => mib >= 1024 ? `${mib / 1024} GB` : `${mib} MB`;

function pageInfo(state: ProjectState | undefined) {
  return state && { ids: getStoryboard(state).page_ids, title: parseStoryScript(getProjectLanguage(state).script).hasTitle };
}

function matchesView(entry: ProjectVersionSummary, view: HistoryView, pageId: string | null) {
  if (view === 'pinned') return Boolean(entry.pin);
  if (view === 'deleted') return entry.changes.some(page => page.before !== null && page.after === null);
  if (view === 'page' && pageId) return entry.pin?.pageId === pageId || entry.pageIds?.includes(pageId)
    || (!entry.pin?.pageId && entry.changes.some(page => page.page_id === pageId));
  return view === 'book';
}

export function VersionHistoryDialog({
  workspaceId, currentPageId, initialPageId, language, imageUrl, trashedImages, onCopyTrash, copyDisabled, copyMessage, onClose, onRestore,
}: Props) {
  const { t, i18n } = useTranslation();
  const { projectState, prepareGeneration, updateProjectState, markVersionMetadataDirty } = useProject();
  const dialog = useRef<HTMLDialogElement>(null);
  const [view, setView] = useState<HistoryView>(initialPageId ? 'page' : 'book');
  const [focusPageId, setFocusPageId] = useState(initialPageId ?? currentPageId);
  const [items, setItems] = useState<ProjectVersionSummary[]>();
  const [limit, setLimit] = useState(512);
  const [selection, setSelection] = useState<{ id: string; pageId?: string }>();
  const [loaded, setLoaded] = useState<{ id: string; pageId: string | undefined; preview: ProjectVersionPreview }>();
  const [frameChoice, setFrameChoice] = useState<{ key: string; id: string }>();
  const [slotChoice, setSlotChoice] = useState<{ key: string; slot: number }>();
  const [languageChoice, setLanguageChoice] = useState<string>();
  const [pinForm, setPinForm] = useState<{ id?: string; pageId?: string }>();
  const [pinName, setPinName] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const loadingList = useRef(0);
  const current = useMemo(() => pageInfo(projectState ?? undefined), [projectState]);
  const liveIds = useMemo(() => current?.ids ?? [], [current]);
  const rows = useMemo(() => (items ?? []).filter(entry => matchesView(entry, view, focusPageId)), [items, view, focusPageId]);
  const entry = rows.find(row => row.id === selection?.id) ?? rows[0];
  const removed = entry?.changes.find(page => page.before !== null && page.after === null && !liveIds.includes(page.page_id))
    ?? entry?.changes.find(page => page.before !== null && page.after === null);
  const focusChanged = entry?.changes.find(page => page.page_id === focusPageId && page.before !== null);
  const comparedId = entry?.pin?.pageId ?? (entry && selection?.id === entry.id ? selection?.pageId : undefined)
    ?? (view === 'page' ? focusPageId : undefined)
    ?? (view === 'deleted' ? removed?.page_id : undefined)
    ?? focusChanged?.page_id ?? entry?.changes.find(page => page.before !== null)?.page_id ?? focusPageId ?? liveIds[0];
  const preview = entry && loaded?.id === entry.id && loaded.pageId === comparedId ? loaded.preview : undefined;
  const oldInfo = useMemo(() => pageInfo(preview?.state), [preview?.state]);
  const oldIndex = comparedId ? (oldInfo?.ids.indexOf(comparedId) ?? -1) : -1;
  const liveIndex = comparedId ? liveIds.indexOf(comparedId) : -1;
  const choiceKey = (entry?.id ?? '') + '/' + (comparedId ?? '');
  const whichLanguage = languageChoice ?? language;
  const oldEditions = preview ? getProjectLanguageTags(preview.state) : [];
  const liveEditions = projectState ? getProjectLanguageTags(projectState) : [];
  const editions = [...new Set([...liveEditions, ...oldEditions])];
  const oldComposition = useMemo(() => preview && comparedId ? getPageComposition(preview.state, comparedId) : undefined, [comparedId, preview]);
  const frame = oldComposition?.image_regions.find(region => frameChoice?.key === choiceKey && region.id === frameChoice.id)
    ?? oldComposition?.image_regions[0];
  const splitView = preview && projectState && comparedId && oldIndex >= 0 && liveIndex < 0;
  const hasSlots = Boolean(splitView && oldIndex > Number(oldInfo?.title));
  const slots = projectState && hasSlots ? getPageInsertionRange(projectState) : undefined;
  const slot = splitView ? slotChoice?.key === choiceKey ? slotChoice.slot : suggestRestoreSlot(projectState, preview.state, comparedId) : undefined;
  const dateFormat = useMemo(() => new Intl.DateTimeFormat(i18n.resolvedLanguage, { dateStyle: 'medium', timeStyle: 'short' }), [i18n.resolvedLanguage]);

  const pageLabel = (state: ProjectState | undefined, index: number, title?: boolean) => {
    if (index < 0) return t('versions.noPage');
    if (index === 0) return t('studio.cover');
    if (index === 1 && title) return t('studio.titlePage');
    if (state && isBackCoverPage(state, index)) return t('studio.backCover');
    return t('studio.page', { number: index - Number(Boolean(title)) });
  };

  useLayoutEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);

  const refresh = useCallback(async () => {
    const run = ++loadingList.current;
    await prepareGeneration(workspaceId);
    const catalog = await invoke<ProjectVersionCatalog>('list_project_versions', { workspaceId });
    if (loadingList.current === run) {
      setItems(catalog.versions);
      setLimit(catalog.limitMib);
    }
  }, [prepareGeneration, workspaceId]);

  useEffect(() => {
    let active = true;
    void refresh().catch(error => { if (active) setError(localizeAppError(error)); });
    return () => { active = false; loadingList.current += 1; };
  }, [refresh]);

  useEffect(() => {
    if (!entry) return;
    let active = true;
    const id = entry.id;
    const pageId = comparedId ?? undefined;
    void getProjectVersion(workspaceId, id, pageId).then(preview => {
      if (active) setLoaded({ id, pageId, preview });
    }).catch(error => { if (active) setError(localizeAppError(error)); });
    return () => { active = false; };
  }, [comparedId, entry, workspaceId]);

  const livePage = useMemo(() => projectState && liveIndex !== -1
    ? buildStoryPages(resolveProjectLanguageState(projectState, whichLanguage), undefined, imageUrl)[liveIndex] : undefined,
  [imageUrl, liveIndex, projectState, whichLanguage]);
  const oldPage = useMemo(() => preview && oldIndex !== -1
    ? buildStoryPages(resolveProjectLanguageState(preview.state, whichLanguage), undefined, imageUrl)[oldIndex] : undefined,
  [imageUrl, oldIndex, preview, whichLanguage]);

  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    setError('');
    try { await work(); }
    catch (error) { setError(localizeAppError(error)); }
    finally { setBusy(false); }
  };

  const openPin = (versionId?: string) => {
    const pageId = view === 'page' ? focusPageId ?? undefined : view === 'deleted' ? comparedId ?? undefined : undefined;
    setPinForm({ id: versionId, pageId });
    setPinName('');
  };

  const pin = () => {
    if (!pinForm || !pinName.trim()) return;
    void run(async () => {
      if (!pinForm.id) await prepareGeneration(workspaceId);
      const row = await invoke<ProjectVersionSummary>('pin_project_version', { workspaceId, ...pinForm, label: pinName });
      markVersionMetadataDirty(workspaceId);
      setPinForm(undefined);
      setView('pinned');
      setSelection({ id: row.id, pageId: row.pin?.pageId ?? undefined });
      await refresh();
    });
  };

  const unpin = () => {
    if (!entry?.pin || !window.confirm(t('versions.unpinConfirm'))) return;
    void run(async () => {
      await invoke('unpin_project_version', { workspaceId, id: entry.id });
      markVersionMetadataDirty(workspaceId);
      await refresh();
    });
  };

  const changeSpaceLimit = (limitMib: number) => {
    if (limitMib === limit || limitMib < limit && !window.confirm(t('versions.limitConfirm'))) return;
    void run(async () => {
      await invoke('set_project_version_limit', { workspaceId, limitMib });
      markVersionMetadataDirty(workspaceId);
      await refresh();
    });
  };

  const restore = (regionId?: string) => {
    if (!preview || !comparedId || !entry || busy || !projectState) return;
    const message = regionId ? 'versions.confirmRestoreFrame' : liveIndex < 0 ? 'versions.confirmInsert' : 'versions.confirmRestorePage';
    const selectedPage = oldInfo && pageLabel(preview.state, oldIndex, oldInfo.title);
    if (!window.confirm(t(message, { page: selectedPage }))) return;
    const target = versionRestoreTarget(projectState, comparedId, regionId);
    void run(async () => {
      const historical = await getProjectVersion(workspaceId, entry.id, comparedId, { strict: true, regionId });
      updateProjectState(current => {
        const index = getStoryboard(current).page_ids.indexOf(comparedId);
        if (!sameProjectValue(target, versionRestoreTarget(current, comparedId, regionId)) ||
          (liveIndex < 0) !== (index < 0) || (index < 0 && slot !== undefined &&
          liveIds.join('/') !== getStoryboard(current).page_ids.join('/'))) throw new Error('STALE_PROJECT_STATE');
        return regionId ? restoreVersionFrame(current, historical.state, comparedId, regionId)
          : restoreVersionPage(current, historical.state, comparedId, slot);
      }, { workspaceId, versionKind: 'restore' });
      onRestore(comparedId);
      onClose();
    });
  };

  const exportVersion = () => {
    if (!entry) return;
    void run(async () => {
      const path = await save({
        defaultPath: (projectState?.project_name ?? 'Storybook') + ' - ' + t('versions.copyFileSuffix') + '.scproj',
        filters: [{ name: t('common.projectFile'), extensions: ['scproj'] }],
      });
      if (!path) return;
      await invoke('export_project_version', { workspaceId, id: entry.id, path });
      onClose();
    });
  };

  const setHistoryView = (next: HistoryView) => {
    setView(next);
    setSelection(undefined);
    setPinForm(undefined);
    setError('');
  };
  const oldLabel = pageLabel(preview?.state, oldIndex, oldInfo?.title);
  const liveLabel = pageLabel(projectState ?? undefined, liveIndex, current?.title);
  const oldText = frame?.scene;
  const liveText = projectState && comparedId && frame && getPageComposition(projectState, comparedId)
    ?.image_regions.find(region => region.id === frame.id)?.scene;
  const currentLanguage = editions.includes(whichLanguage) ? whichLanguage : editions[0];

  return <dialog ref={dialog} data-version-history aria-labelledby="version-history-title"
    onCancel={event => { event.preventDefault(); if (!busy) onClose(); }}
    className="m-auto h-[min(740px,90vh)] w-[min(1050px,94vw)] max-w-none overflow-hidden rounded-xl border border-border bg-card p-0 text-card-foreground shadow-xl backdrop:bg-black/40">
    <div className="flex h-full min-h-0 flex-col">
      <header className="flex items-center gap-2.5 border-b border-border px-4 py-3">
        <History size={18} className="shrink-0 text-muted-foreground" aria-hidden="true" />
        <h2 id="version-history-title" className="text-sm font-semibold">{t('versions.title')}</h2>
        <p className="hidden text-xs text-muted-foreground lg:block">{t('versions.retention')}</p>
        <select className={selectStyle + ' ml-auto'} data-version-space-limit aria-label={t('versions.spaceLimit')} title={t('versions.spaceLimit')}
          disabled={busy || !items} value={limit} onChange={event => changeSpaceLimit(Number(event.target.value))}>
          {spaceLimits.map(size => <option key={size} value={size}>{spaceLabel(size)}</option>)}
        </select>
        <button type="button" className="rounded-md p-1.5 text-muted-foreground hover:bg-muted" onClick={onClose}
          aria-label={t('common.close')} disabled={busy} autoFocus><X size={16} aria-hidden="true" /></button>
      </header>
      <div className="flex flex-wrap items-center gap-1 border-b border-border px-3 py-2" role="group" aria-label={t('versions.views')}>
        {(['book', 'page', 'deleted', 'pinned', 'trash'] as const).map(key =>
          <button key={key} type="button" data-version-view={key} aria-pressed={view === key}
            disabled={key === 'page' && !focusPageId && liveIds.length === 0}
            onClick={() => { if (key === 'page' && !focusPageId) setFocusPageId(liveIds[0]); setHistoryView(key); }}
            className="rounded-md px-2.5 py-1.5 text-xs text-muted-foreground hover:bg-muted aria-pressed:bg-muted aria-pressed:font-semibold aria-pressed:text-foreground disabled:opacity-40">
            {t('versions.' + key)}
          </button>)}
        {view === 'page' && <select className={selectStyle} aria-label={t('versions.pageFilter')} value={focusPageId ?? ''}
          onChange={event => { setFocusPageId(event.target.value); setSelection(undefined); }}>
          {focusPageId && !liveIds.includes(focusPageId) && <option value={focusPageId}>{t('versions.removedPage')}</option>}
          {liveIds.map((id, index) => <option key={id} value={id}>{pageLabel(projectState ?? undefined, index, current?.title)}</option>)}
        </select>}
        {(view === 'book' || view === 'page' && focusPageId && liveIds.includes(focusPageId)) &&
          <button type="button" data-version-pin-current className={action + ' ml-auto'} disabled={busy} onClick={() => openPin()}>
            <Pin size={14} aria-hidden="true" />{t('versions.pinCurrent')}
          </button>}
      </div>
      {pinForm && <form className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-2.5" onSubmit={event => { event.preventDefault(); pin(); }}>
        <label className="shrink-0 text-xs font-medium" htmlFor="version-pin-name">
          {t(pinForm.pageId ? 'versions.pinPageName' : 'versions.pinBookName')}
        </label>
        <input id="version-pin-name" className={selectStyle + ' flex-1'} value={pinName} onChange={event => setPinName(event.target.value)}
          placeholder={t('versions.pinPlaceholder')} maxLength={100} autoFocus disabled={busy} required />
        <button type="submit" className={action} disabled={busy || !pinName.trim()}>{t('versions.pin')}</button>
        <button type="button" className="rounded-md p-1.5 text-xs text-muted-foreground hover:bg-muted" onClick={() => setPinForm(undefined)} disabled={busy}>
          {t('common.cancel')}
        </button>
      </form>}
      {error && <p role="alert" className="border-b border-border px-4 py-2 text-xs text-destructive">{error}</p>}
      {view === 'trash' ? <section className="min-h-0 flex-1 overflow-auto p-4">
        {copyMessage && <p role="status" className="mb-3 text-xs text-muted-foreground">{copyMessage}</p>}
        {trashedImages.length ? <div className="grid grid-cols-3 gap-3 md:grid-cols-5">
          {trashedImages.map(filename => <button key={filename} type="button" data-trash-copy={filename} disabled={copyDisabled}
            className="overflow-hidden rounded-md border border-border bg-muted/30 text-xs hover:bg-muted disabled:opacity-40"
            onClick={() => onCopyTrash(filename)}>
            <img src={imageUrl(filename)} alt="" className="aspect-square w-full object-contain" loading="lazy" />
            <span className="flex items-center justify-center gap-1.5 p-2"><Copy size={13} aria-hidden="true" />{t('sidebar.copyImage')}</span>
          </button>)}
        </div> : <p className="text-sm text-muted-foreground">{t('editor.trashEmpty')}</p>}
      </section> : <div className="grid min-h-0 flex-1 grid-cols-[minmax(140px,22%)_minmax(0,1fr)]">
        <div className="min-h-0 overflow-auto border-r border-border p-2" aria-label={t('versions.timeline')}>
          {rows.map(row => {
            const page = row.changes.find(change => change.page_id === focusPageId);
            const deleted = row.changes.filter(change => change.before !== null && change.after === null).length;
            return <button key={row.id} type="button" data-version-id={row.id} data-version-kind={row.kind}
              data-version-artwork-transfer={row.artworkTransfer?.mode}
              aria-current={entry?.id === row.id ? 'true' : undefined}
              className="block w-full rounded-md px-2.5 py-2 text-left hover:bg-muted/70 aria-current:bg-muted"
              onClick={() => { setSelection({ id: row.id }); setError(''); setPinForm(undefined); }}>
              <span className="flex items-start gap-1.5 break-words text-xs font-medium">
                {row.pin && <Pin size={13} className="mt-px shrink-0" aria-hidden="true" />}
                {row.pin?.label ?? t(row.artworkTransfer ? 'artworkTransfer.' + row.artworkTransfer.mode : 'versions.kind.' + row.kind)}
              </span>
              <span className="mt-1 block text-[11px] tabular-nums text-muted-foreground">{dateFormat.format(row.at)}</span>
              {!!deleted && <span className="mt-0.5 block text-[11px] text-muted-foreground">{t('versions.deletedCount', { count: deleted })}</span>}
              {view === 'page' && page?.before != null && page.after != null && page.before !== page.after &&
                <span className="mt-0.5 block text-[11px] text-muted-foreground">{t('versions.moved')}</span>}
            </button>;
          })}
          {!rows.length && <p className="p-2 text-xs leading-relaxed text-muted-foreground">{t(items ? 'versions.empty' : 'versions.loading')}</p>}
        </div>
        <section className="min-h-0 overflow-auto p-3 sm:p-4">
          {entry && <>
            <div className="mb-3 flex min-h-8 flex-wrap items-center gap-2">
              {view !== 'page' && !entry.pin?.pageId && oldInfo && preview && <select data-version-compare-page className={selectStyle}
                aria-label={t('versions.comparePage')} value={comparedId ?? ''}
                onChange={event => setSelection({ id: entry.id, pageId: event.target.value })}>
                {comparedId && !oldInfo.ids.includes(comparedId) && <option value={comparedId}>{t('versions.noPage')}</option>}
                {oldInfo.ids.map((id, index) => <option key={id} value={id}>{pageLabel(preview.state, index, oldInfo.title)}</option>)}
              </select>}
              {editions.length > 1 && <select className={selectStyle} aria-label={t('versions.compareLanguage')}
                value={currentLanguage} onChange={event => setLanguageChoice(event.target.value)}>
                {editions.map(tag => <option key={tag} value={tag}>{tag}</option>)}
              </select>}
              {entry.pin ? <button type="button" onClick={unpin} disabled={busy} className={action + ' ml-auto'}>{t('versions.unpin')}</button>
                : <button type="button" data-version-pin-selected onClick={() => openPin(entry.id)} disabled={busy || !preview || (view === 'page' || view === 'deleted') && oldIndex < 0}
                  className={action + ' ml-auto'}><Pin size={14} aria-hidden="true" />{t('versions.pinSelected')}</button>}
            </div>
            {!preview ? <p className="text-xs text-muted-foreground">{t('versions.loadingPreview')}</p> : <>
              {entry.artworkTransfer && !entry.pin?.pageId && <div className="mb-3 flex flex-wrap items-center gap-2" data-version-transfer-endpoints>
                {[entry.artworkTransfer.from, entry.artworkTransfer.to].map((location, index) => {
                  const historicalIndex = oldInfo?.ids.indexOf(location.pageId) ?? -1;
                  const title = pageLabel(preview.state, historicalIndex, oldInfo?.title);
                  const oldFrame = location.regionId && getPageComposition(preview.state, location.pageId)
                    ?.image_regions.find(item => item.id === location.regionId);
                  return <span key={index} className="inline-flex items-center gap-2">
                    {index === 1 && <span className="text-xs text-muted-foreground" aria-hidden="true">{entry.artworkTransfer?.mode === 'swap' ? '↔' : '→'}</span>}
                    <button type="button" className={action + ' aria-pressed:bg-muted'}
                      data-version-transfer-page={location.pageId} data-version-transfer-region={location.regionId}
                      aria-pressed={comparedId === location.pageId && (!oldFrame || frame?.id === oldFrame.id)}
                      disabled={busy || historicalIndex < 0}
                      onClick={() => {
                        setSelection({ id: entry.id, pageId: location.pageId });
                        setFrameChoice(oldFrame ? { key: entry.id + '/' + location.pageId, id: oldFrame.id } : undefined);
                      }}>
                      {oldFrame ? title + ' · ' + oldFrame.name : title}
                    </button>
                  </span>;
                })}
              </div>}
              {preview.missingAssets.length > 0 && <p role="status" className="mb-2 text-xs text-destructive">
                {t('versions.missingAssets', { count: preview.missingAssets.length })}
              </p>}
              <div className="grid grid-cols-2 gap-2 sm:gap-3" data-version-comparison>
                <VersionPagePreview page={oldPage} label={t('versions.before', { page: oldLabel })} />
                <VersionPagePreview page={livePage} label={t('versions.now', { page: liveLabel })} />
              </div>
              <div className="mt-3 flex flex-wrap items-center gap-2">
                {slots && comparedId && slot !== undefined && <select data-version-restore-slot className={selectStyle}
                  value={slot} aria-label={t('versions.insertPosition')} onChange={event => setSlotChoice({ key: choiceKey, slot: Number(event.target.value) })}>
                  {Array.from({ length: slots.last - slots.first + 1 }, (_, offset) => slots.first + offset).map(index =>
                    <option key={index} value={index}>{index < liveIds.length ?
                      t('versions.insertBefore', { page: pageLabel(projectState ?? undefined, index, current?.title) }) : t('versions.insertAtEnd')}</option>)}
                </select>}
                <button type="button" data-version-restore-page className={action} onClick={() => restore()}
                  disabled={busy || oldIndex < 0 || preview.missingAssets.length > 0}>
                  <RotateCcw size={14} aria-hidden="true" />{t(liveIndex < 0 ? 'versions.insertPage' : 'versions.restorePage')}
                </button>
                {frame && liveIndex >= 0 && <>
                  {oldComposition && oldComposition.image_regions.length > 1 && <select data-version-frame className={selectStyle}
                    value={frame.id} aria-label={t('versions.chooseFrame')} onChange={event => setFrameChoice({ key: choiceKey, id: event.target.value })}>
                    {oldComposition.image_regions.map((region, index) => <option key={region.id} value={region.id}>
                      {region.name || t('versions.frameNumber', { frame: index + 1 })}
                    </option>)}
                  </select>}
                  <button type="button" data-version-restore-frame className={action} disabled={busy}
                    onClick={() => restore(frame.id)}><RotateCcw size={14} aria-hidden="true" />{t('versions.restoreFrame')}</button>
                </>}
                {!entry.pin?.pageId && <button type="button" data-version-export className={action + ' ml-auto'} onClick={exportVersion} disabled={busy}>
                  <ArrowDownToLine size={14} aria-hidden="true" />{t('versions.exportBook')}
                </button>}
              </div>
              {(oldText || liveText) && <details className="mt-3 text-xs text-muted-foreground">
                <summary className="cursor-pointer py-1 font-medium">{t('versions.compareScene')}</summary>
                <div className="mt-1 grid grid-cols-2 gap-3">
                  <p className="whitespace-pre-wrap break-words">{oldText || '—'}</p>
                  <p className="whitespace-pre-wrap break-words">{liveText || '—'}</p>
                </div>
              </details>}
            </>}
          </>}
        </section>
      </div>}
    </div>
  </dialog>;
}
