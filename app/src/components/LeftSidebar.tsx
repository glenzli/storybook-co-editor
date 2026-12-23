import { useState, useRef, useEffect } from 'react';
import { DndContext, closestCenter, PointerSensor, KeyboardSensor, useSensor, useSensors, type DragEndEvent } from '@dnd-kit/core';
import { SortableContext, verticalListSortingStrategy, sortableKeyboardCoordinates } from '@dnd-kit/sortable';
import { LayoutTemplate, Archive, ChevronLeft, ChevronRight, FilePlus, ImagePlus } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { SortableImageItem } from './SortableImageItem';
import { PageImageContextMenu, type PageImageMenuInfo, type PageImageMenuTarget } from './PageImageContextMenu';
import type { ArtworkTarget } from '../editor/artworkTargets';
import { useEditorMenu, useEditorMenuFlag, useMenuDismissal } from '../editor/editorMenus';
import type { PageDeletionMode, PageInsertionDirection, PageInsertionKind, PageInsertionRange } from '../editor/pageCollection';
import type { ProjectState } from '../project/model';
import type { StoryPage } from '../utils/storyPageRenderer';
import type { StudioBlankPageProps } from './studio/StudioBlankPage';

interface LeftSidebarProps {
  isLeftOpen: boolean;
  setIsLeftOpen: (open: boolean) => void;
  workspaceId: string | null;
  pageIds: string[];
  selectedIdx: number | null;
  selectPageId: (id: string) => void;
  isAiAvailable: boolean;
  handleDelete: (target: PageImageMenuTarget, mode: PageDeletionMode) => void;
  handleMoveToTop?: (target: PageImageMenuTarget) => void;
  handleMoveToBottom?: (target: PageImageMenuTarget) => void;
  handleExportImage?: (target: PageImageMenuTarget) => void;
  handleCopyToClipboard?: (target: PageImageMenuTarget) => void;
  handleOpenTrash: () => void;
  handleDragEnd: (event: DragEndEvent) => void;
  handleInsertBlank: () => void;
  handleInsertStoryPage?: () => void;
  handleAppendKeepScript?: () => void;
  handleInsertCodex: () => void;
  insertionRange?: PageInsertionRange;
  handleInsertRelative?: (target: PageImageMenuTarget, direction: PageInsertionDirection, kind: PageInsertionKind) => void;
  handleSetBlank?: (target: PageImageMenuTarget) => void;
  handleClearPageArtwork?: (target: PageImageMenuTarget) => void;
  handleCopyArtwork?: (target: ArtworkTarget) => void;
  handlePasteArtwork?: (target: ArtworkTarget) => void;
  getPageMenuInfo: (index: number) => PageImageMenuInfo;
  handleCreateImagePages: () => void;
  handlePasteImage: () => void;
  isImporting: boolean;
  isCopying: boolean;
  pageSettings?: ProjectState['page_settings'];
  handleTogglePrintOnly?: (target: PageImageMenuTarget) => void;
  hasTitle?: boolean;
  backCoverIndex?: number;
  storyPages: StoryPage[];
  storyPlaceholders?: Record<number, StudioBlankPageProps>;
}

export function LeftSidebar({
  isLeftOpen,
  setIsLeftOpen,
  workspaceId,
  pageIds,
  selectedIdx,
  selectPageId,
  isAiAvailable,
  handleDelete,
  handleMoveToTop,
  handleMoveToBottom,
  handleExportImage,
  handleCopyToClipboard,
  handleOpenTrash,
  handleDragEnd,
  handleInsertBlank,
  handleInsertStoryPage,
  handleAppendKeepScript,
  handleInsertCodex,
  insertionRange,
  handleInsertRelative,
  handleSetBlank,
  handleClearPageArtwork,
  handleCopyArtwork,
  handlePasteArtwork,
  getPageMenuInfo,
  handleCreateImagePages,
  handlePasteImage,
  isImporting,
  isCopying,
  pageSettings,
  handleTogglePrintOnly,
  hasTitle,
  backCoverIndex,
  storyPages,
  storyPlaceholders,
}: LeftSidebarProps) {
  const { t } = useTranslation();
  const sortableIds = pageIds;
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates })
  );

  const [sidebarWidth, setSidebarWidth] = useState(() => parseInt(localStorage.getItem('leftSidebarWidth') || '256', 10));
  const [isDraggingState, setIsDraggingState] = useState(false);
  const isDragging = useRef(false);
  const [contextMenu, setContextMenu] = useEditorMenu<PageImageMenuTarget>();
  const contextIndex = contextMenu ? pageIds.indexOf(contextMenu.pageId) : -1;
  const menuInfo = contextIndex >= 0 ? getPageMenuInfo(contextIndex) : null;
  const artworkCurrent = !contextMenu?.artwork || (menuInfo?.artwork?.regionId === contextMenu.artwork.regionId
    && menuInfo?.artwork?.source === contextMenu.artwork.source && menuInfo?.artwork?.pageId === contextMenu.artwork.pageId);
  const menuTarget = contextMenu && contextMenu.workspaceId === workspaceId && contextIndex >= 0 && artworkCurrent
    ? { ...contextMenu, index: contextIndex } : null;
  const [isNewPageMenuOpen, setIsNewPageMenuOpen] = useEditorMenuFlag();
  const newPageMenuRoot = useRef<HTMLDivElement>(null);
  const newPageTrigger = useRef<HTMLButtonElement>(null);

  const closeNewPage = () => setIsNewPageMenuOpen(false);
  const closeNewPageWithFocus = () => {
    closeNewPage();
    newPageTrigger.current?.focus({ preventScroll: true });
  };
  useMenuDismissal(isNewPageMenuOpen, newPageMenuRoot, closeNewPage, closeNewPageWithFocus);
  const runNewPageAction = (action: () => void) => {
    closeNewPageWithFocus();
    action();
  };

  useEffect(() => {
    localStorage.setItem('leftSidebarWidth', String(sidebarWidth));
  }, [sidebarWidth]);

  const pageMenuInvalid = Boolean(contextMenu && (!menuTarget || !isLeftOpen));
  useEffect(() => {
    if (pageMenuInvalid) setContextMenu(null);
    if (!isLeftOpen) setIsNewPageMenuOpen(false);
  }, [pageMenuInvalid, isLeftOpen, setContextMenu, setIsNewPageMenuOpen]);

  useEffect(() => {
    const handleMouseMove = (e: MouseEvent) => {
      if (!isDragging.current) return;
      let newWidth = e.clientX;
      if (newWidth < 160) newWidth = 160;
      if (newWidth > 600) newWidth = 600;
      setSidebarWidth(newWidth);
    };
    const handleMouseUp = () => {
      if (isDragging.current) {
        isDragging.current = false;
        setIsDraggingState(false);
        document.body.style.cursor = '';
      }
    };
    document.addEventListener('mousemove', handleMouseMove);
    document.addEventListener('mouseup', handleMouseUp);
    return () => {
      document.removeEventListener('mousemove', handleMouseMove);
      document.removeEventListener('mouseup', handleMouseUp);
    };
  }, []);

  const handleMouseDown = (e: React.MouseEvent) => {
    e.preventDefault();
    isDragging.current = true;
    setIsDraggingState(true);
    document.body.style.cursor = 'col-resize';
  };

  const onContextMenu = (e: React.MouseEvent, pageId: string) => {
    e.preventDefault();
    e.stopPropagation();
    const idx = pageIds.indexOf(pageId);
    if (!workspaceId || idx < 0) return;
    const focusReturn = e.currentTarget instanceof HTMLElement ? e.currentTarget : undefined;
    const trigger = e.type === 'click' ? focusReturn : undefined;
    const anchor = trigger?.getBoundingClientRect();
    if (trigger && contextMenu?.trigger === trigger) {
      setContextMenu(null);
      return;
    }
    setIsNewPageMenuOpen(false);
    setContextMenu({ x: anchor?.left ?? e.clientX, y: anchor?.bottom ?? e.clientY, index: idx, pageId, workspaceId,
      artwork: getPageMenuInfo(idx).artwork, trigger, focusReturn });
  };

  return (
    <>
      <aside data-page-sidebar
        className={`storybook-pages-sidebar relative overflow-hidden border-r border-border bg-card flex flex-col z-20 shadow-xl ${!isDraggingState ? 'transition-all duration-300 ease-in-out' : ''}`}
        style={{ width: isLeftOpen ? sidebarWidth : 0 }}
      >
        <div data-pages-toolbar className="storybook-pages-header relative flex h-11 w-full shrink-0 items-center justify-between gap-2 border-b border-border px-3">
          <div className="flex min-w-0 items-center gap-2">
            <LayoutTemplate size={16} className="storybook-pages-icon shrink-0 text-primary" />
            <h2 className="truncate text-sm font-medium">{t('sidebar.pages')}</h2>
          </div>
          <div className="storybook-pages-actions flex shrink-0 items-center gap-1">
            <button type="button" onClick={handleCreateImagePages} disabled={isImporting}
              title={t('sidebar.createFromImages')} aria-label={t('sidebar.createFromImages')} data-import-new-pages
              className="inline-flex items-center justify-center rounded-md p-2 text-muted-foreground transition-colors hover:bg-muted disabled:opacity-50">
              <ImagePlus size={16} />
            </button>
            <div ref={newPageMenuRoot} className="relative flex items-center">
              <button
                type="button"
                ref={newPageTrigger} data-editor-menu-trigger="new-page"
                onClick={event => {
                  event.stopPropagation();
                  setIsNewPageMenuOpen(open => !open);
                  setContextMenu(null);
                }}
                title={t('sidebar.newPage')}
                aria-label={t('sidebar.newPage')}
                aria-expanded={isNewPageMenuOpen}
                className="inline-flex items-center justify-center rounded-md p-2 text-muted-foreground transition-colors hover:bg-muted"
              >
                <FilePlus size={16} />
              </button>
              {isNewPageMenuOpen && (
                <div data-editor-menu="new-page" className="absolute right-0 top-full z-50 mt-1 min-w-[148px] rounded-md border border-border bg-popover py-1 text-sm text-popover-foreground shadow-lg">
                  <button type="button" disabled={isImporting} onClick={() => runNewPageAction(handleCreateImagePages)}
                    className="w-full px-3 py-1.5 text-left hover:bg-muted transition-colors disabled:opacity-50">
                    {t('sidebar.createFromImages')}
                  </button>
                  <button type="button" disabled={isImporting} onClick={() => runNewPageAction(handlePasteImage)}
                    className="w-full px-3 py-1.5 text-left hover:bg-muted transition-colors disabled:opacity-50">
                    {t('sidebar.pasteAsNewPage')}
                  </button>
                  {handleInsertStoryPage && (
                    <button type="button" onClick={() => runNewPageAction(handleInsertStoryPage)}
                      className="w-full px-3 py-1.5 text-left hover:bg-muted transition-colors">
                      {t('studio.insertPage')}
                    </button>
                  )}
                  {handleAppendKeepScript && <button type="button" data-append-page-keep-script onClick={() => runNewPageAction(handleAppendKeepScript)}
                    className="w-full px-3 py-1.5 text-left text-xs hover:bg-muted transition-colors">{t('sidebar.appendPageKeepScript')}</button>}
                  <button
                    type="button"
                    onClick={() => runNewPageAction(handleInsertBlank)}
                    className="w-full px-3 py-1.5 text-left hover:bg-muted transition-colors"
                  >
                    {t('sidebar.createBlank')}
                  </button>
                  <button
                    type="button"
                    onClick={() => runNewPageAction(handleInsertCodex)}
                    disabled={!isAiAvailable}
                    title={!isAiAvailable ? t('ai.unavailable') : undefined}
                    className="w-full px-3 py-1.5 text-left text-primary hover:bg-muted transition-colors disabled:cursor-not-allowed disabled:text-muted-foreground"
                  >
                    {t('sidebar.createWithAi')}
                  </button>
                </div>
              )}
            </div>
            <button onClick={handleOpenTrash} title={t('sidebar.trash')} aria-label={t('sidebar.trash')} className="inline-flex items-center justify-center rounded-md p-2 text-muted-foreground transition-colors hover:bg-muted">
              <Archive size={16} />
            </button>
          </div>
        </div>
        <div className="flex-1 overflow-y-auto p-4 space-y-4 w-full relative">
          {pageIds.length === 0 ? (
            <div className="text-muted-foreground text-sm text-center mt-10">
              {t('sidebar.noPages')}<br/>{t('imageImport.hint')}
              <button type="button" onClick={handleCreateImagePages} disabled={isImporting}
                className="mt-3 rounded-md border border-border px-3 py-2 text-foreground hover:bg-muted disabled:opacity-50">
                {t('imageImport.chooseFiles')}
              </button>
            </div>
          ) : (
            <DndContext 
              sensors={sensors}
              collisionDetection={closestCenter}
              onDragEnd={handleDragEnd}
            >
              <SortableContext items={sortableIds} strategy={verticalListSortingStrategy}>
                {pageIds.map((pageId, idx) => (
                  <SortableImageItem 
                    key={pageId}
                    pageId={pageId}
                    idx={idx}
                    isSelected={selectedIdx === idx}
                    onSelect={selectPageId}
                    onContextMenu={onContextMenu}
                    hasTitle={hasTitle}
                    isBackCover={idx === backCoverIndex}
                    storyPage={storyPages[idx]}
                    storyPlaceholder={storyPlaceholders?.[idx]}
                    printOnly={pageSettings?.[String(idx)]?.print_only === true}
                  />
                ))}
              </SortableContext>
            </DndContext>
          )}
        </div>

        {/* Resizer Handle */}
        <div 
          className="absolute top-0 right-0 w-1.5 h-full cursor-col-resize hover:bg-primary/50 active:bg-primary z-50 transition-colors"
          onMouseDown={handleMouseDown}
        />
      </aside>

      {/* Context Menu */}
      {menuTarget && menuInfo && (
        <PageImageContextMenu
          target={menuTarget}
          origin="sidebar"
          composed={Boolean(storyPages[menuTarget.index]?.imageLayers)}
          hasArtwork={menuInfo.hasArtwork}
          canCopyPage={menuInfo.canCopyPage}
          canDelete={menuInfo.canDelete}
          canMoveToTop={menuInfo.canMoveToTop}
          canMoveToBottom={menuInfo.canMoveToBottom}
          printOnly={pageSettings?.[String(menuTarget.index)]?.print_only === true}
          insertionRange={insertionRange}
          onInsert={handleInsertRelative}
          onSetBlank={menuInfo.canSetBlank ? handleSetBlank : undefined}
          onClearPageArtwork={handleClearPageArtwork}
          onCopyArtwork={handleCopyArtwork}
          onPasteArtwork={handlePasteArtwork}
          copyDisabled={isCopying}
          importDisabled={isImporting}
          onTogglePrintOnly={handleTogglePrintOnly}
          onDismiss={() => setContextMenu(null)}
          onMoveToTop={handleMoveToTop}
          onMoveToBottom={handleMoveToBottom}
          onCopyPage={handleCopyToClipboard}
          onExportPage={handleExportImage}
          onDelete={handleDelete}
        />
      )}

      {/* Left Sidebar Toggle Button */}
      <button 
        onClick={() => setIsLeftOpen(!isLeftOpen)}
        title={t(isLeftOpen ? 'sidebar.collapse' : 'sidebar.expand')}
        style={{ left: isLeftOpen ? sidebarWidth : 0 }}
        className={`absolute top-1/2 -translate-y-1/2 z-30 bg-card border border-border rounded-r-md shadow-md p-1 hover:bg-muted ${!isDraggingState ? 'transition-all duration-300' : ''}`}
      >
        {isLeftOpen ? <ChevronLeft size={20} className="text-muted-foreground" /> : <ChevronRight size={20} className="text-muted-foreground" />}
      </button>
    </>
  );
}
