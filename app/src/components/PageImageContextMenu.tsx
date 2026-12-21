import { ArrowDown, ArrowDownToLine, ArrowUp, ArrowUpToLine, Check, Copy, Download, File, Printer, Sparkles, Trash2 } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { PageInsertionDirection, PageInsertionKind, PageInsertionRange } from '../editor/pageCollection';

export interface PageImageMenuTarget {
  x: number;
  y: number;
  id: string;
  index: number;
  pageId?: string;
}

interface PageImageContextMenuProps {
  target: PageImageMenuTarget;
  pageCount: number;
  isAiAvailable: boolean;
  composed?: boolean;
  printOnly?: boolean;
  insertionRange?: PageInsertionRange;
  onInsert?: (target: PageImageMenuTarget, direction: PageInsertionDirection, kind: PageInsertionKind) => void;
  onSetBlank?: (target: PageImageMenuTarget) => void;
  onTogglePrintOnly?: (target: PageImageMenuTarget) => void;
  onDismiss: () => void;
  onRedraw: (id: string, index: number, pageId?: string) => void;
  onCopy: (id: string, index: number, pageId?: string) => void;
  onExport: (id: string, index: number, pageId?: string) => void;
  onDelete: (id: string) => void;
  onMoveToTop?: (index: number) => void;
  onMoveToBottom?: (index: number) => void;
}

const insertItems = [
  { direction: 'before', kind: 'story', Icon: ArrowUp, label: 'sidebar.insertStoryBefore' },
  { direction: 'before', kind: 'blank', Icon: ArrowUp, label: 'sidebar.insertBlankBefore' },
  { direction: 'after', kind: 'story', Icon: ArrowDown, label: 'sidebar.insertStoryAfter' },
  { direction: 'after', kind: 'blank', Icon: ArrowDown, label: 'sidebar.insertBlankAfter' },
] as const;

export function PageImageContextMenu({
  target,
  pageCount,
  isAiAvailable,
  composed = false,
  printOnly = false,
  insertionRange,
  onInsert,
  onSetBlank,
  onTogglePrintOnly,
  onDismiss,
  onRedraw,
  onCopy,
  onExport,
  onDelete,
  onMoveToTop,
  onMoveToBottom,
}: PageImageContextMenuProps) {
  const { t } = useTranslation();
  const hasArtwork = composed || !target.id.startsWith('blank://');
  const menuRef = useRef<HTMLDivElement>(null);
  const previousFocus = useRef<HTMLElement | null>(null);
  const [position, setPosition] = useState({ left: target.x, top: target.y });
  const showOrdering = onMoveToTop && onMoveToBottom;
  const visibleInsertItems = onInsert && insertionRange ? insertItems.filter(({ direction }) => {
    const index = target.index + (direction === 'after' ? 1 : 0);
    return index >= insertionRange.first && index <= insertionRange.last;
  }) : [];
  const canSetBlank = Boolean(onSetBlank);

  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (!menu) return;
    const bounds = menu.getBoundingClientRect();
    setPosition({ left: Math.max(8, Math.min(target.x, window.innerWidth - bounds.width - 8)), top: Math.max(8, Math.min(target.y, window.innerHeight - bounds.height - 8)) });
  }, [target.x, target.y, visibleInsertItems.length, canSetBlank]);
  useEffect(() => {
    previousFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    menuRef.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus({ preventScroll: true });
  }, []);

  const run = (action: () => void) => {
    action();
    onDismiss();
  };

  return (
    <div
      ref={menuRef}
      role="menu"
      aria-label={t('rightSidebar.pageOptions')}
      data-page-options-menu
      className="fixed z-[100] max-h-[calc(100vh-1rem)] min-w-[196px] overflow-auto rounded-md border border-border bg-popover py-1 text-sm text-popover-foreground shadow-lg"
      style={position}
      onKeyDown={event => {
        if (event.key === 'Escape') {
          event.preventDefault();
          previousFocus.current?.focus({ preventScroll: true });
          onDismiss();
          return;
        }
        if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
        event.preventDefault();
        const items = Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') || []);
        const index = items.indexOf(document.activeElement as HTMLButtonElement);
        items[(index + (event.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length]?.focus();
      }}
    >
      {visibleInsertItems.length > 0 && (
        <>
          {visibleInsertItems.map(({ direction, kind, Icon, label }) => (
            <button key={label} type="button" role="menuitem"
              className="flex w-full items-center gap-2 px-3 py-1.5 text-left transition-colors hover:bg-muted"
              onClick={() => run(() => onInsert?.(target, direction, kind))}>
              <Icon size={14} aria-hidden="true" />
              {t(label)}
            </button>
          ))}
          <div className="my-1 h-px bg-border" />
        </>
      )}
      {showOrdering && (
        <>
          <button
            type="button"
            role="menuitem"
            className="flex w-full items-center gap-2 px-3 py-1.5 text-left transition-colors hover:bg-muted disabled:opacity-50"
            disabled={target.index === 0}
            onClick={() => run(() => onMoveToTop?.(target.index))}
          >
            <ArrowUpToLine size={14} />
            {t('sidebar.moveTop')}
          </button>
          <button
            type="button"
            role="menuitem"
            className="flex w-full items-center gap-2 px-3 py-1.5 text-left transition-colors hover:bg-muted disabled:opacity-50"
            disabled={target.index === pageCount - 1}
            onClick={() => run(() => onMoveToBottom?.(target.index))}
          >
            <ArrowDownToLine size={14} />
            {t('sidebar.moveBottom')}
          </button>
          <div className="my-1 h-px bg-border" />
        </>
      )}
      <button
        type="button"
        role="menuitem"
        className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-primary transition-colors hover:bg-muted disabled:cursor-not-allowed disabled:text-muted-foreground"
        disabled={!isAiAvailable}
        title={!isAiAvailable ? t('ai.unavailable') : undefined}
        onClick={() => run(() => onRedraw(target.id, target.index, target.pageId))}
      >
        <Sparkles size={14} />
        {t(composed ? 'layout.refineArtwork' : hasArtwork ? 'ai.redrawImage' : 'rightSidebar.aiIllustratePage')}
      </button>
      {onSetBlank && <button type="button" role="menuitem"
        className="flex w-full items-center gap-2 px-3 py-1.5 text-left transition-colors hover:bg-muted"
        onClick={() => run(() => onSetBlank(target))}>
        <File size={14} aria-hidden="true" />{t('sidebar.setBlank')}
      </button>}
      {onTogglePrintOnly && <button type="button" role="menuitemcheckbox" aria-checked={printOnly} data-page-print-only
        title={t('rightSidebar.printOnlyHint')} onClick={() => run(() => onTogglePrintOnly(target))}
        className="flex w-full items-center gap-2 px-3 py-1.5 text-left transition-colors hover:bg-muted focus-visible:outline-none focus-visible:bg-muted">
        <Printer size={14} aria-hidden="true" />{t('rightSidebar.printOnly')}
        {printOnly && <Check size={14} className="ml-auto" aria-hidden="true" />}
      </button>}
      <button
        type="button"
        role="menuitem"
        disabled={!hasArtwork}
        className="flex w-full items-center gap-2 px-3 py-1.5 text-left transition-colors hover:bg-muted disabled:opacity-40"
        onClick={() => run(() => onCopy(target.id, target.index, target.pageId))}
      >
        <Copy size={14} />
        {t(composed ? 'layout.copyPage' : 'sidebar.copyImage')}
      </button>
      <div className="my-1 h-px bg-border" />
      <button
        type="button"
        role="menuitem"
        disabled={!hasArtwork}
        className="flex w-full items-center gap-2 px-3 py-1.5 text-left transition-colors hover:bg-muted disabled:opacity-40"
        onClick={() => run(() => onExport(target.id, target.index, target.pageId))}
      >
        <Download size={14} />
        {t(composed ? 'layout.exportPage' : 'sidebar.exportOriginal')}
      </button>
      <button
        type="button"
        role="menuitem"
        className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-red-500 transition-colors hover:bg-red-500/10"
        onClick={() => run(() => onDelete(target.id))}
      >
        <Trash2 size={14} />
        {t('common.delete')}
      </button>
    </div>
  );
}
