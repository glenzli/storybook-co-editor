import { useEffect, useRef, useState } from 'react';
import { convertFileSrc, invoke } from '@tauri-apps/api/core';
import { localizeAppError } from '../i18n';
import { adoptDecorationImage, decorationTargetIsCurrent, pagePaintRevision, type DecorationTarget } from '../project/decorations';
import type { PageComposition, PageDecoration, ProjectState } from '../project/model';
import { getPageComposition } from '../project/pageComposition';
import type { WorkspaceAssets } from '../project/instance';
import { renderDecorationInput } from '../decorations/renderer';
import { renderStoryPageArtworkToCanvas, type StoryPage } from '../utils/storyPageRenderer';

interface ImageResult { filename: string; width: number; height: number }
type PaintStatus = { status: 'waiting' | 'editing' | 'cancelled' } | { status: 'ready'; path: string };
interface PaintTransfer { id?: string; target: DecorationTarget; phase: 'preparing' | 'waiting' | 'editing' | 'ready'; preview?: string }
interface AiDecoration { requestId: string; target: DecorationTarget; image?: ImageResult }

export type ChangeDecorations = (pageId: string, change: (
  layers: PageDecoration[], state: ProjectState, composition: PageComposition,
) => PageDecoration[]) => boolean;

export function useDecorationExchange({ assets, project, language, changeDecorations, model }: {
  assets: WorkspaceAssets;
  project: ProjectState | null;
  language: string;
  changeDecorations: ChangeDecorations;
  model?: { model: string; effort?: string };
}) {
  const [paint, setPaint] = useState<PaintTransfer | null>(null);
  const [ai, setAi] = useState<AiDecoration | null>(null);
  const [error, setError] = useState('');
  const [applying, setApplying] = useState(false);
  const paintRequest = useRef<symbol | null>(null);
  const paintId = useRef<string | undefined>(undefined);
  const aiRequest = useRef<string | null>(null);
  const adopting = useRef(false);
  const workspaceId = assets.workspaceId;
  const pollingId = paint?.phase !== 'ready' ? paint?.id : undefined;

  useEffect(() => () => {
    paintRequest.current = null;
    const id = paintId.current;
    paintId.current = undefined;
    if (id) void invoke('close_paint_exchange', { id, workspaceId }).catch(() => undefined);
    const requestId = aiRequest.current;
    aiRequest.current = null;
    if (requestId) void invoke('storyboard_cancel', { requestId }).catch(() => undefined);
  }, [workspaceId]);

  useEffect(() => {
    if (!pollingId) return;
    let stopped = false;
    let querying = false;
    const poll = async () => {
      if (querying || stopped) return;
      querying = true;
      try {
        const result = await invoke<PaintStatus>('paint_exchange_status', { id: pollingId, workspaceId });
        if (stopped || pollingId !== paintId.current) return;
        if (result.status === 'cancelled') {
          paintId.current = undefined;
          paintRequest.current = null;
          setPaint(null);
          void invoke('close_paint_exchange', { id: pollingId, workspaceId }).catch(() => undefined);
        } else if (result.status === 'ready') {
          setPaint(previous => previous && { ...previous, phase: 'ready', preview: convertFileSrc(result.path) });
        } else if (result.status === 'editing') {
          setPaint(previous => previous && (previous.phase === 'editing' ? previous : { ...previous, phase: 'editing' }));
        }
      } catch (failure) {
        if (!stopped) setError(localizeAppError(failure));
      } finally {
        querying = false;
      }
    };
    void poll();
    const timer = window.setInterval(() => { void poll(); }, 1300);
    return () => { stopped = true; window.clearInterval(timer); };
  }, [pollingId, workspaceId]);

  const startPaint = async (pageId: string, page: StoryPage, composition: PageComposition, layer?: PageDecoration) => {
    if (paintRequest.current || !project) return;
    const token = Symbol();
    paintRequest.current = token;
    const target = layer ? { pageId, layer } : { pageId, pageRevision: pagePaintRevision(project, composition) };
    setError('');
    setPaint({ phase: 'preparing', target });
    try {
      const canvas = layer ? await renderDecorationInput({ ...layer, ...(layer.source && { source: assets.image(layer.source) }) }, page.width, page.height)
        : await renderStoryPageArtworkToCanvas(page, 4096);
      let pngBase64: string;
      try { pngBase64 = canvas.toDataURL('image/png').split(',')[1]; }
      finally { canvas.width = canvas.height = 0; }
      if (paintRequest.current !== token) return;
      const id = await invoke<string>('open_paint_exchange', { workspaceId, pngBase64 });
      if (paintRequest.current !== token) {
        await invoke('close_paint_exchange', { id, workspaceId });
        return;
      }
      paintId.current = id;
      setPaint({ id, phase: 'waiting', target });
    } catch (failure) {
      if (paintRequest.current !== token) return;
      paintRequest.current = null;
      setPaint(null);
      setError(localizeAppError(failure));
    }
  };

  const closePaint = () => {
    paintRequest.current = null;
    const id = paintId.current;
    paintId.current = undefined;
    setPaint(null);
    if (id) void invoke('close_paint_exchange', { id, workspaceId }).catch(failure => setError(localizeAppError(failure)));
  };

  const generate = async (pageId: string, description: string, layer?: PageDecoration) => {
    if (!model || !description.trim() || aiRequest.current) return;
    const requestId = crypto.randomUUID();
    const target = { pageId, layer };
    aiRequest.current = requestId;
    setError('');
    setAi({ requestId, target });
    try {
      const image = await invoke<ImageResult>('storyboard_generate_decoration', {
        request: { workspaceId, requestId, model: model.model, effort: model.effort, description: description.trim() },
      });
      if (aiRequest.current === requestId) setAi({ requestId, target, image });
    } catch (failure) {
      if (aiRequest.current !== requestId) return;
      aiRequest.current = null;
      setAi(null);
      setError(localizeAppError(failure));
    }
  };

  const closeAi = () => {
    const requestId = aiRequest.current;
    aiRequest.current = null;
    setAi(null);
    if (requestId) void invoke('storyboard_cancel', { requestId }).catch(() => undefined);
  };

  const canReplace = (target?: DecorationTarget) => {
    if (!target || !project) return false;
    const composition = getPageComposition(project, target.pageId, language);
    return Boolean(composition && decorationTargetIsCurrent(project, composition, target));
  };

  const adopt = async (kind: 'paint' | 'ai', replace: boolean) => {
    const target = kind === 'paint' ? paint?.target : ai?.target;
    if (!target || adopting.current || (replace && !canReplace(target))) return;
    if (kind === 'paint' ? paint?.phase !== 'ready' : !ai?.image) return;
    adopting.current = true;
    setApplying(true);
    setError('');
    try {
      const image = kind === 'paint'
        ? await invoke<ImageResult>('import_paint_exchange', { id: paint!.id, workspaceId })
        : { ...ai!.image!, filename: await invoke<string>('storyboard_promote', { workspaceId, filename: ai!.image!.filename }) };
      if (kind === 'paint' ? paintId.current !== paint?.id : aiRequest.current !== ai?.requestId) return;
      const applied = changeDecorations(target.pageId, (layers, current, composition) => {
        if (replace && !decorationTargetIsCurrent(current, composition, target)) throw new Error('DECORATION_TARGET_CHANGED');
        return adoptDecorationImage(layers, target, { ...image, source: image.filename }, {
          width: current.canvas_width || 1024, height: current.canvas_height || 1024,
        }, replace);
      });
      if (!applied) return;
      if (kind === 'paint') closePaint();
      else closeAi();
    } catch (failure) {
      setError(localizeAppError(failure));
    } finally {
      adopting.current = false;
      setApplying(false);
    }
  };

  return { paint, ai, applying, error, startPaint, closePaint, generate, closeAi, adopt, canReplace };
}
