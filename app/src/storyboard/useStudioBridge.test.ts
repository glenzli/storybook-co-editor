import { createWorkspaceAssets } from '../project/instance';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProjectHistory, sameProjectContent } from '../project/history';
import { createProjectLanguage } from '../project/languages';
import type { ProjectState } from '../project/model';
import { nextProjectRevision } from '../project/reconcile';
import { parseStoryScript } from '../story/script';
import type { StudioAction, StudioContext, StudioDockProps, StudioToolHandler } from './contract';
import { useStudioChat } from '../components/studio/useStudioChat';
import { applyStudioBatch } from './operations';
import { previewWorkspacePage } from './preview';
import { bindStudioEditorRequests, useStudioBridge, type BridgeHost, type EditorRequest } from './useStudioBridge';

interface EditorReply {
  requestId: string;
  result?: object;
  error?: string;
}

const transport = vi.hoisted(() => ({
  handle: undefined as ((event: { payload: EditorRequest }) => void) | undefined,
  replies: new Map<string, (reply: EditorReply) => void>(),
  loadFonts: vi.fn<() => Promise<void>>(),
  sampleBackdrop: vi.fn(),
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
vi.mock('../i18n', () => ({ default: { t: (key: string) => key }, localizeAppError: String }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('../text-design/backdropTint', () => ({ sampleNaturalBackdropTint: transport.sampleBackdrop }));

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
  transport.sampleBackdrop.mockReset();
});

function setup(illustrated = false) {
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
  if (illustrated) project = applyStudioBatch(project, 'en-US', [{ type: 'artwork', pageId: base.storyboard!.page_ids[1], filename: 'artwork.png' }]).state;
  const history = new ProjectHistory<ProjectState>(structuredClone, 50, sameProjectContent);
  history.reset(project);
  const original = project;
  const page = project.storyboard!.page_ids[1];
  const nextPage = project.storyboard!.page_ids[2];
  let selected = page;
  const commit = vi.fn<BridgeHost['updateProjectState']>((state, guard) => {
    expect(guard).toEqual({ workspaceId, expectedLastModified: project.last_modified });
    if (sameProjectContent(project, state)) return project;
    project = { ...state, last_modified: nextProjectRevision(project.last_modified) };
    history.push(project);
    return project;
  });
  const host: BridgeHost = {
    workspaceId,
    assets: createWorkspaceAssets('http://127.0.0.1:18645', workspaceId),
    language: 'en-US',
    prepareGeneration: vi.fn(async workspace => ({ workspaceId: workspace })),
    getProjectSnapshot: () => ({ workspace_id: workspaceId, state: project }),
    getSelectedPageId: () => selected,
    selectPageId: id => { selected = id; },
    updateProjectState: commit,
  };
  const enqueue = vi.fn<(_actions: StudioAction[]) => number>(() => 0);
  const selection = { model: 'gpt-6.2-sol', effort: 'max' };
  let chat!: ReturnType<typeof useStudioChat>;
  function Session() {
    const bridge = useStudioBridge(host);
    const getProps = (): StudioDockProps => ({
      ...bridge, workspaceId, assets: host.assets, project, language: host.language, enabled: true, available: true, panelActive: true,
      selectedIndex: project.storyboard!.page_ids.indexOf(selected), focusRequest: 0, openManuscriptRequest: 0,
      onActivityChange: vi.fn(), models: { selection, codexSelection: selection, catalog: [],
      codex: { rows: [], loading: false, error: null, runtimeRevision: 0 }, agy: { rows: [], loading: false, error: null, runtimeRevision: 0 },
      agyEnabled: false, codexAvailable: true, canUse: () => true, setModel: vi.fn(), setEffort: vi.fn(), retry: vi.fn() }, onSettings: vi.fn(), onImportImages: vi.fn(),
      selectPage: index => { selected = project.storyboard!.page_ids[index]; }, getProjectSnapshot: host.getProjectSnapshot,
      prepareGeneration: host.prepareGeneration, canUndo: history.canUndo, undo: vi.fn(),
    });
    chat = useStudioChat(getProps, selection, true, enqueue);
    return null;
  }
  renderToStaticMarkup(createElement(Session));
  const execute = vi.fn<StudioToolHandler>((request, signal) => chat.executeExternal(request, signal));
  unbind = bindStudioEditorRequests(() => host, () => ({ workspaceId, execute, pendingCandidates: chat.getPendingCandidates }));

  let request = 0;
  const send = (kind: EditorRequest['kind'], params: Partial<EditorRequest> = {}) => new Promise<EditorReply>(resolve => {
    const requestId = `request-${++request}`;
    transport.replies.set(requestId, resolve);
    transport.handle?.({ payload: { requestId, kind, workspaceId, expiresAt: Date.now() + 20_000, ...params } });
  });

  const sendTool = (actions: unknown[], params: Partial<EditorRequest> = {}, fields: object = {}) => send('studio_tool', {
    ...params, plan: { threadId: 'external-mcp', reply: '', actions, ...fields },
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

  return { send, sendTool, page, nextPage, host, commit, enqueue, execute, history, original, fillText, previewSize: () => previewSize };
}

describe('Storybook MCP editor event bridge', () => {
  it('uses the common executor for an untinted MCP wash on the final caption and commits once', async () => {
    const { sendTool, page, original, commit, host, history, execute } = setup(true);
    const actions = [
      { type: 'edit', pageId: page, readability: 'wash' },
      { type: 'edit', pageId: page, text: 'A brighter lantern.', fontSize: 31, lineHeight: 1.65, color: '#223344', imageOffsetX: 7 },
    ];
    transport.sampleBackdrop.mockResolvedValueOnce('#abcdef');
    const reply = await sendTool(actions, { language: 'en-US', expectedLastModified: original.last_modified });
    expect(reply.result).toMatchObject({ status: 'applied', changed: true, queued: 0, language: 'en-US' });
    expect(execute).toHaveBeenCalledOnce();
    expect(transport.sampleBackdrop).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      image: expect.objectContaining({ source: 'http://127.0.0.1:18645/workspaces/storybook-bridge-fixture/images/artwork.png', offsetX: 7 }),
      textLayers: [expect.objectContaining({ text: 'A brighter lantern.', fontSize: 31, lineHeightFactor: 1.65, color: '#223344' })],
    }), 'main', expect.any(AbortSignal));
    expect(commit).toHaveBeenCalledTimes(1);
    expect(host.getProjectSnapshot()!.state.languages!['en-US'].page_text_overrides?.['1'].text_effects).toMatchObject({ wash_style: 'soft', color: '#abcdef' });
    expect(host.getProjectSnapshot()!.state.languages!['zh-CN']).toEqual(original.languages!['zh-CN']);
    expect(history.undo()).toEqual(original);
  });

  it('rejects a language change while the common executor samples backdrop', async () => {
    const { sendTool, page, original, host, commit } = setup(true);
    let complete!: (color: string) => void;
    transport.sampleBackdrop.mockImplementationOnce(() => new Promise<string>(resolve => { complete = resolve; }));
    const pending = sendTool([{ type: 'edit', pageId: page, readability: 'wash' }],
      { language: 'en-US', expectedLastModified: original.last_modified });
    await vi.waitFor(() => expect(transport.sampleBackdrop).toHaveBeenCalledOnce());
    host.language = 'zh-CN';
    complete('#112233');
    expect((await pending).error).toContain('studio.staleChat');
    expect(commit).not.toHaveBeenCalled();
  });

  it('checks revision and request deadline after shared local backdrop sampling', async () => {
    const { sendTool, page, original, host, commit } = setup(true);
    const action = { type: 'edit', pageId: page, readability: 'wash' };
    let complete!: (color: string) => void;
    transport.sampleBackdrop.mockImplementation(() => new Promise<string>(resolve => { complete = resolve; }));
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    const first = sendTool([action], { language: 'en-US', expectedLastModified: original.last_modified, expiresAt: now + 20_000 });
    await vi.waitFor(() => expect(transport.sampleBackdrop).toHaveBeenCalledOnce());
    clock.mockReturnValue(now + 20_001);
    complete('#112233');
    expect((await first).error).toContain('STUDIO_REQUEST_EXPIRED');
    expect(commit).not.toHaveBeenCalled();

    const second = sendTool([action], { language: 'en-US', expectedLastModified: original.last_modified });
    await vi.waitFor(() => expect(transport.sampleBackdrop).toHaveBeenCalledTimes(2));
    commit({ ...host.getProjectSnapshot()!.state, canvas_height: 500 }, { workspaceId, expectedLastModified: original.last_modified });
    complete('#112233');
    expect((await second).error).toContain('studio.staleChat');
    expect(commit).toHaveBeenCalledTimes(1);
  });

  it('synchronizes fresh live context, renders on demand, and applies one undoable sparse multi-page edit', async () => {
    const { send, sendTool, page, nextPage, commit, history, original, fillText, previewSize, host } = setup();
    const read = (await send('context')).result as StudioContext;
    expect(read).toMatchObject({ workspaceId, language: 'en-US', selectedPageId: page, lastModified: original.last_modified,
      pendingCandidates: { pageIllustrations: [], characterDesigns: [], styleDesigns: [] } });
    expect(host.prepareGeneration).toHaveBeenCalledExactlyOnceWith(workspaceId, original.last_modified);
    expect(read.pages.find(item => item.id === page)?.text).toBe('Mica found a light.');
    expect(JSON.stringify(read)).not.toMatch(/Private original|reference\.png/);
    const options = { expectedLastModified: read.lastModified, language: read.language };
    expect((await send('preview', { ...options, pageId: page })).result).toEqual({ dataUrl: png });
    expect(fillText).toHaveBeenCalledWith('Mica found a light.', expect.any(Number), expect.any(Number));
    expect(previewSize()).toEqual([640, 480]);

    const edited = await sendTool([
      { type: 'edit', pageId: page, text: 'Mica discovered a light.', scene: 'A light near the river' },
      { type: 'edit', pageId: nextPage, text: 'She walked home.', offsetX: 20 },
    ], options);
    expect(edited.result).toMatchObject({ status: 'applied', changed: true, queued: 0 });
    expect(commit).toHaveBeenCalledTimes(1);
    const current = (await send('context')).result as StudioContext;
    expect(current.pages.find(item => item.id === page)).toMatchObject({ text: 'Mica discovered a light.', scene: 'A light near the river' });
    expect(current.pages.find(item => item.id === nextPage)?.textStyle?.offsetX).toBe(20);
    expect(current.lastModified).not.toBe(read.lastModified);
    expect(host.prepareGeneration).toHaveBeenLastCalledWith(workspaceId, current.lastModified);
    expect(history.undo()).toEqual(original);
  });

  it('retries an unscoped context read when native synchronization delivers a newer revision', async () => {
    const { send, page, host, commit, original } = setup();
    vi.mocked(host.prepareGeneration).mockImplementationOnce(async () => {
      const state = applyStudioBatch(original, 'en-US', [{ type: 'edit', pageId: page, scene: 'Recovered native direction' }]).state;
      commit(state, { workspaceId, expectedLastModified: original.last_modified });
      throw new Error('STALE_PROJECT_STATE');
    });
    const read = (await send('context')).result as StudioContext;
    expect(read.lastModified).not.toBe(original.last_modified);
    expect(read.pages.find(item => item.id === page)?.scene).toBe('Recovered native direction');
    expect(host.prepareGeneration).toHaveBeenCalledTimes(2);
    expect(host.prepareGeneration).toHaveBeenLastCalledWith(workspaceId, read.lastModified);
    expect((await send('context', { expectedLastModified: original.last_modified })).error).toBe('STALE_PROJECT_STATE');
  });

  it('does not silently switch a stale active language to the default after that language is removed', async () => {
    const { send, sendTool, page, host, commit, original, execute } = setup();
    host.language = 'zh-CN';
    const remaining = { ...original, languages: { 'en-US': original.languages!['en-US'] } };
    commit(remaining, { workspaceId, expectedLastModified: original.last_modified });
    const revision = host.getProjectSnapshot()!.state.last_modified;
    expect((await send('context')).error).toBe('STUDIO_LANGUAGE_CHANGED');
    expect((await sendTool([{ type: 'edit', pageId: page, text: 'Must not edit default edition' }],
      { expectedLastModified: revision, language: 'zh-CN' })).error).toBe('STUDIO_LANGUAGE_CHANGED');
    expect(execute).not.toHaveBeenCalled();
    host.language = 'en-US';
    expect((await send('context')).result).toMatchObject({ language: 'en-US', lastModified: revision });
  });

  it('rejects old revisions, wrong languages and expired requests before the shared executor', async () => {
    const { send, sendTool, page, host, commit, original, execute } = setup();
    const action = { type: 'edit', pageId: page, text: 'Changed' };
    const params = { expectedLastModified: original.last_modified, language: 'en-US' };
    host.language = 'zh-CN';
    expect((await sendTool([action], params)).error).toBe('STUDIO_LANGUAGE_CHANGED');
    expect((await send('preview', params)).error).toBe('STUDIO_LANGUAGE_CHANGED');
    host.language = 'en-US';
    expect((await sendTool([action], { ...params, expiresAt: Date.now() - 1 })).error).toBe('STUDIO_REQUEST_EXPIRED');
    expect((await sendTool([action], { ...params, workspaceId: 'old-workspace' })).error).toBe('PROJECT_WORKSPACE_CHANGED');
    expect(commit).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();

    commit({ ...original, canvas_width: 800 }, { workspaceId, expectedLastModified: original.last_modified });
    expect((await sendTool([action], params)).error).toBe('STALE_PROJECT_STATE');
    expect((await send('preview', params)).error).toBe('STALE_PROJECT_STATE');
    expect(commit).toHaveBeenCalledTimes(1);
    expect(parseStoryScript(host.getProjectSnapshot()!.state.languages!['en-US'].script).pageText.get(1)).toBe('Mica found a light.');
  });

  it('checks the deadline again when an asynchronous on-demand preview completes', async () => {
    const { send, original, page } = setup();
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    let continuePreview: (() => void) | undefined;
    transport.loadFonts.mockImplementationOnce(() => new Promise<void>(resolve => { continuePreview = resolve; }));
    const pending = send('preview', { language: 'en-US', expectedLastModified: original.last_modified, pageId: page, expiresAt: now + 20_000 });
    expect(continuePreview).toBeDefined();
    clock.mockReturnValue(now + 20_001);
    continuePreview!();
    expect((await pending).error).toBe('STUDIO_REQUEST_EXPIRED');
  });

  it.each(['different page', 'previewed page', 'explicit revision'] as const)(
    'checks changes to %s during a rendered preview', async change => {
      const { send, original, page, nextPage, commit } = setup();
      let continuePreview!: () => void;
      transport.loadFonts.mockImplementationOnce(() => new Promise<void>(resolve => { continuePreview = resolve; }));
      const pending = send('preview', { language: 'en-US', pageId: page,
        ...(change === 'explicit revision' && { expectedLastModified: original.last_modified }) });
      const editedPage = change === 'previewed page' ? page : nextPage;
      commit(applyStudioBatch(original, 'en-US', [{ type: 'edit', pageId: editedPage, text: 'Saved during preview.' }]).state,
        { workspaceId, expectedLastModified: original.last_modified });
      continuePreview?.();
      const reply = await pending;
      if (change === 'different page') expect(reply.result).toEqual({ dataUrl: png });
      else expect(reply.error).toBe('STALE_PROJECT_STATE');
    },
  );

  it('clears the pending artwork load when an on-demand preview is cancelled', async () => {
    const { page, original } = setup();
    const state = { ...original, visible_images: [...original.visible_images] };
    state.visible_images[1] = 'artwork.png';
    const image = { crossOrigin: '', src: '', onload: null, onerror: null, removeAttribute: vi.fn() };
    vi.stubGlobal('Image', class { constructor() { return image; } });
    const controller = new AbortController();
    const pending = previewWorkspacePage({ workspace_id: workspaceId, state }, 'en-US', page, createWorkspaceAssets('http://127.0.0.1:18645', workspaceId).image, controller.signal);
    await vi.waitFor(() => expect(image.src).toContain('/images/artwork.png'));
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(image.onload).toBeNull();
    expect(image.onerror).toBeNull();
    expect(image.removeAttribute).toHaveBeenCalledExactlyOnceWith('src');
  });

  it('reports actual shared queue admission, pairs the scene with the candidate, and rejects local material writes', async () => {
    const { sendTool, page, nextPage, host, commit, enqueue, original } = setup();
    const params = { language: 'en-US', expectedLastModified: original.last_modified };
    const draw = { type: 'illustrate', pageId: page, instructions: 'A quiet lantern', review: true };
    enqueue.mockReturnValueOnce(1);
    const reply = await sendTool([{ type: 'edit', pageId: page, scene: 'The revised quiet lantern' }, draw], params);
    expect(reply.result).toMatchObject({ status: 'queued', queued: 1, changed: false });
    expect(enqueue).toHaveBeenCalledExactlyOnceWith([{ ...draw, proposedScene: 'The revised quiet lantern' }], { model: 'gpt-6.2-sol', effort: 'max' });
    expect(host.getProjectSnapshot()!.state.storyboard?.scenes[page]).toBe('A lantern on a river bank');
    expect((await sendTool([draw, { ...draw, pageId: nextPage }], params)).error).toContain('studio.singlePageIllustration');
    for (const action of [{ type: 'materials', source: 'Injected' }, { type: 'artwork', pageId: page, filename: 'wrong.png' }]) {
      expect((await sendTool([action], params)).error).toContain('studio.invalidReply');
    }
    expect(commit).not.toHaveBeenCalled();
  });
});
