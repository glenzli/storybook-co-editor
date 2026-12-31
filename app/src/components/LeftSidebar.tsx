import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, History, LayoutTemplate } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { ArtworkTarget } from '../editor/artworkTargets';
import { useEditorMenu } from '../editor/editorMenus';
import type { ProjectState } from '../project/model';
import type { StudioPageActivity } from '../storyboard/contract';
import type { StoryPage } from '../utils/storyPageRenderer';
import { PageImageContextMenu, type PageImageMenuInfo, type PageImageMenuTarget } from './PageImageContextMenu';
import { PageThumbnailItem } from './PageThumbnailItem';
import type { StudioBlankPageProps } from './studio/StudioBlankPage';

interface LeftSidebarProps {
  active: boolean;
  isLeftOpen: boolean;
  setIsLeftOpen: (open: boolean) => void;
  workspaceId: string | null;
  pageIds: string[];
  pageActivity: ReadonlyMap<string, StudioPageActivity>;
  selectedIdx: number | null;
  selectPageId: (id: string) => void;
  handleExportImage: (target: PageImageMenuTarget) => void;
  handleCopyToClipboard: (target: PageImageMenuTarget) => void;
  onVersionHistory: (pageId?: string) => void;
  handleClearPageArtwork: (target: PageImageMenuTarget) => void;
  handleSetPageBlank: (target: PageImageMenuTarget) => void;
  handleCopyArtwork: (target: ArtworkTarget) => void;
  onTransferArtwork: (target: ArtworkTarget) => void;
  handlePasteArtwork: (target: ArtworkTarget) => void;
  handleImportArtwork: (target: ArtworkTarget) => void;
  getPageMenuInfo: (index: number) => PageImageMenuInfo;
  isImporting: boolean;
  isCopying: boolean;
  pageSettings?: ProjectState['page_settings'];
  hasTitle?: boolean;
  backCoverIndex?: number;
  storyPages: StoryPage[];
  storyPlaceholders?: Record<number, StudioBlankPageProps>;
}

export function LeftSidebar({
  active, isLeftOpen, setIsLeftOpen, workspaceId, pageIds, pageActivity, selectedIdx, selectPageId,
  handleExportImage, handleCopyToClipboard, onVersionHistory, handleClearPageArtwork, handleSetPageBlank,
  handleCopyArtwork, onTransferArtwork, handlePasteArtwork, handleImportArtwork, getPageMenuInfo,
  isImporting, isCopying, pageSettings, hasTitle, backCoverIndex, storyPages, storyPlaceholders,
}: LeftSidebarProps) {
  const { t } = useTranslation();
  const sidebarId = useId();
  const thumbnails = useRef<HTMLDivElement>(null);
  const [sidebarWidth, setSidebarWidth] = useState(() => parseInt(localStorage.getItem('leftSidebarWidth') || '256', 10));
  const [resizing, setResizing] = useState(false);
  const resizingRef = useRef(false);
  const [contextMenu, setContextMenu] = useEditorMenu<PageImageMenuTarget>();
  const contextIndex = contextMenu ? pageIds.indexOf(contextMenu.pageId) : -1;
  const menuInfo = contextIndex >= 0 ? getPageMenuInfo(contextIndex) : null;
  const artworkCurrent = !contextMenu?.artwork || (menuInfo?.artwork?.regionId === contextMenu.artwork.regionId
    && menuInfo?.artwork?.source === contextMenu.artwork.source && menuInfo?.artwork?.pageId === contextMenu.artwork.pageId);
  const menuTarget = contextMenu && contextMenu.workspaceId === workspaceId && contextIndex >= 0 && artworkCurrent
    ? { ...contextMenu, index: contextIndex } : null;
  const pageMenuInvalid = Boolean(contextMenu && (!menuTarget || !isLeftOpen));
  const selectedPageId = selectedIdx === null ? undefined : pageIds[selectedIdx];
  const toggleLabel = t(isLeftOpen ? 'sidebar.collapse' : 'sidebar.expand');

  useEffect(() => { localStorage.setItem('leftSidebarWidth', String(sidebarWidth)); }, [sidebarWidth]);
  useEffect(() => { if (pageMenuInvalid) setContextMenu(null); }, [pageMenuInvalid, setContextMenu]);

  useLayoutEffect(() => {
    const scroller = thumbnails.current;
    if (!active || !isLeftOpen || !selectedPageId || !scroller) return;
    const item = scroller.querySelector('[data-page-thumbnail-select][aria-current="page"]')?.closest('[data-page-thumbnail-id]');
    if (!item) return;
    const revealSelectedPage = () => {
      const viewport = scroller.getBoundingClientRect();
      const page = item.getBoundingClientRect();
      const top = page.top - viewport.top;
      const bottom = Math.min(page.bottom, page.top + scroller.clientHeight) - viewport.bottom;
      if (top < 0) scroller.scrollTop += top;
      else if (bottom > 0) scroller.scrollTop += bottom;
    };
    revealSelectedPage();
    // The sidebar width changes over its opening transition and when resized.
    const resize = new ResizeObserver(revealSelectedPage);
    resize.observe(scroller);
    return () => resize.disconnect();
  }, [active, isLeftOpen, selectedIdx, selectedPageId, workspaceId]);

  useEffect(() => {
    const move = (event: MouseEvent) => {
      if (resizingRef.current) setSidebarWidth(Math.max(160, Math.min(600, event.clientX)));
    };
    const stop = () => {
      if (!resizingRef.current) return;
      resizingRef.current = false;
      setResizing(false);
      document.body.style.cursor = '';
    };
    document.addEventListener('mousemove', move);
    document.addEventListener('mouseup', stop);
    return () => {
      document.removeEventListener('mousemove', move);
      document.removeEventListener('mouseup', stop);
    };
  }, []);

  const onContextMenu = (event: React.MouseEvent, pageId: string) => {
    event.preventDefault();
    event.stopPropagation();
    const index = pageIds.indexOf(pageId);
    if (!workspaceId || index < 0) return;
    const element = event.currentTarget instanceof HTMLElement ? event.currentTarget : undefined;
    const trigger = event.type === 'click' ? element : undefined;
    const focusReturn = trigger ?? element?.querySelector<HTMLElement>('[data-page-thumbnail-select]') ?? undefined;
    if (trigger && contextMenu?.trigger === trigger) {
      setContextMenu(null);
      return;
    }
    const anchor = trigger?.getBoundingClientRect();
    setContextMenu({ x: anchor?.left ?? event.clientX, y: anchor?.bottom ?? event.clientY, index, pageId, workspaceId,
      artwork: getPageMenuInfo(index).artwork, trigger, focusReturn });
  };

  return <>
    <aside id={sidebarId} data-page-sidebar aria-label={t('sidebar.pages')} inert={!isLeftOpen}
      className={`storybook-pages-sidebar relative overflow-hidden bg-card flex flex-col z-20 ${!resizing ? 'transition-all duration-300 ease-in-out' : ''}`}
      style={{ width: isLeftOpen ? sidebarWidth : 0 }}>
      <div data-pages-toolbar className="storybook-pages-header relative flex h-11 w-full shrink-0 items-center justify-between gap-2 px-3">
        <div className="flex min-w-0 items-center gap-2">
          <LayoutTemplate size={16} className="storybook-pages-icon shrink-0 text-primary" aria-hidden="true" />
          <h2 className="truncate text-sm font-medium">{t('sidebar.pages')}</h2>
        </div>
        <div className="storybook-pages-actions flex shrink-0 items-center gap-1">
          <button type="button" data-open-version-history onClick={() => onVersionHistory()} title={t('versions.title')} aria-label={t('versions.title')}
            className="grid size-8 shrink-0 place-items-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary">
            <History size={16} aria-hidden="true" />
          </button>
        </div>
      </div>
      <div ref={thumbnails} className="relative min-h-0 w-full flex-1 space-y-4 overflow-y-auto border-t border-border/60 p-4">
        {pageIds.length === 0 ? <p className="mt-10 text-center text-sm text-muted-foreground">{t('sidebar.noPages')}</p>
          : pageIds.map((pageId, index) => <PageThumbnailItem key={pageId} pageId={pageId} idx={index}
            isSelected={selectedIdx === index} onSelect={selectPageId} onContextMenu={onContextMenu}
            hasTitle={hasTitle} isBackCover={index === backCoverIndex} storyPage={storyPages[index]} activity={pageActivity.get(pageId)}
            storyPlaceholder={storyPlaceholders?.[index]} printOnly={pageSettings?.[String(index)]?.print_only === true} />)}
      </div>
      <div className="absolute top-0 right-0 w-1.5 h-full cursor-col-resize hover:bg-primary/50 active:bg-primary z-50 transition-colors"
        onMouseDown={event => {
          event.preventDefault();
          resizingRef.current = true;
          setResizing(true);
          document.body.style.cursor = 'col-resize';
        }} />
    </aside>

    {menuTarget && menuInfo && <PageImageContextMenu target={menuTarget} origin="sidebar"
      composed={Boolean(storyPages[menuTarget.index]?.imageLayers)} hasArtwork={menuInfo.hasArtwork} canCopyPage={menuInfo.canCopyPage}
      onClearPageArtwork={handleClearPageArtwork} onCopyArtwork={handleCopyArtwork}
      onSetBlank={menuInfo.canSetBlank ? handleSetPageBlank : undefined}
      onTransferArtwork={onTransferArtwork}
      onPasteArtwork={handlePasteArtwork} onImportArtwork={handleImportArtwork} copyDisabled={isCopying}
      importDisabled={isImporting} onDismiss={() => setContextMenu(null)} onCopyPage={handleCopyToClipboard} onExportPage={handleExportImage}
      onVersionHistory={target => onVersionHistory(target.pageId)} />}

    <button type="button" onClick={() => setIsLeftOpen(!isLeftOpen)}
      aria-controls={sidebarId} aria-expanded={isLeftOpen} aria-label={toggleLabel}
      title={toggleLabel} style={{ left: isLeftOpen ? sidebarWidth : 0 }}
      className={`absolute top-1/2 -translate-y-1/2 z-30 bg-card border border-border rounded-r-md shadow-md p-1 hover:bg-muted ${!resizing ? 'transition-all duration-300' : ''}`}>
      {isLeftOpen ? <ChevronLeft size={20} className="text-muted-foreground" aria-hidden="true" />
        : <ChevronRight size={20} className="text-muted-foreground" aria-hidden="true" />}
    </button>
  </>;
}
