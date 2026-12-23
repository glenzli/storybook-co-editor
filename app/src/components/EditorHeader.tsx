import { useRef } from 'react';
import { Bot, FileBox, Undo2, Redo2, Save, SaveAll, FolderOpen, SquarePlus, XCircle, Loader2, Download, BookMarked, Package, Moon, Sun, Settings, Settings2, ChevronDown, Keyboard } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { ProjectState } from '../project/model';
import { shortcutAria, shortcutTitle } from '../editor/keyboardShortcuts';
import { useEditorMenu, useMenuDismissal } from '../editor/editorMenus';
import { isMacOSDesktop } from './titlebar/platform';
import { LanguageSwitcher } from './LanguageSwitcher';
import { LicenseNoticeButton } from './LicenseNoticeButton';
import { useKeyboardShortcuts } from './shortcuts/KeyboardShortcutProvider';

const MENU_ITEM_CLASS = 'flex w-full items-center gap-2 px-3 py-2 text-left text-xs text-foreground transition-colors hover:bg-muted disabled:cursor-not-allowed disabled:text-muted-foreground/40';

interface EditorHeaderProps {
  projectState: ProjectState | null;
  isDirty: boolean;
  currentProjectPath: string | null;
  activeTab: 'edit' | 'print';
  setActiveTab: (tab: 'edit' | 'print') => void;
  undo: () => void;
  redo: () => void;
  canUndo: boolean;
  canRedo: boolean;
  saveProject: () => void;
  saveProjectAs: () => void;
  closeProject: () => void;
  openProject: () => void;
  openNewWindow: () => void;
  isSaving?: boolean;
  saveProgress?: { current: number, total: number } | null;
  exportElectronicPdf: () => void;
  electronicPdfProgress?: { current: number, total: number } | null;
  exportWebPublication: () => void;
  webPublicationProgress?: { current: number, total: number } | null;
  isPublicationExportBusy: boolean;
  openPublicationMetadata: () => void;
  hasPublicationMetadata: boolean;
  openProjectConfiguration: () => void;
  openAiIntegration: () => void;
  isDark: boolean;
  setIsDark: (dark: boolean) => void;
}

export function EditorHeader({
  projectState,
  isDirty,
  currentProjectPath,
  activeTab,
  setActiveTab,
  undo,
  redo,
  canUndo,
  canRedo,
  saveProject,
  saveProjectAs,
  closeProject,
  openProject,
  openNewWindow,
  isSaving,
  saveProgress,
  exportElectronicPdf,
  electronicPdfProgress,
  exportWebPublication,
  webPublicationProgress,
  isPublicationExportBusy,
  openPublicationMetadata,
  hasPublicationMetadata,
  openProjectConfiguration,
  openAiIntegration,
  isDark,
  setIsDark,
}: EditorHeaderProps) {
  const { t } = useTranslation();
  const overlayTitlebar = isMacOSDesktop();
  const { overrides: shortcuts, openDialog: openShortcutDialog } = useKeyboardShortcuts();
  const [activeMenu, setActiveMenu] = useEditorMenu<'publication' | 'settings'>();
  const menuRootRef = useRef<HTMLDivElement>(null);
  const publicationButtonRef = useRef<HTMLButtonElement>(null);
  const settingsButtonRef = useRef<HTMLButtonElement>(null);
  const exportProgress = webPublicationProgress || electronicPdfProgress;

  const closeMenu = (restoreFocus = false) => {
    setActiveMenu(null);
    if (restoreFocus) (activeMenu === 'settings' ? settingsButtonRef : publicationButtonRef).current?.focus({ preventScroll: true });
  };
  useMenuDismissal(Boolean(activeMenu), menuRootRef, () => closeMenu(), () => closeMenu(true));

  const runMenuAction = (action: () => void) => {
    closeMenu(true);
    action();
  };

  return (
    <header data-storybook-titlebar="editor" data-titlebar-native-overlay={overlayTitlebar || undefined}
      data-tauri-drag-region={overlayTitlebar ? 'deep' : undefined}
      className={`grid items-center gap-x-3 gap-y-1 bg-card border-b border-border text-sm flex-shrink-0 relative z-30 shadow-sm
        ${overlayTitlebar
          ? 'grid-cols-[minmax(72px,1fr)_auto] grid-rows-[48px_auto] px-4 pb-1.5 min-[900px]:grid-cols-[minmax(0,1fr)_minmax(0,200px)_minmax(max-content,1fr)] min-[900px]:grid-rows-[48px] min-[900px]:pb-0 max-[500px]:grid-cols-[minmax(0,1fr)] max-[500px]:grid-rows-[48px_auto_auto]'
          : 'grid-cols-[minmax(0,1fr)_auto] px-3 py-1.5 sm:h-12 sm:grid-cols-[minmax(0,1fr)_minmax(0,200px)_minmax(max-content,1fr)] sm:px-4 sm:py-0'}`}>
      <div data-titlebar-project className={`flex min-w-0 items-center gap-2 lg:gap-4 ${overlayTitlebar ? 'col-start-1 row-start-1 pl-[72px]' : ''}`}>
          <span data-titlebar-project-label className="font-semibold text-primary flex min-w-0 items-center gap-2">
              <FileBox size={16} className="shrink-0" />
              <span className="truncate" title={projectState?.project_name}>{projectState?.project_name || t('common.untitled')}</span>
              {isDirty && !isSaving && <span className="w-2 h-2 shrink-0 rounded-full bg-amber-500" title={t('header.unsavedChanges')} />}
          </span>
          <div className="flex min-w-0 items-center gap-2">
            <span className="hidden text-xs text-muted-foreground truncate max-w-[200px] lg:block" title={currentProjectPath || t('header.unsaved')}>
                {currentProjectPath ? currentProjectPath.split('/').pop() : `(${t('header.unsaved')})`}
            </span>
            {isSaving && (
              <span className="text-[11px] text-primary font-medium flex items-center gap-1 ml-1 bg-primary/10 px-1.5 py-0.5 rounded">
                <Loader2 size={10} className="animate-spin" />
                {t('header.saving', { progress: saveProgress ? `${Math.round((saveProgress.current / saveProgress.total) * 100)}%` : '...' })}
              </span>
            )}
          </div>
      </div>

      <div data-titlebar-modes className={`flex w-full max-w-[200px] items-center justify-center justify-self-center gap-1 bg-muted p-1 rounded-md border border-border
        ${overlayTitlebar ? 'col-span-2 row-start-2 min-[900px]:col-start-2 min-[900px]:col-span-1 min-[900px]:row-start-1 max-[500px]:col-span-1 max-[500px]:row-start-3'
          : 'col-span-2 row-start-2 sm:col-span-1 sm:row-auto'}`}>
          <button 
              onClick={() => setActiveTab('edit')}
              className={`flex-1 py-1 px-3 rounded text-xs font-medium transition-colors ${activeTab === 'edit' ? 'bg-primary text-primary-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground hover:bg-muted-foreground/10'}`}
          >
              {t('header.edit')}
          </button>
          <button 
              onClick={() => setActiveTab('print')}
              className={`flex-1 py-1 px-3 rounded text-xs font-medium transition-colors ${activeTab === 'print' ? 'bg-primary text-primary-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground hover:bg-muted-foreground/10'}`}
          >
              {t('header.print')}
          </button>
      </div>

      <div data-titlebar-controls className={`flex w-max items-center justify-self-end gap-1
        ${overlayTitlebar ? 'col-start-2 row-start-1 min-[900px]:col-start-3 max-[500px]:col-start-1 max-[500px]:row-start-2 max-[500px]:w-full max-[500px]:flex-wrap max-[500px]:justify-end'
          : 'col-start-2 row-start-1 sm:col-start-auto sm:row-start-auto'}`}>
          <button type="button" data-storybook-new-window onClick={openNewWindow}
            className="p-1.5 rounded-md hover:bg-muted text-foreground transition-colors"
            title={shortcutTitle(t('header.newWindow'), shortcuts, 'newWindow')} aria-label={t('header.newWindow')}
            aria-keyshortcuts={shortcutAria(shortcuts, 'newWindow')}>
            <SquarePlus size={15} />
          </button>
          <button type="button" data-storybook-open-project onClick={openProject}
            className="p-1.5 rounded-md hover:bg-muted text-foreground transition-colors"
            title={shortcutTitle(t('header.openAnotherProject'), shortcuts, 'openProject')} aria-label={t('header.openAnotherProject')}
            aria-keyshortcuts={shortcutAria(shortcuts, 'openProject')}>
            <FolderOpen size={15} />
          </button>
          <div className="w-px h-4 bg-border mx-1"></div>
          <button onClick={undo} disabled={!canUndo} className={`p-1.5 rounded-md transition-colors ${canUndo ? 'hover:bg-muted text-foreground' : 'text-muted-foreground/30 cursor-not-allowed'}`}
            title={shortcutTitle(t('header.undo'), shortcuts, 'undo')} aria-label={t('header.undo')} aria-keyshortcuts={shortcutAria(shortcuts, 'undo')}>
              <Undo2 size={14} />
          </button>
          <button onClick={redo} disabled={!canRedo} className={`p-1.5 rounded-md transition-colors ${canRedo ? 'hover:bg-muted text-foreground' : 'text-muted-foreground/30 cursor-not-allowed'}`}
            title={shortcutTitle(t('header.redo'), shortcuts, 'redo')} aria-label={t('header.redo')} aria-keyshortcuts={shortcutAria(shortcuts, 'redo')}>
              <Redo2 size={14} />
          </button>
          <div className="w-px h-4 bg-border mx-1"></div>
          <button 
            onClick={() => { if (isDirty && !isSaving) saveProject(); }}
            disabled={!isDirty || isSaving}
            className={`p-1.5 rounded-md transition-colors ${isSaving ? 'text-primary animate-pulse' : isDirty ? 'hover:bg-muted text-primary' : 'text-muted-foreground/30 cursor-not-allowed'}`}
            title={isSaving ? t('header.savingShort') : shortcutTitle(t(isDirty ? 'header.save' : 'header.saved'), shortcuts, 'save')}
            aria-label={t('header.save')} aria-keyshortcuts={shortcutAria(shortcuts, 'save')}
          >
              {isSaving ? <Loader2 size={14} className="animate-spin" /> : <Save size={14} />}
          </button>
          <button 
            onClick={saveProjectAs} 
            disabled={isSaving}
            className={`p-1.5 rounded-md transition-colors ${isSaving ? 'text-muted-foreground/30 cursor-not-allowed' : 'hover:bg-muted text-foreground'}`} 
            title={shortcutTitle(t('header.saveAs'), shortcuts, 'saveAs')}
            aria-label={t('header.saveAs')} aria-keyshortcuts={shortcutAria(shortcuts, 'saveAs')}
          >
              <SaveAll size={14} />
          </button>
          <div className="w-px h-4 bg-border mx-1"></div>
          <div ref={menuRootRef} className="flex items-center gap-1">
            <div className="relative">
              <button
                type="button"
                ref={publicationButtonRef} data-editor-menu-trigger="publication"
                onClick={() => setActiveMenu(menu => menu === 'publication' ? null : 'publication')}
                className={`flex items-center gap-1 rounded-md px-2 py-1.5 text-xs transition-colors ${activeMenu === 'publication' || exportProgress ? 'bg-muted text-primary' : 'text-foreground hover:bg-muted'}`}
                title={exportProgress
                  ? webPublicationProgress
                    ? t('header.exportingWebPublication', webPublicationProgress)
                    : t('header.exportingElectronicPdf', electronicPdfProgress!)
                  : t('header.publish')}
                aria-haspopup="true"
                aria-expanded={activeMenu === 'publication'}
              >
                {exportProgress ? <Loader2 size={14} className="animate-spin" /> : <BookMarked size={14} />}
                <span className="hidden md:inline">{t('header.publish')}</span>
                <ChevronDown size={12} className={`transition-transform ${activeMenu === 'publication' ? 'rotate-180' : ''}`} />
              </button>
              {activeMenu === 'publication' && (
                <div data-editor-menu="publication" className="absolute right-0 top-full z-50 mt-2 w-64 overflow-hidden rounded-md border border-border bg-popover py-1 text-popover-foreground shadow-lg">
                  <button
                    type="button"
                    onClick={() => runMenuAction(openPublicationMetadata)}
                    className={MENU_ITEM_CLASS}
                  >
                    <BookMarked size={14} className={hasPublicationMetadata ? 'text-primary' : 'text-muted-foreground'} />
                    <span>{t('header.publication')}</span>
                  </button>
                  <div className="my-1 border-t border-border" />
                  <button
                    type="button"
                    onClick={() => runMenuAction(exportElectronicPdf)}
                    disabled={isPublicationExportBusy}
                    className={MENU_ITEM_CLASS}
                  >
                    {electronicPdfProgress ? <Loader2 size={14} className="animate-spin" /> : <Download size={14} className="text-muted-foreground" />}
                    <span>{t('header.exportElectronicPdf')}</span>
                    {electronicPdfProgress && <span className="ml-auto text-[11px]">{electronicPdfProgress.current}/{electronicPdfProgress.total}</span>}
                  </button>
                  <button
                    type="button"
                    onClick={() => runMenuAction(exportWebPublication)}
                    disabled={isPublicationExportBusy}
                    className={MENU_ITEM_CLASS}
                  >
                    {webPublicationProgress ? <Loader2 size={14} className="animate-spin" /> : <Package size={14} className="text-muted-foreground" />}
                    <span>{t('header.exportWebPublication')}</span>
                    {webPublicationProgress && <span className="ml-auto text-[11px]">{webPublicationProgress.current}/{webPublicationProgress.total}</span>}
                  </button>
                </div>
              )}
            </div>
            <div className="relative">
              <button
                type="button"
                ref={settingsButtonRef} data-editor-menu-trigger="settings"
                onClick={() => setActiveMenu(menu => menu === 'settings' ? null : 'settings')}
                className={`flex items-center gap-1 rounded-md px-2 py-1.5 text-xs transition-colors ${activeMenu === 'settings' ? 'bg-muted text-primary' : 'text-foreground hover:bg-muted'}`}
                title={t('header.settings')}
                aria-haspopup="true"
                aria-expanded={activeMenu === 'settings'}
              >
                <Settings size={14} />
                <span className="hidden md:inline">{t('header.settings')}</span>
                <ChevronDown size={12} className={`transition-transform ${activeMenu === 'settings' ? 'rotate-180' : ''}`} />
              </button>
              {activeMenu === 'settings' && (
                <div data-editor-menu="settings" className="absolute right-0 top-full z-50 mt-2 w-64 rounded-md border border-border bg-popover py-1 text-popover-foreground shadow-lg">
                  <button
                    type="button"
                    aria-haspopup="dialog"
                    data-project-configuration-trigger
                    disabled={!projectState}
                    onClick={() => {
                      settingsButtonRef.current?.focus();
                      runMenuAction(openProjectConfiguration);
                    }}
                    className={MENU_ITEM_CLASS}
                  >
                    <Settings2 size={14} className="text-muted-foreground" aria-hidden="true" />
                    <span>{t('header.projectConfiguration')}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => runMenuAction(openAiIntegration)}
                    className={MENU_ITEM_CLASS}
                  >
                    <Bot size={14} className="text-muted-foreground" />
                    <span>{t('header.aiIntegration')}</span>
                  </button>
                  <button type="button" aria-haspopup="dialog" data-storybook-shortcuts data-keyboard-shortcuts-trigger
                    onClick={() => { settingsButtonRef.current?.focus(); runMenuAction(openShortcutDialog); }} className={MENU_ITEM_CLASS}>
                    <Keyboard size={14} className="text-muted-foreground" aria-hidden="true" />
                    <span>{t('shortcuts.title')}</span>
                  </button>
                  <div className="my-1 border-t border-border" />
                  <LanguageSwitcher menuItem onSelect={() => setActiveMenu(menu => menu === 'settings' ? null : menu)} />
                  <button
                    type="button"
                    onClick={() => setIsDark(!isDark)}
                    className={MENU_ITEM_CLASS}
                  >
                    {isDark ? <Sun size={14} className="text-muted-foreground" /> : <Moon size={14} className="text-muted-foreground" />}
                    <span>{t(isDark ? 'sidebar.lightMode' : 'sidebar.darkMode')}</span>
                  </button>
                  <div className="my-1 border-t border-border" />
                  <LicenseNoticeButton menuItem className="hover:bg-muted" />
                </div>
              )}
            </div>
          </div>
          <button onClick={closeProject} className="p-1.5 rounded-md hover:bg-red-500/10 text-red-500 transition-colors" title={t('header.closeProject')}>
              <XCircle size={14} />
          </button>
      </div>
    </header>
  );
}
