import { useState, useRef, useEffect } from 'react';
import { DndContext, closestCenter, PointerSensor, KeyboardSensor, useSensor, useSensors, type DragEndEvent } from '@dnd-kit/core';
import { SortableContext, verticalListSortingStrategy, sortableKeyboardCoordinates } from '@dnd-kit/sortable';
import { LayoutTemplate, Archive, ChevronLeft, ChevronRight, FilePlus, ImagePlus } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { SortableImageItem } from './SortableImageItem';
import { PageImageContextMenu, type PageImageMenuTarget } from './PageImageContextMenu';
import type { PageInsertionDirection, PageInsertionKind, PageInsertionRange } from '../editor/pageCollection';
import type { ImageAdjustments, ProjectState } from '../project/model';
import type { StoryPage, StoryTextLayer } from '../utils/storyPageRenderer';
import type { StudioBlankPageProps } from './studio/StudioBlankPage';

interface LeftSidebarProps {
  isLeftOpen: boolean;
  setIsLeftOpen: (open: boolean) => void;
  images: string[];
  pageIds?: string[];
  selectedIdx: number | null;
  setSelectedIdx: (idx: number | null) => void;
  isAiAvailable: boolean;
  handleDelete: (id: string, index: number) => void;
  handleMoveToTop?: (idx: number) => void;
  handleMoveToBottom?: (idx: number) => void;
  handleExportImage?: (id: string, idx: number, pageId?: string) => void;
  handleCopyToClipboard?: (id: string, idx: number, pageId?: string) => void;
  handleOpenTrash: () => void;
  handleDragEnd: (event: DragEndEvent) => void;
  handleInsertBlank: () => void;
  handleInsertStoryPage?: () => void;
  handleInsertCodex: () => void;
  insertionRange?: PageInsertionRange;
  handleInsertRelative?: (target: PageImageMenuTarget, direction: PageInsertionDirection, kind: PageInsertionKind) => void;
  handleSetBlank?: (target: PageImageMenuTarget) => void;
  handleImportImages: () => void;
  handleCreateImagePages: () => void;
  handlePasteImage: () => void;
  isImporting: boolean;
  handleRedraw: (id: string, idx: number, pageId?: string) => void;
  pageSettings?: ProjectState['page_settings'];
  handleTogglePrintOnly?: (target: PageImageMenuTarget) => void;
  hasTitle?: boolean;
  backCoverIndex?: number;
  imageAdjustments?: Record<string, ImageAdjustments>;
  textOverlays?: Record<number, StoryTextLayer[]>;
  storyPages?: StoryPage[];
  storyPlaceholders?: Record<number, StudioBlankPageProps>;
  canvasHeight?: number;
  canvasSize?: number;
}

export function LeftSidebar({
  isLeftOpen,
  setIsLeftOpen,
  images,
  pageIds,
  selectedIdx,
  setSelectedIdx,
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
  handleInsertCodex,
  insertionRange,
  handleInsertRelative,
  handleSetBlank,
  handleImportImages,
  handleCreateImagePages,
  handlePasteImage,
  isImporting,
  handleRedraw,
  pageSettings,
  handleTogglePrintOnly,
  hasTitle,
  backCoverIndex,
  imageAdjustments,
  textOverlays,
  storyPages,
  storyPlaceholders,
  canvasSize, canvasHeight
}: LeftSidebarProps) {
  const { t } = useTranslation();
  const sortableIds = images.map((url, index) => pageIds?.[index] ?? url);
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates })
  );

  const [sidebarWidth, setSidebarWidth] = useState(() => parseInt(localStorage.getItem('leftSidebarWidth') || '256', 10));
  const [isDraggingState, setIsDraggingState] = useState(false);
  const isDragging = useRef(false);
  const [contextMenu, setContextMenu] = useState<PageImageMenuTarget | null>(null);
  const contextIndex = contextMenu?.pageId && pageIds ? pageIds.indexOf(contextMenu.pageId) : contextMenu?.index ?? -1;
  const menuTarget = contextMenu && images[contextIndex] === contextMenu.id ? { ...contextMenu, index: contextIndex } : null;
  const [isNewPageMenuOpen, setIsNewPageMenuOpen] = useState(false);

  useEffect(() => {
    localStorage.setItem('leftSidebarWidth', String(sidebarWidth));
  }, [sidebarWidth]);

  useEffect(() => {
    const handleClickOutside = () => {
      setContextMenu(null);
      setIsNewPageMenuOpen(false);
    };
    document.addEventListener('click', handleClickOutside);
    return () => document.removeEventListener('click', handleClickOutside);
  }, []);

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

  const onContextMenu = (e: React.MouseEvent, id: string, idx: number) => {
    e.preventDefault();
    e.stopPropagation();
    const anchor = e.type === 'click' ? e.currentTarget.getBoundingClientRect() : undefined;
    setContextMenu({ x: anchor?.left ?? e.clientX, y: anchor?.bottom ?? e.clientY, id, index: idx, pageId: pageIds?.[idx] });
    setIsNewPageMenuOpen(false);
  };

  return (
    <>
      <aside 
        className={`storybook-pages-sidebar relative overflow-hidden border-r border-border bg-card flex flex-col z-20 shadow-xl ${!isDraggingState ? 'transition-all duration-300 ease-in-out' : ''}`}
        style={{ width: isLeftOpen ? sidebarWidth : 0 }}
      >
        <div className="storybook-pages-header relative p-4 border-b border-border flex items-center justify-between gap-2 w-full shrink-0">
          <div className="flex min-w-0 items-center gap-2">
            <LayoutTemplate size={20} className="storybook-pages-icon shrink-0 text-primary" />
            <h2 className="font-bold truncate">{t('sidebar.pages')}</h2>
          </div>
          <div className="storybook-pages-actions flex shrink-0 gap-1">
            <button type="button" onClick={handleImportImages} disabled={isImporting}
              title={t('imageImport.chooseFiles')} aria-label={t('imageImport.chooseFiles')}
              className="p-2 rounded-full hover:bg-muted text-muted-foreground transition-colors disabled:opacity-50">
              <ImagePlus size={16} />
            </button>
            <div className="relative">
              <button
                type="button"
                onClick={event => {
                  event.stopPropagation();
                  setIsNewPageMenuOpen(open => !open);
                  setContextMenu(null);
                }}
                title={t('sidebar.newPage')}
                aria-label={t('sidebar.newPage')}
                aria-expanded={isNewPageMenuOpen}
                className="p-2 rounded-full hover:bg-muted text-muted-foreground transition-colors"
              >
                <FilePlus size={16} />
              </button>
              {isNewPageMenuOpen && (
                <div className="absolute right-0 top-full z-50 mt-1 min-w-[148px] rounded-md border border-border bg-popover py-1 text-sm text-popover-foreground shadow-lg">
                  <button type="button" disabled={isImporting} onClick={() => {
                    handleCreateImagePages(); setIsNewPageMenuOpen(false);
                  }} className="w-full px-3 py-1.5 text-left hover:bg-muted transition-colors disabled:opacity-50">
                    {t('sidebar.createFromImages')}
                  </button>
                  <button type="button" disabled={isImporting} onClick={() => {
                    handlePasteImage(); setIsNewPageMenuOpen(false);
                  }} className="w-full px-3 py-1.5 text-left hover:bg-muted transition-colors disabled:opacity-50">
                    {t('sidebar.pasteAsNewPage')}
                  </button>
                  {handleInsertStoryPage && (
                    <button type="button" onClick={() => {
                      handleInsertStoryPage(); setIsNewPageMenuOpen(false);
                    }} className="w-full px-3 py-1.5 text-left hover:bg-muted transition-colors">
                      {t('studio.insertPage')}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => {
                      handleInsertBlank();
                      setIsNewPageMenuOpen(false);
                    }}
                    className="w-full px-3 py-1.5 text-left hover:bg-muted transition-colors"
                  >
                    {t('sidebar.createBlank')}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      handleInsertCodex();
                      setIsNewPageMenuOpen(false);
                    }}
                    disabled={!isAiAvailable}
                    title={!isAiAvailable ? t('ai.unavailable') : undefined}
                    className="w-full px-3 py-1.5 text-left text-primary hover:bg-muted transition-colors disabled:cursor-not-allowed disabled:text-muted-foreground"
                  >
                    {t('sidebar.createWithAi')}
                  </button>
                </div>
              )}
            </div>
            <button onClick={handleOpenTrash} title={t('sidebar.trash')} aria-label={t('sidebar.trash')} className="p-2 rounded-full hover:bg-muted text-muted-foreground transition-colors">
              <Archive size={16} />
            </button>
          </div>
        </div>
        <div className="flex-1 overflow-y-auto p-4 space-y-4 w-full relative">
          {images.length === 0 ? (
            <div className="text-muted-foreground text-sm text-center mt-10">
              {t('sidebar.noPages')}<br/>{t('imageImport.hint')}
              <button type="button" onClick={handleImportImages} disabled={isImporting}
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
                {images.map((url, idx) => (
                  <SortableImageItem 
                    key={sortableIds[idx]}
                    sortableId={sortableIds[idx]}
                    id={url}
                    idx={idx}
                    isSelected={selectedIdx === idx}
                    onSelect={setSelectedIdx}
                    onDelete={handleDelete}
                    onContextMenu={onContextMenu}
                    hasTitle={hasTitle}
                    isBackCover={idx === backCoverIndex}
                    imageAdjustment={imageAdjustments?.[String(idx)]}
                    textOverlays={textOverlays?.[idx]}
                    compositionPage={storyPages?.[idx]?.imageLayers ? storyPages[idx] : undefined}
                    storyPlaceholder={storyPlaceholders?.[idx]}
                    printOnly={pageSettings?.[String(idx)]?.print_only === true}
                    canvasSize={canvasSize}
                    canvasHeight={canvasHeight}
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
      {menuTarget && (
        <PageImageContextMenu
          target={menuTarget}
          pageCount={images.length}
          isAiAvailable={isAiAvailable}
          composed={Boolean(storyPages?.[menuTarget.index]?.imageLayers)}
          printOnly={pageSettings?.[String(menuTarget.index)]?.print_only === true}
          insertionRange={insertionRange}
          onInsert={handleInsertRelative}
          onSetBlank={storyPlaceholders?.[menuTarget.index] ? handleSetBlank : undefined}
          onTogglePrintOnly={handleTogglePrintOnly}
          onDismiss={() => setContextMenu(null)}
          onMoveToTop={handleMoveToTop}
          onMoveToBottom={handleMoveToBottom}
          onRedraw={handleRedraw}
          onCopy={(id, index, pageId) => handleCopyToClipboard?.(id, index, pageId)}
          onExport={(id, index, pageId) => handleExportImage?.(id, index, pageId)}
          onDelete={id => handleDelete(id, menuTarget.index)}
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
