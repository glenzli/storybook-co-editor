import { useEffect, useId, useRef, type KeyboardEvent } from 'react';
import { Check, ChevronDown, Plus, RefreshCw } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { localizeAppError } from '../../i18n';
import { useEditorMenuFlag, useMenuDismissal } from '../../editor/editorMenus';
import type { StudioConversationArchiveState, StudioConversationSummary } from './studioConversationArchive';

interface StudioConversationHistoryProps {
  archive: StudioConversationArchiveState;
  canChange: boolean;
  create: () => void;
  select: (id: string) => void;
  retry: () => void;
}

export function StudioConversationHistory({ archive, canChange, create, select, retry }: StudioConversationHistoryProps) {
  const { t, i18n } = useTranslation();
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const [open, setOpen] = useEditorMenuFlag('studio');
  const active = archive.summary?.id;
  const title = (summary: StudioConversationSummary) => summary.turnCount && summary.title.trim()
    ? summary.title : t('studio.newConversation');
  const date = (time: number) => new Date(time).toLocaleString(i18n.language, {
    month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
  });
  const loading = archive.busy || !archive.summary && !archive.loadError;
  const error = archive.loadError || archive.saveError;

  useMenuDismissal(open, root, () => setOpen(false), () => {
    setOpen(false);
    trigger.current?.focus({ preventScroll: true });
  });
  useEffect(() => {
    if (!open) return;
    const current = list.current?.querySelector<HTMLButtonElement>('[aria-current="true"]');
    current?.focus({ preventScroll: true });
  }, [open]);

  const navigate = (event: KeyboardEvent<HTMLUListElement>) => {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    const buttons = Array.from(list.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? []);
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1
      : index + (event.key === 'ArrowDown' ? 1 : -1);
    buttons[Math.max(0, Math.min(buttons.length - 1, next))]?.focus();
    event.preventDefault();
  };

  return <>
    <div className="studio-history-actions" ref={root}>
      <button type="button" ref={trigger} className="studio-rail-button studio-conversation-trigger"
        data-studio-conversation-trigger data-studio-current-conversation={active}
        disabled={!archive.conversations.length || archive.busy || archive.leaving}
        aria-expanded={open} aria-controls={open ? id : undefined}
        aria-label={t('studio.chooseConversation')} title={archive.summary ? title(archive.summary) : t('studio.chooseConversation')}
        onClick={() => setOpen(value => !value)}
        onKeyDown={event => { if (event.key === 'ArrowDown' && !open) { event.preventDefault(); setOpen(true); } }}>
        <span>{archive.summary ? title(archive.summary) : t('studio.conversation')}</span>
        <ChevronDown size={13} aria-hidden="true" />
      </button>
      <button type="button" className="studio-icon-button" data-studio-new-conversation
        aria-label={t('studio.newConversation')} title={t(canChange ? 'studio.newConversation' : 'studio.newConversationBlocked')}
        disabled={!canChange} onClick={() => { setOpen(false); create(); }}>
        <Plus size={16} aria-hidden="true" />
      </button>
      {open && <ul id={id} ref={list} className="studio-conversation-list" data-studio-conversation-list
        aria-label={t('studio.chooseConversation')} onKeyDown={navigate}>
        {archive.conversations.map(summary => (
          <li key={summary.id}>
            <button type="button" data-studio-conversation-item={summary.id}
              aria-current={summary.id === active || undefined} disabled={!canChange && summary.id !== active}
              onClick={() => { setOpen(false); if (summary.id !== active) select(summary.id); else trigger.current?.focus(); }}>
              <span className="studio-conversation-title" title={title(summary)}>{title(summary)}</span>
              <time dateTime={new Date(summary.updatedAt).toISOString()}>{date(summary.updatedAt)}</time>
              {summary.id === active && <Check size={14} aria-hidden="true" />}
            </button>
          </li>
        ))}
      </ul>}
    </div>
    {loading && <p className="studio-help studio-conversation-notice" data-studio-conversation-loading role="status">{t('studio.loadingConversation')}</p>}
    {error && <div className="studio-conversation-notice studio-conversation-error" data-studio-conversation-error role="alert">
      <span>{t(archive.loadError ? 'studio.loadConversationFailed' : 'studio.saveConversationFailed', { error: localizeAppError(error) })}</span>
      <button type="button" className="studio-rail-button" data-studio-conversation-retry disabled={archive.busy || archive.leaving} onClick={retry}>
        <RefreshCw size={13} aria-hidden="true" />{t('studio.retry')}
      </button>
    </div>}
    {(archive.warning || archive.unavailableCount > 0) && <p className="studio-help studio-conversation-notice" data-studio-conversation-warning role="status">
      {archive.warning ? localizeAppError(archive.warning) : t('studio.unavailableConversations', { count: archive.unavailableCount })}
    </p>}
    {archive.migrationWarning && <div className="studio-conversation-notice studio-conversation-error" data-studio-conversation-warning role="status">
      <span>{localizeAppError(archive.migrationWarning)}</span>
      {!error && <button type="button" className="studio-rail-button" data-studio-conversation-retry
        disabled={archive.busy || archive.leaving} onClick={retry}><RefreshCw size={13} aria-hidden="true" />{t('studio.retry')}</button>}
    </div>}
  </>;
}
