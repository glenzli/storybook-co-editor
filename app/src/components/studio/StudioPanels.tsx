import { Fragment, useEffect, useId, useImperativeHandle, useLayoutEffect, useRef, useState,
  type Dispatch, type ReactNode, type Ref, type SetStateAction } from 'react';
import type { TFunction } from 'i18next';
import { BookOpen, Check, ChevronDown, ChevronRight, Clipboard, Ellipsis, FileText, ImagePlus, Plus, RefreshCw, Sparkles, Trash2, X, ZoomIn } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useEditorMenuFlag } from '../../editor/editorMenus';
import { regionLabel } from '../canvas-tools/compositionGeometry';
import type { WorkspaceAssets } from '../../project/instance';
import { MAX_STUDIO_REFERENCES, MAX_STUDIO_SOURCE_LENGTH, type StudioContext, type StudioPageContext, type StudioTarget } from '../../storyboard/contract';
import type { CharacterExtractionSummary } from './studioCharacterExtraction';
import { describeStudioPage, type Pagination } from './studioRequests';
import { studioChatProgressKey, type StudioChatPhase, type StudioPaginationProposal, type StudioTurn } from './useStudioChat';
import type { useStudioMaterials } from './useStudioMaterials';
import { StudioTurnUsage } from './StudioTurnUsage';

export type StudioDirectionDraft = { base: string; text: string };
export interface StudioDirectionDraftControl {
  draft: StudioDirectionDraft | null;
  setDraft: Dispatch<SetStateAction<StudioDirectionDraft | null>>;
}

interface DirectionFieldProps {
  value: string;
  label: string;
  placeholder?: string;
  conflict: string;
  saveLabel: string;
  maxLength: number;
  fitContents?: boolean;
  minRows?: number;
  regionId?: string;
  onFocus?: () => void;
  draftRef?: Ref<() => StudioDirectionDraft | null>;
  draftControl?: StudioDirectionDraftControl;
  save: (value: string, base: string) => boolean;
}

function activeDirectionDraft(stored: StudioDirectionDraft | null, value: string) {
  return stored && stored.text !== stored.base && stored.text !== value ? stored : null;
}

export function DirectionField({ value, label, placeholder, conflict, saveLabel, maxLength, fitContents, minRows = 1, draftRef, draftControl, save,
  onFocus }: DirectionFieldProps) {
  const id = useId();
  const { t } = useTranslation();
  const [localDraft, setLocalDraft] = useState<StudioDirectionDraft | null>(null);
  const storedDraft = draftControl ? draftControl.draft : localDraft;
  const setDraft = draftControl?.setDraft ?? setLocalDraft;
  const draft = activeDirectionDraft(storedDraft, value);
  const conflicting = draft && draft.base !== value;
  const text = draft?.text ?? value;
  useImperativeHandle(draftRef, () => () => draft, [draft]);
  useEffect(() => {
    if (storedDraft?.text === value) setDraft(current => current?.text === value ? null : current);
  }, [setDraft, storedDraft, value]);
  const field = <textarea id={id} value={text} rows={fitContents ? minRows : 2} placeholder={placeholder} maxLength={maxLength}
    onFocus={onFocus}
    onChange={event => {
      const next = event.target.value;
      setDraft(next === value ? null : { base: draft?.base ?? value, text: next });
    }} />;

  return (
    <div className="studio-field">
      <label htmlFor={id}>{label}</label>
      {fitContents ? <div className="studio-field-autosize">
        <div className="studio-field-measure" aria-hidden="true">{text || placeholder}{' '}</div>
        {field}
      </div> : field}
      {conflicting ? (
        <div className="studio-passive">
          <p>{conflict}</p>
          <button type="button" className="studio-button" onClick={() => setDraft({ base: value, text: draft.text })}>{t('studio.keepDraftOnLatest')}</button>
          <button type="button" className="studio-button" onClick={() => setDraft(null)}>{t('studio.reload')}</button>
        </div>
      ) : draft ? (
        <div className="studio-actions">
          <button type="button" className="studio-button" onClick={() => {
            if (save(draft.text, draft.base)) setDraft(null);
          }}>{saveLabel}</button>
        </div>
      ) : null}
    </div>
  );
}

export function IllustrationDirectionField({ draftControl, draftRef, ...props }: DirectionFieldProps) {
  const { t } = useTranslation();
  const id = useId();
  const [expanded, setExpanded] = useState(false);
  const [localDraft, setLocalDraft] = useState<StudioDirectionDraft | null>(null);
  const field = useRef<HTMLDivElement>(null);
  const storedDraft = draftControl ? draftControl.draft : localDraft;
  const setDraft = draftControl?.setDraft ?? setLocalDraft;
  const draft = activeDirectionDraft(storedDraft, props.value);
  const text = (draft?.text ?? props.value).trim();
  const excerpt = Array.from(text).slice(0, 320).join('');
  useImperativeHandle(draftRef, () => () => draft, [draft]);
  useEffect(() => {
    if (storedDraft?.text === props.value) setDraft(current => current?.text === props.value ? null : current);
  }, [props.value, setDraft, storedDraft]);
  useLayoutEffect(() => {
    if (expanded) field.current?.querySelector('textarea')?.focus({ preventScroll: true });
  }, [expanded]);
  return <section className="studio-field studio-scene-preview" data-studio-illustration-direction={props.regionId ?? '@page'}>
    <div className="studio-field-heading">
      {!expanded && <span className="studio-field-label">{props.label}</span>}
      <button type="button" className="studio-rail-button" data-studio-edit-illustration-direction
        aria-expanded={expanded} aria-controls={id} onClick={() => setExpanded(open => !open)}>
        {t(expanded ? 'studio.illustrationDirection.collapse' : text ? 'studio.illustrationDirection.edit' : 'studio.illustrationDirection.add')}
      </button>
    </div>
    <div id={id} ref={field}>
      {expanded ? <DirectionField {...props} draftControl={{ draft: storedDraft, setDraft }} />
        : <p className="studio-scene-excerpt" data-studio-illustration-direction-preview>{excerpt ? `${excerpt}${excerpt.length < text.length ? '…' : ''}` : t('studio.noSceneDirection')}</p>}
    </div>
  </section>;
}

interface ManuscriptProps {
  source: string;
  filename?: string;
  attached: boolean;
  loading: boolean;
  canSend: boolean;
  canPaginate: boolean;
  setSource: (text: string) => void;
  chooseSource: () => void;
  attachSource: () => void;
  paginate: () => void;
  editAsScript: () => void;
}

export function StudioManuscriptPanel({ source, filename, attached, loading, canSend, canPaginate,
  setSource, chooseSource, attachSource, paginate, editAsScript }: ManuscriptProps) {
  const { t } = useTranslation();
  const id = useId();
  return (
    <div className="studio-field studio-manuscript-field">
      <label htmlFor={id} className="sr-only">{t('studio.manuscript')}</label>
      {filename && <span className="studio-file-label" title={filename}><FileText size={13} />{filename}</span>}
      <textarea id={id} data-studio-manuscript value={source} onChange={event => setSource(event.target.value)}
        maxLength={MAX_STUDIO_SOURCE_LENGTH} placeholder={t('studio.manuscriptHint')} rows={4} />
      <div className="studio-actions">
        <button type="button" className="studio-button" onClick={chooseSource} disabled={loading}><FileText size={15} />{t('studio.openManuscript')}</button>
        {!attached && source.trim() && <button type="button" className="studio-button" onClick={attachSource}>{t('studio.attachManuscript')}</button>}
      </div>
      <div className="studio-actions">
        <button type="button" className="studio-button studio-button--primary" data-studio-paginate-in-chat onClick={paginate}
          disabled={!source.trim() || !canSend || !canPaginate}>
          <Sparkles size={14} aria-hidden="true" />{t('studio.paginate')}
        </button>
        <button type="button" className="studio-button" data-studio-stage-script onClick={editAsScript} disabled={!source.trim() || loading}>
          {t('studio.editAsScript')}
        </button>
      </div>
      {!canPaginate && <p className="studio-help">{t('studio.paginationBlocked')}</p>}
      {canPaginate && <p className="studio-help">{t('studio.scriptHint')}</p>}
    </div>
  );
}

export function StudioImageZoomDialog({ src, label, onClose, action }: {
  src: string;
  label: string;
  onClose: () => void;
  action?: { label: string; run: () => boolean };
}) {
  const { t } = useTranslation();
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    if (dialog.current && !dialog.current.open) dialog.current.showModal();
  }, []);
  return <dialog className="studio-zoom-dialog" ref={dialog} aria-label={label} onClose={onClose}>
    <header><strong>{label}</strong><div className="studio-zoom-actions">
      {action && <button type="button" className="studio-button" onClick={() => { action.run(); dialog.current?.close(); }}>{action.label}</button>}
      <button type="button" className="studio-icon-button" title={t('common.close')}
        aria-label={t('common.close')} onClick={() => dialog.current?.close()}><X size={16} /></button>
    </div></header>
    <img src={src} alt={label} />
  </dialog>;
}

interface StyleDesignCandidate {
  id: string;
  filename: string;
  description: string;
  proposedStyle?: string;
  adopting?: boolean;
  error?: string;
}

type StyleMenuData = Record<`data-${string}`, string | boolean>;
interface StyleMenuItem {
  label: string;
  accessibleLabel: string;
  icon: ReactNode;
  disabled?: boolean;
  data: StyleMenuData;
  run: () => void;
}

function availableStyleActions(menu: HTMLDivElement | null) {
  return [...(menu?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? [])];
}

function StudioStyleMenu({ label, title = label, icon, items, className, data }: {
  label: string;
  title?: string;
  icon: ReactNode;
  items: StyleMenuItem[];
  className: string;
  data: StyleMenuData;
}) {
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const focusLast = useRef(false);
  const [open, setOpen] = useEditorMenuFlag('studio');

  useLayoutEffect(() => {
    if (!open || !menu.current || !trigger.current) return;
    const panel = menu.current;
    const scroller = panel.closest<HTMLElement>('.studio-drawer-body');
    if (scroller) {
      const bounds = scroller.getBoundingClientRect();
      const anchor = trigger.current.getBoundingClientRect();
      const below = bounds.bottom - anchor.bottom;
      const above = anchor.top - bounds.top;
      const opensAbove = below < panel.scrollHeight + 5 && above > below;
      if (opensAbove) panel.dataset.above = '';
      panel.style.maxHeight = `${Math.max(40, (opensAbove ? above : below) - 5)}px`;
    }
    const buttons = availableStyleActions(panel);
    (buttons[focusLast.current ? buttons.length - 1 : 0] ?? panel).focus();
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const dismiss = (event: Event) => {
      if (event.target instanceof Node && !root.current?.contains(event.target)) setOpen(false);
    };
    document.addEventListener('pointerdown', dismiss, true);
    document.addEventListener('contextmenu', dismiss, true);
    document.addEventListener('focusin', dismiss);
    return () => {
      document.removeEventListener('pointerdown', dismiss, true);
      document.removeEventListener('contextmenu', dismiss, true);
      document.removeEventListener('focusin', dismiss);
    };
  }, [open, setOpen]);

  const close = () => {
    setOpen(false);
    trigger.current?.focus({ preventScroll: true });
  };

  return <div ref={root} className={`studio-style-menu ${className}`} data-open={open || undefined}
    onBlur={event => { if (open && !event.currentTarget.contains(event.relatedTarget)) setOpen(false); }}
    onKeyDown={event => {
      if (open && (event.key === 'Escape' || event.key === 'Tab')) {
        if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); }
        close();
        return;
      }
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp' && (!open || (event.key !== 'Home' && event.key !== 'End'))) return;
      event.preventDefault();
      event.stopPropagation();
      if (!open) {
        focusLast.current = event.key === 'ArrowUp';
        setOpen(true);
        return;
      }
      const buttons = availableStyleActions(menu.current);
      if (!buttons.length) return;
      const index = buttons.findIndex(button => button === document.activeElement);
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1
        : index === -1 ? (event.key === 'ArrowUp' ? buttons.length - 1 : 0)
          : (index + (event.key === 'ArrowUp' ? -1 : 1) + buttons.length) % buttons.length;
      buttons[next]?.focus();
    }}>
    <button type="button" ref={trigger} className="studio-icon-button studio-style-menu-trigger" aria-label={label}
      title={title} aria-haspopup="menu" aria-expanded={open} aria-controls={open ? id : undefined} {...data}
      onClick={() => { focusLast.current = false; setOpen(value => !value); }}>{icon}</button>
    {open && <div ref={menu} id={id} role="menu" tabIndex={-1} aria-label={title} className="studio-attachment-menu studio-style-menu-popup">
      {items.map(item => <button key={item.label} type="button" role="menuitem" tabIndex={-1} className="studio-rail-button"
        aria-label={item.accessibleLabel} title={item.accessibleLabel} disabled={item.disabled} {...item.data} onClick={() => { close(); item.run(); }}>
        {item.icon}{item.label}
      </button>)}
    </div>}
  </div>;
}

function StudioStyleDesignCandidate({ assets, candidate, adopt, discard }: {
  assets: WorkspaceAssets;
  candidate: StyleDesignCandidate;
  adopt: (id: string) => Promise<boolean>;
  discard: (id: string) => void;
}) {
  const { t } = useTranslation();
  const [preview, setPreview] = useState<'loading' | 'loaded' | 'failed'>('loading');
  const [attempt, setAttempt] = useState(0);
  const [zoomed, setZoomed] = useState(false);
  const label = t('studio.styleCandidateImage');
  const src = assets.generated(candidate.filename);
  const proposedStyle = candidate.proposedStyle?.trim() ? candidate.proposedStyle : undefined;
  const description = proposedStyle ?? candidate.description;
  const imageDescription = proposedStyle && candidate.description.trim() !== proposedStyle.trim() ? candidate.description : undefined;

  return <li className="studio-style-candidate" data-studio-style-candidate={candidate.id}>
    <h3 className="studio-field-label">{t('studio.styleDesignCandidate')}</h3>
    {preview === 'failed' ? <div className="studio-actions">
      <p className="studio-error-text" role="alert">{t('studio.candidateLoadFailed')}</p>
      <button type="button" className="studio-button" onClick={() => {
        setPreview('loading');
        setAttempt(current => current + 1);
      }}>{t('studio.retry')}</button>
    </div> : <figure className="studio-reference-preview">
      <button type="button" className="studio-artwork-zoom" aria-label={t('studio.enlargeImage', { image: label })}
        disabled={preview !== 'loaded'} onClick={() => setZoomed(true)}>
        <img key={attempt} src={src} loading="lazy" alt="" onLoad={() => setPreview('loaded')} onError={() => setPreview('failed')} />
        <span className="studio-zoom-icon"><ZoomIn size={15} aria-hidden="true" /></span>
      </button>
    </figure>}
    {zoomed && <StudioImageZoomDialog src={src} label={label} onClose={() => setZoomed(false)} />}
    {description.trim() && <details className="studio-style-candidate-details" data-studio-style-candidate-details>
      <summary>
        <span>{t(proposedStyle ? 'studio.proposedStyleDescription' : 'studio.styleCandidateDescription')}</span>
        <ChevronDown size={13} aria-hidden="true" />
      </summary>
      <p className="studio-style-description">{description}</p>
      {imageDescription?.trim() && <details className="studio-style-candidate-details studio-style-image-details" data-studio-style-image-details>
        <summary><span>{t('studio.styleImageDescription')}</span><ChevronDown size={13} aria-hidden="true" /></summary>
        <p className="studio-style-description">{imageDescription}</p>
      </details>}
    </details>}
    {candidate.error && <p className="studio-error-text" role="alert">{candidate.error}</p>}
    <div className="studio-actions">
      <button type="button" className="studio-button" disabled={candidate.adopting}
        data-studio-discard-style-design onClick={() => discard(candidate.id)}>{t('studio.discardStyleDesign')}</button>
      <button type="button" className="studio-button studio-button--primary" disabled={candidate.adopting || preview !== 'loaded'}
        data-studio-adopt-style-design onClick={() => void adopt(candidate.id)}>
        {t(candidate.adopting ? 'studio.adoptingStyleDesign' : 'studio.adoptStyleDesign')}
      </button>
    </div>
  </li>;
}

export function StudioStylePanel({ assets, style, references, presetSample, detachPresetSample, materials, save, ready, usePageArt, requestDesign, candidates, adopt, discard, tools, draftRef }: {
  assets: WorkspaceAssets;
  style: string;
  references: string[];
  presetSample?: string;
  detachPresetSample?: () => void;
  materials: ReturnType<typeof useStudioMaterials>;
  save: DirectionFieldProps['save'];
  ready: boolean;
  usePageArt?: () => void;
  requestDesign: () => void;
  candidates: StyleDesignCandidate[];
  adopt: (id: string) => Promise<boolean>;
  discard: (id: string) => void;
  tools?: ReactNode;
  draftRef?: Ref<() => StudioDirectionDraft | null>;
}) {
  const { t } = useTranslation();
  const [preview, setPreview] = useState<{ filename: string; label: string } | null>(null);
  const full = references.length >= MAX_STUDIO_REFERENCES;
  const addItems: StyleMenuItem[] = [];
  if (ready) addItems.push({
    label: t('studio.generateStyleDesignShort'), accessibleLabel: t('studio.generateStyleDesign'), icon: <Sparkles size={14} aria-hidden="true" />,
    disabled: full, data: { 'data-studio-generate-style': true }, run: requestDesign,
  });
  addItems.push(
    { label: t('studio.openReferencesShort'), accessibleLabel: t('studio.openReferences'), icon: <ImagePlus size={14} aria-hidden="true" />,
      disabled: materials.loading || full, data: { 'data-studio-choose-style-reference': true }, run: () => { void materials.chooseReferences(); } },
    { label: t('studio.pasteReferenceShort'), accessibleLabel: t('studio.pasteReference'), icon: <Clipboard size={14} aria-hidden="true" />,
      disabled: materials.loading || full, data: { 'data-studio-paste-style-reference': true }, run: () => { void materials.pasteReference(); } },
  );
  if (ready && usePageArt) addItems.push({
    label: t('studio.usePageStyleShort'), accessibleLabel: t('studio.usePageStyle'), icon: <BookOpen size={14} aria-hidden="true" />,
    disabled: full, data: { 'data-studio-use-page-style': true }, run: usePageArt,
  });
  const addLabel = t('studio.addStyleReference');
  return (
    <div className="studio-style-fields" data-studio-style-panel>
      {tools}
      <DirectionField value={style} label={t('studio.style')} placeholder={t('studio.styleHint')}
        conflict={t('studio.styleChanged')} saveLabel={t('studio.saveStyle')} save={save} maxLength={8000} fitContents minRows={2} draftRef={draftRef} />
      {presetSample && <div className="studio-style-preset-sample" data-studio-preset-style-sample={presetSample}>
        <button type="button" aria-label={t('studio.enlargeImage', { image: t('studio.styleTools.activePresetSample') })}
          onClick={() => setPreview({ filename: presetSample, label: t('studio.styleTools.activePresetSample') })}>
          <img src={assets.image(presetSample)} alt="" loading="lazy" />
          <span>{t('studio.styleTools.activePresetSample')}</span>
        </button>
        {detachPresetSample && <button type="button" className="studio-icon-button" data-studio-detach-preset-style-sample
          aria-label={t('studio.styleTools.removePresetSample')} title={t('studio.styleTools.removePresetSample')} onClick={detachPresetSample}>
          <X size={14} aria-hidden="true" />
        </button>}
      </div>}
      <section className="studio-field studio-style-references" aria-label={t('studio.styleReferencesLabel')}>
        <div className="studio-field-heading">
          <span className="studio-field-label" title={t('studio.styleReferencesLabel')}>{t('studio.references')}</span>
          <div className="studio-style-reference-actions">
            {references.length > 0 && <span className="studio-help" data-studio-style-reference-count>{references.length}/{MAX_STUDIO_REFERENCES}</span>}
            <StudioStyleMenu label={addLabel} title={full ? t('studio.referencesFull', { count: MAX_STUDIO_REFERENCES }) : addLabel}
              icon={<Plus size={17} aria-hidden="true" />} items={addItems} className="studio-style-add-menu" data={{ 'data-studio-style-add-menu': true }} />
          </div>
        </div>
        {candidates.length > 0 && <ul className="studio-style-candidates">
          {candidates.map(candidate => <StudioStyleDesignCandidate key={candidate.id} assets={assets} candidate={candidate} adopt={adopt} discard={discard} />)}
        </ul>}
        {references.length > 0 && (
          <ul className="studio-reference-list" data-studio-style-gallery>
            {references.map((reference, index) => {
              const label = materials.referenceNames[reference] || t('studio.reference', { number: index + 1 });
              return (
                <li key={reference} className="studio-reference">
                  <button type="button" className="studio-reference-open" aria-label={t('studio.enlargeImage', { image: label })}
                    title={label} onClick={() => setPreview({ filename: reference, label })}>
                    <img src={assets.image(reference)} alt="" loading="lazy" />
                  </button>
                  <StudioStyleMenu label={t('studio.styleReferenceOptions', { name: label })}
                    icon={<Ellipsis size={16} aria-hidden="true" />} className="studio-style-image-menu"
                    data={{ 'data-studio-style-reference-more': reference }} items={[{
                      label: t('studio.removeReferenceShort'), accessibleLabel: t('studio.removeReference', { name: label }),
                      icon: <Trash2 size={14} aria-hidden="true" />, disabled: materials.loading,
                      data: { 'data-studio-remove-style-reference': reference }, run: () => materials.removeReference(reference),
                    }]} />
                </li>
              );
            })}
          </ul>
        )}
        {preview && <StudioImageZoomDialog src={assets.image(preview.filename)} label={preview.label} onClose={() => setPreview(null)} />}
      </section>
    </div>
  );
}

export function StudioStoryboardPanel({ context, page, pageSource, showPageSelector, selectPage, onEditCaption, saveScene,
  sceneDraftRef, getSceneDraft, artworkFirst, children }: {
  context: StudioContext;
  page?: StudioPageContext;
  pageSource?: string;
  showPageSelector: boolean;
  selectPage: (pageId: string) => void;
  onEditCaption: (pageId: string, regionId: string) => void;
  saveScene: (pageId: string, value: string, base: string) => boolean;
  sceneDraftRef: Ref<() => StudioDirectionDraft | null>;
  getSceneDraft?: (pageId: string) => StudioDirectionDraftControl;
  artworkFirst?: boolean;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  if (context.pages.length === 0) return <p className="studio-help">{t('studio.storyEmpty')}</p>;
  const captions = page?.regions?.filter(region => region.kind === 'text')
    .filter(region => page.composed || region.role !== 'author' || region.text.trim()) ?? [];
  const artwork = page && <Fragment key={`art/${context.language}/${page.id}`}>{children}</Fragment>;
  return (
    <div className="studio-page-panel">
      {showPageSelector ? (
        <select className="studio-page-select" data-studio-page-select aria-label={t('studio.selectPage')}
          value={page?.id ?? ''} onChange={event => selectPage(event.currentTarget.value)}>
          {!page && <option value="" disabled>{t('studio.selectPage')}</option>}
          {context.pages.map(item => <option key={item.id} value={item.id}>{describeStudioPage(t, item)}</option>)}
        </select>
      ) : page ? <h3 className="studio-page-heading" data-studio-page-heading>{describeStudioPage(t, page)}</h3>
        : <p className="studio-help">{t('rightSidebar.selectPage')}</p>}
      {artworkFirst && artwork}
      {page && (!page.composed || captions.length > 0) && (
        <div className="studio-page-fields" data-studio-storyboard-fields key={`fields/${context.language}/${page.id}${pageSource?.startsWith('blank://empty-') ? '/empty' : ''}`}>
          {captions.map(region => {
            const label = regionLabel(region, t, page.role);
            return <div key={region.id} className="studio-caption-preview" data-studio-caption-preview={region.id}>
              <div className="studio-field-heading">
                <span className="studio-field-label">{label}</span>
                <button type="button" className="studio-rail-button" data-studio-edit-caption={region.id}
                  aria-label={`${t('studio.editCaption')} · ${label}`} aria-controls="canvas-tool-panel"
                  onClick={() => onEditCaption(page.id, region.id)}>{t('studio.editCaption')}</button>
              </div>
              <p className="studio-caption-excerpt">{region.text.trim() || t('studio.emptyCaption')}</p>
            </div>;
          })}
          {!page.composed && (
            <IllustrationDirectionField value={page.scene} label={t('studio.scene')} placeholder={t('studio.sceneHint')}
              draftControl={getSceneDraft?.(page.id)}
              conflict={t('studio.sceneChanged')} saveLabel={t('studio.saveScene')}
              save={(value, base) => saveScene(page.id, value, base)} maxLength={4000} fitContents draftRef={sceneDraftRef} />
          )}
        </div>
      )}
      {!artworkFirst && artwork}
    </div>
  );
}

export function StudioCharacterExtractionStatus({ summary }: { summary: CharacterExtractionSummary }) {
  const { t } = useTranslation();
  const changed = summary.added > 0 || summary.updated > 0;
  return (
    <div className="grid gap-1" role="status" data-studio-character-extraction-result>
      <p className={changed ? 'studio-turn-confirmed' : 'studio-help'}>
        {changed && <Check size={13} aria-hidden="true" />}
        {[
          t('studio.characterExtractionAdded', { count: summary.added }),
          t('studio.characterExtractionUpdated', { count: summary.updated }),
          t('studio.characterExtractionReferences', { count: summary.references }),
        ].join(' · ')}
      </p>
      {summary.missingReferences > 0 && <p className="studio-help">
        {t('studio.characterExtractionMissingReferences', { count: summary.missingReferences })}
      </p>}
      {summary.skipped > 0 && <p className="studio-help">
        {t('studio.characterExtractionSkipped', { count: summary.skipped })}
      </p>}
    </div>
  );
}

export type StudioResultAction = { label: string } & (
  { kind: 'proposal' }
  | { kind: 'characters'; id?: string; candidateId?: string }
  | { kind: 'style'; candidateId: string }
  | { kind: 'target'; target: StudioTarget; jobId?: string }
);

interface StudioTurnControls {
  canRespond: boolean;
  retry: (turn: StudioTurn) => void;
  retryLabel?: (turn: StudioTurn) => string | undefined;
  targetLabel: (target: StudioTarget) => string | undefined;
  open: (action: StudioResultAction, turn: StudioTurn) => void;
  latestClarificationId?: string;
  clarificationOpen: boolean;
  clarificationId: string;
  canAnswerClarification: boolean;
  reopenClarification: (turn: StudioTurn) => void;
  language: string;
}

function studioTurnStatus(t: TFunction, turn: StudioTurn) {
  const outcome = turn.illustrationOutcome;
  const illustrations = outcome ? ([
    outcome.applied && t('studio.historyIllustrationsApplied', { count: outcome.applied }),
    outcome.declined && t('studio.historyIllustrationsDeclined', { count: outcome.declined }),
    outcome.failed && t('studio.historyIllustrationsFailed', { count: outcome.failed }),
    outcome.retained && t('studio.historyIllustrationAttemptsRetained', { count: outcome.retained }),
    !turn.archiveInterrupted && outcome.review && t('studio.historyIllustrationsReview', { count: outcome.review }),
    !turn.archiveInterrupted && outcome.queued && t('studio.historyIllustrationsQueued', { count: outcome.queued }),
  ].filter(Boolean)).join(' · ') : '';
  if (turn.archiveInterrupted) return [illustrations, t('studio.archivedInterrupted')].filter(Boolean).join(' · ');
  if (turn.status === 'failed') return t('studio.chatFailed', { error: turn.error ?? '' });
  if (turn.status === 'stopped') return turn.error ? t('studio.chatFailed', { error: turn.error }) : t('studio.stopped');
  if (turn.paginationDecision === 'discarded') return t('studio.paginationDiscarded');
  if (turn.characterDesign && (turn.status === 'review' || turn.status === 'replied' || turn.status === 'applied')) {
    return t(turn.characterDesign.decision === 'adopted' ? 'studio.characterDesignAdopted'
      : turn.characterDesign.decision === 'discarded' ? 'studio.characterDesignDiscarded' : 'studio.characterDesignReady',
    { name: turn.characterDesign.name });
  }
  if (turn.styleDesign && (turn.status === 'review' || turn.status === 'replied' || turn.status === 'applied')) {
    return t(turn.styleDesign.decision === 'adopted' ? 'studio.styleDesignAdopted'
      : turn.styleDesign.decision === 'discarded' ? 'studio.styleDesignDiscarded' : 'studio.styleDesignReady');
  }
  if (illustrations) return illustrations;
  if (turn.enqueued) return t('studio.illustrationRequested');
  if (turn.status === 'applied') return t('studio.updated');
  return '';
}

function studioReplyProvider(turn: StudioTurn) {
  return turn.external ? 'mcp' : turn.selection?.provider ?? 'codex';
}

function studioReplyLabel(t: TFunction, turn: StudioTurn) {
  if (turn.external) return t('studio.mcpReply');
  return turn.selection?.provider === 'agy' ? t('studio.agyReply', { model: turn.modelLabel ?? turn.selection.model }) : t('studio.codex');
}

function StudioTurnActions({ turn, action, canRespond, retry, retryLabel, open, language, latestClarificationId,
  clarificationOpen, clarificationId, canAnswerClarification, reopenClarification }: StudioTurnControls & {
  turn: StudioTurn;
  action?: StudioResultAction;
}) {
  const { t } = useTranslation();
  const awaitingClarification = turn.status === 'clarify' && !turn.clarificationAnswered && turn.id === latestClarificationId;
  const canRetry = canRespond && !turn.external && !turn.archiveInterrupted
    && !(turn.restored && (turn.retryRestricted || turn.unavailableAttachments?.length))
    && (turn.status === 'failed' || turn.status === 'stopped');
  return <>
    {action && <button type="button" className="studio-turn-action" data-studio-result-action
      data-studio-view-illustration-job={action.kind === 'target' ? action.jobId : undefined}
      data-studio-view-character-design={turn.characterDesign ? turn.id : undefined}
      data-studio-view-style-design={turn.styleDesign && !turn.styleDesign.decision ? turn.id : undefined}
      onClick={() => open(action, turn)}>{action.label}<ChevronRight size={13} aria-hidden="true" /></button>}
    {!action && turn.illustrationPageId && turn.language !== language && <p className="studio-help">
      {t('studio.viewPageInLanguage', { language: turn.language })}
    </p>}
    {awaitingClarification ? <button type="button" className="studio-turn-action" data-studio-clarification-reopen
      disabled={!canAnswerClarification} aria-haspopup="dialog" aria-expanded={clarificationOpen}
      aria-controls={clarificationOpen ? clarificationId : undefined}
      title={turn.language !== language ? t('studio.retryLanguage', { language: turn.language }) : undefined}
      onClick={() => reopenClarification(turn)}>{t('studio.clarificationReopen')}<ChevronRight size={13} aria-hidden="true" /></button>
      : turn.status === 'clarify' && !turn.external && !turn.archiveInterrupted && <p className={turn.clarificationAnswered ? 'studio-turn-confirmed' : 'studio-help'}
        data-studio-clarification-answered={turn.clarificationAnswered || undefined}>
        {turn.clarificationAnswered && <Check size={13} aria-hidden="true" />}
        {t(turn.clarificationAnswered ? 'studio.clarificationAnswered' : 'studio.clarificationInactive')}
      </p>}
    {awaitingClarification && turn.language !== language && <p className="studio-help">{t('studio.retryLanguage', { language: turn.language })}</p>}
    {canRetry && <button type="button" className="studio-turn-action" onClick={() => retry(turn)}>
      <RefreshCw size={13} aria-hidden="true" />{retryLabel?.(turn) ?? t('studio.retry')}
    </button>}
    {turn.restored && !turn.archiveInterrupted && !turn.external && (turn.status === 'failed' || turn.status === 'stopped')
      && (turn.retryRestricted || Boolean(turn.unavailableAttachments?.length)) && <p className="studio-help">{t('studio.archivedRetryUnavailable')}</p>}
  </>;
}

export function StudioRecentResult({ turn, action, ...controls }: StudioTurnControls & {
  turn: StudioTurn;
  action?: StudioResultAction;
}) {
  const { t } = useTranslation();
  if (turn.status === 'pending') return null;
  const status = studioTurnStatus(t, turn);
  const reply = controls.latestClarificationId === turn.id ? undefined : turn.clarification?.question ?? turn.reply;
  const failed = turn.status === 'failed';
  return <div className="studio-recent-result" data-studio-recent-result={turn.status}
    data-studio-archived-interrupted={turn.archiveInterrupted || undefined}
    data-studio-reply-provider={studioReplyProvider(turn)} data-studio-reply-model={turn.selection?.model}
    data-studio-reply-effort={turn.selection?.effort}
    data-studio-page-feedback-status={turn.target?.kind === 'page' ? turn.status : undefined}>
    {reply && <p className="studio-help" role="status" title={reply}>
      {turn.selection?.provider === 'agy' && <strong>{studioReplyLabel(t, turn)} · </strong>}{reply}</p>}
    {turn.characterExtraction ? <StudioCharacterExtractionStatus summary={turn.characterExtraction} />
      : status && status !== reply && <p className={failed ? 'studio-error-text' : 'studio-help'}
        role={failed ? 'alert' : 'status'} title={status}>{status}</p>}
    {!turn.external && <StudioTurnUsage usage={turn.usage} />}
    <StudioTurnActions {...controls} turn={turn} action={action} />
  </div>;
}

function StudioTurnAttachments({ assets, filenames, names, reuse }: {
  assets: WorkspaceAssets;
  filenames: string[];
  names: Record<string, string>;
  reuse: (filename: string) => boolean;
}) {
  const { t } = useTranslation();
  const [preview, setPreview] = useState<{ filename: string; label: string } | null>(null);
  return <div className="studio-turn-attachments" role="group" aria-label={t('studio.turnAttachments')}>
    <ul className="studio-composer-reference-list">
      {filenames.map((filename, index) => {
        const label = names[filename] || t('studio.attachment', { number: index + 1 });
        return <li key={filename}><button type="button" className="studio-composer-reference" data-studio-sent-attachment={filename}
          aria-label={t('studio.enlargeImage', { image: label })} title={label} onClick={() => setPreview({ filename, label })}>
          <img src={assets.image(filename)} alt="" loading="lazy" />
        </button></li>;
      })}
    </ul>
    {preview && <StudioImageZoomDialog src={assets.image(preview.filename)} label={preview.label} onClose={() => setPreview(null)}
      action={{ label: t('studio.reuseAttachment'), run: () => reuse(preview.filename) }} />}
  </div>;
}

export function StudioHistory({ assets, turns, phase, action, attachmentNames, reuseAttachment, ...controls }: StudioTurnControls & {
  assets: WorkspaceAssets;
  turns: StudioTurn[];
  phase: StudioChatPhase;
  action: (turn: StudioTurn) => StudioResultAction | undefined;
  attachmentNames: Record<string, string>;
  reuseAttachment: (filename: string) => boolean;
}) {
  const { t } = useTranslation();
  const last = turns[turns.length - 1];
  if (!last) return <p className="studio-help">{t('studio.noHistory')}</p>;
  return (
    <ol className="studio-history" data-studio-history>
      {turns.map(turn => {
        const target = turn.target ?? turn.intent.target;
        const subject = (target && controls.targetLabel(target)) || turn.characterDesign?.name || describeStudioPage(t, turn.page);
        const status = studioTurnStatus(t, turn);
        const failed = turn.status === 'failed';
        const applied = turn.status === 'applied' && !turn.archiveInterrupted;
        const reply = turn.status === 'clarify' ? turn.clarification?.question || turn.reply : turn.reply;
        const showReply = reply && turn.id !== controls.latestClarificationId;
        const files = turn.intent.attachments?.filter(filename => !turn.unavailableAttachments?.includes(filename)) ?? [];
        return (
          <li key={turn.id} className="studio-turn" data-studio-turn-id={turn.id} data-studio-archived-interrupted={turn.archiveInterrupted || undefined}>
            <p className="studio-turn-context"><strong>{t('studio.you')}</strong><span>{subject} · {turn.language}</span></p>
            <p className="studio-turn-text studio-turn-text--request">{turn.intent.userLabel ?? turn.intent.message}</p>
            {files.length > 0 && <StudioTurnAttachments assets={assets} filenames={files}
              names={attachmentNames} reuse={reuseAttachment} />}
            {Boolean(turn.unavailableAttachments?.length) && <p className="studio-help" data-studio-archived-attachments-unavailable>
              {t('studio.archivedAttachmentsUnavailable', { count: turn.unavailableAttachments?.length })}
            </p>}
            {(showReply || (turn.selection?.provider === 'agy' && turn.status !== 'pending')) && <div className="studio-turn-reply"
              data-studio-reply-provider={studioReplyProvider(turn)} data-studio-reply-model={turn.selection?.model} data-studio-reply-effort={turn.selection?.effort}>
              <strong title={[turn.modelLabel ?? turn.selection?.model, turn.selection?.effort].filter(Boolean).join(' · ') || undefined}>
                {studioReplyLabel(t, turn)}</strong>{showReply && <p className="studio-turn-text">{reply}</p>}</div>}
            {turn.status === 'pending' && <p className="studio-help">
              {t(studioChatProgressKey(phase), { name: turn.characterDesign?.name ?? '', provider: turn.selection?.provider === 'agy' ? turn.modelLabel || turn.selection.model : t('studio.codex') })}
            </p>}
            {turn.characterExtraction ? <StudioCharacterExtractionStatus summary={turn.characterExtraction} />
              : status && status !== turn.reply && <p className={failed ? 'studio-error-text' : applied ? 'studio-turn-confirmed' : 'studio-help'}>
                {applied && <Check size={13} aria-hidden="true" />}{status}
              </p>}
            {!turn.external && turn.status !== 'pending' && <StudioTurnUsage usage={turn.usage} />}
            <StudioTurnActions {...controls} canRespond={controls.canRespond && turn.id === last.id} turn={turn} action={action(turn)} />
          </li>
        );
      })}
    </ol>
  );
}

export function StudioPaginationPanel({ proposal, error, stale = false, change, confirm, revise, dismiss }: {
  proposal: StudioPaginationProposal;
  error: string;
  stale?: boolean;
  change: (action: Pagination) => void;
  confirm: () => void;
  revise?: () => void;
  dismiss: () => void;
}) {
  const { t } = useTranslation();
  const id = useId();
  const { action, context } = proposal;
  const hasPages = context.pages.length > 0;
  return (
    <div className="studio-proposal-review">
      <div className="studio-proposal-scroll">
        {hasPages && <details className="studio-current-pages">
        <summary>{t('studio.currentPages')} · {context.pages.length}</summary>
        <ul>
          {context.pages.map(page => <li key={page.id}><strong>{describeStudioPage(t, page)}</strong> {page.text || page.scene}</li>)}
        </ul>
      </details>}
      <fieldset className="studio-proposal-fields">
        <legend>{t('studio.proposedPages')}</legend>
        <div className="studio-proposal-columns">
          <div className="studio-field">
            <label htmlFor={`${id}-cover`}>{t('studio.cover')}</label>
            <textarea id={`${id}-cover`} rows={2} maxLength={8000} value={action.cover}
              onChange={event => change({ ...action, cover: event.target.value })} />
          </div>
          <div className="studio-field">
            <label htmlFor={`${id}-author`}>{t('studio.author')}</label>
            <input id={`${id}-author`} type="text" maxLength={8000} value={action.author}
              onChange={event => change({ ...action, author: event.target.value })} />
          </div>
        </div>
        {action.title !== null && (
          <div className="studio-field">
            <label htmlFor={`${id}-title`}>{t('studio.titlePage')}</label>
            <textarea id={`${id}-title`} rows={2} maxLength={8000} value={action.title}
              onChange={event => change({ ...action, title: event.target.value })} />
          </div>
        )}
        {action.pages.map((page, index) => {
          const label = t('studio.page', { number: index + 1 });
          const set = (field: 'text' | 'scene', value: string) => change({
            ...action, pages: action.pages.map((current, position) => position === index ? { ...current, [field]: value } : current),
          });
          return (
            <fieldset key={index} className="studio-proposal-page">
              <legend>{label}</legend>
              <div className="studio-proposal-columns">
                <div className="studio-field">
                  <label htmlFor={`${id}-caption-${index}`}>{t('studio.caption')}</label>
                  <textarea id={`${id}-caption-${index}`} rows={2} maxLength={8000} value={page.text}
                    onChange={event => set('text', event.target.value)} />
                </div>
                <div className="studio-field">
                  <label htmlFor={`${id}-scene-${index}`}>{t('studio.scene')}</label>
                  <textarea id={`${id}-scene-${index}`} rows={2} maxLength={4000} value={page.scene}
                    onChange={event => set('scene', event.target.value)} />
                </div>
              </div>
            </fieldset>
          );
        })}
        </fieldset>
      </div>
      <footer className="studio-proposal-footer">
        {hasPages && <p className="studio-help">{t('studio.reviewWarning')}</p>}
        {stale && <p className="studio-error-text" role="alert">{t('studio.paginationProposalStale')}</p>}
        {error && <p className="studio-error-text" role="alert">{error}</p>}
        <div className="studio-actions studio-actions--end">
          {revise && <button type="button" className="studio-button" onClick={revise}>{t('studio.revisePagination')}</button>}
          <button type="button" className="studio-button" onClick={dismiss}>{t('common.cancel')}</button>
          <button type="button" className="studio-button studio-button--primary" disabled={stale} onClick={confirm}><BookOpen size={15} />{t(hasPages ? 'studio.replacePages' : 'studio.createPages')}</button>
        </div>
      </footer>
    </div>
  );
}
