import { useMemo, useState } from 'react';
import { Sparkles } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useProject } from '../ProjectContext';
import type { ProjectState } from '../project/model';
import { isBackCoverPage, isPagePrintOnly, isStoryDraftPlaceholder } from '../project/pageSettings';
import { getStoryboard } from '../project/storyboard';
import { getStoryPageRole, hasStoryTitle } from '../story/script';
import { sampleNaturalBackdropTint } from '../text-design/backdropTint';
import { buildStoryPages } from '../utils/storyPageRenderer';
import type { BackdropSamplingContext } from './right-sidebar/backdropSampling';
import { CanvasTextInspector, type CoverTextDrafts } from './canvas-tools/CanvasTextInspector';
import { CanvasImageInspector } from './canvas-tools/CanvasImageInspector';

export type CanvasTool = 'text' | 'image';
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
}

export function CanvasTools({ tool, projectState, updateProjectState, setGlobalScript, contentLanguage, selectedIdx,
  selectedImage, getSelectedPageId, imageMeta, isAiAvailable, onAskAiText, onRedrawImage, systemFonts, extractedColors,
  xyBounds, authorBounds }: CanvasToolsProps) {
  const { t } = useTranslation();
  const { activeWorkspaceId, getProjectSnapshot } = useProject();
  const [coverDrafts, setCoverDrafts] = useState<CoverTextDrafts>({});
  const samplingPage = useMemo(() => {
    if (tool !== 'text' || !projectState || selectedIdx === null || !selectedImage || selectedImage.startsWith('blank://')) return undefined;
    const sources = [...projectState.visible_images];
    sources[selectedIdx] = selectedImage;
    return buildStoryPages(projectState, sources)[selectedIdx];
  }, [tool, projectState, selectedIdx, selectedImage]);

  if (!tool || !projectState) return null;
  if (selectedIdx === null || selectedIdx < 0 || !projectState.visible_images[selectedIdx]) {
    return <p className="p-3 text-xs text-muted-foreground">{t('rightSidebar.selectPage')}</p>;
  }

  const index = selectedIdx;
  const pageId = getStoryboard(projectState).page_ids[index];
  const revision = projectState.last_modified;
  const isCurrent = () => {
    const live = getProjectSnapshot();
    return Boolean(live && live.workspace_id === activeWorkspaceId && live.state.last_modified === revision && getSelectedPageId(live.state) === pageId);
  };
  const samplingFor = (layer: 'main' | 'author'): BackdropSamplingContext | undefined => {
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
  const hasImage = Boolean(selectedImage && !selectedImage.startsWith('blank://'));
  const blank = projectState.visible_images[index].startsWith('blank://');
  const pendingIllustration = isStoryDraftPlaceholder(projectState.visible_images[index], role);
  const canAsk = isAiAvailable && (tool === 'text' || hasImage || blank);
  const aiLabel = tool === 'text' ? t('rightSidebar.aiTypography')
    : t(blank ? 'rightSidebar.aiIllustratePage' : 'rightSidebar.aiEditImage');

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
            onClick={tool === 'text' ? onAskAiText : onRedrawImage}
            className="flex shrink-0 items-center gap-1 rounded border border-border px-2 py-1 text-xs font-medium text-foreground hover:bg-muted disabled:cursor-not-allowed disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary">
            <Sparkles size={13} aria-hidden="true" className="text-primary" />{aiLabel}
          </button>
        </div>
        {tool === 'text'
          ? <CanvasTextInspector project={projectState} index={index} pageId={pageId} language={contentLanguage}
              updateProjectState={updateProjectState} setGlobalScript={setGlobalScript} coverDrafts={coverDrafts} setCoverDrafts={setCoverDrafts}
              systemFonts={systemFonts} colors={extractedColors} xyBounds={xyBounds} authorBounds={authorBounds} isCurrent={isCurrent} samplingFor={samplingFor} />
          : <CanvasImageInspector key={pageId} project={projectState} index={index} imageMeta={imageMeta} hasImage={hasImage}
              colors={extractedColors} isCurrent={isCurrent} updateProjectState={updateProjectState} />}
      </div>
    </div>
  );
}
