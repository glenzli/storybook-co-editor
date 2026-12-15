import { TextDesignDialog } from './components/ai/TextDesignDialog';
import { candidatePatch } from './text-design/candidates';
import { version as appVersion } from '../package.json';
import { useEffect, useState, useMemo, useRef, useCallback, type SetStateAction } from 'react';
import { invoke } from '@tauri-apps/api/core';
import type { DragEndEvent } from '@dnd-kit/core';
import { save } from '@tauri-apps/plugin-dialog';
import { writeFile } from '@tauri-apps/plugin-fs';
import { writeImage } from '@tauri-apps/plugin-clipboard-manager';
import { Image as TauriImage } from '@tauri-apps/api/image';
import { Image as ImageIcon, BookOpen, Info, XOctagon, Trash2, ArchiveRestore, ZoomIn } from 'lucide-react';
import { getPaletteSync } from 'colorthief';
import { useTranslation } from 'react-i18next';
import { useProject } from './ProjectContext';
import type { ElectronicPdfSettings, ProjectState } from './project/model';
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
import { RightSidebar, type RightSidebarTab } from './components/RightSidebar';
import { PageImageContextMenu, type PageImageMenuTarget } from './components/PageImageContextMenu';
import { AiIntegrationDialog } from './components/ai/AiIntegrationDialog';
import { CodexImageDialog, type CodexImageRequest } from './components/ai/CodexImageDialog';
import { useAiSettings } from './components/ai/aiSettings';
import { waitForProjectFonts } from './utils/fonts';
import { StoryTextOverlay } from './components/StoryTextOverlay';
import {
  buildStoryPages,
  getDefaultExportFilename,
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
  hasPlannedPages,
  insertPages,
  insertStoryPage,
  movePage,
} from './editor/pageCollection';
import { planImageImport, type ImportedImage } from './editor/localImageImport';
import { useLocalImageImport } from './editor/useLocalImageImport';
import { getStoryboard, isStoryPlaceholder, newStoryPageId } from './project/storyboard';
import { reconcileExternalProject } from './project/reconcile';
import { canAutoSizeCanvas, DEFAULT_CANVAS_SIZE } from './project/canvasSize';
import { useStudioBridge } from './storyboard/useStudioBridge';
import type { StudioActivity } from './storyboard/contract';
import { workspaceImageUrl } from './storyboard/preview';
import { loadPreviewImage } from './editor/imagePreview';
import { StudioDock } from './components/studio/StudioDock';
import { StudioBlankPage, type StudioBlankPageProps } from './components/studio/StudioBlankPage';
import { useStudioModels } from './components/studio/studioModels';
import { getElectronicStoryPageCount, setPagePrintOnly } from './project/pageSettings';
import {
  exportWebPublication,
  getWebPublicationPageCount,
  type PublicationExportProgress,
} from './publication/export';

const logger = createLogger('App');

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
  const [selection, setSelection] = useState<{ workspaceId: string; pageId: string | null } | null>(null);
  const selectionRef = useRef<typeof selection>(null);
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
  }, [getProjectSnapshot]);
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
  const [rightPane, setRightPane] = useState({ workspaceId: activeWorkspaceId, tab: 'script' as RightSidebarTab, composer: 0, manuscript: 0 });
  const { tab: rightTab } = rightPane;
  if (rightPane.workspaceId !== activeWorkspaceId) {
    setRightPane({ workspaceId: activeWorkspaceId, tab: 'script', composer: 0, manuscript: 0 });
  }
  const [studioActivity, setStudioActivity] = useState<StudioActivity>('idle');
  const selectRightTab = useCallback((tab: RightSidebarTab) => {
    setRightPane(previous => previous.tab === tab ? previous : { ...previous, tab });
  }, []);
  const openConversation = useCallback((target: 'composer' | 'manuscript') => {
    setActiveTab('edit');
    setIsRightOpen(true);
    setRightPane(previous => ({ ...previous, tab: 'conversation', [target]: previous[target] + 1 }));
  }, []);
  const [electronicPdfProgress, setElectronicPdfProgress] = useState<ElectronicPdfProgress | null>(null);
  const [webPublicationProgress, setWebPublicationProgress] = useState<PublicationExportProgress | null>(null);
  const [isElectronicPdfExportOpen, setIsElectronicPdfExportOpen] = useState(false);
  const [isPublicationMetadataOpen, setIsPublicationMetadataOpen] = useState(false);
  const [isMissingMetadataPromptOpen, setIsMissingMetadataPromptOpen] = useState(false);
  const [isAiIntegrationOpen, setIsAiIntegrationOpen] = useState(false);
  const [codexImageRequest, setCodexImageRequest] = useState<(CodexImageRequest & { workspaceId: string }) | null>(null);
  const [canvasContextMenu, setCanvasContextMenu] = useState<PageImageMenuTarget | null>(null);
  const pendingPublicationExportRef = useRef<(() => void) | null>(null);



  // Selected Image Metadata
  const [imgMeta, setImgMeta] = useState<{ width: number, height: number, sizeMB: string } | null>(null);

  // Canvas & Viewport
  const containerRef = useRef<HTMLDivElement>(null);
  const viewportRef = useRef<HTMLElement>(null);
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
    aiAvailable: isAiAvailable,
    getProjectSnapshot,
    getSelectedPageId,
    selectPageId,
    updateProjectState,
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

  const selectedImageUrl = selectedIdx === null ? null : images[selectedIdx] || null;
  useEffect(() => {
    setImgMeta(null);
    if (!selectedImageUrl || selectedImageUrl.startsWith('blank://')) return;
    const controller = new AbortController();
    let cancelImage: (() => void) | undefined;
    void fetch(selectedImageUrl, { method: 'HEAD', signal: controller.signal })
      .then(response => {
        if (controller.signal.aborted) return;
        const bytes = Number(response.headers.get('content-length'));
        cancelImage = loadPreviewImage(selectedImageUrl, image => {
          const sizeMB = bytes > 0 ? `${(bytes / (1024 * 1024)).toFixed(2)} MB` : '';
          setImgMeta({ width: image.naturalWidth, height: image.naturalHeight, sizeMB });
        });
      }).catch(() => {});
    return () => { controller.abort(); cancelImage?.(); };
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
    return buildStoryPages(activeProjectState, images);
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

  const [textDesign, setTextDesign] = useState<{ page: import('./utils/storyPageRenderer').StoryPage; key: string } | null>(null);
  const selectedPage = selectedIdx !== null ? storyPages[selectedIdx] : undefined;
  const storyPlaceholders = useMemo(() => {
    const result: Record<number, StudioBlankPageProps> = {};
    if (!projectState) return result;
    const scenes = projectState.storyboard?.scenes;
    for (const page of storyPages) {
      if (!isStoryPlaceholder(page.image.source)) continue;
      const label = page.role === 'cover' ? t('studio.cover') : page.role === 'title' ? t('studio.titlePage')
        : t('studio.page', { number: page.index - Number(parsedStory.hasTitle) });
      result[page.index] = { label, text: parsedStory.pageText.get(page.index) || '', scene: scenes?.[pageIds[page.index]] || '' };
    }
    return result;
  }, [pageIds, parsedStory, projectState, storyPages, t]);
  const selectedPlaceholder = selectedIdx === null ? undefined : storyPlaceholders[selectedIdx];
  const textDesignKey = JSON.stringify([activeWorkspaceId, resolvedContentLanguage, selectedPage]);
  const currentText = selectedPage?.textLayers.find(layer => layer.id === 'main')?.text || '';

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

  // Dynamic bounds logic — now in canvas coordinates
  useEffect(() => {
    if (!textRef.current || selectedIdx === null) return;
    
    const measureBounds = () => {
        if (!textRef.current) return;
        // Text dimensions are in canvas coords (CSS transform doesn't affect scrollWidth/Height
        // of the element itself, since transform is on the parent)
        const Tw = textRef.current.scrollWidth;
        const Th = textRef.current.scrollHeight;
        
        // Max offset based on canvas and text dimensions
        const maxOffset = Math.max(0, (canvasW - Tw) / 2);
        const minY = -(canvasH - 40 - Th);
        const maxY = 40;
        
        setXyBounds({
            minX: -Math.floor(maxOffset),
            maxX: Math.floor(maxOffset),
            minY: Math.floor(minY),
            maxY: Math.floor(maxY)
        });

        if (authorTextRef.current) {
            const aTw = authorTextRef.current.scrollWidth;
            const aTh = authorTextRef.current.scrollHeight;
            const maxAuthorOffset = Math.max(0, (canvasW - aTw) / 2);
            const minAuthorY = -(canvasH - 40 - aTh);
            setAuthorBounds({
                minX: -Math.floor(maxAuthorOffset),
                maxX: Math.floor(maxAuthorOffset),
                minY: Math.floor(minAuthorY),
                maxY: 40
            });
        }
    };

    measureBounds();
    const ro = new ResizeObserver(measureBounds);
    ro.observe(textRef.current);
    if (authorTextRef.current) {
        ro.observe(authorTextRef.current);
    }
    
    return () => ro.disconnect();
  }, [selectedIdx, currentText, parsedAuthor, canvasW, canvasH, activeProjectState?.cover_text_settings?.font_size, activeProjectState?.inner_text_settings?.font_size, activeProjectState?.author_text_settings?.font_size]);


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

  const handleExportImage = useCallback(async (id: string, idx: number) => {
      if (id.startsWith('blank://')) {
          alert(t('export.blankPageExport'));
          return;
      }
      try {
          const ext = id.split('.').pop()?.toLowerCase() || 'jpg';
          const defaultPath = `page_${idx}.${ext}`;
          const filePath = await save({
              filters: [{ name: t('common.imageFile'), extensions: ['jpg', 'jpeg', 'png', 'webp'] }],
              defaultPath
          });
          if (filePath) {
              const res = await fetch(id.startsWith('http') ? id : `http://127.0.0.1:14320/images/${id}`);
              const blob = await res.blob();
              const arrayBuffer = await blob.arrayBuffer();
              await writeFile(filePath, new Uint8Array(arrayBuffer));
          }
      } catch(e) {
          console.error("Failed to export image", e);
          alert(t('export.imageFailure', { error: localizeAppError(e) }));
      }
  }, [t]);

  const handleCopyToClipboard = useCallback(async (id: string) => {
      if (id.startsWith('blank://')) {
          alert(t('export.blankPageCopy'));
          return;
      }
      try {
          const imgUrl = id.startsWith('http') ? id : `http://127.0.0.1:14320/images/${id}`;
          const img = new Image();
          img.crossOrigin = 'anonymous';
          img.src = imgUrl;
          await new Promise((resolve, reject) => {
              img.onload = resolve;
              img.onerror = reject;
          });
          const canvas = document.createElement('canvas');
          canvas.width = img.naturalWidth;
          canvas.height = img.naturalHeight;
          const ctx = canvas.getContext('2d');
          if (!ctx) throw new Error(t('errors.canvasUnavailable'));
          ctx.drawImage(img, 0, 0);
          
          const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
          // Convert Uint8ClampedArray to Uint8Array for Tauri API compatibility
          const rgba = new Uint8Array(imgData.data.buffer);
          
          try {
              const tauriImg = await TauriImage.new(rgba, canvas.width, canvas.height);
              await writeImage(tauriImg);
          } catch (err) {
              console.error("Tauri clipboard write failed:", err);
              alert(t('export.clipboardPermissionFailure'));
          }
      } catch(e) {
          console.error("Failed to copy image", e);
          alert(t('export.copyFailure', { error: localizeAppError(e) }));
      }
  }, [t]);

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
    const restored = state.visible_images.includes(filename) ? {} : insertPages(state, state.visible_images.length, [{ filename }]);
    updateProjectState({ ...restored, trashed_images: state.trashed_images.filter(source => source !== filename) }, {
      workspaceId: snapshot.workspace_id,
    });
  };

  const handleImportedImages = useCallback((imported: ImportedImage[]) => {
    const snapshot = getProjectSnapshot();
    if (!snapshot) return { added: 0, duplicates: 0, trashed: 0 };
    const state = snapshot.state;
    const id = getSelectedPageId(state);
    const index = id === null ? null : getStoryboard(state).page_ids.indexOf(id);
    const plan = planImageImport(state, imported, index);
    if (plan.added > 0) {
      const updated = updateProjectState(plan.updates, { workspaceId: snapshot.workspace_id });
      if (updated && plan.selectedIndex !== null) selectPageId(getStoryboard(updated).page_ids[plan.selectedIndex]);
    }
    return { added: plan.added, duplicates: plan.duplicates, trashed: plan.trashed };
  }, [getProjectSnapshot, getSelectedPageId, selectPageId, updateProjectState]);

  const localImport = useLocalImageImport({
    workspaceId: activeWorkspaceId,
    enabled: isLoaded && activeTab === 'edit' && !isSaving && !showTrashModal
      && !isAiIntegrationOpen && !codexImageRequest && !textDesign
      && !isElectronicPdfExportOpen && !isPublicationMetadataOpen && !isMissingMetadataPromptOpen,
    dialogTitle: t('imageImport.chooseFiles'),
    onImported: handleImportedImages,
  });

  // Keyboard shortcuts for the conversation, saving, history, and page navigation.
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing) return;
      const shortcut = (e.metaKey || e.ctrlKey) && !e.altKey;
      const key = e.key.toLowerCase();
      const activeElement = document.activeElement as HTMLElement | null;
      const editingText = activeElement?.matches('input, textarea, select') || activeElement?.isContentEditable;
      const dialogOpen = () => Array.from(document.querySelectorAll('[aria-modal="true"], [role="dialog"]'))
        .some(dialog => dialog.getClientRects().length > 0);

      if (shortcut && key === 'k') {
        if (dialogOpen()) return;
        e.preventDefault();
        if (!e.repeat) openConversation('composer');
        return;
      }
      // The composer drafts a message. Saving still applies to the current book.
      if (shortcut && key === 's' && (!editingText || activeElement?.closest('.studio-composer'))) {
        if (dialogOpen()) return;
        e.preventDefault();
        if (!e.repeat && isDirty && !isSaving) void saveProject();
          return;
      }
      if (editingText || activeElement?.closest('[data-storybook-studio]')) return;
      if (e.key.startsWith('Arrow') && activeElement?.closest('[role="tablist"]')) return;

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

  const handleInsertBlankPage = () => {
    const snapshot = getProjectSnapshot();
    if (!snapshot) return;
    const state = snapshot.state;
    const id = newStoryPageId();
    const index = state.visible_images.length;
    const updates = insertPages(state, index, [{ id, filename: `blank://${id}` }]);
    updateProjectState({ ...updates, page_settings: setPagePrintOnly(updates.page_settings, index, true) }, {
      workspaceId: snapshot.workspace_id,
    });
    selectPageId(id);
  };

  const handleInsertStoryPage = () => {
    const snapshot = getProjectSnapshot();
    if (!snapshot) return;
    const state = snapshot.state;
    const id = getSelectedPageId(state);
    const index = id === null ? null : getStoryboard(state).page_ids.indexOf(id);
    const created = insertStoryPage(state, index, resolvedContentLanguage);
    updateProjectState(created.updates, { workspaceId: snapshot.workspace_id });
    selectPageId(created.id);
  };

  const openCodexCreate = useCallback(() => {
    if (!isAiAvailable || !projectState || !activeWorkspaceId) return;
    const referencePages = projectState.visible_images
      .map((image, pageIndex) => ({
        pageIndex,
        image,
        sourceImageUrl: images[pageIndex],
        script: parsedStory.pageText.get(pageIndex) || '',
      }))
      .filter(reference => !reference.image.startsWith('blank://') && Boolean(reference.sourceImageUrl));
    const selectedReference = referencePages.find(reference => reference.pageIndex === selectedIdx)
      || referencePages[referencePages.length - 1];
    setCodexImageRequest({
      kind: 'create',
      workspaceId: activeWorkspaceId,
      language: resolvedContentLanguage,
      width: canvasW,
      height: canvasH,
      expectedLastModified: projectState.last_modified,
      referencePages,
      initialReferencePageIndexes: selectedReference ? [selectedReference.pageIndex] : [],
    });
  }, [activeWorkspaceId, canvasH, canvasW, images, isAiAvailable, parsedStory.pageText, projectState, resolvedContentLanguage, selectedIdx]);

  const openCodexRedraw = useCallback((id: string, index: number) => {
    if (!isAiAvailable || !projectState || !activeWorkspaceId || id.startsWith('blank://') || images[index] !== id) return;
    const sourceImage = projectState.visible_images[index];
    if (!sourceImage) return;
    setSelectedIdx(index);
    setCodexImageRequest({
      kind: 'redraw',
      workspaceId: activeWorkspaceId,
      language: resolvedContentLanguage,
      pageIndex: index,
      sourceImage,
      sourceImageUrl: id,
      expectedLastModified: projectState.last_modified,
    });
  }, [activeWorkspaceId, images, isAiAvailable, projectState, resolvedContentLanguage, setSelectedIdx]);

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
            handleInsertBlank={handleInsertBlankPage}
            handleInsertStoryPage={handleInsertStoryPage}
            handleInsertCodex={openCodexCreate}
            handleImportImages={() => { void localImport.chooseFiles(); }}
            handlePasteImage={() => { void localImport.pasteImage(); }}
            isImporting={localImport.busy || isSaving || !isLoaded}
            handleRedraw={openCodexRedraw}
            hasTitle={hasStoryTitle(globalScript)}
            imageAdjustments={projectState?.image_adjustments}
            textOverlays={textOverlays}
            storyPlaceholders={storyPlaceholders}
            canvasSize={canvasW}
            canvasHeight={canvasH}
          />
          {/* Center: Main Canvas */}
          <main ref={viewportRef} className="relative flex min-h-0 min-w-0 flex-1 items-center justify-center overflow-hidden bg-muted p-8">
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
                  {selectedPlaceholder ? (
                    <div className="absolute inset-0" onContextMenu={event => {
                      event.preventDefault();
                      if (selectedIdx !== null && selectedImageUrl) setCanvasContextMenu({ x: event.clientX, y: event.clientY, id: selectedImageUrl, index: selectedIdx });
                    }}>
                      <StudioBlankPage {...selectedPlaceholder} />
                    </div>
                  ) : <>
                  <div className="absolute inset-0 overflow-hidden rounded-sm flex items-center justify-center">
                    {selectedPage && (() => {
                      const imageLayer = selectedPage.image;
                      const isTransparent = imageLayer.backgroundColor === 'transparent';
                      const transparentBgStyle = {
                        backgroundImage: 'linear-gradient(45deg, #e5e5e5 25%, transparent 25%), linear-gradient(-45deg, #e5e5e5 25%, transparent 25%), linear-gradient(45deg, transparent 75%, #e5e5e5 75%), linear-gradient(-45deg, transparent 75%, #e5e5e5 75%)',
                        backgroundSize: '20px 20px',
                        backgroundPosition: '0 0, 0 10px, 10px -10px, -10px 0px',
                        backgroundColor: '#ffffff'
                      };
                      return (
                        <div
                          className="absolute inset-0 flex items-center justify-center transition-colors"
                          style={isTransparent ? transparentBgStyle : { backgroundColor: imageLayer.backgroundColor }}
                          onContextMenu={event => {
                            event.preventDefault();
                            const source = selectedIdx === null ? null : images[selectedIdx];
                            if (!source || selectedIdx === null) return;
                            setCanvasContextMenu({
                              x: event.clientX,
                              y: event.clientY,
                              id: source,
                              index: selectedIdx,
                            });
                          }}
                        >
                          <div className="relative w-full h-full" style={{ transform: `translate(${imageLayer.offsetX}%, ${imageLayer.offsetY}%) scale(${imageLayer.scale})` }}>
                            <ProImage 
                              src={imageLayer.source}
                              className={`w-full h-full object-contain ${imageLayer.source.startsWith('blank://') ? 'bg-white' : ''}`}
                              adjustments={imageLayer.adjustments}
                            />
                          </div>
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
          </main>

          {canvasContextMenu && (
            <PageImageContextMenu
              target={canvasContextMenu}
              pageCount={images.length}
              isAiAvailable={isAiAvailable}
              onDismiss={() => setCanvasContextMenu(null)}
              onRedraw={openCodexRedraw}
              onCopy={handleCopyToClipboard}
              onExport={handleExportImage}
              onDelete={id => handleDelete(id, canvasContextMenu.index)}
            />
          )}

          <RightSidebar
            isRightOpen={isRightOpen}
            setIsRightOpen={setIsRightOpen}
            rightTab={rightTab}
            onTabChange={(tab, focusPanel) => {
              if (tab === 'conversation' && focusPanel) openConversation('composer');
              else selectRightTab(tab);
            }}
            studioActivity={studioActivity}
            conversation={projectState && activeWorkspaceId && (
              <StudioDock
                workspaceId={activeWorkspaceId}
                project={projectState}
                language={resolvedContentLanguage}
                selectedIndex={selectedIdx}
                enabled={studioEnabled}
                available={isAiAvailable}
                panelActive={activeTab === 'edit' && isRightOpen && rightTab === 'conversation'}
                focusRequest={rightPane.composer}
                openManuscriptRequest={rightPane.manuscript}
                onActivityChange={setStudioActivity}
                models={models}
                onSettings={() => setIsAiIntegrationOpen(true)}
                onImportImages={() => { void localImport.chooseFiles(); }}
                selectPage={setSelectedIdx}
                undo={undo}
                canUndo={canUndo}
                {...studio}
              />
            )}
            projectState={activeProjectState}
            updateProjectState={updateActiveProjectState}
            globalScript={globalScript}
            setGlobalScript={setGlobalScript}
            contentLanguages={contentLanguages}
            activeContentLanguage={resolvedContentLanguage}
            defaultContentLanguage={defaultContentLanguage}
            setActiveContentLanguage={setActiveContentLanguage}
            addContentLanguage={handleAddContentLanguage}
            removeContentLanguage={handleRemoveContentLanguage}
            renameContentLanguage={handleRenameContentLanguage}
            imgMeta={imgMeta}
            canvasW={canvasW}
            canvasH={canvasH}
            selectedIdx={selectedIdx}
            setSelectedIdx={setSelectedIdx}
            selectedImage={selectedIdx === null ? null : images[selectedIdx] || null}
            isAiAvailable={isAiAvailable}
            onTextDesign={() => { if (selectedPage?.textLayers.some(l => l.id === 'main')) setTextDesign({ page: structuredClone(selectedPage), key: textDesignKey }); }}
            onRedrawImage={() => {
              if (selectedIdx === null || !images[selectedIdx]) return;
              openCodexRedraw(images[selectedIdx], selectedIdx);
            }}
            systemFonts={systemFonts}
            extractedColors={extractedColors}
            xyBounds={xyBounds}
            authorBounds={authorBounds}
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
          <p className="text-lg font-medium">{t('imageImport.dropHere')}</p>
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

      {textDesign && <TextDesignDialog page={textDesign.page} stale={textDesign.key !== textDesignKey}
        aiAvailable={isAiAvailable} onClose={() => setTextDesign(null)} onApply={layer => {
          if (activeProjectState && textDesign.key === textDesignKey) {
            updateActiveProjectState(candidatePatch(activeProjectState, textDesign.page, layer));
            setTextDesign(null);
          }
        }} />}
      <AiIntegrationDialog
        open={isAiIntegrationOpen}
        onClose={() => setIsAiIntegrationOpen(false)}
        aiEnabled={aiSettings.enabled}
        aiProvider={aiSettings.provider}
        isAiProviderAvailable={isAiAvailable}
        onAiEnabledChange={setAiEnabled}
        onAiProviderChange={setAiProvider}
      />

      <CodexImageDialog
        request={codexImageRequest}
        prepareGeneration={async expectedLastModified => {
          if (!codexImageRequest) throw new Error('PROJECT_CHANGED');
          return prepareGeneration(codexImageRequest.workspaceId, expectedLastModified);
        }}
        onClose={() => setCodexImageRequest(null)}
        onCreated={pageIndex => setSelectedIdx(pageIndex)}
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
