import { useContext, useEffect, useLayoutEffect, useState, useMemo, useRef, useCallback, type MouseEvent as ReactMouseEvent, type SetStateAction } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { confirm as confirmDialog, save } from '@tauri-apps/plugin-dialog';
import { writeFile } from '@tauri-apps/plugin-fs';
import { Image as ImageIcon, BookOpen, LayoutTemplate, Shapes, Type } from 'lucide-react';
import { getPaletteSync } from 'colorthief';
import { useTranslation } from 'react-i18next';
import { useProject } from './ProjectContext';
import { canDispatchAppShortcut, readShortcutDispatchContext, shortcutActionForEvent } from './editor/keyboardShortcuts';
import { EditorMenuContext, EditorMenuStore, useEditorMenu } from './editor/editorMenus';
import { useKeyboardShortcuts } from './components/shortcuts/KeyboardShortcutProvider';
import type { CaptionStyle, DecorationShape, ElectronicPdfSettings, PageDecoration, PageLayoutPreset, PageRegionEdit, PageRegionKind, ProjectState, RegionRect } from './project/model';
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
import { createLogger } from './utils/logger';
import { useScrollPan } from './hooks/useScrollPan';
import PrintScreen from './PrintScreen';
import { EditorHeader } from './components/EditorHeader';
import { EditorStatusBar } from './components/EditorStatusBar';
import { LeftSidebar } from './components/LeftSidebar';
import { VersionHistoryDialog } from './components/version-history/VersionHistoryDialog';
import { ArtworkTransferDialog } from './components/ArtworkTransferDialog';
import { RightSidebar } from './components/RightSidebar';
import { CanvasTools, type CanvasTool } from './components/CanvasTools';
import { CompositionCanvas } from './components/CompositionCanvas';
import { DecorationInspector } from './components/DecorationInspector';
import { useDecorationExchange, type ChangeDecorations } from './editor/useDecorationExchange';
import { newDecoration, restoreDecorationSource } from './project/decorations';
import { canClearRegionSelectionOnEscape, centerRegionRect, compositionRegions, regionForCanvasTool, regionLabel, sameRegionRect, selectedFullPageArtwork,
  type CenterAxis, type CompositionRegion } from './components/canvas-tools/compositionGeometry';
import { measureEditedRegionRect, measureNewCaptionHeight, regionGeometryEdit, useStoryRegionRects } from './components/canvas-tools/storyRegionRects';
import { editPageTextGroups, formatPageCaption, type CaptionSelection, type PageTextGroupEdit } from './project/pageTextEditing';
import { ProjectConfigurationDialog } from './components/ProjectConfigurationDialog';
import { ScriptPanel, type ScriptDraftRequest } from './components/right-sidebar/ScriptPanel';
import './components/canvasWorkspace.css';
import { PageImageContextMenu, type PageImageMenuInfo, type PageImageMenuTarget } from './components/PageImageContextMenu';
import { useAppSettings } from './components/settings/AppSettings';
import type { useAiSettings } from './components/ai/aiSettings';
import { waitForProjectFonts } from './utils/fonts';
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
import { PublicationWatermarkDialog } from './components/PublicationWatermarkDialog';
import { PublicationWatermarkSettingsDialog } from './components/PublicationWatermarkSettingsDialog';
import { getPublicationWatermarkCode, rememberPublicationWatermark, type PublicationWatermarkFormat, type PublicationWatermarkOptions } from './publication/watermark';
import { PublicationImagesDialog, type PublicationImagesPlan } from './components/PublicationImagesDialog';
import { buildExportPages, type ExportPage } from './utils/exportPages';
import type { ElectronicPdfExportSecrets } from './utils/electronicPdfSettings';
import { writeElectronicPdf } from './utils/pdfExportFinalizer';
import { APP_LANGUAGES, getPublicationLanguage, localizeAppError } from './i18n';
import { canSetStoryPageBlank, clearPageArtwork, pageHasArtwork, getFrontMatterPageCount, hasPlannedPages, setStoryPageBlank } from './editor/pageCollection';
import { planScriptPages } from './editor/scriptPages';
import { applyScriptStructure, type ScriptPageOperation, type ScriptPageRemoval } from './editor/scriptStructure';
import { captureUnambiguousArtworkTarget, resolveArtworkTarget, type ArtworkTarget } from './editor/artworkTargets';
import { artworkClipboardAction, artworkClipboardFocus, useArtworkClipboard, type ArtworkClipboardFocus,
  type ClipboardCopyNotice } from './editor/artworkClipboard';
import { planAnchoredImageImport, type ImageImportAnchor, type ImageImportResult, type ImportedImage } from './editor/localImageImport';
import { useLocalImageImport, type ImageDropRoute } from './editor/useLocalImageImport';
import { getStoryboard } from './project/storyboard';
import { applyPageComposition, applyPageRegionEdits, ARTWORK_TRASH_LIMIT, getPageComposition, getSharedPageComposition,
  newPageRegionId, normalizeTextRotation, setPageLayout } from './project/pageComposition';
import { reconcileExternalProject } from './project/reconcile';
import { canAutoSizeCanvas, DEFAULT_CANVAS_SIZE } from './project/canvasSize';
import { useStudioBridge } from './storyboard/useStudioBridge';
import type { StudioActivity, StudioPageActivity } from './storyboard/contract';
import type { WorkspaceAssets } from './project/instance';
import { loadPreviewImage } from './editor/imagePreview';
import { StudioDock } from './components/studio/StudioDock';
import { ILLUSTRATION_NOTIFICATION_OPEN, isIllustrationNotificationTarget, type IllustrationNotificationOpen } from './components/studio/illustrationNotifications';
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
const MANUAL_ZOOM_RANGE = { minPercent: 10, maxPercent: 200 };

interface ConversationRequests {
  workspaceId: string | null;
  composer: number;
  manuscript: number;
  script: number;
  scriptDraft?: ScriptDraftRequest;
  redraw?: { id: number; pageId: string; regionId?: string };
  illustrationNotification?: IllustrationNotificationOpen;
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
  const { overrides: shortcuts } = useKeyboardShortcuts();
  const { isOpen: appSettingsOpen, openSettings } = useAppSettings();
  const { settings: aiSettings } = ai;
  const studioEnabled = aiSettings.enabled;
  const isAiAvailable = studioEnabled && models.catalog.length > 0;
  const isCodexAvailable = models.codexAvailable;
  const {
    activeWorkspaceId, projectState, getProjectSnapshot, updateProjectState, transferArtwork,
    prepareGeneration, registerConversationFlush,
    saveProject, saveProjectAs, closeProject, openProject, openNewWindow, currentProjectPath, isDirty,
    undo, redo, canUndo, canRedo, isSaving, saveProgress,
  } = useProject();
  const workspaceImageUrl = assets.image;
  const images = useMemo(() => projectState?.visible_images.map(workspaceImageUrl) || [], [projectState?.visible_images, workspaceImageUrl]);
  const trashedImages = useMemo(() => [...(projectState?.trashed_images ?? [])].slice(-ARTWORK_TRASH_LIMIT).reverse(), [projectState?.trashed_images]);
  const { notice: clipboardNotice, copying: isCopyingArtwork, copy: copyArtworkTransfer, read: readArtworkTransfer, fail: reportCopyError } = useArtworkClipboard();
  const pageIds = useMemo(() => projectState ? getStoryboard(projectState).page_ids : [], [projectState]);
  const [selection, setSelection] = useState<{ workspaceId: string; pageId: string | null } | null>(null);
  const selectionRef = useRef<typeof selection>(null);
  const [canvasSelection, setCanvasSelection] = useState<{
    workspaceId: string; pageId: string; kind: 'region' | 'decoration'; id: string;
  } | null>(null);
  const canvasSelectionRef = useRef<typeof canvasSelection>(null);
  const setSelectedObject = useCallback((next: typeof canvasSelection) => {
    canvasSelectionRef.current = next;
    setCanvasSelection(next);
  }, []);
  const clearCanvasSelection = useCallback(() => {
    if (!canvasSelectionRef.current) return;
    const focused = document.activeElement;
    if (focused instanceof HTMLElement && focused.closest('[data-composition-region], [data-region-handle], [data-decoration-target]')) {
      focused.closest<HTMLElement>('[data-canvas-workspace]')?.focus({ preventScroll: true });
    }
    setSelectedObject(null);
  }, [setSelectedObject]);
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
    const current = canvasSelectionRef.current;
    if (current && (current.pageId !== pageId || current.workspaceId !== snapshot.workspace_id)) setSelectedObject(null);
  }, [getProjectSnapshot, setSelectedObject]);
  const getSelectedObject = useCallback((state: ProjectState) => {
    const current = canvasSelectionRef.current;
    if (!current || current.workspaceId !== getProjectSnapshot()?.workspace_id || getSelectedPageId(state) !== current.pageId) return null;
    const composition = getPageComposition(state, current.pageId);
    if (!composition) return null;
    const objects = current.kind === 'decoration' ? composition.decorations ?? [] : compositionRegions(composition);
    return objects.some(object => object.id === current.id) ? current : null;
  }, [getProjectSnapshot, getSelectedPageId]);
  const getSelectedRegionId = useCallback((state: ProjectState) => {
    const current = getSelectedObject(state);
    return current?.kind === 'region' ? current.id : null;
  }, [getSelectedObject]);
  const selectObject = useCallback((pageId: string, id: string, kind: NonNullable<typeof canvasSelection>['kind']) => {
    const snapshot = getProjectSnapshot();
    if (!snapshot) return false;
    const composition = getPageComposition(snapshot.state, pageId);
    if (!composition) return false;
    const objects = kind === 'decoration' ? composition.decorations ?? [] : compositionRegions(composition);
    if (!objects.some(object => object.id === id)) return false;
    selectPageId(pageId);
    setSelectedObject({ workspaceId: snapshot.workspace_id, pageId, id, kind });
    return true;
  }, [getProjectSnapshot, selectPageId, setSelectedObject]);
  const selectRegionId = useCallback((pageId: string, id: string) => { selectObject(pageId, id, 'region'); }, [selectObject]);
  const setSelectedIdx = useCallback((update: SetStateAction<number | null>) => {
    const snapshot = getProjectSnapshot();
    if (!snapshot) return;
    const ids = getStoryboard(snapshot.state).page_ids;
    const currentId = getSelectedPageId(snapshot.state);
    const previous = currentId === null ? null : ids.indexOf(currentId);
    const index = typeof update === 'function' ? update(previous) : update;
    if (index === null || ids[index]) selectPageId(index === null ? null : ids[index]);
  }, [getProjectSnapshot, getSelectedPageId, selectPageId]);

  const [versionHistory, setVersionHistory] = useState<{ workspaceId: string; pageId?: string }>();
  const [artworkTransferSource, setArtworkTransferSource] = useState<ArtworkTarget>();
  const openArtworkTransfer = (target: ArtworkTarget) => {
    if (target.source && resolveArtworkTarget(getProjectSnapshot(), target)) setArtworkTransferSource(target);
  };
  const showVersionHistory = versionHistory?.workspaceId === activeWorkspaceId;
  const openVersionHistory = (pageId?: string) => {
    if (activeWorkspaceId) setVersionHistory({ workspaceId: activeWorkspaceId, pageId });
  };
  const isLoaded = projectState !== null;
  const [systemFonts, setSystemFonts] = useState<string[]>([]);
  const [activeContentLanguage, setActiveContentLanguage] = useState(DEFAULT_PROJECT_LANGUAGE);
  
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
    workspaceId: activeWorkspaceId, composer: 0, manuscript: 0, script: 0,
  });
  if (conversationRequests.workspaceId !== activeWorkspaceId) {
    setConversationRequests({ workspaceId: activeWorkspaceId, composer: 0, manuscript: 0, script: 0 });
    setRightWorkspace({ tool: null, active: 'conversation' });
  }
  const [studioActivity, setStudioActivity] = useState<StudioActivity>('idle');
  const [pageActivity, setPageActivity] = useState<ReadonlyMap<string, StudioPageActivity>>(() => new Map());
  const showConversation = useCallback(() => {
    setActiveTab('edit');
    setIsRightOpen(true);
    setRightWorkspace(previous => previous.active === 'conversation' ? previous : { ...previous, active: 'conversation' });
  }, []);
  const openConversation = useCallback((target: 'composer' | 'manuscript' | 'script') => {
    showConversation();
    setConversationRequests(previous => ({ ...previous, [target]: previous[target] + 1 }));
  }, [showConversation]);
  const openIllustrationConversation = useCallback((pageId: string, regionId?: string) => {
    showConversation();
    setConversationRequests(previous => ({
      ...previous, redraw: { id: (previous.redraw?.id ?? 0) + 1, pageId, ...(regionId && { regionId }) },
    }));
  }, [showConversation]);
  useEffect(() => {
    let disposed = false;
    const unsubscribe = listen<unknown>(ILLUSTRATION_NOTIFICATION_OPEN, ({ payload }) => {
      if (disposed || !isIllustrationNotificationTarget(payload)) return;
      const snapshot = getProjectSnapshot();
      if (!snapshot || snapshot.workspace_id !== payload.workspaceId) return;
      if (getProjectLanguageTags(snapshot.state).includes(payload.language)) setActiveContentLanguage(payload.language);
      setSelectedObject(null);
      showConversation();
      setConversationRequests(previous => previous.workspaceId === payload.workspaceId ? {
        ...previous, illustrationNotification: { ...payload, request: (previous.illustrationNotification?.request ?? 0) + 1 },
      } : previous);
    });
    const stop = unsubscribe.catch(() => undefined);
    return () => { disposed = true; void stop.then(unlisten => unlisten?.()); };
  }, [getProjectSnapshot, setSelectedObject, showConversation]);
  const [electronicPdfProgress, setElectronicPdfProgress] = useState<ElectronicPdfProgress | null>(null);
  const [webPublicationProgress, setWebPublicationProgress] = useState<PublicationExportProgress | null>(null);
  const [imagePublicationPlan, setImagePublicationPlan] = useState<PublicationImagesPlan | null>(null);
  const [watermarkOptions, setWatermarkOptions] = useState<PublicationWatermarkOptions>({ enabled: false, fixedCode: '', note: '' });
  const [isWatermarkSettingsOpen, setIsWatermarkSettingsOpen] = useState(false);
  const [isWatermarkVerificationOpen, setIsWatermarkVerificationOpen] = useState(false);
  const [isElectronicPdfExportOpen, setIsElectronicPdfExportOpen] = useState(false);
  const [isPublicationMetadataOpen, setIsPublicationMetadataOpen] = useState(false);
  const [isMissingMetadataPromptOpen, setIsMissingMetadataPromptOpen] = useState(false);
  const [isProjectConfigurationOpen, setIsProjectConfigurationOpen] = useState(false);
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
  const [canvasScale, setCanvasScale] = useState(1);
  const [canvasFitScale, setCanvasFitScale] = useState(1);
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
  const openScript = useCallback(() => openConversation('script'), [openConversation]);
  const stageScriptDraft = useCallback((text: string) => {
    showConversation();
    setConversationRequests(previous => ({
      ...previous, script: previous.script + 1,
      scriptDraft: { id: previous.script + 1, text, language: resolvedContentLanguage },
    }));
  }, [resolvedContentLanguage, showConversation]);
  const activeProjectState = useMemo(
    () => projectState ? resolveProjectLanguageState(projectState, resolvedContentLanguage) : null,
    [projectState, resolvedContentLanguage],
  );
  const globalScript = activeProjectState?.global_script || '';
  const selectedComposition = useMemo(() => activeProjectState && selectedPageId
    ? getPageComposition(activeProjectState, selectedPageId) : undefined, [activeProjectState, selectedPageId]);
  const currentSelection = canvasSelection && canvasSelection.workspaceId === activeWorkspaceId && canvasSelection.pageId === selectedPageId
    ? canvasSelection : null;
  const decorations = selectedComposition?.decorations ?? [];
  const selectedDecoration = currentSelection?.kind === 'decoration'
    ? decorations.find(layer => layer.id === currentSelection.id) : undefined;
  const selectDecoration = (id: string) => {
    if (!selectedPageId || !selectObject(selectedPageId, id, 'decoration')) return;
    setIsRightOpen(true);
    setRightWorkspace({ tool: 'decoration', active: 'tool' });
  };
  const changeDecorations: ChangeDecorations = (pageId, change) => {
    const snapshot = getProjectSnapshot();
    if (!snapshot || snapshot.workspace_id !== activeWorkspaceId) return false;
    const composition = getSharedPageComposition(snapshot.state, pageId, resolvedContentLanguage);
    if (!composition) throw new Error('PAGE_NOT_FOUND');
    const previous = composition.decorations ?? [];
    const next = change(previous, snapshot.state, composition);
    if (JSON.stringify(next) === JSON.stringify(previous)) return false;
    return Boolean(updateProjectState(applyPageComposition(snapshot.state, pageId, { ...composition, decorations: next }), {
      workspaceId: snapshot.workspace_id, expectedLastModified: snapshot.state.last_modified,
    }));
  };
  const decorationExchange = useDecorationExchange({ assets, project: projectState, language: resolvedContentLanguage,
    changeDecorations, model: isCodexAvailable && models.codexSelection.model ? models.codexSelection : undefined });
  const editCurrentDecorations = (change: (layers: PageDecoration[]) => PageDecoration[]) => {
    if (!selectedPageId) return false;
    try { return changeDecorations(selectedPageId, change); }
    catch (error) { alert(localizeAppError(error)); return false; }
  };
  const addDecoration = (shape: DecorationShape) => {
    const layer = newDecoration({ shape });
    if (!editCurrentDecorations(layers => [...layers, layer])) return false;
    selectDecoration(layer.id);
    return true;
  };
  const changeDecoration = (original: PageDecoration, changes: Partial<PageDecoration>) => {
    editCurrentDecorations(layers => layers.map(layer => layer.id === original.id && sameRegionRect(layer.rect, original.rect)
      && layer.rotation === original.rotation ? { ...layer, ...changes } : layer));
  };
  const removeDecoration = (id: string) => {
    if (editCurrentDecorations(layers => layers.filter(layer => layer.id !== id)) && selectedDecoration?.id === id) clearCanvasSelection();
  };
  const reorderDecoration = (id: string, direction: number) => {
    editCurrentDecorations(layers => {
      const index = layers.findIndex(layer => layer.id === id);
      const nextIndex = index + direction;
      if (index < 0 || nextIndex < 0 || nextIndex >= layers.length) return layers;
      const ordered = [...layers];
      const [layer] = ordered.splice(index, 1);
      ordered.splice(nextIndex, 0, layer);
      return ordered;
    });
  };
  const selectedRegionId = currentSelection?.kind === 'region' && selectedComposition
    && compositionRegions(selectedComposition).some(region => region.id === currentSelection.id) ? currentSelection.id : null;
  const canvasTool = images.length ? rightWorkspace.tool : null;
  const canvasToolActive = canvasTool !== null && rightWorkspace.active === 'tool';
  const activeCanvasTool = isRightOpen && canvasToolActive ? canvasTool : null;
  const inspectorRegionId = canvasTool && selectedComposition
    ? regionForCanvasTool(canvasTool, compositionRegions(selectedComposition), selectedRegionId) : selectedRegionId;
  const editorWorkspace = useRef<HTMLDivElement>(null);
  const captionFocus = useRef<{ workspaceId: string; language: string; pageId: string; regionId: string } | null>(null);
  useLayoutEffect(() => {
    const request = captionFocus.current;
    if (!request) return;
    captionFocus.current = null;
    if (activeTab !== 'edit' || activeCanvasTool !== 'text' || request.workspaceId !== activeWorkspaceId
      || request.language !== resolvedContentLanguage || request.pageId !== selectedPageId || request.regionId !== inspectorRegionId) return;
    const field = editorWorkspace.current?.querySelector<HTMLTextAreaElement>('[data-canvas-inspector="text"] [data-region-textarea]');
    if (field?.dataset.regionTextarea === request.regionId) field.focus();
  }, [activeCanvasTool, activeTab, activeWorkspaceId, inspectorRegionId, resolvedContentLanguage, selectedPageId]);
  const getInspectorRegionId = useCallback((state: ProjectState) => {
    const pageId = getSelectedPageId(state);
    const selection = getSelectedRegionId(state);
    const composition = pageId && getPageComposition(state, pageId, resolvedContentLanguage);
    return canvasTool && composition ? regionForCanvasTool(canvasTool, compositionRegions(composition), selection) : selection;
  }, [canvasTool, getSelectedPageId, getSelectedRegionId, resolvedContentLanguage]);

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
    return script === expectedScript || Boolean(updateProjectState(patch, {
      workspaceId: snapshot.workspace_id, expectedLastModified: snapshot.state.last_modified,
    }));
  }, [activeWorkspaceId, getProjectSnapshot, resolvedContentLanguage, updateProjectState]);

  const confirmScriptPageRemoval = useCallback((plan: ScriptPageRemoval) => (
    !(plan.removedWithArtwork || plan.removedWithTranslations) || window.confirm(t('rightSidebar.scriptConfirmRemoval', {
      count: plan.removed, artwork: plan.removedWithArtwork, translations: plan.removedWithTranslations,
    }))
  ), [t]);

  const selectAfterScriptChange = useCallback((before: ProjectState, after: ProjectState, inserted?: string) => {
    const nextIds = getStoryboard(after).page_ids;
    const selected = getSelectedPageId(before);
    if (inserted) selectPageId(inserted);
    else if (!selected || !nextIds.includes(selected)) {
      const index = selected ? getStoryboard(before).page_ids.indexOf(selected) : 0;
      selectPageId(nextIds[Math.max(0, Math.min(index, nextIds.length - 1))] ?? null);
    }
  }, [getSelectedPageId, selectPageId]);

  const applyScriptDraft = useCallback((script: string, expectedScript: string): boolean => {
    const snapshot = getProjectSnapshot();
    if (!snapshot || snapshot.workspace_id !== activeWorkspaceId
        || getProjectLanguage(snapshot.state, resolvedContentLanguage).script !== expectedScript) return false;
    const plan = planScriptPages(snapshot.state, resolvedContentLanguage, script);
    if (!plan.ok || !confirmScriptPageRemoval(plan)) return false;
    try {
      const updated = updateProjectState(plan.updates, {
        workspaceId: snapshot.workspace_id, expectedLastModified: snapshot.state.last_modified, versionKind: 'raw',
      });
      if (!updated) return false;
      if (plan.structureChanged) selectAfterScriptChange(snapshot.state, updated);
      return true;
    } catch (error) {
      alert(localizeAppError(error));
      return false;
    }
  }, [activeWorkspaceId, confirmScriptPageRemoval, getProjectSnapshot, resolvedContentLanguage, selectAfterScriptChange, updateProjectState]);

  const changeScriptStructure = useCallback((operation: ScriptPageOperation, script: string, expected: string) => {
    const snapshot = getProjectSnapshot();
    if (!snapshot || snapshot.workspace_id !== activeWorkspaceId
        || getProjectLanguage(snapshot.state, resolvedContentLanguage).script !== expected) throw new Error('STALE_PROJECT_STATE');
    const base = script === expected ? snapshot.state : {
      ...snapshot.state, ...updateProjectLanguage(snapshot.state, resolvedContentLanguage, { script }),
    };
    const plan = applyScriptStructure(base, resolvedContentLanguage, [operation]);
    if (!confirmScriptPageRemoval(plan)) return false;
    const updated = updateProjectState(plan.state, {
      workspaceId: snapshot.workspace_id, expectedLastModified: snapshot.state.last_modified, versionKind: 'structure',
    });
    if (!updated) return false;
    selectAfterScriptChange(snapshot.state, updated, plan.selectedPageId);
    return true;
  }, [activeWorkspaceId, confirmScriptPageRemoval, getProjectSnapshot, resolvedContentLanguage, selectAfterScriptChange, updateProjectState]);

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
    confirmScriptPageRemoval,
    updateProjectState,
    prepareGeneration,
  });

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
  const imageRegionId = canvasTool === 'image' ? inspectorRegionId : selectedRegionId;
  const selectedImageRegion = selectedComposition?.image_regions.find(region => region.id === imageRegionId);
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
  const storyPages = useMemo(() => {
    if (!activeProjectState) return [];
    return buildStoryPages(activeProjectState, images, workspaceImageUrl);
  }, [activeProjectState, images, workspaceImageUrl]);
  const getPageMenuInfo = useCallback((index: number): PageImageMenuInfo => {
    if (!projectState || !activeWorkspaceId || !pageIds[index]) return { hasArtwork: false, canCopyPage: false, canSetBlank: false };
    const hasArtwork = pageHasArtwork(projectState, index);
    const artwork = captureUnambiguousArtworkTarget({ workspace_id: activeWorkspaceId, state: projectState },
      pageIds[index], index === selectedIdx ? selectedRegionId ?? undefined : undefined);
    return {
      hasArtwork,
      canCopyPage: hasArtwork || Boolean(storyPages[index]?.textLayers.some(layer => layer.text.trim())),
      canSetBlank: canSetStoryPageBlank(projectState, index),
      artwork,
    };
  }, [activeWorkspaceId, pageIds, projectState, selectedIdx, selectedRegionId, storyPages]);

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
  const regionSelectionCanClear = composed || Boolean(activeCanvasTool);
  const removingRegion = useRef(false);

  const editRegions = (edits: PageRegionEdit[]): boolean => {
    const snapshot = getProjectSnapshot();
    if (!snapshot || snapshot.workspace_id !== activeWorkspaceId || !selectedPageId || getSelectedPageId(snapshot.state) !== selectedPageId) return false;
    const state = snapshot.state;
    try {
      const updated = updateProjectState(applyPageRegionEdits(state, selectedPageId, resolvedContentLanguage, edits), {
        workspaceId: snapshot.workspace_id, expectedLastModified: state.last_modified,
      });
      if (!updated) return false;
      if (edits.some(edit => edit.action === 'remove' && edit.id === selectedRegionId)) clearCanvasSelection();
      return true;
    } catch (error) {
      alert(localizeAppError(error));
      return false;
    }
  };
  const removeRegion = async ({ id, kind }: CompositionRegion) => {
    const snapshot = getProjectSnapshot();
    if (!snapshot || !selectedPageId || removingRegion.current) return;
    const title = t(kind === 'text' ? 'layout.removeTextRegion' : 'layout.removeRegion');
    removingRegion.current = true;
    try {
      const confirmed = await confirmDialog(t(kind === 'text' ? 'layout.removeTextConfirm' : 'layout.removeImageConfirm'), {
        title, kind: 'warning', okLabel: title, cancelLabel: t('common.cancel'),
      });
      if (!confirmed) return;
      const live = getProjectSnapshot();
      if (!live || live.workspace_id !== snapshot.workspace_id || getSelectedPageId(live.state) !== selectedPageId) return;
      const composition = getPageComposition(live.state, selectedPageId, resolvedContentLanguage);
      const regions = kind === 'text' ? composition?.text_regions : composition?.image_regions;
      if (regions?.some(region => region.id === id)) editRegions([{ id, kind, action: 'remove' }]);
    } catch (error) {
      alert(localizeAppError(error));
    } finally {
      removingRegion.current = false;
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
      if (updated && canvasSelectionRef.current && !getSelectedObject(updated)) clearCanvasSelection();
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
    if (!selectedPageId) return;
    selectRegionId(selectedPageId, region.id);
    setIsRightOpen(true);
    setRightWorkspace({ tool: region.kind, active: 'tool' });
  };
  const openCaptionEditor = (pageId: string, regionId: string) => {
    const snapshot = getProjectSnapshot();
    if (!snapshot || snapshot.workspace_id !== activeWorkspaceId || pageId !== selectedPageId || pageId !== getSelectedPageId(snapshot.state)) return;
    const region = getPageComposition(snapshot.state, pageId, resolvedContentLanguage)?.text_regions.find(item => item.id === regionId);
    if (!region) return;
    captionFocus.current = { workspaceId: snapshot.workspace_id, language: resolvedContentLanguage, pageId, regionId };
    openRegionTool({ ...region, kind: 'text' });
  };
  const closeCanvasTool = () => {
    setRightWorkspace({ tool: null, active: 'conversation' });
    if (canvasTool === 'layout' || canvasTool === 'decoration' || !composed) clearCanvasSelection();
  };
  const openCanvasTool = (tool: CanvasTool) => {
    if (!selectedPageId) return;
    if (activeCanvasTool === tool) {
      closeCanvasTool();
      return;
    }
    const regions = selectedComposition ? compositionRegions(selectedComposition) : [];
    const nextRegionId = regionForCanvasTool(tool, regions, selectedRegionId, true);
    if (nextRegionId === null && !(tool === 'decoration' && selectedDecoration)) setSelectedObject(null);
    else if (nextRegionId && nextRegionId !== selectedRegionId) selectRegionId(selectedPageId, nextRegionId);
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
  const changePageTextGroups = (pageId: string, operation: PageTextGroupEdit, script: string, expected: string) => {
    const snapshot = getProjectSnapshot();
    if (!snapshot || snapshot.workspace_id !== activeWorkspaceId || pageId !== selectedPageId
        || pageId !== getSelectedPageId(snapshot.state)
        || getProjectLanguage(snapshot.state, resolvedContentLanguage).script !== expected) throw new Error('STALE_PROJECT_STATE');
    const base = script === expected ? snapshot.state : {
      ...snapshot.state, ...updateProjectLanguage(snapshot.state, resolvedContentLanguage, { script }),
    };
    const result = editPageTextGroups(base, pageId, resolvedContentLanguage, operation, {
      rects: textRegionRects,
      measureHeight: (id, text, rect, spans) => measureNewCaptionHeight(selectedPage, id, text, rect, spans),
    });
    const updated = updateProjectState({
      ...(base !== snapshot.state && { languages: base.languages }), ...result.updates,
    }, { workspaceId: snapshot.workspace_id, expectedLastModified: snapshot.state.last_modified });
    if (!updated) throw new Error('STALE_PROJECT_STATE');
    selectRegionId(pageId, result.regionId);
    return result;
  };
  const formatCaption = (regionId: string, selection: CaptionSelection, style: CaptionStyle | null): boolean => {
    const snapshot = getProjectSnapshot();
    if (!snapshot || !selectedPageId || snapshot.workspace_id !== activeWorkspaceId
        || snapshot.state.last_modified !== projectState?.last_modified
        || getSelectedPageId(snapshot.state) !== selectedPageId || getInspectorRegionId(snapshot.state) !== regionId) return false;
    try {
      return Boolean(updateProjectState(formatPageCaption(snapshot.state, selectedPageId, resolvedContentLanguage, regionId, selection, style),
        { workspaceId: snapshot.workspace_id, expectedLastModified: snapshot.state.last_modified }));
    } catch (error) {
      alert(localizeAppError(error));
      return false;
    }
  };
  const addRegion = (kind: PageRegionKind) => {
    if (!selectedPageId || !selectedComposition) return;
    if (kind === 'text') {
      try {
        const { regionId } = changePageTextGroups(selectedPageId, { action: 'add', inheritFrom: selectedRegionId ?? undefined },
          globalScript, globalScript);
        if (activeCanvasTool === 'text') openCaptionEditor(selectedPageId, regionId);
      } catch (error) {
        alert(localizeAppError(error));
      }
      return;
    }
    const id = newPageRegionId(kind);
    const count = selectedComposition.image_regions.length;
    const rect = { x: .12 + (count % 4) * .08, y: .12 + (count % 3) * .08, width: .48, height: .46 };
    if (editRegions([{ id, kind, action: 'create', rect }])) selectRegionId(selectedPageId, id);
  };
  const commitRegionRect = (region: CompositionRegion, rect: RegionRect, scope?: 'language' | 'shared', center?: CenterAxis) => {
    const snapshot = getProjectSnapshot();
    if (!snapshot || !selectedPageId || snapshot.workspace_id !== activeWorkspaceId || getSelectedPageId(snapshot.state) !== selectedPageId
        || snapshot.state.last_modified !== projectState?.last_modified || getInspectorRegionId(snapshot.state) !== region.id) return;
    const currentComposition = getPageComposition(snapshot.state, selectedPageId, resolvedContentLanguage);
    const current = currentComposition && compositionRegions(currentComposition).find(item => item.id === region.id);
    if (!current || current.kind !== region.kind || !sameRegionRect(current.rect, region.rect)
        || current.kind === 'text' && region.kind === 'text'
        && (current.auto_height !== region.auto_height || current.legacy_layout !== region.legacy_layout)) return;
    const target = center === 'vertical' && current.kind === 'text'
      ? centerRegionRect(measureEditedRegionRect(selectedPage, current, { ...rect, y: 0 }), center)
      : rect;
    editRegions([regionGeometryEdit(snapshot.state, selectedPageId, resolvedContentLanguage, selectedPage, current, target, scope)]);
  };

  const commitRegionRotation = (region: CompositionRegion, rotation: number) => {
    const snapshot = getProjectSnapshot();
    if (!snapshot || snapshot.workspace_id !== activeWorkspaceId || !selectedPageId
        || getSelectedPageId(snapshot.state) !== selectedPageId || getInspectorRegionId(snapshot.state) !== region.id
        || region.kind !== 'text') return;
    const current = getPageComposition(snapshot.state, selectedPageId, resolvedContentLanguage)?.text_regions.find(item => item.id === region.id);
    if (!current || !sameRegionRect(current.rect, region.rect) || current.rotation !== region.rotation
        || normalizeTextRotation(current.rotation) === rotation) return;
    editRegions([{ id: region.id, kind: 'text', action: 'update', rotation }]);
  };

  useEffect(() => {
    if (activeTab !== 'edit' || !regionSelectionCanClear) return;
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || !canvasSelectionRef.current || appSettingsOpen || showVersionHistory
          || !canClearRegionSelectionOnEscape(event, readShortcutDispatchContext(event), Boolean(menus?.hasActive()))) return;
      event.preventDefault();
      clearCanvasSelection();
    };
    window.addEventListener('keydown', escape);
    return () => window.removeEventListener('keydown', escape);
  }, [activeTab, clearCanvasSelection, menus, regionSelectionCanClear, appSettingsOpen, showVersionHistory]);

  // Measure viewport and compute canvas scale
  const canvasW = projectState?.canvas_width || DEFAULT_CANVAS_SIZE;
  const canvasH = projectState?.canvas_height || DEFAULT_CANVAS_SIZE;
  
  const fitCanvas = useCallback(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const style = getComputedStyle(viewport);
    const padL = parseFloat(style.paddingLeft) || 0;
    const padR = parseFloat(style.paddingRight) || 0;
    const padT = parseFloat(style.paddingTop) || 0;
    const padB = parseFloat(style.paddingBottom) || 0;
    const availW = viewport.clientWidth - padL - padR;
    const availH = viewport.clientHeight - padT - padB;
    if (availW > 0 && availH > 0) {
      const scale = Math.min(availW / canvasW, availH / canvasH);
      setCanvasFitScale(scale);
      setCanvasScale(scale);
    }
  }, [canvasW, canvasH]);

  useEffect(() => {
    fitCanvas();
    const ro = new ResizeObserver(fitCanvas);
    if (viewportRef.current) ro.observe(viewportRef.current);
    return () => ro.disconnect();
  }, [fitCanvas]);

  const canvasCanPan = canvasScale > canvasFitScale;
  const canvasPan = useScrollPan({ spaceToPan: Boolean(activeCanvasTool), canStart: target => {
    if (target.closest('[data-composition-region], [data-decoration-target], [data-region-handle]')) return !activeCanvasTool;
    return !target.closest('button, input, textarea, select, [contenteditable]');
  } });
  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    if (!canvasCanPan || !viewport) return;
    viewport.scrollTo((viewport.scrollWidth - viewport.clientWidth) / 2, (viewport.scrollHeight - viewport.clientHeight) / 2);
  }, [activeWorkspaceId, canvasCanPan]);

  const showPublicationExportSuccess = useCallback(async (
    message: string, code: string | undefined, projectTitle: string, format: PublicationWatermarkFormat,
  ) => {
    if (code) {
      message += `\n${t('watermark.exportedCode', { code })}`;
      try {
        await rememberPublicationWatermark(code, { projectTitle, format, note: watermarkOptions.note });
      } catch {
        message += `\n${t('watermark.recordFailed')}`;
      }
    }
    alert(message);
  }, [t, watermarkOptions.note]);

  const performElectronicPdfExport = useCallback(async (
    electronicPdfSettings: ElectronicPdfSettings,
    secrets: ElectronicPdfExportSecrets,
  ) => {
    if (!activeProjectState || electronicPdfProgress || webPublicationProgress || imagePublicationPlan) return;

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
      const watermarkCode = await getPublicationWatermarkCode(watermarkOptions);
      const pdfBytes = await generateElectronicPdf(exportState, workspaceImageUrl, setElectronicPdfProgress, watermarkCode);
      await writeElectronicPdf(filePath, pdfBytes, electronicPdfSettings, secrets);
      const success = t('export.electronicSuccess', { path: filePath });
      await showPublicationExportSuccess(success, watermarkCode, exportState.project_name, 'pdf');
    } catch (error) {
      logger.error('Electronic PDF export failed', error);
      alert(t('export.electronicFailure', { error: localizeAppError(error) }));
    } finally {
      setElectronicPdfProgress(null);
    }
  }, [activeProjectState, assets.workspaceId, electronicPdfProgress, getProjectSnapshot, imagePublicationPlan, showPublicationExportSuccess, t,
    watermarkOptions, webPublicationProgress, workspaceImageUrl]);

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
    if (electronicPdfProgress || webPublicationProgress || imagePublicationPlan) return;
    requestPublicationExport(() => setIsElectronicPdfExportOpen(true));
  }, [electronicPdfProgress, imagePublicationPlan, requestPublicationExport, webPublicationProgress]);

  const handleExportWebPublication = useCallback(() => {
    if (!projectState || isElectronicPdfExportOpen || electronicPdfProgress || webPublicationProgress || imagePublicationPlan) return;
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
          const watermarkCode = await getPublicationWatermarkCode(watermarkOptions);
          const result = await exportWebPublication({
            projectState: exportState,
            imageSources: images,
            resolveImageSource: workspaceImageUrl,
            targetPath: filePath,
            watermarkCode,
            onProgress: setWebPublicationProgress,
          });
          const success = t('export.webPublicationSuccess', { path: result.path });
          await showPublicationExportSuccess(success, watermarkCode, exportState.project_name, 'web');
        } catch (error) {
          logger.error('Web publication export failed', error);
          alert(t('export.webPublicationFailure', { error: localizeAppError(error) }));
        } finally {
          setWebPublicationProgress(null);
        }
      })();
    });
  }, [assets.workspaceId, electronicPdfProgress, getProjectSnapshot, imagePublicationPlan, images, isElectronicPdfExportOpen,
    projectState, requestPublicationExport, showPublicationExportSuccess, t, watermarkOptions, webPublicationProgress, workspaceImageUrl]);

  const getMenuStoryPage = useCallback((request: PageImageMenuTarget) => {
    const target = getMenuPageTarget(request);
    if (!target) return undefined;
    const { snapshot } = target;
    const state = resolveProjectLanguageState(snapshot.state, resolvedContentLanguage);
    return { ...target, state, page: buildStoryPages(state, state.visible_images.map(workspaceImageUrl), workspaceImageUrl)[target.index] };
  }, [getMenuPageTarget, resolvedContentLanguage, workspaceImageUrl]);

  const publicationBusy = Boolean(isElectronicPdfExportOpen || electronicPdfProgress || webPublicationProgress || imagePublicationPlan);
  const openImagePublication = useCallback((request?: PageImageMenuTarget) => {
    if (publicationBusy) return;
    const target = request ? getMenuPageTarget(request) : undefined;
    if (request && !target) return;
    const snapshot = target?.snapshot ?? getProjectSnapshot();
    if (!snapshot) return;
    const project = resolveProjectLanguageState(snapshot.state, resolvedContentLanguage);
    const sources = project.visible_images.map(workspaceImageUrl);
    const pages = buildStoryPages(project, sources, workspaceImageUrl).map(story => ({
      kind: 'story' as const, exportIndex: story.index, width: story.width, height: story.height, story,
    }));
    const currentIndex = target?.index ?? selectedIdx;
    const current = currentIndex === null ? undefined : pages[currentIndex];
    if (!pages.length && !current) {
      alert(t('export.noPages'));
      return;
    }
    const electronic: ExportPage[] = request ? [] : buildExportPages(project, sources, 'electronic', workspaceImageUrl);
    const electronicPages = electronic.length && (electronic.length !== pages.length
      || electronic.some(page => page.kind === 'copyright')) ? electronic : undefined;
    const story = current?.story;
    let currentLabel: string | undefined;
    if (story) {
      currentLabel = story.role === 'cover' ? t('studio.cover') : story.role === 'title' ? t('studio.titlePage')
        : isBackCoverPage(project, story.index) ? t('studio.backCover')
          : t('studio.page', { number: story.index - Number(hasStoryTitle(project.global_script || '')) });
    }
    setImagePublicationPlan({ workspaceId: snapshot.workspace_id, project, pages, electronicPages, current, currentLabel, single: Boolean(request) });
  }, [getMenuPageTarget, getProjectSnapshot, publicationBusy, resolvedContentLanguage, selectedIdx, t, workspaceImageUrl]);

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

  const handleCopyTrash = (filename: string) => {
    const snapshot = getProjectSnapshot();
    if (!snapshot || snapshot.workspace_id !== activeWorkspaceId || !snapshot.state.trashed_images.includes(filename)) return;
    void copyArtworkTransfer('trash', () => copyOriginal(snapshot.workspace_id, filename, () => {
      const current = getProjectSnapshot();
      if (current?.workspace_id !== snapshot.workspace_id || !current.state.trashed_images.includes(filename)) throw new Error('STALE_PROJECT_STATE');
    }, true), filename);
  };

  const getLocalImageImportAnchor = useCallback((): ImageImportAnchor | undefined => {
    const snapshot = getProjectSnapshot();
    if (!snapshot || snapshot.workspace_id !== activeWorkspaceId) return undefined;
    const pageId = getSelectedPageId(snapshot.state);
    const target = pageId && captureUnambiguousArtworkTarget(snapshot, pageId, getSelectedRegionId(snapshot.state) ?? undefined);
    return target ? { pageId: target.pageId, regionId: target.regionId, source: target.source } : undefined;
  }, [activeWorkspaceId, getProjectSnapshot, getSelectedPageId, getSelectedRegionId]);

  const getImageDropRoute = useCallback((element: Element | null): ImageDropRoute | undefined => {
    const snapshot = getProjectSnapshot();
    if (!snapshot || snapshot.workspace_id !== activeWorkspaceId) return;
    const onSidebar = Boolean(element?.closest('[data-page-sidebar]'));
    const onInspector = Boolean(element?.closest('[data-canvas-inspector="image"]'));
    if (!onSidebar && !onInspector && !element?.closest('[data-canvas-viewport]')) return;
    const current = getSelectedPageId(snapshot.state);
    const pageId = onSidebar ? element?.closest<HTMLElement>('[data-page-thumbnail-id]')?.dataset.pageThumbnailId : current;
    if (!pageId) return { error: snapshot.state.visible_images.length ? 'IMAGE_IMPORT_ARTWORK_TARGET_REQUIRED' : 'IMAGE_IMPORT_PAGE_REQUIRED' };
    const preferred = onInspector ? getInspectorRegionId(snapshot.state) ?? undefined
      : onSidebar && pageId === current ? getSelectedRegionId(snapshot.state) ?? undefined
      : element?.closest<HTMLElement>('[data-composition-region][data-region-kind="image"]')?.dataset.compositionRegion
        ?? element?.closest<HTMLElement>('[data-resize-region]')?.dataset.resizeRegion
        ?? element?.closest<HTMLElement>('[data-image-region]')?.dataset.imageRegion;
    const target = captureUnambiguousArtworkTarget(snapshot, pageId, preferred);
    return target ? { anchor: { pageId: target.pageId, regionId: target.regionId, source: target.source } }
      : { error: 'IMAGE_IMPORT_ARTWORK_TARGET_REQUIRED' };
  }, [activeWorkspaceId, getInspectorRegionId, getProjectSnapshot, getSelectedPageId, getSelectedRegionId]);

  const handleImportedImages = useCallback((imported: ImportedImage[], anchor: ImageImportAnchor) => {
    const snapshot = getProjectSnapshot();
    if (!snapshot) return { added: 0, duplicates: 0, trashed: 0 };
    const state = snapshot.state;
    const plan = planAnchoredImageImport(state, imported, anchor, 'artwork');
    if (plan.added > 0) {
      const updated = updateProjectState(plan.updates, { workspaceId: snapshot.workspace_id, expectedLastModified: state.last_modified });
      if (updated && plan.selectedIndex !== null) {
        const pageId = getStoryboard(updated).page_ids[plan.selectedIndex];
        if (anchor.regionId && getSelectedPageId(updated) === pageId) selectRegionId(pageId, anchor.regionId);
      }
    }
    return { added: plan.added, duplicates: plan.duplicates, trashed: plan.trashed };
  }, [getProjectSnapshot, getSelectedPageId, selectRegionId, updateProjectState]);

  const localImportEnabled = isLoaded && activeTab === 'edit' && !isSaving && !showVersionHistory
    && !isElectronicPdfExportOpen && !isPublicationMetadataOpen && !isMissingMetadataPromptOpen && !isWatermarkSettingsOpen && !isWatermarkVerificationOpen && !imagePublicationPlan
    && !isProjectConfigurationOpen && !appSettingsOpen;
  const readClipboardImage = useCallback((workspaceId: string) => readArtworkTransfer(() => invoke<ImageImportResult>('import_clipboard_image', { workspaceId })), [readArtworkTransfer]);
  const localImport = useLocalImageImport({
    workspaceId: activeWorkspaceId,
    enabled: localImportEnabled,
    dialogTitle: t('imageImport.chooseFiles'),
    getAnchor: getLocalImageImportAnchor,
    getDropRoute: getImageDropRoute,
    readClipboard: readClipboardImage,
    onImported: handleImportedImages,
    onPageRequired: openScript,
  });
  const { pasteImage: pasteLocalImage, chooseFiles: chooseLocalFiles, reportError: reportImportError } = localImport;
  const handlePasteArtwork = useCallback((target: ArtworkTarget) => {
    if (!resolveArtworkTarget(getProjectSnapshot(), target)) { reportImportError('STALE_PROJECT_STATE'); return; }
    void pasteLocalImage({ pageId: target.pageId, regionId: target.regionId, source: target.source });
  }, [getProjectSnapshot, pasteLocalImage, reportImportError]);
  const handleImportArtwork = (target: ArtworkTarget) => {
    if (!resolveArtworkTarget(getProjectSnapshot(), target)) { reportImportError('STALE_PROJECT_STATE'); return; }
    void chooseLocalFiles({ pageId: target.pageId, regionId: target.regionId, source: target.source });
  };

  const performArtworkClipboard = useCallback((action: 'copy' | 'paste', focus: ArtworkClipboardFocus) => {
    const fail = action === 'copy' ? reportCopyError : reportImportError;
    const snapshot = getProjectSnapshot();
    if (!snapshot || snapshot.workspace_id !== activeWorkspaceId) return;
    const pageId = focus.kind === 'thumbnail' ? focus.pageId : getSelectedPageId(snapshot.state);
    if (!pageId || !getStoryboard(snapshot.state).page_ids.includes(pageId)) {
      if (action === 'paste' && !snapshot.state.visible_images.length) openScript();
      fail('IMAGE_IMPORT_PAGE_REQUIRED');
      return;
    }
    const preferred = focus.kind === 'canvas'
      ? (action === 'paste' && activeCanvasTool === 'image' ? getInspectorRegionId(snapshot.state) : getSelectedRegionId(snapshot.state)) ?? undefined
      : undefined;
    const target = captureUnambiguousArtworkTarget(snapshot, pageId, preferred);
    if (!target) { fail('IMAGE_IMPORT_ARTWORK_TARGET_REQUIRED'); return; }
    if (action === 'copy') handleCopyArtwork(target);
    else handlePasteArtwork(target);
  }, [activeCanvasTool, activeWorkspaceId, getInspectorRegionId, getProjectSnapshot, getSelectedPageId, getSelectedRegionId, handleCopyArtwork, handlePasteArtwork, openScript,
    reportCopyError, reportImportError]);

  useEffect(() => {
    if (!localImportEnabled) return;
    const focusFor = (event: Event, action: 'copy' | 'paste'): ArtworkClipboardFocus | undefined => {
      if (event.defaultPrevented || menus?.hasActive() || window.getSelection()?.isCollapsed === false
          || Array.from(document.querySelectorAll('dialog[open], [aria-modal="true"], [role="dialog"]')).some(dialog => dialog.getClientRects().length)) return undefined;
      const target = event.target instanceof Element && event.target !== document.body ? event.target : document.activeElement;
      if (action === 'paste' && activeCanvasTool === 'image' && target instanceof Element
          && target.closest('[data-canvas-inspector="image"], [data-canvas-tool="image"]')
          && !target.closest('input, textarea, select, [contenteditable], [role="textbox"], [role="menu"]')) return { kind: 'canvas' };
      const focus = artworkClipboardFocus(target);
      if (focus?.kind !== 'canvas' || target instanceof Element && target.closest('[data-region-kind="image"]')) return focus;
      const snapshot = getProjectSnapshot();
      const current = snapshot && getSelectedObject(snapshot.state);
      if (!snapshot || !current) return focus;
      return current.kind === 'region'
        && getPageComposition(snapshot.state, current.pageId)?.image_regions.some(region => region.id === current.id) ? focus : undefined;
    };
    let recentKeyboard: { action: 'copy' | 'paste'; time: number } | undefined;
    const keyDown = (event: KeyboardEvent) => {
      const action = artworkClipboardAction(event);
      const focus = action && focusFor(event, action);
      if (!action || !focus) return;
      event.preventDefault();
      if (event.repeat) return;
      recentKeyboard = { action, time: Date.now() };
      performArtworkClipboard(action, focus);
    };
    const clipboardEvent = (event: ClipboardEvent) => {
      const action = event.type === 'copy' ? 'copy' : 'paste';
      const focus = focusFor(event, action);
      if (!focus) return;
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
  }, [activeCanvasTool, getProjectSnapshot, getSelectedObject, localImportEnabled, menus, performArtworkClipboard]);

  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      const action = shortcutActionForEvent(shortcuts, event);
      if (!action || !canDispatchAppShortcut(action, readShortcutDispatchContext(event), event)) return;
      switch (action) {
        case 'focusConversation':
          if (!event.repeat) openConversation('composer');
          break;
        case 'showEditor':
        case 'showPrepress':
          if (!event.repeat) setActiveTab(action === 'showEditor' ? 'edit' : 'print');
          break;
        case 'save':
          if (!event.repeat && isDirty && !isSaving) void saveProject();
          break;
        case 'saveAs':
          if (!event.repeat && !isSaving) void saveProjectAs();
          break;
        case 'undo': undo(); break;
        case 'redo': redo(); break;
        case 'firstPage':
        case 'lastPage':
        case 'previousPage':
        case 'nextPage':
          if (activeTab !== 'edit' || images.length === 0) return;
          if (action === 'firstPage') setSelectedIdx(0);
          else if (action === 'lastPage') setSelectedIdx(images.length - 1);
          else setSelectedIdx(index => index === null ? null : action === 'previousPage'
            ? Math.max(0, index - 1) : Math.min(images.length - 1, index + 1));
          break;
        case 'fitCanvas':
          if (activeTab !== 'edit') return;
          if (!event.repeat) fitCanvas();
          break;
        case 'zoomIn':
        case 'zoomOut': {
          if (activeTab !== 'edit') return;
          const zoomingIn = action === 'zoomIn';
          setCanvasScale(scale => {
            const percent = Math.round(scale * 100) + (zoomingIn ? 10 : -10);
            const next = Math.max(MANUAL_ZOOM_RANGE.minPercent, Math.min(MANUAL_ZOOM_RANGE.maxPercent, percent)) / 100;
            // Fit may put the canvas outside the slider range. Going further out leaves that fit intact.
            return zoomingIn ? Math.max(scale, next) : Math.min(scale, next);
          });
          break;
        }
        default: return;
      }
      event.preventDefault();
    };
    window.addEventListener('keydown', handler, { capture: true });
    return () => window.removeEventListener('keydown', handler, { capture: true });
  }, [activeTab, fitCanvas, images.length, isDirty, isSaving, openConversation, saveProject, saveProjectAs, setSelectedIdx, undo, redo, shortcuts]);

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

  const handleSetPageBlank = async (target: PageImageMenuTarget) => {
    const current = getMenuPageTarget(target);
    if (!current || !canSetStoryPageBlank(current.snapshot.state, current.index)) return;
    const { snapshot, index, pageId } = current;
    try {
      const confirmed = await confirmDialog(t(index === 0 ? 'sidebar.setCoverBlankConfirm' : 'sidebar.setBlankConfirm'), {
        title: t('sidebar.setBlank'), kind: 'warning', okLabel: t('sidebar.setBlank'), cancelLabel: t('common.cancel'),
      });
      if (!confirmed) return;
      const updated = updateProjectState(setStoryPageBlank(snapshot.state, index),
        { workspaceId: snapshot.workspace_id, expectedLastModified: snapshot.state.last_modified });
      if (updated && getSelectedPageId(updated) === pageId) clearCanvasSelection();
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

  const handleRedrawArtwork = (target: ArtworkTarget) => {
    if (!isCodexAvailable || !resolveArtworkTarget(getProjectSnapshot(), target)) return;
    if (target.regionId) selectRegionId(target.pageId, target.regionId);
    else { selectPageId(target.pageId); setSelectedObject(null); }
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
        openImagePublication={openImagePublication}
        webPublicationProgress={webPublicationProgress}
        isPublicationExportBusy={publicationBusy}
        markPublications={watermarkOptions.enabled}
        openWatermarkSettings={() => setIsWatermarkSettingsOpen(true)}
        openWatermarkVerification={() => setIsWatermarkVerificationOpen(true)}
        openPublicationMetadata={() => setIsPublicationMetadataOpen(true)}
        hasPublicationMetadata={hasPublicationMetadata(activeProjectState?.publication_metadata)}
        openProjectConfiguration={() => setIsProjectConfigurationOpen(true)}
        openAppSettings={openSettings}
      />

      {/* Main Area */}
      <div ref={editorWorkspace} className={`${activeTab === 'edit' ? 'flex' : 'hidden'} flex-1 overflow-hidden relative`}>
          {/* Left Sidebar: Pages/Thumbnails */}
          <LeftSidebar
            active={activeTab === 'edit'}
            isLeftOpen={isLeftOpen}
            setIsLeftOpen={setIsLeftOpen}
            workspaceId={activeWorkspaceId}
            pageIds={pageIds}
            pageActivity={pageActivity}
            selectedIdx={selectedIdx}
            selectPageId={selectPageId}
            handleExportImage={openImagePublication}
            handleCopyToClipboard={handleCopyToClipboard}
            getPageMenuInfo={getPageMenuInfo}
            handleCopyArtwork={target => { void handleCopyArtwork(target); }}
            onTransferArtwork={openArtworkTransfer}
            handlePasteArtwork={handlePasteArtwork}
            handleImportArtwork={handleImportArtwork}
            handleClearPageArtwork={handleClearPageArtwork}
            handleSetPageBlank={target => { void handleSetPageBlank(target); }}
            onVersionHistory={openVersionHistory}
            isImporting={localImport.busy || isSaving || !isLoaded}
            isCopying={isCopyingArtwork}
            pageSettings={projectState?.page_settings}
            hasTitle={Boolean(projectState && hasStoryTitle(getProjectLanguage(projectState, defaultContentLanguage).script))}
            backCoverIndex={projectState && isBackCoverPage(projectState, images.length - 1) ? images.length - 1 : undefined}
            storyPages={storyPages}
            storyPlaceholders={storyPlaceholders}
          />
          {/* Center: Main Canvas */}
          <main data-canvas-workspace tabIndex={-1} className="canvas-workspace flex min-h-0 flex-1 flex-col overflow-hidden bg-card">
            <div className="flex h-11 shrink-0 items-center justify-center gap-1 px-2"
              role="group" aria-label={t('rightSidebar.canvasTools')} data-canvas-tools>
              {([
                { tool: 'text', label: 'rightSidebar.canvasTextTool', hint: 'rightSidebar.canvasTextToolHint', Icon: Type },
                { tool: 'image', label: 'rightSidebar.canvasImageTool', hint: 'rightSidebar.canvasImageToolHint', Icon: ImageIcon },
                { tool: 'layout', label: 'layout.title', hint: 'layout.dragHint', Icon: LayoutTemplate },
                { tool: 'decoration', label: 'decoration.title', hint: 'decoration.hint', Icon: Shapes },
              ] as const).map(({ tool, label, hint, Icon }) => (
                <button key={tool} type="button" data-canvas-tool={tool}
                  aria-pressed={activeCanvasTool === tool}
                  aria-controls="canvas-tool-panel"
                  title={t(hint)}
                  disabled={!selectedPage}
                  onClick={() => openCanvasTool(tool)}
                  className={`flex min-w-0 items-center gap-1.5 rounded-md border border-transparent px-2.5 py-1.5 text-xs font-medium text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary disabled:cursor-not-allowed disabled:opacity-40 ${activeCanvasTool === tool ? 'border-border bg-muted !text-foreground' : ''}`}>
                  <Icon size={15} className="shrink-0" aria-hidden="true" />
                  <span className="truncate">{t(label)}</span>
                </button>
              ))}
            </div>
            <div className="canvas-workspace-body min-h-0 min-w-0 flex-1 overflow-hidden bg-muted">
              <div ref={viewportRef} data-canvas-viewport data-canvas-pan-ready={canvasCanPan || undefined}
                {...canvasPan.handlers} onClick={event => {
                if (event.button !== 0 || !(event.target instanceof Element)) return;
                const region = event.target.closest<HTMLElement>('[data-composition-region], [data-decoration-target], [data-region-handle]');
                if (region) region.focus({ preventScroll: true });
                else if (!event.target.closest('button, input, textarea, select, [contenteditable]') && window.getSelection()?.isCollapsed !== false) {
                  if (regionSelectionCanClear && !event.target.closest('[data-composition-canvas]')) clearCanvasSelection();
                  event.currentTarget.closest<HTMLElement>('[data-canvas-workspace]')?.focus({ preventScroll: true });
                }
                if (regionSelectionCanClear && !event.target.closest('[data-storybook-page-canvas]')) clearCanvasSelection();
              }} className={`canvas-viewport relative min-h-0 min-w-0 overflow-auto p-4 lg:p-8 ${canvasPan.panning
                ? 'cursor-grabbing select-none [&_*]:!cursor-grabbing' : canvasCanPan ? 'cursor-grab' : ''}`}>
                <div className="grid min-h-full min-w-full w-max place-items-center">
                {selectedIdx !== null && images[selectedIdx] ? (
                  <div className="canvas-page-frame" style={{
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
                      {selectedPlaceholder && !composed && activeCanvasTool !== 'text' && activeCanvasTool !== 'layout'
                        && activeCanvasTool !== 'decoration' && selectedComposition ? (
                        <div className="absolute inset-0" onContextMenu={event => openCanvasArtworkMenu(event)}>
                          <StudioBlankPage {...selectedPlaceholder}
                            onEditImage={() => {
                              const region = compositionRegions(selectedComposition).find(item => item.kind === 'image');
                              if (region) openRegionTool(region);
                            }} onEditText={() => {
                              const region = compositionRegions(selectedComposition).find(item => item.kind === 'text' && item.slot === 1);
                              if (region) openRegionTool(region);
                            }} />
                        </div>
                      ) : selectedPage && selectedComposition && selectedPageId && (
                        <CompositionCanvas key={`${selectedPageId}/${resolvedContentLanguage}`} page={selectedPage} composition={selectedComposition}
                          scale={canvasScale} tool={activeCanvasTool}
                          selectedRegionId={activeCanvasTool ? inspectorRegionId : selectedRegionId}
                          decorationSelection={activeCanvasTool && decorations.length > 0 ? { id: selectedDecoration?.id ?? null,
                            select: selectDecoration, commit: changeDecoration, remove: removeDecoration } : undefined}
                          editingPlaceholder={Boolean(selectedPlaceholder && !composed && activeCanvasTool === 'text')}
                          textRegionRects={textRegionRects}
                          onSelect={selectCanvasRegion} onClearSelection={regionSelectionCanClear ? clearCanvasSelection : undefined}
                          onOpenTool={openRegionTool} onRemoveRegion={removeRegion} onRectCommit={commitRegionRect} onRotationCommit={commitRegionRotation}
                          onContextMenu={event => {
                            const element = event.target instanceof Element ? event.target : null;
                            if (element?.closest('[data-region-kind="decoration"]')) {
                              event.preventDefault();
                              const id = element.closest<HTMLElement>('[data-decoration-target]')?.dataset.decorationTarget;
                              if (id) selectDecoration(id);
                              return;
                            }
                            const regionId = element?.closest<HTMLElement>('[data-composition-region]')?.dataset.compositionRegion
                              ?? element?.closest<HTMLElement>('[data-resize-region]')?.dataset.resizeRegion
                              ?? element?.closest<HTMLElement>('[data-image-region]')?.dataset.imageRegion;
                            const region = compositionRegions(selectedComposition).find(item => item.id === regionId);
                            if (region) selectCanvasRegion(region);
                            else clearCanvasSelection();
                            openCanvasArtworkMenu(event, region);
                          }} />
                      )}
                    </div>
                  </div>
                ) : images.length === 0 && isLoaded ? (
                  <div className="flex flex-col items-center gap-4 text-center">
                    <BookOpen size={30} className="text-muted-foreground" aria-hidden="true" />
                    <h1 className="text-base font-medium">{t('studio.emptyTitle')}</h1>
                    <div className="flex flex-wrap justify-center gap-2 text-sm">
                      <button type="button" onClick={openScript} data-empty-open-script
                        className="rounded-md bg-primary px-3 py-2 font-medium text-primary-foreground hover:bg-primary/90">
                        {t('rightSidebar.openScript')}
                      </button>
                      <button type="button" onClick={() => openConversation('manuscript')}
                        className="rounded-md border border-border bg-background px-3 py-2 hover:bg-card">
                        {t('studio.pasteManuscript')}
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
            </div>
          </main>

          {canvasMenuTarget && (
            <PageImageContextMenu
              target={canvasMenuTarget}
              origin="canvas"
              isAiAvailable={isCodexAvailable}
              printOnly={Boolean(projectState && isPagePrintOnly(projectState, canvasMenuTarget.index))}
              onTogglePrintOnly={togglePagePrintOnly}
              onCopyArtwork={target => { void handleCopyArtwork(target); }}
              onTransferArtwork={openArtworkTransfer}
              onPasteArtwork={handlePasteArtwork}
              onImportArtwork={handleImportArtwork}
              importDisabled={localImport.busy || isSaving}
              copyDisabled={isCopyingArtwork}
              onClearArtwork={handleClearArtwork}
              onDismiss={() => setCanvasContextMenu(null)}
              onRedrawArtwork={handleRedrawArtwork}
              onExportArtwork={target => { void handleExportArtwork(target); }}
              onVersionHistory={target => openVersionHistory(target.pageId)}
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
              tool={canvasTool}
              decorationPanel={canvasTool === 'decoration' && selectedPageId && selectedPage && selectedComposition
                ? <DecorationInspector key={selectedPageId} pageId={selectedPageId} layers={decorations} selected={selectedDecoration}
                  onSelect={selectDecoration} onClearSelection={clearCanvasSelection} onAdd={addDecoration} onChange={changeDecoration}
                  onRemove={removeDecoration} onReorder={reorderDecoration}
                  onRestore={id => editCurrentDecorations(layers => layers.map(layer => layer.id === id ? restoreDecorationSource(layer) : layer))}
                  onSendToPaint={layer => { void decorationExchange.startPaint(selectedPageId, selectedPage, selectedComposition, layer); }}
                  exchange={decorationExchange} canGenerate={isCodexAvailable} candidateUrl={assets.generated} /> : undefined}
              projectState={activeProjectState}
              updateProjectState={updateActiveProjectState}
              setGlobalScript={setGlobalScript}
              onFormatCaption={formatCaption}
              onEditTextGroups={operation => {
                if (!selectedPageId) return false;
                try {
                  const { regionId } = changePageTextGroups(selectedPageId, operation, globalScript, globalScript);
                  openCaptionEditor(selectedPageId, regionId);
                  return true;
                } catch (error) {
                  alert(localizeAppError(error));
                  return false;
                }
              }}
              contentLanguage={resolvedContentLanguage}
              selectedIdx={selectedIdx}
              selectedRegionId={inspectorRegionId}
              getSelectedPageId={getSelectedPageId}
              getSelectedRegionId={getInspectorRegionId}
              imageMeta={imgMeta}
              isAiAvailable={isAiAvailable}
              isCodexAvailable={isCodexAvailable}
              onAskAiText={() => {
                if (composed && selectedPageId && inspectorRegionId) {
                  selectRegionId(selectedPageId, inspectorRegionId);
                  openIllustrationConversation(selectedPageId, inspectorRegionId);
                } else openConversation('composer');
              }}
              systemFonts={systemFonts}
              extractedColors={extractedColors}
              composition={selectedComposition}
              storyPage={selectedPage}
              textRegionRects={textRegionRects}
              composed={composed}
              onSelectRegion={selectCanvasRegion}
              onClearSelection={clearCanvasSelection}
              onTextVisibilityChange={setCurrentPageTextVisible}
              onOpenRegionTool={openRegionTool}
              onRemoveRegion={removeRegion}
              onEditRegions={editRegions}
              onRectCommit={commitRegionRect}
              onSetLayout={chooseLayout}
              onAddRegion={addRegion}
              onRedrawArtwork={handleRedrawArtwork}
              onAskAiLayout={() => openConversation('composer')}
              onImportArtwork={handleImportArtwork}
              onCopyArtwork={target => { void handleCopyArtwork(target); }}
              onClearArtwork={handleClearArtwork}
              onPasteArtwork={handlePasteArtwork}
              isImporting={localImport.busy || isSaving}
              isCopying={isCopyingArtwork}
            />}
            conversation={modeControlHost => projectState && activeWorkspaceId && (
              <StudioDock
                workspaceId={activeWorkspaceId}
                modeControlHost={modeControlHost}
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
                openScriptRequest={conversationRequests.script}
                onStageScriptDraft={stageScriptDraft}
                openRedrawRequest={conversationRequests.redraw}
                openIllustrationNotification={conversationRequests.illustrationNotification}
                onRevealConversation={showConversation}
                scriptPanel={<ScriptPanel key={activeWorkspaceId} project={projectState} value={globalScript} apply={applyScriptDraft}
                  applyPageText={setGlobalScript} changeStructure={changeScriptStructure} selectedPageId={selectedPageId} onSelectPage={selectPageId}
                  changeTextGroups={(pageId, operation, script, expected) => changePageTextGroups(pageId, operation, script, expected).slot}
                  request={conversationRequests.scriptDraft} onCursorChange={setSelectedIdx} onSwitchLanguage={setActiveContentLanguage}
                  contentLanguage={resolvedContentLanguage} />}
                onActivityChange={setStudioActivity}
                onPageActivityChange={setPageActivity}
                models={models}
                polishModel={aiSettings.agyEnabled ? aiSettings.polishModel : null}
                onSettings={() => openSettings('ai')}
                onImportImages={() => { void chooseLocalFiles(); }}
                onCopyArtwork={target => { void handleCopyArtwork(target); }}
                onClearArtwork={handleClearArtwork}
                selectPage={setSelectedIdx}
                selectPageId={selectPageId}
                onSwitchContentLanguage={setActiveContentLanguage}
                showPageSelector={!isLeftOpen}
                onEditCaption={openCaptionEditor}
                undo={undo}
                canUndo={canUndo}
                getProjectSnapshot={getProjectSnapshot}
                prepareGeneration={prepareGeneration}
                transferArtwork={(operation, expectedLastModified, signal) => transferArtwork(operation, {
                  workspaceId: activeWorkspaceId, expectedLastModified, signal,
                })}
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
          <p className="text-lg font-medium">{t(localImport.dragging === 'artwork' ? 'imageImport.dropReplace' : 'imageImport.dropChooseTarget')}</p>
        </div>
      )}
      <div className="absolute top-14 right-4 z-40 flex max-w-md flex-col items-end gap-2 pointer-events-none">
      {clipboardNotice && !(showVersionHistory && clipboardNotice.kind === 'trash') && <div role="status" data-clipboard-copy-state={clipboardNotice.state}
        className="rounded-lg border border-border bg-card p-2.5 text-sm shadow-lg">
        {clipboardNoticeText(clipboardNotice)}
      </div>}
      {(localImport.busy || localImport.feedback) && (
        <div role="status" className="pointer-events-auto rounded-lg border border-border bg-card p-3 text-sm shadow-lg">
          {localImport.busy ? t('imageImport.importing') : localImport.feedback && <>
            <button type="button" onClick={localImport.dismissFeedback} className="float-right ml-4 text-muted-foreground hover:text-foreground" aria-label={t('common.close')}>×</button>
            {localImport.feedback.error ? localizeAppError(localImport.feedback.error) : <>
              {localImport.feedback.added > 0 && <p>{t('imageImport.replaced', { count: localImport.feedback.added })}</p>}
              {localImport.feedback.duplicates > 0 && <p>{t('imageImport.unchanged', { count: localImport.feedback.duplicates })}</p>}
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
            aiEnabled: studioEnabled,
            models,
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
      <EditorStatusBar image={imgMeta}
        edition={isLoaded ? { languages: contentLanguages, language: resolvedContentLanguage, onChange: setActiveContentLanguage } : undefined}
        zoom={activeTab === 'edit' ? { ...MANUAL_ZOOM_RANGE, scale: canvasScale, onChange: setCanvasScale, onFit: fitCanvas } : undefined} />

      {projectState && activeWorkspaceId && artworkTransferSource?.workspaceId === activeWorkspaceId && <ArtworkTransferDialog
        key={activeWorkspaceId} source={artworkTransferSource} state={projectState} language={resolvedContentLanguage}
        pages={storyPages} pageIds={pageIds} imageUrl={workspaceImageUrl}
        onClose={() => setArtworkTransferSource(undefined)}
        onTransfer={async (operation, expectedLastModified) => {
          const completed = await transferArtwork(operation, { workspaceId: activeWorkspaceId, expectedLastModified });
          setArtworkTransferSource(undefined);
          selectPageId(completed.to.pageId);
          if (completed.to.regionId) selectRegionId(completed.to.pageId, completed.to.regionId);
        }}
      />}

      {showVersionHistory && activeWorkspaceId && <VersionHistoryDialog
        key={activeWorkspaceId} workspaceId={activeWorkspaceId} currentPageId={selectedPageId}
        initialPageId={versionHistory?.pageId} language={resolvedContentLanguage} imageUrl={workspaceImageUrl}
        trashedImages={trashedImages} onCopyTrash={handleCopyTrash} copyDisabled={isCopyingArtwork}
        copyMessage={clipboardNotice?.kind === 'trash' ? clipboardNoticeText(clipboardNotice) : undefined}
        onRestore={pageId => { selectPageId(pageId); }}
        onClose={() => setVersionHistory(undefined)}
      />}

      {activeProjectState && (
        <PublicationMetadataDialog
          open={isPublicationMetadataOpen}
          projectState={activeProjectState}
          fixedLanguage={resolvedContentLanguage}
          onClose={() => setIsPublicationMetadataOpen(false)}
          onSave={(publicationMetadata) => updateActiveProjectState({ publication_metadata: publicationMetadata })}
        />
      )}

      {isWatermarkSettingsOpen && <PublicationWatermarkSettingsDialog options={watermarkOptions}
        onApply={options => { setWatermarkOptions(options); setIsWatermarkSettingsOpen(false); }}
        onClose={() => setIsWatermarkSettingsOpen(false)} />}
      {isWatermarkVerificationOpen && <PublicationWatermarkDialog onClose={() => setIsWatermarkVerificationOpen(false)} />}
      {imagePublicationPlan && <PublicationImagesDialog plan={imagePublicationPlan} watermark={watermarkOptions}
        isCurrent={() => getProjectSnapshot()?.workspace_id === imagePublicationPlan.workspaceId}
        onClose={() => setImagePublicationPlan(null)}
        onComplete={(result, kind) => {
          setImagePublicationPlan(null);
          void showPublicationExportSuccess(t('imageExport.success', { path: result.path }),
            result.watermarkCode, imagePublicationPlan.project.project_name, kind);
        }} />}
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
