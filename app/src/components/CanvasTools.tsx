import { useMemo, useState } from 'react';
import { ClipboardPaste, Copy, Eraser, ImagePlus, Sparkles } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useProject } from '../ProjectContext';
import { captureUnambiguousArtworkTarget, type ArtworkTarget } from '../editor/artworkTargets';
import type { PageComposition, PageLayoutPreset, ProjectState } from '../project/model';
import type { WorkspaceImageResolver } from '../project/instance';
import { isBackCoverPage, isPagePrintOnly, isPageTextHidden, isStoryDraftPlaceholder } from '../project/pageSettings';
import { getStoryboard } from '../project/storyboard';
import { getStoryPageRole, hasStoryTitle } from '../story/script';
import { sampleNaturalBackdropTint } from '../text-design/backdropTint';
import { buildStoryPages, type StoryPage } from '../utils/storyPageRenderer';
import type { BackdropSamplingContext } from './right-sidebar/backdropSampling';
import { CanvasTextInspector, type CoverTextDrafts } from './canvas-tools/CanvasTextInspector';
import { CanvasImageInspector } from './canvas-tools/CanvasImageInspector';
import { LayoutInspector, RegionGeometryControls, RegionPicker, RegionTextInspector, type RegionEditHandler, type RegionTextDrafts } from './canvas-tools/CompositionInspector';
import { InspectorGroup } from './canvas-tools/InspectorControls';
import { compositionRegions, type CompositionRegion } from './canvas-tools/compositionGeometry';
import type { StoryRegionRects } from './canvas-tools/storyRegionRects';

export type CanvasTool = 'text' | 'image' | 'layout';
type Bounds = { minX: number; maxX: number; minY: number; maxY: number };

interface CanvasToolsProps {
  tool: CanvasTool | null;
  projectState: ProjectState | null;
  resolveImageSource: WorkspaceImageResolver;
  updateProjectState: (updates: Partial<ProjectState>) => void;
  setGlobalScript: (script: string, expectedScript: string) => boolean;
  contentLanguage: string;
  selectedIdx: number | null;
  selectedImage: string | null;
  getSelectedPageId: (state: ProjectState) => string | null;
  imageMeta: { width: number; height: number } | null;
  isAiAvailable: boolean;
  isCodexAvailable: boolean;
  onAskAiText: () => void;
  onRedrawImage: () => void;
  systemFonts: string[];
  extractedColors: string[];
  xyBounds: Bounds;
  authorBounds: Bounds;
  composition?: PageComposition;
  storyPage?: StoryPage;
  textRegionRects: StoryRegionRects;
  composed: boolean;
  selectedRegionId: string | null;
  getSelectedRegionId: (state: ProjectState) => string | null;
  onSelectRegion: (region: CompositionRegion) => void;
  onClearSelection: () => void;
  onTextVisibilityChange: (visible: boolean) => void;
  onOpenRegionTool: (region: CompositionRegion) => void;
  onEditRegions: RegionEditHandler;
  onSetLayout: (preset: PageLayoutPreset) => void;
  onAddRegion: (kind: 'image' | 'text') => void;
  onAskAiRegion: (region: CompositionRegion) => void;
  onAskAiLayout: () => void;
  onImportArtwork: (target: ArtworkTarget) => void;
  onCopyArtwork: (target: ArtworkTarget) => void;
  onClearArtwork: (target: ArtworkTarget) => void;
  onPasteArtwork: (target: ArtworkTarget) => void;
  isImporting: boolean;
  isCopying: boolean;
}

export function CanvasTools({ tool, projectState, resolveImageSource, updateProjectState, setGlobalScript, contentLanguage, selectedIdx,
  selectedImage, getSelectedPageId, imageMeta, isAiAvailable, isCodexAvailable, onAskAiText, onRedrawImage, systemFonts, extractedColors,
  xyBounds, authorBounds, composition, storyPage, textRegionRects, composed, selectedRegionId, getSelectedRegionId, onSelectRegion,
  onClearSelection, onTextVisibilityChange, onOpenRegionTool, onEditRegions, onSetLayout, onAddRegion, onAskAiRegion, onAskAiLayout,
  onImportArtwork, onCopyArtwork, onClearArtwork, onPasteArtwork, isImporting, isCopying }: CanvasToolsProps) {
  const { t } = useTranslation();
  const { activeWorkspaceId, getProjectSnapshot } = useProject();
  const [coverDrafts, setCoverDrafts] = useState<CoverTextDrafts>({});
  const [regionDrafts, setRegionDrafts] = useState<RegionTextDrafts>({});
  const samplingPage = useMemo(() => {
    if (tool !== 'text' || !projectState || selectedIdx === null) return undefined;
    return buildStoryPages(projectState, projectState.visible_images.map(resolveImageSource), resolveImageSource)[selectedIdx];
  }, [tool, projectState, selectedIdx, resolveImageSource]);

  if (!tool || !projectState) return null;
  if (selectedIdx === null || selectedIdx < 0 || !projectState.visible_images[selectedIdx]) {
    return <p className="p-3 text-xs text-muted-foreground">{t('rightSidebar.selectPage')}</p>;
  }

  const index = selectedIdx;
  const pageId = getStoryboard(projectState).page_ids[index];
  const revision = projectState.last_modified;
  const regions = composition ? compositionRegions(composition) : [];
  const selection = regions.find(region => region.id === selectedRegionId);
  const toolRegion = selection?.kind === tool ? selection : undefined;
  const isCurrent = () => {
    const live = getProjectSnapshot();
    return Boolean(live && live.workspace_id === activeWorkspaceId && live.state.last_modified === revision
      && getSelectedPageId(live.state) === pageId && (!composed || getSelectedRegionId(live.state) === selectedRegionId));
  };
  const samplingFor = (layer: string): BackdropSamplingContext | undefined => {
    if (!activeWorkspaceId || !samplingPage?.textLayers.some(item => item.id === layer)) return undefined;
    return {
      key: JSON.stringify([activeWorkspaceId, contentLanguage, pageId, index, selectedImage, layer, revision]),
      sample: signal => sampleNaturalBackdropTint(samplingPage, layer, signal),
      isCurrent,
    };
  };

  const hasTitle = hasStoryTitle(projectState.global_script || '');
  const role = getStoryPageRole(index, hasTitle);
  const label = isBackCoverPage(projectState, index) ? t('studio.backCover') : role === 'cover' ? t('studio.cover') : role === 'title' ? t('studio.titlePage')
    : t('studio.page', { number: hasTitle ? index - 1 : index });
  const printOnly = isPagePrintOnly(projectState, index);
  const textHidden = isPageTextHidden(projectState, index);
  const hasImage = composed ? Boolean(toolRegion?.kind === 'image' && toolRegion.source)
    : Boolean(selectedImage && !selectedImage.startsWith('blank://'));
  const blank = projectState.visible_images[index].startsWith('blank://');
  const pendingIllustration = isStoryDraftPlaceholder(projectState.visible_images[index], role);
  const aiAvailable = tool === 'image' ? isCodexAvailable : isAiAvailable;
  const canAsk = aiAvailable && (tool === 'layout' || (composed ? Boolean(toolRegion) : tool === 'text' || hasImage || blank));
  const aiLabel = tool === 'layout' ? t('layout.aiLayout') : composed && toolRegion?.kind === 'image' && !hasImage
    ? t('studio.generateThisRegion') : tool === 'text' ? t('rightSidebar.aiTypography')
    : t(blank ? 'rightSidebar.aiIllustratePage' : 'rightSidebar.aiEditImage');
  const askAi = tool === 'layout' ? onAskAiLayout : composed && toolRegion ? () => onAskAiRegion(toolRegion)
    : tool === 'text' ? onAskAiText : onRedrawImage;
  const artworkTarget = tool === 'image' && activeWorkspaceId
    ? captureUnambiguousArtworkTarget({ workspace_id: activeWorkspaceId, state: projectState }, pageId, toolRegion?.kind === 'image' ? toolRegion.id : undefined)
    : undefined;
  const artworkButtons = artworkTarget && <div className="grid grid-cols-2 gap-1.5">
    <button type="button" data-inspector-import-artwork data-region-import disabled={isImporting} onClick={() => onImportArtwork(artworkTarget)}
      className="flex min-w-0 items-center justify-center gap-1.5 rounded border border-border px-1.5 py-1.5 text-[11px] hover:bg-muted disabled:opacity-40">
      <ImagePlus size={14} aria-hidden="true" />{t(artworkTarget.source ? 'layout.importReplaceArtwork' : 'layout.importArtwork')}
    </button>
    <button type="button" data-inspector-paste-artwork data-region-paste disabled={isImporting} onClick={() => onPasteArtwork(artworkTarget)}
      className="flex min-w-0 items-center justify-center gap-1.5 rounded border border-border px-1.5 py-1.5 text-[11px] hover:bg-muted disabled:opacity-40">
      <ClipboardPaste size={14} aria-hidden="true" />{t(artworkTarget.source ? 'layout.pasteReplaceArtwork' : 'layout.pasteArtwork')}
    </button>
    {artworkTarget.source && <><button type="button" data-inspector-copy-artwork disabled={isCopying} onClick={() => onCopyArtwork(artworkTarget)}
      className="flex min-w-0 items-center justify-center gap-1.5 rounded border border-border px-1.5 py-1.5 text-[11px] hover:bg-muted disabled:opacity-40">
      <Copy size={14} aria-hidden="true" />{t('sidebar.copyImage')}
    </button>
    <button type="button" data-inspector-clear-artwork onClick={() => onClearArtwork(artworkTarget)}
      className="flex min-w-0 items-center justify-center gap-1.5 rounded border border-border px-1.5 py-1.5 text-[11px] hover:bg-muted">
      <Eraser size={14} aria-hidden="true" />{t('layout.clearArtwork')}
    </button></>}
  </div>;

  return (
    <div key={tool} data-canvas-inspector={tool} className="min-h-0 min-w-0 flex-1 overflow-y-auto bg-card">
      <div className="flex min-w-0 flex-col gap-3 p-3">
        <div className="flex min-w-0 items-center justify-between gap-1.5" data-canvas-inspector-section="page">
          <div className="min-w-0">
            <span data-inspector-page-label className="block truncate text-xs font-semibold text-foreground">{label}</span>
            {(printOnly || pendingIllustration) && <span className="block truncate text-[10px] text-muted-foreground">
              {t(printOnly ? 'rightSidebar.printOnly' : 'studio.pendingShort')}
            </span>}
          </div>
          <button type="button" data-canvas-ask-ai={tool} disabled={!canAsk}
            title={!aiAvailable ? t(tool === 'image' ? 'studio.unavailableQueue' : 'ai.unavailable') : aiLabel}
            onClick={askAi}
            className="flex shrink-0 items-center gap-1 rounded border border-border px-2 py-1 text-xs font-medium text-foreground hover:bg-muted disabled:cursor-not-allowed disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary">
            <Sparkles size={13} aria-hidden="true" className="text-primary" />{aiLabel}
          </button>
        </div>
        {(tool === 'text' || tool === 'layout') && <label className="flex min-w-0 items-center justify-between gap-2 text-xs text-muted-foreground"
          title={t('layout.pageTextVisibilityHint')}>
          <span>{t('layout.showPageText')}</span>
          <input type="checkbox" data-page-show-text checked={!textHidden} onChange={event => onTextVisibilityChange(event.currentTarget.checked)}
            className="size-4 shrink-0 accent-primary" />
        </label>}
        {tool === 'layout' && composition ? <LayoutInspector composition={composition} project={projectState} pageId={pageId}
          storyPage={storyPage} textRegionRects={textRegionRects} selectedRegionId={selectedRegionId} onSelect={onSelectRegion}
          onClearSelection={onClearSelection} onPreset={onSetLayout} onEdit={onEditRegions}
          onAdd={onAddRegion} onOpenTool={onOpenRegionTool} />
        : composed && tool !== 'layout' ? <>
          <RegionPicker regions={regions} selectedId={selectedRegionId} onSelect={onSelectRegion} onAdd={onAddRegion} kind={tool} />
          {tool === 'image' && (artworkButtons || <p className="text-xs text-muted-foreground">{t('sidebar.selectArtworkHint')}</p>)}
          {toolRegion?.kind === 'text' && <RegionTextInspector key={toolRegion.id} region={toolRegion} geometry={toolRegion}
            project={projectState} storyPage={storyPage} textRegionRects={textRegionRects} pageId={pageId} index={index}
            language={contentLanguage} systemFonts={systemFonts} colors={extractedColors}
            onEdit={onEditRegions} drafts={regionDrafts} setDrafts={setRegionDrafts} isCurrent={isCurrent} sampling={samplingFor(toolRegion.id)} />}
          {toolRegion?.kind === 'image' && <>
            <CanvasImageInspector key={toolRegion.id} project={projectState} index={index} imageMeta={imageMeta} hasImage={hasImage}
              colors={extractedColors} isCurrent={isCurrent} updateProjectState={updateProjectState} region={toolRegion}
              onRegionChange={(adjustments, fit) => onEditRegions([{ id: toolRegion.id, kind: 'image', action: 'update', adjustments, ...(fit && { fit }) }])} />
            <InspectorGroup id="region-geometry" title={t('layout.regionPlacement')}>
              <RegionGeometryControls region={toolRegion} project={projectState} pageId={pageId} onEdit={onEditRegions} />
            </InspectorGroup>
          </>}
        </> : tool === 'text'
          ? <CanvasTextInspector project={projectState} index={index} pageId={pageId} language={contentLanguage}
              updateProjectState={updateProjectState} setGlobalScript={setGlobalScript} coverDrafts={coverDrafts} setCoverDrafts={setCoverDrafts}
              systemFonts={systemFonts} colors={extractedColors} xyBounds={xyBounds} authorBounds={authorBounds} isCurrent={isCurrent} samplingFor={samplingFor} />
          : <>
            {artworkButtons}
            <CanvasImageInspector key={pageId} project={projectState} index={index} imageMeta={imageMeta} hasImage={hasImage}
              colors={extractedColors} isCurrent={isCurrent} updateProjectState={updateProjectState} />
          </>}
      </div>
    </div>
  );
}
