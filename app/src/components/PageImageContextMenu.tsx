import { ArrowDown, ArrowDownToLine, ArrowUp, ArrowUpToLine, Check, ClipboardPaste, Copy, Download, Eraser, File, ImagePlus, Printer, Sparkles, Trash2 } from 'lucide-react';
import { useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { PageDeletionMode, PageInsertionDirection, PageInsertionKind, PageInsertionRange } from '../editor/pageCollection';
import type { ArtworkTarget } from '../editor/artworkTargets';
import { useMenuDismissal } from '../editor/editorMenus';

export interface PageImageMenuTarget {
  x: number;
  y: number;
  index: number;
  pageId: string;
  workspaceId: string;
  artwork?: ArtworkTarget;
  artworkName?: string;
  trigger?: HTMLElement;
  focusReturn?: HTMLElement;
}

export interface PageImageMenuInfo {
  hasArtwork: boolean;
  canCopyPage: boolean;
  canSetBlank: boolean;
  canDelete: boolean;
  canMoveToTop: boolean;
  canMoveToBottom: boolean;
  artwork?: ArtworkTarget;
}

interface PageImageContextMenuProps {
  target: PageImageMenuTarget;
  origin: 'sidebar' | 'canvas';
  isAiAvailable?: boolean;
  composed?: boolean;
  hasArtwork?: boolean;
  canCopyPage?: boolean;
  canDelete?: boolean;
  canMoveToTop?: boolean;
  canMoveToBottom?: boolean;
  printOnly?: boolean;
  insertionRange?: PageInsertionRange;
  onInsert?: (target: PageImageMenuTarget, direction: PageInsertionDirection, kind: PageInsertionKind) => void;
  onSetBlank?: (target: PageImageMenuTarget) => void;
  onClearPageArtwork?: (target: PageImageMenuTarget) => void;
  onCopyArtwork?: (target: ArtworkTarget) => void;
  onClearArtwork?: (target: ArtworkTarget) => void;
  onPasteArtwork?: (target: ArtworkTarget) => void;
  onImportArtwork?: (target: ArtworkTarget) => void;
  onRedrawArtwork?: (target: ArtworkTarget) => void;
  onExportArtwork?: (target: ArtworkTarget) => void;
  copyDisabled?: boolean;
  importDisabled?: boolean;
  onTogglePrintOnly?: (target: PageImageMenuTarget) => void;
  onDismiss: () => void;
  onCopyPage?: (target: PageImageMenuTarget) => void;
  onExportPage?: (target: PageImageMenuTarget) => void;
  onDelete?: (target: PageImageMenuTarget, mode: PageDeletionMode) => void;
  onMoveToTop?: (target: PageImageMenuTarget) => void;
  onMoveToBottom?: (target: PageImageMenuTarget) => void;
}

const insertItems = [
  { direction: 'before', kind: 'story', Icon: ArrowUp, label: 'sidebar.insertStoryBefore' },
  { direction: 'before', kind: 'blank', Icon: ArrowUp, label: 'sidebar.insertBlankBefore' },
  { direction: 'before', kind: 'keep-script', Icon: ArrowUp, label: 'sidebar.insertKeepScriptBefore' },
  { direction: 'after', kind: 'story', Icon: ArrowDown, label: 'sidebar.insertStoryAfter' },
  { direction: 'after', kind: 'blank', Icon: ArrowDown, label: 'sidebar.insertBlankAfter' },
  { direction: 'after', kind: 'keep-script', Icon: ArrowDown, label: 'sidebar.insertKeepScriptAfter' },
] as const;

export function PageImageContextMenu({
  target,
  origin,
  isAiAvailable = false,
  composed = false,
  hasArtwork = false,
  canCopyPage = false,
  canDelete = false,
  canMoveToTop = false,
  canMoveToBottom = false,
  printOnly = false,
  insertionRange,
  onInsert,
  onSetBlank,
  onClearPageArtwork,
  onCopyArtwork,
  onClearArtwork,
  onPasteArtwork,
  onImportArtwork,
  onRedrawArtwork,
  onExportArtwork,
  copyDisabled = false,
  importDisabled = false,
  onTogglePrintOnly,
  onDismiss,
  onCopyPage,
  onExportPage,
  onDelete,
  onMoveToTop,
  onMoveToBottom,
}: PageImageContextMenuProps) {
  const { t } = useTranslation();
  const artwork = target.artwork;
  const pageMenu = origin === 'sidebar';
  const showArtworkGroup = Boolean(artwork && (onCopyArtwork || onClearArtwork || onPasteArtwork || onImportArtwork || onRedrawArtwork || onExportArtwork));
  const showArtworkHint = !showArtworkGroup && (!pageMenu || composed);
  const menuRef = useRef<HTMLDivElement>(null);
  const previousFocus = useRef<HTMLElement | null>(null);
  const [position, setPosition] = useState({ left: target.x, top: target.y });
  const showOrdering = pageMenu && onMoveToTop && onMoveToBottom;
  const visibleInsertItems = pageMenu && onInsert && insertionRange ? insertItems.filter(({ direction }) => {
    const index = target.index + (direction === 'after' ? 1 : 0);
    return index >= insertionRange.first && index <= insertionRange.last;
  }) : [];
  const canSetBlank = Boolean(onSetBlank);

  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (!menu) return;
    const bounds = menu.getBoundingClientRect();
    setPosition({ left: Math.max(8, Math.min(target.x, window.innerWidth - bounds.width - 8)), top: Math.max(8, Math.min(target.y, window.innerHeight - bounds.height - 8)) });
  }, [target.x, target.y, visibleInsertItems.length, canSetBlank, showArtworkGroup, showArtworkHint, hasArtwork, pageMenu]);
  useLayoutEffect(() => {
    const focused = document.activeElement;
    previousFocus.current = target.focusReturn ?? (focused instanceof HTMLElement && !focused.closest('[data-page-options-menu]') ? focused : null);
    (menuRef.current?.querySelector<HTMLButtonElement>('button:not(:disabled)') ?? menuRef.current)?.focus({ preventScroll: true });
  }, [target.x, target.y, target.pageId, target.artwork?.regionId, target.focusReturn]);

  const close = (restoreFocus: boolean) => {
    const previous = previousFocus.current;
    onDismiss();
    if (restoreFocus && previous?.isConnected && !previous.matches(':disabled')) previous.focus({ preventScroll: true });
  };
  useMenuDismissal(true, menuRef, onDismiss, () => close(true), target.trigger);

  const run = (action: () => void) => {
    close(true);
    action();
  };

  return (
    <div
      ref={menuRef}
      role="menu"
      tabIndex={-1}
      aria-label={t(pageMenu ? 'rightSidebar.pageOptions' : 'sidebar.imageActions')}
      data-page-options-menu data-page-options-target={target.pageId}
      data-page-options-origin={origin}
      data-editor-menu={`${origin}-page`}
      data-artwork-region={artwork?.regionId} data-artwork-page={artwork?.pageId}
      className="fixed z-[100] max-h-[calc(100vh-1rem)] min-w-[196px] max-w-[calc(100vw-1rem)] overflow-auto rounded-md border border-border bg-popover py-1 text-sm text-popover-foreground shadow-lg outline-none"
      style={position}
      onKeyDown={event => {
        if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
        event.preventDefault();
        const items = Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') || []);
        if (!items.length) return;
        const index = items.indexOf(document.activeElement as HTMLButtonElement);
        items[(index + (event.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length]?.focus();
      }}
    >
      {showArtworkGroup && artwork && <>
        <div role="group" aria-label={target.artworkName || t('sidebar.imageActions')}>
          <p className="px-3 pb-0.5 pt-1 text-xs font-medium text-muted-foreground">{target.artworkName || t('sidebar.imageActions')}</p>
          {onCopyArtwork && <button type="button" role="menuitem" data-artwork-copy disabled={!artwork.source || copyDisabled}
            className="flex w-full items-center gap-2 px-3 py-1.5 text-left transition-colors hover:bg-muted disabled:opacity-40"
            onClick={() => run(() => onCopyArtwork(artwork))}>
            <Copy size={14} aria-hidden="true" />{t('sidebar.copyImage')}
          </button>}
          {onPasteArtwork && <button type="button" role="menuitem" data-artwork-paste disabled={importDisabled}
            className="flex w-full items-center gap-2 px-3 py-1.5 text-left transition-colors hover:bg-muted disabled:opacity-40"
            onClick={() => run(() => onPasteArtwork(artwork))}>
            <ClipboardPaste size={14} aria-hidden="true" />{t(artwork.source ? 'layout.pasteReplaceArtwork' : 'layout.pasteArtwork')}
          </button>}
          {onImportArtwork && <button type="button" role="menuitem" data-artwork-import disabled={importDisabled}
            className="flex w-full items-center gap-2 px-3 py-1.5 text-left transition-colors hover:bg-muted disabled:opacity-40"
            onClick={() => run(() => onImportArtwork(artwork))}>
            <ImagePlus size={14} aria-hidden="true" />{t(artwork.source ? 'layout.importReplaceArtwork' : 'layout.importArtwork')}
          </button>}
          {onClearArtwork && <button type="button" role="menuitem" data-artwork-clear disabled={!artwork.source}
            className="flex w-full items-center gap-2 px-3 py-1.5 text-left transition-colors hover:bg-muted disabled:opacity-40"
            onClick={() => run(() => onClearArtwork(artwork))}>
            <Eraser size={14} aria-hidden="true" />{t('layout.clearArtwork')}
          </button>}
          {onRedrawArtwork && <button type="button" role="menuitem" data-artwork-redraw disabled={!isAiAvailable}
            title={!isAiAvailable ? t('ai.unavailable') : undefined}
            className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-primary transition-colors hover:bg-muted disabled:opacity-40"
            onClick={() => run(() => onRedrawArtwork(artwork))}>
            <Sparkles size={14} aria-hidden="true" />{t(artwork.source ? artwork.regionId ? 'layout.refineArtwork' : 'ai.redrawImage' : 'rightSidebar.aiIllustratePage')}
          </button>}
          {onExportArtwork && <button type="button" role="menuitem" data-artwork-export disabled={!artwork.source}
            className="flex w-full items-center gap-2 px-3 py-1.5 text-left transition-colors hover:bg-muted disabled:opacity-40"
            onClick={() => run(() => onExportArtwork(artwork))}>
            <Download size={14} aria-hidden="true" />{t('sidebar.exportOriginal')}
          </button>}
        </div>
      </>}
      {showArtworkHint && <p data-artwork-target-hint className="max-w-60 px-3 py-1.5 text-xs leading-4 text-muted-foreground">{t('sidebar.selectArtworkHint')}</p>}
      {pageMenu && <>
      {(showArtworkGroup || showArtworkHint) && <><div className="my-1 h-px bg-border" />
        <p className="px-3 pb-0.5 pt-1 text-xs font-medium text-muted-foreground">{t('sidebar.pageActions')}</p></>}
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
            disabled={!canMoveToTop}
            onClick={() => run(() => onMoveToTop?.(target))}
          >
            <ArrowUpToLine size={14} />
            {t('sidebar.moveTop')}
          </button>
          <button
            type="button"
            role="menuitem"
            className="flex w-full items-center gap-2 px-3 py-1.5 text-left transition-colors hover:bg-muted disabled:opacity-50"
            disabled={!canMoveToBottom}
            onClick={() => run(() => onMoveToBottom?.(target))}
          >
            <ArrowDownToLine size={14} />
            {t('sidebar.moveBottom')}
          </button>
          <div className="my-1 h-px bg-border" />
        </>
      )}
      {onTogglePrintOnly && <button type="button" role="menuitemcheckbox" aria-checked={printOnly} data-page-print-only
        title={t('rightSidebar.printOnlyHint')} onClick={() => run(() => onTogglePrintOnly(target))}
        className="flex w-full items-center gap-2 px-3 py-1.5 text-left transition-colors hover:bg-muted focus-visible:outline-none focus-visible:bg-muted">
        <Printer size={14} aria-hidden="true" />{t('rightSidebar.printOnly')}
        {printOnly && <Check size={14} className="ml-auto" aria-hidden="true" />}
      </button>}
      {onCopyPage && <button
        type="button"
        role="menuitem"
        data-page-copy disabled={!canCopyPage || copyDisabled}
        className="flex w-full items-center gap-2 px-3 py-1.5 text-left transition-colors hover:bg-muted disabled:opacity-40"
        onClick={() => run(() => onCopyPage(target))}
      >
        <Copy size={14} />
        {t('layout.copyPage')}
      </button>}
      {onClearPageArtwork && hasArtwork && <button type="button" role="menuitem" data-page-clear-artwork
        className="flex w-full items-center gap-2 px-3 py-1.5 text-left transition-colors hover:bg-muted"
        onClick={() => run(() => onClearPageArtwork(target))}>
        <Eraser size={14} aria-hidden="true" />{t('sidebar.clearPageArtwork')}
      </button>}
      {onSetBlank && <button type="button" role="menuitem" data-page-set-blank
        className="flex w-full items-center gap-2 px-3 py-1.5 text-left transition-colors hover:bg-muted"
        onClick={() => run(() => onSetBlank(target))}>
        <File size={14} aria-hidden="true" />{t('sidebar.setBlank')}
      </button>}
      <div className="my-1 h-px bg-border" />
      {onExportPage && <button
        type="button"
        role="menuitem" data-page-export
        disabled={!canCopyPage}
        className="flex w-full items-center gap-2 px-3 py-1.5 text-left transition-colors hover:bg-muted disabled:opacity-40"
        onClick={() => run(() => onExportPage(target))}
      >
        <Download size={14} />
        {t('layout.exportPage')}
      </button>}
      {onDelete && <>
      <button
        type="button"
        role="menuitem" data-page-delete data-page-delete-mode="with-script" disabled={!canDelete}
        className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-red-500 transition-colors hover:bg-red-500/10 disabled:opacity-40"
        title={t('sidebar.deletePageWithScriptHint')}
        onClick={() => run(() => onDelete(target, 'with-script'))}
      >
        <Trash2 size={14} />
        {t('sidebar.deletePageWithScript')}
      </button>
      <button type="button" role="menuitem" data-page-delete data-page-delete-mode="keep-script" disabled={!canDelete}
        className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-red-500 transition-colors hover:bg-red-500/10 disabled:opacity-40"
        title={t('sidebar.deletePageKeepScriptHint')} onClick={() => run(() => onDelete(target, 'keep-script'))}>
        <Trash2 size={14} aria-hidden="true" />{t('sidebar.deletePageKeepScript')}
      </button></>}
      </>}
    </div>
  );
}
