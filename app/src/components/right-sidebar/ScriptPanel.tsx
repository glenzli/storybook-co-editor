import { useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Check, Code, List } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { planScriptPages } from '../../editor/scriptPages';
import { retainScriptBodySlots, scriptStructureRawReviewEdition, type ScriptPageOperation } from '../../editor/scriptStructure';
import { localizeAppError } from '../../i18n';
import { getDefaultProjectLanguage } from '../../project/languages';
import type { ProjectState } from '../../project/model';
import type { PageTextGroupEdit } from '../../project/pageTextEditing';
import { clearStoryPageText, getStoryPageIndexAtOffset, getStoryTags, replaceStoryAuthorText, replaceStoryRegionText,
  validateStoryScript } from '../../story/script';
import { MAX_STUDIO_SOURCE_LENGTH } from '../../storyboard/contract';
import { ScriptPageList } from './ScriptPageList';

export interface ScriptDraftRequest {
  id: number;
  text: string;
  language: string;
}

interface ScriptPanelProps {
  project: ProjectState;
  value: string;
  apply: (value: string, expectedScript: string) => boolean;
  applyPageText: (value: string, expectedScript: string) => boolean;
  changeStructure: (operation: ScriptPageOperation, value: string, expectedScript: string) => boolean;
  changeTextGroups: (pageId: string, operation: PageTextGroupEdit, value: string, expectedScript: string) => number;
  selectedPageId: string | null;
  onSelectPage: (pageId: string) => void;
  request?: ScriptDraftRequest;
  onCursorChange: (pageIndex: number | null) => void;
  onSwitchLanguage: (language: string) => void;
  contentLanguage: string;
}

interface ScriptDraft {
  base: string;
  text: string;
  fields?: Record<string, string>;
}

const validCaption = (value: string) => !value.includes('\0') && !getStoryTags(value).length && !validateStoryScript(value).length;

export function ScriptPanel({ project, value, apply, applyPageText, changeStructure, changeTextGroups, selectedPageId, onSelectPage,
  request, onCursorChange, onSwitchLanguage, contentLanguage }: ScriptPanelProps) {
  const { t } = useTranslation();
  const initialRequest = request?.language === contentLanguage ? request : undefined;
  const [drafts, setDrafts] = useState<Record<string, ScriptDraft>>(() => initialRequest
    ? { [contentLanguage]: { base: value, text: initialRequest.text } } : {});
  const [view, setView] = useState<'pages' | 'raw'>(initialRequest ? 'raw' : 'pages');
  const [structureError, setStructureError] = useState<string | null>(null);
  const issueId = useId();
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const gutterRef = useRef<HTMLDivElement>(null);
  const handledRequest = useRef(initialRequest?.id);
  const draft = drafts[contentLanguage];
  const localValue = draft?.text ?? value;
  const fields = draft?.fields;
  const draftConflict = Boolean(draft && (draft.text !== value || fields) && draft.base !== value);
  const invalidFields = Object.values(fields ?? {}).some(text => !validCaption(text));
  const scriptTooLong = localValue.length > MAX_STUDIO_SOURCE_LENGTH;
  const rawDraftPending = Boolean(draft && !fields && localValue !== value);
  const needsRawReview = useMemo(() => scriptStructureRawReviewEdition(project), [project]);
  const primaryLanguage = getDefaultProjectLanguage(project);
  const isPrimary = contentLanguage === primaryLanguage;
  const plan = useMemo(() => view === 'raw' && !fields ? planScriptPages(project, contentLanguage, localValue) : null,
    [contentLanguage, fields, localValue, project, view]);
  const canApply = !draftConflict && (fields ? !invalidFields && !scriptTooLong && localValue !== value
    : plan?.ok === true && (localValue !== value || plan.structureChanged));
  const issue = plan?.ok === false ? plan.issue : undefined;
  const affectedLanguage = issue?.language && issue.language !== contentLanguage ? issue.language : undefined;
  const lineCount = view === 'raw' ? localValue.split(/\r\n|\r|\n/).length : 0;

  useLayoutEffect(() => {
    if (!request || request.language !== contentLanguage || handledRequest.current === request.id) return;
    handledRequest.current = request.id;
    if (draft && (draft.text !== value || invalidFields) && draft.text !== request.text && !window.confirm(t('rightSidebar.replaceScriptDraft'))) return;
    setDrafts(current => ({ ...current, [contentLanguage]: { base: value, text: request.text } }));
    setView('raw');
  }, [contentLanguage, draft, invalidFields, request, t, value]);

  const clearDraft = () => setDrafts(current => {
    if (!(contentLanguage in current)) return current;
    const next = { ...current };
    delete next[contentLanguage];
    return next;
  });

  const changeDraft = (text: string) => {
    if (text === value) clearDraft();
    else setDrafts(current => ({ ...current, [contentLanguage]: { base: draft?.base ?? value, text } }));
  };

  const applyDraft = () => {
    const applied = fields ? canApply && applyPageText(localValue, value) : plan?.ok && apply(localValue, value);
    if (applied) {
      setStructureError(null);
      clearDraft();
    }
  };

  const writeCaption = (pageId: string, index: number, slot: number, text: string) => {
    const nextFields = { ...fields, [`${pageId}/${slot}`]: text };
    const edited = !validCaption(text) ? localValue : slot === 0 ? replaceStoryAuthorText(localValue, text)
      : replaceStoryRegionText(localValue, index, slot, text);
    const script = edited === localValue ? localValue : retainScriptBodySlots(project, contentLanguage, edited);
    setDrafts(current => ({ ...current, [contentLanguage]: { base: draft?.base ?? value, text: script, fields: nextFields } }));
    setStructureError(null);
  };

  const clearCaption = (pageId: string, index: number) => {
    const remaining = Object.fromEntries(Object.entries(fields ?? {}).filter(([key]) => !key.startsWith(`${pageId}/`) || key === `${pageId}/0`));
    const script = retainScriptBodySlots(project, contentLanguage, clearStoryPageText(localValue, index));
    setDrafts(current => ({ ...current, [contentLanguage]: {
      base: draft?.base ?? value, text: script, fields: remaining,
    } }));
    setStructureError(null);
  };

  const applyStructure = (operation: ScriptPageOperation) => {
    setStructureError(null);
    try {
      if (changeStructure(operation, localValue, value)) clearDraft();
    } catch (error) {
      setStructureError(localizeAppError(error));
    }
  };

  const applyTextGroups = (pageId: string, operation: PageTextGroupEdit) => {
    setStructureError(null);
    try {
      const slot = changeTextGroups(pageId, operation, localValue, value);
      clearDraft();
      return slot;
    } catch (error) {
      setStructureError(localizeAppError(error));
    }
  };

  const goToLine = (line: number) => {
    const field = textareaRef.current;
    if (!field) return;
    const breaks = [...localValue.matchAll(/\r\n|\r|\n/g)];
    const previous = line > 1 ? breaks[line - 2] : undefined;
    const start = previous ? previous.index + previous[0].length : 0;
    const end = breaks[line - 1]?.index ?? localValue.length;
    field.focus();
    field.setSelectionRange(start, end);
  };

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-2 overflow-hidden p-3" data-formatted-script>
      <div className="flex shrink-0 items-center justify-between gap-2">
        <div className="inline-flex rounded-md bg-muted/70 p-0.5" role="group" aria-label={t('rightSidebar.scriptEditorView')}>
          {(['pages', 'raw'] as const).map(mode => {
            const Icon = mode === 'pages' ? List : Code;
            return <button key={mode} type="button" aria-pressed={view === mode} data-script-view={mode}
              onClick={() => setView(mode)}
              className={`inline-flex items-center gap-1.5 rounded px-2.5 py-1.5 text-xs font-medium ${view === mode ? 'bg-background shadow-sm' : 'text-muted-foreground hover:text-foreground'}`}>
              <Icon size={13} aria-hidden="true" />{t(mode === 'pages' ? 'rightSidebar.scriptPagesView' : 'rightSidebar.scriptRawView')}
            </button>;
          })}
        </div>
        {view === 'raw' && draft && (localValue !== value || invalidFields) && <button type="button" onClick={clearDraft}
          className="rounded px-1 py-1.5 text-xs text-muted-foreground hover:text-foreground">{t('rightSidebar.loadLatestScript')}</button>}
        {view === 'pages' && fields && <div className="flex items-center gap-2">
          <button type="button" onClick={clearDraft} className="rounded px-1 py-1.5 text-xs text-muted-foreground hover:text-foreground">{t('common.cancel')}</button>
          <button type="button" data-apply-script disabled={!canApply} onClick={applyDraft}
            className="inline-flex items-center gap-1.5 rounded-md bg-primary px-2.5 py-1.5 text-xs font-medium text-primary-foreground disabled:opacity-40">
            <Check size={14} aria-hidden="true" />{t('rightSidebar.scriptApplyCaptions')}
          </button>
        </div>}
      </div>
      {view === 'pages' ? <>
        {(rawDraftPending || needsRawReview) && <p role="status" className="text-xs leading-relaxed text-muted-foreground">
          {t(rawDraftPending ? 'rightSidebar.scriptRawDraftPending' : 'rightSidebar.scriptRawNeedsReview')}{' '}
          {needsRawReview && needsRawReview !== contentLanguage && <button type="button" className="underline underline-offset-2"
            onClick={() => { onSwitchLanguage(needsRawReview); setView('raw'); }}>
            {t('rightSidebar.openScriptEdition', { language: needsRawReview })}
          </button>}
        </p>}
        <ScriptPageList project={project} language={contentLanguage} script={rawDraftPending ? value : localValue} selectedPageId={selectedPageId} fieldValues={fields}
          textDisabled={draftConflict || rawDraftPending || needsRawReview === contentLanguage}
          structureDisabled={draftConflict || rawDraftPending || Boolean(needsRawReview) || invalidFields || scriptTooLong}
          onSelect={onSelectPage} onText={writeCaption} onClear={clearCaption} onStructure={applyStructure} onTextGroups={applyTextGroups} />
      </> : <>
      <p className="shrink-0 text-xs leading-relaxed text-muted-foreground">
        {t(isPrimary ? 'rightSidebar.scriptHelp' : 'rightSidebar.secondaryScriptHelp')}
      </p>

      <button type="button" data-apply-script disabled={!canApply} onClick={applyDraft}
        className="inline-flex shrink-0 items-center gap-1.5 self-start rounded-md bg-primary px-2.5 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary disabled:opacity-50">
        <Check size={14} aria-hidden="true" />{t(localValue === value && plan?.ok && plan.structureChanged
          ? 'rightSidebar.updatePagesFromScript' : 'rightSidebar.applyScript')}
      </button>

      {plan?.ok && plan.structureChanged && <p className="shrink-0 text-xs text-muted-foreground" data-script-page-changes>
        {plan.added || plan.removed ? [
          plan.added && t('rightSidebar.scriptPagesAdded', { count: plan.added }),
          plan.removed && t('rightSidebar.scriptPagesRemoved', { count: plan.removed }),
        ].filter(Boolean).join(' · ')
          : t('rightSidebar.scriptPageOrderChanged')}
      </p>}

      <div className="flex min-h-0 flex-1 overflow-hidden rounded-md border border-border bg-background focus-within:ring-1 focus-within:ring-primary">
        <div ref={gutterRef} aria-hidden="true"
          className="w-10 shrink-0 select-none overflow-hidden border-r border-border/50 bg-muted/10 px-2 py-3 text-right font-mono text-xs text-muted-foreground/50">
          {Array.from({ length: lineCount }, (_, index) => <div key={index} className="leading-[1.5rem]">{index + 1}</div>)}
        </div>
        <textarea ref={textareaRef} data-script-draft
          className="min-h-0 min-w-0 flex-1 resize-none overflow-auto whitespace-pre bg-transparent px-3 py-3 font-mono text-sm leading-[1.5rem] text-foreground focus:outline-none"
          aria-label={t('rightSidebar.script')} aria-invalid={Boolean(issue)} aria-describedby={issue ? issueId : undefined}
          value={localValue} onChange={event => changeDraft(event.target.value)}
          onSelect={event => {
            if (draftConflict || plan?.ok === false || plan?.ok && plan.structureChanged) return;
            onCursorChange(getStoryPageIndexAtOffset(localValue, event.currentTarget.selectionStart));
          }}
          onScroll={event => { if (gutterRef.current) gutterRef.current.scrollTop = event.currentTarget.scrollTop; }}
          wrap="off" />
      </div>
      </>}

      {structureError && <p role="alert" className="shrink-0 text-xs text-destructive">{structureError}</p>}
      {(invalidFields || scriptTooLong && fields) && <p role="alert" className="shrink-0 text-xs text-destructive">
        {t(invalidFields ? 'rightSidebar.coverTextInvalid' : 'rightSidebar.scriptIssues.script-limit')}
      </p>}

      {draftConflict && <div role="status" className="shrink-0 space-y-2 rounded-md border bg-muted/40 p-2 text-xs">
        <p>{t('rightSidebar.scriptDraftConflict')}</p>
        <div className="flex flex-wrap gap-2">
          <button type="button" className="rounded border bg-background px-2 py-1 hover:bg-muted" onClick={clearDraft}>
            {t('rightSidebar.loadLatestScript')}
          </button>
          {!fields && view === 'raw' && <button type="button" className="rounded border bg-background px-2 py-1 hover:bg-muted disabled:opacity-50"
            disabled={!plan?.ok} onClick={applyDraft}>{t('rightSidebar.applyScriptDraft')}</button>}
        </div>
      </div>}

      {issue && <div id={issueId} role="status" data-script-page-issue={issue.code}
        className="flex max-h-32 shrink-0 flex-col gap-1 overflow-y-auto rounded-md border border-destructive/30 bg-destructive/10 p-2 text-xs text-destructive">
        <p>{t(issue.code === 'title-mismatch' ? issue.hasTitle ? 'rightSidebar.scriptIssues.missingTitle' : 'rightSidebar.scriptIssues.extraTitle'
          : `rightSidebar.scriptIssues.${issue.code}`, { page: issue.page, language: issue.language ?? primaryLanguage })}</p>
        {(issue.line || issue.tag) && <div className="flex flex-wrap items-center gap-2">
          {issue.line && (!issue.language || issue.language === contentLanguage)
            ? <button type="button" onClick={() => goToLine(issue.line!)} className="underline underline-offset-2">
              {t('rightSidebar.scriptIssueLine', { line: issue.line })}
            </button> : issue.line ? <span>{t('rightSidebar.scriptIssueLine', { line: issue.line })}</span> : null}
          {issue.tag && <code className="rounded bg-destructive/10 px-1">{issue.tag}</code>}
        </div>}
        {affectedLanguage && <button type="button" onClick={() => onSwitchLanguage(affectedLanguage)}
          className="self-start underline underline-offset-2" data-script-review-edition={affectedLanguage}>
          {t('rightSidebar.openScriptEdition', { language: affectedLanguage })}
        </button>}
      </div>}
    </div>
  );
}
