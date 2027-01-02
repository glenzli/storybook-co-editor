import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { ChevronLeft, ChevronRight, Image as ImageIcon, LayoutTemplate, MessageCircle, Shapes, Type, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { StudioActivity } from '../storyboard/contract';
import { shortcutAria, shortcutTitle } from '../editor/keyboardShortcuts';
import { useKeyboardShortcuts } from './shortcuts/KeyboardShortcutProvider';
import type { CanvasTool } from './CanvasTools';

interface RightSidebarProps {
  isRightOpen: boolean;
  setIsRightOpen: (open: boolean) => void;
  conversation: (modeControlHost: HTMLDivElement | null) => ReactNode;
  studioActivity: StudioActivity;
  tool: CanvasTool | null;
  toolActive: boolean;
  toolPanel: ReactNode;
  onTabChange: (tab: 'conversation' | 'tool') => void;
  onCloseTool: () => void;
}

const MIN_WIDTH = 240;
const MAX_WIDTH = 800;

function limitSidebarWidth(viewportWidth: number) {
  return Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, viewportWidth - 420));
}

export function RightSidebar({
  isRightOpen, setIsRightOpen, conversation, studioActivity, tool, toolActive,
  toolPanel, onTabChange, onCloseTool,
}: RightSidebarProps) {
  const { t } = useTranslation();
  const { overrides: shortcuts } = useKeyboardShortcuts();
  const sidebarId = useId();
  const conversationTabId = useId();
  const conversationPanelId = useId();
  const toolTabId = useId();
  const activityId = useId();
  const conversationTab = useRef<HTMLButtonElement>(null);
  const toolTab = useRef<HTMLButtonElement>(null);
  const [modeControlHost, setModeControlHost] = useState<HTMLDivElement | null>(null);
  const [sidebarWidth, setSidebarWidth] = useState(() => {
    const saved = Number.parseInt(localStorage.getItem('rightSidebarWidth') ?? '380', 10);
    return Number.isFinite(saved) ? Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, saved)) : 380;
  });
  const [viewportWidth, setViewportWidth] = useState(() => window.innerWidth);
  const [isDraggingState, setIsDraggingState] = useState(false);
  const isDragging = useRef(false);
  const maxWidth = limitSidebarWidth(viewportWidth);
  const width = Math.min(sidebarWidth, maxWidth);
  const compactTabs = width <= 280;
  const conversationLabel = t('studio.conversationTab');
  const visibleConversationLabel = compactTabs ? t('studio.compactConversationTab') : conversationLabel;
  const activityLabel = studioActivity === 'idle' ? '' : t(
    studioActivity === 'review' ? 'studio.activityReview' : 'studio.activityWorking',
  );
  const toggleLabel = t(isRightOpen ? 'rightSidebar.collapse' : 'rightSidebar.expand');
  const toolLabel = tool ? t(tool === 'text' ? 'rightSidebar.canvasTextTool' : tool === 'image' ? 'rightSidebar.canvasImageTool'
    : tool === 'decoration' ? 'decoration.title' : 'layout.title') : '';
  const ToolIcon = tool === 'text' ? Type : tool === 'image' ? ImageIcon : tool === 'decoration' ? Shapes : LayoutTemplate;
  const statusColor = studioActivity === 'review' ? 'bg-amber-500' : 'bg-muted-foreground';

  const closeTool = () => {
    onCloseTool();
    conversationTab.current?.focus();
  };
  const selectTab = (tab: 'conversation' | 'tool') => {
    onTabChange(tab);
    (tab === 'conversation' ? conversationTab : toolTab).current?.focus();
  };
  const handleTabKey = (event: KeyboardEvent<HTMLButtonElement>, currentTab: 'conversation' | 'tool') => {
    if (!tool) return;
    switch (event.key) {
      case 'ArrowLeft':
      case 'ArrowRight':
        event.preventDefault();
        selectTab(currentTab === 'conversation' ? 'tool' : 'conversation');
        break;
      case 'Home':
      case 'End':
        event.preventDefault();
        selectTab(event.key === 'Home' ? 'conversation' : 'tool');
        break;
      case 'Delete':
        if (currentTab === 'tool') {
          event.preventDefault();
          closeTool();
        }
        break;
    }
  };

  useEffect(() => {
    localStorage.setItem('rightSidebarWidth', String(sidebarWidth));
  }, [sidebarWidth]);

  useEffect(() => {
    const handleResize = () => setViewportWidth(window.innerWidth);
    const handleMouseMove = (event: MouseEvent) => {
      if (!isDragging.current) return;
      setSidebarWidth(Math.min(limitSidebarWidth(window.innerWidth), Math.max(MIN_WIDTH, window.innerWidth - event.clientX)));
    };
    const endDrag = () => {
      if (!isDragging.current) return;
      isDragging.current = false;
      setIsDraggingState(false);
      document.body.style.cursor = '';
    };
    window.addEventListener('resize', handleResize);
    window.addEventListener('blur', endDrag);
    document.addEventListener('mousemove', handleMouseMove);
    document.addEventListener('mouseup', endDrag);
    return () => {
      window.removeEventListener('resize', handleResize);
      window.removeEventListener('blur', endDrag);
      document.removeEventListener('mousemove', handleMouseMove);
      document.removeEventListener('mouseup', endDrag);
      if (isDragging.current) document.body.style.cursor = '';
    };
  }, []);

  return (
    <>
      <button
        type="button"
        onClick={() => setIsRightOpen(!isRightOpen)}
        aria-expanded={isRightOpen}
        aria-controls={sidebarId}
        aria-label={toggleLabel}
        aria-describedby={!isRightOpen && activityLabel ? activityId : undefined}
        title={toggleLabel}
        style={{ right: isRightOpen ? width : 0 }}
        className={`absolute top-1/2 z-30 -translate-y-1/2 rounded-l-md border border-border bg-card p-1 shadow-md hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary ${!isDraggingState ? 'transition-all duration-300' : ''}`}
      >
        {isRightOpen
          ? <ChevronRight size={20} className="text-muted-foreground" aria-hidden="true" />
          : <ChevronLeft size={20} className="text-muted-foreground" aria-hidden="true" />}
        {!isRightOpen && activityLabel && (
          <span aria-hidden="true" className={`absolute right-1 top-1 size-2 rounded-full ${statusColor}`} />
        )}
      </button>
      {activityLabel && <span id={activityId} role="status" className="sr-only">{activityLabel}</span>}

      <aside id={sidebarId} aria-label={t('rightSidebar.tabs')} inert={!isRightOpen}
        data-conversation-sidebar
        style={{ width: isRightOpen ? width : 0 }}
        className={`relative z-20 flex min-h-0 shrink-0 flex-col overflow-hidden bg-card ${!isDraggingState ? 'transition-all duration-300 ease-in-out' : ''}`}>
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label={t('rightSidebar.resize')}
          aria-controls={sidebarId}
          aria-valuemin={MIN_WIDTH}
          aria-valuemax={maxWidth}
          aria-valuenow={width}
          tabIndex={0}
          className="absolute left-0 top-0 z-50 h-full w-1.5 cursor-col-resize transition-colors hover:bg-primary/50 active:bg-primary focus-visible:bg-primary/50 focus-visible:outline-none"
          onMouseDown={event => {
            event.preventDefault();
            event.currentTarget.focus({ preventScroll: true });
            isDragging.current = true;
            setIsDraggingState(true);
            document.body.style.cursor = 'col-resize';
          }}
          onKeyDown={event => {
            let next: number;
            switch (event.key) {
              case 'ArrowLeft': next = width + 16; break;
              case 'ArrowRight': next = width - 16; break;
              case 'Home': next = MIN_WIDTH; break;
              case 'End': next = maxWidth; break;
              default: return;
            }
            event.preventDefault();
            setSidebarWidth(Math.min(maxWidth, Math.max(MIN_WIDTH, next)));
          }}
        />
        <header className="flex h-11 shrink-0 items-center gap-2 px-2">
          <div role="tablist" aria-label={t('rightSidebar.tabs')} className="flex min-w-0 items-center gap-1">
            <button ref={conversationTab} id={conversationTabId} type="button" role="tab"
              data-right-sidebar-tab="conversation" aria-selected={!toolActive} aria-controls={conversationPanelId}
              aria-label={conversationLabel} title={shortcutTitle(conversationLabel, shortcuts, 'focusConversation')}
              aria-keyshortcuts={shortcutAria(shortcuts, 'focusConversation')}
              aria-describedby={activityLabel ? activityId : undefined} tabIndex={toolActive ? -1 : 0}
              onClick={() => selectTab('conversation')} onKeyDown={event => handleTabKey(event, 'conversation')}
              className={`flex min-w-0 items-center rounded-md py-1.5 text-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary ${compactTabs ? 'shrink-0 gap-1 px-1.5' : 'gap-1.5 px-2'} ${toolActive ? 'text-muted-foreground hover:bg-muted hover:text-foreground' : 'bg-muted text-foreground'}`}>
              <MessageCircle size={15} className="shrink-0" aria-hidden="true" />
              <span className={compactTabs ? 'whitespace-nowrap' : 'truncate'}>{visibleConversationLabel}</span>
              {activityLabel && tool && <span aria-hidden="true" title={activityLabel} className={`size-2 shrink-0 rounded-full ${statusColor}`} />}
            </button>
            {tool && <div className={`flex min-w-0 items-center rounded-md ${compactTabs ? 'shrink-0' : ''} ${toolActive ? 'bg-muted text-foreground' : 'text-muted-foreground hover:bg-muted'}`}>
              <button ref={toolTab} id={toolTabId} type="button" role="tab"
                data-right-sidebar-tab={tool} aria-selected={toolActive} aria-controls="canvas-tool-panel"
                aria-label={toolLabel} title={toolLabel}
                tabIndex={toolActive ? 0 : -1} onClick={() => selectTab('tool')} onKeyDown={event => handleTabKey(event, 'tool')}
                className={`flex min-w-0 items-center rounded-l-md py-1.5 pr-1 text-sm font-medium hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary ${compactTabs ? 'shrink-0 gap-1 pl-1.5' : 'gap-1.5 pl-2'}`}>
                <ToolIcon size={15} className="shrink-0" aria-hidden="true" />
                  <span className={compactTabs && !toolActive ? 'sr-only' : 'truncate'}>{toolLabel}</span>
              </button>
              <button type="button" data-right-sidebar-tool-close onClick={closeTool}
                aria-label={`${t('common.close')} ${toolLabel}`} title={`${t('common.close')} ${toolLabel}`}
                className="mr-1 shrink-0 rounded p-1 text-muted-foreground hover:bg-background hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary">
                <X size={14} aria-hidden="true" />
              </button>
            </div>}
          </div>
          <div ref={setModeControlHost} hidden={toolActive} className="shrink-0 empty:hidden" />
          {activityLabel && !tool && (
            <span aria-hidden="true" title={activityLabel} className={`ml-auto flex min-w-0 items-center gap-1.5 rounded-full px-2 py-1 text-[11px] ${studioActivity === 'review' ? 'bg-amber-500/10 text-amber-700 dark:text-amber-300' : 'bg-muted text-muted-foreground'}`}>
              <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-current" />
              <span className={compactTabs ? 'sr-only' : 'truncate'}>{activityLabel}</span>
            </span>
          )}
        </header>
        <div id={conversationPanelId} role="tabpanel" aria-labelledby={conversationTabId}
          data-right-sidebar-panel="conversation" hidden={toolActive} inert={toolActive}
          className={toolActive ? 'hidden' : 'flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden border-t border-border/60'}>
          {conversation(modeControlHost)}
        </div>
        <div id="canvas-tool-panel" role="tabpanel" aria-labelledby={tool ? toolTabId : undefined}
          data-right-sidebar-panel={tool ?? undefined} data-canvas-tool-panel={tool ?? undefined}
          hidden={!toolActive} inert={!toolActive}
          className={toolActive ? 'flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden border-t border-border/60' : 'hidden'}>
          {toolPanel}
        </div>
      </aside>
    </>
  );
}
