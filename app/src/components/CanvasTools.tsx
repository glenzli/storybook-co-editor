import { useMemo, useState } from 'react';
import { ClipboardPaste, ImagePlus, Sparkles } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useProject } from '../ProjectContext';
import type { PageComposition, PageLayoutPreset, ProjectState } from '../project/model';
import { isBackCoverPage, isPagePrintOnly, isStoryDraftPlaceholder } from '../project/pageSettings';
import { getStoryboard } from '../project/storyboard';
import { getStoryPageRole, hasStoryTitle } from '../story/script';
import { sampleNaturalBackdropTint } from '../text-design/backdropTint';
import { buildStoryPages } from '../utils/storyPageRenderer';
import type { BackdropSamplingContext } from './right-sidebar/backdropSampling';
import { CanvasTextInspector, type CoverTextDrafts } from './canvas-tools/CanvasTextInspector';
import { CanvasImageInspector } from './canvas-tools/CanvasImageInspector';
import { LayoutInspector, RegionGeometryControls, RegionPicker, RegionTextInspector, type RegionEditHandler, type RegionTextDrafts } from './canvas-tools/CompositionInspector';
import { InspectorGroup } from './canvas-tools/InspectorControls';
import { compositionRegions, type CompositionRegion } from './canvas-tools/compositionGeometry';
import { workspaceImageUrl } from '../storyboard/preview';

export type CanvasTool = 'text' | 'image' | 'layout';
type Bounds = { minX: number; maxX: number; minY: number; maxY: number };

interface CanvasToolsProps {
  tool: CanvasTool | null;
  projectState: ProjectState | null;
  updateProjectState: (updates: Partial<ProjectState>) => void;
  setGlobalScript: (script: string, expectedScript: string) => boolean;
  contentLanguage: string;
  selectedIdx: number | null;
  selectedImage: string | null;
  getSelectedPageId: (state: ProjectState) => string | null;
  imageMeta: { width: number; height: number } | null;
  isAiAvailable: boolean;
  onAskAiText: () => void;
  onRedrawImage: () => void;
  systemFonts: string[];
  extractedColors: string[];
  xyBounds: Bounds;
  authorBounds: Bounds;
  composition?: PageComposition;
  composed: boolean;
  selectedRegionId: string | null;
  getSelectedRegionId: (state: ProjectState) => string | null;
  onSelectRegion: (region: CompositionRegion) => void;
  onOpenRegionTool: (region: CompositionRegion) => void;
  onEditRegions: RegionEditHandler;
  onSetLayout: (preset: PageLayoutPreset) => void;
  onAddRegion: (kind: 'image' | 'text') => void;
  onAskAiRegion: (region: CompositionRegion) => void;
  onAskAiLayout: () => void;
  onImportRegion: () => void;
  onPasteRegion: () => void;
  isImporting: boolean;
}

export function CanvasTools({ tool, projectState, updateProjectState, setGlobalScript, contentLanguage, selectedIdx,
  selectedImage, getSelectedPageId, imageMeta, isAiAvailable, onAskAiText, onRedrawImage, systemFonts, extractedColors,
  xyBounds, authorBounds, composition, composed, selectedRegionId, getSelectedRegionId, onSelectRegion,
  onOpenRegionTool, onEditRegions, onSetLayout, onAddRegion, onAskAiRegion, onAskAiLayout, onImportRegion,
  onPasteRegion, isImporting }: CanvasToolsProps) {
  const { t } = useTranslation();
  const { activeWorkspaceId, getProjectSnapshot } = useProject();
  const [coverDrafts, setCoverDrafts] = useState<CoverTextDrafts>({});
  const [regionDrafts, setRegionDrafts] = useState<RegionTextDrafts>({});
  const samplingPage = useMemo(() => {
    if (tool !== 'text' || !projectState || selectedIdx === null) return undefined;
    return buildStoryPages(projectState, projectState.visible_images.map(workspaceImageUrl), workspaceImageUrl)[selectedIdx];
  }, [tool, projectState, selectedIdx]);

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
  const hasImage = composed ? Boolean(toolRegion?.kind === 'image' && toolRegion.source)
    : Boolean(selectedImage && !selectedImage.startsWith('blank://'));
  const blank = projectState.visible_images[index].startsWith('blank://');
  const pendingIllustration = isStoryDraftPlaceholder(projectState.visible_images[index], role);
  const canAsk = isAiAvailable && (tool === 'layout' || (composed ? Boolean(toolRegion) : tool === 'text' || hasImage || blank));
  const aiLabel = tool === 'layout' ? t('layout.aiLayout') : composed && toolRegion?.kind === 'image' && !hasImage
    ? t('studio.generateThisRegion') : tool === 'text' ? t('rightSidebar.aiTypography')
    : t(blank ? 'rightSidebar.aiIllustratePage' : 'rightSidebar.aiEditImage');
  const askAi = tool === 'layout' ? onAskAiLayout : composed && toolRegion ? () => onAskAiRegion(toolRegion)
    : tool === 'text' ? onAskAiText : onRedrawImage;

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
            title={!isAiAvailable ? t('ai.unavailable') : aiLabel}
            onClick={askAi}
            className="flex shrink-0 items-center gap-1 rounded border border-border px-2 py-1 text-xs font-medium text-foreground hover:bg-muted disabled:cursor-not-allowed disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary">
            <Sparkles size={13} aria-hidden="true" className="text-primary" />{aiLabel}
          </button>
        </div>
        {tool === 'layout' && composition ? <LayoutInspector composition={composition} project={projectState} pageId={pageId}
          selectedRegionId={selectedRegionId} onSelect={onSelectRegion} onPreset={onSetLayout} onEdit={onEditRegions}
          onAdd={onAddRegion} onOpenTool={onOpenRegionTool} />
        : composed && tool !== 'layout' ? <>
          <RegionPicker regions={regions} selectedId={selectedRegionId} onSelect={onSelectRegion} onAdd={onAddRegion} kind={tool} />
          {toolRegion?.kind === 'text' && <RegionTextInspector key={toolRegion.id} region={toolRegion} geometry={toolRegion}
            project={projectState} pageId={pageId} index={index} language={contentLanguage} systemFonts={systemFonts} colors={extractedColors}
            onEdit={onEditRegions} drafts={regionDrafts} setDrafts={setRegionDrafts} isCurrent={isCurrent} sampling={samplingFor(toolRegion.id)} />}
          {toolRegion?.kind === 'image' && <>
            <div className="grid grid-cols-2 gap-1.5">
              <button type="button" data-region-import disabled={isImporting} onClick={onImportRegion}
                className="flex min-w-0 items-center justify-center gap-1.5 rounded border border-border px-1.5 py-1.5 text-[11px] hover:bg-muted disabled:opacity-40">
                <ImagePlus size={14} aria-hidden="true" />{t('layout.importArtwork')}
              </button>
              <button type="button" data-region-paste disabled={isImporting} onClick={onPasteRegion}
                className="flex min-w-0 items-center justify-center gap-1.5 rounded border border-border px-1.5 py-1.5 text-[11px] hover:bg-muted disabled:opacity-40">
                <ClipboardPaste size={14} aria-hidden="true" />{t('layout.pasteArtwork')}
              </button>
            </div>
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
          : <CanvasImageInspector key={pageId} project={projectState} index={index} imageMeta={imageMeta} hasImage={hasImage}
              colors={extractedColors} isCurrent={isCurrent} updateProjectState={updateProjectState} />}
      </div>
    </div>
  );
}
