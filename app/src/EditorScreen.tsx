import { version as appVersion } from '../package.json';
import { useContext, useEffect, useState, useMemo, useRef, useCallback, type MouseEvent as ReactMouseEvent, type SetStateAction } from 'react';
import { invoke } from '@tauri-apps/api/core';
import type { DragEndEvent } from '@dnd-kit/core';
import { save } from '@tauri-apps/plugin-dialog';
import { writeFile } from '@tauri-apps/plugin-fs';
import { Image as ImageIcon, BookOpen, Copy, Info, LayoutTemplate, Type, XOctagon, Trash2, ZoomIn } from 'lucide-react';
import { getPaletteSync } from 'colorthief';
import { useTranslation } from 'react-i18next';
import { useProject } from './ProjectContext';
import { canDispatchAppShortcut, readShortcutDispatchContext, shortcutActionForEvent } from './editor/keyboardShortcuts';
import { EditorMenuContext, EditorMenuStore, useEditorMenu } from './editor/editorMenus';
import { useKeyboardShortcuts } from './components/shortcuts/KeyboardShortcutProvider';
import type { ElectronicPdfSettings, PageLayoutPreset, PageRegionEdit, PageRegionKind, ProjectState, RegionRect } from './project/model';
import {
  addProjectLanguage,
  DEFAULT_PROJECT_LANGUAGE,
  getDefaultProjectLanguage,
  getProjectLanguage,
  getProjectLanguageTags,
  removeProjectLanguage,
  renameProjectLanguage,
  resolveProjectLanguageState,
  routeProjectLanguageUpdates,
  type ProjectLanguageSeed,
  updateProjectLanguage,
  updateProjectLanguageScript,
} from './project/languages';
import { ProImage } from './components/ProImage';
import { createLogger } from './utils/logger';
import PrintScreen from './PrintScreen';
import { EditorHeader } from './components/EditorHeader';
import { LeftSidebar } from './components/LeftSidebar';
import { RightSidebar } from './components/RightSidebar';
import { CanvasTools, type CanvasTool } from './components/CanvasTools';
import { CompositionCanvas } from './components/CompositionCanvas';
import { canClearRegionSelectionOnEscape, compositionRegions, regionForCanvasTool, regionLabel, sameRegionRect, selectedFullPageArtwork,
  type CompositionRegion } from './components/canvas-tools/compositionGeometry';
import { useStoryRegionRects } from './components/canvas-tools/storyRegionRects';
import { ProjectConfigurationDialog } from './components/ProjectConfigurationDialog';
import { ScriptPanel } from './components/right-sidebar/ScriptPanel';
import './components/canvasWorkspace.css';
import { PageImageContextMenu, type PageImageMenuInfo, type PageImageMenuTarget } from './components/PageImageContextMenu';
import { AiIntegrationDialog } from './components/ai/AiIntegrationDialog';
import type { useAiSettings } from './components/ai/aiSettings';
import { waitForProjectFonts } from './utils/fonts';
import { StoryTextOverlay } from './components/StoryTextOverlay';
import {
  buildStoryPages,
  getDefaultExportFilename,
  loadImage,
  renderStoryPageToCanvas,
} from './utils/storyPageRenderer';
import { hasStoryTitle, parseStoryScript } from './story/script';
import {
  generateElectronicPdf,
  getElectronicPdfPageCount,
  type ElectronicPdfProgress,
} from './utils/electronicPdf';
import {
  MissingPublicationMetadataDialog,
  PublicationMetadataDialog,
} from './components/PublicationMetadataDialog';
import { hasPublicationMetadata } from './utils/publicationMetadata';
import { ElectronicPdfExportDialog } from './components/ElectronicPdfExportDialog';
import type { ElectronicPdfExportSecrets } from './utils/electronicPdfSettings';
import { writeElectronicPdf } from './utils/pdfExportFinalizer';
import { APP_LANGUAGES, getPublicationLanguage, localizeAppError } from './i18n';
import {
  deletePage,
  canDeletePage,
  canMovePage,
  clearPageArtwork,
  canSetStoryPageBlank,
  pageHasArtwork,
  getFrontMatterPageCount,
  getPageInsertionIndex,
  getPageInsertionRange,
  getPageMoveRange,
  hasPlannedPages,
  insertBlankPage,
  insertPageKeepingScript,
  insertStoryPage,
  movePage,
  setStoryPageBlank,
  type PageInsertionDirection,
  type PageInsertionKind,
  type PageDeletionMode,
} from './editor/pageCollection';
import { captureUnambiguousArtworkTarget, resolveArtworkTarget, type ArtworkTarget } from './editor/artworkTargets';
import { artworkClipboardAction, artworkClipboardFocus, useArtworkClipboard, type ArtworkClipboardFocus,
  type ClipboardCopyNotice } from './editor/artworkClipboard';
import { planAnchoredImageImport, type ImageImportAnchor, type ImageImportMode, type ImageImportResult, type ImportedImage } from './editor/localImageImport';
import { useLocalImageImport, type ImageDropRoute } from './editor/useLocalImageImport';
import { getStoryboard } from './project/storyboard';
import { applyPageRegionEdits, ARTWORK_TRASH_LIMIT, getPageComposition, getPageRegionText, newPageRegionId, regionTextKey, requiresPageComposition, setPageLayout } from './project/pageComposition';
import { reconcileExternalProject } from './project/reconcile';
import { canAutoSizeCanvas, DEFAULT_CANVAS_SIZE } from './project/canvasSize';
import { useStudioBridge } from './storyboard/useStudioBridge';
import type { StudioActivity } from './storyboard/contract';
import type { WorkspaceAssets } from './project/instance';
import { loadPreviewImage } from './editor/imagePreview';
import { StudioDock } from './components/studio/StudioDock';
import { StudioBlankPage, type StudioBlankPageProps } from './components/studio/StudioBlankPage';
import type { useStudioModels } from './components/studio/studioModels';
import { getElectronicStoryPageCount, isBackCoverPage, isPagePrintOnly, isPageTextHidden, isStoryDraftPlaceholder,
  setPagePrintOnly, setPageTextHidden } from './project/pageSettings';
import {
  exportWebPublication,
  getWebPublicationPageCount,
  type PublicationExportProgress,
} from './publication/export';

const logger = createLogger('App');

interface ConversationRequests {
  workspaceId: string | null;
  composer: number;
  manuscript: number;
  redraw?: { id: number; pageId: string; regionId?: string };
}

interface EditorScreenProps {
  ai: ReturnType<typeof useAiSettings>;
  models: ReturnType<typeof useStudioModels>;
  assets: WorkspaceAssets;
}

export default function EditorScreen(props: EditorScreenProps) {
  const [menus] = useState(() => new EditorMenuStore());
  return <EditorMenuContext.Provider value={menus}><EditorScreenContent {...props} /></EditorMenuContext.Provider>;
}

function EditorScreenContent({ ai, models, assets }: EditorScreenProps) {
  const { t, i18n } = useTranslation();
  const menus = useContext(EditorMenuContext);
  const { overrides: shortcuts, dialogOpen: shortcutsOpen } = useKeyboardShortcuts();
  const {
    settings: aiSettings,
    setEnabled: setAiEnabled,
    setAgyEnabled,
    setPolishModel,
  } = ai;
  const studioEnabled = aiSettings.enabled;
  const isAiAvailable = studioEnabled && models.catalog.length > 0;
  const isCodexAvailable = models.codexAvailable;
  const {
    activeWorkspaceId, projectState, getProjectSnapshot, updateProjectState,
    prepareGeneration, registerConversationFlush,
    saveProject, saveProjectAs, closeProject, openProject, openNewWindow, currentProjectPath, isDirty,
    undo, redo, canUndo, canRedo, isSaving, saveProgress,
  } = useProject();
  const workspaceImageUrl = assets.image;
  const images = useMemo(() => projectState?.visible_images.map(workspaceImageUrl) || [], [projectState?.visible_images, workspaceImageUrl]);
  const trashedImages = useMemo(() => [...(projectState?.trashed_images ?? [])].slice(-ARTWORK_TRASH_LIMIT).reverse(), [projectState?.trashed_images]);
  const { notice: clipboardNotice, copying: isCopyingArtwork, copy: copyArtworkTransfer, read: readArtworkTransfer, fail: reportCopyError } = useArtworkClipboard();
  const pageIds = useMemo(() => projectState ? getStoryboard(projectState).page_ids : [], [projectState]);
  const insertionRange = useMemo(() => projectState ? getPageInsertionRange(projectState) : undefined, [projectState]);
  const [selection, setSelection] = useState<{ workspaceId: string; pageId: string | null } | null>(null);
  const selectionRef = useRef<typeof selection>(null);
  const [regionSelection, setRegionSelection] = useState<{ workspaceId: string; pageId: string; regionId: string } | null>(null);
  const regionSelectionRef = useRef<typeof regionSelection>(null);
  const clearRegionSelection = useCallback(() => {
    regionSelectionRef.current = null;
    setRegionSelection(null);
  }, []);
  const clearCanvasSelection = useCallback(() => {
    if (!regionSelectionRef.current) return;
    const focused = document.activeElement;
    if (focused instanceof HTMLElement && focused.closest('[data-composition-region], [data-region-handle]')) {
      focused.closest<HTMLElement>('[data-canvas-workspace]')?.focus({ preventScroll: true });
    }
    clearRegionSelection();
  }, [clearRegionSelection]);
  const selectedPageId = selection?.workspaceId === activeWorkspaceId && (selection.pageId === null || pageIds.includes(selection.pageId))
    ? selection.pageId : pageIds[0] ?? null;
  const selectedIdx = selectedPageId === null ? null : pageIds.indexOf(selectedPageId);
  const getSelectedPageId = useCallback((state: ProjectState) => {
    const current = selectionRef.current;
    const ids = getStoryboard(state).page_ids;
    if (current && current.workspaceId === getProjectSnapshot()?.workspace_id
        && (current.pageId === null || ids.includes(current.pageId))) return current.pageId;
    return ids[0] ?? null;
  }, [getProjectSnapshot]);
  const getMenuPageTarget = useCallback((target: Pick<PageImageMenuTarget, 'workspaceId' | 'pageId'>) => {
    const snapshot = getProjectSnapshot();
    if (!snapshot || snapshot.workspace_id !== activeWorkspaceId || snapshot.workspace_id !== target.workspaceId) return undefined;
    const index = getStoryboard(snapshot.state).page_ids.indexOf(target.pageId);
    if (index < 0) return undefined;
    return { snapshot, index, pageId: target.pageId };
  }, [activeWorkspaceId, getProjectSnapshot]);
  const selectPageId = useCallback((pageId: string | null) => {
    const snapshot = getProjectSnapshot();
    if (!snapshot || (pageId !== null && !getStoryboard(snapshot.state).page_ids.includes(pageId))) return;
    const next = { workspaceId: snapshot.workspace_id, pageId };
    selectionRef.current = next;
    setSelection(next);
    if (regionSelectionRef.current && (regionSelectionRef.current.pageId !== pageId
        || regionSelectionRef.current.workspaceId !== snapshot.workspace_id)) clearRegionSelection();
  }, [getProjectSnapshot, clearRegionSelection]);
  const getSelectedRegionId = useCallback((state: ProjectState) => {
    const current = regionSelectionRef.current;
    if (!current || current.workspaceId !== getProjectSnapshot()?.workspace_id || getSelectedPageId(state) !== current.pageId) return null;
    const composition = getPageComposition(state, current.pageId);
    return composition && compositionRegions(composition).some(region => region.id === current.regionId) ? current.regionId : null;
  }, [getProjectSnapshot, getSelectedPageId]);
  const selectRegionId = useCallback((pageId: string, regionId: string) => {
    const snapshot = getProjectSnapshot();
    if (!snapshot) return;
    const composition = getPageComposition(snapshot.state, pageId);
    if (!composition || !compositionRegions(composition).some(region => region.id === regionId)) return;
    selectPageId(pageId);
    const next = { workspaceId: snapshot.workspace_id, pageId, regionId };
    regionSelectionRef.current = next;
    setRegionSelection(next);
  }, [getProjectSnapshot, selectPageId]);
  const setSelectedIdx = useCallback((update: SetStateAction<number | null>) => {
    const snapshot = getProjectSnapshot();
    if (!snapshot) return;
    const ids = getStoryboard(snapshot.state).page_ids;
    const currentId = getSelectedPageId(snapshot.state);
    const previous = currentId === null ? null : ids.indexOf(currentId);
    const index = typeof update === 'function' ? update(previous) : update;
    if (index === null || ids[index]) selectPageId(index === null ? null : ids[index]);
  }, [getProjectSnapshot, getSelectedPageId, selectPageId]);

  const [showTrashModal, setShowTrashModal] = useState(false);
  const trashDialogRef = useRef<HTMLDivElement>(null);
  const trashCloseRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!showTrashModal) return;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    trashCloseRef.current?.focus({ preventScroll: true });
    const keyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented) {
        event.preventDefault(); event.stopPropagation(); setShowTrashModal(false);
      } else if (event.key === 'Tab') {
        const items = Array.from(trashDialogRef.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? []);
        const first = items[0], last = items[items.length - 1];
        if (first && (event.shiftKey ? document.activeElement === first : document.activeElement === last)) {
          event.preventDefault(); (event.shiftKey ? last : first).focus();
        }
      }
    };
    document.addEventListener('keydown', keyDown);
    return () => {
      document.removeEventListener('keydown', keyDown);
      if (previous?.isConnected) previous.focus({ preventScroll: true });
    };
  }, [showTrashModal]);
  const isLoaded = projectState !== null;
  const [systemFonts, setSystemFonts] = useState<string[]>([]);
  const [activeContentLanguage, setActiveContentLanguage] = useState(DEFAULT_PROJECT_LANGUAGE);
  
  // Theme
  const [isDark, setIsDark] = useState(() => window.matchMedia('(prefers-color-scheme: dark)').matches);

  // Sidebar States
  const [isLeftOpen, setIsLeftOpen] = useState(() => localStorage.getItem('isLeftOpen') !== 'false');
  const [isRightOpen, setIsRightOpen] = useState(() => localStorage.getItem('isRightOpen') !== 'false');

  useEffect(() => {
    localStorage.setItem('isLeftOpen', String(isLeftOpen));
  }, [isLeftOpen]);

  useEffect(() => {
    localStorage.setItem('isRightOpen', String(isRightOpen));
  }, [isRightOpen]);


  // Tabs
  const [activeTab, setActiveTab] = useState<'edit' | 'print'>('edit');
  const [rightWorkspace, setRightWorkspace] = useState<{ tool: CanvasTool | null; active: 'conversation' | 'tool' }>({
    tool: null, active: 'conversation',
  });
  const [conversationRequests, setConversationRequests] = useState<ConversationRequests>({
    workspaceId: activeWorkspaceId, composer: 0, manuscript: 0,
  });
  if (conversationRequests.workspaceId !== activeWorkspaceId) {
    setConversationRequests({ workspaceId: activeWorkspaceId, composer: 0, manuscript: 0 });
    setRightWorkspace({ tool: null, active: 'conversation' });
  }
  const [studioActivity, setStudioActivity] = useState<StudioActivity>('idle');
  const showConversation = useCallback(() => {
    setActiveTab('edit');
    setIsRightOpen(true);
    setRightWorkspace(previous => previous.active === 'conversation' ? previous : { ...previous, active: 'conversation' });
  }, []);
  const openConversation = useCallback((target: 'composer' | 'manuscript') => {
    showConversation();
    setConversationRequests(previous => ({ ...previous, [target]: previous[target] + 1 }));
  }, [showConversation]);
  const openIllustrationConversation = useCallback((pageId: string, regionId?: string) => {
    showConversation();
    setConversationRequests(previous => ({
      ...previous, redraw: { id: (previous.redraw?.id ?? 0) + 1, pageId, ...(regionId && { regionId }) },
    }));
  }, [showConversation]);
  const [electronicPdfProgress, setElectronicPdfProgress] = useState<ElectronicPdfProgress | null>(null);
  const [webPublicationProgress, setWebPublicationProgress] = useState<PublicationExportProgress | null>(null);
  const [isElectronicPdfExportOpen, setIsElectronicPdfExportOpen] = useState(false);
  const [isPublicationMetadataOpen, setIsPublicationMetadataOpen] = useState(false);
  const [isMissingMetadataPromptOpen, setIsMissingMetadataPromptOpen] = useState(false);
  const [isProjectConfigurationOpen, setIsProjectConfigurationOpen] = useState(false);
  const [isAiIntegrationOpen, setIsAiIntegrationOpen] = useState(false);
  const [canvasContextMenu, setCanvasContextMenu] = useEditorMenu<PageImageMenuTarget>();
  const canvasMenuIndex = canvasContextMenu ? pageIds.indexOf(canvasContextMenu.pageId) : -1;
  const canvasArtworkCurrent = !canvasContextMenu?.artwork || Boolean(projectState && activeWorkspaceId
    && resolveArtworkTarget({ workspace_id: activeWorkspaceId, state: projectState }, canvasContextMenu.artwork));
  const canvasMenuTarget = canvasContextMenu && canvasContextMenu.workspaceId === activeWorkspaceId && canvasArtworkCurrent && canvasMenuIndex >= 0
    ? { ...canvasContextMenu, index: canvasMenuIndex } : null;
  const pendingPublicationExportRef = useRef<(() => void) | null>(null);



  // Selected Image Metadata
  const [loadedImgMeta, setImgMeta] = useState<{ width: number; height: number; sizeMB: string; source: string } | null>(null);

  // Canvas & Viewport
  const containerRef = useRef<HTMLDivElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const textRef = useRef<HTMLDivElement>(null);
  const authorTextRef = useRef<HTMLDivElement>(null);
  const [canvasScale, setCanvasScale] = useState(1);
  const [xyBounds, setXyBounds] = useState({ minX: -500, maxX: 500, minY: -500, maxY: 500 });
  const [authorBounds, setAuthorBounds] = useState({ minX: -500, maxX: 500, minY: -500, maxY: 40 });
  const [extractedColors, setExtractedColors] = useState<string[]>([]);



  const contentLanguages = useMemo(
    () => projectState ? getProjectLanguageTags(projectState) : [DEFAULT_PROJECT_LANGUAGE],
    [projectState],
  );
  const defaultContentLanguage = projectState
    ? getDefaultProjectLanguage(projectState)
    : DEFAULT_PROJECT_LANGUAGE;
  const defaultScript = i18n.getFixedT(getPublicationLanguage(defaultContentLanguage))('editor.defaultScript');
  const resolvedContentLanguage = contentLanguages.includes(activeContentLanguage)
    ? activeContentLanguage
    : defaultContentLanguage;
  const activeProjectState = useMemo(
    () => projectState ? resolveProjectLanguageState(projectState, resolvedContentLanguage) : null,
    [projectState, resolvedContentLanguage],
  );
  const globalScript = activeProjectState?.global_script || '';
  const selectedComposition = useMemo(() => activeProjectState && selectedPageId
    ? getPageComposition(activeProjectState, selectedPageId) : undefined, [activeProjectState, selectedPageId]);
  const selectedRegionId = regionSelection && regionSelection.workspaceId === activeWorkspaceId && regionSelection.pageId === selectedPageId
    && selectedComposition && compositionRegions(selectedComposition).some(region => region.id === regionSelection.regionId)
    ? regionSelection.regionId : null;

  const updateActiveProjectState = useCallback((updates: Partial<ProjectState>) => {
    if (!activeWorkspaceId || !projectState || getProjectSnapshot()?.workspace_id !== activeWorkspaceId) return;
    const patch = routeProjectLanguageUpdates(projectState, resolvedContentLanguage, updates);
    const draft = { ...projectState, ...patch };
    updateProjectState(current => current === projectState
      ? patch : reconcileExternalProject(projectState, draft, current).state, { workspaceId: activeWorkspaceId });
  }, [activeWorkspaceId, getProjectSnapshot, projectState, resolvedContentLanguage, updateProjectState]);

  const setGlobalScript = useCallback((script: string, expectedScript?: string): boolean => {
    const snapshot = getProjectSnapshot();
    if (!snapshot || snapshot.workspace_id !== activeWorkspaceId) return false;
    const patch = updateProjectLanguageScript(snapshot.state, resolvedContentLanguage, script, expectedScript);
    if (!patch) return false;
    updateProjectState(patch, { workspaceId: snapshot.workspace_id, expectedLastModified: snapshot.state.last_modified });
    return true;
  }, [activeWorkspaceId, getProjectSnapshot, resolvedContentLanguage, updateProjectState]);

  const handleAddContentLanguage = useCallback((language: string, seed?: ProjectLanguageSeed) => {
    if (!activeWorkspaceId) return;
    updateProjectState(current => {
      const inheritsTitle = !seed && hasPlannedPages(current) && getFrontMatterPageCount(current) === 2;
      return addProjectLanguage(current, language, inheritsTitle ? { script: '[Cover]\n\n[Title]\n' } : seed);
    }, { workspaceId: activeWorkspaceId });
    setActiveContentLanguage(language);
  }, [activeWorkspaceId, updateProjectState]);

  const handleRemoveContentLanguage = useCallback((language: string) => {
    if (!activeWorkspaceId || contentLanguages.length <= 1) return;
    const remaining = contentLanguages.filter(tag => tag !== language);
    updateProjectState(current => removeProjectLanguage(current, language), { workspaceId: activeWorkspaceId });
    setActiveContentLanguage(remaining[0] || defaultContentLanguage);
  }, [activeWorkspaceId, contentLanguages, defaultContentLanguage, updateProjectState]);

  const handleRenameContentLanguage = useCallback((source: string, target: string, expectedLastModified: string) => {
    if (!activeWorkspaceId || getProjectSnapshot()?.workspace_id !== activeWorkspaceId) throw new Error('PROJECT_CHANGED');
    updateProjectState(current => {
      const patch = renameProjectLanguage(current, source, target);
      if (!patch) throw new Error('STALE_PROJECT_STATE');
      return patch;
    }, { workspaceId: activeWorkspaceId, expectedLastModified });
    setActiveContentLanguage(target);
  }, [activeWorkspaceId, getProjectSnapshot, updateProjectState]);

  const studio = useStudioBridge({
    workspaceId: activeWorkspaceId,
    assets,
    language: resolvedContentLanguage,
    systemFonts,
    getProjectSnapshot,
    getSelectedPageId,
    getSelectedRegionId,
    selectPageId,
    selectRegionId,
    updateProjectState,
    prepareGeneration,
  });

  useEffect(() => {
    const root = window.document.documentElement;
    if (isDark) {
      root.classList.add('dark');
    } else {
      root.classList.remove('dark');
    }
  }, [isDark]);

  useEffect(() => {
    invoke<string[]>('get_system_fonts').then(fonts => {
      setSystemFonts(fonts);
    }).catch(e => logger.error("Failed to fetch system fonts", e));
  }, []);

  useEffect(() => {
    waitForProjectFonts(projectState).catch(e => logger.warn("Failed to preload project fonts", e));
  }, [projectState]);

  const initializedWorkspace = useRef<string | null>(null);
  useEffect(() => {
    const snapshot = getProjectSnapshot();
    if (!snapshot || snapshot.workspace_id !== activeWorkspaceId || initializedWorkspace.current === activeWorkspaceId) return;
    initializedWorkspace.current = activeWorkspaceId;
    const state = snapshot.state;
    const language = getDefaultProjectLanguage(state);
    setActiveContentLanguage(language);
    const canSeedSample = !state.canvas_size_fixed || APP_LANGUAGES.some(locale => locale === language);
    if (canSeedSample && !getProjectLanguage(state, language).script && state.visible_images.length === 0 && !state.storyboard?.source) {
      updateProjectState(current => updateProjectLanguage(current, language, { script: defaultScript }), { workspaceId: activeWorkspaceId });
    }
  }, [activeWorkspaceId, defaultScript, getProjectSnapshot, updateProjectState]);

  useEffect(() => {
    const snapshot = getProjectSnapshot();
    if (!snapshot || snapshot.workspace_id !== activeWorkspaceId) return;
    const state = snapshot.state;
    const first = state.visible_images[0];
    if (first && !first.startsWith('blank://') && canAutoSizeCanvas(state)) {
      return loadPreviewImage(workspaceImageUrl(first), image => {
        if (getProjectSnapshot()?.workspace_id !== activeWorkspaceId || image.naturalWidth <= 0 || image.naturalHeight <= 0) return;
        updateProjectState(current => current.visible_images[0] === first
          && canAutoSizeCanvas(current)
          ? { canvas_width: image.naturalWidth, canvas_height: image.naturalHeight } : {}, { workspaceId: activeWorkspaceId });
      });
    }
  }, [activeWorkspaceId, getProjectSnapshot, updateProjectState, workspaceImageUrl]);

  const selectedPageImageUrl = selectedIdx === null ? null : images[selectedIdx] || null;
  const selectedImageRegion = selectedComposition?.image_regions.find(region => region.id === selectedRegionId);
  const selectedImageUrl = selectedImageRegion
    ? selectedImageRegion.source ? workspaceImageUrl(selectedImageRegion.source) : null
    : selectedPageImageUrl;
  const imgMeta = loadedImgMeta?.source === selectedImageUrl ? loadedImgMeta : null;
  useEffect(() => {
    setImgMeta(null);
    if (!selectedImageUrl || selectedImageUrl.startsWith('blank://')) return;
    const controller = new AbortController();
    let sizeMB = '';
    const cancelImage = loadPreviewImage(selectedImageUrl, image => {
      setImgMeta({ width: image.naturalWidth, height: image.naturalHeight, sizeMB, source: selectedImageUrl });
    });
    void fetch(selectedImageUrl, { method: 'HEAD', signal: controller.signal })
      .then(response => {
        if (controller.signal.aborted) return;
        const bytes = Number(response.headers.get('content-length'));
        sizeMB = bytes > 0 ? `${(bytes / (1024 * 1024)).toFixed(2)} MB` : '';
        setImgMeta(current => current?.source === selectedImageUrl ? { ...current, sizeMB } : current);
      }).catch(() => {});
    return () => { controller.abort(); cancelImage(); };
  }, [selectedImageUrl]);

  useEffect(() => {
    setExtractedColors([]);
    if (!selectedImageUrl || selectedImageUrl.startsWith('blank://')) return;
    return loadPreviewImage(selectedImageUrl, image => {
      try {
        const palette = getPaletteSync(image, { colorCount: 8 });
        if (palette) setExtractedColors([...new Set(palette.map(color => color.hex()))]);
      } catch {
        setExtractedColors([]);
      }
    });
  }, [selectedImageUrl]);

  const parsedStory = useMemo(() => parseStoryScript(globalScript), [globalScript]);
  const parsedAuthor = parsedStory.author;
  const storyPages = useMemo(() => {
    if (!activeProjectState) return [];
    return buildStoryPages(activeProjectState, images, workspaceImageUrl);
  }, [activeProjectState, images, workspaceImageUrl]);
  const getPageMenuInfo = useCallback((index: number): PageImageMenuInfo => {
    if (!projectState || !activeWorkspaceId || !pageIds[index]) return { hasArtwork: false, canCopyPage: false, canSetBlank: false,
      canDelete: false, canMoveToTop: false, canMoveToBottom: false };
    const hasArtwork = pageHasArtwork(projectState, index);
    const artwork = captureUnambiguousArtworkTarget({ workspace_id: activeWorkspaceId, state: projectState }, pageIds[index]);
    const range = getPageMoveRange(projectState);
    const canMove = canMovePage(projectState, index);
    return {
      hasArtwork,
      canCopyPage: hasArtwork || Boolean(storyPages[index]?.textLayers.some(layer => layer.text.trim())),
      canSetBlank: canSetStoryPageBlank(projectState, index),
      canDelete: canDeletePage(projectState, index),
      canMoveToTop: canMove && index > range.first,
      canMoveToBottom: canMove && index < range.last,
      artwork,
    };
  }, [activeWorkspaceId, pageIds, projectState, storyPages]);

  const selectedPage = selectedIdx !== null ? storyPages[selectedIdx] : undefined;
  const textRegionRects = useStoryRegionRects(selectedPage);
  const composed = Boolean(selectedPage?.imageLayers);
  const storyPlaceholders = useMemo(() => {
    const result: Record<number, StudioBlankPageProps> = {};
    if (!projectState) return result;
    const scenes = projectState.storyboard?.scenes;
    for (const page of storyPages) {
      if (!isStoryDraftPlaceholder(page.image.source, page.role)) continue;
      const label = isBackCoverPage(projectState, page.index) ? t('studio.backCover') : page.role === 'cover' ? t('studio.cover') : page.role === 'title' ? t('studio.titlePage')
        : t('studio.page', { number: page.index - Number(parsedStory.hasTitle) });
      result[page.index] = { label, text: isPageTextHidden(projectState, page.index) ? '' : parsedStory.pageText.get(page.index) || '',
        scene: scenes?.[pageIds[page.index]] || '' };
    }
    return result;
  }, [pageIds, parsedStory, projectState, storyPages, t]);
  const selectedPlaceholder = selectedIdx === null ? undefined : storyPlaceholders[selectedIdx];
  if (!images.length && rightWorkspace.tool) setRightWorkspace({ tool: null, active: 'conversation' });
  const canvasTool = images.length ? rightWorkspace.tool : null;
  const canvasToolActive = canvasTool !== null && rightWorkspace.active === 'tool';
  const activeCanvasTool = isRightOpen && canvasToolActive ? canvasTool : null;
  const regionSelectionCanClear = composed || canvasToolActive && canvasTool === 'layout';
  const previewTextLayout = Boolean(selectedPlaceholder && !composed && activeCanvasTool === 'text');
  const currentText = selectedPage?.textLayers.find(layer => layer.id === 'main' || layer.slot === 1)?.text || '';

  const editRegions = (edits: PageRegionEdit[], expectedText?: { regionId: string; text: string }): boolean => {
    const snapshot = getProjectSnapshot();
    if (!snapshot || snapshot.workspace_id !== activeWorkspaceId || !selectedPageId || getSelectedPageId(snapshot.state) !== selectedPageId) return false;
    const state = snapshot.state;
    if (expectedText) {
      const region = getPageComposition(state, selectedPageId, resolvedContentLanguage)?.text_regions.find(item => item.id === expectedText.regionId);
      if (!region || getPageRegionText(state, selectedPageId, region, resolvedContentLanguage) !== expectedText.text) return false;
    }
    try {
      const updated = updateProjectState(applyPageRegionEdits(state, selectedPageId, resolvedContentLanguage, edits), {
        workspaceId: snapshot.workspace_id, expectedLastModified: state.last_modified,
      });
      if (!updated) return false;
      if (edits.some(edit => edit.action === 'remove' && edit.id === selectedRegionId)) clearRegionSelection();
      return true;
    } catch (error) {
      alert(localizeAppError(error));
      return false;
    }
  };
  const chooseLayout = (preset: PageLayoutPreset): boolean => {
    const snapshot = getProjectSnapshot();
    if (!snapshot || snapshot.workspace_id !== activeWorkspaceId || !selectedPageId || getSelectedPageId(snapshot.state) !== selectedPageId) return false;
    try {
      const selectedId = getSelectedRegionId(snapshot.state);
      const composition = getPageComposition(snapshot.state, selectedPageId, resolvedContentLanguage);
      const keepImageRegionId = preset === 'single' ? selectedFullPageArtwork(composition, selectedId) : undefined;
      const updated = updateProjectState(setPageLayout(snapshot.state, selectedPageId, preset, keepImageRegionId), {
        workspaceId: snapshot.workspace_id, expectedLastModified: snapshot.state.last_modified,
      });
      if (updated && regionSelectionRef.current && !getSelectedRegionId(updated)) clearCanvasSelection();
      return Boolean(updated);
    } catch (error) {
      alert(localizeAppError(error));
      return false;
    }
  };
  const selectCanvasRegion = (region: CompositionRegion) => {
    if (!selectedPageId) return;
    selectRegionId(selectedPageId, region.id);
    if (activeCanvasTool && activeCanvasTool !== 'layout' && activeCanvasTool !== region.kind) {
      setRightWorkspace({ tool: region.kind, active: 'tool' });
    }
  };
  const openRegionTool = (region: CompositionRegion) => {
    if (!selectedPageId || (!composed && !chooseLayout('free'))) return;
    selectRegionId(selectedPageId, region.id);
    setIsRightOpen(true);
    setRightWorkspace({ tool: region.kind, active: 'tool' });
  };
  const closeCanvasTool = () => {
    setRightWorkspace({ tool: null, active: 'conversation' });
    if (canvasTool === 'layout' || !composed) clearCanvasSelection();
  };
  const openCanvasTool = (tool: CanvasTool) => {
    if (!selectedPageId) return;
    if (activeCanvasTool === tool) {
      closeCanvasTool();
      return;
    }
    const regions = selectedComposition ? compositionRegions(selectedComposition) : [];
    const nextRegionId = regionForCanvasTool(tool, composed, regions, selectedRegionId);
    if (nextRegionId === null) clearRegionSelection();
    else if (nextRegionId !== selectedRegionId) selectRegionId(selectedPageId, nextRegionId);
    setIsRightOpen(true);
    setRightWorkspace({ tool, active: 'tool' });
  };
  const setCurrentPageTextVisible = (visible: boolean) => {
    const snapshot = getProjectSnapshot();
    if (!snapshot || snapshot.workspace_id !== activeWorkspaceId || !selectedPageId || getSelectedPageId(snapshot.state) !== selectedPageId) return;
    const index = getStoryboard(snapshot.state).page_ids.indexOf(selectedPageId);
    if (index < 0 || isPageTextHidden(snapshot.state, index) === !visible) return;
    updateProjectState({ page_settings: setPageTextHidden(snapshot.state.page_settings, index, !visible) }, {
      workspaceId: snapshot.workspace_id, expectedLastModified: snapshot.state.last_modified,
    });
  };
  const addRegion = (kind: PageRegionKind) => {
    if (!selectedPageId || !selectedComposition) return;
    const id = newPageRegionId(kind);
    const count = kind === 'image' ? selectedComposition.image_regions.length : selectedComposition.text_regions.length;
    const rect = kind === 'image' ? { x: .12 + (count % 4) * .08, y: .12 + (count % 3) * .08, width: .48, height: .46 }
      : { x: .08 + (count % 3) * .12, y: .48 + (count % 3) * .08, width: .6, height: .25 };
    if (editRegions([{ id, kind, action: 'create', rect }])) selectRegionId(selectedPageId, id);
  };
  const commitRegionRect = (region: CompositionRegion, rect: RegionRect) => {
    const snapshot = getProjectSnapshot();
    if (!snapshot || !selectedPageId || snapshot.workspace_id !== activeWorkspaceId || getSelectedPageId(snapshot.state) !== selectedPageId) return;
    const currentComposition = getPageComposition(snapshot.state, selectedPageId, resolvedContentLanguage);
    const current = currentComposition && compositionRegions(currentComposition).find(item => item.id === region.id);
    if (!current || current.kind !== region.kind || !sameRegionRect(current.rect, region.rect)
        || current.kind === 'text' && region.kind === 'text' && current.auto_height !== region.auto_height
        || getSelectedRegionId(snapshot.state) !== region.id) return;
    const local = region.kind === 'text' && getProjectLanguage(snapshot.state, resolvedContentLanguage).region_text_overrides?.[regionTextKey(selectedPageId, region.id)]?.rect;
    editRegions([{ id: region.id, kind: region.kind, action: 'update', ...(local ? { language_rect: rect } : { rect }) }]);
  };
  const askAiRegion = (region: CompositionRegion) => {
    if (!selectedPageId || !isAiAvailable) return;
    selectRegionId(selectedPageId, region.id);
    openIllustrationConversation(selectedPageId, region.id);
  };

  useEffect(() => {
    if (activeTab !== 'edit' || !regionSelectionCanClear) return;
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || !regionSelectionRef.current || shortcutsOpen || showTrashModal
          || !canClearRegionSelectionOnEscape(event, readShortcutDispatchContext(event), Boolean(menus?.hasActive()))) return;
      event.preventDefault();
      clearCanvasSelection();
    };
    window.addEventListener('keydown', escape);
    return () => window.removeEventListener('keydown', escape);
  }, [activeTab, clearCanvasSelection, menus, regionSelectionCanClear, shortcutsOpen, showTrashModal]);

  // Measure viewport and compute canvas scale
  const canvasW = projectState?.canvas_width || DEFAULT_CANVAS_SIZE;
  const canvasH = projectState?.canvas_height || DEFAULT_CANVAS_SIZE;
  
  useEffect(() => {
    const measure = () => {
      if (!viewportRef.current) return;
      const style = getComputedStyle(viewportRef.current);
      const padL = parseFloat(style.paddingLeft) || 0;
      const padR = parseFloat(style.paddingRight) || 0;
      const padT = parseFloat(style.paddingTop) || 0;
      const padB = parseFloat(style.paddingBottom) || 0;
      const availW = viewportRef.current.clientWidth - padL - padR;
      const availH = viewportRef.current.clientHeight - padT - padB;
      if (availW > 0 && availH > 0) setCanvasScale(Math.min(availW / canvasW, availH / canvasH));
    };
    measure();
    const ro = new ResizeObserver(measure);
    if (viewportRef.current) ro.observe(viewportRef.current);
    return () => ro.disconnect();
  }, [canvasW, canvasH]);

  // Measure each rendered text layer independently in unscaled canvas coordinates.
  useEffect(() => {
    if (selectedIdx === null || (!textRef.current && !authorTextRef.current)) return;
    const boundsFor = (element: HTMLDivElement) => {
      const horizontalOffset = Math.max(0, (canvasW - element.scrollWidth) / 2);
      return {
        minX: -Math.floor(horizontalOffset),
        maxX: Math.floor(horizontalOffset),
        minY: Math.min(40, Math.floor(-(canvasH - 40 - element.scrollHeight))),
        maxY: 40,
      };
    };
    const measureBounds = () => {
      if (textRef.current) setXyBounds(boundsFor(textRef.current));
      if (authorTextRef.current) setAuthorBounds(boundsFor(authorTextRef.current));
    };

    measureBounds();
    const ro = new ResizeObserver(measureBounds);
    if (textRef.current) ro.observe(textRef.current);
    if (authorTextRef.current) ro.observe(authorTextRef.current);
    return () => ro.disconnect();
  }, [selectedIdx, currentText, parsedAuthor, canvasW, canvasH, previewTextLayout, activeProjectState?.cover_text_settings?.font_size, activeProjectState?.inner_text_settings?.font_size, activeProjectState?.author_text_settings?.font_size]);


  const warnAboutFrontMatter = useCallback(() => alert(t('studio.frontMatterFixed', {
    defaultValue: 'The cover and title page stay before the story. You can edit their text or replace their artwork.',
  })), [t]);

  const movePageById = useCallback((movingId: string, targetId: string) => {
    const snapshot = getProjectSnapshot();
    if (!snapshot) return;
    const state = snapshot.state;
    const ids = getStoryboard(state).page_ids;
    const from = ids.indexOf(movingId);
    const to = ids.indexOf(targetId);
    if (from < 0 || to < 0 || from === to) return;
    if (!canMovePage(state, from)) { alert(t('sidebar.fixedPageOrder')); return; }
    updateProjectState(movePage(state, from, to), { workspaceId: snapshot.workspace_id, expectedLastModified: state.last_modified });
  }, [getProjectSnapshot, updateProjectState, t]);

  const handleDragEnd = useCallback((event: DragEndEvent) => {
    if (event.over && event.active.id !== event.over.id) movePageById(String(event.active.id), String(event.over.id));
  }, [movePageById]);

  const handleMoveToTop = useCallback((target: PageImageMenuTarget) => {
    const current = getMenuPageTarget(target);
    if (!current || !canMovePage(current.snapshot.state, current.index)) return;
    const first = getPageMoveRange(current.snapshot.state).first;
    movePageById(target.pageId, getStoryboard(current.snapshot.state).page_ids[first]);
  }, [getMenuPageTarget, movePageById]);

  const handleMoveToBottom = useCallback((target: PageImageMenuTarget) => {
    const current = getMenuPageTarget(target);
    if (!current || !canMovePage(current.snapshot.state, current.index)) return;
    const last = getPageMoveRange(current.snapshot.state).last;
    movePageById(target.pageId, getStoryboard(current.snapshot.state).page_ids[last]);
  }, [getMenuPageTarget, movePageById]);

  const performElectronicPdfExport = useCallback(async (
    electronicPdfSettings: ElectronicPdfSettings,
    secrets: ElectronicPdfExportSecrets,
  ) => {
    if (!activeProjectState || electronicPdfProgress || webPublicationProgress) return;

    const exportState: ProjectState = {
      ...activeProjectState,
      electronic_pdf_settings: electronicPdfSettings,
    };

    if (getElectronicStoryPageCount(exportState) === 0) {
      alert(t('export.noPages'));
      return;
    }

    try {
      const filePath = await save({
        filters: [{ name: t('common.pdfDocument'), extensions: ['pdf'] }],
        defaultPath: `${getDefaultExportFilename(exportState, t('export.electronicSuffix'))}.pdf`,
      });
      if (!filePath) return;
      if (getProjectSnapshot()?.workspace_id !== assets.workspaceId) throw new Error('PROJECT_WORKSPACE_CHANGED');

      setElectronicPdfProgress({ current: 0, total: getElectronicPdfPageCount(exportState) });
      await waitForProjectFonts(exportState);
      const pdfBytes = await generateElectronicPdf(exportState, workspaceImageUrl, setElectronicPdfProgress);
      await writeElectronicPdf(filePath, pdfBytes, electronicPdfSettings, secrets);
      alert(t('export.electronicSuccess', { path: filePath }));
    } catch (error) {
      logger.error('Electronic PDF export failed', error);
      alert(t('export.electronicFailure', { error: localizeAppError(error) }));
    } finally {
      setElectronicPdfProgress(null);
    }
  }, [activeProjectState, assets.workspaceId, electronicPdfProgress, getProjectSnapshot, t, webPublicationProgress, workspaceImageUrl]);

  const requestPublicationExport = useCallback((exportAction: () => void) => {
    if (!activeProjectState) return;
    if (!hasPublicationMetadata(activeProjectState.publication_metadata)) {
      pendingPublicationExportRef.current = exportAction;
      setIsMissingMetadataPromptOpen(true);
      return;
    }
    exportAction();
  }, [activeProjectState]);

  const handleExportElectronicPdf = useCallback(() => {
    if (electronicPdfProgress || webPublicationProgress) return;
    requestPublicationExport(() => setIsElectronicPdfExportOpen(true));
  }, [electronicPdfProgress, requestPublicationExport, webPublicationProgress]);

  const handleExportWebPublication = useCallback(() => {
    if (!projectState || isElectronicPdfExportOpen || electronicPdfProgress || webPublicationProgress) return;
    requestPublicationExport(() => {
      void (async () => {
        const exportState = projectState;
        const pageCount = getWebPublicationPageCount(exportState);
        if (pageCount === 0) {
          alert(t('export.noPages'));
          return;
        }

        try {
          const filePath = await save({
            filters: [{ name: t('common.publicationPackage'), extensions: ['scpub'] }],
            defaultPath: `${getDefaultExportFilename(
              resolveProjectLanguageState(exportState, getDefaultProjectLanguage(exportState)),
              t('export.webPublicationSuffix'),
            )}.scpub`,
          });
          if (!filePath) return;
          if (getProjectSnapshot()?.workspace_id !== assets.workspaceId) throw new Error('PROJECT_WORKSPACE_CHANGED');

          setWebPublicationProgress({ current: 0, total: pageCount });
          await waitForProjectFonts(exportState);
          const result = await exportWebPublication({
            projectState: exportState,
            imageSources: images,
            resolveImageSource: workspaceImageUrl,
            targetPath: filePath,
            onProgress: setWebPublicationProgress,
          });
          alert(t('export.webPublicationSuccess', { path: result.path }));
        } catch (error) {
          logger.error('Web publication export failed', error);
          alert(t('export.webPublicationFailure', { error: localizeAppError(error) }));
        } finally {
          setWebPublicationProgress(null);
        }
      })();
    });
  }, [assets.workspaceId, electronicPdfProgress, getProjectSnapshot, images, isElectronicPdfExportOpen, projectState, requestPublicationExport, t, webPublicationProgress, workspaceImageUrl]);

  const getMenuStoryPage = useCallback((request: PageImageMenuTarget) => {
    const target = getMenuPageTarget(request);
    if (!target) return undefined;
    const { snapshot } = target;
    const state = resolveProjectLanguageState(snapshot.state, resolvedContentLanguage);
    return { ...target, state, page: buildStoryPages(state, state.visible_images.map(workspaceImageUrl), workspaceImageUrl)[target.index] };
  }, [getMenuPageTarget, resolvedContentLanguage, workspaceImageUrl]);

  const handleExportImage = useCallback(async (request: PageImageMenuTarget) => {
    const target = getMenuStoryPage(request);
    if (!target) return;
    let canvas: HTMLCanvasElement | undefined;
    try {
      const filePath = await save({
        filters: [{ name: t('common.imageFile'), extensions: ['png'] }],
        defaultPath: `page_${target.index + 1}.png`,
      });
      if (!filePath) return;
      const current = getProjectSnapshot();
      if (current?.workspace_id !== target.snapshot.workspace_id || current.state.last_modified !== target.snapshot.state.last_modified) throw new Error('STALE_PROJECT_STATE');
      await waitForProjectFonts(target.state);
      canvas = await renderStoryPageToCanvas(target.page, undefined, undefined, true);
      const blob = await new Promise<Blob | null>(resolve => canvas!.toBlob(resolve, 'image/png'));
      if (!blob) throw new Error(t('errors.canvasUnavailable'));
      if (getProjectSnapshot()?.workspace_id !== target.snapshot.workspace_id) throw new Error('PROJECT_WORKSPACE_CHANGED');
      await writeFile(filePath, new Uint8Array(await blob.arrayBuffer()));
    } catch (error) {
      logger.error('Image export failed', error);
      alert(t('export.imageFailure', { error: localizeAppError(error) }));
    } finally {
      if (canvas) canvas.width = canvas.height = 0;
    }
  }, [getMenuStoryPage, getProjectSnapshot, t]);

  const handleExportArtwork = useCallback(async (target: ArtworkTarget) => {
    const source = target.source;
    if (!source || !resolveArtworkTarget(getProjectSnapshot(), target)) return;
    try {
      const extension = source.split('.').pop()?.toLowerCase() || 'png';
      const filePath = await save({ filters: [{ name: t('common.imageFile'), extensions: [extension] }], defaultPath: source });
      if (!filePath) return;
      if (!resolveArtworkTarget(getProjectSnapshot(), target)) throw new Error('STALE_PROJECT_STATE');
      const response = await fetch(workspaceImageUrl(source));
      if (!response.ok) throw new Error('IMAGE_IMPORT_READ_FAILED');
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (!resolveArtworkTarget(getProjectSnapshot(), target)) throw new Error('STALE_PROJECT_STATE');
      await writeFile(filePath, bytes);
    } catch (error) {
      logger.error('Artwork export failed', error);
      alert(t('export.imageFailure', { error: localizeAppError(error) }));
    }
  }, [getProjectSnapshot, t, workspaceImageUrl]);

  const copyCanvasPng = useCallback(async (workspaceId: string, canvas: HTMLCanvasElement, verify: () => void) => {
    const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/png'));
    if (!blob) throw new Error('IMAGE_COPY_FAILED');
    const bytes = new Uint8Array(await blob.arrayBuffer());
    verify();
    await invoke('copy_rendered_page_to_clipboard', bytes, { headers: { 'X-Storybook-Workspace': workspaceId } });
  }, []);

  const copyOriginal = useCallback(async (workspaceId: string, filename: string, verify: () => void, fromTrash = false) => {
    verify();
    try {
      await invoke('copy_project_artwork_to_clipboard', { workspaceId, filename, fromTrash });
      return;
    } catch (error) {
      // AVIF is readable in older projects through WebKit, though not a native import format.
      if (!/\.avif$/i.test(filename) || !String(error).includes('IMAGE_IMPORT_UNSUPPORTED')) throw error;
    }
    const image = await loadImage(workspaceImageUrl(filename));
    verify();
    if (image.naturalWidth > 16384 || image.naturalHeight > 16384 || image.naturalWidth * image.naturalHeight > 64_000_000) {
      throw new Error('IMAGE_IMPORT_DIMENSIONS');
    }
    const canvas = document.createElement('canvas');
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    try {
      const context = canvas.getContext('2d');
      if (!context) throw new Error('IMAGE_COPY_FAILED');
      context.drawImage(image, 0, 0);
      await copyCanvasPng(workspaceId, canvas, verify);
    } finally { canvas.width = canvas.height = 0; }
  }, [copyCanvasPng, workspaceImageUrl]);

  const handleCopyToClipboard = useCallback((request: PageImageMenuTarget) => {
    const target = getMenuStoryPage(request);
    if (!target) { reportCopyError('PAGE_NOT_FOUND'); return; }
    const verify = () => {
      if (getMenuPageTarget(request)?.snapshot.state.last_modified !== target.snapshot.state.last_modified) throw new Error('STALE_PROJECT_STATE');
    };
    void copyArtworkTransfer('page', async () => {
      verify();
      await waitForProjectFonts(target.state);
      // Explicit page previews are bounded; original-art copying keeps the source pixels.
      const canvas = await renderStoryPageToCanvas(target.page, 3500, undefined, true);
      try { await copyCanvasPng(target.snapshot.workspace_id, canvas, verify); }
      finally { canvas.width = canvas.height = 0; }
    });
  }, [copyArtworkTransfer, copyCanvasPng, getMenuPageTarget, getMenuStoryPage, reportCopyError]);

  const handleCopyArtwork = useCallback((target: ArtworkTarget) => {
    const source = target.source;
    if (!source) { reportCopyError('IMAGE_COPY_EMPTY_ARTWORK'); return; }
    void copyArtworkTransfer('artwork', () => copyOriginal(target.workspaceId, source, () => {
      if (!resolveArtworkTarget(getProjectSnapshot(), target)) throw new Error('STALE_PROJECT_STATE');
    }), source);
  }, [copyArtworkTransfer, copyOriginal, getProjectSnapshot, reportCopyError]);

  const handleDelete = useCallback((target: PageImageMenuTarget, mode: PageDeletionMode) => {
    const current = getMenuPageTarget(target);
    if (!current) return;
    const { snapshot, index, pageId } = current;
    if (!canDeletePage(snapshot.state, index)) {
      warnAboutFrontMatter();
      return;
    }
    const selected = getSelectedPageId(snapshot.state) === pageId;
    const updated = updateProjectState(deletePage(snapshot.state, index, mode), {
      workspaceId: snapshot.workspace_id, expectedLastModified: snapshot.state.last_modified,
    });
    if (selected && updated) {
      const remaining = getStoryboard(updated).page_ids;
      selectPageId(remaining[Math.min(index, remaining.length - 1)] ?? null);
    }
  }, [getMenuPageTarget, getSelectedPageId, selectPageId, updateProjectState, warnAboutFrontMatter]);

  const handleOpenTrash = () => setShowTrashModal(true);

  const handleCopyTrash = (filename: string) => {
    const snapshot = getProjectSnapshot();
    if (!snapshot || snapshot.workspace_id !== activeWorkspaceId || !snapshot.state.trashed_images.includes(filename)) return;
    void copyArtworkTransfer('trash', () => copyOriginal(snapshot.workspace_id, filename, () => {
      const current = getProjectSnapshot();
      if (current?.workspace_id !== snapshot.workspace_id || !current.state.trashed_images.includes(filename)) throw new Error('STALE_PROJECT_STATE');
    }, true), filename);
  };

  const getLocalImageImportAnchor = useCallback((mode: ImageImportMode): ImageImportAnchor | undefined => {
    const snapshot = getProjectSnapshot();
    if (!snapshot || snapshot.workspace_id !== activeWorkspaceId) return undefined;
    const pageId = getSelectedPageId(snapshot.state);
    if (mode === 'new-pages') return { pageId };
    const target = pageId && captureUnambiguousArtworkTarget(snapshot, pageId, getSelectedRegionId(snapshot.state) ?? undefined);
    return target ? { pageId: target.pageId, regionId: target.regionId, source: target.source } : undefined;
  }, [activeWorkspaceId, getProjectSnapshot, getSelectedPageId, getSelectedRegionId]);

  const getImageDropRoute = useCallback((element: Element | null): ImageDropRoute | undefined => {
    const snapshot = getProjectSnapshot();
    if (!snapshot || snapshot.workspace_id !== activeWorkspaceId) return;
    const pageId = getSelectedPageId(snapshot.state);
    if (element?.closest('[data-page-sidebar]')) {
      const hovered = element.closest<HTMLElement>('[data-page-thumbnail-id]')?.dataset.pageThumbnailId;
      return { mode: 'new-pages', anchor: { pageId: hovered && getStoryboard(snapshot.state).page_ids.includes(hovered) ? hovered : pageId } };
    }
    const onInspector = Boolean(element?.closest('[data-canvas-inspector="image"]'));
    if (!onInspector && !element?.closest('[data-canvas-viewport]')) return;
    if (!pageId) return { error: 'IMAGE_IMPORT_PAGE_REQUIRED' };
    const preferred = onInspector ? getSelectedRegionId(snapshot.state) ?? undefined
      : element?.closest<HTMLElement>('[data-composition-region][data-region-kind="image"]')?.dataset.compositionRegion
        ?? element?.closest<HTMLElement>('[data-resize-region]')?.dataset.resizeRegion
        ?? element?.closest<HTMLElement>('[data-image-region]')?.dataset.imageRegion;
    const target = captureUnambiguousArtworkTarget(snapshot, pageId, preferred);
    return target ? { mode: 'artwork', anchor: { pageId: target.pageId, regionId: target.regionId, source: target.source } }
      : { error: 'IMAGE_IMPORT_ARTWORK_TARGET_REQUIRED' };
  }, [activeWorkspaceId, getProjectSnapshot, getSelectedPageId, getSelectedRegionId]);

  const handleImportedImages = useCallback((imported: ImportedImage[], anchor: ImageImportAnchor, mode: ImageImportMode) => {
    const snapshot = getProjectSnapshot();
    if (!snapshot) return { added: 0, duplicates: 0, trashed: 0 };
    const state = snapshot.state;
    const plan = planAnchoredImageImport(state, imported, anchor, mode);
    if (plan.added > 0) {
      const updated = updateProjectState(plan.updates, { workspaceId: snapshot.workspace_id, expectedLastModified: state.last_modified });
      if (updated && plan.selectedIndex !== null) {
        const pageId = getStoryboard(updated).page_ids[plan.selectedIndex];
        if (mode === 'new-pages') selectPageId(pageId);
        else if (anchor.regionId && getSelectedPageId(updated) === pageId) selectRegionId(pageId, anchor.regionId);
      }
    }
    return { added: plan.added, duplicates: plan.duplicates, trashed: plan.trashed };
  }, [getProjectSnapshot, getSelectedPageId, selectPageId, selectRegionId, updateProjectState]);

  const localImportEnabled = isLoaded && activeTab === 'edit' && !isSaving && !showTrashModal
    && !isAiIntegrationOpen && !isElectronicPdfExportOpen && !isPublicationMetadataOpen && !isMissingMetadataPromptOpen
    && !isProjectConfigurationOpen && !shortcutsOpen;
  const readClipboardImage = useCallback((workspaceId: string) => readArtworkTransfer(() => invoke<ImageImportResult>('import_clipboard_image', { workspaceId })), [readArtworkTransfer]);
  const localImport = useLocalImageImport({
    workspaceId: activeWorkspaceId,
    enabled: localImportEnabled,
    dialogTitle: t('imageImport.chooseFiles'),
    getAnchor: getLocalImageImportAnchor,
    getDropRoute: getImageDropRoute,
    readClipboard: readClipboardImage,
    onImported: handleImportedImages,
  });
  const { pasteImage: pasteLocalImage, chooseFiles: chooseLocalFiles, reportError: reportImportError } = localImport;
  const handlePasteArtwork = useCallback((target: ArtworkTarget) => {
    if (!resolveArtworkTarget(getProjectSnapshot(), target)) { reportImportError('STALE_PROJECT_STATE'); return; }
    void pasteLocalImage('artwork', { pageId: target.pageId, regionId: target.regionId, source: target.source });
  }, [getProjectSnapshot, pasteLocalImage, reportImportError]);
  const handleImportArtwork = (target: ArtworkTarget) => {
    if (!resolveArtworkTarget(getProjectSnapshot(), target)) { reportImportError('STALE_PROJECT_STATE'); return; }
    void chooseLocalFiles('artwork', { pageId: target.pageId, regionId: target.regionId, source: target.source });
  };

  const performArtworkClipboard = useCallback((action: 'copy' | 'paste', focus: ArtworkClipboardFocus) => {
    const fail = action === 'copy' ? reportCopyError : reportImportError;
    const snapshot = getProjectSnapshot();
    if (!snapshot || snapshot.workspace_id !== activeWorkspaceId) return;
    const pageId = focus.kind === 'thumbnail' ? focus.pageId : getSelectedPageId(snapshot.state);
    if (!pageId || !getStoryboard(snapshot.state).page_ids.includes(pageId)) { fail('IMAGE_IMPORT_PAGE_REQUIRED'); return; }
    const preferred = focus.kind === 'canvas' ? getSelectedRegionId(snapshot.state) ?? undefined : undefined;
    const target = captureUnambiguousArtworkTarget(snapshot, pageId, preferred);
    if (!target) { fail('IMAGE_IMPORT_ARTWORK_TARGET_REQUIRED'); return; }
    if (action === 'copy') handleCopyArtwork(target);
    else handlePasteArtwork(target);
  }, [activeWorkspaceId, getProjectSnapshot, getSelectedPageId, getSelectedRegionId, handleCopyArtwork, handlePasteArtwork,
    reportCopyError, reportImportError]);

  useEffect(() => {
    if (!localImportEnabled) return;
    const focusFor = (event: Event) => {
      if (event.defaultPrevented || menus?.hasActive() || window.getSelection()?.isCollapsed === false
          || Array.from(document.querySelectorAll('dialog[open], [aria-modal="true"], [role="dialog"]')).some(dialog => dialog.getClientRects().length)) return undefined;
      const target = event.target instanceof Element && event.target !== document.body ? event.target : document.activeElement;
      return artworkClipboardFocus(target);
    };
    let recentKeyboard: { action: 'copy' | 'paste'; time: number } | undefined;
    const keyDown = (event: KeyboardEvent) => {
      const action = artworkClipboardAction(event);
      const focus = action && focusFor(event);
      if (!action || !focus) return;
      event.preventDefault();
      if (event.repeat) return;
      recentKeyboard = { action, time: Date.now() };
      performArtworkClipboard(action, focus);
    };
    const clipboardEvent = (event: ClipboardEvent) => {
      const focus = focusFor(event);
      if (!focus) return;
      const action = event.type === 'copy' ? 'copy' : 'paste';
      event.preventDefault();
      if (recentKeyboard?.action === action && Date.now() - recentKeyboard.time < 100) { recentKeyboard = undefined; return; }
      performArtworkClipboard(action, focus);
    };
    window.addEventListener('keydown', keyDown);
    window.addEventListener('copy', clipboardEvent);
    window.addEventListener('paste', clipboardEvent);
    return () => {
      window.removeEventListener('keydown', keyDown);
      window.removeEventListener('copy', clipboardEvent);
      window.removeEventListener('paste', clipboardEvent);
    };
  }, [localImportEnabled, menus, performArtworkClipboard]);

  // Keyboard shortcuts for the conversation, saving, history, and page navigation.
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (shortcutsOpen) return;
      const action = shortcutActionForEvent(shortcuts, e);
      if (!action || action === 'newWindow' || action === 'openProject' || action === 'sendMessage'
        || !canDispatchAppShortcut(action, readShortcutDispatchContext(e), e)) return;
      e.preventDefault();
      if (action === 'focusConversation') {
        if (!e.repeat) openConversation('composer');
      } else if (action === 'save') {
        if (!e.repeat && isDirty && !isSaving) void saveProject();
      } else if (action === 'saveAs') {
        if (!e.repeat && !isSaving) void saveProjectAs();
      } else if (action === 'undo') undo();
      else if (action === 'redo') redo();
      else {
        const previous = action === 'previousPage';
        setSelectedIdx(index => {
          const next = index === null ? null : previous
            ? (index > 0 ? index - 1 : index) : (index < images.length - 1 ? index + 1 : index);
          if (next !== null) setTimeout(() => document.getElementById(`sidebar-item-${next}`)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }), 10);
          return next;
        });
      }
    };
    window.addEventListener('keydown', handler, { capture: true });
    return () => window.removeEventListener('keydown', handler, { capture: true });
  }, [images.length, isDirty, isSaving, openConversation, saveProject, saveProjectAs, setSelectedIdx, undo, redo, shortcuts, shortcutsOpen]);

  const insertPage = (kind: PageInsertionKind, target?: PageImageMenuTarget, direction: PageInsertionDirection = 'after', append = false) => {
    const snapshot = getProjectSnapshot();
    if (!snapshot || snapshot.workspace_id !== assets.workspaceId) return;
    const state = snapshot.state;
    if (target && target.workspaceId !== snapshot.workspace_id) return;
    const id = target ? target.pageId : append ? null : getSelectedPageId(state);
    const index = id === null ? null : getStoryboard(state).page_ids.indexOf(id);
    if (target) {
      if (index === null || index < 0) return;
      if (getPageInsertionIndex(state, index, direction) !== index + (direction === 'after' ? 1 : 0)) return;
    }
    const created = kind === 'blank' ? insertBlankPage(state, index, direction)
      : kind === 'keep-script' ? insertPageKeepingScript(state, index, direction)
      : insertStoryPage(state, index, resolvedContentLanguage, direction);
    if (!updateProjectState(created.updates, { workspaceId: snapshot.workspace_id, expectedLastModified: state.last_modified })) return;
    selectPageId(created.id);
    return created.id;
  };

  const openCodexCreate = () => {
    if (!isCodexAvailable) return;
    const pageId = insertPage('story');
    if (pageId) openIllustrationConversation(pageId);
  };

  const insertRelativePage = (target: PageImageMenuTarget, direction: PageInsertionDirection, kind: PageInsertionKind) => {
    insertPage(kind, target, direction);
  };

  const handleClearArtwork = (target: ArtworkTarget) => {
    const current = resolveArtworkTarget(getProjectSnapshot(), target);
    if (!current || !target.source) return;
    const { snapshot, index } = current;
    try {
      const updates = target.regionId
        ? applyPageRegionEdits(snapshot.state, target.pageId, resolvedContentLanguage, [
          { id: target.regionId, kind: 'image', action: 'update', clear_artwork: true },
        ])
        : clearPageArtwork(snapshot.state, index);
      updateProjectState(updates, { workspaceId: snapshot.workspace_id, expectedLastModified: snapshot.state.last_modified });
    } catch (error) {
      alert(localizeAppError(error));
    }
  };

  const handleClearPageArtwork = (target: PageImageMenuTarget) => {
    const current = getMenuPageTarget(target);
    if (!current || !pageHasArtwork(current.snapshot.state, current.index)) return;
    if (!window.confirm(t('sidebar.clearPageArtworkConfirm'))) return;
    const { snapshot, index } = current;
    try {
      updateProjectState(clearPageArtwork(snapshot.state, index),
        { workspaceId: snapshot.workspace_id, expectedLastModified: snapshot.state.last_modified });
    } catch (error) {
      alert(localizeAppError(error));
    }
  };

  const setPageBlank = (target: PageImageMenuTarget) => {
    const current = getMenuPageTarget(target);
    if (!current || !canSetStoryPageBlank(current.snapshot.state, current.index)) return;
    const { snapshot, index, pageId } = current;
    if (!window.confirm(t(index === 0 ? 'sidebar.setCoverBlankConfirm' : 'sidebar.setBlankConfirm'))) return;
    try {
      updateProjectState(setStoryPageBlank(snapshot.state, index),
        { workspaceId: snapshot.workspace_id, expectedLastModified: snapshot.state.last_modified });
      if (getSelectedPageId(snapshot.state) === pageId) clearCanvasSelection();
    } catch (error) {
      alert(localizeAppError(error));
    }
  };

  const openCanvasArtworkMenu = (event: ReactMouseEvent, region?: CompositionRegion) => {
    event.preventDefault();
    event.stopPropagation();
    if (selectedIdx === null || !selectedPageId || !activeWorkspaceId) return;
    const current = getMenuPageTarget({ workspaceId: activeWorkspaceId, pageId: selectedPageId });
    if (!current) return;
    const { snapshot, pageId } = current;
    const artwork = captureUnambiguousArtworkTarget(snapshot, pageId, region?.kind === 'image' ? region.id : undefined);
    const focusReturn = (event.target instanceof Element ? event.target.closest<HTMLElement>('[data-composition-region]') : null)
      ?? event.currentTarget.closest<HTMLElement>('[data-canvas-workspace]') ?? undefined;
    setCanvasContextMenu({
      x: event.clientX, y: event.clientY, index: current.index, pageId, workspaceId: snapshot.workspace_id,
      focusReturn,
      artwork, ...(artwork && region?.kind === 'image' && { artworkName: regionLabel(region, t) }),
    });
  };

  const openCodexRedraw = useCallback((imageUrl: string, index: number, expectedPageId?: string) => {
    const snapshot = getProjectSnapshot();
    if (!isCodexAvailable || !snapshot || snapshot.workspace_id !== activeWorkspaceId) return;
    const ids = getStoryboard(snapshot.state).page_ids;
    const currentIndex = expectedPageId ? ids.indexOf(expectedPageId) : index;
    const sourceImage = snapshot.state.visible_images[currentIndex];
    const pageId = ids[currentIndex];
    if (!sourceImage || !pageId || workspaceImageUrl(sourceImage) !== imageUrl) return;
    if (requiresPageComposition(snapshot.state, pageId)) {
      const regions = getPageComposition(snapshot.state, pageId)?.image_regions ?? [];
      const selected = getSelectedPageId(snapshot.state) === pageId ? getSelectedRegionId(snapshot.state) : null;
      const region = regions.find(item => item.id === selected) ?? (regions.length === 1 ? regions[0] : undefined);
      if (region) {
        selectRegionId(pageId, region.id);
        openIllustrationConversation(pageId, region.id);
      } else {
        // Keep a multi-region redraw explicit. The image inspector lets the author pick the target.
        selectPageId(pageId);
        clearRegionSelection();
        setIsRightOpen(true);
        setRightWorkspace({ tool: 'image', active: 'tool' });
      }
      return;
    }
    selectPageId(pageId);
    openIllustrationConversation(pageId);
  }, [activeWorkspaceId, getProjectSnapshot, getSelectedPageId, getSelectedRegionId, isCodexAvailable, openIllustrationConversation, selectPageId, selectRegionId, clearRegionSelection, workspaceImageUrl]);

  const handleRedrawArtwork = (target: ArtworkTarget) => {
    if (!isCodexAvailable || !resolveArtworkTarget(getProjectSnapshot(), target)) return;
    if (target.regionId) selectRegionId(target.pageId, target.regionId);
    else { selectPageId(target.pageId); clearRegionSelection(); }
    openIllustrationConversation(target.pageId, target.regionId);
  };

  const togglePagePrintOnly = useCallback((target: PageImageMenuTarget) => {
    const current = getMenuPageTarget(target);
    if (!current) return;
    const { snapshot, index } = current;
    updateProjectState({ page_settings: setPagePrintOnly(snapshot.state.page_settings, index, !isPagePrintOnly(snapshot.state, index)) }, {
      workspaceId: snapshot.workspace_id, expectedLastModified: snapshot.state.last_modified,
    });
  }, [getMenuPageTarget, updateProjectState]);

  const canvasMenuInvalid = Boolean(canvasContextMenu && (!canvasMenuTarget || activeTab !== 'edit'));
  useEffect(() => {
    if (canvasMenuInvalid) setCanvasContextMenu(null);
  }, [canvasMenuInvalid, setCanvasContextMenu]);

  const clipboardNoticeText = (notice: ClipboardCopyNotice) => notice.state === 'copying' ? t('clipboard.copying')
    : notice.state === 'copied' ? t(notice.kind === 'page' ? 'clipboard.pageCopied' : 'clipboard.artworkCopied')
    : t('export.copyFailure', { error: localizeAppError(notice.error ?? 'IMAGE_COPY_FAILED') });


  return (
    <div className="flex flex-col h-screen bg-background text-foreground overflow-hidden transition-colors duration-300">
      
      {/* Top Menu Bar */}
      <EditorHeader
        projectState={activeProjectState}
        isDirty={isDirty}
        currentProjectPath={currentProjectPath}
        activeTab={activeTab}
        setActiveTab={setActiveTab}
        undo={undo}
        redo={redo}
        canUndo={canUndo}
        canRedo={canRedo}
        saveProject={saveProject}
        saveProjectAs={saveProjectAs}
        closeProject={closeProject}
        openProject={openProject}
        openNewWindow={openNewWindow}
        isSaving={isSaving}
        saveProgress={saveProgress}
        exportElectronicPdf={handleExportElectronicPdf}
        electronicPdfProgress={electronicPdfProgress}
        exportWebPublication={handleExportWebPublication}
        webPublicationProgress={webPublicationProgress}
        isPublicationExportBusy={Boolean(isElectronicPdfExportOpen || electronicPdfProgress || webPublicationProgress)}
        openPublicationMetadata={() => setIsPublicationMetadataOpen(true)}
        hasPublicationMetadata={hasPublicationMetadata(activeProjectState?.publication_metadata)}
        openProjectConfiguration={() => setIsProjectConfigurationOpen(true)}
        openAiIntegration={() => setIsAiIntegrationOpen(true)}
        isDark={isDark}
        setIsDark={setIsDark}
      />

      {/* Main Area */}
      <div className={`${activeTab === 'edit' ? 'flex' : 'hidden'} flex-1 overflow-hidden relative`}>
          {/* Left Sidebar: Pages/Thumbnails */}
          <LeftSidebar
            isLeftOpen={isLeftOpen}
            setIsLeftOpen={setIsLeftOpen}
            workspaceId={activeWorkspaceId}
            pageIds={pageIds}
            selectedIdx={selectedIdx}
            selectPageId={selectPageId}
            isAiAvailable={isCodexAvailable}
            handleDelete={handleDelete}
            handleMoveToTop={handleMoveToTop}
            handleMoveToBottom={handleMoveToBottom}
            handleExportImage={handleExportImage}
            handleCopyToClipboard={handleCopyToClipboard}
            getPageMenuInfo={getPageMenuInfo}
            handleCopyArtwork={target => { void handleCopyArtwork(target); }}
            handlePasteArtwork={handlePasteArtwork}
            handleClearPageArtwork={handleClearPageArtwork}
            handleOpenTrash={handleOpenTrash}
            handleDragEnd={handleDragEnd}
            handleInsertBlank={() => insertPage('blank')}
            handleInsertStoryPage={() => insertPage('story')}
            handleAppendKeepScript={() => insertPage('keep-script', undefined, 'after', true)}
            handleInsertCodex={openCodexCreate}
            insertionRange={insertionRange}
            handleInsertRelative={insertRelativePage}
            handleSetBlank={setPageBlank}
            handleCreateImagePages={() => { void localImport.chooseFiles('new-pages'); }}
            handlePasteImage={() => { void localImport.pasteImage('new-pages'); }}
            isImporting={localImport.busy || isSaving || !isLoaded}
            isCopying={isCopyingArtwork}
            pageSettings={projectState?.page_settings}
            handleTogglePrintOnly={togglePagePrintOnly}
            hasTitle={hasStoryTitle(globalScript)}
            backCoverIndex={projectState && isBackCoverPage(projectState, images.length - 1) ? images.length - 1 : undefined}
            storyPages={storyPages}
            storyPlaceholders={storyPlaceholders}
          />
          {/* Center: Main Canvas */}
          <main data-canvas-workspace tabIndex={-1} className="canvas-workspace flex min-h-0 flex-1 flex-col overflow-hidden bg-muted">
            <div className="flex h-11 shrink-0 items-center justify-center gap-1 border-b border-border bg-card px-2"
              role="group" aria-label={t('rightSidebar.canvasTools')} data-canvas-tools>
              {([
                { tool: 'text', label: 'rightSidebar.canvasTextTool', Icon: Type },
                { tool: 'image', label: 'rightSidebar.canvasImageTool', Icon: ImageIcon },
                { tool: 'layout', label: 'layout.title', Icon: LayoutTemplate },
              ] as const).map(({ tool, label, Icon }) => (
                <button key={tool} type="button" data-canvas-tool={tool}
                  aria-pressed={activeCanvasTool === tool}
                  aria-controls="canvas-tool-panel"
                  disabled={!selectedPage}
                  onClick={() => openCanvasTool(tool)}
                  className={`flex min-w-0 items-center gap-1.5 rounded-md border border-transparent px-2.5 py-1.5 text-xs font-medium text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary disabled:cursor-not-allowed disabled:opacity-40 ${activeCanvasTool === tool ? 'border-border bg-muted !text-foreground' : ''}`}>
                  <Icon size={15} className="shrink-0" aria-hidden="true" />
                  <span className="truncate">{t(label)}</span>
                </button>
              ))}
            </div>
            <div className="canvas-workspace-body min-h-0 min-w-0 flex-1 overflow-hidden">
              <div ref={viewportRef} data-canvas-viewport onClick={event => {
                if (event.button !== 0 || !(event.target instanceof Element)) return;
                const region = event.target.closest<HTMLElement>('[data-composition-region], [data-region-handle]');
                if (region) region.focus({ preventScroll: true });
                else if (!event.target.closest('button, input, textarea, select, [contenteditable]') && window.getSelection()?.isCollapsed !== false) {
                  event.currentTarget.closest<HTMLElement>('[data-canvas-workspace]')?.focus({ preventScroll: true });
                }
                if (regionSelectionCanClear && !event.target.closest('[data-storybook-page-canvas]')) clearCanvasSelection();
              }} className="canvas-viewport relative flex min-h-0 min-w-0 items-center justify-center overflow-hidden p-4 lg:p-8">
                {selectedIdx !== null && images[selectedIdx] ? (
                  <div style={{
                    width: `${canvasW * canvasScale}px`,
                    height: `${canvasH * canvasScale}px`,
                  }}>
                    <div
                      ref={containerRef}
                      data-storybook-page-canvas
                      className="relative shadow-2xl ring-1 ring-border/50 bg-background/50 backdrop-blur-3xl rounded-sm"
                      style={{
                        width: `${canvasW}px`,
                        height: `${canvasH}px`,
                        transform: `scale(${canvasScale})`,
                        transformOrigin: 'top left',
                      }}
                    >
                      {selectedPage && selectedComposition && selectedPageId && (composed || activeCanvasTool === 'layout') ? (
                        <CompositionCanvas key={`${selectedPageId}/${resolvedContentLanguage}`} page={selectedPage} composition={selectedComposition}
                          scale={canvasScale} tool={activeCanvasTool} selectedRegionId={selectedRegionId}
                          textRegionRects={textRegionRects}
                          onSelect={selectCanvasRegion} onClearSelection={regionSelectionCanClear ? clearCanvasSelection : undefined}
                          onOpenTool={openRegionTool} onRectCommit={commitRegionRect}
                          onContextMenu={event => {
                            const element = event.target instanceof Element ? event.target : null;
                            const regionId = element?.closest<HTMLElement>('[data-composition-region]')?.dataset.compositionRegion
                              ?? element?.closest<HTMLElement>('[data-resize-region]')?.dataset.resizeRegion
                              ?? element?.closest<HTMLElement>('[data-image-region]')?.dataset.imageRegion;
                            const region = compositionRegions(selectedComposition).find(item => item.id === regionId);
                            if (region) selectCanvasRegion(region);
                            else clearCanvasSelection();
                            openCanvasArtworkMenu(event, region);
                          }} />
                      ) : selectedPlaceholder && !previewTextLayout ? (
                        <div className="absolute inset-0" onContextMenu={event => openCanvasArtworkMenu(event)}>
                          <StudioBlankPage {...selectedPlaceholder} />
                        </div>
                      ) : <>
                      <div className="absolute inset-0 overflow-hidden rounded-sm flex items-center justify-center">
                        {selectedPage && (() => {
                          const imageLayer = selectedPage.image;
                          const isTransparent = imageLayer.backgroundColor === 'transparent';
                          const isBlank = imageLayer.source.startsWith('blank://');
                          const transparentBgStyle = {
                            backgroundImage: 'linear-gradient(45deg, #e5e5e5 25%, transparent 25%), linear-gradient(-45deg, #e5e5e5 25%, transparent 25%), linear-gradient(45deg, transparent 75%, #e5e5e5 75%), linear-gradient(-45deg, transparent 75%, #e5e5e5 75%)',
                            backgroundSize: '20px 20px',
                            backgroundPosition: '0 0, 0 10px, 10px -10px, -10px 0px',
                            backgroundColor: '#ffffff'
                          };
                          return (
                            <div
                              className="absolute inset-0 flex items-center justify-center transition-colors"
                              data-text-layout-placeholder-preview={previewTextLayout || undefined}
                              style={previewTextLayout ? { backgroundColor: '#7b7b7b' }
                                : isTransparent && !isBlank ? transparentBgStyle
                                  : { backgroundColor: isTransparent ? '#ffffff' : imageLayer.backgroundColor }}
                              onContextMenu={event => openCanvasArtworkMenu(event)}
                            >
                              {!previewTextLayout && !isBlank && <div className="relative w-full h-full" style={{ transform: `translate(${imageLayer.offsetX}%, ${imageLayer.offsetY}%) scale(${imageLayer.scale})` }}>
                                <ProImage
                                  src={imageLayer.source}
                                  className="w-full h-full object-contain"
                                  adjustments={imageLayer.adjustments}
                                />
                              </div>}
                            </div>
                          );
                        })()}
                      </div>
                      {selectedPage?.textLayers.map(layer => (
                        <StoryTextOverlay
                          key={layer.id}
                          layer={layer}
                          pageWidth={selectedPage.width}
                          pageHeight={selectedPage.height}
                          textRef={layer.id === 'main' ? textRef : authorTextRef}
                          interactive
                        />
                      ))}
                      </>}
                    </div>
                  </div>
                ) : images.length === 0 && isLoaded ? (
                  <div className="flex flex-col items-center gap-4 text-center">
                    <BookOpen size={30} className="text-muted-foreground" aria-hidden="true" />
                    <h1 className="text-base font-medium">{t('studio.emptyTitle')}</h1>
                    <div className="flex flex-wrap justify-center gap-2 text-sm">
                      <button type="button" onClick={() => openConversation('manuscript')}
                        className="rounded-md bg-primary px-3 py-2 font-medium text-primary-foreground hover:bg-primary/90">
                        {t('studio.pasteManuscript')}
                      </button>
                      <button type="button" disabled={localImport.busy || isSaving} onClick={() => { void localImport.chooseFiles('new-pages'); }}
                        className="rounded-md border border-border bg-background px-3 py-2 hover:bg-card disabled:opacity-50">
                        {t('studio.importImages')}
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="text-muted-foreground flex flex-col items-center gap-4">
                    <ImageIcon size={64} className="opacity-30" />
                    <p className="text-lg">{t('editor.waitingForArtwork')}</p>
                  </div>
                )}
              </div>
            </div>
          </main>

          {canvasMenuTarget && (
            <PageImageContextMenu
              target={canvasMenuTarget}
              origin="canvas"
              isAiAvailable={isCodexAvailable}
              onCopyArtwork={target => { void handleCopyArtwork(target); }}
              onPasteArtwork={handlePasteArtwork}
              onImportArtwork={handleImportArtwork}
              importDisabled={localImport.busy || isSaving}
              copyDisabled={isCopyingArtwork}
              onClearArtwork={handleClearArtwork}
              onDismiss={() => setCanvasContextMenu(null)}
              onRedrawArtwork={handleRedrawArtwork}
              onExportArtwork={target => { void handleExportArtwork(target); }}
            />
          )}

          <RightSidebar
            isRightOpen={isRightOpen}
            setIsRightOpen={setIsRightOpen}
            studioActivity={studioActivity}
            tool={canvasTool}
            toolActive={canvasToolActive}
            onTabChange={tab => setRightWorkspace(previous => ({
              ...previous, active: tab === 'tool' && previous.tool ? 'tool' : 'conversation',
            }))}
            onCloseTool={closeCanvasTool}
            toolPanel={<CanvasTools key={activeWorkspaceId}
              resolveImageSource={workspaceImageUrl}
              tool={canvasTool}
              projectState={activeProjectState}
              updateProjectState={updateActiveProjectState}
              setGlobalScript={setGlobalScript}
              contentLanguage={resolvedContentLanguage}
              selectedIdx={selectedIdx}
              selectedImage={selectedImageUrl}
              selectedRegionId={selectedRegionId}
              getSelectedPageId={getSelectedPageId}
              getSelectedRegionId={getSelectedRegionId}
              imageMeta={imgMeta}
              isAiAvailable={isAiAvailable}
              isCodexAvailable={isCodexAvailable}
              onAskAiText={() => openConversation('composer')}
              onRedrawImage={() => {
                if (selectedIdx !== null && selectedPageImageUrl) openCodexRedraw(selectedPageImageUrl, selectedIdx, selectedPageId ?? undefined);
              }}
              systemFonts={systemFonts}
              extractedColors={extractedColors}
              xyBounds={xyBounds}
              authorBounds={authorBounds}
              composition={selectedComposition}
              storyPage={selectedPage}
              textRegionRects={textRegionRects}
              composed={composed}
              onSelectRegion={selectCanvasRegion}
              onClearSelection={clearCanvasSelection}
              onTextVisibilityChange={setCurrentPageTextVisible}
              onOpenRegionTool={openRegionTool}
              onEditRegions={editRegions}
              onSetLayout={chooseLayout}
              onAddRegion={addRegion}
              onAskAiRegion={askAiRegion}
              onAskAiLayout={() => openConversation('composer')}
              onImportArtwork={handleImportArtwork}
              onCopyArtwork={target => { void handleCopyArtwork(target); }}
              onClearArtwork={handleClearArtwork}
              onPasteArtwork={handlePasteArtwork}
              isImporting={localImport.busy || isSaving}
              isCopying={isCopyingArtwork}
            />}
            conversation={projectState && activeWorkspaceId && (
              <StudioDock
                workspaceId={activeWorkspaceId}
                assets={assets}
                registerConversationFlush={registerConversationFlush}
                project={projectState}
                language={resolvedContentLanguage}
                selectedIndex={selectedIdx}
                selectedRegionId={selectedRegionId}
                onSelectRegion={selectRegionId}
                systemFonts={systemFonts}
                enabled={studioEnabled}
                available={isAiAvailable}
                panelActive={activeTab === 'edit' && isRightOpen && !canvasToolActive}
                focusRequest={conversationRequests.composer}
                openManuscriptRequest={conversationRequests.manuscript}
                openRedrawRequest={conversationRequests.redraw}
                onRevealConversation={showConversation}
                scriptPanel={<ScriptPanel value={globalScript} onChange={setGlobalScript}
                  onCursorChange={setSelectedIdx} contentLanguage={resolvedContentLanguage} />}
                onActivityChange={setStudioActivity}
                models={models}
                polishModel={aiSettings.agyEnabled ? aiSettings.polishModel : null}
                onSettings={() => setIsAiIntegrationOpen(true)}
                onImportImages={() => { void localImport.chooseFiles('new-pages'); }}
                onCopyArtwork={target => { void handleCopyArtwork(target); }}
                onClearArtwork={handleClearArtwork}
                selectPage={setSelectedIdx}
                undo={undo}
                canUndo={canUndo}
                getProjectSnapshot={getProjectSnapshot}
                prepareGeneration={prepareGeneration}
                {...studio}
              />
            )}
          />
      </div>
      {activeTab === 'print' && (
        <PrintScreen
          projectState={activeProjectState}
          resolveImageSource={workspaceImageUrl}
          requestPdfExport={requestPublicationExport}
        />
      )}

      {localImport.dragging && (
        <div className="fixed inset-0 z-50 m-3 flex items-center justify-center rounded-xl border-2 border-dashed border-primary bg-background/90 pointer-events-none">
          <p className="text-lg font-medium">{t(localImport.dragging === 'artwork' ? 'imageImport.dropReplace'
            : localImport.dragging === 'new-pages' ? 'imageImport.dropHere' : 'imageImport.dropChooseTarget')}</p>
        </div>
      )}
      <div className="absolute top-14 right-4 z-40 flex max-w-md flex-col items-end gap-2 pointer-events-none">
      {clipboardNotice && !(showTrashModal && clipboardNotice.kind === 'trash') && <div role="status" data-clipboard-copy-state={clipboardNotice.state}
        className="rounded-lg border border-border bg-card p-2.5 text-sm shadow-lg">
        {clipboardNoticeText(clipboardNotice)}
      </div>}
      {(localImport.busy || localImport.feedback) && (
        <div role="status" className="pointer-events-auto rounded-lg border border-border bg-card p-3 text-sm shadow-lg">
          {localImport.busy ? t('imageImport.importing') : localImport.feedback && <>
            <button type="button" onClick={localImport.dismissFeedback} className="float-right ml-4 text-muted-foreground hover:text-foreground" aria-label={t('common.close')}>×</button>
            {localImport.feedback.error ? localizeAppError(localImport.feedback.error) : <>
              {localImport.feedback.added > 0 && <p>{t(localImport.feedback.mode === 'artwork' ? 'imageImport.replaced' : 'imageImport.added', { count: localImport.feedback.added })}</p>}
              {localImport.feedback.duplicates > 0 && <p>{t(localImport.feedback.mode === 'artwork' ? 'imageImport.unchanged' : 'imageImport.duplicates', { count: localImport.feedback.duplicates })}</p>}
              {localImport.feedback.trashed > 0 && <p>{t('imageImport.trashed', { count: localImport.feedback.trashed })}</p>}
              {localImport.feedback.failures.length > 0 && <ul className="mt-1 max-h-40 overflow-y-auto text-destructive">
                {localImport.feedback.failures.map((failure, index) => <li key={index}>{failure.name}: {localizeAppError(failure.error)}</li>)}
              </ul>}
            </>}
          </>}
        </div>
      )}
      </div>

      {isProjectConfigurationOpen && projectState && (
        <ProjectConfigurationDialog
          onClose={() => setIsProjectConfigurationOpen(false)}
          languageSettings={{
            languages: contentLanguages,
            activeLanguage: resolvedContentLanguage,
            defaultLanguage: defaultContentLanguage,
            projectState,
            isAiAvailable: isCodexAvailable,
            codexModels: models.codex.rows,
            onChange: setActiveContentLanguage,
            onAdd: handleAddContentLanguage,
            onRemove: handleRemoveContentLanguage,
            onRename: handleRenameContentLanguage,
          }}
          canvasSettings={{
            width: canvasW,
            height: canvasH,
            fixed: Boolean(projectState.canvas_size_fixed),
            imageSize: imgMeta,
            onApply: (width, height) => updateActiveProjectState({ canvas_width: width, canvas_height: height, canvas_size_fixed: true }),
          }}
        />
      )}
      <AiIntegrationDialog
        open={isAiIntegrationOpen}
        onClose={() => setIsAiIntegrationOpen(false)}
        settings={aiSettings}
        models={models}
        onAiEnabledChange={setAiEnabled}
        onAgyEnabledChange={setAgyEnabled}
        onPolishModelChange={setPolishModel}
      />

      {/* Bottom Status Bar */}
      <footer className="h-10 bg-card border-t border-border flex items-center justify-between px-4 text-xs flex-shrink-0 relative z-20">
          <div className="flex items-center gap-4 text-muted-foreground">
             {imgMeta ? (
                 <>
                    <span className="flex items-center gap-1"><Info size={14}/> {imgMeta.width} × {imgMeta.height}</span>
                    {imgMeta.sizeMB && <span>{imgMeta.sizeMB}</span>}
                 </>
             ) : (
                 <span>{t('editor.ready')}</span>
             )}
             {isLoaded && <span className="hidden max-w-20 truncate sm:inline" title={t('contentLanguage.label')}>{resolvedContentLanguage}</span>}
             {activeTab === 'edit' && (
               <div className="flex items-center gap-2 ml-4 border-l border-border pl-4">
                 <ZoomIn size={14} className="text-muted-foreground" />
                 <input 
                   type="range" 
                   min="10" max="200" step="1"
                   value={Math.round(canvasScale * 100)}
                   onChange={(e) => setCanvasScale(parseInt(e.target.value) / 100)}
                   className="w-20 accent-primary"
                 />
                 <span className="font-mono w-10 text-right">{Math.round(canvasScale * 100)}%</span>
                 <button 
                   className="text-muted-foreground hover:text-foreground transition-colors px-1"
                   onClick={() => {
                     // Reset to auto-fit
                     if (viewportRef.current) {
                       const style = getComputedStyle(viewportRef.current);
                       const padL = parseFloat(style.paddingLeft) || 0;
                       const padR = parseFloat(style.paddingRight) || 0;
                       const padT = parseFloat(style.paddingTop) || 0;
                       const padB = parseFloat(style.paddingBottom) || 0;
                       const availW = viewportRef.current.clientWidth - padL - padR;
                       const availH = viewportRef.current.clientHeight - padT - padB;
                       setCanvasScale(Math.min(availW / canvasW, availH / canvasH));
                     }
                   }}
                   title={t('editor.fitWindow')}
                 >
                   {t('editor.fit')}
                 </button>
               </div>
             )}
          </div>
          
          <span className="font-mono font-bold text-foreground/50">STORYBOOK CO-EDITOR v{appVersion}</span>
      </footer>

      {/* Trash Modal Overlay */}
      {showTrashModal && (
        <div className="fixed inset-0 z-50 bg-background/80 backdrop-blur-sm flex items-center justify-center p-8">
          <div ref={trashDialogRef} role="dialog" aria-modal="true" aria-labelledby="artwork-trash-title" data-artwork-trash
            className="bg-card border border-border shadow-2xl rounded-xl w-full max-w-3xl max-h-[80vh] flex flex-col">
            <div className="p-4 border-b border-border flex justify-between items-center">
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <Trash2 size={17} className="text-muted-foreground" aria-hidden="true" />
                  <h2 id="artwork-trash-title" className="font-semibold text-base">{t('editor.trashWithCount', { count: trashedImages.length, limit: ARTWORK_TRASH_LIMIT })}</h2>
                </div>
                <p className="mt-1 text-xs text-muted-foreground">{t('editor.trashRecentHint', { limit: ARTWORK_TRASH_LIMIT })}</p>
              </div>
              <button type="button" ref={trashCloseRef} onClick={() => setShowTrashModal(false)} className="p-2 hover:bg-muted rounded-full" title={t('editor.closeTrash')} aria-label={t('editor.closeTrash')}>
                <XOctagon size={20} className="text-muted-foreground" />
              </button>
            </div>
            {clipboardNotice?.kind === 'trash' && <p role="status" data-clipboard-copy-state={clipboardNotice.state}
              className="px-4 py-2 border-b border-border text-xs text-muted-foreground">{clipboardNoticeText(clipboardNotice)}</p>}
            <div className="p-4 flex-1 overflow-y-auto">
              {trashedImages.length === 0 ? (
                <div className="flex items-center justify-center h-full text-muted-foreground">
                  {t('editor.trashEmpty')}
                </div>
              ) : (
                <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 md:grid-cols-4">
                  {trashedImages.map(filename => (
                    <div key={filename} className="rounded-md overflow-hidden border border-border bg-muted/30">
                      <img src={workspaceImageUrl(filename)} alt="" className="w-full aspect-square object-contain" loading="lazy" />
                      <button type="button" data-trash-copy={filename} disabled={isCopyingArtwork}
                        onClick={() => handleCopyTrash(filename)}
                        className="flex w-full items-center justify-center gap-1.5 border-t border-border bg-card px-2 py-1.5 text-xs hover:bg-muted disabled:opacity-50"
                        title={filename} aria-label={`${t('sidebar.copyImage')} ${filename}`}>
                        <Copy size={14} aria-hidden="true" />{t('sidebar.copyImage')}
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {activeProjectState && (
        <PublicationMetadataDialog
          open={isPublicationMetadataOpen}
          projectState={activeProjectState}
          fixedLanguage={resolvedContentLanguage}
          onClose={() => setIsPublicationMetadataOpen(false)}
          onSave={(publicationMetadata) => updateActiveProjectState({ publication_metadata: publicationMetadata })}
        />
      )}

      <ElectronicPdfExportDialog
        open={isElectronicPdfExportOpen}
        settings={projectState?.electronic_pdf_settings}
        publicationMetadata={activeProjectState?.publication_metadata}
        onClose={() => setIsElectronicPdfExportOpen(false)}
        onExport={(settings, secrets) => {
          setIsElectronicPdfExportOpen(false);
          updateProjectState({ electronic_pdf_settings: settings });
          void performElectronicPdfExport(settings, secrets);
        }}
      />

      <MissingPublicationMetadataDialog
        open={isMissingMetadataPromptOpen}
        onClose={() => {
          pendingPublicationExportRef.current = null;
          setIsMissingMetadataPromptOpen(false);
        }}
        onConfigure={() => {
          pendingPublicationExportRef.current = null;
          setIsMissingMetadataPromptOpen(false);
          setIsPublicationMetadataOpen(true);
        }}
        onContinue={() => {
          const exportAction = pendingPublicationExportRef.current;
          pendingPublicationExportRef.current = null;
          setIsMissingMetadataPromptOpen(false);
          exportAction?.();
        }}
      />

    </div>
  );
}
