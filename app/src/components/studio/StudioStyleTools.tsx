import { ChevronDown, Palette, Sparkles } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { WorkspaceAssets } from '../../project/instance';
import { StudioStyleFitDetail, StudioStyleFitProgress, StudioStyleFitStart } from './StudioStyleFit';
import { StudioStyleLibrary } from './StudioStyleLibrary';
import type { useStudioMaterials } from './useStudioMaterials';
import type { StudioStyleToolState } from './useStudioStyleTools';
import type { useStudioModels } from './studioModels';
import './studioStyleTools.css';

type Dialog = { kind: 'library' | 'start'; unsavedStyle: boolean } | { kind: 'detail'; jobId: string };

export function StudioStyleTools({ tools, assets, style, references, materials, models, drawingReady, visible, hasStyleDraft }: {
  tools: StudioStyleToolState;
  assets: WorkspaceAssets;
  style: string;
  references: string[];
  materials: ReturnType<typeof useStudioMaterials>;
  models: ReturnType<typeof useStudioModels>;
  drawingReady: boolean;
  visible: boolean;
  hasStyleDraft: () => boolean;
}) {
  const { t } = useTranslation();
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const previousFocus = useRef<HTMLElement | null>(null);
  const display = (next: Dialog) => {
    previousFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setDialog(next);
  };
  const close = () => {
    setDialog(null);
    const previous = previousFocus.current;
    previousFocus.current = null;
    if (previous?.isConnected) window.requestAnimationFrame(() => previous.focus({ preventScroll: true }));
  };
  useEffect(() => { if (!visible) setDialog(null); }, [visible]);
  const job = tools.latestJob;
  const compare = (jobId: string) => display({ kind: 'detail', jobId });
  const openLibrary = () => {
    display({ kind: 'library', unsavedStyle: hasStyleDraft() });
    void tools.refreshProfiles();
  };
  const openFit = () => {
    if (job?.status === 'running') compare(job.id);
    else display({ kind: 'start', unsavedStyle: hasStyleDraft() });
  };
  return <div className="studio-style-tools" data-studio-style-tools>
    <div className="studio-style-tools-bar">
      <button type="button" className="studio-button studio-style-library-trigger"
        aria-haspopup="dialog" aria-label={tools.currentProfile ? t('studio.styleTools.openCurrent', { name: tools.currentProfile.name }) : t('studio.styleTools.library')}
        title={tools.currentProfile?.name ?? t('studio.styleTools.library')} data-style-library-open
        data-style-current-profile={tools.currentProfile?.id} onClick={openLibrary}>
        <Palette size={15} aria-hidden="true" />
        <span>{tools.currentProfile?.name ?? t('studio.styleTools.library')}</span>
        <ChevronDown size={12} aria-hidden="true" />
      </button>
      <button type="button" className="studio-button studio-style-fit-trigger" aria-haspopup="dialog" data-style-fit-open onClick={openFit}>
        <Sparkles size={14} aria-hidden="true" /><span>{t('studio.styleTools.fit')}</span>
      </button>
    </div>
    {job && <StudioStyleFitProgress key={job.id} job={job} workspaceId={assets.workspaceId} stopping={tools.stoppingJobs.includes(job.id)}
      compare={() => compare(job.id)} stop={async () => { await tools.cancel(job.id); }} />}
    {tools.jobsError && <div role="alert" className="studio-style-tool-error">
      <span>{tools.jobsError}</span><button type="button" className="studio-button" onClick={() => void tools.refreshJobs()}>{t('studio.retry')}</button>
    </div>}
    {visible && dialog?.kind === 'library' && <StudioStyleLibrary tools={tools} canSaveCurrent={Boolean(style.trim())}
      unsavedStyle={dialog.unsavedStyle} close={close} />}
    {visible && dialog?.kind === 'start' && <StudioStyleFitStart tools={tools} assets={assets} references={references} materials={materials}
      models={models} drawingReady={drawingReady} unsavedStyle={dialog.unsavedStyle} close={close} started={close} />}
    {visible && dialog?.kind === 'detail' && <StudioStyleFitDetail tools={tools} workspaceId={assets.workspaceId} initialJobId={dialog.jobId} close={close} />}
  </div>;
}
