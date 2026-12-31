import { createWorkspaceAssets } from '../../project/instance';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ProjectHistory, sameProjectContent } from '../../project/history';
import { deletePage, insertBlankPage, movePage } from '../../editor/pageCollection';
import { createProjectLanguage } from '../../project/languages';
import type { ProjectState } from '../../project/model';
import { getPageComposition } from '../../project/pageComposition';
import { getStoryboard } from '../../project/storyboard';
import { getStudioImageRegion, type StudioDockProps, type StudioTarget, type StudioToolRequest } from '../../storyboard/contract';
import { applyStudioBatch } from '../../storyboard/operations';
import { buildStudioContext } from '../../storyboard/preview';
import { parseStoryScript } from '../../story/script';
import { polishDraftSelection, type CodexStudioSelection, type StudioModelSelection } from './studioModels';
import { useStudioChat, type StudioIntent, type StudioTurn } from './useStudioChat';
import { applyStudioStyleDesign, drawStudioStyleDesign } from './useStudioStyleDesign';

const transport = vi.hoisted(() => ({ invoke: vi.fn(), sampleBackdrop: vi.fn() }));
// This harness exercises the hooks through their real callbacks without a browser DOM.
// The candidate review hooks only use a layout effect to mark themselves mounted.
vi.mock('react', async importOriginal => ({
  ...await importOriginal<typeof import('react')>(), useLayoutEffect: (effect: () => unknown) => { effect(); },
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: transport.invoke }));
vi.mock('../../text-design/backdropTint', () => ({ sampleNaturalBackdropTint: transport.sampleBackdrop }));
vi.mock('../../i18n', () => ({ default: { t: (key: string) => key }, localizeAppError: String }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

const scene = 'A lantern on the river bank';
const revisedScene = 'A pale paper lantern on a quiet river bank at dawn';
const candidateScene = 'A lit paper lantern reflected in the water';
const caption = 'Mao found the light.';
const direction = 'Watercolor on ivory paper';
const character = { id: 'role-mao', name: '毛毛', description: 'Blue coat', reference: `style-ref-${'a'.repeat(64)}.png` };
const fox = { id: 'role-fox', name: 'Fox', description: 'Red scarf', reference: `style-ref-${'b'.repeat(64)}.png` };
const uploaded = `style-ref-${'c'.repeat(64)}.png`;
const approvedStyle = `style-ref-${'d'.repeat(64)}.png`;
const styleImage = `codex-${'d'.repeat(64)}.png`;
const roleImage = `codex-${'e'.repeat(64)}.png`;
const roleReference = `style-ref-${'e'.repeat(64)}.png`;
const roleTarget = { kind: 'character', id: character.id } as const;
const selection = { model: 'gpt-6.2-sol', effort: 'max' };
const response = { threadId: 'thread-lantern', reply: '', actions: [] };

function setup(illustrated = true, empty = false, bodyPages = 2, queueTools?: Parameters<typeof useStudioChat>[4],
  persistence?: { workspaceId: string; enabled?: boolean }) {
  let project: ProjectState = {
    project_name: 'Lantern', last_modified: 'revision-0', canvas_width: 320, canvas_height: 240,
    visible_images: [], trashed_images: [], default_language: 'en-US',
    languages: { 'en-US': createProjectLanguage('en-US') },
  };
  if (!empty) project = applyStudioBatch(project, 'en-US', [
    { type: 'paginate', cover: 'Lantern', author: 'Mao', title: null, pages: [
      { text: caption, scene }, { text: 'He went home.', scene: 'Path through the woods' },
      ...Array.from({ length: bodyPages - 2 }, (_, index) => ({ text: `Caption ${index + 3}.`, scene: `Original direction ${index + 3}` })),
    ] },
    { type: 'style', style: direction },
    { type: 'materials', references: ['style.png'], source: 'Private manuscript', characters: [character, fox] },
  ]).state;
  const [, pageId, otherPageId] = getStoryboard(project).page_ids;
  if (illustrated && !empty) project = applyStudioBatch(project, 'en-US', [{ type: 'artwork', pageId, filename: 'adopted.png' }]).state;
  const original = project;
  const history = new ProjectHistory<ProjectState>(structuredClone, 10, sameProjectContent);
  history.reset(original);

  let revision = 0;
  let language = 'en-US';
  let selectedPageId: string | null = pageId ?? null;
  let workspaceId = persistence?.workspaceId ?? 'lantern-book';
  const enabled = persistence?.enabled ?? true;
  const conversationSelection: StudioModelSelection = { ...selection };
  let imageSelection: CodexStudioSelection = { ...selection };
  let agyAvailable = true;
  const getProjectSnapshot = () => ({ workspace_id: workspaceId, state: project });
  const apply = vi.fn<StudioDockProps['apply']>((actions, expectedRevision) => {
    expect(expectedRevision).toBe(project.last_modified);
    const { state: next, selectedPageId: selected } = applyStudioBatch(project, language, actions, true);
    if (!sameProjectContent(next, project)) project = { ...next, last_modified: `revision-${++revision}` };
    if (selected !== undefined) selectedPageId = selected;
    history.push(project);
  });
  const preview = vi.fn<StudioDockProps['preview']>().mockResolvedValue('data:image/png;base64,mock');
  const prepareGeneration = vi.fn<StudioDockProps['prepareGeneration']>().mockImplementation(async workspaceId => ({ workspaceId }));
  const extractCharacterReferences = vi.fn<StudioDockProps['extractCharacterReferences']>();
  const getProps = (): StudioDockProps => ({
    workspaceId, assets: createWorkspaceAssets('http://127.0.0.1:18641', workspaceId), enabled, available: true, project, getProjectSnapshot, apply, preview, language,
    selectedIndex: selectedPageId ? getStoryboard(project).page_ids.indexOf(selectedPageId) : null,
    panelActive: true, focusRequest: 0, openManuscriptRequest: 0, onActivityChange: vi.fn(),
    models: { selection: conversationSelection, codexSelection: imageSelection, catalog: [],
      codex: { rows: [], loading: false, error: null, runtimeRevision: 0 }, agy: { rows: [], loading: false, error: null, runtimeRevision: 0 },
      agyEnabled: true, codexAvailable: Boolean(imageSelection.model),
      canUse: chosen => Boolean(chosen.model && (chosen.provider === 'agy' ? agyAvailable : imageSelection.model)),
      setModel: vi.fn(), setEffort: vi.fn(), retry: vi.fn() },
    onSettings: vi.fn(), onImportImages: vi.fn(), selectPage: vi.fn(), extractCharacterReferences,
    undo: vi.fn(), canUndo: false, prepareGeneration, registerStudioTools: vi.fn(),
    context: () => buildStudioContext(getProjectSnapshot(), language, selectedPageId),
  });
  const enqueue = vi.fn().mockReturnValue(1);
  const stageIllustration = vi.fn<NonNullable<StudioIntent['pageFeedback']>['stageIllustration']>().mockReturnValue(true);
  function mountChat(options: Parameters<typeof useStudioChat>[5]) {
    let chat!: ReturnType<typeof useStudioChat>;
    function Session() {
      chat = useStudioChat(getProps, conversationSelection, enabled, enqueue, queueTools, options);
      return null;
    }
    renderToStaticMarkup(createElement(Session));
    return chat;
  }
  const chat = mountChat(persistence);
  return {
    chat, mountChat, pageId, otherPageId, original, history, apply, preview, enqueue, stageIllustration, extractCharacterReferences, project: () => project, getProps, prepareGeneration,
    chooseModel: (chosen: StudioModelSelection) => Object.assign(conversationSelection, { provider: undefined, effort: undefined }, chosen),
    chooseImageModel: (chosen: CodexStudioSelection) => { imageSelection = chosen; },
    setAgyAvailable: (available: boolean) => { agyAvailable = available; },
    choosePage: (id: string | null) => { selectedPageId = id; },
    chooseWorkspace: (id: string) => { workspaceId = id; },
    changeLanguage: (tag: string) => { language = tag; },
    updateProject: (update: (state: ProjectState) => ProjectState) => { project = update(project); },
  };
}

const pageResponse = (pageId: string, action: 'scene' | 'illustration') => ({
  ...response, target: { kind: 'page', id: pageId }, pageFeedbackPageId: pageId,
  pageFeedback: { action, scene: revisedScene, reply: null },
});

function questionHandle(overrides: Partial<StudioTurn> = {}): StudioTurn {
  const [, wire] = transport.invoke.mock.lastCall!;
  return {
    id: wire.requestId, startedAt: 0, status: 'clarify', intent: { message: wire.message },
    pageId: wire.context.selectedPageId, language: wire.context.language, ...overrides,
  };
}

beforeEach(() => { transport.invoke.mockReset(); transport.sampleBackdrop.mockReset(); });

describe('In-flight chat instructions', () => {
  it.for(['codex', 'agy'] as const)('appends to the active %s request and passes the updated exact direction to drawing', async provider => {
    const { chat, pageId, chooseModel, enqueue } = setup();
    if (provider === 'agy') chooseModel({ provider: 'agy', model: 'gemini-fixture' });
    let finish!: (reply: unknown) => void;
    transport.invoke.mockReturnValueOnce(new Promise(resolve => { finish = resolve; })).mockResolvedValueOnce(null);
    const pending = chat.send({ message: 'Draw a lantern.', illustrationUserInput: { explicitUserInstructions: 'Draw a lantern.' } });
    await vi.waitFor(() => expect(transport.invoke).toHaveBeenCalledOnce());
    const wire = transport.invoke.mock.calls[0][1];
    await expect(chat.appendFollowup('Keep the sky blue.')).resolves.toBe(true);
    expect(transport.invoke.mock.calls[1]).toEqual(['storyboard_chat_followup', {
      workspaceId: wire.workspaceId, requestId: wire.requestId, message: 'Keep the sky blue.',
    }]);
    finish({ ...response, actions: [{ type: 'illustrate', pageId, instructions: 'A lantern under a blue sky.' }] });
    await pending;
    expect(transport.invoke.mock.calls.filter(([command]) => command === 'storyboard_chat')).toHaveLength(1);
    expect(enqueue.mock.calls[0][0][0]).toMatchObject({ explicitUserInstructions: 'Draw a lantern.\n\nKeep the sky blue.' });
  });

  it.for([false, true])('keeps a late addition on the same page and honors stop (%s)', async stop => {
    const { chat, pageId, otherPageId, choosePage } = setup();
    let finish!: (reply: unknown) => void;
    transport.invoke.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }))
      .mockRejectedValueOnce('STORYBOARD_FOLLOWUP_NOT_ACTIVE')
      .mockResolvedValueOnce({ ...response, reply: 'Noted.' });
    const pending = chat.send({ message: 'Adjust the picture.' });
    await vi.waitFor(() => expect(transport.invoke).toHaveBeenCalledOnce());
    await expect(chat.appendFollowup('Keep the hand position.')).resolves.toBe(true);
    choosePage(otherPageId);
    if (stop) chat.stop();
    finish({ ...response, reply: 'Updated.' });
    await pending;
    if (stop) {
      expect(transport.invoke.mock.calls.map(([name]) => name)).toEqual(['storyboard_chat', 'storyboard_chat_followup', 'storyboard_cancel']);
      return;
    }
    await vi.waitFor(() => expect(transport.invoke).toHaveBeenCalledTimes(3));
    expect(transport.invoke.mock.calls[2]).toEqual(['storyboard_chat', expect.objectContaining({
      message: 'Keep the hand position.', threadId: response.threadId, context: expect.objectContaining({ selectedPageId: pageId }),
    })]);
  });
});

describe('Persistent Studio conversation entry points', () => {
  function mockArchive() {
    type Stored = { summary: { id: string; title: string; createdAt: number; updatedAt: number; turnCount: number; pageId?: string };
      turns: StudioTurn[]; receipt: unknown };
    const books = new Map<string, { activeId: string | null; pages: Map<string, string>; records: Map<string, Stored> }>();
    const modelRequests: Record<string, unknown>[] = [];
    let action: Record<string, unknown> | undefined;
    let failSave = false;
    let respond: ((wire: Record<string, unknown>) => Promise<unknown>) | undefined;
    transport.invoke.mockImplementation(async (command: string, wire: Record<string, unknown>) => {
      const workspaceId = wire.workspaceId as string;
      let book = books.get(workspaceId);
      if (!book) { book = { activeId: null, pages: new Map(), records: new Map() }; books.set(workspaceId, book); }
      const pageId = wire.pageId as string | undefined;
      if (command === 'list_storyboard_conversations') return { activeId: pageId ? book.pages.get(pageId) : book.activeId,
        conversations: [...book.records.values()].filter(record => record.summary.pageId === pageId).map(record => record.summary) };
      if (command === 'create_storyboard_conversation') {
        const id = `${workspaceId}-conversation-${book.records.size + 1}`;
        const record = { summary: { id, title: '', createdAt: 1, updatedAt: 1, turnCount: 0, ...(pageId && { pageId }) }, turns: [], receipt: null };
        book.records.set(id, record);
        if (pageId) book.pages.set(pageId, id);
        else book.activeId = id;
        return record;
      }
      if (command === 'open_storyboard_conversation') {
        const id = wire.conversationId as string;
        if (pageId) book.pages.set(pageId, id);
        else book.activeId = id;
        return book.records.get(id);
      }
      if (command === 'save_storyboard_conversation') {
        if (failSave) throw new Error('STORYBOARD_CONVERSATION_STORAGE_FAILED');
        const record = book.records.get(wire.conversationId as string)!;
        const turns = wire.turns as StudioTurn[];
        record.turns = turns;
        record.receipt = wire.receipt;
        record.summary = { ...record.summary, turnCount: turns.length, title: turns[0]?.intent.message ?? '', updatedAt: record.summary.updatedAt + 1 };
        return { ...record.summary };
      }
      if (command === 'storyboard_chat') {
        const record = book.records.get(wire.threadId as string)!;
        expect(record.turns[record.turns.length - 1]).toMatchObject({ id: wire.requestId, status: 'pending' });
        modelRequests.push(wire);
        if (respond) return respond(wire);
        const actions = action ? [action] : [];
        action = undefined;
        return { threadId: wire.threadId, reply: 'Actual reply', actions, usage: { totalTokens: 85 } };
      }
      if (command === 'close_storyboard_chat') return;
      throw new Error(command);
    });
    return { books, modelRequests, setAction: (value: Record<string, unknown>) => { action = value; },
      setResponse: (value: typeof respond) => { respond = value; },
      setSaveFailure: (value: boolean) => { failSave = value; } };
  }

  it('applies two in-flight page conversations to their own pages and rejects a late edit to a changed page', async () => {
    const archive = mockArchive();
    const workspaceId = 'page-chats';
    const editor = setup(true, false, 2, undefined, { workspaceId });
    const { pageId, otherPageId } = editor;
    const first = editor.mountChat({ workspaceId, pageId });
    const second = editor.mountChat({ workspaceId, pageId: otherPageId });
    const replies = new Map<string, () => void>();
    archive.setResponse(wire => new Promise(resolve => {
      const id = wire.pageScope as string;
      replies.set(id, () => resolve({ threadId: wire.threadId, reply: 'Edited', target: { kind: 'page', id },
        actions: [{ type: 'edit', pageId: id, text: wire.message }, { type: 'select', pageId: id }] }));
    }));
    await Promise.all([editor.chat.retryArchive(), first.retryArchive(), second.retryArchive()]);
    const a = first.send({ message: 'Caption on page one.' });
    editor.choosePage(otherPageId);
    const b = second.send({ message: 'Caption on page two.' });
    await vi.waitFor(() => expect(replies.size).toBe(2));
    expect(new Set(archive.modelRequests.map(request => request.threadId)).size).toBe(2);
    replies.get(otherPageId)!();
    await b;
    replies.get(pageId)!();
    await a;
    expect(editor.getProps().context()).toMatchObject({ selectedPageId: otherPageId, lastModified: 'revision-2' });
    expect(editor.getProps().context().pages).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: pageId, text: 'Caption on page one.' }),
      expect.objectContaining({ id: otherPageId, text: 'Caption on page two.' }),
    ]));
    const book = archive.books.get(workspaceId)!;
    const history = (id: string) => book.records.get(book.pages.get(id)!)!.turns;
    expect(history(pageId)).toMatchObject([{ status: 'applied', requestPageId: pageId }]);
    expect(history(otherPageId)).toMatchObject([{ status: 'applied', requestPageId: otherPageId }]);
    expect(book.records.get(book.activeId!)!.turns).toHaveLength(0);

    replies.delete(pageId);
    const late = first.send({ message: 'Obsolete edit.' });
    await vi.waitFor(() => expect(replies.has(pageId)).toBe(true));
    editor.apply([{ type: 'edit', pageId, text: 'Keep the manual edit.' }], 'revision-2');
    replies.get(pageId)!();
    await late;
    expect(history(pageId).slice(-1)[0]).toMatchObject({ status: 'failed', error: expect.stringContaining('studio.staleChat') });
    expect(editor.getProps().context().pages.find(page => page.id === pageId)?.text).toBe('Keep the manual edit.');
  });

  it.each([
    { scope: 'a different page', samePage: false, change: 'caption', status: 'applied' },
    { scope: 'the same page', samePage: true, change: 'caption', status: 'failed' },
    { scope: 'a storyboard edit on one page', samePage: false, change: 'scene', status: 'applied' },
    { scope: 'a book-wide edit', samePage: false, change: 'style', status: 'failed' },
  ])('checks a late book reply against $scope while a page conversation also runs', async ({ samePage, change, status }) => {
    const archive = mockArchive();
    const workspaceId = 'mixed-conversations';
    const editor = setup(true, false, 2, undefined, { workspaceId });
    const { pageId, otherPageId } = editor;
    const independentId = samePage ? pageId : otherPageId;
    const independent = editor.mountChat({ workspaceId, pageId: independentId });
    let finishBook: (() => void) | undefined;
    const bookActions = change === 'style' ? [{ type: 'style', style: 'A new style.' }]
      : change === 'scene' ? [{ type: 'editScenes', edits: [{ pageId, scene: revisedScene }] }]
        : [{ type: 'edit', pageId, text: 'Book edit.' }, { type: 'select', pageId }];
    archive.setResponse(async wire => {
      if (wire.pageScope) return { threadId: wire.threadId, reply: 'Updated the independent page.',
        actions: [{ type: 'edit', pageId: independentId, text: 'Independent edit.' }] };
      return new Promise(resolve => {
        finishBook = () => resolve({ threadId: wire.threadId, reply: 'Book response', actions: bookActions,
          ...(change === 'scene' && { target: { kind: 'page', id: pageId } }) });
      });
    });
    await Promise.all([editor.chat.retryArchive(), independent.retryArchive()]);
    const pendingBook = editor.chat.send({ message: 'Finish later.' });
    await vi.waitFor(() => expect(finishBook).toBeDefined());
    editor.choosePage(independentId);
    await independent.send({ message: 'Update the independent page first.' });
    finishBook!();
    await pendingBook;

    const book = archive.books.get(workspaceId)!;
    expect(book.records.get(book.activeId!)!.turns).toMatchObject([{ status }]);
    expect(book.records.get(book.pages.get(independentId)!)!.turns).toMatchObject([{ status: 'applied' }]);
    const current = editor.getProps().context();
    expect(current.selectedPageId).toBe(independentId);
    expect(current.pages.find(page => page.id === independentId)?.text).toBe('Independent edit.');
    expect(current.pages.find(page => page.id === pageId)).toMatchObject({
      text: samePage ? 'Independent edit.' : change === 'caption' ? 'Book edit.' : caption,
      scene: change === 'scene' ? revisedScene : scene,
    });
    expect(current.style).toBe(direction);
  });

  it.each(['image-1', 'image-2'])('checks the planned image region after artwork in %s changes', async changedRegion => {
    const { chat, pageId, apply, enqueue, getProps } = setup(true);
    const { context } = getProps();
    apply([{ type: 'layout', pageId, preset: 'columns' }], context().lastModified);
    const target = { kind: 'region', pageId, id: 'image-2' } as const;
    let respond!: (reply: unknown) => void;
    transport.invoke.mockImplementationOnce(() => new Promise(resolve => { respond = resolve; }));
    const edit = chat.send({ message: 'Redraw the second frame.', target });
    await vi.waitFor(() => expect(respond).toBeDefined());
    apply([{ type: 'regionArtwork', pageId, regionId: changedRegion, filename: 'changed-art.png', scene: 'A newly adopted scene.' }],
      context().lastModified);
    respond({ threadId: 'thread-1', reply: 'A candidate for the second frame.', target,
      actions: [{ type: 'illustrate', pageId, regionId: 'image-2', instructions: 'Redraw the second frame.', review: true }] });
    await edit;
    if (changedRegion === 'image-1') {
      expect(enqueue).toHaveBeenCalledExactlyOnceWith([expect.objectContaining({ regionId: 'image-2' })], selection);
    } else expect(enqueue).not.toHaveBeenCalled();
  });

  it.each(['at admission', 'during synchronization'] as const)('resends rejected native admissions when parallel saves arrive %s', async arrival => {
    const { chat, pageId, otherPageId, apply, getProps, prepareGeneration } = setup(true);
    const { context } = getProps();
    const revisions = [context().lastModified];
    let pendingSave: (() => void) | undefined;
    prepareGeneration.mockImplementation(async workspaceId => {
      if (!pendingSave) return { workspaceId };
      pendingSave();
      pendingSave = undefined;
      throw new Error('STALE_PROJECT_STATE');
    });
    for (let edit = 1; edit <= 4; edit++) {
      transport.invoke.mockImplementationOnce(() => {
        const save = () => {
          apply([{ type: 'edit', pageId: otherPageId, text: `Parallel edit ${edit}.` }], context().lastModified);
          revisions.push(context().lastModified);
        };
        if (arrival === 'during synchronization') pendingSave = save;
        else save();
        return Promise.reject('STUDIO_CHAT_SNAPSHOT_MOVED');
      });
    }
    transport.invoke.mockResolvedValueOnce({ threadId: 'thread-1', reply: 'Updated both pages independently.',
      actions: [{ type: 'edit', pageId, text: 'The requested edit.' }] });
    await chat.send({ message: 'Change this caption.' });
    const requests = transport.invoke.mock.calls.filter(([command]) => command === 'storyboard_chat').map(([, request]) => request);
    expect(requests.map(request => request.context.lastModified)).toEqual(revisions);
    expect(new Set(revisions).size).toBe(5);
    expect(new Set(requests.map(request => request.requestId)).size).toBe(1);
    expect(context().pages.find(page => page.id === pageId)?.text).toBe('The requested edit.');
    expect(context().pages.find(page => page.id === otherPageId)?.text).toBe('Parallel edit 4.');
  });

  it.each([['STUDIO_CHAT_SNAPSHOT_MOVED', 2], ['STALE_PROJECT_STATE', 1]])(
    'bounds conversation retries for %s with no new admission basis', async (error, expectedAttempts) => {
      const { chat } = setup(true);
      transport.invoke.mockRejectedValue(error);
      await chat.send({ message: 'Change this caption.' });
      expect(transport.invoke.mock.calls.filter(([command]) => command === 'storyboard_chat')).toHaveLength(expectedAttempts);
    },
  );

  it('does not resend an unadmitted conversation if the requested page changed', async () => {
    const { chat, pageId, apply, getProps } = setup(true);
    const { context } = getProps();
    transport.invoke.mockImplementationOnce(() => {
      apply([{ type: 'edit', pageId, text: 'A newer caption.' }], context().lastModified);
      return Promise.reject('STUDIO_CHAT_SNAPSHOT_MOVED');
    });
    await chat.send({ message: 'Change this caption.' });
    expect(transport.invoke.mock.calls.filter(([command]) => command === 'storyboard_chat')).toHaveLength(1);
    expect(context().pages.find(page => page.id === pageId)?.text).toBe('A newer caption.');
  });

  it('loads the active history, saves before native calls, continues across models, creates a second conversation and isolates books', async () => {
    const archive = mockArchive();
    const first = setup(true, false, 2, undefined, { workspaceId: 'book-a' });
    expect(await first.chat.retryArchive()).toBe(true);
    const firstId = 'book-a-conversation-1';
    archive.setAction({ type: 'edit', pageId: first.pageId, text: 'Edited caption.' });
    await first.chat.send({ message: 'Edit this caption.' });
    const firstRecord = archive.books.get('book-a')!.records.get(firstId)!;
    expect(firstRecord.turns).toMatchObject([{ status: 'applied', reply: 'Actual reply', usage: { totalTokens: 85 } }]);
    expect(firstRecord.receipt).toMatchObject({ threadId: firstId, status: 'applied', changed: true });
    expect(await first.chat.newConversation()).toBe(true);
    expect(archive.books.get('book-a')!.activeId).toBe('book-a-conversation-2');
    await first.chat.send({ message: 'The second conversation.' });
    expect(await first.chat.openConversation(firstId)).toBe(true);
    first.chooseModel({ provider: 'agy', model: 'gemini-4-neon-high', effort: 'high' });
    await first.chat.send({ message: 'Continue the first conversation.' });
    expect(archive.modelRequests[archive.modelRequests.length - 1]).toMatchObject({ threadId: firstId, provider: 'agy', executionReceipt: { status: 'applied', changed: true } });
    expect(firstRecord.turns.map(turn => turn.intent.message)).toEqual(['Edit this caption.', 'Continue the first conversation.']);
    const release = await first.chat.prepareWorkspaceChange('switch');
    release();
    first.chooseWorkspace('book-b');
    await first.chat.send({ message: 'Old UI cannot write into a new workspace.' });
    expect(archive.modelRequests).toHaveLength(3);

    const reopened = setup(true, false, 2, undefined, { workspaceId: 'book-a' });
    expect(await reopened.chat.retryArchive()).toBe(true);
    await reopened.chat.send({ message: 'Continue after reopening.' });
    expect(archive.modelRequests[archive.modelRequests.length - 1]).toMatchObject({ threadId: firstId });
    expect(firstRecord.turns).toHaveLength(3);
    const other = setup(true, false, 2, undefined, { workspaceId: 'book-b' });
    expect(await other.chat.retryArchive()).toBe(true);
    await other.chat.send({ message: 'Different book.' });
    expect(archive.books.get('book-b')!.records.get('book-b-conversation-1')!.turns.map(turn => turn.intent.message)).toEqual(['Different book.']);
    expect(firstRecord.turns).toHaveLength(3);
  });

  it('moves a page through the book AI without changing the identity of an in-flight independent conversation', async () => {
    const archive = mockArchive();
    const workspaceId = 'move-page-chat';
    const editor = setup(true, false, 2, undefined, { workspaceId });
    const { pageId, otherPageId } = editor;
    const scoped = editor.mountChat({ workspaceId, pageId });
    let finishPage: (() => void) | undefined;
    archive.setResponse(async wire => {
      if (wire.pageScope === pageId) return new Promise(resolve => {
        finishPage = () => resolve({ threadId: wire.threadId, reply: 'Updated caption', target: { kind: 'page', id: pageId },
          actions: [{ type: 'edit', pageId, text: 'Edited after the move.' }] });
      });
      return { threadId: wire.threadId, reply: 'Moved page', target: { kind: 'script' }, actions: [{ type: 'scriptStructure',
        operations: [{ action: 'move', pageId, at: { pageId: otherPageId, side: 'after' } }] }] };
    });
    await Promise.all([editor.chat.retryArchive(), scoped.retryArchive()]);
    const pending = scoped.send({ message: 'Edit this caption.' });
    await vi.waitFor(() => expect(finishPage).toBeDefined());
    await editor.chat.send({ message: 'Move page one after page two.', target: { kind: 'script' } });
    expect(editor.getProps().context().pages.find(page => page.id === pageId)?.number).toBe(2);
    finishPage!();
    await pending;
    expect(editor.getProps().context().pages.find(page => page.id === pageId)).toMatchObject({ number: 2, text: 'Edited after the move.' });
    const book = archive.books.get(workspaceId)!;
    expect(book.records.get(book.pages.get(pageId)!)!.turns).toMatchObject([{ requestPageId: pageId, status: 'applied' }]);
  });

  it('does not dispatch an unsaved request or discard it on a failed workspace flush', async () => {
    const archive = mockArchive();
    const { chat } = setup(true, false, 2, undefined, { workspaceId: 'book-a' });
    await chat.retryArchive();
    archive.setSaveFailure(true);
    await chat.send({ message: 'Preserve this request.' });
    expect(archive.modelRequests).toHaveLength(0);
    await expect(chat.prepareWorkspaceChange('switch')).rejects.toThrow('STORYBOARD_CONVERSATION_STORAGE_FAILED');
    const release = await chat.prepareWorkspaceChange('save-as');
    expect(release).toBeTypeOf('function');
    release();
    archive.setSaveFailure(false);
    expect(await chat.retryArchive()).toBe(true);
    const record = archive.books.get('book-a')!.records.get('book-a-conversation-1')!;
    expect(record.turns).toMatchObject([{ intent: { message: 'Preserve this request.' }, status: 'failed' }]);
  });

  it('records MCP actions with native AI disabled and leaves restored confirmation inert', async () => {
    const archive = mockArchive();
    const session = setup(true, false, 2, undefined, { workspaceId: 'book-a', enabled: false });
    await session.chat.retryArchive();
    const input: StudioToolRequest = { workspaceId: 'book-a', requestId: 'external-edit', expectedLastModified: 'revision-0',
      expiresAt: Date.now() + 30_000, language: 'en-US', message: 'External caption edit.',
      plan: { ...response, actions: [{ type: 'edit', pageId: session.pageId, text: 'MCP caption' }] } };
    await expect(session.chat.executeExternal(input, new AbortController().signal)).resolves.toMatchObject({ status: 'applied', changed: true });
    const record = archive.books.get('book-a')!.records.get('book-a-conversation-1')!;
    expect(record.turns).toMatchObject([{ external: true, status: 'applied' }]);
    const review: StudioTurn = { ...record.turns[0], id: 'old-review', external: false, status: 'clarify',
      intent: { message: 'Old question' }, clarification: { question: 'Choose?', options: [] } };
    record.turns = [...record.turns, review];
    const reopened = setup(true, false, 2, undefined, { workspaceId: 'book-a' });
    expect(await reopened.chat.retryArchive()).toBe(true);
    await reopened.chat.answerClarification(review, { kind: 'manual', answer: 'Answer' });
    await reopened.chat.send(review.intent, { ...review, archiveInterrupted: true, restored: true });
    expect(archive.modelRequests).toHaveLength(0);
    expect(reopened.apply).not.toHaveBeenCalled();
  });
});

describe('Studio clarification continuation', () => {
  it('answers a structured question from the captured page, source, candidate, references and thread even after selecting another page', async () => {
    const { chat, pageId, otherPageId, choosePage, stageIllustration, apply, enqueue, project, original } = setup();
    const target = { kind: 'page', id: pageId } as const;
    const option = { kind: 'answer' as const, label: 'Closer framing', answer: 'Crop closer to the lantern while keeping the dawn colors.', target: null };
    const source = 'Original manuscript for this turn.';
    const attachments = [uploaded, approvedStyle];
    transport.invoke.mockResolvedValueOnce({ ...response, reply: 'General reply', target, clarification: {
      question: 'Which framing?', options: [option, { kind: 'answer', label: 'Retain framing', answer: 'Keep the scene wide.', target: null }],
    } });
    await chat.send({ message: 'Refine the framing.', source, target, attachments,
      pageFeedback: { mode: 'auto', illustrationScene: candidateScene, stageIllustration } });
    expect(stageIllustration).not.toHaveBeenCalled();
    expect(apply).not.toHaveBeenCalled();
    // The selected page, input array and caller's turn projection are independent of the captured question.
    const staleProjection = questionHandle({ pageId: otherPageId, intent: { message: 'Another draft', source: 'New source', attachments: [] } });
    choosePage(otherPageId);
    attachments.length = 0;
    const fallback = vi.fn();
    const started = vi.fn();
    transport.invoke.mockResolvedValueOnce(pageResponse(pageId, 'illustration'));

    await chat.answerClarification(staleProjection, { kind: 'answer', option }, fallback, started);
    expect(transport.invoke.mock.calls[1]).toEqual(['storyboard_chat', expect.objectContaining({
      threadId: response.threadId, message: option.answer, target, source, attachments: [uploaded, approvedStyle],
      context: expect.objectContaining({ selectedPageId: pageId, language: 'en-US' }),
      pageFeedback: { mode: 'auto', pageId, illustrationScene: candidateScene },
    })]);
    expect(fallback).not.toHaveBeenCalled();
    expect(started).toHaveBeenCalledOnce();
    expect(stageIllustration).toHaveBeenCalledExactlyOnceWith(revisedScene, pageId, [uploaded, approvedStyle], option.answer);
    expect(project()).toBe(original);
    expect(enqueue).not.toHaveBeenCalled();

    await expect(chat.answerClarification(staleProjection, { kind: 'answer', option }, fallback, started)).resolves.toBeUndefined();
    expect(transport.invoke).toHaveBeenCalledTimes(2);
    expect(started).toHaveBeenCalledOnce();
  });

  it.for(['style', 'different page'] as const)('keeps an ordinary answer in Auto even if the model guessed a %s target', async guessed => {
    const { chat, pageId, otherPageId, choosePage, stageIllustration, apply, preview } = setup();
    const guessedTarget = guessed === 'style' ? { kind: 'style' } : { kind: 'page', id: otherPageId };
    const option = { kind: 'answer' as const, label: 'Use role colors', answer: 'Keep the page composition and use Mao’s established role colors.', target: null };
    const source = 'Original context for the illustration.';
    const attachments = [uploaded, approvedStyle];
    transport.invoke.mockResolvedValueOnce({ ...response, target: guessedTarget, clarification: { question: 'Which colors?', options: [option,
      { kind: 'answer', label: 'Keep colors', answer: 'Preserve the existing colors.', target: null }] } });
    await chat.send({ message: 'Refine the illustration.', source, attachments,
      pageFeedback: { mode: 'auto', illustrationScene: candidateScene, stageIllustration } });
    expect(transport.invoke.mock.calls[0][1].target).toBeUndefined();
    const question = questionHandle();
    choosePage(otherPageId);
    const fallback = vi.fn();
    transport.invoke.mockResolvedValueOnce(pageResponse(pageId, 'illustration'));
    await chat.answerClarification(question, { kind: 'answer', option }, fallback);

    expect(transport.invoke.mock.calls[1][1]).toMatchObject({ threadId: response.threadId, message: option.answer,
      source, attachments, context: { selectedPageId: pageId }, pageFeedback: { mode: 'auto', illustrationScene: candidateScene } });
    expect(transport.invoke.mock.calls[1][1].target).toBeUndefined();
    expect(fallback).not.toHaveBeenCalled();
    expect(preview).not.toHaveBeenCalled();
    expect(stageIllustration).toHaveBeenCalledExactlyOnceWith(revisedScene, pageId, attachments, option.answer);
    expect(apply).not.toHaveBeenCalled();
  });

  it.for(['legacy target', 'legacy structured target', 'typed target'] as const)('uses a fresh page basis for a different target from a %s clarification', async kind => {
    const { chat, pageId, otherPageId, choosePage, stageIllustration, apply } = setup();
    const originalPage = { kind: 'page', id: pageId } as const;
    const otherPage = { kind: 'page', id: otherPageId } as const;
    const message = 'Adjust the dawn in the illustration.';
    const legacyOption = { label: 'Second page', answer: 'Adjust the illustration of the second page to dawn.', target: otherPage };
    const legacyAlternate = { label: 'First page', answer: 'Adjust the first illustration.', target: originalPage };
    const option = { kind: 'target' as const, ...legacyOption };
    const options = kind === 'legacy structured target' ? [legacyOption, legacyAlternate] : [option, { kind: 'target', ...legacyAlternate }];
    transport.invoke.mockResolvedValueOnce({ ...response, reply: 'Which page?', ...(kind === 'legacy target'
      ? { targetChoices: [originalPage, otherPage] }
      : { clarification: { question: 'Which page?', options } }) });
    await chat.send({ message, attachments: [uploaded], pageFeedback: { mode: 'illustration', illustrationScene: candidateScene, stageIllustration } });
    const question = questionHandle();
    choosePage(null);
    const stageFresh = vi.fn<NonNullable<StudioIntent['pageFeedback']>['stageIllustration']>().mockReturnValue(true);
    const fallback = vi.fn(() => ({ mode: 'scene' as const, illustrationScene: 'Unrelated current candidate', stageIllustration: stageFresh }));
    transport.invoke.mockResolvedValueOnce({ ...response, target: otherPage, pageFeedbackPageId: otherPageId,
      pageFeedback: { action: 'refine', scene: null, reply: null } });
    await chat.answerClarification(question, kind === 'legacy target'
      ? { kind: 'target', target: otherPage, label: option.label } : { kind: 'answer', option }, fallback);

    const instruction = kind === 'legacy target' ? message : option.answer;
    expect(fallback).toHaveBeenCalledExactlyOnceWith(instruction, [uploaded]);
    expect(transport.invoke.mock.calls[1]).toEqual(['storyboard_chat', expect.objectContaining({
      threadId: response.threadId, message: instruction, target: otherPage, attachments: [uploaded],
      pageFeedback: { mode: 'illustration', pageId, illustrationScene: candidateScene },
      context: expect.objectContaining({ selectedPageId: pageId }),
    })]);
    expect(stageFresh).toHaveBeenCalledExactlyOnceWith(undefined, otherPageId, [uploaded], instruction);
    expect(stageIllustration).not.toHaveBeenCalled();
    expect(apply).not.toHaveBeenCalled();
  });

  it('carries the original pagination draft, manuscript and attachments into a structured answer', async () => {
    const { chat, apply } = setup(false);
    const target = { kind: 'script' } as const;
    const source = 'The source story for the draft.';
    const draft = { type: 'paginate' as const, cover: 'Lantern', author: '', title: null, pages: [{ text: caption, scene }] };
    const capturedDraft = structuredClone(draft);
    const option = { kind: 'answer' as const, label: 'Two pages', answer: 'Revise the draft to exactly two body pages.', target: null };
    transport.invoke.mockResolvedValueOnce({ ...response, clarification: { question: 'How many pages?', options: [option,
      { kind: 'answer', label: 'One page', answer: 'Revise the draft to one body page.' }] } });
    await chat.send({ message: 'Revise the draft.', source, target, proposal: draft, attachments: [uploaded] });
    const question = questionHandle();
    draft.pages[0].text = 'Changed elsewhere';
    transport.invoke.mockResolvedValueOnce({ ...response, target, actions: [{ ...capturedDraft, pages: [...capturedDraft.pages, { text: 'Ending', scene: 'Dark sky' }] }] });
    await expect(chat.answerClarification(question, { kind: 'answer', option })).resolves.toMatchObject({ destination: 'proposal' });
    expect(transport.invoke.mock.calls[1][1]).toMatchObject({ threadId: response.threadId, message: option.answer, target, source,
      attachments: [uploaded], context: { draftStoryboard: capturedDraft } });
    expect(apply).not.toHaveBeenCalled();
  });

  it('repins the chosen role card when a question on an explicitly attached page offers a different target', async () => {
    const { chat, pageId, otherPageId, choosePage, stageIllustration, apply, enqueue, project, original } = setup();
    const pageTarget = { kind: 'page', id: pageId } as const;
    const option = { kind: 'target' as const, label: 'Role card', answer: 'Edit Mao’s reusable character description to include a yellow scarf.', target: roleTarget };
    const source = 'The original attached context.';
    transport.invoke.mockResolvedValueOnce({ ...response, target: pageTarget, clarification: { question: 'Change this page or Mao’s card?',
      options: [option, { kind: 'target', label: 'Page', answer: 'Change only the page’s scene.', target: pageTarget }] } });
    await chat.send({ message: 'Change Mao.', target: pageTarget, source, attachments: [uploaded],
      pageFeedback: { mode: 'auto', illustrationScene: candidateScene, stageIllustration } });
    const question = questionHandle();
    choosePage(otherPageId);
    const description = 'Blue coat and a yellow scarf';
    const action = { type: 'editCharacter', characterId: character.id, description };
    const stageFresh = vi.fn<NonNullable<StudioIntent['pageFeedback']>['stageIllustration']>().mockReturnValue(true);
    transport.invoke.mockResolvedValueOnce({ ...response, target: roleTarget, actions: [action] });
    await chat.answerClarification(question, { kind: 'answer', option }, () => ({ mode: 'auto', stageIllustration: stageFresh }));

    expect(transport.invoke.mock.calls[1][1]).toMatchObject({ threadId: response.threadId, message: option.answer,
      target: roleTarget, source, attachments: [uploaded], pageFeedback: { mode: 'auto', pageId, illustrationScene: candidateScene },
      context: { selectedPageId: pageId } });
    expect(apply).toHaveBeenCalledExactlyOnceWith([action], 'revision-0');
    expect(project().storyboard?.characters).toEqual([{ ...character, description }, fox]);
    expect(project().visible_images).toEqual(original.visible_images);
    expect(stageIllustration).not.toHaveBeenCalled();
    expect(stageFresh).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  });

  it.for(['legacy', 'model'] as const)('accepts a manual Auto answer to an open %s question and keeps the original page basis', async kind => {
    const { chat, pageId, otherPageId, choosePage, stageIllustration, apply } = setup();
    const target = { kind: 'page', id: pageId } as const;
    const questionText = 'Do you want a new illustration?';
    transport.invoke.mockResolvedValueOnce({ ...response, target, ...(kind === 'legacy' ? { pageFeedbackPageId: pageId,
      pageFeedback: { action: 'clarify', scene: null, reply: questionText } } : { clarification: { question: questionText, options: [] } }) });
    await chat.send({ message: 'What about dawn?', pageFeedback: { mode: 'auto', illustrationScene: candidateScene, stageIllustration } });
    const question = questionHandle();
    choosePage(otherPageId);
    const answer = 'Only update the storyboard scene, do not draw.';
    transport.invoke.mockResolvedValueOnce(pageResponse(pageId, 'scene'));
    await chat.answerClarification(question, { kind: 'manual', answer });
    expect(transport.invoke.mock.calls[1][1]).toMatchObject({ threadId: response.threadId, message: answer,
      context: { selectedPageId: pageId }, pageFeedback: { mode: 'auto', illustrationScene: candidateScene } });
    expect(transport.invoke.mock.calls[1][1].target).toBeUndefined();
    expect(apply).toHaveBeenCalledExactlyOnceWith([{ type: 'edit', pageId, scene: revisedScene }], 'revision-0');
    expect(stageIllustration).not.toHaveBeenCalled();
  });

  it('passes the original input and exact typed clarification separately to focused image staging', async () => {
    const queueTools: NonNullable<Parameters<typeof useStudioChat>[4]> = {
      prepareRequests: vi.fn(), getPendingJobs: vi.fn().mockReturnValue([]), getJobOutcome: vi.fn(), refine: vi.fn(),
    };
    const { chat, pageId, stageIllustration } = setup(true, false, 2, queueTools);
    const explicitUserInstructions = '  Draw this at dawn, and keep the lantern on the left.  ';
    const explicitUserClarification = '  柳树保留。\n把灯换到右边 🪶。  ';
    transport.invoke.mockResolvedValueOnce({ ...response, clarification: { question: 'Which things should stay?', options: [] } });
    await chat.send({ message: explicitUserInstructions.trim(), illustrationUserInput: { explicitUserInstructions },
      pageFeedback: { mode: 'illustration', pageId, stageIllustration } });
    const question = questionHandle();
    transport.invoke.mockResolvedValueOnce(pageResponse(pageId, 'illustration'));
    await chat.answerClarification(question, { kind: 'manual', answer: explicitUserClarification });

    const [, wire] = transport.invoke.mock.lastCall!;
    expect(wire.message).toBe(explicitUserClarification.trim());
    expect(wire).not.toHaveProperty('illustrationUserInput');
    expect(stageIllustration).toHaveBeenCalledExactlyOnceWith(revisedScene, pageId, undefined, explicitUserClarification.trim(),
      wire.requestId, selection, { explicitUserInstructions, explicitUserClarification });
  });

  it('guards the active language and captured editor revision and refuses a forged or removed option before starting', async () => {
    const { chat, pageId, changeLanguage, updateProject, project, apply } = setup();
    const target = { kind: 'page', id: pageId } as const;
    const original = project();
    const option = { kind: 'target' as const, label: 'Mao', answer: 'Update Mao’s role card.', target: roleTarget };
    transport.invoke.mockResolvedValueOnce({ ...response, clarification: { question: 'Which subject?', options: [option,
      { kind: 'target', label: 'Page', answer: 'Update the page’s scene.', target }] } });
    await chat.send({ message: 'Change the character.' });
    const question = questionHandle();
    const started = vi.fn();
    changeLanguage('zh-CN');
    await expect(chat.answerClarification(question, { kind: 'answer', option }, undefined, started)).resolves.toBeUndefined();
    changeLanguage('en-US');
    await expect(chat.answerClarification(question, { kind: 'answer', option: { ...option, answer: 'Injected answer' } }, undefined, started)).resolves.toBeUndefined();
    const forgedKind = { ...option, kind: 'answer' } as unknown as typeof option;
    await expect(chat.answerClarification(question, { kind: 'answer', option: forgedKind }, undefined, started)).resolves.toBeUndefined();
    updateProject(state => ({ ...state, storyboard: { ...state.storyboard!, characters: [fox] } }));
    await expect(chat.answerClarification(question, { kind: 'answer', option }, undefined, started)).resolves.toBeUndefined();
    // Even a reused revision token cannot make an edited source image the original question's source.
    updateProject(() => ({ ...original, visible_images: [original.visible_images[0], 'different-art.png', ...original.visible_images.slice(2)] }));
    await expect(chat.answerClarification(question, { kind: 'answer', option }, undefined, started)).resolves.toBeUndefined();
    expect(started).not.toHaveBeenCalled();
    expect(transport.invoke).toHaveBeenCalledOnce();
    expect(apply).not.toHaveBeenCalled();
  });

  it('invalidates an older question, admits only the latest option once, and ignores a double click before the next result', async () => {
    const { chat } = setup();
    const option = { kind: 'answer' as const, label: 'Closer view', answer: 'Crop closer to the lantern.', target: null };
    const clarification = { question: 'Which view?', options: [option, { kind: 'answer', label: 'Wide view', answer: 'Keep the full composition.' }] };
    transport.invoke.mockResolvedValueOnce({ ...response, clarification }).mockResolvedValueOnce({ ...response, clarification });
    await chat.send({ message: 'What about the first view?' });
    const first = questionHandle();
    await chat.send({ message: 'What about the other view?' });
    const latest = questionHandle();
    const answer = { kind: 'answer' as const, option };
    const started = vi.fn();
    await expect(chat.answerClarification(first, answer, undefined, started)).resolves.toBeUndefined();
    await expect(chat.send(first.intent, first)).resolves.toBeUndefined();
    let complete!: (result: unknown) => void;
    transport.invoke.mockReturnValueOnce(new Promise(resolve => { complete = resolve; }));
    const pending = chat.answerClarification(latest, answer, undefined, started);
    await expect(chat.answerClarification(latest, answer, undefined, started)).resolves.toBeUndefined();
    await vi.waitFor(() => expect(transport.invoke).toHaveBeenCalledTimes(3));
    expect(started).toHaveBeenCalledOnce();
    complete({ ...response, reply: 'I understand.' });
    await pending;
    await expect(chat.answerClarification(latest, answer, undefined, started)).resolves.toBeUndefined();
    expect(transport.invoke).toHaveBeenCalledTimes(3);
  });

  it('uses the latest selected instruction after chained questions while retaining the original candidate', async () => {
    const { chat, pageId, stageIllustration, apply } = setup();
    const target = { kind: 'page', id: pageId } as const;
    const orientation = { kind: 'answer' as const, label: 'Portrait', answer: 'Use a portrait composition.', target: null };
    const framing = { kind: 'answer' as const, label: 'Close crop', answer: 'Keep the portrait composition and crop closely around the lantern.', target: null };
    transport.invoke.mockResolvedValueOnce({ ...response, target, clarification: { question: 'Which orientation?', options: [orientation,
      { kind: 'answer', label: 'Landscape', answer: 'Use a landscape composition.' }] } })
      .mockResolvedValueOnce({ ...response, target, clarification: { question: 'How close?', options: [framing,
        { kind: 'answer', label: 'Wide crop', answer: 'Keep the whole shoreline.' }] } })
      .mockResolvedValueOnce({ ...response, target, pageFeedbackPageId: pageId, pageFeedback: { action: 'refine', scene: null, reply: null } });
    await chat.send({ message: 'Change the composition.', target,
      pageFeedback: { mode: 'auto', illustrationScene: candidateScene, stageIllustration } });
    const first = questionHandle();
    await chat.answerClarification(first, { kind: 'answer', option: orientation });
    const second = questionHandle();
    await expect(chat.answerClarification(first, { kind: 'answer', option: orientation })).resolves.toBeUndefined();
    await chat.answerClarification(second, { kind: 'answer', option: framing });
    expect(transport.invoke.mock.calls.slice(1).map(([, args]) => ({ message: args.message, threadId: args.threadId,
      scene: args.pageFeedback.illustrationScene }))).toEqual([
      { message: orientation.answer, threadId: response.threadId, scene: candidateScene },
      { message: framing.answer, threadId: response.threadId, scene: candidateScene },
    ]);
    expect(stageIllustration).toHaveBeenCalledExactlyOnceWith(undefined, pageId, undefined, framing.answer);
    expect(apply).not.toHaveBeenCalled();
  });
});

describe('unified Storybook Studio conversation', () => {
  it('retries a stale page feedback turn on the same thread with its current stable ID, feedback and attachments', async () => {
    const queueTools: NonNullable<Parameters<typeof useStudioChat>[4]> = {
      prepareRequests: vi.fn(), getPendingJobs: vi.fn(), getJobOutcome: vi.fn(), refine: vi.fn().mockReturnValue(true),
    };
    const { chat, pageId, otherPageId, choosePage, getProps, project, updateProject, apply, stageIllustration } = setup(true, false, 2, queueTools);
    const target = { kind: 'page', id: pageId } as const;
    const oldCandidate = { id: 'old-candidate', workspaceId: 'lantern-book', language: 'en-US', page: getProps().context().pages[1],
      original: 'adopted.png', instructions: '', status: 'review' as const, variant: 1, candidate: styleImage, proposedScene: candidateScene };
    vi.mocked(queueTools.getPendingJobs).mockReturnValue([oldCandidate]);
    const explicitUserInstructions = '  Keep the lantern blue  ';
    const intent: StudioIntent = { message: explicitUserInstructions.trim(), illustrationUserInput: { explicitUserInstructions },
      target, source: 'Manuscript', attachments: [uploaded],
      pageFeedback: { mode: 'auto', pageId, illustrationScene: candidateScene, candidateId: oldCandidate.id, candidateImage: styleImage,
        isCandidateCurrent: () => queueTools.getPendingJobs().length > 0, stageIllustration } };
    choosePage(otherPageId);
    transport.invoke.mockImplementationOnce(async () => {
      const inserted = insertBlankPage(project(), 1, 'before');
      updateProject(state => ({ ...state, ...inserted.updates, last_modified: 'revision-1' }));
      updateProject(state => ({ ...state, ...movePage(state, state.storyboard!.page_ids.indexOf(pageId), state.visible_images.length - 1),
        last_modified: 'revision-2' }));
      updateProject(state => ({ ...applyStudioBatch(state, 'en-US', [{ type: 'edit', pageId, scene: 'Current saved scene', text: 'Current caption' }]).state,
        last_modified: 'revision-3' }));
      vi.mocked(queueTools.getPendingJobs).mockReturnValue([]);
      return pageResponse(pageId, 'illustration');
    });
    await expect(chat.send(intent)).resolves.toBeUndefined();
    expect(stageIllustration).not.toHaveBeenCalled();
    expect(apply).not.toHaveBeenCalled();
    const request = questionHandle({ status: 'failed', intent, requestPageId: otherPageId, workspaceId: 'lantern-book', requestRevision: 'revision-0' });
    choosePage(pageId);
    transport.invoke.mockResolvedValueOnce(pageResponse(pageId, 'illustration'));

    await chat.send(intent, request);
    const retry = transport.invoke.mock.lastCall![1];
    expect(retry).toMatchObject({ threadId: response.threadId, message: intent.message, source: 'Manuscript',
      attachments: [uploaded], target, context: { selectedPageId: otherPageId, lastModified: 'revision-3' },
      pageFeedback: { mode: 'auto', pageId, illustrationScene: 'Current saved scene' } });
    expect(retry.pageFeedback).not.toHaveProperty('candidateId');
    expect(retry.pageFeedback).not.toHaveProperty('candidateImage');
    expect(retry.context.pages.find((page: { id: string }) => page.id === pageId)).toMatchObject({ text: 'Current caption' });
    expect(queueTools.refine).toHaveBeenCalledExactlyOnceWith(pageId, intent.message, undefined, revisedScene, [uploaded],
      { originRequestId: retry.requestId, selection, explicitUserInstructions, explicitUserClarification: undefined });
    expect(stageIllustration).not.toHaveBeenCalled();
    expect(apply).not.toHaveBeenCalled();
  });

  it('retries an explicit surviving target after the previously selected page was deleted and rejects a deleted target', async () => {
    const queueTools: NonNullable<Parameters<typeof useStudioChat>[4]> = {
      prepareRequests: vi.fn(), getPendingJobs: vi.fn().mockReturnValue([]), getJobOutcome: vi.fn(), refine: vi.fn().mockReturnValue(true),
    };
    const { chat, pageId, otherPageId, choosePage, updateProject, stageIllustration } = setup(true, false, 2, queueTools);
    const target = { kind: 'page', id: otherPageId } as const;
    const intent: StudioIntent = { message: 'Illustrate the other page', target, attachments: [uploaded],
      pageFeedback: { mode: 'auto', pageId: otherPageId, stageIllustration } };
    transport.invoke.mockRejectedValueOnce('STALE_PROJECT_STATE');
    await chat.send(intent);
    const failed = questionHandle({ status: 'failed', intent, requestPageId: pageId, workspaceId: 'lantern-book' });
    updateProject(state => ({ ...state, ...deletePage(state, state.storyboard!.page_ids.indexOf(pageId)), last_modified: 'revision-1' }));
    choosePage(null);
    transport.invoke.mockResolvedValueOnce(pageResponse(otherPageId, 'illustration'));
    await chat.send(intent, failed);
    expect(transport.invoke.mock.lastCall![1]).toMatchObject({ target, context: { selectedPageId: otherPageId, lastModified: 'revision-1' },
      pageFeedback: { pageId: otherPageId, illustrationScene: 'Path through the woods' } });
    expect(queueTools.refine).toHaveBeenCalledOnce();
    updateProject(state => ({ ...state, ...deletePage(state, state.storyboard!.page_ids.indexOf(otherPageId)), last_modified: 'revision-2' }));
    await expect(chat.send(intent, failed)).resolves.toBeUndefined();
    expect(transport.invoke).toHaveBeenCalledTimes(2);
  });

  it('replans the selected clarification after an actual revision update instead of retaining an expired candidate', async () => {
    const queueTools: NonNullable<Parameters<typeof useStudioChat>[4]> = {
      prepareRequests: vi.fn(), getPendingJobs: vi.fn().mockReturnValue([]), getJobOutcome: vi.fn(), refine: vi.fn().mockReturnValue(true),
    };
    const { chat, pageId, choosePage, otherPageId, updateProject, stageIllustration } = setup(true, false, 2, queueTools);
    const target = { kind: 'page', id: pageId } as const;
    const option = { kind: 'answer' as const, label: 'Wide', answer: 'Use a wider view of the lantern.', target: null };
    const explicitUserInstructions = ' Change the composition。 ';
    let currentCandidate = true;
    transport.invoke.mockResolvedValueOnce({ ...response, target, clarification: { question: 'What view?',
      options: [option, { kind: 'answer', label: 'Close', answer: 'Move closer.' }] } });
    await chat.send({ message: explicitUserInstructions.trim(), illustrationUserInput: { explicitUserInstructions }, target, attachments: [uploaded],
      pageFeedback: { mode: 'auto', pageId, illustrationScene: candidateScene, candidateId: 'older', candidateImage: styleImage,
        isCandidateCurrent: () => currentCandidate, stageIllustration } });
    const question = questionHandle();
    updateProject(state => ({ ...applyStudioBatch(state, 'en-US', [{ type: 'edit', pageId, scene: 'A different shore' }]).state,
      last_modified: 'revision-1' }));
    currentCandidate = false;
    choosePage(otherPageId);
    transport.invoke.mockResolvedValueOnce(pageResponse(pageId, 'illustration'));

    await chat.answerClarification(question, { kind: 'answer', option });
    const retry = transport.invoke.mock.lastCall![1];
    expect(retry).toMatchObject({ threadId: response.threadId, target, message: option.answer, attachments: [uploaded],
      context: { selectedPageId: pageId, lastModified: 'revision-1' }, pageFeedback: { pageId, illustrationScene: 'A different shore' } });
    expect(retry.pageFeedback).not.toHaveProperty('candidateImage');
    expect(queueTools.refine).toHaveBeenCalledExactlyOnceWith(pageId, option.answer, undefined, revisedScene, [uploaded],
      { originRequestId: retry.requestId, selection, explicitUserInstructions, explicitUserClarification: undefined });
    expect(stageIllustration).not.toHaveBeenCalled();
  });

  it('illustrates both a legacy title and an unconfigured print-only final page through the same thread', async () => {
    const { chat, pageId, otherPageId, updateProject, apply, enqueue, getProps, project } = setup(false);
    updateProject(state => ({ ...state, visible_images: state.visible_images.map((source, index) => index === 1 ? 'blank://legacy-title' : index === 2 ? 'blank://legacy-last' : source),
      languages: { 'en-US': createProjectLanguage('en-US', '[Cover]\nLantern\n[Title]\nA story about light\n[1]\nHe went home.') },
      page_settings: { '1': { print_only: true }, '2': { print_only: true } } }));
    const target = { kind: 'page' as const, id: pageId };
    const edit = { type: 'edit', pageId, text: 'A quiet story', scene: revisedScene };
    const draw = { type: 'illustrate', pageId, instructions: 'Illustrate the title page', review: true };
    transport.invoke.mockResolvedValueOnce({ ...response, target, actions: [edit, draw] });
    await chat.send({ message: 'Draw for the title.', target });
    expect(transport.invoke.mock.calls[0][1]).toMatchObject({ target, context: { selectedPageId: pageId, pages: [
      expect.objectContaining({ role: 'cover' }), expect.objectContaining({ id: pageId, role: 'title', editable: true, printOnly: true }),
      expect.objectContaining({ id: otherPageId, role: 'body', editable: true, printOnly: true, isBackCover: false }),
    ] } });
    expect(apply).toHaveBeenCalledExactlyOnceWith([{ type: 'edit', pageId, text: edit.text }], 'revision-0');
    expect(enqueue).toHaveBeenCalledExactlyOnceWith([{ ...draw, proposedScene: revisedScene }], selection);
    expect(getProps().context().pages[1]).toMatchObject({ text: edit.text, scene, printOnly: true });
    expect(project().page_settings).toEqual({ '1': { print_only: true }, '2': { print_only: true } });

    const last = { ...draw, pageId: otherPageId, instructions: 'Compose a back-cover illustration.' };
    transport.invoke.mockResolvedValueOnce({ ...response, target: { kind: 'page', id: otherPageId }, actions: [last] });
    await chat.send({ message: 'Draw the final page as a back cover.' });
    expect(transport.invoke.mock.lastCall![1]).toMatchObject({ threadId: response.threadId, target: undefined, context: { selectedPageId: pageId } });
    expect(enqueue).toHaveBeenLastCalledWith([last], selection);
    expect(enqueue).toHaveBeenCalledTimes(2);
    expect(project().print_settings?.has_back_cover).toBeUndefined();
  });

  it('returns actual review and pending role metadata to the next persistent Codex turn without pre-rendering a preview', async () => {
    const { chat, project, preview } = setup();
    const design = { name: 'Mica', description: 'Silver hood', existingCharacterId: null, instructions: 'Draw the standalone role', layout: 'single' };
    transport.invoke.mockResolvedValueOnce({ ...response, characterDesign: design }).mockResolvedValueOnce({ filename: roleImage });
    await expect(chat.send({ message: 'Give the protagonist a reference.' })).resolves.toMatchObject({ destination: 'characters' });
    const requestId = transport.invoke.mock.calls[0][1].requestId;
    transport.invoke.mockResolvedValueOnce({ ...response, reply: 'The design is pending review.' });
    await chat.send({ message: 'Is it ready to review?' });
    const [, wire] = transport.invoke.mock.lastCall!;
    expect(wire).toMatchObject({ threadId: response.threadId,
      executionReceipt: { requestId, status: 'review', projectRevision: project().last_modified, changed: false,
        review: { kind: 'character', id: requestId } },
      context: { pendingCandidates: { characterDesigns: [{ id: requestId, name: 'Mica', filename: roleImage }] } } });
    expect(wire).not.toHaveProperty('preview');
    expect(preview).not.toHaveBeenCalled();
  });

  it('stages and adopts an external role and returns the external clarification without fabricating an internal chat turn', async () => {
    const { chat, project, apply } = setup(false, true);
    const signal = new AbortController().signal;
    const rolePlan = { ...response, threadId: 'external-mcp', characterDesign: {
      name: 'Mica', description: 'Silver hood', existingCharacterId: null, instructions: 'Standalone three-view', layout: 'front-side-back',
    } };
    const external = (requestId: string, plan: unknown): StudioToolRequest => ({ requestId, workspaceId: 'lantern-book',
      expectedLastModified: project().last_modified, language: 'en-US', expiresAt: Date.now() + 60_000, plan });
    transport.invoke.mockResolvedValueOnce({ filename: roleImage });
    const receipt = await chat.executeExternal(external('role-request', rolePlan), signal);
    expect(receipt).toMatchObject({ status: 'review', changed: false, queued: 0, review: { kind: 'character', id: 'role-request' } });
    expect(transport.invoke.mock.calls.map(([command]) => command)).toEqual(['storyboard_generate_character_reference']);
    expect(apply).not.toHaveBeenCalled();
    transport.invoke.mockResolvedValueOnce(roleReference);
    await chat.characterDesign.adopt('role-request');
    expect(getStoryboard(project()).characters).toEqual([{ id: expect.any(String), name: 'Mica', description: 'Silver hood', reference: roleReference }]);

    const stylePlan = { ...response, threadId: 'external-mcp', target: { kind: 'style' }, styleDesign: {
      description: 'Soft ink', instructions: 'A standalone style sample', proposedStyle: 'Soft ink', references: { attachmentFilenames: [], pageIds: [] },
    } };
    transport.invoke.mockResolvedValueOnce({ filename: styleImage });
    await expect(chat.executeExternal(external('style-request', stylePlan), signal)).resolves.toMatchObject({ status: 'review', changed: false,
      review: { kind: 'style', id: 'style-request' } });
    transport.invoke.mockResolvedValueOnce(approvedStyle);
    await expect(chat.styleDesign.adopt('style-request')).resolves.toBe(true);
    expect(getStoryboard(project()).style).toBe('Soft ink');

    const question = { question: 'Cool or warm?', options: [
      { kind: 'answer', label: 'Cool', answer: 'Use cool colors.', target: null },
      { kind: 'answer', label: 'Warm', answer: 'Use warm colors.', target: null },
    ] };
    const result = await chat.executeExternal(external('clarify-request', { ...response, threadId: 'external-mcp', clarification: question }), signal);
    expect(result).toMatchObject({ status: 'clarify', changed: false, clarification: question });
    expect(transport.invoke.mock.calls.some(([command]) => command === 'storyboard_chat')).toBe(false);
    expect(await chat.answerClarification({ id: 'clarify-request' } as StudioTurn, { kind: 'manual', answer: 'Warm' })).toBeUndefined();
  });

  it('preflights the model-selected candidate before any accompanying caption edit and passes its actual ID to the queue', async () => {
    const queueTools: NonNullable<Parameters<typeof useStudioChat>[4]> = {
      prepareRequests: vi.fn(), getPendingJobs: vi.fn().mockReturnValue([]), getJobOutcome: vi.fn(), refine: vi.fn(),
    };
    const prepare = vi.mocked(queueTools.prepareRequests);
    const { chat, pageId, project, getProps, apply } = setup(true, false, 2, queueTools);
    const job = { id: 'actual-review', workspaceId: 'lantern-book', language: 'en-US', page: getProps().context().pages[1],
      original: 'adopted.png', instructions: '', status: 'review' as const, variant: 1, candidate: styleImage, proposedScene: candidateScene };
    vi.mocked(queueTools.getPendingJobs).mockReturnValue([job]);
    const captionEdit = { type: 'edit', pageId, text: 'A new caption.', scene: revisedScene };
    const draw = { type: 'illustrate', pageId, instructions: 'Refine the chosen candidate', review: true, candidateId: job.id };
    const plan = { ...response, target: { kind: 'page', id: pageId }, actions: [captionEdit, draw] };
    prepare.mockReturnValueOnce(null);
    transport.invoke.mockResolvedValueOnce(plan);
    await expect(chat.send({ message: 'Use the earlier result.' })).resolves.toBeUndefined();
    expect(apply).not.toHaveBeenCalled();
    expect(transport.invoke.mock.calls[0][1].context.pendingCandidates.pageIllustrations).toEqual([{
      id: job.id, pageId, workspaceId: 'lantern-book', language: 'en-US', projectRevision: 'revision-0',
      status: 'review', candidateImage: styleImage, scene: candidateScene,
    }]);

    const staged = vi.fn(() => {
      expect(getProps().context().pages[1].text).toBe(captionEdit.text);
      expect(getProps().context().pages[1].scene).toBe(scene);
      return 1;
    });
    prepare.mockReturnValueOnce(staged);
    transport.invoke.mockResolvedValueOnce(plan);
    await chat.send({ message: 'Refine this exact pending version.' });
    const nativeRequest = transport.invoke.mock.lastCall![1];
    expect(prepare).toHaveBeenLastCalledWith([{ ...draw, proposedScene: revisedScene, originRequestId: nativeRequest.requestId }], selection);
    expect(staged).toHaveBeenCalledOnce();
    expect(apply).toHaveBeenCalledExactlyOnceWith([{ type: 'edit', pageId, text: captionEdit.text }], 'revision-0');
    expect(getStoryboard(project()).scenes[pageId]).toBe(scene);
  });

  it('preflights a new multi-region layout and stages its drawings together against the committed snapshot', async () => {
    const queueTools: NonNullable<Parameters<typeof useStudioChat>[4]> = {
      prepareRequests: vi.fn(), getPendingJobs: vi.fn().mockReturnValue([]), getJobOutcome: vi.fn(), refine: vi.fn(),
    };
    const { chat, pageId, project, getProps, apply } = setup(true, false, 2, queueTools);
    const original = project();
    const edits = [
      { type: 'layout' as const, pageId, preset: 'columns' as const },
      { type: 'regions' as const, pageId, edits: [
        { id: 'image-1', kind: 'image' as const, action: 'update' as const, scene: 'An airy forest.' },
        { id: 'image-2', kind: 'image' as const, action: 'update' as const, scene: 'A small cottage.' },
        { id: 'text-2', kind: 'text' as const, action: 'update' as const, text: 'The cottage was warm.' },
      ] },
      { type: 'select' as const, pageId, regionId: 'image-2' },
    ];
    const drawings = [
      { type: 'illustrate' as const, pageId, regionId: 'image-1', instructions: 'Draw the forest.', scene: 'An airy pine forest.', review: true },
      { type: 'illustrate' as const, pageId, regionId: 'image-2', instructions: 'Draw the cottage.', review: true },
    ];
    const target = { kind: 'page' as const, id: pageId };
    const plan = { ...response, target, actions: [...edits, ...drawings] };

    vi.mocked(queueTools.prepareRequests).mockReturnValueOnce(null);
    transport.invoke.mockResolvedValueOnce(plan);
    await chat.send({ message: 'Make two panels with two illustrations.', target });
    expect(apply).not.toHaveBeenCalled();
    expect(project()).toBe(original);
    expect(getPageComposition(project(), pageId)?.image_regions).toHaveLength(1);

    const execute = vi.fn(() => {
      const committed = getPageComposition(project(), pageId)!;
      expect(committed.image_regions.map(region => region.scene)).toEqual(['An airy forest.', 'A small cottage.']);
      expect(committed.image_regions[0].source).toBe('adopted.png');
      return 2;
    });
    const explicitUserInstructions = '   左边要松林，右边要小屋。\n两张都不加字。  ';
    vi.mocked(queueTools.prepareRequests).mockImplementationOnce((requests, chosen, draft) => {
      expect(project()).toBe(original);
      expect(requests.map(request => request.regionId)).toEqual(['image-1', 'image-2']);
      expect(requests.map(request => request.explicitUserInstructions)).toEqual([explicitUserInstructions, explicitUserInstructions]);
      expect(requests[0].proposedScene).toBe(drawings[0].scene);
      expect(chosen).toEqual(selection);
      expect(draft?.context.pages.find(page => page.id === pageId)?.regions?.find(region => region.id === 'text-2'))
        .toMatchObject({ text: 'The cottage was warm.' });
      expect(getStudioImageRegion(draft!.context, pageId, 'image-2')).toMatchObject({ scene: 'A small cottage.', hasImage: false });
      return execute;
    });
    transport.invoke.mockResolvedValueOnce(plan);
    await chat.send({ message: explicitUserInstructions.trim(), illustrationUserInput: { explicitUserInstructions }, target });
    expect(apply).toHaveBeenCalledExactlyOnceWith(edits, original.last_modified);
    expect(execute).toHaveBeenCalledOnce();

    const recorded = getProps().context();
    const invalid = { ...response, target, actions: [
      { type: 'regions', pageId, edits: [{ id: 'image-2', kind: 'image', action: 'update', rect: { x: 0.99 } }] },
      drawings[1],
    ] };
    transport.invoke.mockResolvedValueOnce(invalid);
    await chat.send({ message: 'An invalid geometry must not be applied.', target });
    expect(apply).toHaveBeenCalledTimes(1);
    expect(getProps().context().lastModified).toBe(recorded.lastModified);
    expect(queueTools.prepareRequests).toHaveBeenCalledTimes(2);
  });

  it('keeps a region pin and its candidate bound to the exact page and independent image region', async () => {
    const queueTools: NonNullable<Parameters<typeof useStudioChat>[4]> = {
      prepareRequests: vi.fn().mockReturnValue(() => 1), getPendingJobs: vi.fn().mockReturnValue([]),
      getJobOutcome: vi.fn(), refine: vi.fn(),
    };
    const { chat, pageId, otherPageId, getProps, updateProject, apply } = setup(true, false, 2, queueTools);
    updateProject(state => applyStudioBatch(state, 'en-US', [
      { type: 'layout', pageId, preset: 'columns' }, { type: 'layout', pageId: otherPageId, preset: 'columns' },
    ]).state);
    const context = getProps().context();
    const page = context.pages.find(page => page.id === otherPageId)!;
    const region = getStudioImageRegion(context, otherPageId, 'image-2')!;
    const job = { id: 'regional-review', workspaceId: context.workspaceId, language: context.language, page, region,
      instructions: '', status: 'review' as const, variant: 1, candidate: styleImage, proposedScene: candidateScene };
    vi.mocked(queueTools.getPendingJobs).mockReturnValue([job]);
    const target = { kind: 'region' as const, pageId: otherPageId, id: region.id };
    const intent: StudioIntent = { message: 'Refine the chosen region.', target, pageFeedback: {
      mode: 'auto', pageId: otherPageId, regionId: region.id, candidateId: job.id, candidateImage: job.candidate,
      isCandidateCurrent: () => true, stageIllustration: vi.fn(),
    } };
    const drawing = { type: 'illustrate', pageId: otherPageId, regionId: region.id, instructions: 'Make it blue.', review: true, candidateId: job.id };
    transport.invoke.mockResolvedValueOnce({ ...response, target, actions: [{ ...drawing, pageId }] });
    await chat.send(intent);
    expect(queueTools.prepareRequests).not.toHaveBeenCalled();
    expect(apply).not.toHaveBeenCalled();
    transport.invoke.mockResolvedValueOnce({ ...response, target, actions: [drawing] });
    await chat.send(intent);
    expect(transport.invoke.mock.lastCall?.[1]).toMatchObject({ target, pageFeedback: { pageId: otherPageId, regionId: region.id, candidateId: job.id },
      context: { pendingCandidates: { pageIllustrations: [expect.objectContaining({ pageId: otherPageId, regionId: region.id })] } } });
    expect(queueTools.prepareRequests).toHaveBeenCalledTimes(1);
  });

  it('carries an unsaved image-region scene into its candidate when chat requests generation', async () => {
    const queueTools: NonNullable<Parameters<typeof useStudioChat>[4]> = {
      prepareRequests: vi.fn().mockReturnValue(() => 1), getPendingJobs: vi.fn().mockReturnValue([]),
      getJobOutcome: vi.fn(), refine: vi.fn(),
    };
    const { chat, pageId, getProps, updateProject, apply } = setup(true, false, 2, queueTools);
    updateProject(state => applyStudioBatch(state, 'en-US', [{ type: 'layout', pageId, preset: 'columns' },
      { type: 'regions', pageId, edits: [{ id: 'image-2', kind: 'image', action: 'update', scene: 'Earlier direction.' }] }]).state);
    const target = { kind: 'region' as const, pageId, id: 'image-2' };
    const drafted = { base: 'Earlier direction.', text: 'My new scene draft.' };
    const action = { type: 'illustrate', pageId, regionId: target.id, instructions: 'Make a new version.', review: true };
    transport.invoke.mockResolvedValueOnce({ ...response, target, actions: [action] });
    await chat.send({ message: 'Draw this draft', target, pageFeedback: { mode: 'auto', pageId, regionId: target.id,
      illustrationScene: drafted.text, draftScene: drafted, stageIllustration: vi.fn() } });
    expect(transport.invoke.mock.lastCall?.[1].pageFeedback).toMatchObject({ illustrationScene: drafted.text, regionId: target.id });
    expect(queueTools.prepareRequests).toHaveBeenCalledWith([
      expect.objectContaining({ regionId: target.id, proposedScene: drafted.text, preparedSceneIsDraft: true }),
    ], selection, expect.any(Object));
    expect(apply).not.toHaveBeenCalled();
    expect(getStudioImageRegion(getProps().context(), pageId, target.id)?.scene).toBe(drafted.base);
  });

  it.for([
    { empty: true, existing: false, layout: 'front-side-back' },
    { empty: false, existing: false, layout: 'single' },
    { empty: false, existing: true, layout: 'front-side-back' },
  ] as const)('executes the model’s standalone role plan in Auto ($empty, $existing, $layout)', async ({ empty, existing, layout }) => {
    const { chat, project, original, apply, prepareGeneration, preview } = setup(!empty, empty);
    const message = '把那位盐粒一样发亮的人先留在故事外，我想看看她的模样。';
    const source = 'Private manuscript attached to this request.';
    const draft = { type: 'paginate' as const, cover: 'Lantern', author: '', title: null, pages: [{ text: caption, scene }] };
    const characterDesign = { name: existing ? character.name : 'Mica', description: 'A silver hood and round shoes',
      existingCharacterId: existing ? character.id : null, instructions: 'Draw the complete standalone design on plain paper.', layout };
    transport.invoke.mockResolvedValueOnce({ ...response, characterDesign, ...(existing && { target: roleTarget }) })
      .mockResolvedValueOnce({ filename: roleImage }).mockResolvedValueOnce(roleReference);

    await expect(chat.send({ message, source, proposal: draft, attachments: [uploaded] })).resolves.toMatchObject({ destination: 'characters' });
    const [, wire] = transport.invoke.mock.calls[0];
    expect(wire).toMatchObject({ message, source, target: undefined, attachments: [uploaded],
      context: { selectedPageId: empty ? null : original.storyboard!.page_ids[1], draftStoryboard: draft } });
    expect(wire.context.pages.map((page: { id: string }) => page.id)).toEqual(getStoryboard(original).page_ids);
    expect(prepareGeneration).toHaveBeenCalledExactlyOnceWith('lantern-book', 'revision-0');
    expect(prepareGeneration.mock.invocationCallOrder[0]).toBeLessThan(transport.invoke.mock.invocationCallOrder[0]);
    expect(preview).not.toHaveBeenCalled();
    expect(transport.invoke.mock.calls[1]).toEqual(['storyboard_generate_character_reference', { request: expect.objectContaining({
      name: characterDesign.name, description: characterDesign.description, instructions: characterDesign.instructions,
      layout, attachments: [uploaded], ...(existing && { existingReference: character.reference }),
    }) }]);
    expect(apply).not.toHaveBeenCalled();
    await chat.characterDesign.adopt(wire.requestId);
    const cards = getStoryboard(project()).characters;
    expect(cards.find(card => card.name === characterDesign.name)).toEqual(existing ? { ...character, reference: roleReference }
      : { id: expect.any(String), name: 'Mica', description: characterDesign.description, reference: roleReference });
    expect(project().visible_images).toEqual(original.visible_images);
    expect(apply).toHaveBeenCalledTimes(1);
    transport.invoke.mockResolvedValueOnce({ ...response, reply: 'The adopted role is available.' });
    const adoptedRevision = project().last_modified;
    await chat.send({ message: 'Keep the character for later.' });
    expect(transport.invoke.mock.lastCall![1]).toMatchObject({ threadId: response.threadId,
      executionReceipt: { threadId: response.threadId, requestId: wire.requestId, status: 'applied', projectRevision: adoptedRevision },
      context: { pendingCandidates: { characterDesigns: [] } } });
  });

  it('draws a model-selected style candidate from a nonselected page without suppressing the pending pagination context', async () => {
    const { chat, pageId, otherPageId, updateProject, project, apply, prepareGeneration } = setup();
    updateProject(state => applyStudioBatch(state, 'en-US', [{ type: 'artwork', pageId: otherPageId, filename: 'second.png' }]).state);
    const before = project();
    const draft = { type: 'paginate' as const, cover: 'Lantern', author: '', title: null, pages: [{ text: caption, scene }] };
    const message = '让纸上的气息和第二幅互相呼应。';
    const styleDesign = { description: 'Soft copper etching', instructions: 'A sample of the reusable style', proposedStyle: 'Fine copper etching',
      references: { attachmentFilenames: [uploaded], pageIds: [otherPageId] } };
    transport.invoke.mockResolvedValueOnce({ ...response, target: { kind: 'style' }, styleDesign })
      .mockResolvedValueOnce({ filename: styleImage }).mockResolvedValueOnce(approvedStyle);
    await expect(chat.send({ message, proposal: draft, attachments: [uploaded] })).resolves.toMatchObject({ destination: 'style' });
    const [, wire] = transport.invoke.mock.calls[0];
    expect(wire).toMatchObject({ message, target: undefined, context: { selectedPageId: pageId, draftStoryboard: draft } });
    expect(wire).not.toHaveProperty('preview');
    expect(prepareGeneration.mock.invocationCallOrder[0]).toBeLessThan(transport.invoke.mock.invocationCallOrder[0]);
    expect(transport.invoke.mock.calls[1]).toEqual(['storyboard_generate_style_reference', { request: expect.objectContaining({
      description: styleDesign.description, instructions: styleDesign.instructions, attachments: [uploaded], pageIds: [otherPageId],
    }) }]);
    expect(apply).not.toHaveBeenCalled();
    await expect(chat.styleDesign.adopt(wire.requestId)).resolves.toBe(true);
    expect(getStoryboard(project()).style).toBe(styleDesign.proposedStyle);
    expect(getStoryboard(project()).references).toEqual(['style.png', approvedStyle]);
    expect(project().visible_images).toEqual(before.visible_images);
    expect(apply).toHaveBeenCalledTimes(1);
  });

  it('applies a deferred style library plan through the shared native revision path and reports the resulting revision', async () => {
    const { chat, project, updateProject, apply, prepareGeneration } = setup();
    const profileId = '5834e784-bfcc-4d99-bb58-6e58d9e41e5c';
    const target = { kind: 'style' };
    transport.invoke.mockResolvedValueOnce({ ...response, target, reply: 'Apply Pastel.', styleProfileApply: { profileId } });
    transport.invoke.mockImplementationOnce(async () => {
      updateProject(state => ({ ...state, last_modified: 'native-style-revision',
        storyboard: { ...getStoryboard(state), style: 'Fine pastel' } }));
      return project();
    });
    const before = project();
    await expect(chat.send({ message: 'Use the Pastel style from the library.' })).resolves.toMatchObject({ destination: 'style', revealTarget: target });
    expect(transport.invoke.mock.calls[1]).toEqual(['style_profile_apply', { request: {
      workspaceId: 'lantern-book', expectedLastModified: 'revision-0', profileId,
    } }]);
    expect(prepareGeneration).toHaveBeenCalledTimes(2);
    expect(apply).not.toHaveBeenCalled();
    expect(getStoryboard(project())).toMatchObject({ style: 'Fine pastel', references: getStoryboard(before).references });
    expect(project().visible_images).toEqual(before.visible_images);
    transport.invoke.mockResolvedValueOnce({ ...response, reply: 'Ready.' });
    await chat.send({ message: 'Continue.' });
    expect(transport.invoke.mock.lastCall?.[1]).toMatchObject({
      executionReceipt: { status: 'applied', changed: true, projectRevision: 'native-style-revision', target },
    });
  });

  it('preserves a pending pagination proposal through independent model operations and refuses its stale confirmation', async () => {
    const { chat, project, apply } = setup(false, true);
    const source = 'Source text';
    const draft = { type: 'paginate' as const, cover: 'Lantern', author: '', title: null, pages: [{ text: caption, scene }] };
    chat.proposeManualPages(draft, source);
    const style = { type: 'style' as const, style: 'Charcoal on laid paper' };
    transport.invoke.mockResolvedValueOnce({ ...response, target: { kind: 'style' }, actions: [style] });
    await chat.send({ message: '后面都沾一点木炭留下的粉。', source, proposal: draft });
    expect(getStoryboard(project()).style).toBe(style.style);
    expect(chat.newConversation()).toBe(false);
    await expect(chat.confirmProposal()).resolves.toBe(false);
    expect(apply).toHaveBeenCalledExactlyOnceWith([style], 'revision-0');
    expect(project().visible_images).toEqual([]);

    const fresh = { ...draft, pages: [{ text: 'Updated caption', scene }] };
    transport.invoke.mockResolvedValueOnce({ ...response, target: { kind: 'script' }, actions: [fresh] });
    await expect(chat.send({ message: '把这份稿再整理一次。', source, proposal: draft })).resolves.toMatchObject({ destination: 'proposal' });
    await expect(chat.confirmProposal()).resolves.toBe(true);
    expect(project().visible_images).toHaveLength(2);
    expect(getStoryboard(project()).style).toBe(style.style);
  });

  it('admits attachment, manuscript, and explicit-target-only turns and lets the model ask what an image is for', async () => {
    const { chat, pageId, prepareGeneration, apply } = setup();
    await expect(chat.send({ message: '   ' })).resolves.toBeUndefined();
    expect(transport.invoke).not.toHaveBeenCalled();
    expect(prepareGeneration).not.toHaveBeenCalled();

    const option = { kind: 'answer' as const, label: 'Visual reference', answer: 'Save the attached image as a book reference.', target: null };
    transport.invoke.mockResolvedValueOnce({ ...response, clarification: { question: 'What should I do with this image?', options: [option,
      { kind: 'answer', label: 'Discuss only', answer: 'Describe the image only.', target: null }] } });
    await chat.send({ message: '', attachments: [uploaded] });
    expect(transport.invoke.mock.calls[0][1]).toMatchObject({ message: '', target: undefined, attachments: [uploaded], context: { selectedPageId: pageId } });
    expect(apply).not.toHaveBeenCalled();
    const question = questionHandle();
    transport.invoke.mockResolvedValueOnce({ ...response, target: { kind: 'style' }, styleReferences: { attachmentFilenames: [uploaded], pageIds: [] } })
      .mockResolvedValueOnce([uploaded]);
    await chat.answerClarification(question, { kind: 'answer', option });
    expect(transport.invoke.mock.calls[1][1]).toMatchObject({ message: option.answer, target: undefined, threadId: response.threadId, attachments: [uploaded] });
    expect(apply).toHaveBeenCalledOnce();
    transport.invoke.mockResolvedValueOnce({ ...response, reply: 'Manuscript received.' })
      .mockResolvedValueOnce({ ...response, target: roleTarget, reply: 'Character received.' });
    await chat.send({ message: '', source: 'A manuscript' });
    await chat.send({ message: '', target: roleTarget });
    expect(transport.invoke.mock.calls[3][1]).toMatchObject({ message: '', source: 'A manuscript', threadId: response.threadId });
    expect(transport.invoke.mock.calls[4][1]).toMatchObject({ message: '', target: roleTarget, threadId: response.threadId });
  });

  it('sends only a current candidate image bound to its real page and stops a late plan if that candidate is resolved', async () => {
    const { chat, pageId, otherPageId, stageIllustration, apply } = setup();
    const isCandidateCurrent = vi.fn().mockReturnValue(false);
    const target = { kind: 'page', id: otherPageId } as const;
    const pageFeedback = { mode: 'auto' as const, pageId: otherPageId, illustrationScene: candidateScene,
      candidateImage: styleImage, isCandidateCurrent, stageIllustration };
    await chat.send({ message: '从这一张继续。', target, pageFeedback });
    expect(transport.invoke).not.toHaveBeenCalled();
    isCandidateCurrent.mockReturnValue(true);
    transport.invoke.mockImplementationOnce(async () => {
      isCandidateCurrent.mockReturnValue(false);
      return pageResponse(otherPageId, 'illustration');
    });
    await expect(chat.send({ message: '从这一张继续。', target, pageFeedback })).resolves.toBeUndefined();
    expect(transport.invoke.mock.calls[0][1]).toMatchObject({ context: { selectedPageId: pageId }, target,
      pageFeedback: { mode: 'auto', pageId: otherPageId, illustrationScene: candidateScene, candidateImage: styleImage } });
    expect(transport.invoke.mock.calls[0][1]).not.toHaveProperty('preview');
    expect(transport.invoke.mock.calls[0][1].pageFeedback).not.toHaveProperty('isCandidateCurrent');
    expect(stageIllustration).not.toHaveBeenCalled();
    expect(apply).not.toHaveBeenCalled();
  });

  it('samples the predicted final typography and adopts the whole AI text style in one history edit', async () => {
    const { chat, pageId, original, history, apply, project, enqueue } = setup();
    const target = { kind: 'page', id: pageId } as const;
    const wash = { type: 'edit', pageId, readability: 'wash', strength: 68 };
    const typography = { type: 'edit', pageId, fontSize: 30, lineHeight: 1.8, color: '#292929', alignment: 'left', offsetX: 20, brightness: 12 };
    transport.invoke.mockResolvedValueOnce({ ...response, target, actions: [wash, typography] });
    transport.sampleBackdrop.mockResolvedValueOnce('#ddccbb');
    await chat.send({ message: 'Use a soft backdrop and adjust this caption.', target });
    expect(transport.sampleBackdrop).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      image: expect.objectContaining({ source: 'http://127.0.0.1:18641/workspaces/lantern-book/images/adopted.png', adjustments: expect.objectContaining({ brightness: 12 }) }),
      textLayers: [expect.objectContaining({ fontSize: 30, lineHeightFactor: 1.8, color: '#292929', alignment: 'left', offsetX: 20 })],
    }), 'main', expect.any(AbortSignal));
    expect(apply).toHaveBeenCalledExactlyOnceWith([{ ...wash, backdropTint: '#ddccbb' }, typography], 'revision-0');
    expect(project().languages!['en-US'].page_text_overrides?.['1'].text_effects).toMatchObject({ wash_style: 'soft', color: '#ddccbb' });
    expect(enqueue).not.toHaveBeenCalled();
    expect(history.undo()).toEqual(original);
    expect(history.canUndo).toBe(false);
  });

  it('drops a sampled formatting batch when the artwork changed even if its revision token was reused', async () => {
    const { chat, pageId, apply, updateProject } = setup();
    transport.invoke.mockResolvedValueOnce({ ...response, target: { kind: 'page', id: pageId },
      actions: [{ type: 'edit', pageId, readability: 'wash' }] });
    let finish!: (color: string) => void;
    transport.sampleBackdrop.mockImplementationOnce(() => new Promise<string>(resolve => { finish = resolve; }));
    const pending = chat.send({ message: 'Use a natural backdrop.' });
    await vi.waitFor(() => expect(transport.sampleBackdrop).toHaveBeenCalledOnce());
    updateProject(state => ({ ...state, visible_images: [state.visible_images[0], 'different.png', ...state.visible_images.slice(2)] }));
    finish('#112233');
    await expect(pending).resolves.toBeUndefined();
    expect(apply).not.toHaveBeenCalled();
  });

  it('cancels ongoing local formatting on Stop without applying or cancelling a completed model request', async () => {
    const { chat, pageId, apply, enqueue } = setup();
    transport.invoke.mockResolvedValueOnce({ ...response, target: { kind: 'page', id: pageId },
      actions: [{ type: 'edit', pageId, readability: 'wash' }] });
    transport.sampleBackdrop.mockImplementationOnce(() => new Promise(() => {}));
    const pending = chat.send({ message: 'Use a natural backdrop.' });
    await vi.waitFor(() => expect(transport.sampleBackdrop).toHaveBeenCalledOnce());
    const signal = transport.sampleBackdrop.mock.calls[0][2];
    chat.stop();
    expect(signal.aborted).toBe(true);
    await expect(pending).resolves.toBeUndefined();
    expect(transport.invoke).toHaveBeenCalledTimes(1);
    expect(apply).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('keeps one thread across ordinary, page, role and style messages and captures each edition language', async () => {
    const { chat, stageIllustration, changeLanguage, pageId } = setup();
    transport.invoke.mockResolvedValueOnce({ ...response, reply: 'Let’s review this page.' })
      .mockResolvedValueOnce(pageResponse(pageId, 'scene'))
      .mockResolvedValueOnce({ ...response, target: roleTarget, reply: 'Mao is already in Characters.' })
      .mockResolvedValueOnce({ ...response, target: { kind: 'style' }, reply: 'The book uses watercolor.' });
    await chat.send({ message: 'What do you think?' });
    await chat.send({ message: 'Change the scene to dawn.', pageFeedback: { mode: 'scene', stageIllustration } });
    changeLanguage('zh-CN');
    await chat.send({ message: '毛毛有角色卡吗？', target: roleTarget });
    await chat.send({ message: '用的是什么画风？', target: { kind: 'style' } });

    expect(transport.invoke.mock.calls.map(([name]) => name)).toEqual(Array(4).fill('storyboard_chat'));
    expect(transport.invoke.mock.calls.map(([, args]) => [args.threadId, args.context.language])).toEqual([
      [undefined, 'en-US'], ['thread-lantern', 'en-US'], ['thread-lantern', 'zh-CN'], ['thread-lantern', 'zh-CN'],
    ]);
    expect(transport.invoke.mock.calls[2][1]).toMatchObject({ ...selection, target: roleTarget });
    expect(transport.invoke.mock.calls[2][1]).not.toHaveProperty('preview');
    expect(stageIllustration).not.toHaveBeenCalled();
  });

  it('updates the existing Mao card from a page turn as a single undoable description edit', async () => {
    const { chat, pageId, original, history, apply, project, stageIllustration, enqueue } = setup();
    const description = '蓝外套，佩戴一条黄色围巾。';
    const action = { type: 'editCharacter', characterId: character.id, description };
    transport.invoke.mockResolvedValue({ ...response, target: roleTarget, actions: [action] });
    const outcome = await chat.send({ message: '把角色卡里的毛毛改成佩戴黄色围巾，先不要画图。',
      pageFeedback: { mode: 'illustration', illustrationScene: candidateScene, stageIllustration } });

    expect(transport.invoke).toHaveBeenCalledExactlyOnceWith('storyboard_chat', expect.objectContaining({
      context: expect.objectContaining({ selectedPageId: pageId, characters: expect.arrayContaining([
        { id: character.id, name: character.name, description: character.description },
      ]) }),
      target: undefined, pageFeedback: { mode: 'illustration', pageId, illustrationScene: candidateScene },
    }));
    expect(apply).toHaveBeenCalledExactlyOnceWith([action], 'revision-0');
    expect(project().storyboard).toEqual({ ...original.storyboard, characters: [{ ...character, description }, fox] });
    expect(project().visible_images).toEqual(original.visible_images);
    expect(project().languages).toEqual(original.languages);
    expect(outcome?.revealTarget).toBeUndefined();
    expect(stageIllustration).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
    expect(history.undo()).toEqual(original);
    expect(history.canUndo).toBe(false);
  });

  it('binds an explicit character target to its stable ID for edits and shows it only on an explicit reveal', async () => {
    const { chat, apply, preview } = setup();
    const otherTarget = { kind: 'character', id: fox.id } satisfies StudioTarget;
    transport.invoke.mockResolvedValueOnce({ ...response, target: otherTarget,
      actions: [{ type: 'editCharacter', characterId: otherTarget.id, description: 'Yellow coat' }] });
    await expect(chat.send({ message: 'Edit the description', target: roleTarget })).resolves.toBeUndefined();
    expect(apply).not.toHaveBeenCalled();
    transport.invoke.mockResolvedValueOnce({ ...response, target: roleTarget, revealTarget: roleTarget, reply: 'Opening 毛毛.' });
    await expect(chat.send({ message: 'Open the card', target: roleTarget })).resolves.toMatchObject({ revealTarget: roleTarget });
    expect(preview).not.toHaveBeenCalled();
  });

  it('makes one scene edit when the current instruction cancels image generation even with a drawing hint', async () => {
    const { chat, pageId, otherPageId, original, history, apply, project, stageIllustration, enqueue } = setup();
    transport.invoke.mockResolvedValueOnce(pageResponse(pageId, 'scene'));
    await chat.send({ message: 'Only change the time to dawn. Don’t draw another image.',
      pageFeedback: { mode: 'illustration', illustrationScene: candidateScene, stageIllustration } });

    expect(transport.invoke).toHaveBeenCalledExactlyOnceWith('storyboard_chat', expect.objectContaining({
      workspaceId: 'lantern-book', ...selection,
      context: expect.objectContaining({ language: 'en-US', selectedPageId: pageId,
        pages: expect.arrayContaining([expect.objectContaining({ id: pageId, scene, text: caption })]) }),
      pageFeedback: { mode: 'illustration', pageId, illustrationScene: candidateScene },
    }));
    expect(stageIllustration).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
    expect(apply).toHaveBeenCalledExactlyOnceWith([{ type: 'edit', pageId, scene: revisedScene }], 'revision-0');
    expect(project().visible_images).toEqual(original.visible_images);
    expect(project().languages).toEqual(original.languages);
    expect(project().storyboard?.scenes).toMatchObject({ [pageId]: revisedScene, [otherPageId]: 'Path through the woods' });
    expect(history.undo()).toEqual(original);
  });

  it.for(['auto', 'scene', 'illustration'] as const)('stages the authorized image from the captured candidate in %s mode', async mode => {
    const { chat, pageId, apply, stageIllustration, enqueue, project, original } = setup();
    transport.invoke.mockResolvedValueOnce(pageResponse(pageId, 'illustration'));
    await chat.send({ message: 'Change the time to dawn and redraw the illustration now.',
      pageFeedback: { mode, illustrationScene: candidateScene, stageIllustration } });
    expect(transport.invoke).toHaveBeenCalledExactlyOnceWith('storyboard_chat', expect.objectContaining({
      pageFeedback: { mode, pageId, illustrationScene: candidateScene },
    }));
    expect(stageIllustration).toHaveBeenCalledExactlyOnceWith(revisedScene, pageId);
    expect(enqueue).not.toHaveBeenCalled();
    expect(apply).not.toHaveBeenCalled();
    expect(project()).toBe(original);
  });

  it('stages a native visual refinement fallback to plan and draw the paired candidate before adoption', async () => {
    const { chat, pageId, original, project, stageIllustration, apply, enqueue } = setup();
    const target = { kind: 'page', id: pageId } as const;
    transport.invoke.mockResolvedValueOnce({ ...response, target, pageFeedbackPageId: pageId,
      pageFeedback: { action: 'refine', scene: null, reply: null } });
    await chat.send({ message: 'Give the lantern a warmer glow.', target, attachments: [uploaded],
      pageFeedback: { mode: 'auto', illustrationScene: candidateScene, stageIllustration } });
    expect(transport.invoke.mock.lastCall![1]).toMatchObject({ message: 'Give the lantern a warmer glow.', target,
      pageFeedback: { mode: 'auto', illustrationScene: candidateScene }, attachments: [uploaded] });
    expect(stageIllustration).toHaveBeenCalledExactlyOnceWith(undefined, pageId, [uploaded]);
    expect(apply).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
    expect(project()).toBe(original);
  });

  it('identifies a candidate by its real page and stages against the verified destination', async () => {
    const { chat, pageId, otherPageId, choosePage, stageIllustration, apply } = setup();
    const target = { kind: 'page', id: otherPageId } as const;
    const intent: StudioIntent = { message: 'Set the scene to dawn and redraw.', target,
      pageFeedback: { mode: 'auto', illustrationScene: candidateScene, stageIllustration } };
    transport.invoke.mockImplementationOnce(async () => {
      choosePage(null);
      return pageResponse(otherPageId, 'illustration');
    });
    await chat.send(intent);
    expect(transport.invoke).toHaveBeenCalledExactlyOnceWith('storyboard_chat', expect.objectContaining({
      target, context: expect.objectContaining({ selectedPageId: pageId }), pageFeedback: { mode: 'auto', pageId, illustrationScene: candidateScene },
    }));
    expect(stageIllustration).toHaveBeenCalledExactlyOnceWith(revisedScene, otherPageId);
    expect(apply).not.toHaveBeenCalled();
  });

  it.for([undefined, 'artwork', 'preview'] as const)('extracts the model-selected illustrated page using only actual crop provenance (%s)', async cropSource => {
    const { chat, otherPageId, updateProject, preview, extractCharacterReferences, project } = setup();
    updateProject(state => ({ ...state, ...applyStudioBatch(state, 'en-US', [
      { type: 'artwork', pageId: otherPageId, filename: 'second.png' },
    ]).state }));
    const box = { left: 50, top: 50, right: 150, bottom: 150 };
    extractCharacterReferences.mockResolvedValueOnce([roleReference]);
    transport.invoke.mockResolvedValueOnce({ ...response, target: { kind: 'page', id: otherPageId },
      characterExtraction: { pageId: otherPageId, ...(cropSource && { cropSource }),
        cards: [{ name: 'Owl', description: 'White owl', existingCharacterId: null, box }] } });
    await expect(chat.send({ message: 'Extract the characters from the second page.' })).resolves.toMatchObject({ destination: 'characters' });
    expect(preview).not.toHaveBeenCalled();
    if (cropSource) expect(extractCharacterReferences).toHaveBeenCalledExactlyOnceWith(otherPageId, [box], 'revision-0', expect.any(AbortSignal), cropSource);
    else expect(extractCharacterReferences).not.toHaveBeenCalled();
    expect(project().storyboard?.characters).toEqual([character, fox,
      { id: expect.any(String), name: 'Owl', description: 'White owl', ...(cropSource && { reference: roleReference }) }]);
  });

  it('reports failed queue admission without committing the scene', async () => {
    const { chat, pageId, apply, stageIllustration } = setup();
    transport.invoke.mockResolvedValueOnce(pageResponse(pageId, 'illustration'));
    stageIllustration.mockReturnValueOnce(false);
    await expect(chat.send({ message: 'Redraw this illustration at dawn now.',
      pageFeedback: { mode: 'auto', stageIllustration } })).resolves.toBeUndefined();
    expect(stageIllustration).toHaveBeenCalledOnce();
    expect(apply).not.toHaveBeenCalled();
  });

  it('keeps project discussion across a language change while dropping a write planned in the earlier language', async () => {
    const { chat, changeLanguage, pageId, apply } = setup();
    transport.invoke.mockImplementationOnce(async () => {
      changeLanguage('zh-CN');
      return pageResponse(pageId, 'scene');
    }).mockResolvedValueOnce({ ...response, reply: '你好。' });
    await expect(chat.send({ message: 'Change the scene to dawn.' })).resolves.toBeUndefined();
    expect(apply).not.toHaveBeenCalled();
    await chat.send({ message: '你好。' });
    expect(transport.invoke.mock.calls[1][1]).toMatchObject({ threadId: response.threadId,
      context: expect.objectContaining({ language: 'zh-CN' }) });
  });

  it('rejects a changed card or adopted artwork even if the revision token was reused', async () => {
    const { chat, pageId, apply, stageIllustration, updateProject } = setup();
    transport.invoke.mockImplementationOnce(async () => {
      updateProject(state => ({ ...state, storyboard: { ...state.storyboard!, characters: [
        { ...character, reference: `style-ref-${'c'.repeat(64)}.png` }, fox,
      ] } }));
      return { ...response, target: roleTarget, actions: [{ type: 'editCharacter', characterId: character.id, description: 'Yellow scarf' }] };
    }).mockImplementationOnce(async () => {
      updateProject(state => ({ ...state, visible_images: [...state.visible_images.slice(0, 1), 'new-art.png', ...state.visible_images.slice(2)] }));
      return pageResponse(pageId, 'illustration');
    });
    await expect(chat.send({ message: 'Update Mao’s role description.' })).resolves.toBeUndefined();
    await expect(chat.send({ message: 'Redraw at dawn now.', pageFeedback: { mode: 'auto', stageIllustration } })).resolves.toBeUndefined();
    expect(apply).not.toHaveBeenCalled();
    expect(stageIllustration).not.toHaveBeenCalled();
  });

  it('cancels the unified transport and ignores a late rendering plan', async () => {
    const { chat, pageId, apply, stageIllustration } = setup();
    let complete!: (result: unknown) => void;
    transport.invoke.mockReturnValueOnce(new Promise(resolve => { complete = resolve; })).mockResolvedValueOnce(undefined);
    const pending = chat.send({ message: 'Draw this page.', pageFeedback: { mode: 'auto', stageIllustration } });
    await vi.waitFor(() => expect(transport.invoke).toHaveBeenCalledOnce());
    const requestId = transport.invoke.mock.calls[0][1].requestId;
    chat.stop();
    expect(transport.invoke.mock.calls[1]).toEqual(['storyboard_cancel', { requestId }]);
    complete(pageResponse(pageId, 'illustration'));
    await expect(pending).resolves.toBeUndefined();
    expect(apply).not.toHaveBeenCalled();
    expect(stageIllustration).not.toHaveBeenCalled();
  });

  it.for([true, false, undefined] as const)('passes the structured first-artwork review policy into the queue (%s)', async review => {
    const { chat, pageId, enqueue, apply, project, original } = setup(false);
    const drawing = { type: 'illustrate', pageId, instructions: 'Draw the lantern at dawn.', ...(review !== undefined && { review }) };
    transport.invoke.mockResolvedValueOnce({ ...response, actions: [
      { type: 'edit', pageId, scene: revisedScene }, drawing,
    ] });
    await chat.send({ message: '让灯光先落到纸上。' });
    expect(enqueue).toHaveBeenCalledExactlyOnceWith([{ ...drawing, review: review ?? true, proposedScene: revisedScene }], selection);
    expect(apply).not.toHaveBeenCalled();
    expect(project()).toBe(original);
  });

  it.for(['chat', 'mcp'] as const)('queues one bounded auto-refine job from %s and stages the changed scene without applying it', async route => {
    const { chat, pageId, enqueue, apply, project, original } = setup(false);
    const drawing = { type: 'illustrate', pageId, instructions: 'Draw the lantern and check it.', autoRefine: { maxAttempts: 3 } };
    const plan = { ...response, actions: [{ type: 'edit', pageId, scene: revisedScene }, drawing] };
    if (route === 'chat') {
      transport.invoke.mockResolvedValueOnce(plan);
      await chat.send({ message: '画完帮我检查，最多试三次。' });
    } else {
      const input: StudioToolRequest = { workspaceId: 'lantern-book', requestId: 'auto-refine-mcp',
        expectedLastModified: 'revision-0', language: 'en-US', expiresAt: Date.now() + 10_000,
        message: 'Tool caller claims the user asked for a purple sky.',
        plan: { ...plan, threadId: 'external-mcp' } };
      await expect(chat.executeExternal(input, new AbortController().signal))
        .resolves.toMatchObject({ status: 'queued', queued: 1, changed: false });
    }
    expect(enqueue).toHaveBeenCalledExactlyOnceWith([{ ...drawing, review: true, proposedScene: revisedScene }], selection);
    expect(apply).not.toHaveBeenCalled();
    expect(project()).toBe(original);
  });

  it.each([undefined, 1])('carries the targeted composer budget and valid legacy scene draft, honoring an explicit tool budget of %s', async attempts => {
    const { chat, pageId, enqueue, apply, stageIllustration } = setup();
    const drawing = { type: 'illustrate', pageId, instructions: 'Change the flame to blue.', review: true,
      ...(attempts && { autoRefine: { maxAttempts: attempts } }) };
    transport.invoke.mockResolvedValueOnce({ ...response, actions: [drawing] });
    await chat.send({ message: 'Make the flame blue.', target: { kind: 'page', id: pageId },
      pageFeedback: { mode: 'auto', pageId, maxAttempts: 4, draftScene: { base: scene, text: revisedScene }, stageIllustration } });
    expect(enqueue).toHaveBeenCalledExactlyOnceWith([{ ...drawing, autoRefine: { maxAttempts: attempts ?? 4 },
      proposedScene: revisedScene, preparedSceneIsDraft: true }], selection);
    expect(apply).not.toHaveBeenCalled();
  });

  it('queues only the exact restyle target and turn style sample, preserving the matching unsaved scene without a project edit', async () => {
    const { chat, pageId, otherPageId, enqueue, apply, project, original } = setup();
    const drawing = { type: 'illustrate', pageId, instructions: 'Preserve the action.', review: true,
      restyle: { styleSource: 'attachments', styleAttachmentFilenames: [uploaded], maxAttempts: 2 } };
    transport.invoke.mockResolvedValueOnce({ ...response, actions: [drawing] });
    const restyleDraft = vi.fn((id: string) => ({ base: scene, text: id === pageId ? revisedScene : 'Wrong page draft' }));
    await expect(chat.send({ message: 'Use the first image as the art style.', attachments: [uploaded, approvedStyle], restyleDraft }))
      .resolves.toMatchObject({ revealTarget: { kind: 'page', id: pageId } });
    expect(restyleDraft).toHaveBeenCalledExactlyOnceWith(pageId, undefined);
    expect(restyleDraft).not.toHaveBeenCalledWith(otherPageId, undefined);
    expect(enqueue).toHaveBeenCalledExactlyOnceWith([{ ...drawing, attachments: [uploaded],
      proposedScene: revisedScene, preparedSceneIsDraft: true }], selection);
    expect(transport.invoke.mock.calls[0][1]).not.toHaveProperty('restyleDraft');
    expect(apply).not.toHaveBeenCalled();
    expect(project()).toBe(original);
  });

  it('shares the restyle route with MCP and ignores a draft recorded against an obsolete scene', async () => {
    const { chat, pageId, enqueue, apply, project, original } = setup();
    const drawing = { type: 'illustrate', pageId, instructions: '', review: true,
      restyle: { styleSource: 'project', maxAttempts: 2 } };
    const input: StudioToolRequest = { workspaceId: 'lantern-book', requestId: 'restyle-mcp',
      expectedLastModified: 'revision-0', language: 'en-US', expiresAt: Date.now() + 10_000,
      plan: { ...response, threadId: 'external-mcp', actions: [drawing] } };
    await expect(chat.executeExternal(input, new AbortController().signal, undefined, () => ({ base: 'obsolete', text: revisedScene })))
      .resolves.toMatchObject({ status: 'queued', queued: 1, changed: false });
    expect(enqueue).toHaveBeenCalledExactlyOnceWith([drawing], selection);
    expect(apply).not.toHaveBeenCalled();
    expect(project()).toBe(original);
  });

  it('preserves regular first-page queueing and source pagination review', async () => {
    const { chat, pageId, enqueue, apply, stageIllustration, chooseWorkspace } = setup(false);
    const action = { type: 'illustrate', pageId, instructions: 'Draw a paper lantern.' };
    transport.invoke.mockResolvedValueOnce({ ...response, actions: [action] });
    await chat.send({ message: 'Please generate the first illustration now.', pageFeedback: { mode: 'auto', stageIllustration } });
    expect(enqueue).toHaveBeenCalledExactlyOnceWith([{ ...action, review: true }], selection);
    expect(stageIllustration).not.toHaveBeenCalled();
    const source = 'Source for a new book.';
    chooseWorkspace('another-book');
    transport.invoke.mockResolvedValueOnce({ ...response,
      actions: [{ type: 'paginate', cover: 'Lantern', title: null, author: '', pages: [{ text: caption, scene }] }] });
    await expect(chat.send({ message: 'Plan pages from this source.', source })).resolves.toMatchObject({ destination: 'proposal' });
    expect(transport.invoke.mock.calls[1][1]).toMatchObject({ workspaceId: 'another-book', threadId: undefined, source });
    expect(apply).not.toHaveBeenCalled();
  });

  it('carries the captured visual attachments into an illustration job while a new conversation retains project roles', async () => {
    const { chat, pageId, enqueue, stageIllustration } = setup();
    transport.invoke.mockResolvedValueOnce({ ...response, reply: 'The existing style is watercolor.' });
    await chat.send({ message: 'What is the book style?' });
    transport.invoke.mockResolvedValueOnce(undefined);
    expect(chat.newConversation()).toBe(true);
    expect(transport.invoke).toHaveBeenLastCalledWith('close_storyboard_chat', { workspaceId: 'lantern-book', threadId: response.threadId });
    const action = { type: 'illustrate', pageId, instructions: 'Use the attached image for the coat.' };
    transport.invoke.mockResolvedValueOnce({ ...response, actions: [action] });
    const attachments = [uploaded, approvedStyle];
    const onStarted = vi.fn(() => { attachments.length = 0; });
    await chat.send({ message: 'Draw the page with these images', attachments }, undefined, onStarted);
    expect(onStarted).toHaveBeenCalledOnce();
    expect(transport.invoke).toHaveBeenLastCalledWith('storyboard_chat', expect.objectContaining({
      threadId: undefined, attachments: [uploaded, approvedStyle],
      context: expect.objectContaining({ characters: expect.arrayContaining([{ id: character.id, name: character.name, description: character.description }]) }),
    }));
    expect(enqueue).toHaveBeenCalledExactlyOnceWith([{ ...action, review: true, attachments: [uploaded, approvedStyle] }], selection);
    transport.invoke.mockResolvedValueOnce(pageResponse(pageId, 'illustration'));
    await chat.send({ message: 'Refine with this reference.', attachments: [uploaded], pageFeedback: { mode: 'auto', stageIllustration } });
    expect(stageIllustration).toHaveBeenCalledExactlyOnceWith(revisedScene, pageId, [uploaded]);
  });

  it('applies model-selected uploaded and page style references with the returned description in one undo', async () => {
    const { chat, pageId, original, project, history, apply, prepareGeneration } = setup();
    const styleAction = { type: 'style', style: 'Red ink on smooth paper' };
    transport.invoke.mockResolvedValueOnce({
      ...response, target: { kind: 'style' }, actions: [styleAction],
      styleReferences: { attachmentFilenames: [uploaded], pageIds: [pageId] },
    }).mockResolvedValueOnce([uploaded, approvedStyle]);
    const message = 'Let the first painting and this example guide the rest of the book.';
    await chat.send({ message, attachments: [uploaded] });
    expect(transport.invoke.mock.calls[0][1]).toMatchObject({ message, target: undefined, attachments: [uploaded] });
    expect(transport.invoke).toHaveBeenLastCalledWith('storyboard_collect_style_references', {
      workspaceId: 'lantern-book', expectedLastModified: 'revision-0', language: 'en-US', attachmentFilenames: [uploaded], pageIds: [pageId],
    });
    expect(prepareGeneration).toHaveBeenCalledWith('lantern-book', 'revision-0');
    expect(project().storyboard?.references).toEqual(['style.png', uploaded, approvedStyle]);
    expect(project().storyboard?.style).toBe(styleAction.style);
    expect(project().visible_images).toEqual(original.visible_images);
    expect(apply).toHaveBeenCalledOnce();
    expect(history.undo()).toEqual(original);
  });

  it('draws a standalone style candidate and changes style resources only when adopted', async () => {
    const { getProps, pageId, project, original, history, apply, prepareGeneration } = setup();
    const description = 'Soft red ink outlines';
    const start = getProps();
    transport.invoke.mockResolvedValueOnce({ filename: styleImage }).mockResolvedValueOnce(approvedStyle);
    const candidate = await drawStudioStyleDesign(getProps, start.getProjectSnapshot()!, start.context(), {
      description, instructions: 'Draw a sample forest using these visual references.', proposedStyle: description,
      references: { attachmentFilenames: [uploaded], pageIds: [pageId] },
    }, selection, 'style-drawing', () => true);
    expect(candidate).toMatchObject({ filename: styleImage, description });
    expect(transport.invoke).toHaveBeenLastCalledWith('storyboard_generate_style_reference', {
      request: expect.objectContaining({ ...selection, style: direction, attachments: [uploaded], pageIds: [pageId], expectedLastModified: 'revision-0' }),
    });
    expect(prepareGeneration).toHaveBeenCalledWith('lantern-book', 'revision-0');
    expect(apply).not.toHaveBeenCalled();
    await expect(applyStudioStyleDesign(getProps, candidate!, () => true)).resolves.toBe(true);
    expect(project().storyboard?.style).toBe(description);
    expect(project().storyboard?.references).toEqual(['style.png', approvedStyle]);
    expect(project().visible_images).toEqual(original.visible_images);
    expect(apply).toHaveBeenCalledOnce();
    expect(history.undo()).toEqual(original);
  });

  it('routes whole-script polish in the shared conversation and commits the page text once', async () => {
    const { chat, pageId, otherPageId, project, original, apply, history } = setup();
    const action = { type: 'editScript', edits: [{ pageId, text: 'Mao discovered the glowing lantern.' }, { pageId: otherPageId, text: 'He returned home quietly.' }] };
    const target = { kind: 'script' } as const;
    transport.invoke.mockResolvedValueOnce({ ...response, target, actions: [action] });
    await chat.send({ message: 'Polish the script, keep all page breaks.', target });
    expect(transport.invoke).toHaveBeenLastCalledWith('storyboard_chat', expect.objectContaining({ target, ...selection }));
    expect(transport.invoke.mock.lastCall![1]).not.toHaveProperty('preview');
    expect(apply).toHaveBeenCalledExactlyOnceWith([action], 'revision-0');
    expect(project().storyboard).toEqual(original.storyboard);
    expect(project().visible_images).toEqual(original.visible_images);
    expect(history.undo()).toEqual(original);
  });

  it('commits cover copy, sparse page edits, and a role description together in the same undoable Auto batch', async () => {
    const { chat, pageId, otherPageId, project, original, apply, enqueue, history, getProps } = setup();
    const actions = [
      { type: 'editScript', edits: [{ pageId, text: 'The lantern glowed.' }], cover: 'A Light on the River', author: 'Lin' },
      { type: 'edit', pageId: otherPageId, text: 'Home was quiet.', scene: 'A quiet home at dusk', fontSize: 22, offsetX: 12, brightness: 8 },
      { type: 'editCharacter', characterId: character.id, description: 'Gray coat with blue buttons' },
    ];
    transport.invoke.mockResolvedValueOnce({ ...response, actions });
    await chat.send({ message: 'Apply these refinements.' });
    expect(apply).toHaveBeenCalledExactlyOnceWith(actions, 'revision-0');
    expect(parseStoryScript(project().languages!['en-US'].script)).toMatchObject({ author: 'Lin', pageText: new Map([
      [0, 'A Light on the River'], [1, 'The lantern glowed.'], [2, 'Home was quiet.'],
    ]) });
    expect(getProps().context().pages[2]).toMatchObject({ scene: 'A quiet home at dusk', textStyle: { fontSize: 22, offsetX: 12 },
      imageAdjustments: { adjustments: { brightness: 8 } } });
    expect(getStoryboard(project()).characters.find(card => card.id === character.id)?.description).toBe('Gray coat with blue buttons');
    expect(project().visible_images).toEqual(original.visible_images);
    expect(enqueue).not.toHaveBeenCalled();
    expect(history.undo()).toEqual(original);
  });

  it('accepts combined text and scene under a script pin and exact caption updates under a page pin', async () => {
    const { chat, pageId, otherPageId, apply, getProps } = setup();
    const script = { kind: 'script' } as const;
    const edit = { type: 'edit', pageId, text: 'The light returned.', scene: 'Lantern in the dawn' };
    transport.invoke.mockResolvedValueOnce({ ...response, target: script, actions: [edit] });
    await chat.send({ message: 'Apply the selected story changes.', target: script });
    expect(apply).toHaveBeenCalledExactlyOnceWith([edit], 'revision-0');
    expect(getProps().context().pages[1]).toMatchObject({ text: edit.text, scene: edit.scene });

    transport.invoke.mockResolvedValueOnce({ ...response, target: script, actions: [{ ...edit, fontSize: 24 }] });
    await expect(chat.send({ message: 'Do it in the script.', target: script })).resolves.toBeUndefined();
    expect(apply).toHaveBeenCalledOnce();

    const pin = { kind: 'page', id: otherPageId } as const;
    const captionEdit = { type: 'edit', pageId: otherPageId, text: 'Quietly, home.' };
    transport.invoke.mockResolvedValueOnce({ ...response, target: pin, actions: [captionEdit] });
    await chat.send({ message: 'Shorten this caption.', target: pin });
    expect(apply).toHaveBeenLastCalledWith([captionEdit], 'revision-1');
    transport.invoke.mockResolvedValueOnce({ ...response, target: { kind: 'page', id: pageId }, actions: [edit] });
    await expect(chat.send({ message: 'Change this page.', target: pin })).resolves.toBeUndefined();
    expect(apply).toHaveBeenCalledTimes(2);
  });

  it('applies all four suggested scene texts through the original Auto conversation without generating artwork', async () => {
    const { chat, pageId, project, original, history, apply, enqueue, stageIllustration } = setup(true, false, 4);
    const ids = getStoryboard(original).page_ids.slice(1);
    const newScenes = ['晨光下的小灯。', '林径上的灯影。', '走近房屋。', '温暖的房间。'];
    const action = { type: 'editScenes' as const, edits: ids.map((id, index) => ({ pageId: id, scene: newScenes[index] })) };
    transport.invoke.mockResolvedValueOnce({ ...response, reply: newScenes.map((text, index) => `第 ${index + 1} 页：${text}`).join('\n') });
    await chat.send({ message: '先列出简化后的前四页分镜文字。' });
    expect(apply).not.toHaveBeenCalled();
    transport.invoke.mockResolvedValueOnce({ ...response, target: { kind: 'script' }, actions: [action], reply: '已应用前四页分镜。' });
    const message = '你能帮我应用到分镜的内容里去吗？';
    await chat.send({ message });
    expect(transport.invoke.mock.calls[1][1]).toMatchObject({ message, threadId: response.threadId, target: undefined,
      context: { selectedPageId: pageId } });
    expect(apply).toHaveBeenCalledExactlyOnceWith([action], 'revision-0');
    const scenes = Object.fromEntries(action.edits.map(({ pageId: id, scene: text }) => [id, text]));
    expect(project()).toEqual({ ...original, last_modified: 'revision-1', storyboard: { ...original.storyboard!,
      scenes: { ...original.storyboard!.scenes, ...scenes } } });
    expect(enqueue).not.toHaveBeenCalled();
    expect(stageIllustration).not.toHaveBeenCalled();
    expect(history.undo()).toEqual(original);
  });

  it('keeps the captured revision guard for a whole scene-edit batch and accepts a pinned script single-page scene edit', async () => {
    const { chat, pageId, otherPageId, project, updateProject, apply, enqueue } = setup();
    const script = { kind: 'script' } as const;
    const action = { type: 'editScenes' as const, edits: [{ pageId, scene: 'Dawn.' }, { pageId: otherPageId, scene: 'Dusk.' }] };
    transport.invoke.mockImplementationOnce(async () => {
      updateProject(state => ({ ...state, last_modified: 'changed-revision' }));
      return { ...response, target: script, actions: [action] };
    });
    await expect(chat.send({ message: '就是简化分镜文本。', target: script })).resolves.toBeUndefined();
    expect(apply).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
    expect(project().storyboard!.scenes[pageId]).toBe(scene);

    const single = { ...action, edits: [action.edits[1]] };
    transport.invoke.mockResolvedValueOnce({ ...response, target: script, actions: [single] });
    await chat.send({ message: '只应用其中一处。', target: script });
    expect(apply).toHaveBeenCalledExactlyOnceWith([single], 'changed-revision');
    expect(project().storyboard!.scenes[otherPageId]).toBe('Dusk.');
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('obeys typed navigation and a later caption-plus-illustration plan in a single Auto thread', async () => {
    const { chat, pageId, otherPageId, getProps, project, apply, enqueue } = setup();
    const target = { kind: 'page', id: otherPageId } as const;
    const selectPage = { type: 'select', pageId: otherPageId };
    const navigation = 'Go where the lantern’s journey ends.';
    transport.invoke.mockResolvedValueOnce({ ...response, target, revealTarget: target, actions: [selectPage], reply: 'The rain from earlier should be visible.' });
    await expect(chat.send({ message: navigation, illustrationUserInput: { explicitUserInstructions: navigation } }))
      .resolves.toMatchObject({ revealTarget: target });
    expect(transport.invoke.mock.calls[0][1]).toMatchObject({ context: { selectedPageId: pageId }, target: undefined });
    expect(getProps().context().selectedPageId).toBe(otherPageId);

    const edit = { type: 'edit', pageId: otherPageId, text: 'Home was quiet.', scene: revisedScene };
    const draw = { type: 'illustrate', pageId: otherPageId, instructions: 'Draw the revised scene.' };
    const explicitUserInstructions = '  让余晖沉下来，末尾轻一些。\n不要改烛台 🪶。   ';
    transport.invoke.mockResolvedValueOnce({ ...response, target, actions: [edit, draw] });
    await chat.send({ message: explicitUserInstructions.trim(), illustrationUserInput: { explicitUserInstructions } });
    expect(transport.invoke.mock.calls[1][1]).toMatchObject({ threadId: response.threadId, target: undefined,
      context: { selectedPageId: otherPageId } });
    expect(apply.mock.calls[1][0]).toEqual([{ type: 'edit', pageId: otherPageId, text: 'Home was quiet.' }]);
    expect(project().storyboard?.scenes[otherPageId]).toBe('Path through the woods');
    expect(enqueue).toHaveBeenCalledExactlyOnceWith([{ ...draw, review: true, proposedScene: revisedScene, explicitUserInstructions }], selection);
  });

  it('changes the pinned cover author and then both front matter fields through the same conversation', async () => {
    const { chat, original, project, apply, history, stageIllustration, enqueue } = setup();
    const target = { kind: 'page', id: original.storyboard!.page_ids[0] } as const;
    const authorEdit = { type: 'editScript', edits: [], author: 'Lin' };
    transport.invoke.mockResolvedValueOnce({ ...response, target, actions: [authorEdit] });
    await chat.send({ message: '把作者署名改成 Lin', target, pageFeedback: { mode: 'auto', stageIllustration } });
    const afterAuthor = project();
    expect(parseStoryScript(afterAuthor.languages!['en-US'].script)).toMatchObject({
      author: 'Lin', pageText: parseStoryScript(original.languages!['en-US'].script).pageText,
    });
    expect(apply).toHaveBeenCalledExactlyOnceWith([authorEdit], 'revision-0');
    const both = { type: 'editScript', edits: [], cover: 'The River Light', author: 'Mica' };
    transport.invoke.mockResolvedValueOnce({ ...response, target: { kind: 'script' }, actions: [both] });
    await chat.send({ message: '把书名和作者改为 The River Light 和 Mica' });
    expect(transport.invoke).toHaveBeenLastCalledWith('storyboard_chat', expect.objectContaining({
      threadId: response.threadId, context: expect.objectContaining({ author: 'Lin', coverText: 'Lantern' }),
    }));
    expect(parseStoryScript(project().languages!['en-US'].script)).toMatchObject({ author: 'Mica', pageText: new Map([
      [0, 'The River Light'], [1, caption], [2, 'He went home.'],
    ]) });
    expect(project().storyboard).toEqual(original.storyboard);
    expect(project().visible_images).toEqual(original.visible_images);
    expect(project().languages!['en-US'].publication_metadata).toEqual(original.languages!['en-US'].publication_metadata);
    expect(stageIllustration).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
    expect(history.undo()).toEqual(afterAuthor);
    expect(history.undo()).toEqual(original);
  });
});


describe('Shared Codex and Antigravity conversation', () => {
  const agy: StudioModelSelection = { provider: 'agy', model: 'gemini-4-neon-xhigh', effort: 'xhigh' };

  it('routes an explicit script polish through AGY, then continues with the chosen Codex model on the same thread', async () => {
    const { chat, pageId, original, project, apply, chooseModel, enqueue } = setup();
    transport.invoke.mockResolvedValueOnce({ ...response, reply: 'The current script reads well.' });
    await chat.send({ message: 'Read the story.' });
    const target = { kind: 'script' } as const;
    const edit = { type: 'editScript', edits: [{ pageId, text: 'A glowing lantern appeared.' }] };
    chooseModel(polishDraftSelection(agy.model, true)!);
    transport.invoke.mockResolvedValueOnce({ ...response, target, reply: 'Polished.', actions: [edit] });
    await chat.send({ message: 'Polish the script, preserving page tags.', target });
    expect(transport.invoke.mock.calls[1]).toEqual(['storyboard_chat', expect.objectContaining({
      ...agy, threadId: response.threadId, target,
    })]);
    expect(apply).toHaveBeenCalledExactlyOnceWith([edit], 'revision-0');
    expect(project().visible_images).toEqual(original.visible_images);
    expect(enqueue).not.toHaveBeenCalled();
    chooseModel(selection);
    transport.invoke.mockResolvedValueOnce({ ...response, reply: 'I see the new caption.' });
    await chat.send({ message: 'Review the revised caption.' });
    expect(transport.invoke.mock.calls[2][1]).toMatchObject({ ...selection, threadId: response.threadId,
      executionReceipt: { status: 'applied', changed: true } });
    expect(transport.invoke.mock.calls[2][1]).not.toHaveProperty('provider');
    transport.invoke.mockResolvedValueOnce(undefined);
    expect(chat.newConversation()).toBe(true);
    expect(transport.invoke).toHaveBeenLastCalledWith('close_storyboard_chat', { workspaceId: 'lantern-book', threadId: response.threadId });
    chooseModel(agy);
    transport.invoke.mockResolvedValueOnce({ ...response, threadId: 'new-thread' });
    await chat.send({ message: 'Start another conversation.' });
    expect(transport.invoke.mock.lastCall![1]).toMatchObject({ ...agy, threadId: undefined });
  });

  it('keeps the original AGY model and Codex drawing model when a clarification crosses a picker change', async () => {
    const { chat, pageId, chooseModel, chooseImageModel, enqueue } = setup(false);
    const answer = { kind: 'answer' as const, label: 'Yes', answer: 'Draw it now.', target: null };
    chooseModel(agy);
    transport.invoke.mockResolvedValueOnce({ ...response, clarification: { question: 'Shall I draw it?', options: [answer, {
      kind: 'answer', label: 'No', answer: 'Keep the current scene.', target: null,
    }] } });
    const explicitUserInstructions = '  Plan the illustration.  ';
    await chat.send({ message: explicitUserInstructions.trim(), illustrationUserInput: { explicitUserInstructions } });
    const turn = questionHandle();
    chooseModel({ model: 'gpt-6.2-sol', effort: 'low' });
    chooseImageModel({ model: 'gpt-6.2-sol', effort: 'low' });
    const draw = { type: 'illustrate', pageId, instructions: 'Draw the lantern.' };
    transport.invoke.mockResolvedValueOnce({ ...response, actions: [draw] });
    await chat.answerClarification(turn, { kind: 'answer', option: answer });
    expect(transport.invoke.mock.calls[1][1]).toMatchObject({ ...agy, threadId: response.threadId, message: answer.answer });
    expect(enqueue).toHaveBeenCalledExactlyOnceWith([{ ...draw, review: true, explicitUserInstructions }], selection);
  });

  it('retries an AGY turn with its original model and queues the original Codex drawing selection', async () => {
    const { chat, pageId, chooseModel, chooseImageModel, setAgyAvailable, enqueue } = setup(false);
    chooseModel(agy);
    const intent = { message: 'Draw the lantern.' };
    transport.invoke.mockRejectedValueOnce('AGY_REQUEST_FAILED');
    await chat.send(intent);
    const failed = questionHandle({ status: 'failed', intent, selection: agy, imageSelection: selection });
    chooseModel(selection);
    chooseImageModel({ model: selection.model, effort: 'low' });
    setAgyAvailable(false);
    await chat.send(intent, failed);
    expect(transport.invoke).toHaveBeenCalledTimes(1);
    setAgyAvailable(true);
    const draw = { type: 'illustrate', pageId, instructions: 'Draw the lantern.' };
    transport.invoke.mockResolvedValueOnce({ ...response, actions: [draw] });
    await chat.send(intent, failed);
    expect(transport.invoke.mock.calls[1][1]).toMatchObject(agy);
    expect(enqueue).toHaveBeenCalledExactlyOnceWith([{ ...draw, review: true }], selection);
  });

  it('uses Codex for AGY-planned character and style images and does not dispatch an AGY-only illustration', async () => {
    const { chat, pageId, chooseModel, chooseImageModel, enqueue } = setup(false);
    chooseModel(agy);
    transport.invoke.mockResolvedValueOnce({ ...response, characterDesign: {
      name: 'Mica', description: 'Silver hood', existingCharacterId: null, instructions: 'Standalone three-view', layout: 'front-side-back',
    } }).mockResolvedValueOnce({ filename: roleImage });
    await expect(chat.send({ message: 'Plan a new character.' })).resolves.toMatchObject({ destination: 'characters' });
    expect(transport.invoke.mock.calls[1]).toEqual(['storyboard_generate_character_reference', { request: expect.objectContaining(selection) }]);
    expect(transport.invoke.mock.calls[1][1].request).not.toHaveProperty('provider');
    transport.invoke.mockResolvedValueOnce({ ...response, target: { kind: 'style' }, styleDesign: {
      description: 'Soft ink', instructions: 'A standalone style sample', proposedStyle: 'Soft ink', references: { attachmentFilenames: [], pageIds: [] },
    } }).mockResolvedValueOnce({ filename: styleImage });
    await expect(chat.send({ message: 'Plan a style reference.' })).resolves.toMatchObject({ destination: 'style' });
    expect(transport.invoke.mock.calls[3]).toEqual(['storyboard_generate_style_reference', { request: expect.objectContaining(selection) }]);
    expect(transport.invoke.mock.calls[3][1].request).not.toHaveProperty('provider');
    chooseImageModel({ model: '' });
    transport.invoke.mockResolvedValueOnce({ ...response, actions: [{ type: 'illustrate', pageId, instructions: 'Draw it.' }] });
    await chat.send({ message: 'Draw the page.' });
    expect(transport.invoke).toHaveBeenCalledTimes(5);
    expect(enqueue).not.toHaveBeenCalled();
  });
});
