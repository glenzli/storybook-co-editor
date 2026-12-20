import { useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { getStoryPageIndexAtOffset, validateStoryScript } from '../../story/script';

interface ScriptPanelProps {
  value: string;
  onChange: (value: string, expectedScript?: string) => boolean;
  onCursorChange: (pageIndex: number | null) => void;
  contentLanguage: string;
}

export function ScriptPanel({ value, onChange, onCursorChange, contentLanguage }: ScriptPanelProps) {
  const { t } = useTranslation();
  const [drafts, setDrafts] = useState<Record<string, { base: string; text: string }>>({});
  const draft = drafts[contentLanguage];
  const localValue = draft?.text ?? value;
  const draftConflict = draft && draft.text !== value && draft.base !== value;
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const gutterRef = useRef<HTMLDivElement>(null);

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
    if (timeoutRef.current) clearTimeout(timeoutRef.current);
    timeoutRef.current = null;
    if (!onChange(nextValue, expectedScript)) return false;
    clearDraft();
    return true;
  };

  const handleChange = (nextValue: string) => {
    if (timeoutRef.current) clearTimeout(timeoutRef.current);
    timeoutRef.current = null;
    if (nextValue === value) {
      clearDraft();
      return;
    }
    const base = draftConflict ? draft.base : value;
    setDrafts(current => ({ ...current, [contentLanguage]: { base, text: nextValue } }));
    if (base === value) timeoutRef.current = setTimeout(() => commitValue(nextValue, base), 1500);
  };

  const errors = validateStoryScript(localValue);
  const lineCount = localValue.split('\n').length;

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-3 overflow-hidden p-3" data-formatted-script>
      <p className="shrink-0 text-xs leading-relaxed text-muted-foreground">
        {t('rightSidebar.scriptHelp')}
      </p>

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
          onBlur={() => {
            if (draft && !draftConflict && localValue !== value) commitValue(localValue, draft.base);
          }}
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
