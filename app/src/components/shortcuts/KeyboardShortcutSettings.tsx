import { Plus, RefreshCw, RotateCcw, Search, X } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { localizeAppError } from '../../i18n';
import {
  DEFAULT_SHORTCUTS, isCompositionShortcutEvent, isModifierKey, MAX_SHORTCUT_BINDINGS, SHORTCUT_GROUPS, shortcutAliasesLabel,
  shortcutBindings, shortcutFromEvent, shortcutKeycapSlots, shortcutLabel, validateShortcutBindings,
  type ShortcutAction, type ShortcutIssue,
} from '../../editor/keyboardShortcuts';
import { canEditShortcuts, canResetShortcuts, type ShortcutMutationResult, type ShortcutSettingsStore, type ShortcutStoreState } from '../../editor/shortcutSettingsStore';

interface Recording { action: ShortcutAction; index: number; revision: string }
type LocalIssue = ShortcutIssue | { kind: 'changed' };
const isCorruption = (state: ShortcutStoreState) => state.readError?.split('|', 1)[0] === 'KEYBOARD_SHORTCUT_SETTINGS_CORRUPT';

function normalizeKeySearch(text: string) {
  return text.toLowerCase().replace(/\s+/g, '')
    .replace(/⌘\+?|(?:command|cmd)\+/g, 'meta+')
    .replace(/⌃\+?|control\+/g, 'ctrl+')
    .replace(/⌥\+?|option\+/g, 'alt+')
    .replace(/⇧\+?/g, 'shift+');
}

function ShortcutKeycaps({ binding, placeholder, recording = false }: { binding?: string; placeholder?: string; recording?: boolean }) {
  return <span aria-hidden="true" className="relative grid h-[26px] w-full grid-cols-[repeat(4,minmax(0,1fr))_minmax(0,1.35fr)] gap-[3px]">
    {shortcutKeycapSlots(placeholder ? undefined : binding).map(({ slot, label }) => (
      <span key={slot} data-shortcut-key-slot={slot} data-shortcut-key-occupied={label !== null}
        className={`flex min-w-0 items-center justify-center rounded-[5px] leading-none font-medium
          ${slot === 'key' ? 'text-xs' : label?.length === 1 ? 'text-sm' : 'text-[10px]'}
          ${label ? 'border border-border bg-background text-foreground group-hover/chord:bg-muted' : ''}`}>
        {label}
      </span>
    ))}
    {placeholder && <span className={`absolute inset-0 flex items-center justify-center rounded-[5px] border px-1 text-xs
      ${recording ? 'border-primary bg-primary/10 text-primary' : 'border-border bg-background text-muted-foreground group-hover/chord:bg-muted'}`}>
      {placeholder}
    </span>}
  </span>;
}

export function KeyboardShortcutSettings({ state, store }: {
  state: ShortcutStoreState;
  store: ShortcutSettingsStore;
}) {
  const { t } = useTranslation();
  const [search, setSearch] = useState('');
  const searchInput = useRef<HTMLInputElement>(null);
  const [recording, setRecording] = useState<Recording | null>(null);
  const [issue, setIssue] = useState<LocalIssue | null>(null);
  const canEdit = canEditShortcuts(state);
  const canReset = canResetShortcuts(state);
  const revision = state.record?.revision;
  const commandName = (action: ShortcutAction) => t(`shortcuts.actions.${action}`);
  const query = search.trim().toLocaleLowerCase();
  const keyQuery = normalizeKeySearch(query);
  const groups = SHORTCUT_GROUPS.map(group => {
    const title = t(`shortcuts.groups.${group.id}`);
    const actions = !query || title.toLocaleLowerCase().includes(query) ? group.actions : group.actions.filter(action => {
      if (commandName(action).toLocaleLowerCase().includes(query)) return true;
      const bindings = new Set([...shortcutBindings(state.overrides, action), ...DEFAULT_SHORTCUTS[action]]);
      return [...bindings].some(binding => [true, false].some(mac =>
        normalizeKeySearch(shortcutAliasesLabel(binding, mac)).includes(keyQuery)));
    });
    return { ...group, title, actions };
  }).filter(group => group.actions.length > 0);

  useEffect(() => { void store.refresh(); }, [store]);

  const handleResult = useCallback((result: ShortcutMutationResult) => {
    if (result.issue) setIssue(result.issue);
    else if (result.changed) setIssue({ kind: 'changed' });
  }, []);

  const begin = (action: ShortcutAction, index: number) => {
    if (!canEdit || !revision) return;
    setIssue(null);
    setRecording({ action, index, revision });
  };

  useEffect(() => {
    if (recording && recording.revision !== revision) {
      setRecording(null);
      setIssue({ kind: 'changed' });
    } else if (recording && !canEdit) setRecording(null);
  }, [recording, revision, canEdit]);

  useEffect(() => {
    if (!recording) return;
    const capture = (event: KeyboardEvent) => {
      if (isCompositionShortcutEvent(event) || isModifierKey(event.key)) return;
      if (event.key === 'Tab') { setRecording(null); return; }
      const binding = shortcutFromEvent(event);
      event.preventDefault();
      event.stopImmediatePropagation();
      if (event.key === 'Escape') { setRecording(null); setIssue(null); return; }
      if (event.repeat) return;
      if (!binding) { setIssue({ kind: 'invalid' }); return; }
      const current = store.getSnapshot();
      if (!canEditShortcuts(current) || current.record?.revision !== recording.revision) {
        setRecording(null);
        setIssue({ kind: 'changed' });
        return;
      }
      const bindings = [...shortcutBindings(current.overrides, recording.action)];
      bindings[recording.index] = binding;
      const problem = validateShortcutBindings(current.overrides, recording.action, bindings);
      if (problem) { setIssue(problem); return; }
      setRecording(null);
      setIssue(null);
      void store.setBindings(recording.action, bindings, recording.revision).then(handleResult);
    };
    window.addEventListener('keydown', capture, true);
    return () => window.removeEventListener('keydown', capture, true);
  }, [recording, store, handleResult]);

  const update = (operation: () => Promise<ShortcutMutationResult>) => {
    setRecording(null);
    setIssue(null);
    void operation().then(handleResult);
  };

  const localError = issue && (issue.kind === 'conflict' ? t('shortcuts.conflict', { command: commandName(issue.action) })
    : issue.kind === 'changed' ? t('shortcuts.changed')
      : t(`shortcuts.${issue.kind}Binding`));
  const error = localError || (state.saveError ? localizeAppError(state.saveError)
    : state.readError ? t('shortcuts.readFailed', { error: localizeAppError(state.readError) })
      : !state.valid ? t('shortcuts.invalidStored') : '');
  const resetRevision = isCorruption(state) ? 'corrupt' : revision;

  const chordClass = 'group/chord block h-[26px] w-full min-w-0 rounded-[5px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary disabled:opacity-50';
  const iconClass = 'inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-primary disabled:opacity-30';
  const rowIconClass = 'inline-flex h-[26px] w-6 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-primary disabled:opacity-30';
  return (
    <div className="space-y-3" data-keyboard-shortcuts-settings>
      <div className="sticky top-0 z-10 bg-background pb-1" role="search">
        <div className="relative flex h-9 items-center rounded-md border border-border bg-card focus-within:border-primary focus-within:ring-1 focus-within:ring-primary">
          <Search size={15} aria-hidden="true" className="pointer-events-none absolute start-2.5 text-muted-foreground" />
          <input ref={searchInput} type="text" data-shortcut-search value={search} aria-label={t('shortcuts.search')}
            placeholder={t('shortcuts.search')} onFocus={() => setRecording(null)} onChange={event => setSearch(event.target.value)}
            className="h-full min-w-0 flex-1 bg-transparent ps-8 pe-2 text-[13px] text-foreground outline-none placeholder:text-muted-foreground" />
          {search && <button type="button" className={`${iconClass} me-0.5`} aria-label={t('shortcuts.clearSearch')} title={t('shortcuts.clearSearch')}
            onClick={() => { setSearch(''); searchInput.current?.focus(); }}><X size={14} aria-hidden="true" /></button>}
        </div>
      </div>
      {error && <div className="flex items-start gap-2 rounded-md border border-border bg-muted/30 px-3 py-2.5 text-xs" role="alert" data-shortcut-error>
        <span className="min-w-0 flex-1 text-destructive">{error}</span>
        {state.readError && !isCorruption(state) && <button type="button" className={iconClass} disabled={state.loading || state.saving}
          data-shortcut-retry title={t('studio.retry')} aria-label={t('studio.retry')} onClick={() => { setIssue(null); void store.refresh(); }}><RefreshCw size={14} /></button>}
      </div>}
      <div>
        {groups.length === 0 && <p className="rounded-md border border-border py-5 text-center text-sm text-muted-foreground" role="status">
          {t('shortcuts.noMatches')}
        </p>}
        {groups.map(group => (
          <section key={group.id} aria-label={group.title} className="mb-3 last:mb-0">
            <h4 className="mb-1.5 text-xs font-semibold text-muted-foreground">{group.title}</h4>
            <div className="rounded-md border border-border">
              {group.actions.map(action => {
                const bindings = shortcutBindings(state.overrides, action);
                const name = commandName(action);
                const adding = recording?.action === action && recording.index === bindings.length;
                const custom = Object.prototype.hasOwnProperty.call(state.record?.overrides ?? {}, action);
                const defaults = DEFAULT_SHORTCUTS[action];
                return <div key={action} data-shortcut-command={action}
                  className="group grid min-h-[35px] grid-cols-[minmax(0,1fr)_minmax(0,208px)_24px_24px] items-start gap-x-1 gap-y-1 border-b border-border px-3 py-1 last:border-b-0 max-[640px]:grid-cols-[minmax(0,1fr)_24px_24px]">
                  <span className="grid min-h-[26px] min-w-0 content-center break-words text-[13px] max-[640px]:col-span-3">
                    {name}
                    {(custom || bindings.length !== defaults.length) && <span className="text-[11px] text-muted-foreground" data-shortcut-default>
                      {t('shortcuts.defaultBinding', { binding: defaults.map(binding => shortcutLabel(binding)).join(' / ') })}
                    </span>}
                  </span>
                  <div className="grid min-w-0 gap-1">
                    {bindings.map((binding, index) => {
                      const active = recording?.action === action && recording.index === index;
                      return <div key={index} data-shortcut-binding-line className="grid grid-cols-[minmax(0,1fr)_20px] items-center gap-1">
                        <button type="button" className={chordClass}
                          data-shortcut-binding={binding} data-shortcut-index={index} data-shortcut-recording={active || undefined}
                          disabled={!canEdit} onClick={() => begin(action, index)} aria-pressed={active}
                          aria-label={t('shortcuts.editBinding', { command: name, binding: shortcutAliasesLabel(binding) })}
                          title={active ? t('shortcuts.recordHint') : shortcutAliasesLabel(binding)}>
                          <ShortcutKeycaps binding={binding} placeholder={active ? t('shortcuts.recording') : undefined} recording={active} />
                        </button>
                        <button type="button" className={`inline-flex h-[26px] w-5 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-primary ${canEdit ? 'opacity-0 group-hover:opacity-100 group-focus-within:opacity-100' : 'invisible'}`}
                          disabled={!canEdit} data-shortcut-clear={index}
                          aria-label={t('shortcuts.removeBinding', { command: name, binding: shortcutAliasesLabel(binding) })}
                          title={t('shortcuts.removeBinding', { command: name, binding: shortcutAliasesLabel(binding) })}
                          onClick={() => update(() => store.setBindings(action, bindings.filter((_, position) => position !== index), revision))}>
                          <X size={11} />
                        </button>
                      </div>;
                    })}
                    {adding && <div data-shortcut-binding-line className="grid grid-cols-[minmax(0,1fr)_20px] items-center gap-1">
                      <button type="button" className={chordClass} data-shortcut-recording
                        onClick={() => setRecording(null)} title={t('shortcuts.recordHint')} aria-label={t('shortcuts.recording')}>
                        <ShortcutKeycaps placeholder={t('shortcuts.recording')} recording />
                      </button>
                    </div>}
                    {!bindings.length && !adding && <div data-shortcut-binding-line className="grid grid-cols-[minmax(0,1fr)_20px] items-center gap-1">
                      <button type="button" className={chordClass} data-shortcut-binding="" data-shortcut-index={0} disabled={!canEdit}
                        aria-label={t('shortcuts.addBinding', { command: name })} onClick={() => begin(action, 0)}>
                        <ShortcutKeycaps placeholder={t('shortcuts.unbound')} />
                      </button>
                    </div>}
                  </div>
                  <button type="button" className={`${rowIconClass} ${canEdit && bindings.length > 0 && bindings.length < MAX_SHORTCUT_BINDINGS ? 'opacity-0 group-hover:opacity-100 group-focus-within:opacity-100' : 'invisible'}`}
                    data-shortcut-add disabled={!canEdit || adding || !bindings.length || bindings.length >= MAX_SHORTCUT_BINDINGS}
                    aria-label={t('shortcuts.addBinding', { command: name })} title={t('shortcuts.addBinding', { command: name })}
                    onClick={() => begin(action, bindings.length)}><Plus size={14} /></button>
                  <button type="button" className={`${rowIconClass} ${custom ? '' : 'invisible'}`} data-shortcut-reset disabled={!canEdit || !custom}
                    aria-label={t('shortcuts.resetCommand', { command: name })} title={t('shortcuts.resetCommand', { command: name })}
                    onClick={() => update(() => store.resetAction(action, revision))}><RotateCcw size={13} /></button>
                </div>;
              })}
            </div>
          </section>
        ))}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border py-2.5">
        <button type="button" data-shortcut-reset-all disabled={!canReset || !isCorruption(state) && !Object.keys(state.record?.overrides ?? {}).length}
          className="inline-flex h-8 items-center gap-1.5 rounded-md border border-border px-3 text-xs font-medium hover:bg-muted disabled:opacity-40"
          onClick={() => update(() => store.resetAll(resetRevision))}><RotateCcw size={13} />{t('shortcuts.resetAll')}</button>
        <span className="min-w-0 flex-1 text-right text-xs text-muted-foreground" role="status" data-shortcut-status>
          {state.saving ? t('shortcuts.saving') : state.loading ? t('shortcuts.loading') : recording ? t('shortcuts.recordHint') : t('shortcuts.hint')}
        </span>
      </div>
    </div>
  );
}
