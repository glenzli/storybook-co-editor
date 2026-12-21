import { useId, useLayoutEffect, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, ChevronDown, ListOrdered } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { getStoryPageIndexAtOffset, shiftStoryBodyPageNumbers, validateStoryScript } from '../../story/script';

interface ScriptPanelProps {
  value: string;
  onChange: (value: string, expectedScript?: string) => boolean;
  onCursorChange: (pageIndex: number | null) => void;
  contentLanguage: string;
}

const SHIFT_MESSAGES = {
  invalidRange: 'rightSidebar.scriptShiftInvalidRange',
  outOfBounds: 'rightSidebar.scriptShiftOutOfBounds',
  collision: 'rightSidebar.scriptShiftCollision',
  noMatches: 'rightSidebar.scriptShiftNoMatches',
  stale: 'rightSidebar.scriptShiftStale',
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

export function ScriptPanel({ value, onChange, onCursorChange, contentLanguage }: ScriptPanelProps) {
  const { t } = useTranslation();
  const [drafts, setDrafts] = useState<Record<string, { base: string; text: string }>>({});
  const [shiftForm, setShiftForm] = useState<ScriptShiftForm | null>(null);
  const shiftId = useId();
  const shiftControlsRef = useRef<HTMLDivElement>(null);
  const shiftTriggerRef = useRef<HTMLButtonElement>(null);
  if (shiftForm && shiftForm.language !== contentLanguage) setShiftForm(null);
  const draft = drafts[contentLanguage];
  const localValue = draft?.text ?? value;
  const draftConflict = draft && draft.text !== value && draft.base !== value;
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const gutterRef = useRef<HTMLDivElement>(null);

  const cancelPendingCommit = () => {
    if (timeoutRef.current) clearTimeout(timeoutRef.current);
    timeoutRef.current = null;
  };

  useLayoutEffect(() => () => {
    if (timeoutRef.current) clearTimeout(timeoutRef.current);
    timeoutRef.current = null;
  }, [value, contentLanguage]);

  const clearDraft = () => setDrafts(current => {
    if (!(contentLanguage in current)) return current;
    const next = { ...current };
    delete next[contentLanguage];
    return next;
  });

  const commitValue = (nextValue: string, expectedScript = value) => {
    cancelPendingCommit();
    if (!onChange(nextValue, expectedScript)) return false;
    clearDraft();
    return true;
  };

  const handleChange = (nextValue: string) => {
    cancelPendingCommit();
    if (nextValue === value) {
      clearDraft();
      return;
    }
    const base = draftConflict ? draft.base : value;
    setDrafts(current => ({ ...current, [contentLanguage]: { base, text: nextValue } }));
    if (base === value && !shiftForm) timeoutRef.current = setTimeout(() => commitValue(nextValue, base), 1500);
  };

  const commitPendingDraft = () => {
    if (draft && !draftConflict && localValue !== value) commitValue(localValue, draft.base);
  };

  const closeShiftForm = () => {
    setShiftForm(null);
    commitPendingDraft();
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
    const committed = commitValue(result.script);
    setShiftForm({ ...shiftForm, feedback: { message: committed ? 'applied' : 'stale' } });
  };

  const errors = validateStoryScript(localValue);
  const lineCount = localValue.split('\n').length;
  const shiftFields = [
    { field: 'start', label: t('rightSidebar.scriptShiftStart'), placeholder: t('rightSidebar.scriptShiftUnboundedStart') },
    { field: 'end', label: t('rightSidebar.scriptShiftEnd'), placeholder: t('rightSidebar.scriptShiftUnboundedEnd') },
    { field: 'step', label: t('rightSidebar.scriptShiftStep'), placeholder: '1' },
  ] as const;

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-3 overflow-hidden p-3" data-formatted-script
      onBlur={event => {
        // Moving focus into the adjustment controls must keep the pending draft available for the batch edit.
        if (shiftControlsRef.current?.contains(event.relatedTarget)) {
          cancelPendingCommit();
          return;
        }
        if (shiftForm) closeShiftForm();
        else commitPendingDraft();
      }}>
      <p className="shrink-0 text-xs leading-relaxed text-muted-foreground">
        {t('rightSidebar.scriptHelp')}
      </p>

      <div ref={shiftControlsRef} className="relative -mt-1 flex shrink-0 justify-end" onFocus={cancelPendingCommit}
        onKeyDown={event => {
          if (event.key !== 'Escape' || !shiftForm) return;
          event.preventDefault();
          event.stopPropagation();
          shiftTriggerRef.current?.focus();
          closeShiftForm();
        }}>
        <button type="button" ref={shiftTriggerRef} aria-expanded={Boolean(shiftForm)} aria-controls={shiftId}
          className="flex items-center gap-1.5 rounded border border-border bg-background px-2 py-1 text-xs font-medium hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
          onMouseDown={event => event.preventDefault()}
          onClick={event => {
            event.currentTarget.focus();
            if (shiftForm) closeShiftForm();
            else {
              cancelPendingCommit();
              setShiftForm({ language: contentLanguage, start: '', end: '', step: '1' });
            }
          }}>
          <ListOrdered size={14} aria-hidden="true" />{t('rightSidebar.scriptShiftPages')}
          <ChevronDown size={12} aria-hidden="true" className={shiftForm ? 'rotate-180' : undefined} />
        </button>
        {shiftForm && (
          <div id={shiftId} tabIndex={-1} role="group" aria-label={t('rightSidebar.scriptShiftPages')}
            className="absolute inset-x-0 top-full z-10 mt-1 space-y-2 rounded-md border border-border bg-background p-2.5 shadow-md outline-none">
            <div className="grid grid-cols-3 gap-2">
              {shiftFields.map(({ field, label, placeholder }) => (
                <label key={field} className="grid min-w-0 gap-1">
                  <span className="truncate text-xs text-muted-foreground">{label}</span>
                  <input type="text" inputMode="numeric" value={shiftForm[field]} placeholder={placeholder}
                    className="h-7 w-full min-w-0 rounded border border-border bg-background px-2 text-xs tabular-nums outline-none focus:ring-1 focus:ring-primary"
                    onChange={event => setShiftForm({ ...shiftForm, [field]: event.target.value, feedback: undefined })} />
                </label>
              ))}
            </div>
            <div className="grid grid-cols-2 gap-2">
              <button type="button" disabled={Boolean(draftConflict)} onClick={() => applyShift(-1)}
                onMouseDown={event => event.preventDefault()}
                className="flex items-center justify-center gap-1 whitespace-nowrap rounded border border-border px-1 py-1.5 text-xs hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary disabled:opacity-50">
                <ArrowUp size={13} className="shrink-0" aria-hidden="true" />{t('rightSidebar.scriptShiftEarlier')}
              </button>
              <button type="button" disabled={Boolean(draftConflict)} onClick={() => applyShift(1)}
                onMouseDown={event => event.preventDefault()}
                className="flex items-center justify-center gap-1 whitespace-nowrap rounded border border-border px-1 py-1.5 text-xs hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary disabled:opacity-50">
                <ArrowDown size={13} className="shrink-0" aria-hidden="true" />{t('rightSidebar.scriptShiftLater')}
              </button>
            </div>
            {shiftForm.feedback && (
              <p role="status" className={`text-xs ${shiftForm.feedback.message === 'applied' ? 'text-muted-foreground' : 'text-destructive'}`}>
                {t(SHIFT_MESSAGES[shiftForm.feedback.message], { page: shiftForm.feedback.page })}
              </p>
            )}
          </div>
        )}
      </div>

      <div className="flex min-h-0 flex-1 overflow-hidden rounded-md border border-border bg-background transition-all focus-within:ring-1 focus-within:ring-primary">
        <div
          ref={gutterRef}
          aria-hidden="true"
          className="w-10 shrink-0 select-none overflow-hidden border-r border-border/50 bg-muted/10 px-2 py-3 text-right font-mono text-xs text-muted-foreground/50"
        >
          {Array.from({ length: lineCount }).map((_, index) => (
            <div key={index} className="leading-[1.5rem]">{index + 1}</div>
          ))}
        </div>
        <textarea
          className="min-h-0 min-w-0 flex-1 resize-none overflow-auto whitespace-pre bg-transparent px-3 py-3 font-mono text-sm leading-[1.5rem] text-foreground focus:outline-none"
          aria-label={t('rightSidebar.script')}
          aria-invalid={errors.length > 0}
          value={localValue}
          onChange={event => handleChange(event.target.value)}
          onSelect={event => {
            if (draftConflict) return;
            onCursorChange(getStoryPageIndexAtOffset(localValue, event.currentTarget.selectionStart));
          }}
          onScroll={event => {
            if (gutterRef.current) gutterRef.current.scrollTop = event.currentTarget.scrollTop;
          }}
          wrap="off"
        />
      </div>

      {draftConflict && (
        <div role="status" className="space-y-2 rounded-md border bg-muted/40 p-2 text-xs">
          <p>{t('rightSidebar.scriptDraftConflict')}</p>
          <div className="flex flex-wrap gap-2">
            <button type="button" className="rounded border bg-background px-2 py-1 hover:bg-muted" onClick={clearDraft}>
              {t('rightSidebar.loadLatestScript')}
            </button>
            <button type="button" className="rounded border bg-background px-2 py-1 hover:bg-muted" onClick={() => commitValue(draft.text, value)}>
              {t('rightSidebar.applyScriptDraft')}
            </button>
          </div>
        </div>
      )}

      {errors.length > 0 && (
        <div role="status" className="flex max-h-32 shrink-0 flex-col gap-1 overflow-y-auto rounded-md border border-red-500/30 bg-red-500/10 p-2">
          <span className="mb-0.5 text-xs font-bold text-red-500">
            {t('rightSidebar.invalidTags')}
          </span>
          <ul className="space-y-0.5 text-xs text-red-500/80">
            {errors.map((error, index) => (
              <li key={index}>
                {t('rightSidebar.invalidTagLine', { line: error.line })}{' '}
                <code className="rounded bg-red-500/20 px-1">{error.tag}</code>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
