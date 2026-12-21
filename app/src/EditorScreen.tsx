import { version as appVersion } from '../package.json';
import { useEffect, useState, useMemo, useRef, useCallback, type SetStateAction } from 'react';
import { invoke } from '@tauri-apps/api/core';
import type { DragEndEvent } from '@dnd-kit/core';
import { save } from '@tauri-apps/plugin-dialog';
import { writeFile } from '@tauri-apps/plugin-fs';
import { writeImage } from '@tauri-apps/plugin-clipboard-manager';
import { Image as TauriImage } from '@tauri-apps/api/image';
import { Image as ImageIcon, BookOpen, Info, LayoutTemplate, Type, XOctagon, Trash2, ArchiveRestore, ZoomIn } from 'lucide-react';
import { getPaletteSync } from 'colorthief';
import { useTranslation } from 'react-i18next';
import { useProject } from './ProjectContext';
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
import { compositionRegions, sameRegionRect, type CompositionRegion } from './components/canvas-tools/compositionGeometry';
import { ProjectConfigurationDialog } from './components/ProjectConfigurationDialog';
import { ScriptPanel } from './components/right-sidebar/ScriptPanel';
import './components/canvasWorkspace.css';
import { PageImageContextMenu, type PageImageMenuTarget } from './components/PageImageContextMenu';
import { AiIntegrationDialog } from './components/ai/AiIntegrationDialog';
import { useAiSettings } from './components/ai/aiSettings';
import { waitForProjectFonts } from './utils/fonts';
import { StoryTextOverlay } from './components/StoryTextOverlay';
import {
  buildStoryPages,
  getDefaultExportFilename,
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
  getFrontMatterPageCount,
  getPageInsertionIndex,
  getPageInsertionRange,
  hasPlannedPages,
  insertBlankPage,
  insertPages,
  insertStoryPage,
  movePage,
  setStoryPageBlank,
  type PageInsertionDirection,
  type PageInsertionKind,
} from './editor/pageCollection';
import { planAnchoredImageImport, type ImageImportAnchor, type ImageImportMode, type ImportedImage } from './editor/localImageImport';
import { useLocalImageImport } from './editor/useLocalImageImport';
import { getStoryboard } from './project/storyboard';
import { applyPageRegionEdits, getPageComposition, getPageRegionText, newPageRegionId, regionTextKey, requiresPageComposition, setPageLayout } from './project/pageComposition';
import { reconcileExternalProject } from './project/reconcile';
import { canAutoSizeCanvas, DEFAULT_CANVAS_SIZE } from './project/canvasSize';
import { useStudioBridge } from './storyboard/useStudioBridge';
import type { StudioActivity } from './storyboard/contract';
import { workspaceImageUrl } from './storyboard/preview';
import { loadPreviewImage } from './editor/imagePreview';
import { StudioDock } from './components/studio/StudioDock';
import { StudioBlankPage, type StudioBlankPageProps } from './components/studio/StudioBlankPage';
import { useStudioModels } from './components/studio/studioModels';
import { getElectronicStoryPageCount, isBackCoverPage, isPagePrintOnly, isStoryDraftPlaceholder, setPagePrintOnly } from './project/pageSettings';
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

export default function EditorScreen() {
  const { t, i18n } = useTranslation();
  const {
    settings: aiSettings,
    setEnabled: setAiEnabled,
    setProvider: setAiProvider,
  } = useAiSettings();
  const studioEnabled = aiSettings.enabled && aiSettings.provider === 'codex';
  const models = useStudioModels(studioEnabled);
  const isAiAvailable = studioEnabled && models.catalog.length > 0;
  const {
    activeWorkspaceId, projectState, getProjectSnapshot, updateProjectState,
    prepareGeneration,
    saveProject, saveProjectAs, closeProject, currentProjectPath, isDirty,
    undo, redo, canUndo, canRedo, isSaving, saveProgress,
  } = useProject();
  const images = useMemo(() => projectState?.visible_images.map(workspaceImageUrl) || [], [projectState?.visible_images]);
  const trashedImages = useMemo(() => projectState?.trashed_images.map(workspaceImageUrl) || [], [projectState?.trashed_images]);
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
  const [canvasContextMenu, setCanvasContextMenu] = useState<PageImageMenuTarget | null>(null);
  const canvasMenuIndex = canvasContextMenu?.pageId ? pageIds.indexOf(canvasContextMenu.pageId) : canvasContextMenu?.index ?? -1;
  const canvasMenuTarget = canvasContextMenu && images[canvasMenuIndex] === canvasContextMenu.id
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
  }, [activeWorkspaceId, getProjectSnapshot, updateProjectState]);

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
  }, [activeProjectState, images]);

  // Compute text overlay info for thumbnails — Cover/Title only
  const textOverlays = useMemo(() => {
    const result: Record<number, import('./utils/storyPageRenderer').StoryTextLayer[]> = {};

    storyPages.filter(page => page.role !== 'body').forEach(page => {
      if (page.textLayers.length === 0) return;
      result[page.index] = page.textLayers;
    });

    return result;
  }, [storyPages]);

  const selectedPage = selectedIdx !== null ? storyPages[selectedIdx] : undefined;
  const composed = Boolean(selectedPage?.imageLayers);
  const storyPlaceholders = useMemo(() => {
    const result: Record<number, StudioBlankPageProps> = {};
    if (!projectState) return result;
    const scenes = projectState.storyboard?.scenes;
    for (const page of storyPages) {
      if (!isStoryDraftPlaceholder(page.image.source, page.role)) continue;
      const label = isBackCoverPage(projectState, page.index) ? t('studio.backCover') : page.role === 'cover' ? t('studio.cover') : page.role === 'title' ? t('studio.titlePage')
        : t('studio.page', { number: page.index - Number(parsedStory.hasTitle) });
      result[page.index] = { label, text: parsedStory.pageText.get(page.index) || '', scene: scenes?.[pageIds[page.index]] || '' };
    }
    return result;
  }, [pageIds, parsedStory, projectState, storyPages, t]);
  const selectedPlaceholder = selectedIdx === null ? undefined : storyPlaceholders[selectedIdx];
  if (!images.length && rightWorkspace.tool) setRightWorkspace({ tool: null, active: 'conversation' });
  const canvasTool = images.length ? rightWorkspace.tool : null;
  const canvasToolActive = canvasTool !== null && rightWorkspace.active === 'tool';
  const activeCanvasTool = isRightOpen && canvasToolActive ? canvasTool : null;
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
      const updated = updateProjectState(setPageLayout(snapshot.state, selectedPageId, preset), {
        workspaceId: snapshot.workspace_id, expectedLastModified: snapshot.state.last_modified,
      });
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
  const openCanvasTool = (tool: CanvasTool) => {
    if (!selectedPageId) return;
    const regions = selectedComposition ? compositionRegions(selectedComposition) : [];
    if (tool === 'layout' || composed) {
      const eligible = tool === 'layout' ? regions : regions.filter(region => region.kind === tool);
      if (!eligible.some(region => region.id === selectedRegionId)) {
        if (eligible[0]) selectRegionId(selectedPageId, eligible[0].id);
        else clearRegionSelection();
      }
    } else clearRegionSelection();
    setIsRightOpen(true);
    setRightWorkspace({ tool, active: 'tool' });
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
    if (!current || !sameRegionRect(current.rect, region.rect)) return;
    const local = region.kind === 'text' && getProjectLanguage(snapshot.state, resolvedContentLanguage).region_text_overrides?.[regionTextKey(selectedPageId, region.id)]?.rect;
    editRegions([{ id: region.id, kind: region.kind, action: 'update', ...(local ? { language_rect: rect } : { rect }) }]);
  };
  const askAiRegion = (region: CompositionRegion) => {
    if (!selectedPageId || !isAiAvailable) return;
    selectRegionId(selectedPageId, region.id);
    openIllustrationConversation(selectedPageId, region.id);
  };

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
    if (from >= 0 && to >= 0 && from !== to && hasPlannedPages(state) && from < getFrontMatterPageCount(state)) {
      warnAboutFrontMatter();
      return;
    }
    updateProjectState(movePage(state, from, to), { workspaceId: snapshot.workspace_id });
  }, [getProjectSnapshot, updateProjectState, warnAboutFrontMatter]);

  const handleDragEnd = useCallback((event: DragEndEvent) => {
    if (event.over && event.active.id !== event.over.id) movePageById(String(event.active.id), String(event.over.id));
  }, [movePageById]);

  const handleMoveToTop = useCallback((index: number) => {
    if (pageIds[index]) movePageById(pageIds[index], pageIds[0]);
  }, [movePageById, pageIds]);

  const handleMoveToBottom = useCallback((index: number) => {
    if (pageIds[index]) movePageById(pageIds[index], pageIds[pageIds.length - 1]);
  }, [movePageById, pageIds]);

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

      setElectronicPdfProgress({ current: 0, total: getElectronicPdfPageCount(exportState) });
      await waitForProjectFonts(exportState);
      const pdfBytes = await generateElectronicPdf(exportState, setElectronicPdfProgress);
      await writeElectronicPdf(filePath, pdfBytes, electronicPdfSettings, secrets);
      alert(t('export.electronicSuccess', { path: filePath }));
    } catch (error) {
      logger.error('Electronic PDF export failed', error);
      alert(t('export.electronicFailure', { error: localizeAppError(error) }));
    } finally {
      setElectronicPdfProgress(null);
    }
  }, [activeProjectState, electronicPdfProgress, t, webPublicationProgress]);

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
  }, [electronicPdfProgress, images, isElectronicPdfExportOpen, projectState, requestPublicationExport, t, webPublicationProgress]);

  const getMenuStoryPage = useCallback((id: string, index: number, pageId?: string) => {
    const snapshot = getProjectSnapshot();
    if (!snapshot || snapshot.workspace_id !== activeWorkspaceId) return undefined;
    const at = pageId ? getStoryboard(snapshot.state).page_ids.indexOf(pageId) : index;
    const source = snapshot.state.visible_images[at];
    if (!source || workspaceImageUrl(source) !== id) return undefined;
    const state = resolveProjectLanguageState(snapshot.state, resolvedContentLanguage);
    return { snapshot, state, page: buildStoryPages(state, state.visible_images.map(workspaceImageUrl), workspaceImageUrl)[at] };
  }, [activeWorkspaceId, getProjectSnapshot, resolvedContentLanguage]);

  const handleExportImage = useCallback(async (id: string, idx: number, pageId?: string) => {
    const target = getMenuStoryPage(id, idx, pageId);
    if (!target) return;
    const composedPage = Boolean(target.page.imageLayers);
    if (!composedPage && id.startsWith('blank://')) {
      alert(t('export.blankPageExport'));
      return;
    }
    let canvas: HTMLCanvasElement | undefined;
    try {
      const ext = composedPage ? 'png' : id.split('.').pop()?.toLowerCase() || 'jpg';
      const filePath = await save({
        filters: [{ name: t('common.imageFile'), extensions: composedPage ? ['png'] : ['jpg', 'jpeg', 'png', 'webp'] }],
        defaultPath: `page_${idx}.${ext}`,
      });
      if (!filePath) return;
      const current = getProjectSnapshot();
      if (current?.workspace_id !== target.snapshot.workspace_id || current.state.last_modified !== target.snapshot.state.last_modified) throw new Error('STALE_PROJECT_STATE');
      let blob: Blob;
      if (composedPage) {
        await waitForProjectFonts(target.state);
        canvas = await renderStoryPageToCanvas(target.page, undefined, undefined, true);
        const output = await new Promise<Blob | null>(resolve => canvas!.toBlob(resolve, 'image/png'));
        if (!output) throw new Error(t('errors.canvasUnavailable'));
        blob = output;
      } else {
        const response = await fetch(id);
        if (!response.ok) throw new Error(`Could not read image (${response.status})`);
        blob = await response.blob();
      }
      if (getProjectSnapshot()?.workspace_id !== target.snapshot.workspace_id) throw new Error('PROJECT_WORKSPACE_CHANGED');
      await writeFile(filePath, new Uint8Array(await blob.arrayBuffer()));
    } catch (error) {
      logger.error('Image export failed', error);
      alert(t('export.imageFailure', { error: localizeAppError(error) }));
    } finally {
      if (canvas) canvas.width = canvas.height = 0;
    }
  }, [getMenuStoryPage, getProjectSnapshot, t]);

  const handleCopyToClipboard = useCallback(async (id: string, idx: number, pageId?: string) => {
    const target = getMenuStoryPage(id, idx, pageId);
    if (!target) return;
    const composedPage = Boolean(target.page.imageLayers);
    if (!composedPage && id.startsWith('blank://')) {
      alert(t('export.blankPageCopy'));
      return;
    }
    let canvas: HTMLCanvasElement | undefined;
    try {
      if (composedPage) {
        await waitForProjectFonts(target.state);
        canvas = await renderStoryPageToCanvas(target.page, undefined, undefined, true);
      } else {
        const img = new Image();
        img.crossOrigin = 'anonymous';
        await new Promise((resolve, reject) => { img.onload = resolve; img.onerror = reject; img.src = id; });
        canvas = document.createElement('canvas');
        canvas.width = img.naturalWidth;
        canvas.height = img.naturalHeight;
        const context = canvas.getContext('2d');
        if (!context) throw new Error(t('errors.canvasUnavailable'));
        context.drawImage(img, 0, 0);
      }
      if (getProjectSnapshot()?.workspace_id !== target.snapshot.workspace_id) throw new Error('PROJECT_WORKSPACE_CHANGED');
      const context = canvas.getContext('2d');
      if (!context) throw new Error(t('errors.canvasUnavailable'));
      const rgba = new Uint8Array(context.getImageData(0, 0, canvas.width, canvas.height).data.buffer);
      try {
        const tauriImg = await TauriImage.new(rgba, canvas.width, canvas.height);
        await writeImage(tauriImg);
      } catch (error) {
        logger.error('Clipboard write failed', error);
        alert(t('export.clipboardPermissionFailure'));
      }
    } catch (error) {
      logger.error('Image copy failed', error);
      alert(t('export.copyFailure', { error: localizeAppError(error) }));
    } finally {
      if (canvas) canvas.width = canvas.height = 0;
    }
  }, [getMenuStoryPage, getProjectSnapshot, t]);

  const handleDelete = useCallback((url: string, originalIndex?: number) => {
    const snapshot = getProjectSnapshot();
    if (!snapshot) return;
    if (originalIndex !== undefined && images[originalIndex] !== url) return;
    const id = pageIds[originalIndex ?? images.indexOf(url)];
    const state = snapshot.state;
    const index = getStoryboard(state).page_ids.indexOf(id);
    if (index < 0) return;
    if (hasPlannedPages(state) && index < getFrontMatterPageCount(state) && state.visible_images.length > 1) {
      warnAboutFrontMatter();
      return;
    }
    updateProjectState(deletePage(state, index), { workspaceId: snapshot.workspace_id });
    if (getSelectedPageId(state) === id) {
      const remaining = getProjectSnapshot()?.state;
      if (remaining) selectPageId(getStoryboard(remaining).page_ids[0] ?? null);
    }
  }, [getProjectSnapshot, getSelectedPageId, images, pageIds, selectPageId, updateProjectState, warnAboutFrontMatter]);

  const handleOpenTrash = () => setShowTrashModal(true);

  const handleRestoreTrash = (url: string) => {
    const snapshot = getProjectSnapshot();
    if (!snapshot) return;
    const state = snapshot.state;
    const filename = state.trashed_images.find(source => workspaceImageUrl(source) === url);
    if (!filename) return;
    const restored = state.visible_images.includes(filename) ? {} : insertPages(state, getPageInsertionIndex(state, null), [{ filename }]);
    updateProjectState({ ...restored, trashed_images: state.trashed_images.filter(source => source !== filename) }, {
      workspaceId: snapshot.workspace_id,
    });
  };

  const getLocalImageImportAnchor = useCallback((): ImageImportAnchor => {
    const snapshot = getProjectSnapshot();
    if (!snapshot) return { pageId: null };
    const pageId = getSelectedPageId(snapshot.state);
    const regionId = getSelectedRegionId(snapshot.state);
    const region = pageId && regionId ? getPageComposition(snapshot.state, pageId)?.image_regions.find(item => item.id === regionId) : undefined;
    if (pageId && region) return { pageId, regionId: region.id, source: region.source };
    const index = pageId === null ? -1 : getStoryboard(snapshot.state).page_ids.indexOf(pageId);
    return { pageId, source: snapshot.state.visible_images[index] };
  }, [getProjectSnapshot, getSelectedPageId, getSelectedRegionId]);

  const handleImportedImages = useCallback((imported: ImportedImage[], anchor: ImageImportAnchor, mode: ImageImportMode) => {
    const snapshot = getProjectSnapshot();
    if (!snapshot) return { added: 0, duplicates: 0, trashed: 0 };
    const state = snapshot.state;
    const plan = planAnchoredImageImport(state, imported, anchor, mode);
    if (plan.added > 0) {
      const updated = updateProjectState(plan.updates, { workspaceId: snapshot.workspace_id });
      if (updated && plan.selectedIndex !== null) {
        const pageId = getStoryboard(updated).page_ids[plan.selectedIndex];
        if (anchor.regionId && mode !== 'new-pages') {
          if (getSelectedPageId(updated) === pageId) selectRegionId(pageId, anchor.regionId);
        } else selectPageId(pageId);
      }
    }
    return { added: plan.added, duplicates: plan.duplicates, trashed: plan.trashed };
  }, [getProjectSnapshot, getSelectedPageId, selectPageId, selectRegionId, updateProjectState]);

  const localImport = useLocalImageImport({
    workspaceId: activeWorkspaceId,
    enabled: isLoaded && activeTab === 'edit' && !isSaving && !showTrashModal
      && !isAiIntegrationOpen
      && !isElectronicPdfExportOpen && !isPublicationMetadataOpen && !isMissingMetadataPromptOpen
      && !isProjectConfigurationOpen,
    dialogTitle: t('imageImport.chooseFiles'),
    getAnchor: getLocalImageImportAnchor,
    onImported: handleImportedImages,
  });

  // Keyboard shortcuts for the conversation, saving, history, and page navigation.
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing) return;
      const shortcut = (e.metaKey || e.ctrlKey) && !e.altKey;
      const key = e.key.toLowerCase();
      const activeElement = document.activeElement as HTMLElement | null;
      const eventTarget = e.target instanceof Element ? e.target : null;
      const targets = [eventTarget, activeElement];
      const inside = (selector: string) => targets.some(target => target?.closest(selector));
      const editingText = inside('input, textarea, select') || targets.some(target => target instanceof HTMLElement && target.isContentEditable);
      if (Array.from(document.querySelectorAll('dialog[open], [aria-modal="true"], [role="dialog"]'))
        .some(dialog => dialog.getClientRects().length > 0)) return;

      if (shortcut && key === 'k') {
        e.preventDefault();
        if (!e.repeat) openConversation('composer');
        return;
      }
      // The composer drafts a message. Saving still applies to the current book.
      if (shortcut && key === 's' && (!editingText || inside('.studio-composer'))) {
        e.preventDefault();
        if (!e.repeat && isDirty && !isSaving) void saveProject();
        return;
      }
      if (editingText || inside('[data-storybook-studio]')) return;
      if (e.key.startsWith('Arrow') && inside('[role="tablist"], [role="separator"], [role="menu"], [role="listbox"], header, [data-canvas-tools], [data-canvas-tool-panel], [data-composition-region][data-guides="true"]')) return;

      if (shortcut && e.shiftKey && key === 'z') {
        e.preventDefault();
        redo();
      } else if (shortcut && key === 'z') {
        e.preventDefault();
        undo();
      } else if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') {
        e.preventDefault();
        setSelectedIdx(prev => {
            const next = (prev !== null && prev > 0) ? prev - 1 : prev;
            if (next !== null) {
                setTimeout(() => document.getElementById(`sidebar-item-${next}`)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }), 10);
            }
            return next;
        });
      } else if (e.key === 'ArrowDown' || e.key === 'ArrowRight') {
        e.preventDefault();
        setSelectedIdx(prev => {
            const next = (prev !== null && prev < images.length - 1) ? prev + 1 : prev;
            if (next !== null) {
                setTimeout(() => document.getElementById(`sidebar-item-${next}`)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }), 10);
            }
            return next;
        });
      }
    };
    window.addEventListener('keydown', handler, { capture: true });
    return () => window.removeEventListener('keydown', handler, { capture: true });
  }, [images.length, isDirty, isSaving, openConversation, saveProject, setSelectedIdx, undo, redo]);

  const insertPage = (kind: PageInsertionKind, target?: PageImageMenuTarget, direction: PageInsertionDirection = 'after') => {
    const snapshot = getProjectSnapshot();
    if (!snapshot) return;
    const state = snapshot.state;
    const id = target ? target.pageId ?? getStoryboard(state).page_ids[target.index] : getSelectedPageId(state);
    const index = id === null ? null : getStoryboard(state).page_ids.indexOf(id);
    if (target) {
      if (index === null || index < 0 || workspaceImageUrl(state.visible_images[index]) !== target.id) return;
      if (getPageInsertionIndex(state, index, direction) !== index + (direction === 'after' ? 1 : 0)) return;
    }
    const created = kind === 'blank' ? insertBlankPage(state, index, direction)
      : insertStoryPage(state, index, resolvedContentLanguage, direction);
    updateProjectState(created.updates, { workspaceId: snapshot.workspace_id });
    selectPageId(created.id);
    return created.id;
  };

  const openCodexCreate = () => {
    if (!isAiAvailable) return;
    const pageId = insertPage('story');
    if (pageId) openIllustrationConversation(pageId);
  };

  const insertRelativePage = (target: PageImageMenuTarget, direction: PageInsertionDirection, kind: PageInsertionKind) => {
    insertPage(kind, target, direction);
  };

  const setPageBlank = (target: PageImageMenuTarget) => {
    const snapshot = getProjectSnapshot();
    if (!snapshot || snapshot.workspace_id !== activeWorkspaceId) return;
    const ids = getStoryboard(snapshot.state).page_ids;
    const index = target.pageId ? ids.indexOf(target.pageId) : target.index;
    const source = snapshot.state.visible_images[index];
    if (!source || workspaceImageUrl(source) !== target.id) return;
    const updates = setStoryPageBlank(snapshot.state, index);
    if (!updates.visible_images) return;
    if (!window.confirm(t(index === 0 ? 'sidebar.setCoverBlankConfirm' : 'sidebar.setBlankConfirm'))) return;
    try {
      updateProjectState(updates, { workspaceId: snapshot.workspace_id, expectedLastModified: snapshot.state.last_modified });
      selectPageId(ids[index]);
    } catch (error) {
      alert(localizeAppError(error));
    }
  };

  const openCodexRedraw = useCallback((imageUrl: string, index: number, expectedPageId?: string) => {
    const snapshot = getProjectSnapshot();
    if (!isAiAvailable || !snapshot || snapshot.workspace_id !== activeWorkspaceId) return;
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
  }, [activeWorkspaceId, getProjectSnapshot, getSelectedPageId, getSelectedRegionId, isAiAvailable, openIllustrationConversation, selectPageId, selectRegionId, clearRegionSelection]);

  const togglePagePrintOnly = useCallback((target: PageImageMenuTarget) => {
    const snapshot = getProjectSnapshot();
    if (!snapshot || snapshot.workspace_id !== activeWorkspaceId) return;
    const index = target.pageId ? getStoryboard(snapshot.state).page_ids.indexOf(target.pageId) : target.index;
    const source = snapshot.state.visible_images[index];
    if (!source || workspaceImageUrl(source) !== target.id) return;
    updateProjectState({ page_settings: setPagePrintOnly(snapshot.state.page_settings, index, !isPagePrintOnly(snapshot.state, index)) }, {
      workspaceId: snapshot.workspace_id, expectedLastModified: snapshot.state.last_modified,
    });
  }, [activeWorkspaceId, getProjectSnapshot, updateProjectState]);

  useEffect(() => {
    if (!canvasContextMenu) return;
    const dismiss = () => setCanvasContextMenu(null);
    document.addEventListener('click', dismiss);
    return () => document.removeEventListener('click', dismiss);
  }, [canvasContextMenu]);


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
            images={images}
            pageIds={pageIds}
            selectedIdx={selectedIdx}
            setSelectedIdx={setSelectedIdx}
            isAiAvailable={isAiAvailable}
            handleDelete={handleDelete}
            handleMoveToTop={handleMoveToTop}
            handleMoveToBottom={handleMoveToBottom}
            handleExportImage={handleExportImage}
            handleCopyToClipboard={handleCopyToClipboard}
            handleOpenTrash={handleOpenTrash}
            handleDragEnd={handleDragEnd}
            handleInsertBlank={() => insertPage('blank')}
            handleInsertStoryPage={() => insertPage('story')}
            handleInsertCodex={openCodexCreate}
            insertionRange={insertionRange}
            handleInsertRelative={insertRelativePage}
            handleSetBlank={setPageBlank}
            handleImportImages={() => { void localImport.chooseFiles(); }}
            handleCreateImagePages={() => { void localImport.chooseFiles('new-pages'); }}
            handlePasteImage={() => { void localImport.pasteImage(false, 'new-pages'); }}
            isImporting={localImport.busy || isSaving || !isLoaded}
            handleRedraw={openCodexRedraw}
            pageSettings={projectState?.page_settings}
            handleTogglePrintOnly={togglePagePrintOnly}
            hasTitle={hasStoryTitle(globalScript)}
            backCoverIndex={projectState && isBackCoverPage(projectState, images.length - 1) ? images.length - 1 : undefined}
            imageAdjustments={projectState?.image_adjustments}
            textOverlays={textOverlays}
            storyPages={storyPages}
            storyPlaceholders={storyPlaceholders}
            canvasSize={canvasW}
            canvasHeight={canvasH}
          />
          {/* Center: Main Canvas */}
          <main className="canvas-workspace flex min-h-0 flex-1 flex-col overflow-hidden bg-muted">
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
              <div ref={viewportRef} className="canvas-viewport relative flex min-h-0 min-w-0 items-center justify-center overflow-hidden p-4 lg:p-8">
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
                          onSelect={selectCanvasRegion} onOpenTool={openRegionTool} onRectCommit={commitRegionRect}
                          onContextMenu={event => {
                            event.preventDefault();
                            const regionId = (event.target as Element).closest<HTMLElement>('[data-composition-region]')?.dataset.compositionRegion;
                            const region = compositionRegions(selectedComposition).find(item => item.id === regionId);
                            if (region) selectCanvasRegion(region);
                            if (selectedIdx !== null && selectedPageImageUrl) setCanvasContextMenu({ x: event.clientX, y: event.clientY, id: selectedPageImageUrl, index: selectedIdx, pageId: selectedPageId });
                          }} />
                      ) : selectedPlaceholder && !previewTextLayout ? (
                        <div className="absolute inset-0" onContextMenu={event => {
                          event.preventDefault();
                          if (selectedIdx !== null && selectedPageImageUrl) setCanvasContextMenu({ x: event.clientX, y: event.clientY, id: selectedPageImageUrl, index: selectedIdx, pageId: pageIds[selectedIdx] });
                        }}>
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
                              onContextMenu={event => {
                                event.preventDefault();
                                const source = selectedIdx === null ? null : images[selectedIdx];
                                if (!source || selectedIdx === null) return;
                                setCanvasContextMenu({
                                  x: event.clientX,
                                  y: event.clientY,
                                  id: source,
                                  index: selectedIdx,
                                  pageId: pageIds[selectedIdx],
                                });
                              }}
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
                      <button type="button" disabled={localImport.busy || isSaving} onClick={() => { void localImport.chooseFiles(); }}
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
              pageCount={images.length}
              isAiAvailable={isAiAvailable}
              composed={Boolean(storyPages[canvasMenuTarget.index]?.imageLayers)}
              printOnly={Boolean(projectState && isPagePrintOnly(projectState, canvasMenuTarget.index))}
              insertionRange={insertionRange}
              onInsert={insertRelativePage}
              onSetBlank={storyPlaceholders[canvasMenuTarget.index] ? setPageBlank : undefined}
              onTogglePrintOnly={togglePagePrintOnly}
              onDismiss={() => setCanvasContextMenu(null)}
              onRedraw={openCodexRedraw}
              onCopy={handleCopyToClipboard}
              onExport={handleExportImage}
              onDelete={id => handleDelete(id, canvasMenuTarget.index)}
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
            onCloseTool={() => {
              setRightWorkspace({ tool: null, active: 'conversation' });
              if (!composed) clearRegionSelection();
            }}
            toolPanel={<CanvasTools key={activeWorkspaceId}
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
              onAskAiText={() => openConversation('composer')}
              onRedrawImage={() => {
                if (selectedIdx !== null && selectedPageImageUrl) openCodexRedraw(selectedPageImageUrl, selectedIdx, selectedPageId ?? undefined);
              }}
              systemFonts={systemFonts}
              extractedColors={extractedColors}
              xyBounds={xyBounds}
              authorBounds={authorBounds}
              composition={selectedComposition}
              composed={composed}
              onSelectRegion={selectCanvasRegion}
              onOpenRegionTool={openRegionTool}
              onEditRegions={editRegions}
              onSetLayout={chooseLayout}
              onAddRegion={addRegion}
              onAskAiRegion={askAiRegion}
              onAskAiLayout={() => openConversation('composer')}
              onImportRegion={() => { void localImport.chooseFiles('region'); }}
              onPasteRegion={() => { void localImport.pasteImage(false, 'region'); }}
              isImporting={localImport.busy || isSaving}
            />}
            conversation={projectState && activeWorkspaceId && (
              <StudioDock
                workspaceId={activeWorkspaceId}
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
                onSettings={() => setIsAiIntegrationOpen(true)}
                onImportImages={() => { void localImport.chooseFiles(); }}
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
          requestPdfExport={requestPublicationExport}
        />
      )}

      {localImport.dragging && (
        <div className="fixed inset-0 z-50 m-3 flex items-center justify-center rounded-xl border-2 border-dashed border-primary bg-background/90 pointer-events-none">
          <p className="text-lg font-medium">{t(selectedImageRegion ? 'layout.dropArtwork' : 'imageImport.dropHere')}</p>
        </div>
      )}
      {(localImport.busy || localImport.feedback) && (
        <div role="status" className="absolute top-14 right-4 z-40 max-w-md rounded-lg border border-border bg-card p-3 text-sm shadow-lg">
          {localImport.busy ? t('imageImport.importing') : localImport.feedback && <>
            <button type="button" onClick={localImport.dismissFeedback} className="float-right ml-4 text-muted-foreground hover:text-foreground" aria-label={t('common.close')}>×</button>
            {localImport.feedback.error ? localizeAppError(localImport.feedback.error) : <>
              <p>{t('imageImport.added', { count: localImport.feedback.added })}</p>
              {localImport.feedback.duplicates > 0 && <p>{t('imageImport.duplicates', { count: localImport.feedback.duplicates })}</p>}
              {localImport.feedback.trashed > 0 && <p>{t('imageImport.trashed', { count: localImport.feedback.trashed })}</p>}
              {localImport.feedback.failures.length > 0 && <ul className="mt-1 max-h-40 overflow-y-auto text-destructive">
                {localImport.feedback.failures.map((failure, index) => <li key={index}>{failure.name}: {localizeAppError(failure.error)}</li>)}
              </ul>}
            </>}
          </>}
        </div>
      )}

      {isProjectConfigurationOpen && projectState && (
        <ProjectConfigurationDialog
          onClose={() => setIsProjectConfigurationOpen(false)}
          languageSettings={{
            languages: contentLanguages,
            activeLanguage: resolvedContentLanguage,
            defaultLanguage: defaultContentLanguage,
            projectState,
            isAiAvailable,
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
        aiEnabled={aiSettings.enabled}
        aiProvider={aiSettings.provider}
        isAiProviderAvailable={isAiAvailable}
        onAiEnabledChange={setAiEnabled}
        onAiProviderChange={setAiProvider}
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
          <div className="bg-card border border-border shadow-2xl rounded-xl w-full max-w-4xl max-h-[80vh] flex flex-col">
            <div className="p-4 border-b border-border flex justify-between items-center">
              <div className="flex items-center gap-2 text-red-500">
                <Trash2 size={20} />
                <h2 className="font-bold text-lg">{t('editor.trashWithCount', { count: trashedImages.length })}</h2>
              </div>
              <button onClick={() => setShowTrashModal(false)} className="p-2 hover:bg-muted rounded-full" title={t('editor.closeTrash')} aria-label={t('editor.closeTrash')}>
                <XOctagon size={20} className="text-muted-foreground" />
              </button>
            </div>
            <div className="p-6 flex-1 overflow-y-auto">
              {trashedImages.length === 0 ? (
                <div className="flex items-center justify-center h-full text-muted-foreground">
                  {t('editor.trashEmpty')}
                </div>
              ) : (
                <div className="grid grid-cols-4 gap-4">
                  {trashedImages.map((url) => (
                    <div key={url} className="relative group rounded-lg overflow-hidden border border-border">
                      <img src={url} alt="Trashed" className="w-full aspect-square object-cover opacity-60 grayscale hover:grayscale-0 hover:opacity-100 transition-all" />
                      <button 
                        onClick={() => handleRestoreTrash(url)}
                        className="absolute inset-0 m-auto w-10 h-10 bg-emerald-500 text-white rounded-full flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity shadow-lg"
                        title={t('editor.restoreImage')}
                      >
                        <ArchiveRestore size={20} />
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
