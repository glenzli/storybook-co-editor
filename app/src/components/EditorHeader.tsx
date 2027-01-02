import { useRef } from 'react';
import { BookMarked, BookOpen, BookUp, ChevronDown, Download, FileBox, FolderOpen, Loader2, Redo2, Save, SaveAll, ScanLine, Settings, SquarePlus, Stamp, Undo2, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { ProjectState } from '../project/model';
import { shortcutAria, shortcutTitle } from '../editor/keyboardShortcuts';
import { useEditorMenuFlag, useMenuDismissal } from '../editor/editorMenus';
import { isMacOSDesktop } from './titlebar/platform';
import { useKeyboardShortcuts } from './shortcuts/KeyboardShortcutProvider';

const MENU_ITEM_CLASS = 'flex w-full items-center gap-2 px-3 py-2 text-left text-xs text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary disabled:cursor-not-allowed disabled:text-muted-foreground/40 disabled:hover:bg-transparent';
const TOOLBAR_BUTTON_CLASS = 'inline-flex h-7 shrink-0 items-center justify-center rounded-md text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent';
const TOOLBAR_SQUARE_CLASS = `${TOOLBAR_BUTTON_CLASS} w-7`;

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
  openImagePublication: () => void;
  webPublicationProgress?: { current: number, total: number } | null;
  isPublicationExportBusy: boolean;
  markPublications: boolean;
  openWatermarkSettings: () => void;
  openWatermarkVerification: () => void;
  openPublicationMetadata: () => void;
  hasPublicationMetadata: boolean;
  openProjectConfiguration: () => void;
  openAppSettings: () => void;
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
  openImagePublication,
  webPublicationProgress,
  isPublicationExportBusy,
  markPublications,
  openWatermarkSettings,
  openWatermarkVerification,
  openPublicationMetadata,
  hasPublicationMetadata,
  openProjectConfiguration,
  openAppSettings,
}: EditorHeaderProps) {
  const { t } = useTranslation();
  const overlayTitlebar = isMacOSDesktop();
  const { overrides: shortcuts } = useKeyboardShortcuts();
  const [publicationOpen, setPublicationOpen] = useEditorMenuFlag();
  const menuRootRef = useRef<HTMLDivElement>(null);
  const publicationButtonRef = useRef<HTMLButtonElement>(null);
  const exportProgress = webPublicationProgress || electronicPdfProgress;

  const closeMenu = (restoreFocus = false) => {
    setPublicationOpen(false);
    if (restoreFocus) publicationButtonRef.current?.focus({ preventScroll: true });
  };
  useMenuDismissal(publicationOpen, menuRootRef, () => closeMenu(), () => closeMenu(true));

  const runMenuAction = (action: () => void) => {
    closeMenu(true);
    action();
  };

  return (
    <header data-storybook-titlebar="editor" data-titlebar-native-overlay={overlayTitlebar || undefined}
      data-tauri-drag-region={overlayTitlebar ? 'deep' : undefined}
      className={`grid items-center gap-x-3 gap-y-1 bg-card text-sm flex-shrink-0 relative z-30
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
          <button type="button"
              onClick={() => setActiveTab('edit')}
              aria-pressed={activeTab === 'edit'} title={shortcutTitle(t('header.edit'), shortcuts, 'showEditor')}
              aria-keyshortcuts={shortcutAria(shortcuts, 'showEditor')}
              className={`flex-1 py-1 px-3 rounded text-xs font-medium transition-colors ${activeTab === 'edit' ? 'bg-primary text-primary-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground hover:bg-muted-foreground/10'}`}
          >
              {t('header.edit')}
          </button>
          <button type="button"
              onClick={() => setActiveTab('print')}
              aria-pressed={activeTab === 'print'} title={shortcutTitle(t('header.print'), shortcuts, 'showPrepress')}
              aria-keyshortcuts={shortcutAria(shortcuts, 'showPrepress')}
              className={`flex-1 py-1 px-3 rounded text-xs font-medium transition-colors ${activeTab === 'print' ? 'bg-primary text-primary-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground hover:bg-muted-foreground/10'}`}
          >
              {t('header.print')}
          </button>
      </div>

      <div data-titlebar-controls className={`flex w-max items-center justify-self-end gap-1
        ${overlayTitlebar ? 'col-start-2 row-start-1 min-[900px]:col-start-3 max-[500px]:col-start-1 max-[500px]:row-start-2 max-[500px]:w-full max-[500px]:flex-wrap max-[500px]:justify-end'
          : 'col-start-2 row-start-1 sm:col-start-auto sm:row-start-auto'}`}>
          <button type="button" data-storybook-new-window onClick={openNewWindow}
            className={TOOLBAR_SQUARE_CLASS}
            title={shortcutTitle(t('header.newWindow'), shortcuts, 'newWindow')} aria-label={t('header.newWindow')}
            aria-keyshortcuts={shortcutAria(shortcuts, 'newWindow')}>
            <SquarePlus size={16} aria-hidden="true" />
          </button>
          <button type="button" data-storybook-open-project onClick={openProject}
            className={TOOLBAR_SQUARE_CLASS}
            title={shortcutTitle(t('header.openAnotherProject'), shortcuts, 'openProject')} aria-label={t('header.openAnotherProject')}
            aria-keyshortcuts={shortcutAria(shortcuts, 'openProject')}>
            <FolderOpen size={16} aria-hidden="true" />
          </button>
          <div className="w-px h-4 bg-border mx-1"></div>
          <button type="button" onClick={undo} disabled={!canUndo} className={TOOLBAR_SQUARE_CLASS}
            title={shortcutTitle(t('header.undo'), shortcuts, 'undo')} aria-label={t('header.undo')} aria-keyshortcuts={shortcutAria(shortcuts, 'undo')}>
            <Undo2 size={16} aria-hidden="true" />
          </button>
          <button type="button" onClick={redo} disabled={!canRedo} className={TOOLBAR_SQUARE_CLASS}
            title={shortcutTitle(t('header.redo'), shortcuts, 'redo')} aria-label={t('header.redo')} aria-keyshortcuts={shortcutAria(shortcuts, 'redo')}>
            <Redo2 size={16} aria-hidden="true" />
          </button>
          <div className="w-px h-4 bg-border mx-1"></div>
          <button type="button"
            onClick={() => { if (isDirty && !isSaving) saveProject(); }}
            disabled={!isDirty || isSaving}
            className={`${TOOLBAR_SQUARE_CLASS} ${isSaving ? '!text-primary !opacity-100' : isDirty ? '!text-primary' : ''}`}
            title={isSaving ? t('header.savingShort') : shortcutTitle(t(isDirty ? 'header.save' : 'header.saved'), shortcuts, 'save')}
            aria-label={t('header.save')} aria-keyshortcuts={shortcutAria(shortcuts, 'save')}
          >
            {isSaving ? <Loader2 size={16} className="animate-spin" aria-hidden="true" /> : <Save size={16} aria-hidden="true" />}
          </button>
          <button type="button"
            onClick={saveProjectAs} 
            disabled={isSaving}
            className={TOOLBAR_SQUARE_CLASS}
            title={shortcutTitle(t('header.saveAs'), shortcuts, 'saveAs')}
            aria-label={t('header.saveAs')} aria-keyshortcuts={shortcutAria(shortcuts, 'saveAs')}
          >
            <SaveAll size={16} aria-hidden="true" />
          </button>
          <div className="w-px h-4 bg-border mx-1"></div>
          <button type="button" data-project-configuration-trigger aria-haspopup="dialog"
            aria-label={t('header.projectConfiguration')} title={t('header.projectConfiguration')}
            disabled={!projectState} onClick={() => { closeMenu(); openProjectConfiguration(); }}
            className={`${TOOLBAR_SQUARE_CLASS} relative`}>
            {/* Clear the lower corner of the book for the gear badge. */}
            <BookOpen size={16} aria-hidden="true" className="[clip-path:polygon(0_0,100%_0,100%_68%,68%_68%,68%_100%,0_100%)]" />
            <Settings size={9} strokeWidth={2.5} aria-hidden="true" className="pointer-events-none absolute bottom-[3px] right-0.5" />
          </button>
          <div ref={menuRootRef} className="relative flex shrink-0">
            <button
              type="button"
              ref={publicationButtonRef} data-editor-menu-trigger="publication"
              onClick={() => setPublicationOpen(open => !open)}
              className={`${TOOLBAR_BUTTON_CLASS} w-10 gap-1.5 ${publicationOpen || exportProgress ? 'bg-muted !text-primary' : ''}`}
              title={exportProgress
                ? webPublicationProgress
                  ? t('header.exportingWebPublication', webPublicationProgress)
                  : t('header.exportingElectronicPdf', electronicPdfProgress!)
                : t('header.publish')}
              aria-label={t('header.publish')}
              aria-expanded={publicationOpen}
            >
              {exportProgress ? <Loader2 size={16} className="animate-spin" aria-hidden="true" /> : <BookUp size={16} aria-hidden="true" />}
              <ChevronDown size={10} strokeWidth={2.5} aria-hidden="true" data-publication-indicator
                className={`pointer-events-none shrink-0 transition-transform ${publicationOpen ? 'rotate-180' : ''}`} />
            </button>
            {publicationOpen && (
              <div data-editor-menu="publication" className="absolute right-0 top-full z-50 mt-2 w-64 overflow-hidden rounded-md border border-border bg-popover py-1 text-popover-foreground shadow-lg">
                <button
                  type="button"
                  onClick={() => runMenuAction(openPublicationMetadata)}
                  className={MENU_ITEM_CLASS}
                >
                  <BookMarked size={16} className={hasPublicationMetadata ? 'text-primary' : 'text-muted-foreground'} aria-hidden="true" />
                  <span>{t('header.publication')}</span>
                </button>
                <div className="my-1 border-t border-border" />
                <button
                  type="button"
                  onClick={() => runMenuAction(exportElectronicPdf)}
                  disabled={isPublicationExportBusy}
                  className={MENU_ITEM_CLASS}
                >
                  {electronicPdfProgress ? <Loader2 size={16} className="animate-spin" aria-hidden="true" /> : <Download size={16} className="text-muted-foreground" aria-hidden="true" />}
                  <span>{t('header.exportElectronicPdf')}</span>
                  {electronicPdfProgress && <span className="ml-auto text-[11px]">{electronicPdfProgress.current}/{electronicPdfProgress.total}</span>}
                </button>
                <button
                  type="button"
                  onClick={() => runMenuAction(exportWebPublication)}
                  disabled={isPublicationExportBusy}
                  className={MENU_ITEM_CLASS}
                >
                  {webPublicationProgress ? <Loader2 size={16} className="animate-spin" aria-hidden="true" /> : <Download size={16} className="text-muted-foreground" aria-hidden="true" />}
                  <span>{t('header.exportWebPublication')}</span>
                  {webPublicationProgress && <span className="ml-auto text-[11px]">{webPublicationProgress.current}/{webPublicationProgress.total}</span>}
                </button>
                <button type="button" data-publication-images-trigger className={MENU_ITEM_CLASS}
                  disabled={isPublicationExportBusy} aria-haspopup="dialog" onClick={() => runMenuAction(openImagePublication)}>
                  <Download size={16} className="text-muted-foreground" aria-hidden="true" />
                  <span>{t('imageExport.menu')}</span>
                </button>
                <div className="my-1 border-t border-border" />
                <button type="button" data-publication-watermark-settings className={MENU_ITEM_CLASS}
                  aria-haspopup="dialog" disabled={isPublicationExportBusy} onClick={() => runMenuAction(openWatermarkSettings)}>
                  <Stamp size={16} className={markPublications ? 'text-primary' : 'text-muted-foreground'} aria-hidden="true" />
                  <span>{t('watermark.settingsMenu')}</span>
                  <span className="ml-auto text-[11px] text-muted-foreground">{t(markPublications ? 'watermark.enabled' : 'watermark.disabled')}</span>
                </button>
                <button type="button" data-publication-watermark-verify className={MENU_ITEM_CLASS}
                  onClick={() => runMenuAction(openWatermarkVerification)}>
                  <ScanLine size={16} className="text-muted-foreground" aria-hidden="true" />
                  {t('watermark.verifyMenu')}
                </button>
              </div>
            )}
          </div>
          <button type="button" data-app-settings-trigger aria-haspopup="dialog"
            aria-label={t('appSettings.title')} title={shortcutTitle(t('appSettings.title'), shortcuts, 'openSettings')}
            aria-keyshortcuts={shortcutAria(shortcuts, 'openSettings')}
            onClick={() => { closeMenu(); openAppSettings(); }} className={TOOLBAR_SQUARE_CLASS}>
            <Settings size={16} aria-hidden="true" />
          </button>
          <button type="button" onClick={closeProject} className={TOOLBAR_SQUARE_CLASS}
            title={t('header.closeProject')} aria-label={t('header.closeProject')}>
            <X size={16} aria-hidden="true" />
          </button>
      </div>
    </header>
  );
}
