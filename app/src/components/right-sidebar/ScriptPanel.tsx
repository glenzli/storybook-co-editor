import { useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, Check, ChevronDown, ListOrdered } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { planScriptPages } from '../../editor/scriptPages';
import { getDefaultProjectLanguage } from '../../project/languages';
import type { ProjectState } from '../../project/model';
import { getStoryPageIndexAtOffset, shiftStoryBodyPageNumbers } from '../../story/script';

export interface ScriptDraftRequest {
  id: number;
  text: string;
  language: string;
}

interface ScriptPanelProps {
  project: ProjectState;
  value: string;
  apply: (value: string, expectedScript: string) => boolean;
  request?: ScriptDraftRequest;
  onCursorChange: (pageIndex: number | null) => void;
  onSwitchLanguage: (language: string) => void;
  contentLanguage: string;
}

const SHIFT_MESSAGES = {
  invalidRange: 'rightSidebar.scriptShiftInvalidRange',
  outOfBounds: 'rightSidebar.scriptShiftOutOfBounds',
  collision: 'rightSidebar.scriptShiftCollision',
  noMatches: 'rightSidebar.scriptShiftNoMatches',
  applied: 'rightSidebar.scriptShiftApplied',
} as const;

interface ScriptShiftForm {
  language: string;
  start: string;
  end: string;
  step: string;
  feedback?: { message: keyof typeof SHIFT_MESSAGES; page?: number };
}

function parseShiftInput(value: string): number {
  return /^\d+$/.test(value.trim()) ? Number(value) : NaN;
}

export function ScriptPanel({ project, value, apply, request, onCursorChange, onSwitchLanguage, contentLanguage }: ScriptPanelProps) {
  const { t } = useTranslation();
  const initialRequest = request?.language === contentLanguage ? request : undefined;
  const [drafts, setDrafts] = useState<Record<string, { base: string; text: string }>>(() => initialRequest
    ? { [contentLanguage]: { base: value, text: initialRequest.text } } : {});
  const [shift, setShiftForm] = useState<ScriptShiftForm | null>(null);
  const shiftForm = shift?.language === contentLanguage ? shift : null;
  const shiftId = useId();
  const issueId = useId();
  const shiftTriggerRef = useRef<HTMLButtonElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const gutterRef = useRef<HTMLDivElement>(null);
  const handledRequest = useRef(initialRequest?.id);
  const draft = drafts[contentLanguage];
  const localValue = draft?.text ?? value;
  const draftConflict = Boolean(draft && draft.text !== value && draft.base !== value);
  const primaryLanguage = getDefaultProjectLanguage(project);
  const isPrimary = contentLanguage === primaryLanguage;
  const plan = useMemo(() => planScriptPages(project, contentLanguage, localValue), [contentLanguage, localValue, project]);
  const canApply = plan.ok && !draftConflict && (localValue !== value || plan.structureChanged);
  const issue = plan.ok ? undefined : plan.issue;
  const affectedLanguage = issue?.language && issue.language !== contentLanguage ? issue.language : undefined;
  const lineCount = localValue.split(/\r\n|\r|\n/).length;

  useLayoutEffect(() => {
    if (!request || request.language !== contentLanguage || handledRequest.current === request.id) return;
    handledRequest.current = request.id;
    if (draft && draft.text !== value && draft.text !== request.text && !window.confirm(t('rightSidebar.replaceScriptDraft'))) return;
    setDrafts(current => ({ ...current, [contentLanguage]: { base: value, text: request.text } }));
  }, [contentLanguage, draft, request, t, value]);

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
    if (!plan.ok) return;
    if (apply(localValue, value)) {
      setShiftForm(null);
      clearDraft();
    }
  };

  const applyShift = (direction: -1 | 1) => {
    if (!shiftForm || draftConflict) return;
    const start = shiftForm.start.trim() ? parseShiftInput(shiftForm.start) : undefined;
    const end = shiftForm.end.trim() ? parseShiftInput(shiftForm.end) : undefined;
    const step = parseShiftInput(shiftForm.step);
    if (!(step > 0)) {
      setShiftForm({ ...shiftForm, feedback: { message: 'invalidRange' } });
      return;
    }
    const result = shiftStoryBodyPageNumbers(localValue, { start, end, offset: direction * step });
    if ('error' in result) {
      setShiftForm({ ...shiftForm, feedback: {
        message: result.error, page: result.error === 'collision' ? result.page : undefined,
      } });
      return;
    }
    changeDraft(result.script);
    setShiftForm({ ...shiftForm, feedback: { message: 'applied' } });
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

  const shiftFields = [
    { field: 'start', label: t('rightSidebar.scriptShiftStart'), placeholder: t('rightSidebar.scriptShiftUnboundedStart') },
    { field: 'end', label: t('rightSidebar.scriptShiftEnd'), placeholder: t('rightSidebar.scriptShiftUnboundedEnd') },
    { field: 'step', label: t('rightSidebar.scriptShiftStep'), placeholder: '1' },
  ] as const;

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-2 overflow-hidden p-3" data-formatted-script>
      <p className="shrink-0 text-xs leading-relaxed text-muted-foreground">
        {t(isPrimary ? 'rightSidebar.scriptHelp' : 'rightSidebar.secondaryScriptHelp')}
      </p>

      <div className="relative flex shrink-0 flex-wrap items-center justify-between gap-2" onKeyDown={event => {
        if (event.key !== 'Escape' || !shiftForm) return;
        event.preventDefault();
        event.stopPropagation();
        setShiftForm(null);
        shiftTriggerRef.current?.focus();
      }}>
        <button type="button" data-apply-script disabled={!canApply} onClick={applyDraft}
          className="inline-flex items-center gap-1.5 rounded-md bg-primary px-2.5 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary disabled:opacity-50">
          <Check size={14} aria-hidden="true" />{t(localValue === value && plan.ok && plan.structureChanged
            ? 'rightSidebar.updatePagesFromScript' : 'rightSidebar.applyScript')}
        </button>
        {isPrimary && <button type="button" ref={shiftTriggerRef} aria-expanded={Boolean(shiftForm)} aria-controls={shiftId}
          className="flex items-center gap-1.5 rounded border border-border bg-background px-2 py-1 text-xs font-medium hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
          onClick={() => setShiftForm(shiftForm ? null : { language: contentLanguage, start: '', end: '', step: '1' })}>
          <ListOrdered size={14} aria-hidden="true" />{t('rightSidebar.scriptShiftPages')}
          <ChevronDown size={12} aria-hidden="true" className={shiftForm ? 'rotate-180' : undefined} />
        </button>}
        {shiftForm && <div id={shiftId} role="group" aria-label={t('rightSidebar.scriptShiftPages')}
          className="absolute inset-x-0 top-full z-10 mt-1 space-y-2 rounded-md border border-border bg-background p-2.5 shadow-md">
          <div className="grid grid-cols-3 gap-2">
            {shiftFields.map(({ field, label, placeholder }) => <label key={field} className="grid min-w-0 gap-1">
              <span className="truncate text-xs text-muted-foreground">{label}</span>
              <input type="text" inputMode="numeric" value={shiftForm[field]} placeholder={placeholder}
                className="h-7 w-full min-w-0 rounded border border-border bg-background px-2 text-xs tabular-nums outline-none focus:ring-1 focus:ring-primary"
                onChange={event => setShiftForm({ ...shiftForm, [field]: event.target.value, feedback: undefined })} />
            </label>)}
          </div>
          <div className="grid grid-cols-2 gap-2">
            <button type="button" disabled={draftConflict} onClick={() => applyShift(-1)}
              className="flex items-center justify-center gap-1 whitespace-nowrap rounded border border-border px-1 py-1.5 text-xs hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary disabled:opacity-50">
              <ArrowUp size={13} className="shrink-0" aria-hidden="true" />{t('rightSidebar.scriptShiftEarlier')}
            </button>
            <button type="button" disabled={draftConflict} onClick={() => applyShift(1)}
              className="flex items-center justify-center gap-1 whitespace-nowrap rounded border border-border px-1 py-1.5 text-xs hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary disabled:opacity-50">
              <ArrowDown size={13} className="shrink-0" aria-hidden="true" />{t('rightSidebar.scriptShiftLater')}
            </button>
          </div>
          {shiftForm.feedback && <p role="status" className={`text-xs ${shiftForm.feedback.message === 'applied' ? 'text-muted-foreground' : 'text-destructive'}`}>
            {t(SHIFT_MESSAGES[shiftForm.feedback.message], { page: shiftForm.feedback.page })}
          </p>}
        </div>}
      </div>

      {plan.ok && plan.structureChanged && <p className="shrink-0 text-xs text-muted-foreground" data-script-page-changes>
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
            if (draftConflict || !plan.ok || plan.structureChanged) return;
            onCursorChange(getStoryPageIndexAtOffset(localValue, event.currentTarget.selectionStart));
          }}
          onScroll={event => { if (gutterRef.current) gutterRef.current.scrollTop = event.currentTarget.scrollTop; }}
          wrap="off" />
      </div>

      {draftConflict && <div role="status" className="shrink-0 space-y-2 rounded-md border bg-muted/40 p-2 text-xs">
        <p>{t('rightSidebar.scriptDraftConflict')}</p>
        <div className="flex flex-wrap gap-2">
          <button type="button" className="rounded border bg-background px-2 py-1 hover:bg-muted" onClick={clearDraft}>
            {t('rightSidebar.loadLatestScript')}
          </button>
          <button type="button" className="rounded border bg-background px-2 py-1 hover:bg-muted disabled:opacity-50"
            disabled={!plan.ok} onClick={applyDraft}>{t('rightSidebar.applyScriptDraft')}</button>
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
