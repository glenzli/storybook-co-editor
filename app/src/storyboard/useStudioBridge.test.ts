import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProjectHistory, sameProjectContent } from '../project/history';
import { createProjectLanguage } from '../project/languages';
import type { ProjectState } from '../project/model';
import { nextProjectRevision } from '../project/reconcile';
import { parseStoryScript } from '../story/script';
import type { StudioAction, StudioContext } from './contract';
import { applyStudioBatch } from './operations';
import { previewWorkspacePage } from './preview';
import { bindStudioEditorRequests, type BridgeHost, type EditorRequest } from './useStudioBridge';

interface EditorReply {
  requestId: string;
  result?: object;
  error?: string;
}

const transport = vi.hoisted(() => ({
  handle: undefined as ((event: { payload: EditorRequest }) => void) | undefined,
  replies: new Map<string, (reply: EditorReply) => void>(),
  loadFonts: vi.fn<() => Promise<void>>(),
}));

vi.mock('@tauri-apps/api/event', () => ({
  listen: async (name: string, handle: typeof transport.handle) => {
    expect(name).toBe('storybook-editor-request');
    transport.handle = handle;
    return () => { transport.handle = undefined; };
  },
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: async (command: string, reply: EditorReply) => {
    expect(command).toBe('storybook_editor_reply');
    transport.replies.get(reply.requestId)?.(reply);
    transport.replies.delete(reply.requestId);
  },
}));

vi.mock('../utils/fonts', async importOriginal => ({
  ...await importOriginal<typeof import('../utils/fonts')>(),
  waitForProjectFonts: transport.loadFonts,
}));
vi.mock('../i18n', () => ({ default: { t: (key: string) => key } }));

const workspaceId = 'storybook-bridge-fixture';
const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==';
let unbind: (() => void) | undefined;

afterEach(() => {
  unbind?.();
  unbind = undefined;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  transport.replies.clear();
  transport.loadFonts.mockReset();
});

function setup() {
  const base = applyStudioBatch({
    project_name: 'Lantern', last_modified: '2026-12-15T00:00:00Z', canvas_width: 1024, canvas_height: 768,
    visible_images: [], trashed_images: [], default_language: 'en-US',
    languages: { 'en-US': createProjectLanguage('en-US') },
  }, 'en-US', [
    { type: 'materials', source: 'Private original', references: ['reference.png'] },
    { type: 'paginate', cover: 'Lantern', author: 'Mica', title: null, pages: [
      { text: 'Mica found a light.', scene: 'A lantern on a river bank' },
      { text: 'She carried it home.', scene: 'Lantern light in the forest' },
    ] },
  ]).state;
  let project: ProjectState = {
    ...base,
    languages: { ...base.languages, 'zh-CN': createProjectLanguage('zh-CN', '[封面]\n灯\n[1]\n米卡找到灯。\n[2]\n米卡带回灯。') },
  };
  const history = new ProjectHistory<ProjectState>(structuredClone, 50, sameProjectContent);
  history.reset(project);
  const original = project;
  const page = project.storyboard!.page_ids[1];
  const nextPage = project.storyboard!.page_ids[2];
  let selected = page;
  const commit = vi.fn<BridgeHost['updateProjectState']>((state, guard) => {
    expect(guard).toEqual({ workspaceId, expectedLastModified: project.last_modified });
    project = { ...state, last_modified: nextProjectRevision(project.last_modified) };
    history.push(project);
    return project;
  });
  const host: BridgeHost = {
    workspaceId,
    language: 'en-US',
    aiAvailable: true,
    getProjectSnapshot: () => ({ workspace_id: workspaceId, state: project }),
    getSelectedPageId: () => selected,
    selectPageId: id => { selected = id; },
    updateProjectState: commit,
  };
  const enqueue = vi.fn<(_actions: StudioAction[]) => number>(() => 0);
  unbind = bindStudioEditorRequests(() => host, () => ({ workspaceId, enqueue }));

  let request = 0;
  const send = (kind: EditorRequest['kind'], params: Partial<EditorRequest> = {}) => new Promise<EditorReply>(resolve => {
    const requestId = `request-${++request}`;
    transport.replies.set(requestId, resolve);
    transport.handle?.({ payload: { requestId, kind, workspaceId, expiresAt: Date.now() + 20_000, ...params } });
  });

  const fillText = vi.fn();
  const drawing = {
    fillRect: vi.fn(), save: vi.fn(), restore: vi.fn(), strokeText: vi.fn(), fillText,
    measureText: (text: string) => ({ width: text.length * 10 }),
  };
  let previewSize: [number, number] | undefined;
  vi.stubGlobal('document', { createElement(name: string) {
    expect(name).toBe('canvas');
    const canvas = { width: 0, height: 0, getContext: () => drawing, toDataURL: (type: string) => {
      expect(type).toBe('image/png');
      previewSize = [canvas.width, canvas.height];
      return png;
    } };
    return canvas;
  } });

  return { send, page, nextPage, host, commit, enqueue, history, original, fillText, previewSize: () => previewSize };
}

describe('Storybook MCP editor event bridge', () => {
  it('reads the live selection, returns a bounded composite and applies one undoable multi-page edit', async () => {
    const { send, page, nextPage, commit, history, original, fillText, previewSize } = setup();
    const read = (await send('context')).result as StudioContext;
    expect(read).toMatchObject({ workspaceId, language: 'en-US', selectedPageId: page, lastModified: original.last_modified });
    expect(read.pages.find(item => item.id === page)?.text).toBe('Mica found a light.');
    expect(JSON.stringify(read)).not.toMatch(/Private original|reference\.png/);
    const options = { expectedLastModified: read.lastModified, language: read.language };
    expect((await send('preview', options)).result).toEqual({ dataUrl: png });
    expect(fillText).toHaveBeenCalledWith('Mica found a light.', expect.any(Number), expect.any(Number));
    expect(previewSize()).toEqual([640, 480]);

    const edited = await send('edit', { ...options, actions: [
      { type: 'edit', pageId: page, text: 'Mica discovered a light.' },
      { type: 'edit', pageId: nextPage, text: 'She walked home.', offsetX: 20 },
      { type: 'select', pageId: nextPage },
    ] });
    expect(edited.result).toMatchObject({ changed: true, queued: 0, selectedPageId: nextPage });
    expect(commit).toHaveBeenCalledTimes(1);
    const current = (await send('context')).result as StudioContext;
    expect(current.pages.find(item => item.id === page)?.text).toBe('Mica discovered a light.');
    expect(current.pages.find(item => item.id === nextPage)?.textStyle?.offsetX).toBe(20);
    expect(current.lastModified).not.toBe(read.lastModified);
    expect(history.undo()).toEqual(original);
    expect(history.canUndo).toBe(false);
  });

  it('rejects old revisions, wrong languages and expired requests without applying them', async () => {
    const { send, page, host, commit, original } = setup();
    const action = { type: 'edit', pageId: page, text: 'Changed' };
    const params = { expectedLastModified: original.last_modified, language: 'en-US', actions: [action] };
    host.language = 'zh-CN';
    expect((await send('edit', params)).error).toBe('STUDIO_LANGUAGE_CHANGED');
    expect((await send('preview', params)).error).toBe('STUDIO_LANGUAGE_CHANGED');
    host.language = 'en-US';
    expect((await send('edit', { ...params, expiresAt: Date.now() - 1 })).error).toBe('STUDIO_REQUEST_EXPIRED');
    expect((await send('edit', { ...params, workspaceId: 'old-workspace' })).error).toBe('PROJECT_WORKSPACE_CHANGED');
    expect(commit).not.toHaveBeenCalled();

    commit({ ...original, canvas_width: 800 }, { workspaceId, expectedLastModified: original.last_modified });
    expect((await send('edit', params)).error).toBe('STALE_PROJECT_STATE');
    expect((await send('preview', params)).error).toBe('STALE_PROJECT_STATE');
    expect(commit).toHaveBeenCalledTimes(1);
    expect(parseStoryScript(host.getProjectSnapshot()!.state.languages!['en-US'].script).pageText.get(1)).toBe('Mica found a light.');
  });

  it('checks the deadline again when an asynchronous preview completes', async () => {
    const { send, original } = setup();
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    let continuePreview: (() => void) | undefined;
    transport.loadFonts.mockImplementationOnce(() => new Promise<void>(resolve => { continuePreview = resolve; }));
    const pending = send('preview', { language: 'en-US', expectedLastModified: original.last_modified, expiresAt: now + 20_000 });
    expect(continuePreview).toBeDefined();
    clock.mockReturnValue(now + 20_001);
    continuePreview!();
    expect((await pending).error).toBe('STUDIO_REQUEST_EXPIRED');
  });

  it('clears the pending artwork load when Studio cancels its optional preview', async () => {
    const { page, original } = setup();
    const state = { ...original, visible_images: [...original.visible_images] };
    state.visible_images[1] = 'artwork.png';
    const image = { crossOrigin: '', src: '', onload: null, onerror: null, removeAttribute: vi.fn() };
    vi.stubGlobal('Image', class { constructor() { return image; } });
    const controller = new AbortController();
    const pending = previewWorkspacePage({ workspace_id: workspaceId, state }, 'en-US', page, controller.signal);
    await vi.waitFor(() => expect(image.src).toContain('/images/artwork.png'));
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(image.onload).toBeNull();
    expect(image.onerror).toBeNull();
    expect(image.removeAttribute).toHaveBeenCalledExactlyOnceWith('src');
  });

  it('reports actual queue admission and blocks mixed batches and local material actions', async () => {
    const { send, page, nextPage, host, commit, enqueue, original } = setup();
    const params = { language: 'en-US', expectedLastModified: original.last_modified };
    const requests = [{ type: 'illustrate', pageId: page, instructions: 'A quiet lantern' }, { type: 'illustrate', pageId: nextPage, instructions: 'A trail of warm light' }];
    enqueue.mockReturnValueOnce(1);
    expect((await send('edit', { ...params, actions: requests })).result).toMatchObject({ queued: 1, changed: false });
    expect(enqueue).toHaveBeenCalledExactlyOnceWith(requests);
    host.aiAvailable = false;
    expect((await send('edit', { ...params, actions: requests })).error).toBe('STUDIO_ILLUSTRATION_QUEUE_UNAVAILABLE');
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect((await send('edit', { ...params, actions: [...requests, { type: 'style', style: 'Pencil' }] })).error)
      .toBe('STUDIO_SUBMIT_ILLUSTRATIONS_SEPARATELY');
    for (const action of [{ type: 'materials', source: 'Injected' }, { type: 'artwork', pageId: page, filename: 'wrong.png' }]) {
      expect((await send('edit', { ...params, actions: [action] })).error).toBe('STUDIO_LOCAL_ACTION_ONLY');
    }
    expect(commit).not.toHaveBeenCalled();
  });
});
