import { createWorkspaceAssets } from '../../project/instance';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { clearPageArtwork, insertBlankPage, movePage, setStoryPageBlank } from '../../editor/pageCollection';
import { createProjectLanguage } from '../../project/languages';
import type { ProjectState } from '../../project/model';
import { applyPageRegionEdits, getPageComposition } from '../../project/pageComposition';
import type { StudioDockProps } from '../../storyboard/contract';
import { applyStudioBatch } from '../../storyboard/operations';
import { buildStudioContext } from '../../storyboard/preview';
import { getStudioImageRegion } from '../../storyboard/contract';
import { useIllustrationQueue } from './useIllustrationQueue';

// Drive the real hook's callbacks and effects in a deterministic order, without a DOM.
const hooks = vi.hoisted(() => {
  const slots: unknown[] = [];
  let cursor = 0;
  let effects: (() => void)[] = [];
  const changed = (previous: readonly unknown[] | undefined, next: readonly unknown[]) =>
    !previous || previous.length !== next.length || next.some((value, i) => value !== previous[i]);
  type EffectSlot = { dependencies: readonly unknown[]; dispose?: () => void };
  const mountedEffects: EffectSlot[] = [];
  return {
    begin: () => { cursor = 0; effects = []; },
    flush: () => { const pending = effects; effects = []; pending.forEach(effect => effect()); },
    reset: () => { mountedEffects.forEach(slot => slot.dispose?.()); mountedEffects.length = 0; slots.length = 0; },
    useState<T>(initial: T) {
      const index = cursor++;
      if (!slots[index]) slots[index] = { value: initial };
      const slot = slots[index] as { value: T };
      return [slot.value, (next: T | ((previous: T) => T)) => {
        slot.value = typeof next === 'function' ? (next as (previous: T) => T)(slot.value) : next;
      }] as const;
    },
    useRef<T>(initial: T) {
      const index = cursor++;
      if (!slots[index]) slots[index] = { current: initial };
      return slots[index] as { current: T };
    },
    useCallback<T>(callback: T, dependencies: readonly unknown[]) {
      const index = cursor++;
      const previous = slots[index] as { callback: T; dependencies: readonly unknown[] } | undefined;
      if (!previous || changed(previous.dependencies, dependencies)) slots[index] = { callback, dependencies };
      return (slots[index] as { callback: T }).callback;
    },
    useEffect(effect: () => (() => void) | void, dependencies: readonly unknown[]) {
      const index = cursor++;
      const previous = slots[index] as EffectSlot | undefined;
      if (previous && !changed(previous.dependencies, dependencies)) return;
      const slot = previous ?? { dependencies };
      slot.dependencies = dependencies;
      if (!previous) mountedEffects.push(slot);
      slots[index] = slot;
      effects.push(() => { slot.dispose?.(); slot.dispose = effect() || undefined; });
    },
  };
});
const transport = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('react', async importOriginal => ({
  ...await importOriginal<typeof import('react')>(), useState: hooks.useState, useRef: hooks.useRef,
  useCallback: hooks.useCallback, useEffect: hooks.useEffect,
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: transport.invoke }));
vi.mock('../../i18n', () => ({ localizeAppError: String }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

const workspaceId = 'queue-recovery';
const selection = { model: 'ink', effort: 'high' };
const originalScene = 'A lantern on the river.';
const candidateA = `codex-${'a'.repeat(64)}.png`;
const candidateB = `codex-${'b'.repeat(64)}.png`;
const candidateC = `codex-${'d'.repeat(64)}.png`;
const attached = `style-ref-${'c'.repeat(64)}.png`;

function setup(artwork = true, scene = originalScene, text = 'A small light.') {
  let project = applyStudioBatch({
    project_name: 'Lantern', last_modified: 'revision-0', canvas_width: 640, canvas_height: 480,
    visible_images: [], trashed_images: [], default_language: 'en-US',
    languages: { 'en-US': createProjectLanguage('en-US') },
  }, 'en-US', [{ type: 'paginate', cover: 'Lantern', author: '', title: null, pages: [
    { text, scene }, { text: 'The path home.', scene: 'A winding path.' },
  ] }]).state;
  const [, pageId, otherPageId] = project.storyboard!.page_ids;
  if (artwork) project = applyStudioBatch(project, 'en-US', [{ type: 'artwork', pageId, filename: 'approved.png' }]).state;
  let revision = 0;
  let language = 'en-US';
  let selectedModel = selection;
  const snapshot = () => ({ workspace_id: workspaceId, state: project });
  const context = () => buildStudioContext(snapshot(), language, pageId);
  const update = (patch: Partial<ProjectState>) => {
    project = { ...project, ...patch, last_modified: `revision-${++revision}` };
  };
  const apply = vi.fn<StudioDockProps['apply']>((actions, expected) => {
    expect(expected).toBe(project.last_modified);
    update(applyStudioBatch(project, language, actions).state);
  });
  const prepareGeneration = vi.fn<StudioDockProps['prepareGeneration']>(async (workspace, expected) => {
    expect(workspace).toBe(workspaceId);
    expect(expected).toBe(project.last_modified);
    return { workspaceId };
  });
  const getProps = (): StudioDockProps => ({
    workspaceId, assets: createWorkspaceAssets('http://127.0.0.1:18642', workspaceId), language, enabled: true,
    available: true, project, getProjectSnapshot: snapshot, context, apply, prepareGeneration,
    selectedIndex: project.storyboard!.page_ids.indexOf(pageId), panelActive: true, focusRequest: 0, openManuscriptRequest: 0,
    onActivityChange: vi.fn(), models: { selection: selectedModel, codexSelection: selectedModel, catalog: [],
      codex: { rows: [], loading: false, error: null, runtimeRevision: 0 }, agy: { rows: [], loading: false, error: null, runtimeRevision: 0 },
      agyEnabled: false, codexAvailable: true, canUse: () => true, setModel: vi.fn(), setEffort: vi.fn(), retry: vi.fn() },
    onSettings: vi.fn(), onImportImages: vi.fn(), selectPage: vi.fn(), preview: vi.fn(), extractCharacterReferences: vi.fn(),
    undo: vi.fn(), canUndo: false, registerStudioTools: vi.fn(),
  });
  function QueueSession() {
    return useIllustrationQueue(getProps, selectedModel, true, { project, context: context() });
  }
  const render = () => {
    hooks.begin();
    const result = QueueSession();
    hooks.flush();
    return result;
  };
  return { render, pageId, otherPageId, getProject: () => project, context, update, apply, prepareGeneration,
    chooseModel: (next: typeof selection) => { selectedModel = next; },
    switchLanguage: (next: string) => { language = next; } };
}

async function waitForJob(render: () => ReturnType<typeof useIllustrationQueue>, predicate: (queue: ReturnType<typeof useIllustrationQueue>) => boolean) {
  let queue = render();
  await vi.waitFor(() => {
    queue = render();
    expect(predicate(queue)).toBe(true);
  });
  return queue;
}

afterEach(() => {
  hooks.reset();
  transport.invoke.mockReset();
});

describe('illustration queue recovery from a changed current page', () => {
  it('queues, refines and adopts independent regions without invalidating the sibling candidate', async () => {
    const { render, pageId, context, getProject, apply } = setup();
    apply([{ type: 'layout', pageId, preset: 'columns' }, { type: 'regions', pageId, edits: [
      { id: 'image-1', kind: 'image', action: 'update', scene: 'A blue lantern.' },
      { id: 'image-2', kind: 'image', action: 'update', scene: 'A silver moon.' },
      { id: 'text-2', kind: 'text', action: 'update', text: 'The second scene.' },
    ] }], context().lastModified);
    const firstRegion = getStudioImageRegion(context(), pageId, 'image-1')!;
    const secondRegion = getStudioImageRegion(context(), pageId, 'image-2')!;
    transport.invoke.mockResolvedValueOnce({ filename: candidateA }).mockResolvedValueOnce({ filename: candidateB });
    const prepared = render().prepareRequests([
      { type: 'illustrate', pageId, regionId: firstRegion.id, instructions: 'Change the lantern', scene: 'A new lantern.', review: true },
      { type: 'illustrate', pageId, regionId: secondRegion.id, instructions: 'Paint the moon', scene: 'A bright moon.', review: true },
    ], selection);
    expect(prepared?.()).toBe(2);
    const completed = await waitForJob(render, live => live.jobs.filter(job => job.status === 'review').length === 2);
    expect(transport.invoke.mock.calls.slice(0, 2)).toEqual([
      ['storyboard_illustrate', expect.objectContaining({ pageId, sourceImage: 'approved.png',
        regionTarget: { pageId, regionId: 'image-1', source: 'approved.png', rect: firstRegion.rect, scene: 'A blue lantern.' },
        width: Math.round(640 * firstRegion.rect.width), height: Math.round(480 * firstRegion.rect.height) })],
      ['storyboard_illustrate', expect.objectContaining({ pageId, sourceImage: undefined,
        regionTarget: { pageId, regionId: 'image-2', source: undefined, rect: secondRegion.rect, scene: 'A silver moon.' },
        references: expect.arrayContaining(['approved.png']),
        width: Math.round(640 * secondRegion.rect.width), height: Math.round(480 * secondRegion.rect.height) })],
    ]);
    const first = completed.jobs.find(job => job.region?.id === 'image-1')!;
    const second = completed.jobs.find(job => job.region?.id === 'image-2')!;
    transport.invoke.mockResolvedValueOnce(candidateA);
    await completed.accept(first);
    const afterFirst = render();
    expect(afterFirst.getReviewCandidate(pageId, second.id, second.region!.id)?.candidate).toBe(candidateB);
    expect(getPageComposition(getProject(), pageId)?.image_regions).toMatchObject([
      { id: 'image-1', source: candidateA, scene: 'A new lantern.' },
      { id: 'image-2', scene: 'A silver moon.' },
    ]);

    transport.invoke.mockResolvedValueOnce({ filename: candidateC, scene: 'A pale crescent.' });
    expect(afterFirst.refine(pageId, 'Make it a crescent.', second, 'A pale crescent.', undefined, { regionId: 'image-2' })).toBe(true);
    const refined = await waitForJob(render, live => live.jobs.some(job => job.candidate === candidateC));
    expect(transport.invoke.mock.lastCall).toEqual(['storyboard_refine_page', { request: expect.objectContaining({
      pageId, regionTarget: expect.objectContaining({ regionId: 'image-2', source: undefined, scene: 'A silver moon.' }),
      sourceImage: undefined, candidateImage: candidateB, scene: 'A bright moon.', preparedScene: 'A pale crescent.',
    }) }]);
    transport.invoke.mockResolvedValueOnce(candidateC);
    await refined.accept(refined.jobs.find(job => job.candidate === candidateC)!);
    expect(getPageComposition(getProject(), pageId)?.image_regions).toMatchObject([
      { id: 'image-1', source: candidateA, scene: 'A new lantern.' },
      { id: 'image-2', source: candidateC, scene: 'A pale crescent.' },
    ]);
    expect(context().pages.find(page => page.id === pageId)?.regions?.find(region => region.id === 'text-2'))
      .toMatchObject({ text: 'The second scene.' });
  });

  it('retains a candidate after region movement or other text edits, then rebases after a changed aspect and refuses a removed region', async () => {
    const { render, pageId, context, getProject, apply } = setup();
    apply([{ type: 'layout', pageId, preset: 'columns' }], context().lastModified);
    const regionId = 'image-1';
    transport.invoke.mockResolvedValueOnce({ filename: candidateA, scene: originalScene });
    expect(render().refine(pageId, '', undefined, undefined, undefined, { regionId })).toBe(true);
    const review = await waitForJob(render, live => live.jobs.some(job => job.status === 'review'));
    const base = review.jobs[0];
    apply([{ type: 'regions', pageId, edits: [
      { id: regionId, kind: 'image', action: 'update', rect: { x: 0.01 } },
      { id: 'text-2', kind: 'text', action: 'update', text: 'Revised separate caption.' },
    ] }], context().lastModified);
    expect(render().getReviewCandidate(pageId, base.id, regionId)).toBeDefined();
    apply([{ type: 'regions', pageId, edits: [
      { id: regionId, kind: 'image', action: 'update', rect: { width: 0.4 } },
    ] }], context().lastModified);
    const stale = render();
    expect(stale.jobs[0].stale).toBe(true);
    expect(stale.getReviewCandidate(pageId, base.id, regionId)).toBeUndefined();
    transport.invoke.mockResolvedValueOnce({ filename: candidateB, scene: originalScene });
    stale.retry(stale.jobs[0]);
    const recovered = await waitForJob(render, live => live.jobs.some(job => job.candidate === candidateB));
    expect(recovered.jobs.find(job => job.candidate === candidateB)?.region?.id).toBe(regionId);
    expect(transport.invoke.mock.lastCall?.[1].request.width).toBe(256);
    apply([{ type: 'regions', pageId, edits: [{ id: regionId, kind: 'image', action: 'remove' }] }], context().lastModified);
    const removed = render();
    const obsolete = removed.jobs.find(job => job.candidate === candidateB)!;
    expect(obsolete.stale).toBe(true);
    await removed.accept(obsolete);
    removed.retry(obsolete);
    expect(transport.invoke).toHaveBeenCalledTimes(2);
    expect(getPageComposition(getProject(), pageId)?.image_regions.map(region => region.id)).toEqual(['image-2']);
  });
  it('fails an invalid queued target individually, completes the next page, and retries the original ID using its moved page context', async () => {
    const { render, pageId, otherPageId, getProject, context, update, apply } = setup();
    transport.invoke.mockResolvedValueOnce({ filename: candidateA }).mockResolvedValueOnce({ filename: candidateB });
    const queue = render();
    expect(queue.enqueue([
      { type: 'illustrate', pageId, instructions: 'Keep the light blue', proposedScene: 'Old proposed scene', attachments: [attached], review: true },
      { type: 'illustrate', pageId: otherPageId, instructions: 'Draw the path', review: true },
    ], selection)).toBe(2);
    const inserted = insertBlankPage(getProject(), 1, 'before');
    update(inserted.updates);
    update(movePage(getProject(), getProject().storyboard!.page_ids.indexOf(pageId), getProject().visible_images.length - 1));
    apply([{ type: 'edit', pageId, text: 'Current caption', scene: 'Current direction' }], context().lastModified);
    apply.mockClear();

    const failed = await waitForJob(render, live => live.jobs.some(job => job.page.id === otherPageId && job.status === 'review'));
    expect(failed.paused).toBe(false);
    const request = failed.jobs.find(job => job.page.id === pageId)!;
    expect(request.status).toBe('failed');
    expect(transport.invoke).toHaveBeenCalledTimes(1);
    failed.retry(request);
    const completed = await waitForJob(render, live => live.jobs.some(job => job.id === request.id && job.status === 'review'));
    expect(completed.paused).toBe(false);
    expect(completed.jobs.find(job => job.id === request.id)?.page.index).toBe(context().pages.find(page => page.id === pageId)?.index);
    expect(transport.invoke.mock.calls[1]).toEqual(['storyboard_illustrate', expect.objectContaining({
      sourceImage: 'approved.png', attachments: [attached],
      instructions: expect.stringContaining('Current direction'),
    })]);
    expect(transport.invoke.mock.calls[1][1].instructions).toContain('Current caption');
    expect(transport.invoke.mock.calls[1][1].instructions).toContain('Keep the light blue');
    expect(transport.invoke.mock.calls[1][1].instructions).not.toContain('Old proposed scene');
    expect(apply).not.toHaveBeenCalled();
  });

  it('retries an expired candidate refinement after a service failure, preserving feedback and attachments and resuming the queue', async () => {
    const { render, pageId, context, apply } = setup();
    transport.invoke.mockResolvedValueOnce({ filename: candidateA, scene: originalScene });
    expect(render().refine(pageId, '')).toBe(true);
    const first = await waitForJob(render, live => live.jobs.some(job => job.status === 'review'));
    const base = first.jobs[0];
    transport.invoke.mockRejectedValueOnce('CODEX_MODEL_INVALID');
    expect(first.refine(pageId, 'Make the lantern blue', base, 'Previously planned scene', [attached])).toBe(true);
    const failed = await waitForJob(render, live => live.jobs.some(job => job.status === 'failed'));
    expect(failed.paused).toBe(true);
    expect(failed.pausedForService).toBe(true);
    const request = failed.jobs.find(job => job.status === 'failed')!;
    expect(transport.invoke.mock.calls[1][1]).toMatchObject({ request: { candidateImage: candidateA } });

    apply([{ type: 'artwork', pageId, filename: 'new-approval.png' }, { type: 'edit', pageId, scene: 'Now by the sea' }], context().lastModified);
    apply.mockClear();
    const stale = render();
    expect(stale.getReviewCandidate(pageId, base.id)).toBeUndefined();
    transport.invoke.mockResolvedValueOnce({ filename: candidateB, scene: 'Blue lantern by the sea' });
    stale.retry(request);
    const completed = await waitForJob(render, live => live.jobs.some(job => job.id === request.id && job.status === 'review'));
    expect(completed.paused).toBe(false);
    expect(completed.pausedForService).toBe(false);
    expect(transport.invoke.mock.calls[2]).toEqual(['storyboard_refine_page', { request: expect.objectContaining({
      sourceImage: 'new-approval.png', candidateImage: undefined, attachments: [attached],
      feedback: 'Make the lantern blue', scene: 'Now by the sea',
    }) }]);
    expect(transport.invoke.mock.calls[2][1].request).not.toHaveProperty('preparedScene');
    expect(completed.getPendingJobs().map(job => job.id)).toEqual([request.id]);
    expect(apply).not.toHaveBeenCalled();
  });

  it('makes an in-flight draft candidate stale after conversion to a plain blank even with the same empty text and scene', async () => {
    const { render, pageId, getProject, context, update, apply } = setup(false, '', '');
    let resolveDrawing!: (value: { filename: string; scene: string }) => void;
    transport.invoke.mockImplementationOnce(() => new Promise(resolve => { resolveDrawing = resolve; }));
    expect(render().refine(pageId, 'Paint a forest', undefined, undefined, [attached])).toBe(true);
    await waitForJob(render, live => live.jobs.some(job => job.status === 'drawing') && transport.invoke.mock.calls.length === 1);
    const index = getProject().storyboard!.page_ids.indexOf(pageId);
    update(setStoryPageBlank(getProject(), index));
    expect(context().pages[index]).toMatchObject({ id: pageId, text: '', scene: '', hasImage: false });
    resolveDrawing({ filename: candidateA, scene: 'Forest' });

    const stale = await waitForJob(render, live => live.jobs.some(job => job.stale));
    const expired = stale.jobs.find(job => job.stale)!;
    expect(stale.paused).toBe(false);
    expect(stale.getPendingJobs()).toEqual([]);
    expect(stale.getReviewCandidate(pageId, expired.id)).toBeUndefined();
    expect(stale.prepareRequests([{ type: 'illustrate', pageId, instructions: 'A new forest', review: true }], selection)).toBeTypeOf('function');
    await stale.accept(expired);
    expect(transport.invoke).toHaveBeenCalledTimes(1);

    transport.invoke.mockResolvedValueOnce({ filename: candidateB, scene: 'Forest from blank' });
    stale.retry(expired);
    const refreshed = await waitForJob(render, live => live.jobs.some(job => job.id !== expired.id && job.status === 'review'));
    const current = refreshed.jobs.find(job => job.status === 'review')!;
    expect(current.id).not.toBe(expired.id);
    expect(current.pageSource).toBe(getProject().visible_images[index]);
    expect(current.pageSource).toMatch(/^blank:\/\/empty-/);
    expect(transport.invoke.mock.calls[1][1]).toMatchObject({ request: {
      sourceImage: undefined, candidateImage: undefined, scene: '', feedback: 'Paint a forest', attachments: [attached],
    } });
    expect(refreshed.getReviewCandidate(pageId, expired.id)).toBeUndefined();
    transport.invoke.mockResolvedValueOnce(candidateB);
    await refreshed.accept(current);
    expect(apply).toHaveBeenCalledExactlyOnceWith([{ type: 'edit', pageId, scene: 'Forest from blank' },
      { type: 'artwork', pageId, filename: candidateB }], expect.any(String));
    expect(getProject().visible_images[index]).toBe(candidateB);
  });

  it.each(['page', 'region'] as const)('never adopts an in-flight old %s candidate after its artwork is cleared', async target => {
    const { render, pageId, getProject, context, update, apply } = setup();
    const regionId = target === 'region' ? 'image-1' : undefined;
    if (regionId) apply([{ type: 'layout', pageId, preset: 'columns' }], context().lastModified);
    let resolveDrawing!: (value: { filename: string }) => void;
    transport.invoke.mockImplementationOnce(() => new Promise(resolve => { resolveDrawing = resolve; }));
    const request = { type: 'illustrate' as const, pageId, ...(regionId && { regionId }), instructions: 'Refine the old artwork', review: true };
    expect(render().prepareRequests([request], selection)?.()).toBe(1);
    await waitForJob(render, live => live.jobs.some(job => job.status === 'drawing') && transport.invoke.mock.calls.length === 1);
    const index = getProject().storyboard!.page_ids.indexOf(pageId);
    update(regionId ? applyPageRegionEdits(getProject(), pageId, 'en-US', [{ id: regionId, kind: 'image', action: 'update', clear_artwork: true }])
      : clearPageArtwork(getProject(), index));
    resolveDrawing({ filename: candidateA });
    const stale = await waitForJob(render, live => live.jobs.some(job => job.stale));
    const old = stale.jobs.find(job => job.stale)!;
    expect(stale.getReviewCandidate(pageId, old.id, regionId)).toBeUndefined();
    expect(stale.getPendingJobs()).toEqual([]);
    await stale.accept(old);
    expect(transport.invoke).toHaveBeenCalledTimes(1);
    expect(getProject().visible_images[index]).toMatch(/^blank:\/\/story-/);
    if (regionId) expect(getPageComposition(getProject(), pageId)?.image_regions[0].source).toBeUndefined();
    expect(stale.prepareRequests([{ ...request, instructions: 'Draw fresh artwork', review: false }], selection)).toBeTypeOf('function');
  });

  it('retains the originally queued Codex model when the picker changes before a retry', async () => {
    const { render, pageId, chooseModel } = setup();
    transport.invoke.mockRejectedValueOnce('CODEX_TIMEOUT');
    expect(render().refine(pageId, 'Repaint the lantern.')).toBe(true);
    const failed = await waitForJob(render, live => live.jobs.some(job => job.status === 'failed'));
    const original = failed.jobs[0];
    chooseModel({ model: 'another-codex-model', effort: 'max' });
    transport.invoke.mockResolvedValueOnce({ filename: candidateA, scene: originalScene });
    render().retry(original);
    await waitForJob(render, live => live.jobs.some(job => job.status === 'review'));
    expect(transport.invoke.mock.calls[1]).toEqual(['storyboard_refine_page', { request: expect.objectContaining(selection) }]);
    expect(transport.invoke.mock.calls[1][1].request).not.toHaveProperty('provider');
  });

  it('does not reroute an unavailable language and permits dismissing its request', async () => {
    const { render, pageId, switchLanguage } = setup();
    expect(render().refine(pageId, 'A blue lantern')).toBe(true);
    switchLanguage('zh-CN');
    const failed = await waitForJob(render, live => live.jobs.some(job => job.status === 'failed'));
    const job = failed.jobs[0];
    expect(job.error).toBe('studio.illustrationRetryLanguage');
    failed.retry(job);
    expect(render().jobs[0].status).toBe('failed');
    expect(transport.invoke).not.toHaveBeenCalled();
    failed.dismiss(job);
    expect(render().jobs).toEqual([]);
  });
});
