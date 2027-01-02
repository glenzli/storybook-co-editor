import { useState, type ReactNode } from 'react';
import { ClipboardPaste, Copy, Eraser, ImagePlus, Sparkles } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useProject } from '../ProjectContext';
import { captureUnambiguousArtworkTarget, type ArtworkTarget } from '../editor/artworkTargets';
import type { CaptionStyle, PageComposition, PageLayoutPreset, ProjectState } from '../project/model';
import { MAX_PAGE_REGIONS_PER_KIND } from '../project/pageComposition';
import type { CaptionSelection, PageTextGroupEdit } from '../project/pageTextEditing';
import { isBackCoverPage, isPagePrintOnly, isPageTextHidden, isStoryDraftPlaceholder } from '../project/pageSettings';
import { getStoryboard } from '../project/storyboard';
import { getStoryPageRole, hasStoryTitle } from '../story/script';
import { sampleNaturalBackdropTint } from '../text-design/backdropTint';
import type { StoryPage } from '../utils/storyPageRenderer';
import { CanvasTextInspector, type RegionTextDrafts } from './canvas-tools/CanvasTextInspector';
import { CanvasImageInspector } from './canvas-tools/CanvasImageInspector';
import { LayoutInspector, RegionGeometryControls, RegionPicker, type RegionEditHandler, type RegionRectCommit } from './canvas-tools/CompositionInspector';
import { compositionRegions, type CompositionRegion } from './canvas-tools/compositionGeometry';
import type { StoryRegionRects } from './canvas-tools/storyRegionRects';

export type CanvasTool = 'text' | 'image' | 'layout' | 'decoration';

interface CanvasToolsProps {
  tool: CanvasTool | null;
  decorationPanel?: ReactNode;
  projectState: ProjectState | null;
  updateProjectState: (updates: Partial<ProjectState>) => void;
  setGlobalScript: (script: string, expectedScript: string) => boolean;
  onFormatCaption: (regionId: string, selection: CaptionSelection, style: CaptionStyle | null) => boolean;
  onEditTextGroups: (operation: PageTextGroupEdit) => boolean;
  contentLanguage: string;
  selectedIdx: number | null;
  getSelectedPageId: (state: ProjectState) => string | null;
  imageMeta: { width: number; height: number } | null;
  isAiAvailable: boolean;
  isCodexAvailable: boolean;
  onAskAiText: () => void;
  systemFonts: string[];
  extractedColors: string[];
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
  onRemoveRegion: (region: CompositionRegion) => void;
  onEditRegions: RegionEditHandler;
  onRectCommit: RegionRectCommit;
  onSetLayout: (preset: PageLayoutPreset) => void;
  onAddRegion: (kind: 'image' | 'text') => void;
  onAskAiLayout: () => void;
  onRedrawArtwork: (target: ArtworkTarget) => void;
  onImportArtwork: (target: ArtworkTarget) => void;
  onCopyArtwork: (target: ArtworkTarget) => void;
  onClearArtwork: (target: ArtworkTarget) => void;
  onPasteArtwork: (target: ArtworkTarget) => void;
  isImporting: boolean;
  isCopying: boolean;
}

const actionClass = 'flex min-w-0 items-center justify-center gap-1.5 rounded border border-border px-1.5 py-1.5 text-[11px] hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary disabled:opacity-40';

export function CanvasTools({ tool, decorationPanel, projectState, updateProjectState, setGlobalScript, onFormatCaption, onEditTextGroups, contentLanguage, selectedIdx,
  getSelectedPageId, imageMeta, isAiAvailable, isCodexAvailable, onAskAiText, systemFonts, extractedColors,
  composition, storyPage, textRegionRects, composed, selectedRegionId, getSelectedRegionId, onSelectRegion,
  onClearSelection, onTextVisibilityChange, onOpenRegionTool, onRemoveRegion, onEditRegions, onRectCommit, onSetLayout, onAddRegion, onAskAiLayout,
  onRedrawArtwork, onImportArtwork, onCopyArtwork, onClearArtwork, onPasteArtwork, isImporting, isCopying }: CanvasToolsProps) {
  const { t } = useTranslation();
  const { activeWorkspaceId, getProjectSnapshot } = useProject();
  const [drafts, setDrafts] = useState<RegionTextDrafts>({});

  if (!tool || !projectState) return null;
  if (selectedIdx === null || selectedIdx < 0 || !projectState.visible_images[selectedIdx]) {
    return <p className="p-3 text-xs text-muted-foreground">{t('rightSidebar.selectPage')}</p>;
  }
  if (tool === 'decoration') return decorationPanel ?? null;

  const index = selectedIdx;
  const pageId = getStoryboard(projectState).page_ids[index];
  const regions = composition ? compositionRegions(composition) : [];
  const toolRegion = regions.find(region => region.id === selectedRegionId && region.kind === tool);
  const isCurrent = () => {
    const live = getProjectSnapshot();
    return Boolean(live && live.workspace_id === activeWorkspaceId && live.state.last_modified === projectState.last_modified
      && getSelectedPageId(live.state) === pageId && getSelectedRegionId(live.state) === selectedRegionId);
  };
  const hasTitle = hasStoryTitle(projectState.global_script || '');
  const role = getStoryPageRole(index, hasTitle);
  const label = isBackCoverPage(projectState, index) ? t('studio.backCover') : role === 'cover' ? t('studio.cover') : role === 'title' ? t('studio.titlePage')
    : t('studio.page', { number: hasTitle ? index - 1 : index });
  const printOnly = isPagePrintOnly(projectState, index);
  const textHidden = isPageTextHidden(projectState, index);
  const pendingIllustration = isStoryDraftPlaceholder(projectState.visible_images[index], role);
  const artworkTarget = toolRegion?.kind === 'image' && activeWorkspaceId
    ? captureUnambiguousArtworkTarget({ workspace_id: activeWorkspaceId, state: projectState }, pageId, toolRegion.id)
    : undefined;
  const hasImage = Boolean(artworkTarget?.source);
  const layerId = toolRegion?.kind === 'text' && storyPage?.textLayers.find(layer => layer.id === toolRegion.id
    || toolRegion.slot === 1 && layer.id === 'main')?.id;
  const sampling = layerId && storyPage && activeWorkspaceId ? {
    key: JSON.stringify([activeWorkspaceId, contentLanguage, pageId, layerId, projectState.last_modified]),
    sample: (signal: AbortSignal) => sampleNaturalBackdropTint(storyPage, layerId, signal),
    isCurrent,
  } : undefined;
  const textVisibleControl = <label className="flex min-w-0 items-center gap-1.5 text-[11px] text-muted-foreground"
    title={t('layout.pageTextVisibilityHint')}>
    <input type="checkbox" data-page-show-text checked={!textHidden} onChange={event => onTextVisibilityChange(event.currentTarget.checked)}
      className="size-3.5 shrink-0 accent-primary" />
    <span>{t('layout.showPageText')}</span>
  </label>;

  return (
    <div key={tool} data-canvas-inspector={tool} className="min-h-0 min-w-0 flex-1 overflow-y-auto bg-card">
      <div className="flex min-w-0 flex-col gap-3 p-3">
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-1.5" data-canvas-inspector-section="page">
          <span className="min-w-0">
            <span data-inspector-page-label className="block truncate text-xs font-semibold text-foreground">{label}</span>
            {(printOnly || pendingIllustration) && <span className="block truncate text-[10px] text-muted-foreground">
              {t(printOnly ? 'rightSidebar.printOnly' : 'studio.pendingShort')}
            </span>}
          </span>
          {tool !== 'image' && <button type="button" data-canvas-ask-ai={tool} disabled={!isAiAvailable || tool === 'text' && !toolRegion}
            title={!isAiAvailable ? t('ai.unavailable') : undefined} onClick={tool === 'layout' ? onAskAiLayout : onAskAiText} className={actionClass}>
            <Sparkles size={13} aria-hidden="true" className="shrink-0 text-primary" />
            {t(tool === 'layout' ? 'layout.aiLayout' : 'rightSidebar.aiTypography')}
          </button>}
        </div>
        {tool === 'layout' && composition && <>
          {textVisibleControl}
          <LayoutInspector composition={composition} pageRole={role}
            selectedRegionId={selectedRegionId} onSelect={onSelectRegion} onClearSelection={onClearSelection} onPreset={onSetLayout}
            onEdit={onEditRegions} onAdd={onAddRegion} onOpenTool={onOpenRegionTool} onRemoveRegion={onRemoveRegion} />
        </>}
        {tool === 'text' && <>
          <RegionPicker regions={regions} selectedId={selectedRegionId} onSelect={onSelectRegion} onAdd={onAddRegion} kind="text" pageRole={role}
            onRemove={onRemoveRegion} />
          {toolRegion?.kind === 'text' && <CanvasTextInspector key={`${pageId}/${contentLanguage}/${toolRegion.id}`}
            project={projectState} index={index} pageId={pageId} language={contentLanguage} pageRole={role} region={toolRegion} composed={composed}
            updateProjectState={updateProjectState} setGlobalScript={setGlobalScript} drafts={drafts} setDrafts={setDrafts}
            onFormatCaption={onFormatCaption}
            onEditTextGroups={onEditTextGroups} availableTextRegions={MAX_PAGE_REGIONS_PER_KIND - (composition?.text_regions.length ?? 0)}
            systemFonts={systemFonts} colors={extractedColors} isCurrent={isCurrent} sampling={sampling}
            textRegionRects={textRegionRects} onEdit={onEditRegions} onRectCommit={onRectCommit} />}
        </>}
        {tool === 'image' && <>
          {(composed || !toolRegion) && <RegionPicker regions={regions} selectedId={selectedRegionId} onSelect={onSelectRegion} onAdd={onAddRegion} kind="image" pageRole={role} />}
          {artworkTarget ? <div className="grid grid-cols-2 gap-1.5" data-inspector-artwork-actions>
            <button type="button" data-inspector-import-artwork data-region-import disabled={isImporting}
              onClick={() => onImportArtwork(artworkTarget)} className={actionClass}>
              <ImagePlus size={14} className="shrink-0" aria-hidden="true" />{t(hasImage ? 'layout.importReplaceArtwork' : 'layout.importArtwork')}
            </button>
            <button type="button" data-inspector-paste-artwork data-region-paste disabled={isImporting}
              onClick={() => onPasteArtwork(artworkTarget)} className={actionClass}>
              <ClipboardPaste size={14} className="shrink-0" aria-hidden="true" />{t(hasImage ? 'layout.pasteReplaceArtwork' : 'layout.pasteArtwork')}
            </button>
            {hasImage && <>
              <button type="button" data-inspector-copy-artwork disabled={isCopying} onClick={() => onCopyArtwork(artworkTarget)} className={actionClass}>
                <Copy size={14} className="shrink-0" aria-hidden="true" />{t('sidebar.copyImage')}
              </button>
              <button type="button" data-inspector-clear-artwork onClick={() => onClearArtwork(artworkTarget)} className={actionClass}>
                <Eraser size={14} className="shrink-0" aria-hidden="true" />{t('layout.clearArtwork')}
              </button>
            </>}
            <button type="button" data-canvas-ask-ai="image" disabled={!isCodexAvailable}
              title={!isCodexAvailable ? t('studio.unavailableQueue') : undefined} onClick={() => onRedrawArtwork(artworkTarget)}
              className={`${actionClass} col-span-2`}>
              <Sparkles size={13} aria-hidden="true" className="shrink-0 text-primary" />
              {t(hasImage ? 'rightSidebar.aiEditImage' : composed ? 'studio.generateThisRegion' : 'rightSidebar.aiIllustratePage')}
            </button>
          </div> : <p className="text-xs text-muted-foreground">{t('sidebar.selectArtworkHint')}</p>}
          {toolRegion?.kind === 'image' && <CanvasImageInspector key={`${pageId}/${toolRegion.id}`} project={projectState} index={index}
            imageMeta={imageMeta} hasImage={hasImage} colors={extractedColors} isCurrent={isCurrent} updateProjectState={updateProjectState}
            region={composed ? toolRegion : undefined}
            onRegionChange={(adjustments, fit) => onEditRegions([{ id: toolRegion.id, kind: 'image', action: 'update', adjustments, ...(fit && { fit }) }])}
            frameGeometry={<RegionGeometryControls region={toolRegion} project={projectState} pageId={pageId} onEdit={onEditRegions} onRectCommit={onRectCommit} />} />}
        </>}
      </div>
    </div>
  );
}
