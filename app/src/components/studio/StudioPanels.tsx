import { useId, useState } from 'react';
import { BookOpen, Check, ChevronRight, Clipboard, FileText, ImagePlus, RefreshCw, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { MAX_STUDIO_REFERENCES, MAX_STUDIO_SOURCE_LENGTH, type StudioContext, type StudioPageContext } from '../../storyboard/contract';
import type { CharacterExtractionSummary } from './studioCharacterExtraction';
import { describeStudioPage, MAX_PAGINATION_INSTRUCTIONS_LENGTH, studioImageUrl, type Pagination } from './studioRequests';
import { studioChatProgressKey, type StudioChatPhase, type StudioPaginationProposal, type StudioTurn } from './useStudioChat';
import type { useStudioMaterials } from './useStudioMaterials';

interface DirectionFieldProps {
  value: string;
  label: string;
  placeholder?: string;
  conflict: string;
  saveLabel: string;
  maxLength: number;
  save: (value: string, base: string) => boolean;
}

function DirectionField({ value, label, placeholder, conflict, saveLabel, maxLength, save }: DirectionFieldProps) {
  const id = useId();
  const { t } = useTranslation();
  const [draft, setDraft] = useState<{ base: string; text: string } | null>(null);
  const changed = draft && draft.text !== value;
  const conflicting = changed && draft.base !== value;

  return (
    <div className="studio-field">
      <label htmlFor={id}>{label}</label>
      <textarea id={id} value={draft?.text ?? value} rows={2} placeholder={placeholder} maxLength={maxLength}
        onChange={event => setDraft({ base: draft?.base ?? value, text: event.target.value })} />
      {conflicting ? (
        <div className="studio-passive">
          <p>{conflict}</p>
          <button type="button" className="studio-button" onClick={() => setDraft(null)}>{t('studio.reload')}</button>
        </div>
      ) : changed ? (
        <div className="studio-actions">
          <button type="button" className="studio-button" onClick={() => {
            if (save(draft.text, draft.base)) setDraft(null);
          }}>{saveLabel}</button>
        </div>
      ) : null}
    </div>
  );
}

interface ManuscriptProps {
  source: string;
  filename?: string;
  attached: boolean;
  revising: boolean;
  loading: boolean;
  canSend: boolean;
  canPaginate: boolean;
  instructions: string;
  setInstructions: (text: string) => void;
  setSource: (text: string) => void;
  chooseSource: () => void;
  attachSource: () => void;
  paginate: () => void;
  makePages: () => void;
}

export function StudioManuscriptPanel({ source, filename, attached, revising, loading, canSend, canPaginate,
  instructions, setInstructions, setSource, chooseSource, attachSource, paginate, makePages }: ManuscriptProps) {
  const { t } = useTranslation();
  const id = useId();
  return (
    <div className="studio-field studio-manuscript-field">
      {(!revising || source) && <>
        <label htmlFor={id} className={revising ? undefined : 'sr-only'}>{t('studio.manuscript')}</label>
        {filename && <span className="studio-file-label" title={filename}><FileText size={13} />{filename}</span>}
        <textarea id={id} data-studio-manuscript value={source} onChange={event => setSource(event.target.value)} readOnly={revising}
          maxLength={MAX_STUDIO_SOURCE_LENGTH} placeholder={t('studio.manuscriptHint')} rows={4} />
      </>}
      {!revising && <div className="studio-actions">
        <button type="button" className="studio-button" onClick={chooseSource} disabled={loading}><FileText size={15} />{t('studio.openManuscript')}</button>
        {!attached && source.trim() && <button type="button" className="studio-button" onClick={attachSource}>{t('studio.attachManuscript')}</button>}
      </div>}
      {canPaginate && <div className="studio-field studio-pagination-instructions">
        <label htmlFor={`${id}-instructions`}>{t('studio.paginationInstructions')}</label>
        <textarea id={`${id}-instructions`} data-studio-pagination-instructions rows={2} value={instructions}
          onChange={event => setInstructions(event.target.value)} maxLength={MAX_PAGINATION_INSTRUCTIONS_LENGTH}
          aria-describedby={`${id}-guidance`} placeholder={t('studio.paginationInstructionsHint')} />
        <p id={`${id}-guidance`} className="studio-help">{t('studio.paginationLanguageHint')}</p>
      </div>}
      <div className="studio-actions">
        {!revising && <button type="button" className="studio-button" onClick={makePages} disabled={!source.trim() || !canPaginate}>{t('studio.createFromScript')}</button>}
        <button type="button" className="studio-button studio-button--primary" onClick={paginate}
          disabled={(!revising && !source.trim()) || !canSend || !canPaginate}>
          {t(revising ? 'studio.reviseWithAi' : 'studio.paginate')}
        </button>
      </div>
      {!canPaginate && <p className="studio-help">{t('studio.paginationBlocked')}</p>}
      {canPaginate && !revising && <p className="studio-help">{t('studio.scriptHint')}</p>}
    </div>
  );
}

export function StudioStylePanel({ style, references, materials, preview, setPreview, save }: {
  style: string;
  references: string[];
  materials: ReturnType<typeof useStudioMaterials>;
  preview: string | null;
  setPreview: (filename: string | null) => void;
  save: DirectionFieldProps['save'];
}) {
  const { t } = useTranslation();
  const previewName = preview && (materials.referenceNames[preview] || t('studio.reference', { number: references.indexOf(preview) + 1 }));
  return (
    <div className="studio-style-fields">
      <DirectionField value={style} label={t('studio.style')} placeholder={t('studio.styleHint')}
        conflict={t('studio.styleChanged')} saveLabel={t('studio.saveStyle')} save={save} maxLength={8000} />
      <div className="studio-field">
        <div className="studio-field-heading">
          <span className="studio-field-label">{t('studio.references')}</span>
          <span className="studio-help">{references.length}/{MAX_STUDIO_REFERENCES}</span>
        </div>
        {references.length > 0 && (
          <ul className="studio-reference-list">
            {references.map((reference, index) => {
              const label = materials.referenceNames[reference] || t('studio.reference', { number: index + 1 });
              return (
                <li key={reference} className="studio-reference">
                  <button type="button" className="studio-reference-open" aria-label={label} aria-pressed={preview === reference}
                    title={label} onClick={() => setPreview(preview === reference ? null : reference)}>
                    <img src={studioImageUrl(reference)} alt="" />
                  </button>
                  <button type="button" className="studio-icon-button studio-reference-remove" disabled={materials.loading}
                    title={t('studio.removeReference', { name: label })} aria-label={t('studio.removeReference', { name: label })}
                    onClick={() => { if (preview === reference) setPreview(null); materials.removeReference(reference); }}><X size={13} /></button>
                </li>
              );
            })}
          </ul>
        )}
        {preview && previewName && references.includes(preview) && (
          <figure className="studio-reference-preview">
            <img src={studioImageUrl(preview)} alt={previewName} />
            <figcaption>{previewName}</figcaption>
          </figure>
        )}
        <div className="studio-actions">
          <button type="button" className="studio-button" onClick={() => void materials.chooseReferences()}
            disabled={materials.loading || references.length >= MAX_STUDIO_REFERENCES}><ImagePlus size={15} />{t('studio.openReferences')}</button>
          <button type="button" className="studio-button" onClick={() => void materials.pasteReference()}
            disabled={materials.loading || references.length >= MAX_STUDIO_REFERENCES}><Clipboard size={15} />{t('studio.pasteReference')}</button>
        </div>
      </div>
    </div>
  );
}

export function StudioStoryboardPanel({ context, page, selectPage, save }: {
  context: StudioContext;
  page?: StudioPageContext;
  selectPage: (index: number) => void;
  save: (pageId: string, field: 'text' | 'scene', value: string, base: string) => boolean;
}) {
  const { t } = useTranslation();
  if (context.pages.length === 0) return <p className="studio-help">{t('studio.storyEmpty')}</p>;
  return (
    <>
      <div className="studio-page-tabs" aria-label={t('studio.storyboard')}>
        {context.pages.map(item => (
          <button key={item.id} type="button" className="studio-button" aria-current={item.id === page?.id ? 'page' : undefined}
            onClick={() => selectPage(item.index)}>{describeStudioPage(t, item)}</button>
        ))}
      </div>
      {page && !page.printOnly && (
        <div className="studio-style-fields" key={`${context.language}/${page.id}`}>
          <DirectionField value={page.text} label={t('studio.caption')} conflict={t('studio.captionChanged')}
            saveLabel={t('studio.saveCaption')} save={(value, base) => save(page.id, 'text', value, base)} maxLength={8000} />
          <DirectionField value={page.scene} label={t('studio.scene')} placeholder={t('studio.sceneHint')}
            conflict={t('studio.sceneChanged')} saveLabel={t('studio.saveScene')}
            save={(value, base) => save(page.id, 'scene', value, base)} maxLength={4000} />
        </div>
      )}
    </>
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

export function StudioHistory({ turns, phase, canRetry, retry, openQueue, openCharacters }: {
  turns: StudioTurn[];
  phase: StudioChatPhase;
  canRetry: boolean;
  retry: (turn: StudioTurn) => void;
  openQueue: () => void;
  openCharacters: () => void;
}) {
  const { t } = useTranslation();
  const last = turns[turns.length - 1];
  if (!last) return <p className="studio-help">{t('studio.noHistory')}</p>;
  return (
    <ol className="studio-history">
      {turns.map(turn => (
        <li key={turn.id} className="studio-turn">
          <p className="studio-turn-context"><strong>{t('studio.you')}</strong><span>{describeStudioPage(t, turn.page)} · {turn.language}</span></p>
          <p className="studio-turn-text studio-turn-text--request">{turn.intent.userLabel ?? turn.intent.message}</p>
          {turn.reply && <div className="studio-turn-reply"><strong>{t('studio.codex')}</strong><p className="studio-turn-text">{turn.reply}</p></div>}
          {turn.status === 'pending' && <p className="studio-help">
            {t(studioChatProgressKey(phase, turn.previewSkipped))}
          </p>}
          {turn.status === 'stopped' && <p className="studio-help">{t('studio.stopped')}</p>}
          {turn.characterExtraction ? <>
            <StudioCharacterExtractionStatus summary={turn.characterExtraction} />
            <button type="button" className="studio-turn-queue" onClick={openCharacters}>
              {t('studio.viewCharacters')}<ChevronRight size={13} aria-hidden="true" />
            </button>
          </> : turn.status === 'applied' && <p className="studio-turn-confirmed"><Check size={13} />{t('studio.updated')}</p>}
          {Boolean(turn.enqueued) && <button type="button" className="studio-turn-queue" onClick={openQueue}>
            {t('studio.jobsAdded', { count: turn.enqueued })}<ChevronRight size={13} />
          </button>}
          {turn.error && <p className="studio-error-text">{t('studio.chatFailed', { error: turn.error })}</p>}
          {canRetry && turn.id === last.id && (turn.status === 'failed' || turn.status === 'stopped') && (
            <button type="button" className="studio-button" onClick={() => retry(turn)}><RefreshCw size={14} />{t('studio.retry')}</button>
          )}
        </li>
      ))}
    </ol>
  );
}

export function StudioPaginationPanel({ proposal, error, change, confirm, revise, dismiss }: {
  proposal: StudioPaginationProposal;
  error: string;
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
        {error && <p className="studio-error-text" role="alert">{error}</p>}
        <div className="studio-actions studio-actions--end">
          {revise && <button type="button" className="studio-button" onClick={revise}>{t('studio.revisePagination')}</button>}
          <button type="button" className="studio-button" onClick={dismiss}>{t('common.cancel')}</button>
          <button type="button" className="studio-button studio-button--primary" onClick={confirm}><BookOpen size={15} />{t(hasPages ? 'studio.replacePages' : 'studio.createPages')}</button>
        </div>
      </footer>
    </div>
  );
}
