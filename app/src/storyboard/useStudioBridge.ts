import { useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { getProjectLanguageTags } from '../project/languages';
import type { ScriptPageRemoval } from '../editor/scriptStructure';
import type { ProjectInfo, ProjectState } from '../project/model';
import type { WorkspaceAssets } from '../project/instance';
import { requiresPageComposition } from '../project/pageComposition';
import { getStoryboard, isStoryboardReferenceFilename, MAX_STORY_CHARACTERS } from '../project/storyboard';
import { isStudioCharacterBox, parseLocalStudioActions, requireStudioLanguage,
  type StudioCharacterBox, type StudioCharacterCropSource, type StudioDockProps, type StudioToolRegistration, type StudioToolRequest } from './contract';
import { applyStudioBatch } from './operations';
import { buildStudioContext, previewWorkspacePage, renderCharacterReferenceCrops, sameWorkspacePagePreview } from './preview';

const CHARACTER_REFERENCE_DEADLINE_MS = 7_000;

export interface BridgeHost {
  workspaceId: string | null;
  assets: WorkspaceAssets;
  language: string;
  systemFonts?: readonly string[];
  getProjectSnapshot: () => ProjectInfo | null;
  getSelectedPageId: (state: ProjectState) => string | null;
  getSelectedRegionId?: (state: ProjectState) => string | null;
  selectPageId: (pageId: string) => void;
  selectRegionId?: (pageId: string, regionId: string) => void;
  confirmScriptPageRemoval?: (removed: ScriptPageRemoval) => boolean;
  updateProjectState: (state: ProjectState, guard: { workspaceId: string; expectedLastModified: string }) => ProjectState | null;
  prepareGeneration: StudioDockProps['prepareGeneration'];
}

export interface EditorRequest extends Partial<Pick<StudioToolRequest, 'plan' | 'attachments' | 'source' | 'message' | 'target' | 'pageFeedback'>> {
  requestId: string;
  kind: 'context' | 'preview' | 'studio_tool';
  workspaceId: string;
  language?: string;
  expectedLastModified?: string;
  pageId?: string;
  expiresAt: number;
}

function requireOpenProject(host: BridgeHost, workspaceId?: string, revision?: string) {
  const snapshot = host.getProjectSnapshot();
  if (!snapshot || snapshot.workspace_id !== host.workspaceId || snapshot.workspace_id !== host.assets.workspaceId
    || snapshot.workspace_id !== (workspaceId ?? host.workspaceId)) {
    throw new Error('PROJECT_WORKSPACE_CHANGED');
  }
  if (revision !== undefined && snapshot.state.last_modified !== revision) throw new Error('STALE_PROJECT_STATE');
  if (!getProjectLanguageTags(snapshot.state).includes(host.language)) throw new Error('STUDIO_LANGUAGE_CHANGED');
  return { snapshot, language: host.language, host };
}

function requireLiveRequest(request: EditorRequest) {
  if (!Number.isFinite(request.expiresAt) || Date.now() >= request.expiresAt) throw new Error('STUDIO_REQUEST_EXPIRED');
}

async function readLivePagePreview(getHost: () => BridgeHost, { snapshot, language, host }: ReturnType<typeof requireOpenProject>,
  { pageId, signal, revision }: { pageId?: string; signal?: AbortSignal; revision?: string }) {
  const id = pageId ?? host.getSelectedPageId(snapshot.state);
  if (!id) throw new Error('STUDIO_NO_PAGE_SELECTED');
  const result = await previewWorkspacePage(snapshot, language, id, host.assets.image, signal);
  signal?.throwIfAborted();
  const live = requireOpenProject(getHost(), snapshot.workspace_id, revision);
  requireStudioLanguage(language, live.language);
  if (live.snapshot.state.last_modified !== snapshot.state.last_modified
    && !sameWorkspacePagePreview(snapshot, live.snapshot, language, id)) throw new Error('STALE_PROJECT_STATE');
  return result;
}

async function importCharacterReference(workspaceId: string, dataUrl: string, signal: AbortSignal) {
  signal.throwIfAborted();
  let onAbort: (() => void) | undefined;
  const cancelled = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([invoke<string>('storyboard_import_reference', { workspaceId, dataUrl }), cancelled]);
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

export async function extractWorkspaceCharacterReferences(
  getHost: () => BridgeHost,
  workspaceId: string | undefined,
  pageId: string,
  boxes: (StudioCharacterBox | null)[],
  expectedLastModified: string,
  signal?: AbortSignal,
  cropSource: StudioCharacterCropSource = 'preview',
): Promise<(string | undefined)[]> {
  signal?.throwIfAborted();
  if (!expectedLastModified) throw new Error('STUDIO_REVISION_REQUIRED');
  const captured = getHost();
  const { snapshot, language } = requireOpenProject(captured, workspaceId, expectedLastModified);
  const index = getStoryboard(snapshot.state).page_ids.indexOf(pageId);
  const image = snapshot.state.visible_images[index];
  if ((cropSource !== 'preview' && cropSource !== 'artwork') || !image || image.startsWith('blank://')
    || (cropSource === 'artwork' && requiresPageComposition(snapshot.state, pageId, language))
    || boxes.length > MAX_STORY_CHARACTERS || !Array.from(boxes).every(box => box === null || isStudioCharacterBox(box))) {
    throw new Error('STUDIO_INVALID_CHARACTER_EXTRACTION');
  }

  const verifyPage = () => {
    signal?.throwIfAborted();
    const live = requireOpenProject(getHost(), snapshot.workspace_id, expectedLastModified);
    if (live.language !== language || live.snapshot.state.visible_images[index] !== image
      || getStoryboard(live.snapshot.state).page_ids[index] !== pageId) throw new Error('STALE_PROJECT_STATE');
  };

  const controller = new AbortController();
  const abort = () => controller.abort(signal?.reason);
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  const timedOut = Symbol('character reference deadline');
  const timer = setTimeout(() => controller.abort(timedOut), CHARACTER_REFERENCE_DEADLINE_MS);
  const references = Array<string | undefined>(boxes.length).fill(undefined);
  let card = 0;
  try {
    for await (const dataUrl of renderCharacterReferenceCrops(snapshot, language, pageId, boxes, captured.assets.image, controller.signal, cropSource)) {
      verifyPage();
      controller.signal.throwIfAborted();
      if (dataUrl) {
        const reference = await importCharacterReference(snapshot.workspace_id, dataUrl, controller.signal)
          .catch((reason: unknown) => {
            const code = reason instanceof Error ? reason.message : reason;
            if (code === 'PROJECT_CHANGED' || code === 'PROJECT_WORKSPACE_CHANGED' || code === 'STALE_PROJECT_STATE') throw reason;
            controller.signal.throwIfAborted();
            return undefined;
          });
        verifyPage();
        controller.signal.throwIfAborted();
        if (isStoryboardReferenceFilename(reference)) references[card] = reference;
      }
      card += 1;
    }
  } catch (reason) {
    if (reason !== timedOut) throw reason;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
  verifyPage();
  return references;
}

interface RegisteredStudioTools extends StudioToolRegistration {
  workspaceId: string;
}

export function bindStudioEditorRequests(getHost: () => BridgeHost, getTools: () => RegisteredStudioTools | null = () => null) {
  let disposed = false;
  const pending = new Set<AbortController>();
  const withDeadline = async <T>(request: EditorRequest, operation: (signal: AbortSignal) => Promise<T>): Promise<T> => {
    requireLiveRequest(request);
    const controller = new AbortController();
    pending.add(controller);
    const timer = setTimeout(() => controller.abort(new Error('STUDIO_REQUEST_EXPIRED')), request.expiresAt - Date.now());
    try {
      return await operation(controller.signal);
    } finally {
      clearTimeout(timer);
      pending.delete(controller);
    }
  };
  const stop = listen<EditorRequest>('storybook-editor-request', event => {
    if (disposed) return;
    const request = event.payload;
    const respond = async (): Promise<object> => {
      requireLiveRequest(request);
      const current = getHost();
      const initial = requireOpenProject(current, request.workspaceId, request.expectedLastModified);
      const snapshot = initial.snapshot;
      const { language } = initial;
      if (request.kind === 'context') {
        let revision = snapshot.state.last_modified;
        try {
          await current.prepareGeneration(snapshot.workspace_id, revision);
        } catch (error) {
          // An unpinned context read may discover a missed native update during synchronization.
          // Re-read once with the actual revision; scoped reads and all writes remain strictly guarded.
          const code = error instanceof Error ? error.message : String(error);
          if (request.expectedLastModified !== undefined || code !== 'STALE_PROJECT_STATE') throw error;
          const live = getHost();
          const fresh = requireOpenProject(live, request.workspaceId);
          requireStudioLanguage(language, fresh.language);
          if (revision === fresh.snapshot.state.last_modified) throw error;
          requireLiveRequest(request);
          revision = fresh.snapshot.state.last_modified;
          await live.prepareGeneration(fresh.snapshot.workspace_id, revision);
        }
        requireLiveRequest(request);
        const live = getHost();
        const fresh = requireOpenProject(live, request.workspaceId, revision);
        requireStudioLanguage(language, fresh.language);
        const context = buildStudioContext(fresh.snapshot, language, live.getSelectedPageId(fresh.snapshot.state), live.systemFonts,
          live.getSelectedRegionId?.(fresh.snapshot.state));
        const tools = getTools();
        return { ...context, ...(tools?.workspaceId === snapshot.workspace_id && { pendingCandidates: tools.pendingCandidates() }) };
      }
      requireStudioLanguage(request.language, language);
      if (request.kind === 'preview') {
        if (request.expectedLastModified === undefined && !request.pageId) throw new Error('STUDIO_REVISION_REQUIRED');
        return withDeadline(request, async signal => {
          const dataUrl = await readLivePagePreview(getHost, initial, { pageId: request.pageId, signal, revision: request.expectedLastModified });
          requireLiveRequest(request);
          return { dataUrl };
        });
      }
      if (request.kind === 'studio_tool') {
        if (typeof request.expectedLastModified !== 'string' || !request.expectedLastModified) throw new Error('STUDIO_REVISION_REQUIRED');
        const tools = getTools();
        if (tools?.workspaceId !== request.workspaceId) throw new Error('STUDIO_TOOL_UNAVAILABLE');
        const toolRequest: StudioToolRequest = { requestId: request.requestId, workspaceId: request.workspaceId,
          expectedLastModified: request.expectedLastModified, language, expiresAt: request.expiresAt, plan: request.plan,
          attachments: request.attachments, source: request.source, message: request.message,
          target: request.target, pageFeedback: request.pageFeedback };
        return withDeadline(request, signal => tools.execute(toolRequest, signal));
      }
      throw new Error('STUDIO_INVALID_REQUEST');
    };
    const reply = (value: { result: object } | { error: string }) => (
      disposed ? undefined : invoke('storybook_editor_reply', { requestId: request.requestId, ...value })
    );
    void respond().then(result => reply({ result }), error => reply({ error: error instanceof Error ? error.message : String(error) }))
      .catch(error => console.error('Could not reply to Storybook MCP', error));
  });
  return () => {
    disposed = true;
    for (const controller of pending) controller.abort(new Error('PROJECT_WORKSPACE_CHANGED'));
    pending.clear();
    void stop.then(unsubscribe => unsubscribe()).catch(console.error);
  };
}

export function useStudioBridge(host: BridgeHost) {
  const latest = useRef(host);
  const tools = useRef<RegisteredStudioTools | null>(null);
  useLayoutEffect(() => { latest.current = host; });

  const registerStudioTools = useCallback<StudioDockProps['registerStudioTools']>(registration => {
    if (registration && host.workspaceId) tools.current = { workspaceId: host.workspaceId, ...registration };
    else if (tools.current?.workspaceId === host.workspaceId) tools.current = null;
  }, [host.workspaceId]);

  const context = useCallback<StudioDockProps['context']>(() => {
    const current = latest.current;
    const { snapshot, language } = requireOpenProject(current, host.workspaceId ?? undefined);
    return buildStudioContext(snapshot, language, current.getSelectedPageId(snapshot.state), current.systemFonts,
      current.getSelectedRegionId?.(snapshot.state));
  }, [host.workspaceId]);

  const preview = useCallback<StudioDockProps['preview']>(async (pageId, signal) => {
    const initial = requireOpenProject(latest.current, host.workspaceId ?? undefined);
    return readLivePagePreview(() => latest.current, initial, { pageId, signal });
  }, [host.workspaceId]);

  const extractCharacterReferences = useCallback<StudioDockProps['extractCharacterReferences']>(
    (...args) => extractWorkspaceCharacterReferences(() => latest.current, host.workspaceId ?? undefined, ...args),
    [host.workspaceId],
  );

  const apply = useCallback<StudioDockProps['apply']>((actions, expectedLastModified) => {
    const current = latest.current;
    const { snapshot, language } = requireOpenProject(current, host.workspaceId ?? undefined, expectedLastModified);
    const batch = applyStudioBatch(snapshot.state, language, parseLocalStudioActions(actions), true, current.systemFonts);
    if (batch.illustrations.length > 0) throw new Error('STUDIO_SUBMIT_ILLUSTRATIONS_SEPARATELY');
    if (batch.scriptPageRemoval && current.confirmScriptPageRemoval?.(batch.scriptPageRemoval) === false) {
      throw new Error('SCRIPT_PAGE_REMOVAL_CANCELLED');
    }
    current.updateProjectState(batch.state, { workspaceId: snapshot.workspace_id, expectedLastModified });
    if (batch.selectedPageId) current.selectPageId(batch.selectedPageId);
    if (batch.selectedPageId && batch.selectedRegionId) current.selectRegionId?.(batch.selectedPageId, batch.selectedRegionId);
  }, [host.workspaceId]);

  useEffect(() => bindStudioEditorRequests(() => latest.current, () => tools.current), []);

  return { apply, context, preview, extractCharacterReferences, registerStudioTools };
}
