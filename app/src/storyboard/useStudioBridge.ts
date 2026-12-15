import { useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { getDefaultProjectLanguage, getProjectLanguageTags } from '../project/languages';
import { sameProjectContent } from '../project/history';
import type { ProjectInfo, ProjectState } from '../project/model';
import { isPagePrintOnly } from '../project/pageSettings';
import { getStoryboard, isStoryboardReferenceFilename, MAX_STORY_CHARACTERS } from '../project/storyboard';
import { isStudioCharacterBox, parseLocalStudioActions, parseStudioActions, requireStudioLanguage, type StudioCharacterBox, type StudioDockProps } from './contract';
import { applyStudioBatch } from './operations';
import { buildStudioContext, previewWorkspacePage, renderCharacterReferenceCrops } from './preview';

const CHARACTER_REFERENCE_DEADLINE_MS = 7_000;

export interface BridgeHost {
  workspaceId: string | null;
  language: string;
  aiAvailable: boolean;
  getProjectSnapshot: () => ProjectInfo | null;
  getSelectedPageId: (state: ProjectState) => string | null;
  selectPageId: (pageId: string) => void;
  updateProjectState: (state: ProjectState, guard: { workspaceId: string; expectedLastModified: string }) => ProjectState | null;
}

export interface EditorRequest {
  requestId: string;
  kind: 'context' | 'preview' | 'edit';
  workspaceId: string;
  language?: string;
  expectedLastModified?: string;
  pageId?: string;
  actions?: unknown;
  expiresAt: number;
}

function requireOpenProject(host: BridgeHost, workspaceId?: string, revision?: string) {
  const snapshot = host.getProjectSnapshot();
  if (!snapshot || snapshot.workspace_id !== host.workspaceId || snapshot.workspace_id !== (workspaceId ?? host.workspaceId)) {
    throw new Error('PROJECT_WORKSPACE_CHANGED');
  }
  if (revision !== undefined && snapshot.state.last_modified !== revision) throw new Error('STALE_PROJECT_STATE');
  const language = getProjectLanguageTags(snapshot.state).includes(host.language)
    ? host.language : getDefaultProjectLanguage(snapshot.state);
  return { snapshot, language };
}

function requireLiveRequest(request: EditorRequest) {
  if (!Number.isFinite(request.expiresAt) || Date.now() >= request.expiresAt) throw new Error('STUDIO_REQUEST_EXPIRED');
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
): Promise<(string | undefined)[]> {
  signal?.throwIfAborted();
  if (!expectedLastModified) throw new Error('STUDIO_REVISION_REQUIRED');
  const { snapshot, language } = requireOpenProject(getHost(), workspaceId, expectedLastModified);
  const index = getStoryboard(snapshot.state).page_ids.indexOf(pageId);
  const image = snapshot.state.visible_images[index];
  if (!image || image.startsWith('blank://') || isPagePrintOnly(snapshot.state, index)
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
    for await (const dataUrl of renderCharacterReferenceCrops(snapshot, language, pageId, boxes, controller.signal)) {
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

interface StudioImageQueue {
  workspaceId: string;
  enqueue: NonNullable<Parameters<StudioDockProps['registerImages']>[0]>;
}

export function bindStudioEditorRequests(getHost: () => BridgeHost, getImages: () => StudioImageQueue | null) {
  let disposed = false;
  const stop = listen<EditorRequest>('storybook-editor-request', event => {
    if (disposed) return;
    const request = event.payload;
    const respond = async (): Promise<object> => {
      requireLiveRequest(request);
      const current = getHost();
      const { snapshot, language } = requireOpenProject(current, request.workspaceId, request.expectedLastModified);
      if (request.kind === 'context') {
        const context = buildStudioContext(snapshot, language, current.getSelectedPageId(snapshot.state));
        requireLiveRequest(request);
        return context;
      }
      if (typeof request.expectedLastModified !== 'string' || !request.expectedLastModified) throw new Error('STUDIO_REVISION_REQUIRED');
      requireStudioLanguage(request.language, language);
      if (request.kind === 'preview') {
        const id = request.pageId ?? current.getSelectedPageId(snapshot.state);
        if (!id) throw new Error('STUDIO_NO_PAGE_SELECTED');
        const dataUrl = await previewWorkspacePage(snapshot, language, id);
        requireLiveRequest(request);
        const live = requireOpenProject(getHost(), request.workspaceId, request.expectedLastModified);
        requireStudioLanguage(language, live.language);
        return { dataUrl };
      }
      if (request.kind !== 'edit') throw new Error('STUDIO_INVALID_REQUEST');

      const actions = parseStudioActions(request.actions);
      if (actions.some(action => action.type === 'illustrate')
          && actions.some(action => action.type !== 'illustrate' && action.type !== 'select')) {
        throw new Error('STUDIO_SUBMIT_ILLUSTRATIONS_SEPARATELY');
      }
      const batch = applyStudioBatch(snapshot.state, language, actions);
      const changed = !sameProjectContent(snapshot.state, batch.state);
      let state = snapshot.state;
      let queued = 0;
      const enqueue = getImages();
      requireLiveRequest(request);
      if (batch.illustrations.length > 0) {
        if (!current.aiAvailable || enqueue?.workspaceId !== request.workspaceId) throw new Error('STUDIO_ILLUSTRATION_QUEUE_UNAVAILABLE');
        queued = enqueue.enqueue(batch.illustrations);
      } else if (changed) {
        state = current.updateProjectState(batch.state, {
          workspaceId: request.workspaceId, expectedLastModified: request.expectedLastModified,
        }) ?? state;
      }
      if (batch.selectedPageId) current.selectPageId(batch.selectedPageId);
      return {
        workspaceId: request.workspaceId,
        lastModified: state.last_modified,
        language,
        selectedPageId: current.getSelectedPageId(state),
        changed,
        queued,
      };
    };
    const reply = (value: { result: object } | { error: string }) => (
      disposed ? undefined : invoke('storybook_editor_reply', { requestId: request.requestId, ...value })
    );
    void respond().then(result => reply({ result }), error => reply({ error: error instanceof Error ? error.message : String(error) }))
      .catch(error => console.error('Could not reply to Storybook MCP', error));
  });
  return () => {
    disposed = true;
    void stop.then(unsubscribe => unsubscribe()).catch(console.error);
  };
}

export function useStudioBridge(host: BridgeHost) {
  const latest = useRef(host);
  const images = useRef<StudioImageQueue | null>(null);
  useLayoutEffect(() => { latest.current = host; });

  const registerImages = useCallback<StudioDockProps['registerImages']>(enqueue => {
    if (enqueue && host.workspaceId) images.current = { workspaceId: host.workspaceId, enqueue };
    else if (images.current?.workspaceId === host.workspaceId) images.current = null;
  }, [host.workspaceId]);

  const context = useCallback<StudioDockProps['context']>(() => {
    const current = latest.current;
    const { snapshot, language } = requireOpenProject(current, host.workspaceId ?? undefined);
    return buildStudioContext(snapshot, language, current.getSelectedPageId(snapshot.state));
  }, [host.workspaceId]);

  const preview = useCallback<StudioDockProps['preview']>(async (pageId, signal) => {
    const current = latest.current;
    const { snapshot, language } = requireOpenProject(current, host.workspaceId ?? undefined);
    const id = pageId ?? current.getSelectedPageId(snapshot.state);
    if (!id) throw new Error('STUDIO_NO_PAGE_SELECTED');
    const result = await previewWorkspacePage(snapshot, language, id, signal);
    const live = requireOpenProject(latest.current, snapshot.workspace_id, snapshot.state.last_modified);
    if (live.language !== language) throw new Error('STALE_PROJECT_STATE');
    return result;
  }, [host.workspaceId]);

  const extractCharacterReferences = useCallback<StudioDockProps['extractCharacterReferences']>(
    (...args) => extractWorkspaceCharacterReferences(() => latest.current, host.workspaceId ?? undefined, ...args),
    [host.workspaceId],
  );

  const apply = useCallback<StudioDockProps['apply']>((actions, expectedLastModified) => {
    const current = latest.current;
    const { snapshot, language } = requireOpenProject(current, host.workspaceId ?? undefined, expectedLastModified);
    const batch = applyStudioBatch(snapshot.state, language, parseLocalStudioActions(actions), true);
    if (batch.illustrations.length > 0) throw new Error('STUDIO_SUBMIT_ILLUSTRATIONS_SEPARATELY');
    current.updateProjectState(batch.state, { workspaceId: snapshot.workspace_id, expectedLastModified });
    if (batch.selectedPageId) current.selectPageId(batch.selectedPageId);
  }, [host.workspaceId]);

  useEffect(() => bindStudioEditorRequests(() => latest.current, () => images.current), []);

  return { apply, context, preview, extractCharacterReferences, registerImages };
}
