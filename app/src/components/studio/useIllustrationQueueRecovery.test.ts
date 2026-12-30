import { createWorkspaceAssets } from '../../project/instance';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearPageArtwork, deletePage, insertBlankPage, insertStoryPage, movePage, setStoryPageBlank } from '../../editor/pageCollection';
import { createProjectLanguage } from '../../project/languages';
import { applyArtworkTransfer } from '../../project/artworkTransfer';
import { dispatchExternalProjectUpdate } from '../../project/externalUpdates';
import { migrateProjectState } from '../../project/migrate';
import type { ProjectState } from '../../project/model';
import { applyPageRegionEdits, getPageComposition } from '../../project/pageComposition';
import type { StudioDockProps } from '../../storyboard/contract';
import { applyStudioBatch } from '../../storyboard/operations';
import { buildStudioContext } from '../../storyboard/preview';
import { getStudioImageRegion, MAX_STUDIO_ATTACHMENTS } from '../../storyboard/contract';
import { ILLUSTRATION_BASELINE_ASPECTS } from './illustrationRefinement';
import { illustrationJobForResult, useIllustrationQueue } from './useIllustrationQueue';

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
const notifications = vi.hoisted(() => ({ notifyIllustrationReady: vi.fn() }));
vi.mock('react', async importOriginal => ({
  ...await importOriginal<typeof import('react')>(), useState: hooks.useState, useRef: hooks.useRef,
  useCallback: hooks.useCallback, useEffect: hooks.useEffect,
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: transport.invoke }));
vi.mock('./illustrationNotifications', () => notifications);
vi.mock('../../i18n', () => ({ localizeAppError: String }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

const workspaceId = 'queue-recovery';
const selection = { model: 'ink', effort: 'high' };
const originalScene = 'A lantern on the river.';
const candidateA = `codex-${'a'.repeat(64)}.png`;
const candidateB = `codex-${'b'.repeat(64)}.png`;
const candidateC = `codex-${'d'.repeat(64)}.png`;
const attached = `style-ref-${'c'.repeat(64)}.png`;
const pinnedReference = `style-ref-${'a'.repeat(64)}.png`;
const replacementReference = `style-ref-${'b'.repeat(64)}.png`;
const allAttachments = Array.from({ length: MAX_STUDIO_ATTACHMENTS }, (_, index) => `style-ref-${String(index + 1).repeat(64)}.png`);
const keptDetail = { id: 'check-1', requirement: 'Keep the lantern shape.', required: true, dimension: 'structure' } as const;
const continuityChecklist = [keptDetail];
const continuityPlan = (scene = originalScene) => ({ checks: continuityChecklist, continuityPlan: { scene, baselinePassedIds: [] } });
const passingContinuity = { checks: [{ id: keptDetail.id, dimension: keptDetail.dimension, status: 'pass', observation: 'The lantern matches.' }] };
const localEdits = [
  { rect: { x: .125, y: .125, width: .125, height: .125 }, instruction: 'Give the flame a blue tip.' },
  { rect: { x: .75, y: .75, width: .125, height: .125 }, instruction: 'Remove the rightmost pebble.' },
];
const editRects = localEdits.map(({ rect }) => rect);
const splitChecks = localEdits.map(({ instruction }, index) => ({ ...keptDetail, id: `check-${index + 2}`,
  source: 'request', quote: instruction, intent: 'change', requirement: instruction }));
const splitPlan = { checks: splitChecks, continuityPlan: { ...continuityPlan().continuityPlan, editStrategy: 'local', localEdits } };
const splitFeedback = localEdits.map(({ instruction }) => instruction).join(' ');
const baselineAssessment = (status: 'pass' | 'uncertain' = 'pass') => ({
  change: { status: 'pass', observation: 'The new lantern color matches the request.' },
  aspects: ILLUSTRATION_BASELINE_ASPECTS.map(aspect => ({ aspect, status: aspect === 'expression' ? status : 'pass',
    observation: 'The corresponding area was compared against the approved image and reference.' })),
});
const mockContinuousResult = (filename: string, scene = originalScene) => transport.invoke
  .mockResolvedValueOnce(continuityPlan(scene)).mockResolvedValueOnce({ filename, scene })
  .mockResolvedValueOnce({ ...passingContinuity, adoptableScene: scene });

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
  let connected = true;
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
    if (expected !== undefined) expect(expected).toBe(project.last_modified);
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
    return useIllustrationQueue(getProps, selectedModel, connected, { project, context: context() });
  }
  const render = () => {
    hooks.begin();
    const result = QueueSession();
    hooks.flush();
    return result;
  };
  return { render, pageId, otherPageId, getProject: () => project, context, update, apply, prepareGeneration,
    chooseModel: (next: typeof selection) => { selectedModel = next; }, connect: (value: boolean) => { connected = value; },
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

it('runs candidate jobs on nine pages together and stops only the selected job', async () => {
  const { render, pageId, getProject, update, apply } = setup(false);
  for (let index = 0; index < 7; index++) update(insertStoryPage(getProject(), null, 'en-US').updates);
  const pageIds = getProject().storyboard!.page_ids.slice(1);
  expect(pageIds).toHaveLength(9);
  const draws = new Map<string, { requestId: string; finish: (filename: string) => void }>();
  transport.invoke.mockImplementation((command: string, wire: { pageId: string; requestId: string }) => {
    if (command === 'storyboard_cancel') return Promise.resolve();
    expect(command).toBe('storyboard_illustrate');
    return new Promise(resolve => draws.set(wire.pageId, { requestId: wire.requestId, finish: filename => resolve({ filename }) }));
  });
  for (const target of pageIds) {
    expect(render().enqueue([{ type: 'illustrate', pageId: target, instructions: 'Draw this scene.', review: true }], selection)).toBe(1);
  }
  const running = await waitForJob(render, queue => draws.size === pageIds.length && queue.jobs.every(job => job.status === 'drawing'));
  expect(running.enqueue([{ type: 'illustrate', pageId, instructions: 'Draw this scene again.', review: true }], selection)).toBe(0);
  running.stopJob(running.jobs.find(job => job.page.id === pageId)!.id);
  expect(transport.invoke).toHaveBeenCalledWith('storyboard_cancel', { requestId: draws.get(pageId)!.requestId });
  expect(transport.invoke.mock.calls.filter(([command]) => command === 'storyboard_cancel')).toHaveLength(1);
  for (const target of pageIds.slice(1).reverse()) draws.get(target)!.finish(candidateB);
  draws.get(pageId)!.finish(candidateA);
  const ended = await waitForJob(render, queue => queue.jobs.every(job => job.status !== 'drawing'));
  expect(ended.jobs.find(job => job.page.id === pageId)).toMatchObject({ status: 'failed', stopState: 'stopped' });
  expect(ended.jobs.filter(job => job.status === 'review' && job.candidate === candidateB).map(job => job.page.id)).toEqual(pageIds.slice(1));
  expect(getProject().visible_images).not.toContain(candidateB);
  expect(apply).not.toHaveBeenCalled();
});

beforeEach(() => { vi.stubGlobal('window', new EventTarget()); });

afterEach(() => {
  hooks.reset();
  vi.unstubAllGlobals();
  transport.invoke.mockReset();
  notifications.notifyIllustrationReady.mockReset();
});

it.each([false, true])('rejects a delayed result for moved artwork and allows its sibling to finish (undo: %s)', async undo => {
  const { render, pageId, otherPageId, getProject, update, apply, context } = setup(false);
  apply([{ type: 'layout', pageId, preset: 'columns' },
    { type: 'artwork', pageId: otherPageId, filename: 'incoming.png' }], context().lastModified);
  const prior = getProject();
  const pending = new Map<string, (value: { filename: string }) => void>();
  transport.invoke.mockImplementation((command: string, args) => {
    expect(command).toBe('storyboard_illustrate');
    return new Promise(resolve => pending.set(args.regionTarget.regionId, resolve));
  });
  for (const regionId of ['image-1', 'image-2']) {
    expect(render().enqueue([{ type: 'illustrate', pageId, regionId, instructions: 'Draw the scene.', review: regionId === 'image-2' }], selection)).toBe(1);
  }
  await waitForJob(render, () => pending.size === 2);
  const result = applyArtworkTransfer(prior, { mode: 'move', from: { pageId: otherPageId }, to: { pageId, regionId: 'image-1' } });
  update(result.state);
  dispatchExternalProjectUpdate({ workspace_id: workspaceId, state: getProject(), source: 'artwork-transfer', artworkTransfer: result.transfer });
  if (undo) update(prior);
  pending.get('image-1')!({ filename: candidateA });
  pending.get('image-2')!({ filename: candidateB });
  const completed = await waitForJob(render, queue => queue.jobs.every(job => job.status !== 'drawing'));
  const old = completed.jobs.find(job => job.region?.id === 'image-1')!;
  expect(old).toMatchObject({ transferInvalidated: true, stale: true, error: 'studio.illustrationArtworkTransferred' });
  expect(completed.unavailableJobs).toEqual([]);
  expect(await completed.accept(old)).toBe(false);
  expect(completed.getPendingJobs().map(job => job.candidate)).toEqual([candidateB]);
  expect(getPageComposition(getProject(), pageId)?.image_regions[0].source).toBe(undo ? undefined : 'incoming.png');
  expect(transport.invoke.mock.calls.map(([command]) => command)).toEqual(['storyboard_illustrate', 'storyboard_illustrate']);
});

it('keeps the page link when its layout changes while a whole-page illustration is drawing', async () => {
  const { render, pageId, context, apply, getProject } = setup(false);
  let finishDrawing!: (result: { filename: string }) => void;
  transport.invoke.mockImplementationOnce(() => new Promise(resolve => { finishDrawing = resolve; }));
  expect(render().enqueue([{ type: 'illustrate', pageId, instructions: 'Draw the scene.', review: false }], selection)).toBe(1);
  await waitForJob(render, queue => queue.jobs[0]?.status === 'drawing' && Boolean(finishDrawing));

  apply([{ type: 'layout', pageId, preset: 'columns' },
    { type: 'regionArtwork', pageId, regionId: 'image-1', filename: 'already-selected.png' }], context().lastModified);
  expect(render().unavailableJobs).toMatchObject([{ page: { id: pageId }, message: 'studio.illustrationLayoutChanged' }]);
  apply.mockClear();
  finishDrawing({ filename: candidateA });

  const settled = await waitForJob(render, queue => !['drawing', 'applying'].includes(queue.jobs[0].status));
  expect(settled.getPendingJobs()).toEqual([]);
  expect(settled.jobs[0].error).toBe('studio.illustrationLayoutChanged');
  expect(await settled.accept(settled.jobs[0])).toBe(false);
  settled.retry(settled.jobs[0]);
  expect(apply).not.toHaveBeenCalled();
  expect(transport.invoke).toHaveBeenCalledTimes(1);
  expect(notifications.notifyIllustrationReady).not.toHaveBeenCalled();
  expect(getPageComposition(getProject(), pageId)?.image_regions[0].source).toBe('already-selected.png');
});

describe('project-scoped illustration baselines', () => {
  it('pins the selected current artwork while offline and preserves the reference on a cleared page and reload', async () => {
    const { render, pageId, otherPageId, apply, getProject, update, connect } = setup();
    connect(false);
    const offline = render();
    expect(await offline.setIllustrationBaseline(otherPageId, undefined, { filename: 'approved.png' })).toBe(false);
    transport.invoke.mockResolvedValueOnce(pinnedReference);
    expect(await offline.setIllustrationBaseline(pageId, undefined, { filename: 'approved.png' })).toBe(true);
    expect(transport.invoke).toHaveBeenCalledExactlyOnceWith('storyboard_pin_illustration_baseline', {
      workspaceId, filename: 'approved.png', generated: false,
    });
    expect(apply).toHaveBeenCalledExactlyOnceWith([{ type: 'illustrationBaseline', pageId, reference: pinnedReference }], 'revision-0');
    expect(getProject().visible_images[1]).toBe('approved.png');
    update(clearPageArtwork(getProject(), 1));
    update(migrateProjectState(JSON.parse(JSON.stringify(getProject()))));
    hooks.reset();
    const reopened = render();
    expect(reopened.baselineFor(pageId)).toEqual({ reference: pinnedReference });
    expect(reopened.baselineFor(otherPageId)).toBeUndefined();
    expect(await reopened.setIllustrationBaseline(pageId, undefined, null)).toBe(true);
    expect(render().baselineFor(pageId)).toBeUndefined();
    expect(transport.invoke).toHaveBeenCalledTimes(1);
  });

  it('pins an exact rejected preview without adopting it and retires pending recommendations made against another pin', async () => {
    const { render, pageId, getProject, apply, context } = setup();
    apply([{ type: 'illustrationBaseline', pageId, reference: pinnedReference }], context().lastModified);
    const start = (filename: string, verdict: 'pass' | 'uncertain') => transport.invoke
      .mockResolvedValueOnce(continuityPlan()).mockResolvedValueOnce({ filename, scene: originalScene })
      .mockResolvedValueOnce({ ...passingContinuity, baselineAssessment: baselineAssessment(verdict) });
    start(candidateA, 'pass');
    expect(render().refine(pageId, 'First request.')).toBe(true);
    const first = await waitForJob(render, queue => queue.jobs[0]?.status === 'review');
    const old = first.jobs[0];
    start(candidateB, 'uncertain');
    expect(first.refine(pageId, 'Second request.')).toBe(true);
    const held = await waitForJob(render, queue => queue.jobs[1]?.status === 'failed');
    const rejected = held.jobs[1];
    expect(rejected.autoProgress?.baselineHold).toMatchObject({ reason: 'uncertain' });
    expect(await held.setIllustrationBaseline(pageId, undefined, { filename: candidateA, jobId: rejected.id, attempt: 1 })).toBe(false);
    transport.invoke.mockResolvedValueOnce(replacementReference);
    expect(await held.setIllustrationBaseline(pageId, undefined, { filename: candidateB, jobId: rejected.id, attempt: 1 })).toBe(true);
    expect(transport.invoke).toHaveBeenLastCalledWith('storyboard_pin_illustration_baseline', { workspaceId, filename: candidateB, generated: true });
    expect(getProject().visible_images[1]).toBe('approved.png');
    expect(render().baselineFor(pageId)).toEqual({ reference: replacementReference });
    expect(render().jobs[0]).toMatchObject({ id: old.id, stale: true, baselineInvalidated: true });
    expect(await render().accept(old)).toBe(false);
    expect(transport.invoke.mock.calls.some(([command]) => command === 'storyboard_promote')).toBe(false);
  });

  it('reviews a pinned empty frame and applies verified quote history with the image and scene in one edit', async () => {
    const { render, pageId, getProject, apply, context } = setup();
    apply([{ type: 'layout', pageId, preset: 'columns' }], context().lastModified);
    apply([{ type: 'illustrationBaseline', pageId, regionId: 'image-1', reference: pinnedReference }], context().lastModified);
    apply([{ type: 'illustrationBaseline', pageId, regionId: 'image-2', reference: replacementReference }], context().lastModified);
    const quote = 'Give the flame a blue tip.';
    const scene = 'A small flame with a blue tip under a clear sky.';
    const checks = [{ ...keptDetail, source: 'request', quote, intent: 'change', requirement: 'Blue flame tip' }];
    transport.invoke.mockResolvedValueOnce({ ...continuityPlan(scene), checks }).mockResolvedValueOnce({ filename: candidateA, scene })
      .mockResolvedValueOnce({ ...passingContinuity, adoptableScene: scene, baselineAssessment: baselineAssessment() });
    expect(render().enqueue([{ type: 'illustrate', pageId, regionId: 'image-2', instructions: 'Request planning notes.',
      explicitUserInstructions: quote, review: false }], selection)).toBe(1);
    const ready = await waitForJob(render, queue => queue.jobs[0]?.status === 'review');
    expect(transport.invoke.mock.calls[0][1].request).toMatchObject({ regionId: 'image-2', continuity: true, mode: 'plan', originalImage: undefined });
    expect(transport.invoke.mock.calls[1]).toEqual(['storyboard_refine_page', { request: expect.objectContaining({ sourceImage: undefined,
      explicitUserInstructions: quote, regionTarget: expect.objectContaining({ pageId, regionId: 'image-2' }) }) }]);
    expect(getPageComposition(getProject(), pageId)?.image_regions[1].source).toBeUndefined();
    transport.invoke.mockResolvedValueOnce(candidateA);
    expect(await ready.accept(ready.jobs[0])).toBe(true);
    expect(apply.mock.lastCall?.[0]).toEqual([{ type: 'regionArtwork', pageId, regionId: 'image-2', filename: candidateA,
      scene, continuityRequirements: ['Blue flame tip'], baselineChanges: { reference: replacementReference, quotes: [quote] } }]);
    expect(render().baselineFor(pageId, 'image-1')).toEqual({ reference: pinnedReference });
    expect(render().baselineFor(pageId, 'image-2')).toEqual({ reference: replacementReference, accepted_changes: [quote] });
    expect(getPageComposition(getProject(), pageId)?.image_regions[1]).toMatchObject({ source: candidateA, scene });
    const rejectedQuote = 'Paint the flame red.';
    const unconfirmedChecks = [{ ...checks[0], quote: rejectedQuote }];
    transport.invoke.mockResolvedValueOnce({ ...continuityPlan(scene), checks: unconfirmedChecks }).mockResolvedValueOnce({ filename: candidateB, scene })
      .mockResolvedValueOnce({ ...passingContinuity, adoptableScene: 'Unsafe inferred proposal', baselineAssessment: baselineAssessment('uncertain') });
    expect(render().refine(pageId, rejectedQuote, undefined, undefined, undefined, { regionId: 'image-2' })).toBe(true);
    const held = await waitForJob(render, queue => queue.jobs.some(job => job.status === 'failed'));
    const rejected = held.jobs.find(job => job.status === 'failed')!;
    expect(getPageComposition(getProject(), pageId)?.image_regions[1]).toMatchObject({ source: candidateA, scene });
    transport.invoke.mockResolvedValueOnce(candidateB);
    expect(await held.acceptRenderedAttempt(rejected.id, 1, candidateB)).toBe(true);
    expect(apply.mock.lastCall?.[0]).toEqual([{ type: 'regionArtwork', pageId, regionId: 'image-2', filename: candidateB }]);
    expect(getPageComposition(getProject(), pageId)?.image_regions[1]).toMatchObject({ source: candidateB, scene });
    expect(render().baselineFor(pageId, 'image-2')).toEqual({ reference: replacementReference, accepted_changes: [quote] });
  });

  it('keeps earlier adopted and legacy changes through preservation-heavy adoption and reload', async () => {
    const { render, pageId, apply, context, getProject, update } = setup();
    apply([{ type: 'illustrationBaseline', pageId, reference: pinnedReference }], context().lastModified);
    const legacy = 'Earlier unclassified project detail.';
    apply([{ type: 'artwork', pageId, filename: 'approved.png', baselineChanges: { reference: pinnedReference, quotes: [legacy],
      acceptedRestyle: true } }], context().lastModified);
    update(migrateProjectState(JSON.parse(JSON.stringify(getProject()))));
    expect(render().baselineFor(pageId)).toEqual({ reference: pinnedReference, accepted_changes: [legacy], accepted_restyle: true });

    const adoptChanges = async (filename: string, items: { quote: string; intent?: 'change' | 'preserve' }[]) => {
      const checks = items.map((item, index) => ({ ...keptDetail, ...item, source: 'request', id: `check-${index + 1}`, requirement: item.quote }));
      transport.invoke.mockResolvedValueOnce({ ...continuityPlan(), checks }).mockResolvedValueOnce({ filename, scene: originalScene })
        .mockResolvedValueOnce({ baselineAssessment: baselineAssessment(), checks: checks.map(({ id, dimension }) => ({ id, dimension,
          status: 'pass', observation: 'Checked against the target and starting artwork.' })) });
      expect(render().refine(pageId, items.map(({ quote }) => quote).join(' '))).toBe(true);
      const ready = await waitForJob(render, queue => queue.jobs.some(job => job.status === 'review' && job.candidate === filename));
      const candidate = ready.jobs.find(job => job.candidate === filename)!;
      transport.invoke.mockResolvedValueOnce(filename);
      expect(await ready.accept(candidate)).toBe(true);
    };
    const first = 'Make the flame blue.';
    const later = 'Move the moon left.';
    await adoptChanges(candidateA, [{ quote: first, intent: 'change' }]);
    await adoptChanges(candidateB, [{ quote: later, intent: 'change' },
      ...Array.from({ length: 12 }, (_, index) => ({ quote: `The colors of the stones in row ${index + 1} should all stay consistent.`, intent: 'preserve' as const })),
      { quote: 'Leave the boat where it is.' }]);

    expect(apply.mock.lastCall?.[0]).toContainEqual(expect.objectContaining({
      type: 'artwork', pageId, baselineChanges: { reference: pinnedReference, quotes: [later] },
    }));
    expect(getProject().visible_images[1]).toBe(candidateB);
    update(migrateProjectState(JSON.parse(JSON.stringify(getProject()))));
    hooks.reset();
    expect(render().baselineFor(pageId)).toEqual({ reference: pinnedReference, accepted_changes: [legacy, first, later], accepted_restyle: true });
  });

  it('cancels only the active review whose provisional render was pinned', async () => {
    const { render, pageId, getProject, apply, context } = setup();
    apply([{ type: 'illustrationBaseline', pageId, reference: pinnedReference }], context().lastModified);
    let finishReview: (value: unknown) => void = () => {};
    transport.invoke.mockResolvedValueOnce(continuityPlan()).mockResolvedValueOnce({ filename: candidateA, scene: originalScene })
      .mockImplementationOnce(() => new Promise(resolve => { finishReview = resolve; }));
    expect(render().refine(pageId, 'Make it brighter.')).toBe(true);
    const reviewing = await waitForJob(render, queue => queue.jobs[0]?.autoProgress?.phase === 'reviewing' && transport.invoke.mock.calls.length === 3);
    const job = reviewing.jobs[0];
    const { requestId } = transport.invoke.mock.calls[2][1].request;
    transport.invoke.mockResolvedValueOnce(replacementReference).mockResolvedValueOnce(undefined);
    expect(await reviewing.setIllustrationBaseline(pageId, undefined, { jobId: job.id, attempt: 1, filename: candidateA })).toBe(true);
    expect(transport.invoke).toHaveBeenLastCalledWith('storyboard_cancel', { requestId });
    finishReview({ ...passingContinuity, baselineAssessment: baselineAssessment() });
    const stopped = await waitForJob(render, queue => queue.jobs[0]?.autoProgress?.reason === 'stopped');
    expect(stopped.jobs[0]).toMatchObject({ status: 'failed', baselineInvalidated: true, autoProgress: { attempts: [
      { candidate: candidateA, status: 'interrupted', reason: 'stopped' },
    ] } });
    expect(stopped.baselineFor(pageId)).toEqual({ reference: replacementReference });
    expect(getProject().visible_images[1]).toBe('approved.png');
  });
});

describe('illustration locks and exact request evidence', () => {
  it('edits the current image locally while offline, guards stale UI, and reloads the same locks', () => {
    const { render, pageId, otherPageId, apply, getProject, update, connect } = setup();
    connect(false);
    const offline = render();
    const lock = 'Keep the lantern round.';
    expect(offline.setIllustrationLocks(otherPageId, undefined, 'approved.png', [lock])).toBe(false);
    expect(offline.setIllustrationLocks(pageId, undefined, 'approved.png', [lock])).toBe(true);
    expect(offline.setIllustrationLocks(pageId, undefined, 'approved.png', [])).toBe(false);
    expect(apply).toHaveBeenCalledExactlyOnceWith([{ type: 'illustrationLocks', pageId, image: 'approved.png', locks: [lock] }], 'revision-0');
    update(migrateProjectState(JSON.parse(JSON.stringify(getProject()))));
    hooks.reset();
    const reopened = render();
    expect(reopened.lockedDetails?.[pageId]?.['@page']).toEqual({ image: 'approved.png', locked_requirements: [lock], requirements: [] });
    expect(reopened.setIllustrationLocks(pageId, undefined, 'approved.png', [])).toBe(true);
    expect(render().lockedDetails).toBeUndefined();
    expect(transport.invoke).not.toHaveBeenCalled();
  });

  it.each(['pass', 'fix'] as const)('only retires the quoted lock when the adopted replacement check is %s', async replacementStatus => {
    const { render, pageId, apply, getProject } = setup();
    const explicitUserInstructions = 'Please change the lantern.';
    const explicitUserClarification = 'Make the lantern square.';
    const instructions = 'Make a square lantern beside a wooden bridge.';
    const replacedLock = 'Keep the lantern round.';
    const unchangedLock = 'Keep the stone bridge.';
    expect(render().setIllustrationLocks(pageId, undefined, 'approved.png', [replacedLock, unchangedLock])).toBe(true);
    apply.mockClear();
    const checks = [{ ...keptDetail, source: 'locked', requirement: unchangedLock },
      { ...keptDetail, id: 'check-2', source: 'request', requirement: explicitUserClarification, quote: explicitUserClarification }];
    const supersededLocks = [{ lock: replacedLock, quote: explicitUserClarification }];
    transport.invoke.mockResolvedValueOnce({ checks, supersededLocks, continuityPlan: { scene: originalScene, baselinePassedIds: [] } })
      .mockResolvedValueOnce({ filename: candidateA, scene: originalScene })
      .mockResolvedValueOnce({ checks: [{ ...passingContinuity.checks[0], observation: 'The stone bridge is visible.' },
        { ...passingContinuity.checks[0], id: 'check-2', status: replacementStatus, observation: 'The lantern shape is visible.' }] });
    expect(render().refine(pageId, instructions, undefined, undefined, undefined,
      { explicitUserInstructions, explicitUserClarification, autoRefine: { maxAttempts: 1 } })).toBe(true);
    const ready = await waitForJob(render, queue => queue.jobs[0]?.status === 'review');
    for (const index of [0, 2]) expect(transport.invoke.mock.calls[index][1].request).toMatchObject({
      instructions, explicitUserInstructions, explicitUserClarification,
    });
    expect(ready.jobs[0].autoProgress?.supersededLocks).toEqual(supersededLocks);
    transport.invoke.mockResolvedValueOnce(candidateA);
    expect(await ready.accept(ready.jobs[0])).toBe(true);
    expect(getProject().storyboard?.illustration_continuity?.[pageId]?.['@page']).toEqual({
      image: candidateA, requirements: replacementStatus === 'pass' ? [explicitUserClarification] : [],
      locked_requirements: replacementStatus === 'pass' ? [unchangedLock] : [replacedLock, unchangedLock],
    });
    expect(getProject().storyboard?.scenes[pageId]).toBe(originalScene);
  });

  it.each([undefined, '  Brighter amber, please.  '])('preserves provenance from a prepared candidate request through retry (%s)', async explicitUserInstructions => {
    const { render, pageId } = setup(false);
    const instructions = 'Make the glass amber and add a candle holder.';
    const explicitUserClarification = 'Only brighten the glass.';
    transport.invoke.mockResolvedValueOnce({ filename: candidateA });
    expect(render().enqueue([{ type: 'illustrate', pageId, instructions: 'Draw a first version.', review: true }], selection)).toBe(1);
    const first = await waitForJob(render, queue => queue.jobs[0]?.status === 'review');
    const prepare = first.prepareRequests([{ type: 'illustrate', pageId, instructions, explicitUserInstructions,
      explicitUserClarification, candidateId: first.jobs[0].id, review: true }], selection);
    transport.invoke.mockRejectedValueOnce('REVIEW_UNAVAILABLE');
    expect(prepare?.()).toBe(1);
    const failed = await waitForJob(render, queue => queue.jobs[1]?.status === 'failed');
    mockContinuousResult(candidateB);
    failed.retry(failed.jobs[1]);
    await waitForJob(render, queue => queue.jobs.some(job => job.candidate === candidateB));
    const reviewCalls = transport.invoke.mock.calls.filter(([command]) => command === 'storyboard_check_illustration');
    expect(reviewCalls).toHaveLength(3);
    for (const [, { request }] of reviewCalls) {
      expect(request).toMatchObject({ instructions, explicitUserClarification, draftImage: candidateA });
      if (explicitUserInstructions === undefined) expect(request).not.toHaveProperty('explicitUserInstructions');
      else expect(request.explicitUserInstructions).toBe(explicitUserInstructions);
    }
  });
});

describe('illustration queue recovery from a changed current page', () => {
  it.each(['at admission', 'during synchronization'] as const)('keeps retrying stale admission when parallel saves arrive %s', async arrival => {
    const { render, pageId, otherPageId, context, apply, prepareGeneration } = setup(false);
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
          apply([{ type: 'artwork', pageId: otherPageId, filename: `parallel-${edit}.png` }], context().lastModified);
          revisions.push(context().lastModified);
        };
        if (arrival === 'during synchronization') pendingSave = save;
        else save();
        return Promise.reject('STALE_PROJECT_STATE');
      });
    }
    transport.invoke.mockResolvedValueOnce({ filename: candidateA });
    expect(render().enqueue([{ type: 'illustrate', pageId, instructions: 'Draw the scene.', review: true }], selection)).toBe(1);
    const result = await waitForJob(render, queue => ['review', 'failed'].includes(queue.jobs[0]?.status));
    expect(result.jobs[0]).toMatchObject({ status: 'review', page: { id: pageId }, candidate: candidateA });
    expect(transport.invoke.mock.calls.map(([, request]) => request.expectedLastModified)).toEqual(revisions);
    expect(new Set(revisions).size).toBe(5);
  });

  it('stops retrying artwork admission when the revision stalls', async () => {
    const { render, pageId } = setup(false);
    transport.invoke.mockRejectedValue('STALE_PROJECT_STATE');
    expect(render().enqueue([{ type: 'illustrate', pageId, instructions: 'Draw the scene.', review: true }], selection)).toBe(1);
    await waitForJob(render, queue => queue.jobs[0]?.status === 'failed');
    expect(transport.invoke).toHaveBeenCalledTimes(2);
  });

  it('continues verifying a second frame after the first frame is adopted', async () => {
    const { render, pageId, context, getProject, apply } = setup();
    apply([{ type: 'layout', pageId, preset: 'columns' },
      { type: 'regionArtwork', pageId, regionId: 'image-2', filename: 'neighbor.png', scene: 'The far bank.' }], context().lastModified);
    const pendingDraws = new Map<string, (image: { filename: string; scene: string }) => void>();
    transport.invoke.mockImplementation((command: string, args) => {
      if (command === 'storyboard_cancel') return Promise.resolve();
      if (command === 'storyboard_promote') return Promise.resolve(args.filename);
      if (command === 'storyboard_check_illustration') {
        return Promise.resolve(args.request.mode === 'plan' ? continuityPlan() : passingContinuity);
      }
      expect(command).toBe('storyboard_refine_page');
      return new Promise(resolve => pendingDraws.set(args.request.regionTarget.regionId, resolve));
    });
    const queue = render();
    expect(queue.refine(pageId, 'Change the lantern.', undefined, undefined, undefined, { regionId: 'image-1' })).toBe(true);
    expect(queue.refine(pageId, 'Change the far bank.', undefined, undefined, undefined, { regionId: 'image-2' })).toBe(true);
    await waitForJob(render, () => pendingDraws.size === 2);
    pendingDraws.get('image-1')!({ filename: candidateA, scene: originalScene });
    const first = await waitForJob(render, live => live.jobs.some(job => job.candidate === candidateA));
    expect(await first.accept(first.jobs.find(job => job.candidate === candidateA)!)).toBe(true);
    const adoptedRevision = context().lastModified;
    pendingDraws.get('image-2')!({ filename: candidateB, scene: originalScene });
    const second = await waitForJob(render, live => live.jobs.some(job => job.candidate === candidateB));
    expect(transport.invoke).toHaveBeenLastCalledWith('storyboard_check_illustration', { request: expect.objectContaining({
      mode: 'review', regionId: 'image-2', expectedLastModified: adoptedRevision,
    }) });
    expect(await second.accept(second.jobs.find(job => job.candidate === candidateB)!)).toBe(true);
    expect(getPageComposition(getProject(), pageId)?.image_regions.map(region => region.source)).toEqual([candidateA, candidateB]);
  });

  it.each(['pages', 'frames'] as const)('merges concurrent candidate adoption across different %s', async targetType => {
    const { render, pageId, context, getProject, apply, update } = setup(false);
    if (targetType === 'frames') apply([{ type: 'layout', pageId, preset: 'columns' }], context().lastModified);
    else for (let page = 0; page < 4; page++) update(insertStoryPage(getProject(), null, 'en-US').updates);
    const targets = targetType === 'frames' ? [{ pageId, regionId: 'image-1' }, { pageId, regionId: 'image-2' }]
      : getProject().storyboard!.page_ids.slice(1).map(pageId => ({ pageId }));
    const filenames = targets.map((_, index) => `codex-${String(index + 1).repeat(64)}.png`);
    filenames.forEach(filename => transport.invoke.mockResolvedValueOnce({ filename }));
    for (const target of targets) {
      expect(render().enqueue([{ type: 'illustrate', ...target, instructions: 'Draw the scene.', review: true }], selection)).toBe(1);
    }
    const review = await waitForJob(render, live => live.jobs.filter(job => job.status === 'review').length === targets.length);
    transport.invoke.mockImplementation((command: string, args) => {
      expect(command).toBe('storyboard_promote');
      return Promise.resolve(args.filename);
    });
    expect(await Promise.all(review.jobs.map(job => review.accept(job)))).toEqual(targets.map(() => true));
    const sources = targetType === 'frames' ? getPageComposition(getProject(), pageId)?.image_regions.map(region => region.source)
      : getProject().visible_images.slice(1);
    expect(sources).toEqual(filenames);
  });

  it('queues, refines and adopts independent regions without invalidating the sibling candidate', async () => {
    const { render, pageId, context, getProject, apply } = setup();
    apply([{ type: 'layout', pageId, preset: 'columns' }, { type: 'regions', pageId, edits: [
      { id: 'image-1', kind: 'image', action: 'update', scene: 'A blue lantern.' },
      { id: 'image-2', kind: 'image', action: 'update', scene: 'A silver moon.' },
      { id: 'text-2', kind: 'text', action: 'update', text: 'The second scene.' },
    ] }], context().lastModified);
    const firstRegion = getStudioImageRegion(context(), pageId, 'image-1')!;
    const secondRegion = getStudioImageRegion(context(), pageId, 'image-2')!;
    transport.invoke.mockImplementation((command: string, args) => {
      if (command === 'storyboard_illustrate') return Promise.resolve({ filename: candidateB });
      if (command === 'storyboard_refine_page') return Promise.resolve({ filename: candidateA, scene: 'A new lantern.' });
      if (command === 'storyboard_check_illustration') return Promise.resolve(args.request.mode === 'plan'
        ? continuityPlan('A new lantern.') : { ...passingContinuity, adoptableScene: 'A new lantern.' });
      return Promise.resolve();
    });
    const prepared = render().prepareRequests([
      { type: 'illustrate', pageId, regionId: firstRegion.id, instructions: 'Change the lantern', scene: 'A new lantern.', review: true },
      { type: 'illustrate', pageId, regionId: secondRegion.id, instructions: 'Paint the moon', scene: 'A bright moon.', review: true },
    ], selection);
    expect(prepared?.()).toBe(2);
    const completed = await waitForJob(render, live => live.jobs.filter(job => job.status === 'review').length === 2);
    expect(transport.invoke.mock.calls.filter(([command]) => command !== 'storyboard_check_illustration')).toEqual(expect.arrayContaining([
      ['storyboard_refine_page', { request: expect.objectContaining({ pageId, sourceImage: 'approved.png',
        regionTarget: { pageId, regionId: 'image-1', source: 'approved.png', rect: firstRegion.rect, scene: 'A blue lantern.' },
        width: Math.round(640 * firstRegion.rect.width), height: Math.round(480 * firstRegion.rect.height) }) }],
      ['storyboard_illustrate', expect.objectContaining({ pageId, sourceImage: undefined,
        regionTarget: { pageId, regionId: 'image-2', source: undefined, rect: secondRegion.rect, scene: 'A silver moon.' },
        references: expect.arrayContaining(['approved.png']),
        width: Math.round(640 * secondRegion.rect.width), height: Math.round(480 * secondRegion.rect.height) })],
    ]));
    const first = completed.jobs.find(job => job.region?.id === 'image-1')!;
    const second = completed.jobs.find(job => job.region?.id === 'image-2')!;
    expect(notifications.notifyIllustrationReady.mock.calls.map(([, notice]) => [notice.jobId, notice.region?.id, notice.status]))
      .toEqual(expect.arrayContaining([[first.id, 'image-1', 'review'], [second.id, 'image-2', 'review']]));
    transport.invoke.mockResolvedValueOnce(candidateA);
    await completed.accept(first);
    expect(notifications.notifyIllustrationReady).toHaveBeenCalledTimes(2);
    const afterFirst = render();
    expect(afterFirst.getReviewCandidate(pageId, second.id, second.region!.id)?.candidate).toBe(candidateB);
    expect(getPageComposition(getProject(), pageId)?.image_regions).toMatchObject([
      { id: 'image-1', source: candidateA, scene: 'A new lantern.' },
      { id: 'image-2', scene: 'A silver moon.' },
    ]);

    mockContinuousResult(candidateC, 'A pale crescent.');
    expect(afterFirst.refine(pageId, 'Make it a crescent.', second, 'A pale crescent.', undefined, { regionId: 'image-2' })).toBe(true);
    const refined = await waitForJob(render, live => live.jobs.some(job => job.candidate === candidateC));
    expect(transport.invoke.mock.calls.filter(([command]) => command === 'storyboard_refine_page')[1]).toEqual(['storyboard_refine_page', { request: expect.objectContaining({
      pageId, regionTarget: expect.objectContaining({ regionId: 'image-2', source: undefined, scene: 'A silver moon.' }),
      sourceImage: undefined, candidateImage: candidateB, scene: 'A pale crescent.', preparedScene: 'A pale crescent.',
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
    const { render, pageId, context, getProject, apply, update } = setup(false);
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
    expect(removed.unavailableJobs).toMatchObject([{ page: { id: pageId }, message: 'studio.illustrationRegionMissing' }]);
    await removed.accept(obsolete);
    removed.retry(obsolete);
    expect(transport.invoke).toHaveBeenCalledTimes(2);
    expect(getPageComposition(getProject(), pageId)?.image_regions.map(region => region.id)).toEqual(['image-2']);
    update(deletePage(getProject(), context().pages.find(page => page.id === pageId)!.index));
    expect(render().unavailableJobs).toMatchObject([{ page: undefined, message: 'studio.illustrationPageMissing' }]);
  });
  it('fails an invalid queued target individually, completes the next page, and retries the original ID using its moved page context', async () => {
    const { render, pageId, otherPageId, getProject, context, update, apply } = setup();
    transport.invoke.mockResolvedValueOnce({ filename: candidateA });
    mockContinuousResult(candidateB, 'Current direction');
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
    expect(transport.invoke.mock.calls[1][1].request).toMatchObject({ scene: 'Current direction', caption: 'Current caption',
      instructions: 'Keep the light blue', referenceImages: [attached] });
    expect(transport.invoke.mock.calls[2]).toEqual(['storyboard_refine_page', { request: expect.objectContaining({
      sourceImage: 'approved.png', attachments: [attached], preparedScene: 'Current direction',
    }) }]);
    expect(apply).not.toHaveBeenCalled();
  });

  it('retries an expired candidate refinement after a service failure, preserving feedback and attachments and resuming the queue', async () => {
    const { render, pageId, context, apply } = setup();
    mockContinuousResult(candidateA);
    expect(render().refine(pageId, '')).toBe(true);
    const first = await waitForJob(render, live => live.jobs.some(job => job.status === 'review'));
    const base = first.jobs[0];
    transport.invoke.mockResolvedValueOnce(continuityPlan('Previously planned scene')).mockRejectedValueOnce('CODEX_MODEL_INVALID');
    expect(first.refine(pageId, 'Make the lantern blue', base, 'Previously planned scene', [attached], { autoRefine: { maxAttempts: 5 } })).toBe(true);
    const failed = await waitForJob(render, live => live.jobs.some(job => job.status === 'failed'));
    expect(failed.paused).toBe(true);
    expect(failed.pausedForService).toBe(true);
    const request = failed.jobs.find(job => job.status === 'failed')!;
    expect(transport.invoke.mock.calls[4][1]).toMatchObject({ request: { candidateImage: candidateA } });

    apply([{ type: 'artwork', pageId, filename: 'new-approval.png' }, { type: 'edit', pageId, scene: 'Now by the sea' }], context().lastModified);
    apply.mockClear();
    const stale = render();
    expect(stale.getReviewCandidate(pageId, base.id)).toBeUndefined();
    mockContinuousResult(candidateB, 'Blue lantern by the sea');
    stale.retry(request);
    const completed = await waitForJob(render, live => live.jobs.some(job => job.id === request.id && job.status === 'review'));
    expect(completed.paused).toBe(false);
    expect(completed.pausedForService).toBe(false);
    expect(transport.invoke.mock.calls[6]).toEqual(['storyboard_refine_page', { request: expect.objectContaining({
      sourceImage: 'new-approval.png', candidateImage: undefined, attachments: [attached],
      feedback: 'Make the lantern blue', scene: 'Now by the sea', preparedScene: 'Blue lantern by the sea',
    }) }]);
    expect(completed.jobs.find(job => job.id === request.id)?.continuity?.maxAttempts).toBe(5);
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
    expect(apply).toHaveBeenCalledExactlyOnceWith([{ type: 'artwork', pageId, filename: candidateB }], expect.any(String));
    expect(getProject().visible_images[index]).toBe(candidateB);
    expect(context().pages[index].scene).toBe('');
  });

  it.each(['page', 'region'] as const)('never adopts an in-flight old %s candidate after its artwork is cleared', async target => {
    const { render, pageId, getProject, context, update, apply } = setup();
    const regionId = target === 'region' ? 'image-1' : undefined;
    if (regionId) apply([{ type: 'layout', pageId, preset: 'columns' }], context().lastModified);
    let resolveDrawing!: (value: { filename: string; scene: string }) => void;
    transport.invoke.mockResolvedValueOnce(continuityPlan()).mockImplementationOnce(() => new Promise(resolve => { resolveDrawing = resolve; }));
    const request = { type: 'illustrate' as const, pageId, ...(regionId && { regionId }), instructions: 'Refine the old artwork', review: true };
    expect(render().prepareRequests([request], selection)?.()).toBe(1);
    await waitForJob(render, live => live.jobs.some(job => job.status === 'drawing') && transport.invoke.mock.calls.length === 2);
    const index = getProject().storyboard!.page_ids.indexOf(pageId);
    update(regionId ? applyPageRegionEdits(getProject(), pageId, 'en-US', [{ id: regionId, kind: 'image', action: 'update', clear_artwork: true }])
      : clearPageArtwork(getProject(), index));
    resolveDrawing({ filename: candidateA, scene: originalScene });
    const stale = await waitForJob(render, live => live.jobs.some(job => job.status === 'failed'));
    const old = stale.jobs.find(job => job.status === 'failed')!;
    expect(old.candidate).toBeUndefined();
    expect(stale.getReviewCandidate(pageId, old.id, regionId)).toBeUndefined();
    expect(stale.getPendingJobs()).toEqual([]);
    await stale.accept(old);
    stale.retry(old);
    expect(render().jobs.find(job => job.id === old.id)?.error).toBe('studio.illustrationOriginalMissing');
    expect(transport.invoke).toHaveBeenCalledTimes(2);
    expect(getProject().visible_images[index]).toMatch(/^blank:\/\/story-/);
    if (regionId) expect(getPageComposition(getProject(), pageId)?.image_regions[0].source).toBeUndefined();
    expect(stale.prepareRequests([{ ...request, instructions: 'Draw fresh artwork', review: false }], selection)).toBeTypeOf('function');
  });

  it('retains the originally queued Codex model when the picker changes before a retry', async () => {
    const { render, pageId, chooseModel } = setup(false);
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
    expect(failed.unavailableJobs).toMatchObject([{ page: undefined, message: 'studio.illustrationRetryLanguage' }]);
    failed.retry(job);
    expect(render().jobs[0].status).toBe('failed');
    expect(transport.invoke).not.toHaveBeenCalled();
    failed.dismiss(job);
    expect(render().jobs).toEqual([]);
  });
});

describe('stopping an individual illustration', () => {
  it('discards a late response, lets another frame apply, and retries the exact stopped frame', async () => {
    const { render, pageId, context, apply } = setup(false);
    const originRequestId = 'two-frame-request';
    apply([{ type: 'layout', pageId, preset: 'columns' }], context().lastModified);
    apply.mockClear();
    let finishStopped!: (result: { filename: string }) => void;
    let finishOther!: (result: { filename: string }) => void;
    let finishPromotion!: (filename: string) => void;
    transport.invoke.mockImplementation((command: string, args) => {
      if (command === 'storyboard_illustrate') return new Promise(resolve => {
        if (args.regionTarget.regionId === 'image-1') finishStopped = resolve;
        else finishOther = resolve;
      });
      if (command === 'storyboard_promote') return new Promise(resolve => { finishPromotion = resolve; });
      return Promise.resolve();
    });
    expect(render().enqueue([
      { type: 'illustrate', pageId, regionId: 'image-1', instructions: 'Draw a lantern', originRequestId },
      { type: 'illustrate', pageId, regionId: 'image-2', instructions: 'Draw the path', originRequestId },
    ], selection)).toBe(2);

    const drawing = await waitForJob(render, queue => queue.jobs.every(job => job.status === 'drawing') && transport.invoke.mock.calls.length === 2);
    const [first, second] = drawing.jobs;
    const { requestId } = transport.invoke.mock.calls[0][1];
    expect(transport.invoke.mock.calls[1]).toMatchObject(['storyboard_illustrate', { regionTarget: { regionId: 'image-2' } }]);
    drawing.stopJob(first.id);
    drawing.stopJob(first.id);
    expect(transport.invoke).toHaveBeenCalledTimes(3);
    expect(transport.invoke).toHaveBeenLastCalledWith('storyboard_cancel', { requestId });
    const stopping = render();
    expect(stopping.paused).toBe(false);
    expect(stopping.jobs[0]).toMatchObject({ status: 'drawing', stopState: 'stopping' });
    expect(stopping.jobs[1].status).toBe('drawing');
    stopping.dismiss(first);
    expect(render().jobs[0].id).toBe(first.id);

    finishStopped({ filename: candidateA });
    finishOther({ filename: candidateB });
    const applying = await waitForJob(render, queue => queue.jobs[1]?.status === 'applying' && transport.invoke.mock.calls.length === 4);
    expect(applying.jobs[0]).toMatchObject({ status: 'failed', stopState: 'stopped' });
    expect(applying.jobs[0].candidate).toBeUndefined();
    expect(transport.invoke).toHaveBeenLastCalledWith('storyboard_promote', { workspaceId, filename: candidateB });
    applying.stopJob(first.id);
    applying.stopJob(second.id);
    expect(transport.invoke).toHaveBeenCalledTimes(4);
    finishPromotion(candidateB);
    const completed = await waitForJob(render, queue => queue.jobs[1]?.status === 'applied');
    expect(apply).toHaveBeenCalledExactlyOnceWith([{ type: 'regionArtwork', pageId, regionId: 'image-2', filename: candidateB }], expect.any(String));
    expect(notifications.notifyIllustrationReady).toHaveBeenCalledExactlyOnceWith(expect.any(Function), expect.objectContaining({ jobId: second.id }));
    expect(completed.getJobOutcomes(originRequestId)).toMatchObject([
      { id: first.id, status: 'kept', recordedAttemptCount: 0 }, { id: second.id, status: 'applied', candidate: candidateB },
    ]);

    transport.invoke.mockResolvedValueOnce({ filename: candidateC }).mockResolvedValueOnce(candidateC);
    completed.pause();
    completed.retry(completed.jobs[0]);
    const paused = render();
    expect(paused.paused).toBe(true);
    expect(paused.jobs[0]).toMatchObject({ id: first.id, status: 'queued' });
    expect(transport.invoke).toHaveBeenCalledTimes(4);
    paused.resume();
    const retried = await waitForJob(render, queue => queue.jobs[0]?.status === 'applied');
    expect(retried.jobs[0]).toMatchObject({ id: first.id, candidate: candidateC });
    expect(retried.jobs[0].stopState).toBeUndefined();
    expect(apply).toHaveBeenLastCalledWith([{ type: 'regionArtwork', pageId, regionId: 'image-1', filename: candidateC }], expect.any(String));
    expect(retried.getJobOutcomes(originRequestId)).toMatchObject([
      { id: first.id, status: 'applied', candidate: candidateC }, { id: second.id, status: 'applied', candidate: candidateB },
    ]);
  });
});

describe('unavailable illustration assets', () => {
  it('reloads an ordinary preview without model calls and ignores callbacks from the old load', async () => {
    const { render, pageId, getProject, apply, prepareGeneration } = setup(false);
    const before = getProject();
    transport.invoke.mockResolvedValueOnce({ filename: candidateA });
    expect(render().enqueue([{ type: 'illustrate', pageId, instructions: 'Draw the lantern.', review: true }], selection)).toBe(1);
    const ready = await waitForJob(render, queue => queue.jobs[0]?.status === 'review');
    const [job] = ready.jobs;
    ready.updateCandidatePreview(job, candidateA, 'failed');
    const missing = render();
    expect(missing.jobs[0].candidatePreviews).toEqual({ [candidateA]: { revision: 0, status: 'unavailable' } });
    expect(missing.getReviewCandidate(pageId, job.id)).toBeUndefined();
    expect(missing.getPendingJobs()).toEqual([]);
    expect(await missing.accept(job)).toBe(false);
    expect(await missing.setIllustrationBaseline(pageId, undefined, { jobId: job.id, filename: candidateA })).toBe(false);

    missing.updateCandidatePreview(missing.jobs[0], candidateA, 'reload');
    missing.updateCandidatePreview(missing.jobs[0], candidateA, 'reload');
    ready.updateCandidatePreview(job, candidateA, 'loaded');
    ready.updateCandidatePreview(job, candidateA, 'failed');
    const reloading = render();
    expect(reloading.jobs[0].candidatePreviews).toEqual({ [candidateA]: { revision: 1, status: 'reloading' } });
    expect(await reloading.accept(job)).toBe(false);
    reloading.updateCandidatePreview(reloading.jobs[0], candidateA, 'loaded');
    const restored = render();
    expect(restored.getReviewCandidate(pageId, job.id)?.candidate).toBe(candidateA);
    expect(transport.invoke).toHaveBeenCalledTimes(1);
    expect(getProject()).toBe(before);
    expect(apply).not.toHaveBeenCalled();

    prepareGeneration.mockRejectedValueOnce('CODEX_IMAGE_INVALID');
    expect(await restored.accept(restored.jobs[0])).toBe(false);
    const retryable = render();
    expect(retryable.jobs[0]).toMatchObject({ status: 'review', error: 'CODEX_IMAGE_INVALID',
      candidatePreviews: { [candidateA]: { revision: 1, status: 'ready' } } });
    expect(transport.invoke).toHaveBeenCalledTimes(1);

    transport.invoke.mockResolvedValueOnce(candidateA);
    expect(await retryable.accept(retryable.jobs[0])).toBe(true);
    expect(transport.invoke).toHaveBeenCalledTimes(2);
    expect(apply).toHaveBeenCalledExactlyOnceWith([{ type: 'artwork', pageId, filename: candidateA }], before.last_modified);
  });

  it('redraws a lost reviewed frame from the latest confirmed source and retains request provenance', async () => {
    const { render, pageId, getProject, context, chooseModel, apply } = setup();
    const regionId = 'image-1';
    const originRequestId = 'frame-edit';
    const scene = 'A lantern on a narrow bridge.';
    const feedback = 'Make the flame blue.';
    apply([{ type: 'layout', pageId, preset: 'columns' },
      { type: 'regionArtwork', pageId, regionId: 'image-2', filename: 'neighbor.png', scene: 'The far bank.' }], context().lastModified);

    mockContinuousResult(candidateA);
    expect(render().refine(pageId, 'Draw a draft.', undefined, undefined, undefined, { regionId })).toBe(true);
    const base = await waitForJob(render, queue => queue.jobs.some(job => job.candidate === candidateA));
    mockContinuousResult(candidateB, scene);
    const explicitUserClarification = 'The stone bridge should stay.';
    expect(base.refine(pageId, feedback, base.jobs[0], scene, [attached], { regionId, originRequestId,
      explicitUserInstructions: feedback, explicitUserClarification, preparedSceneIsDraft: true, autoRefine: { maxAttempts: 1 } })).toBe(true);
    const ready = await waitForJob(render, queue => queue.jobs.some(job => job.candidate === candidateB));
    const previous = ready.jobs.find(job => job.candidate === candidateB)!;
    expect(transport.invoke.mock.calls[4]).toMatchObject(['storyboard_refine_page', { request: { candidateImage: candidateA } }]);

    const before = getProject();
    apply.mockClear();
    let rejectPromote!: (error: string) => void;
    transport.invoke.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectPromote = reject; }));
    const promoting = ready.accept(previous);
    await vi.waitFor(() => expect(transport.invoke).toHaveBeenLastCalledWith('storyboard_promote', { workspaceId, filename: candidateB }));
    expect(await ready.accept(previous)).toBe(false);
    rejectPromote('CODEX_IMAGE_SOURCE_MISSING');
    expect(await promoting).toBe(false);
    const missing = render();
    const lost = missing.jobs.find(job => job.id === previous.id)!;
    expect(lost).toMatchObject({ status: 'review', candidatePreviews: { [candidateB]: { revision: 0, status: 'unavailable' } } });
    expect(await missing.accept(lost)).toBe(false);
    expect(missing.getReviewCandidate(pageId, lost.id, regionId)).toBeUndefined();
    expect(missing.getReviewCandidate(pageId, base.jobs[0].id, regionId)?.candidate).toBe(candidateA);
    expect(transport.invoke).toHaveBeenCalledTimes(7);
    expect(getProject()).toBe(before);
    expect(apply).not.toHaveBeenCalled();

    apply([{ type: 'regionArtwork', pageId, regionId, filename: 'latest-approved.png' }], context().lastModified);
    const latest = getProject();
    apply.mockClear();
    chooseModel({ model: 'new-picker-selection', effort: 'max' });
    mockContinuousResult(candidateC, scene);
    missing.retry(lost, candidateB);
    missing.retry(lost, candidateB);
    const redrawn = await waitForJob(render, queue => queue.jobs.some(job => job.candidate === candidateC));
    const candidate = redrawn.jobs.find(job => job.candidate === candidateC)!;
    expect(redrawn.jobs.find(job => job.id === lost.id)).toMatchObject({ status: 'kept', autoProgress: previous.autoProgress });
    expect(candidate).toMatchObject({ retryRootId: lost.id, workspaceId, language: 'en-US', region: { id: regionId },
      review: true, originRequestId, instructions: feedback, attachments: [attached], explicitUserInstructions: feedback, explicitUserClarification,
      selection, continuity: { maxAttempts: 1, draft: { base: lost.region!.scene, text: scene } } });
    const recoveryCalls = transport.invoke.mock.calls.slice(7);
    expect(recoveryCalls.map(([command]) => command)).toEqual(['storyboard_check_illustration', 'storyboard_refine_page', 'storyboard_check_illustration']);
    expect(recoveryCalls[0][1].request).toMatchObject({ mode: 'plan', pageId, regionId, originalImage: 'latest-approved.png',
      ...selection, explicitUserInstructions: feedback, explicitUserClarification });
    expect(recoveryCalls[1][1].request).toMatchObject({ sourceImage: 'latest-approved.png', candidateImage: undefined, feedback,
      preparedScene: scene, attachments: [attached], regionTarget: { regionId } });
    expect(JSON.stringify(recoveryCalls)).not.toContain(candidateA);
    expect(JSON.stringify(recoveryCalls)).not.toContain(candidateB);
    expect(getProject()).toBe(latest);
    expect(getPageComposition(getProject(), pageId)?.image_regions[1]).toMatchObject({ source: 'neighbor.png', scene: 'The far bank.' });
    expect(apply).not.toHaveBeenCalled();
  });
});

const refinementChecks = [
  { id: 'check-1', requirement: 'Keep the lantern shape', required: true },
  { id: 'check-2', requirement: 'Place it on the left', required: true },
];
const refinementReview = (second: 'fix' | 'pass') => ({
  checks: [
    { id: 'check-1', status: 'pass', observation: 'The same lantern is visible.' },
    { id: 'check-2', status: second, observation: second === 'pass' ? 'The lantern is left of center.' : 'The lantern is centered.' },
  ],
  ...(second === 'fix' && { repairPrompt: 'Move the lantern to the left without changing its shape.', revisedScene: 'The lantern sits on the left.' }),
});

describe('optional illustration refinement', () => {
  it('uses an unchanged checklist and exact candidates, then adopts the chosen image and scene together only on request', async () => {
    const { render, pageId, apply, getProject } = setup(false);
    const direction = 'A lantern beside the path.';
    const workingDelta = 'Change only the position from the previous draft. Keep the same lantern.';
    const verifiedScene = 'A round lantern stands just left of center, beside a winding path in a dark wood.';
    transport.invoke.mockResolvedValueOnce({ checks: refinementChecks })
      .mockResolvedValueOnce({ filename: candidateA, scene: direction })
      .mockResolvedValueOnce({ ...refinementReview('fix'), revisedScene: workingDelta })
      .mockResolvedValueOnce({ filename: candidateB, scene: workingDelta })
      .mockResolvedValueOnce({ ...refinementReview('pass'), adoptableScene: verifiedScene,
        comparison: { verdict: 'similar', reason: 'The linework and framing are comparable.' } });
    const feedback = '  Keep the lantern shape  ';
    expect(render().refine(pageId, feedback, undefined, direction, allAttachments, { autoRefine: { maxAttempts: 5 } })).toBe(true);
    const ready = await waitForJob(render, queue => queue.jobs.some(job => job.status === 'review'));
    const job = ready.jobs[0];
    const expectedBasis = { workspaceId, pageId, language: 'en-US', caption: 'A small light.', scene: direction,
      instructions: 'Keep the lantern shape', originalImage: undefined, explicitUserInstructions: feedback, referenceImages: allAttachments };
    expect(transport.invoke.mock.calls[0]).toMatchObject(['storyboard_check_illustration', { request: { ...expectedBasis, mode: 'plan' } }]);
    expect(transport.invoke.mock.calls[0][1].request).not.toHaveProperty('comparisonImage');
    expect(transport.invoke.mock.calls[2]).toMatchObject(['storyboard_check_illustration', { request: { ...expectedBasis, mode: 'review',
      checklist: refinementChecks, candidateImage: candidateA } }]);
    expect(transport.invoke.mock.calls[2][1].request).not.toHaveProperty('comparisonImage');
    expect(transport.invoke.mock.calls[3]).toMatchObject(['storyboard_refine_page', { request: { candidateImage: candidateA,
      preparedScene: workingDelta, feedback: expect.stringContaining('Keep the lantern shape') } }]);
    for (const index of [1, 3]) expect(transport.invoke.mock.calls[index][1].request.attachments).toEqual(allAttachments);
    expect(transport.invoke.mock.calls[4]).toMatchObject(['storyboard_check_illustration', { request: { ...expectedBasis, mode: 'review',
      checklist: refinementChecks, candidateImage: candidateB, comparisonImage: candidateA } }]);
    expect(transport.invoke).toHaveBeenCalledTimes(5);
    expect(job).toMatchObject({ candidate: candidateB, proposedScene: verifiedScene, autoProgress: { attempt: 2, reason: 'passed' } });
    expect(notifications.notifyIllustrationReady).toHaveBeenCalledExactlyOnceWith(expect.any(Function), expect.objectContaining({
      workspaceId, jobId: job.id, bookName: 'Lantern', status: 'review', page: expect.objectContaining({ id: pageId }),
    }));
    expect(getProject().visible_images).not.toContain(candidateB);
    expect(apply).not.toHaveBeenCalled();
    transport.invoke.mockResolvedValueOnce(candidateB);
    await ready.accept(job);
    expect(notifications.notifyIllustrationReady).toHaveBeenCalledTimes(1);
    expect(apply).toHaveBeenCalledOnce();
    expect(apply).toHaveBeenCalledWith([{ type: 'edit', pageId, scene: verifiedScene },
      { type: 'artwork', pageId, filename: candidateB }], expect.any(String));
  });

  it.each([undefined, 'image-2'])('keeps the explicit first-draw manuscript scene for legacy or empty frame (%s)', async regionId => {
    const { render, pageId, apply, context } = setup(false);
    if (regionId) {
      apply([{ type: 'layout', pageId, preset: 'columns' }], context().lastModified);
      apply.mockClear();
    }
    const draft = 'The child crouches right of a lantern, facing a red paper umbrella.';
    transport.invoke.mockResolvedValueOnce({ filename: candidateA, scene: draft }).mockResolvedValueOnce(candidateA);
    expect(render().refine(pageId, '', undefined, draft, undefined, { regionId, preparedSceneIsDraft: true })).toBe(true);
    const ready = await waitForJob(render, queue => queue.jobs.some(job => job.status === 'review'));
    expect(ready.jobs[0]).toMatchObject({ candidate: candidateA, proposedScene: draft });
    expect(transport.invoke.mock.calls).toEqual([['storyboard_refine_page', expect.any(Object)]]);
    await expect(ready.accept(ready.jobs[0])).resolves.toBe(true);
    expect(apply.mock.lastCall?.[0]).toEqual(regionId ? [{ type: 'regionArtwork', pageId, regionId, filename: candidateA, scene: draft }]
      : [{ type: 'edit', pageId, scene: draft }, { type: 'artwork', pageId, filename: candidateA }]);
  });

  it.each(['stop', 'disconnect'] as const)('cancels only the in-flight native step and keeps the earlier candidate on %s without restarting', async (mode) => {
    const { render, pageId, connect } = setup(false);
    let reject: (error: Error) => void = () => {};
    const waiting = new Promise((_resolve, fail) => { reject = fail; });
    transport.invoke.mockResolvedValueOnce({ checks: refinementChecks })
      .mockResolvedValueOnce({ filename: candidateA }).mockResolvedValueOnce(refinementReview('fix'))
      .mockImplementationOnce(() => waiting).mockImplementationOnce(async () => { reject(new Error('CODEX_REQUEST_CANCELLED')); });
    expect(render().enqueue([{ type: 'illustrate', pageId, instructions: 'Change the position', autoRefine: { maxAttempts: 3 } }], selection)).toBe(1);
    const drawing = await waitForJob(render, queue => queue.jobs.some(job => job.autoProgress?.attempt === 2) && transport.invoke.mock.calls.length === 4);
    expect(notifications.notifyIllustrationReady).not.toHaveBeenCalled();
    const requestId = transport.invoke.mock.calls[3][1].request.requestId;
    if (mode === 'stop') {
      drawing.stopJob(drawing.jobs[0].id);
      expect(render().jobs[0]).toMatchObject({ status: 'drawing', stopState: 'stopping' });
    } else {
      connect(false);
      render();
    }
    const ready = await waitForJob(render, queue => queue.jobs.some(job => job.status === 'review'));
    expect(transport.invoke).toHaveBeenLastCalledWith('storyboard_cancel', { requestId });
    expect(ready.jobs[0]).toMatchObject({ candidate: candidateA, autoProgress: { phase: 'finished', attempt: 2,
      reason: mode === 'stop' ? 'stopped' : 'disconnected', attempts: [{ candidate: candidateA, status: 'reviewed' }] } });
    expect(ready.jobs[0].stopState).toBe(mode === 'stop' ? 'stopped' : undefined);
    expect(ready.paused).toBe(false);
    expect(notifications.notifyIllustrationReady).toHaveBeenCalledTimes(mode === 'stop' ? 0 : 1);
    connect(true);
    ready.resume();
    render();
    expect(transport.invoke).toHaveBeenCalledTimes(5);
  });

  it('retries a stopped reviewed run while retaining its original candidate and review', async () => {
    const { render, pageId, apply } = setup(false);
    const originRequestId = 'reviewed-request';
    let finishSecondRender!: (result: { filename: string; scene: string }) => void;
    transport.invoke.mockResolvedValueOnce({ checks: refinementChecks })
      .mockResolvedValueOnce({ filename: candidateA }).mockResolvedValueOnce(refinementReview('fix'))
      .mockImplementationOnce(() => new Promise(resolve => { finishSecondRender = resolve; })).mockResolvedValueOnce(undefined);
    expect(render().enqueue([{ type: 'illustrate', pageId, instructions: 'Change the position', originRequestId,
      autoRefine: { maxAttempts: 2 } }], selection)).toBe(1);
    const drawing = await waitForJob(render, queue => queue.jobs[0]?.autoProgress?.attempt === 2 && transport.invoke.mock.calls.length === 4);
    const { id } = drawing.jobs[0];
    drawing.stopJob(id);
    finishSecondRender({ filename: candidateB, scene: 'The lantern sits on the left.' });
    const stopped = await waitForJob(render, queue => queue.jobs[0]?.status === 'review');
    expect(stopped.jobs[0]).toMatchObject({ id, candidate: candidateA, stopState: 'stopped', autoProgress: { attempts: [
      { status: 'reviewed', candidate: candidateA }, { status: 'interrupted', candidate: candidateB, reason: 'stopped' },
    ] } });
    expect(stopped.getJobOutcome(originRequestId)).toMatchObject({ id, status: 'review', candidate: candidateA, recordedAttemptCount: 2 });
    expect(transport.invoke).toHaveBeenCalledTimes(5);
    transport.invoke.mockResolvedValueOnce({ checks: refinementChecks }).mockResolvedValueOnce({ filename: candidateC })
      .mockResolvedValueOnce(refinementReview('pass'));

    stopped.retry(stopped.jobs[0]);
    const retried = await waitForJob(render, queue => queue.jobs.some(job => job.candidate === candidateC));
    expect(retried.jobs[0]).toMatchObject({ id, status: 'kept', candidate: candidateA, stopState: 'stopped',
      autoProgress: stopped.jobs[0].autoProgress });
    expect(retried.jobs[1]).toMatchObject({ status: 'review', candidate: candidateC, retryRootId: id });
    expect(apply).not.toHaveBeenCalled();
  });

  it('does not resume a paid request after a workspace session is discarded', async () => {
    const { render, pageId } = setup(false);
    let finish: (result: unknown) => void = () => {};
    transport.invoke.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; })).mockResolvedValueOnce(undefined);
    expect(render().enqueue([{ type: 'illustrate', pageId, instructions: 'Add a lantern', autoRefine: { maxAttempts: 2 } }], selection)).toBe(1);
    await waitForJob(render, queue => queue.jobs.some(job => job.autoProgress?.phase === 'planning') && transport.invoke.mock.calls.length === 1);
    const { requestId } = transport.invoke.mock.calls[0][1].request;
    hooks.reset();
    expect(transport.invoke).toHaveBeenLastCalledWith('storyboard_cancel', { requestId });
    finish({ checks: refinementChecks });
    await Promise.resolve();
    expect(setup().render().jobs).toEqual([]);
    expect(transport.invoke).toHaveBeenCalledTimes(2);
    expect(notifications.notifyIllustrationReady).not.toHaveBeenCalled();
  });
});

const restyleChecks = [
  { id: 'check-1', dimension: 'structure', required: true, requirement: 'Keep the lantern at the midpoint of the bridge.' },
  { id: 'check-2', dimension: 'style', required: true, requirement: 'Use flatter shapes and chalk grain.' },
];
const frozenRestylePlan = {
  generationScene: 'A lantern at the midpoint of a bridge over the river.',
  styleDirection: 'Flat shapes and chalk grain.', assetDigest: 'b'.repeat(64),
};
const restyleReview = (styleStatus: 'fix' | 'pass') => ({
  checks: [
    { id: 'check-1', dimension: 'structure', status: 'pass', observation: 'The lantern is still centered on the bridge.' },
    { id: 'check-2', dimension: 'style', status: styleStatus, observation: styleStatus === 'fix' ? 'The finish is glossy.' : 'Dry chalk grain is visible.' },
  ],
  ...(styleStatus === 'fix' && { repairPrompt: 'Use a dry chalk texture.' }),
});

describe('continuous illustration edits', () => {
  const wideInstructions = 'Redraw five closely spaced running lanes winding past the school gate.';
  const wideScene = 'Five parallel lanes wind past the school gate, keeping the gate and children in their original positions.';
  const laneCheck = { id: 'check-2', dimension: 'structure', required: true, source: 'request', intent: 'change',
    quote: wideInstructions, requirement: wideInstructions } as const;
  const lanePass = { id: laneCheck.id, dimension: laneCheck.dimension, status: 'pass', observation: 'Five connected lanes are visible.' };
  const widePlan = { checks: [laneCheck], continuityPlan: { scene: wideScene, editStrategy: 'full', baselinePassedIds: [] } };

  it('draws one coherent full-frame visual change by default and waits for explicit adoption', async () => {
    const { render, pageId, apply, getProject, context } = setup();
    expect(render().protectsUnchangedAreas(pageId)).toBe(false);
    transport.invoke.mockResolvedValueOnce(widePlan).mockResolvedValueOnce({ filename: candidateA, scene: wideScene })
      .mockResolvedValueOnce({ checks: [lanePass] });
    const stage = render().prepareRequests([{ type: 'illustrate', pageId, instructions: wideInstructions,
      explicitUserInstructions: wideInstructions }], selection);
    expect(stage?.()).toBe(1);
    const ready = await waitForJob(render, queue => queue.jobs[0]?.status === 'review');
    expect(ready.jobs[0]).toMatchObject({ candidate: candidateA, autoProgress: { editScope: 'full', reason: 'passed' } });
    expect(transport.invoke.mock.calls).toMatchObject([
      ['storyboard_check_illustration', { request: { mode: 'plan', pageId, originalImage: 'approved.png' } }],
      ['storyboard_refine_page', { request: { pageId, expectedLastModified: context().lastModified, sourceImage: 'approved.png',
        feedback: wideInstructions, explicitUserInstructions: wideInstructions, preparedScene: wideScene } }],
      ['storyboard_check_illustration', { request: { mode: 'review', pageId, candidateImage: candidateA, scene: wideScene } }],
    ]);
    for (const [, { request }] of transport.invoke.mock.calls) expect(request).not.toHaveProperty('protectUnchangedAreas');
    expect(transport.invoke.mock.calls[1][1].request).not.toHaveProperty('editRect');
    expect(getProject().visible_images[1]).toBe('approved.png');
    expect(apply).not.toHaveBeenCalled();
  });

  it('redraws a linked track, pose and sign as one whole image per attempt even when plan and repair suggest crops', async () => {
    const { render, pageId, apply, getProject, context } = setup();
    const directions = [wideInstructions, 'Show the boy picking himself up.', 'Raise the school sign and fence.'];
    const instructions = directions.join(' ');
    const scene = 'The boy picks himself up by five winding lanes in front of a raised school sign and fence.';
    const checks = directions.map((quote, index) => ({ ...laneCheck, id: `check-${index + 1}`, quote, requirement: quote }));
    const proposedPatches = [
      { x: .14, y: .04, width: .22, height: .9 },
      { x: .42, y: .23, width: .17, height: .38 },
      { x: .69, y: .1, width: .23, height: .36 },
    ].map((rect, index) => ({ rect, instruction: directions[index] }));
    const finalChecks = checks.map(({ id, dimension }) => ({ id, dimension, status: 'pass', observation: 'Matches in the unified picture.' }));
    transport.invoke.mockResolvedValueOnce({ checks, continuityPlan: { scene, editStrategy: 'local', localEdits: proposedPatches, baselinePassedIds: [] } })
      .mockResolvedValueOnce({ scene, filename: candidateA })
      .mockResolvedValueOnce({ checks: [finalChecks[0], { ...finalChecks[1], status: 'fix', observation: 'The mouth appears twice.' }, finalChecks[2]],
        repairPrompt: 'Draw a single coherent face in the new pose.', editRect: proposedPatches[1].rect })
      .mockResolvedValueOnce({ scene, filename: candidateB })
      .mockResolvedValueOnce({ checks: finalChecks, comparison: { verdict: 'better', reason: 'The boy has one clear expression.' } });
    expect(render().refine(pageId, instructions, undefined, undefined, undefined, { autoRefine: { maxAttempts: 2 } })).toBe(true);
    const ready = await waitForJob(render, queue => queue.jobs[0]?.status === 'review');
    expect(ready.jobs[0]).toMatchObject({ candidate: candidateB, autoProgress: { reason: 'passed', editScope: 'full',
      attempts: [{ candidate: candidateA }, { candidate: candidateB }] } });
    const renders = transport.invoke.mock.calls.filter(([command]) => command === 'storyboard_refine_page');
    expect(renders).toHaveLength(2);
    expect(renders[1][1].request.feedback).toContain('Draw a single coherent face in the new pose.');
    for (const [, { request }] of renders) {
      expect(request).toMatchObject({ sourceImage: 'approved.png', pageId, preparedScene: scene, expectedLastModified: context().lastModified });
      expect(request).not.toHaveProperty('editRect');
      expect(request).not.toHaveProperty('localEdits');
      expect(request).not.toHaveProperty('protectUnchangedAreas');
    }
    expect(transport.invoke).toHaveBeenCalledTimes(5);
    expect(getProject().visible_images[1]).toBe('approved.png');
    expect(apply).not.toHaveBeenCalled();
  });

  it.each(['pass', 'fix'] as const)('uses the exact selected draft for one explicit full-frame preview with %s review', async verdict => {
    const { render, pageId, apply, getProject, context } = setup();
    apply([{ type: 'illustrationLocks', pageId, image: 'approved.png', locks: [keptDetail.requirement] }], context().lastModified);
    apply([{ type: 'illustrationBaseline', pageId, reference: pinnedReference }], context().lastModified);
    apply.mockClear();
    const saved = getProject();
    const lock = { ...keptDetail, source: 'locked' };
    transport.invoke.mockResolvedValueOnce({ ...continuityPlan(), checks: [lock] })
      .mockResolvedValueOnce({ filename: candidateA, scene: originalScene })
      .mockResolvedValueOnce({ ...passingContinuity, baselineAssessment: baselineAssessment() });
    expect(render().refine(pageId, 'First reviewed draft.')).toBe(true);
    const starting = await waitForJob(render, queue => queue.jobs[0]?.status === 'review');
    const base = starting.jobs[0];
    starting.setProtectUnchangedAreas(pageId, undefined, true);
    const protectedPlan = { checks: [lock, laneCheck], continuityPlan: { ...widePlan.continuityPlan, baselinePassedIds: [lock.id] } };
    transport.invoke.mockResolvedValueOnce(protectedPlan);
    expect(starting.refine(pageId, wideInstructions, base, undefined, [attached], { autoRefine: { maxAttempts: 5 } })).toBe(true);
    const stopped = await waitForJob(render, queue => queue.jobs[1]?.status === 'failed');
    const held = stopped.jobs[1];
    expect(held).toMatchObject({ autoProgress: { editScope: 'hold', reason: 'blocked', attempt: 0, attempts: [] } });
    expect(transport.invoke.mock.calls[3]).toMatchObject(['storyboard_check_illustration', { request: { mode: 'plan', protectUnchangedAreas: true } }]);
    stopped.retry(held);
    render();
    expect(transport.invoke).toHaveBeenCalledTimes(4);

    transport.invoke.mockResolvedValueOnce(protectedPlan).mockResolvedValueOnce({ filename: candidateB, scene: wideScene })
      .mockResolvedValueOnce({ checks: [passingContinuity.checks[0], { ...lanePass, status: verdict }], baselineAssessment: baselineAssessment(),
        ...(verdict === 'fix' && { repairPrompt: 'Reconnect the far ends of the lanes.' }) });
    stopped.tryFullFramePreview(held);
    stopped.tryFullFramePreview(held);
    const preview = await waitForJob(render, queue => queue.jobs[1]?.autoProgress?.phase === 'finished');
    expect(preview.jobs[1]).toMatchObject({ id: held.id, status: verdict === 'pass' ? 'review' : 'failed',
      autoProgress: { attempt: 1, editScope: 'full', attempts: [{ candidate: candidateB }] } });
    expect(preview.jobs[0]).toMatchObject({ id: base.id, candidate: candidateA, status: 'review' });
    expect(preview.protectsUnchangedAreas(pageId)).toBe(true);
    expect(transport.invoke.mock.calls.slice(4)).toMatchObject([
      ['storyboard_check_illustration', { request: { mode: 'plan', continuityPreview: 'fullFrame', originalImage: 'approved.png',
        draftImage: candidateA, explicitUserInstructions: wideInstructions, referenceImages: [attached] } }],
      ['storyboard_refine_page', { request: { pageId, candidateImage: candidateA, sourceImage: undefined,
        explicitUserInstructions: wideInstructions, feedback: wideInstructions, preparedScene: wideScene, attachments: [attached] } }],
      ['storyboard_check_illustration', { request: { mode: 'review', continuityPreview: 'fullFrame', originalImage: 'approved.png',
        draftImage: candidateA, candidateImage: candidateB, explicitUserInstructions: wideInstructions, checklist: [lock, laneCheck] } }],
    ]);
    for (const [, { request }] of transport.invoke.mock.calls.slice(4)) expect(request).not.toHaveProperty('protectUnchangedAreas');
    if (verdict === 'fix') {
      expect(preview.jobs[1].manualAdoptionAvailable).toBe(true);
      await expect(preview.accept(preview.jobs[1])).resolves.toBe(false);
    }
    expect(getProject()).toBe(saved);
    expect(apply).not.toHaveBeenCalled();
  });

  it('keeps true ambiguity at zero draws and rejects a stale preview plan even with a pin', async () => {
    const { render, pageId, apply, context } = setup();
    apply([{ type: 'illustrationBaseline', pageId, reference: pinnedReference }], context().lastModified);
    apply.mockClear();
    const holdPlan = { ...widePlan, continuityPlan: { ...widePlan.continuityPlan, editStrategy: 'hold' } };
    transport.invoke.mockResolvedValueOnce(holdPlan);
    expect(render().refine(pageId, wideInstructions)).toBe(true);
    const ordinary = await waitForJob(render, queue => queue.jobs[0]?.status === 'failed');
    ordinary.tryFullFramePreview(ordinary.jobs[0]);
    render();
    expect(transport.invoke).toHaveBeenCalledTimes(1);

    ordinary.setProtectUnchangedAreas(pageId, undefined, true);
    transport.invoke.mockResolvedValueOnce(holdPlan).mockResolvedValueOnce(holdPlan);
    expect(render().refine(pageId, wideInstructions)).toBe(true);
    const initial = await waitForJob(render, queue => queue.jobs[0]?.status === 'failed');
    initial.tryFullFramePreview(initial.jobs[0]);
    const unconfirmed = await waitForJob(render, queue => queue.jobs[0]?.autoProgress?.reason === 'blocked');
    unconfirmed.tryFullFramePreview(unconfirmed.jobs[0]);
    expect(transport.invoke).toHaveBeenCalledTimes(3);

    let resolvePlan!: (plan: typeof widePlan) => void;
    transport.invoke.mockResolvedValueOnce(holdPlan).mockImplementationOnce(() => new Promise(resolve => { resolvePlan = resolve; }));
    expect(render().refine(pageId, wideInstructions)).toBe(true);
    const next = await waitForJob(render, queue => queue.jobs[0]?.status === 'failed');
    next.tryFullFramePreview(next.jobs[0]);
    await waitForJob(render, () => transport.invoke.mock.calls.length === 5);
    apply([{ type: 'edit', pageId, scene: 'A different scene during the preview plan.' }], context().lastModified);
    apply.mockClear();
    resolvePlan(widePlan);
    const stale = await waitForJob(render, queue => Boolean(queue.jobs[0]?.error?.includes('studio.staleImage')));
    expect(stale.jobs[0]).toMatchObject({ status: 'failed', autoProgress: { attempt: 0, reason: 'error', attempts: [] } });
    expect(transport.invoke.mock.calls.every(([command]) => command === 'storyboard_check_illustration')).toBe(true);
    expect(apply).not.toHaveBeenCalled();
  });

  it('sends the patch set once, reviews the combined candidate once, and adopts only that candidate in its target frame', async () => {
    const { render, pageId, apply, getProject, context } = setup();
    const regionId = 'image-1';
    apply([{ type: 'layout', pageId, preset: 'columns' }], context().lastModified);
    apply.mockClear();
    const revision = context().lastModified;
    render().setProtectUnchangedAreas(pageId, regionId, true);
    transport.invoke.mockResolvedValueOnce(splitPlan).mockResolvedValueOnce({ filename: candidateA, scene: originalScene, editRects })
      .mockResolvedValueOnce({ comparison: { verdict: 'similar', reason: 'The two patches blend into the starting image.' },
        checks: splitChecks.map(({ id, dimension }) => ({ id, dimension, status: 'pass', observation: 'Seen in the combined image.' })) });
    expect(render().refine(pageId, splitFeedback, undefined, undefined, [attached], { regionId, autoRefine: { maxAttempts: 4 } })).toBe(true);
    const ready = await waitForJob(render, queue => queue.jobs[0]?.status === 'review');
    expect(ready.jobs[0]).toMatchObject({ candidate: candidateA, autoProgress: { reason: 'passed', editScope: 'split', attempts: [{ editRects }] } });
    expect(transport.invoke.mock.calls).toMatchObject([
      ['storyboard_check_illustration', { request: { mode: 'plan', continuity: true, regionId, originalImage: 'approved.png',
        explicitUserInstructions: splitFeedback, referenceImages: [attached] } }],
      ['storyboard_refine_page', { request: { sourceImage: 'approved.png', candidateImage: undefined, expectedLastModified: revision,
        regionTarget: { pageId, regionId }, localEdits, protectUnchangedAreas: true, attachments: [attached] } }],
      ['storyboard_check_illustration', { request: { mode: 'review', continuity: true, regionId, checklist: splitChecks,
        originalImage: 'approved.png', candidateImage: candidateA, explicitUserInstructions: splitFeedback, referenceImages: [attached] } }],
    ]);
    expect(transport.invoke.mock.calls[1][1].request).not.toHaveProperty('editRect');
    expect(transport.invoke.mock.calls[2][1].request).not.toHaveProperty('comparisonImage');
    expect(getPageComposition(getProject(), pageId)?.image_regions[0].source).toBe('approved.png');
    expect(apply).not.toHaveBeenCalled();
    transport.invoke.mockResolvedValueOnce(candidateA);
    await expect(ready.accept(ready.jobs[0])).resolves.toBe(true);
    expect(apply).toHaveBeenCalledExactlyOnceWith([{ type: 'regionArtwork', pageId, regionId, filename: candidateA,
      continuityRequirements: splitChecks.map(check => check.requirement) }], revision);
    expect(getPageComposition(getProject(), pageId)?.image_regions.map(region => region.source)).toEqual([candidateA, undefined]);
  });

  it.each([
    { editRects: undefined },
    { editRects: [editRects[0]] },
    { editRects: [...editRects].reverse() },
    { editRects: [editRects[0], { ...editRects[1], width: editRects[1].width + .01 }] },
    { editRects, editRect: editRects[0] },
  ])('rejects a draw with a missing, altered or ambiguous patch receipt (%j)', async receipt => {
    const { render, pageId, apply, getProject } = setup();
    render().setProtectUnchangedAreas(pageId, undefined, true);
    transport.invoke.mockResolvedValueOnce(splitPlan).mockResolvedValueOnce({ filename: candidateA, scene: originalScene, ...receipt });
    expect(render().refine(pageId, splitFeedback)).toBe(true);
    const failed = await waitForJob(render, queue => queue.jobs[0]?.status === 'failed');
    expect(failed.jobs[0]).toMatchObject({ error: expect.stringContaining('ILLUSTRATION_LOCAL_EDIT_UNCONFIRMED'),
      autoProgress: { reason: 'error', editScope: 'split', attempts: [] } });
    expect(failed.jobs[0].candidate).toBeUndefined();
    expect(transport.invoke).toHaveBeenCalledTimes(2);
    expect(getProject().visible_images[1]).toBe('approved.png');
    expect(apply).not.toHaveBeenCalled();
  });

  it('keeps the starting artwork when one patch is uncertain and preserves the exact manual adoption action', async () => {
    const { render, pageId, apply, getProject, context } = setup();
    const revision = context().lastModified;
    render().setProtectUnchangedAreas(pageId, undefined, true);
    transport.invoke.mockResolvedValueOnce(splitPlan).mockResolvedValueOnce({ filename: candidateA, scene: originalScene, editRects })
      .mockResolvedValueOnce({ comparison: { verdict: 'uncertain', reason: 'The pebble is obscured.' },
        checks: splitChecks.map(({ id, dimension }, index) => ({ id, dimension, status: index ? 'uncertain' : 'pass', observation: 'Examined.' })),
        repairPrompt: 'Try the pebble again.', adoptableScene: 'Unconfirmed replacement scene.' });
    expect(render().refine(pageId, splitFeedback, undefined, undefined, undefined, { autoRefine: { maxAttempts: 4 } })).toBe(true);
    const failed = await waitForJob(render, queue => queue.jobs[0]?.status === 'failed');
    const job = failed.jobs[0];
    expect(job).toMatchObject({ manualAdoptionAvailable: true, autoProgress: { reason: 'blocked', editScope: 'split',
      attempts: [{ candidate: candidateA, decision: 'unconfirmed' }] } });
    await expect(failed.accept(job)).resolves.toBe(false);
    expect(transport.invoke).toHaveBeenCalledTimes(3);
    expect(apply).not.toHaveBeenCalled();
    expect(getProject().visible_images[1]).toBe('approved.png');
    transport.invoke.mockResolvedValueOnce(candidateA);
    await expect(failed.acceptRenderedAttempt(job.id, 1, candidateA)).resolves.toBe(true);
    expect(apply).toHaveBeenCalledExactlyOnceWith([{ type: 'artwork', pageId, filename: candidateA }], revision);
    expect(getProject().storyboard?.scenes[pageId]).toBe(originalScene);
  });

  it('takes a reviewed restyle draft without adoption and restarts a full-frame retry from the unchanged approved artwork', async () => {
    const { render, pageId, apply, getProject, context } = setup();
    apply([{ type: 'style', style: 'Dry chalk.' }], context().lastModified);
    apply.mockClear();
    transport.invoke.mockResolvedValueOnce({ checks: restyleChecks, restylePlan: frozenRestylePlan })
      .mockResolvedValueOnce({ filename: candidateA }).mockResolvedValueOnce(restyleReview('pass'));
    expect(render().enqueue([{ type: 'illustrate', pageId, instructions: '', review: true,
      restyle: { styleSource: 'project', maxAttempts: 2 } }], selection)).toBe(1);
    const ready = await waitForJob(render, queue => queue.jobs.some(job => job.candidate === candidateA));
    const base = ready.jobs[0];
    const change = { id: 'check-2', requirement: 'Make the light blue.', required: true, dimension: 'structure' };
    const checklist = [keptDetail, change];
    const normalized = 'A lantern with blue light remains in the same position.';
    const visual = (status: 'pass' | 'fix') => ({ checks: [passingContinuity.checks[0],
      { id: change.id, dimension: change.dimension, status, observation: status === 'fix' ? 'The light is still white.' : 'The light is blue.' }],
    ...(status === 'fix' && { repairPrompt: 'Restore the blue light while retaining the lantern.' }) });
    transport.invoke.mockResolvedValueOnce({ checks: checklist, continuityPlan: { scene: normalized, baselinePassedIds: [keptDetail.id] } })
      .mockResolvedValueOnce({ filename: candidateB, scene: normalized }).mockResolvedValueOnce(visual('fix'))
      .mockResolvedValueOnce({ filename: candidateC, scene: normalized }).mockResolvedValueOnce({
        ...visual('pass'), comparison: { verdict: 'better', reason: 'The blue light reads clearly on the bridge.' },
      });
    const feedback = 'Make the light blue.';
    expect(ready.refine(pageId, feedback, base, undefined, allAttachments)).toBe(true);
    const final = await waitForJob(render, queue => queue.jobs.some(job => job.candidate === candidateC));
    expect(final.jobs.find(job => job.id === base.id)?.candidate).toBe(candidateA);
    expect(final.jobs.some(job => job.candidate === candidateB)).toBe(false);
    expect(transport.invoke.mock.calls.slice(3)).toMatchObject([
      ['storyboard_check_illustration', { request: { continuity: true, mode: 'plan', originalImage: 'approved.png', draftImage: candidateA,
        explicitUserInstructions: feedback, referenceImages: allAttachments } }],
      ['storyboard_refine_page', { request: { candidateImage: candidateA, sourceImage: undefined, preparedScene: normalized, attachments: allAttachments } }],
      ['storyboard_check_illustration', { request: { continuity: true, mode: 'review', checklist, candidateImage: candidateB,
        scene: normalized, originalImage: 'approved.png', draftImage: candidateA, explicitUserInstructions: feedback, referenceImages: allAttachments } }],
      ['storyboard_refine_page', { request: { candidateImage: undefined, sourceImage: 'approved.png', preparedScene: normalized,
        feedback: expect.stringContaining('Restore the blue light'), attachments: allAttachments } }],
      ['storyboard_check_illustration', { request: { continuity: true, mode: 'review', checklist, candidateImage: candidateC, comparisonImage: candidateB,
        scene: normalized, originalImage: 'approved.png', draftImage: candidateA, explicitUserInstructions: feedback, referenceImages: allAttachments } }],
    ]);
    expect(transport.invoke.mock.calls[5][1].request).not.toHaveProperty('comparisonImage');
    expect(apply).not.toHaveBeenCalled();
    expect(getProject().visible_images).toContain('approved.png');
  });

  it('promotes only a confirmed tall protected crop and stores the exact region, image and passed structural requirements together', async () => {
    const { render, pageId, apply, getProject, context } = setup();
    apply([{ type: 'layout', pageId, preset: 'columns' }], context().lastModified);
    apply.mockClear();
    const regionId = 'image-1';
    const editRect = { x: .14, y: .04, width: .22, height: .9 };
    const normalized = 'Use the adopted picture as the only base. Change only the flame.';
    const verifiedScene = 'A lantern hangs from a dark post at the left edge. Its flame casts a blue glow over the river.';
    const start = { type: 'illustrate' as const, pageId, regionId, instructions: 'Only change the flame.', autoRefine: { maxAttempts: 1 } };
    const checks = [keptDetail, { id: 'check-2', dimension: 'style', required: true, requirement: 'Match the surrounding texture.' }];
    const plan = { checks, continuityPlan: { scene: normalized, baselinePassedIds: [keptDetail.id], editStrategy: 'local', editRect } };
    render().setProtectUnchangedAreas(pageId, regionId, true);
    expect(render().protectsUnchangedAreas(pageId, regionId)).toBe(true);
    expect(render().protectsUnchangedAreas(pageId, 'image-2')).toBe(false);
    expect(render().protectsUnchangedAreas(pageId)).toBe(false);
    transport.invoke.mockResolvedValueOnce(plan).mockResolvedValueOnce({ filename: candidateA, scene: normalized });
    expect(render().prepareRequests([start], selection)?.()).toBe(1);
    const failed = await waitForJob(render, queue => queue.jobs.some(job => job.status === 'failed'));
    expect(failed.jobs[0].error).toContain('ILLUSTRATION_LOCAL_EDIT_UNCONFIRMED');
    expect(failed.jobs[0].candidate).toBeUndefined();
    expect(transport.invoke).toHaveBeenCalledTimes(2);
    expect(apply).not.toHaveBeenCalled();

    failed.setProtectUnchangedAreas(pageId, regionId, false);

    transport.invoke.mockResolvedValueOnce(plan).mockResolvedValueOnce({ filename: candidateB, scene: normalized, editRect })
      .mockResolvedValueOnce({ checks: [passingContinuity.checks[0], { id: 'check-2', dimension: 'style', status: 'pass', observation: 'The edge matches.' }],
        adoptableScene: verifiedScene });
    failed.retry(failed.jobs[0]);
    const verified = await waitForJob(render, queue => queue.jobs.some(job => job.status === 'review'));
    expect(verified.jobs[0]).toMatchObject({ candidate: candidateB, continuity: { maxAttempts: 1 },
      autoProgress: { reason: 'passed', editScope: 'local', best: { editRect } } });
    const revision = context().lastModified;
    expect(transport.invoke.mock.calls[3]).toMatchObject(['storyboard_refine_page', { request: { pageId, regionTarget: { regionId },
      expectedLastModified: revision, editRect, sourceImage: 'approved.png', protectUnchangedAreas: true } }]);
    transport.invoke.mockResolvedValueOnce(candidateB);
    await expect(verified.accept(verified.jobs[0])).resolves.toBe(true);
    expect(apply).toHaveBeenCalledExactlyOnceWith([{ type: 'regionArtwork', pageId, regionId, filename: candidateB, scene: verifiedScene,
      continuityRequirements: [keptDetail.requirement] }], revision);
    expect(getProject().storyboard?.illustration_continuity).toEqual({ [pageId]: { [regionId]: {
      image: candidateB, requirements: [keptDetail.requirement],
    } } });
  });

  it('retains the exact reviewed scene when a later render regresses and draws a fresh image from that saved description', async () => {
    const { render, pageId, apply, getProject, context, update } = setup();
    const planDelta = 'Use the earlier blue image as the only base. Change only the flame.';
    const repairDelta = 'Use the same untouched source. Fix the new paint texture.';
    const scene = 'A wide side view of the river shows a round lantern on a left-hand post and a blue flame reflecting in the water.';
    const style = { id: 'check-2', dimension: 'style', required: true, requirement: 'Grain matches the current art direction.' };
    const checks = [keptDetail, style];
    const observedStyle = { id: style.id, dimension: style.dimension, status: 'fix', observation: 'The texture is glossy.' };
    transport.invoke.mockResolvedValueOnce({ checks, continuityPlan: { scene: planDelta, baselinePassedIds: [] } })
      .mockResolvedValueOnce({ filename: candidateA, scene: planDelta })
      .mockResolvedValueOnce({ checks: [passingContinuity.checks[0], observedStyle], repairPrompt: repairDelta, adoptableScene: scene })
      .mockResolvedValueOnce({ filename: candidateB, scene: planDelta })
      .mockResolvedValueOnce({ checks: [{ ...passingContinuity.checks[0], status: 'uncertain', observation: 'The round frame is obscured.' },
        { ...observedStyle, status: 'pass', observation: 'Grain now matches.' }], adoptableScene: 'A square lantern on the right bank.' });
    expect(render().refine(pageId, 'Give the lantern a blue flame.')).toBe(true);
    const ready = await waitForJob(render, queue => queue.jobs.some(job => job.status === 'review'));
    const job = ready.jobs[0];
    expect(job).toMatchObject({ candidate: candidateA, proposedScene: scene,
      autoProgress: { best: { attempt: 1, review: { adoptableScene: scene } }, attempts: [
        { candidate: candidateA, decision: 'eligible' }, { candidate: candidateB, decision: 'unconfirmed', regressed: [] },
      ] },
    });
    expect(transport.invoke.mock.calls[3]).toMatchObject(['storyboard_refine_page', { request: { feedback: expect.stringContaining(repairDelta) } }]);
    transport.invoke.mockResolvedValueOnce(candidateA);
    await expect(ready.accept(job)).resolves.toBe(true);
    expect(getProject().storyboard?.scenes[pageId]).toBe(scene);
    expect(apply.mock.lastCall?.[0][0]).toEqual({ type: 'edit', pageId, scene });

    update(clearPageArtwork(getProject(), context().pages.find(page => page.id === pageId)!.index));
    transport.invoke.mockResolvedValueOnce({ filename: candidateC });
    expect(render().enqueue([{ type: 'illustrate', pageId, instructions: 'Draw this page from scratch.', review: true }], selection)).toBe(1);
    await waitForJob(render, queue => queue.jobs.some(job => job.candidate === candidateC));
    expect(transport.invoke).toHaveBeenLastCalledWith('storyboard_illustrate', expect.objectContaining({ sourceImage: undefined,
      instructions: expect.stringContaining(`Scene:\n${scene}`),
    }));
    const request = transport.invoke.mock.lastCall?.[1];
    expect(request.instructions).not.toContain(planDelta);
    expect(request.instructions).not.toContain(repairDelta);
  });

  it('allows image adoption with no verified scene and preserves authored direction despite a captured manual draft', async () => {
    const authored = 'A child on a riverbank holds a lantern and looks toward the bridge.';
    const { render, pageId, apply, getProject } = setup(true, authored);
    const draft = { base: authored, text: 'A child crouches beside a round lantern and looks toward the bridge.' };
    const delta = 'Keep the entire old picture. Change only the action.';
    transport.invoke.mockResolvedValueOnce(continuityPlan(delta))
      .mockResolvedValueOnce({ filename: candidateA, scene: delta })
      .mockResolvedValueOnce({ ...passingContinuity, adoptableScene: null });
    expect(render().refine(pageId, 'Use this new pose.', undefined, draft.text, undefined, { preparedSceneIsDraft: true,
      capturedDraft: draft, autoRefine: { maxAttempts: 1 } })).toBe(true);
    const ready = await waitForJob(render, queue => queue.jobs.some(job => job.status === 'review'));
    expect(ready.jobs[0].proposedScene).toBeUndefined();
    expect(ready.jobs[0].continuity?.draft).toEqual(draft);
    transport.invoke.mockResolvedValueOnce(candidateA);
    await expect(ready.accept(ready.jobs[0])).resolves.toBe(true);
    expect(apply.mock.lastCall?.[0]).toEqual([{ type: 'artwork', pageId, filename: candidateA, continuityRequirements: [keptDetail.requirement] }]);
    expect(getProject().storyboard?.scenes[pageId]).toBe(authored);
    expect(render().jobs[0].continuity?.draft).toEqual(draft);
  });

  it('invalidates a ready candidate when only the preset sample changes', async () => {
    const { render, pageId, update, getProject, apply } = setup();
    const sample = `style-ref-${'a'.repeat(64)}.png`;
    const replacement = `style-ref-${'f'.repeat(64)}.png`;
    update({ storyboard: { ...getProject().storyboard!, style: 'Identical prompt', preset_style_sample: sample, references: [attached, sample] } });
    mockContinuousResult(candidateA);
    expect(render().refine(pageId, 'Use the new palette.')).toBe(true);
    const ready = await waitForJob(render, queue => queue.jobs.some(job => job.status === 'review'));
    expect(transport.invoke.mock.calls[1][1].request.references).toEqual([sample, attached]);
    update({ storyboard: { ...getProject().storyboard!, preset_style_sample: replacement } });
    const changed = render();
    expect(changed.jobs[0]).toMatchObject({ stale: true, candidate: candidateA });
    await expect(changed.accept(ready.jobs[0])).resolves.toBe(false);
    expect(apply).not.toHaveBeenCalled();
    expect(transport.invoke).toHaveBeenCalledTimes(3);
  });
});

describe('conversation restyles', () => {
  it.each([true, false])('records an adopted pinned typed restyle only when its full review passes (%s)', async passed => {
    const { render, pageId, apply, context } = setup();
    apply([{ type: 'style', style: 'Dry chalk.' }], context().lastModified);
    apply([{ type: 'illustrationBaseline', pageId, reference: pinnedReference }], context().lastModified);
    transport.invoke.mockResolvedValueOnce({ checks: restyleChecks, restylePlan: frozenRestylePlan })
      .mockResolvedValueOnce({ filename: candidateA }).mockResolvedValueOnce({ ...restyleReview('pass'),
        baselineAssessment: baselineAssessment(passed ? 'pass' : 'uncertain') });
    expect(render().enqueue([{ type: 'illustrate', pageId, instructions: 'Use the project style.', review: true,
      restyle: { styleSource: 'project', maxAttempts: 2 } }], selection)).toBe(1);
    const completed = await waitForJob(render, queue => queue.jobs[0]?.status === (passed ? 'review' : 'failed'));
    const job = completed.jobs[0];
    transport.invoke.mockResolvedValueOnce(candidateA);
    expect(await (passed ? completed.accept(job) : completed.acceptRenderedAttempt(job.id, 1, candidateA))).toBe(true);
    expect(render().baselineFor(pageId)).toEqual({ reference: pinnedReference, ...(passed && { accepted_restyle: true }) });
    const changes = passed ? { baselineChanges: { reference: pinnedReference, quotes: [], acceptedRestyle: true } } : {};
    expect(apply.mock.lastCall?.[0]).toContainEqual({ type: 'artwork', pageId, filename: candidateA, ...changes,
      ...(passed && { continuityRequirements: [restyleChecks[0].requirement] }) });
  });

  it('can manually adopt the earlier rejected round even after a reviewed retry and records that exact conversation result', async () => {
    const { render, pageId, apply, getProject, context } = setup();
    apply([{ type: 'style', style: 'Dry chalk.' }], context().lastModified);
    apply.mockClear();
    const rejected = restyleReview('fix');
    rejected.checks[0] = { ...rejected.checks[0], status: 'fix', observation: 'The lantern moved to the edge of the bridge.' };
    const plan = { checks: restyleChecks, restylePlan: frozenRestylePlan, baselinePassedIds: [restyleChecks[0].id] };
    transport.invoke.mockResolvedValueOnce(plan)
      .mockResolvedValueOnce({ filename: candidateA }).mockResolvedValueOnce(rejected)
      .mockResolvedValueOnce({ filename: candidateB }).mockResolvedValueOnce({
        ...rejected, comparison: { verdict: 'worse', reason: 'The lantern and figures are harder to read.' },
      });
    const originRequestId = 'restyle-turn';
    expect(render().enqueue([{ type: 'illustrate', pageId, instructions: 'Use the book style.', review: true, originRequestId,
      restyle: { styleSource: 'project', maxAttempts: 2 } }], selection)).toBe(1);
    const completed = await waitForJob(render, queue => queue.jobs[0]?.status === 'failed');
    const old = completed.jobs[0];
    expect(old.autoProgress).toMatchObject({ reason: 'limit', preferred: { candidate: candidateA }, attempts: [
      { candidate: candidateA, decision: 'regressed', attempt: 1 },
      { candidate: candidateB, decision: 'regressed', attempt: 2 },
    ] });
    expect(completed.getJobOutcome(originRequestId)).toMatchObject({ recordedAttemptCount: 2 });
    expect(completed.getJobOutcome(originRequestId)?.autoProgress).toBeUndefined();
    expect(completed.getReviewCandidate(pageId, old.id)).toBeUndefined();
    await expect(completed.accept(old)).resolves.toBe(false);
    expect(apply).not.toHaveBeenCalled();
    expect(getProject().visible_images).toContain('approved.png');
    expect(notifications.notifyIllustrationReady).not.toHaveBeenCalled();

    transport.invoke.mockResolvedValueOnce(plan)
      .mockResolvedValueOnce({ filename: candidateC }).mockResolvedValueOnce(restyleReview('pass'));
    completed.retry(old);
    const duringRetry = render();
    expect(duringRetry.jobs.find(job => job.id === old.id)).toMatchObject({ status: 'kept', autoProgress: old.autoProgress });
    expect(duringRetry.jobs.find(job => job.id === old.id)?.manualAdoptionAvailable).toBeUndefined();
    await expect(duringRetry.acceptRenderedAttempt(old.id, 1, candidateA)).resolves.toBe(false);
    const target = { pageId, workspaceId, language: 'en-US' };
    expect(illustrationJobForResult(duringRetry.jobs, originRequestId, target)?.id).toBe(old.id);
    const retried = await waitForJob(render, queue => queue.jobs.some(job => job.candidate === candidateC));
    expect(illustrationJobForResult(retried.jobs, originRequestId, target)).toMatchObject({ retryRootId: old.id, candidate: candidateC });
    expect(illustrationJobForResult(retried.jobs, 'another-turn', target)).toBeUndefined();
    expect(illustrationJobForResult(retried.jobs, originRequestId, { ...target, language: 'zh-CN' })).toBeUndefined();
    const retriedJob = retried.jobs.find(job => job.candidate === candidateC)!;
    await expect(retried.acceptRenderedAttempt(retriedJob.id, 1, candidateC)).resolves.toBe(false);
    await expect(retried.acceptRenderedAttempt(old.id, 2, candidateA)).resolves.toBe(false);
    expect(apply).not.toHaveBeenCalled();

    const completedNoticeCount = notifications.notifyIllustrationReady.mock.calls.length;
    const originalScript = getProject().languages;
    transport.invoke.mockResolvedValueOnce(candidateA);
    await expect(retried.acceptRenderedAttempt(old.id, 1, candidateA)).resolves.toBe(true);
    expect(transport.invoke).toHaveBeenLastCalledWith('storyboard_promote', { workspaceId, filename: candidateA });
    expect(apply).toHaveBeenCalledExactlyOnceWith([{ type: 'artwork', pageId, filename: candidateA }], expect.any(String));
    expect(getProject().storyboard?.scenes[pageId]).toBe(originalScene);
    expect(getProject().storyboard?.illustration_continuity).toBeUndefined();
    expect(getProject().languages).toEqual(originalScript);
    expect(notifications.notifyIllustrationReady).toHaveBeenCalledTimes(completedNoticeCount);
    const applied = render();
    expect(applied.jobs.find(job => job.id === old.id)).toMatchObject({ status: 'applied', candidate: candidateA,
      manualAdoptedAttempt: 1, autoProgress: old.autoProgress });
    expect(applied.getJobOutcome(originRequestId)).toMatchObject({ id: old.id, status: 'applied', manualAdoptedAttempt: 1 });
    expect(illustrationJobForResult(applied.jobs, originRequestId, target)?.id).toBe(old.id);
  });

  it('plans with the approved original, draws each attempt fresh, and adopts the paired scene after an unrelated page edit', async () => {
    const { render, pageId, otherPageId, apply, getProject, context } = setup();
    apply([{ type: 'style', style: 'Unrelated book watercolor.' }, { type: 'materials', references: ['book-style.png'] }], context().lastModified);
    apply.mockClear();
    const originalRevision = context().lastModified;
    const draftScene = 'A lantern on a small bridge.';
    const restyle = { styleSource: 'attachments', styleAttachmentFilenames: [attached], maxAttempts: 2 } as const;
    const verifiedScene = 'A round lantern hangs over the midpoint of a low stone bridge. Calm water fills the bottom of the frame.';
    transport.invoke.mockResolvedValueOnce({ checks: restyleChecks, restylePlan: frozenRestylePlan })
      .mockResolvedValueOnce({ filename: candidateA }).mockResolvedValueOnce(restyleReview('fix'))
      .mockResolvedValueOnce({ filename: candidateB }).mockResolvedValueOnce({ ...restyleReview('pass'), adoptableScene: verifiedScene,
        comparison: { verdict: 'better', reason: 'The more even chalk texture leaves the lantern easy to read.' } });
    const explicitUserInstructions = 'Change to the style of the selected reference.';
    expect(render().enqueue([{ type: 'illustrate', pageId, instructions: 'Preserve the placement.', review: true, explicitUserInstructions,
      restyle: { ...restyle, styleAttachmentFilenames: [...restyle.styleAttachmentFilenames] }, attachments: [attached, ...allAttachments.slice(1)],
      proposedScene: draftScene, preparedSceneIsDraft: true }], selection)).toBe(1);
    const ready = await waitForJob(render, queue => queue.jobs.some(job => job.status === 'review'));
    const [job] = ready.jobs;
    const base = { workspaceId, pageId, language: 'en-US', caption: 'A small light.', originalImage: 'approved.png',
      expectedLastModified: originalRevision, restyle, ...selection };
    const reviewBase = { ...base, scene: draftScene, instructions: 'Preserve the placement.', explicitUserInstructions };
    expect(transport.invoke.mock.calls).toMatchObject([
      ['storyboard_check_illustration', { request: { ...reviewBase, mode: 'plan' } }],
      ['storyboard_draw_restyle', { request: { ...base, width: 640, height: 480, restylePlan: frozenRestylePlan } }],
      ['storyboard_check_illustration', { request: { ...reviewBase, mode: 'review', candidateImage: candidateA,
        checklist: restyleChecks, restylePlan: frozenRestylePlan } }],
      ['storyboard_draw_restyle', { request: { ...base, width: 640, height: 480, restylePlan: frozenRestylePlan,
        repairPrompt: expect.stringContaining('Use a dry chalk texture.') } }],
      ['storyboard_check_illustration', { request: { ...reviewBase, mode: 'review', candidateImage: candidateB,
        comparisonImage: candidateA, checklist: restyleChecks, restylePlan: frozenRestylePlan } }],
    ]);
    expect(transport.invoke.mock.calls[2][1].request).not.toHaveProperty('comparisonImage');
    for (const [command, { request }] of transport.invoke.mock.calls) {
      expect(request).not.toHaveProperty('draftImage');
      expect(request).not.toHaveProperty('referenceImages');
      expect(request).not.toHaveProperty('style');
      expect(JSON.stringify(request)).not.toContain('book-style.png');
      expect(JSON.stringify(request)).not.toContain(allAttachments[5]);
      if (command === 'storyboard_draw_restyle') {
        expect(request).not.toHaveProperty('candidateImage');
        expect(request).not.toHaveProperty('scene');
        expect(request).not.toHaveProperty('instructions');
        expect(request).not.toHaveProperty('explicitUserInstructions');
      }
    }
    expect(job).toMatchObject({ candidate: candidateB, proposedScene: verifiedScene,
      restyleDraft: { base: originalScene, text: draftScene }, autoProgress: { attempt: 2, reason: 'passed' } });
    expect(getProject().visible_images).toContain('approved.png');
    expect(apply).not.toHaveBeenCalled();

    apply([{ type: 'edit', pageId: otherPageId, scene: 'An unrelated direction change.' }], context().lastModified);
    apply.mockClear();
    const currentRevision = context().lastModified;
    const current = render();
    expect(current.getReviewCandidate(pageId, job.id)?.candidate).toBe(candidateB);
    transport.invoke.mockResolvedValueOnce(candidateB);
    await expect(current.accept(current.jobs[0])).resolves.toBe(true);
    expect(apply).toHaveBeenCalledExactlyOnceWith([{ type: 'edit', pageId, scene: verifiedScene },
      { type: 'artwork', pageId, filename: candidateB, continuityRequirements: [restyleChecks[0].requirement] }], currentRevision);
    expect(context().pages.find(page => page.id === otherPageId)?.scene).toBe('An unrelated direction change.');
  });

  it('uses the exact populated region and stops before a new paid step when that region changes', async () => {
    const { render, pageId, apply, context } = setup();
    const regionId = 'image-1';
    apply([{ type: 'style', style: 'Dry chalk.' }, { type: 'layout', pageId, preset: 'columns' }], context().lastModified);
    const frozenRevision = context().lastModified;
    let finishPlanning: (value: unknown) => void = () => {};
    transport.invoke.mockImplementationOnce(() => new Promise(resolve => { finishPlanning = resolve; }));
    const request = { type: 'illustrate', pageId, instructions: '', review: true,
      restyle: { styleSource: 'project', maxAttempts: 2 } } as const;
    expect(render().enqueue([request], selection)).toBe(0);
    expect(render().enqueue([{ ...request, regionId: 'image-2' }], selection)).toBe(0);
    const commit = render().prepareRequests([{ ...request, regionId }], selection);
    expect(commit?.()).toBe(1);
    await waitForJob(render, queue => queue.jobs[0]?.autoProgress?.phase === 'planning' && transport.invoke.mock.calls.length === 1);
    expect(transport.invoke).toHaveBeenLastCalledWith('storyboard_check_illustration', { request: expect.objectContaining({
      mode: 'plan', expectedLastModified: frozenRevision, originalImage: 'approved.png', regionId, restyle: request.restyle,
    }) });
    apply([{ type: 'regions', pageId, edits: [{ id: regionId, kind: 'image', action: 'update', scene: 'Changed while analyzing this frame.' }] }], context().lastModified);
    apply.mockClear();
    finishPlanning({ checks: restyleChecks, restylePlan: frozenRestylePlan });
    const ended = await waitForJob(render, queue => queue.jobs[0]?.status === 'failed');
    expect(ended.jobs[0]).toMatchObject({ autoProgress: { phase: 'finished', reason: 'error' }, error: expect.stringContaining('studio.staleImage') });
    expect(transport.invoke).toHaveBeenCalledTimes(1);
    expect(apply).not.toHaveBeenCalled();
  });
});

describe('image-only manual adoption of rendered attempts', () => {
  it('retries a local promotion failure for an interrupted frame and preserves its scene, draft and sibling', async () => {
    const { render, pageId, apply, getProject, context, connect } = setup();
    const regionId = 'image-1';
    const scene = 'An amber lantern hangs over a calm river.';
    const draft = { base: scene, text: 'A different pose for the next edit.' };
    apply([{ type: 'layout', pageId, preset: 'columns' }, { type: 'regions', pageId, edits: [
      { id: regionId, kind: 'image', action: 'update', scene },
      { id: 'text-2', kind: 'text', action: 'update', text: 'Leave this separate caption alone.' },
    ] }, { type: 'regionArtwork', pageId, regionId: 'image-2', filename: 'neighbor.png', scene: 'Neighboring composition.' }], context().lastModified);
    apply([{ type: 'illustrationLocks', pageId, regionId, image: 'approved.png', locks: ['Keep the amber flame.'] }], context().lastModified);
    apply([{ type: 'illustrationLocks', pageId, regionId: 'image-2', image: 'neighbor.png', locks: ['Keep the empty frame.'] }], context().lastModified);
    apply.mockClear();
    transport.invoke.mockResolvedValueOnce(continuityPlan())
      .mockResolvedValueOnce({ filename: candidateB, scene: originalScene }).mockRejectedValueOnce('REVIEW_UNAVAILABLE');
    expect(render().refine(pageId, 'Change this frame.', undefined, draft.text, undefined, { regionId, preparedSceneIsDraft: true })).toBe(true);
    const stopped = await waitForJob(render, queue => queue.jobs.some(job => job.status === 'failed'));
    const job = stopped.jobs[0];
    expect(job).toMatchObject({ manualAdoptionAvailable: true, continuity: { draft },
      autoProgress: { attempts: [{ candidate: candidateB, attempt: 1, status: 'interrupted' }] } });
    expect(stopped.getReviewCandidate(pageId, job.id, regionId)).toBeUndefined();
    expect(stopped.getPendingJobs()).toEqual([]);
    connect(false);
    const offline = render();
    transport.invoke.mockRejectedValueOnce('CODEX_IMAGE_WRITE_FAILED');
    await expect(offline.acceptRenderedAttempt(job.id, 1, candidateB)).resolves.toBe(false);
    const failed = render();
    expect(failed.jobs[0]).toMatchObject({ status: 'failed', manualAdoptionAvailable: true,
      manualAdoptionError: { attempt: 1, message: 'studio.illustrationAttempts.manualError' } });
    expect(apply).not.toHaveBeenCalled();

    const previousScript = getProject().languages;
    transport.invoke.mockResolvedValueOnce(candidateB);
    await expect(failed.acceptRenderedAttempt(job.id, 1, candidateB)).resolves.toBe(true);
    expect(apply).toHaveBeenCalledExactlyOnceWith([{ type: 'regionArtwork', pageId, regionId, filename: candidateB }], expect.any(String));
    expect(getPageComposition(getProject(), pageId)?.image_regions).toMatchObject([
      { id: regionId, source: candidateB, scene }, { id: 'image-2', source: 'neighbor.png', scene: 'Neighboring composition.' },
    ]);
    expect(getProject().languages).toEqual(previousScript);
    expect(getProject().storyboard?.illustration_continuity?.[pageId]).toEqual({
      [regionId]: { image: candidateB, requirements: [], locked_requirements: ['Keep the amber flame.'] },
      'image-2': { image: 'neighbor.png', requirements: [], locked_requirements: ['Keep the empty frame.'] },
    });
    expect(render().jobs[0]).toMatchObject({ manualAdoptedAttempt: 1, continuity: { draft },
      autoProgress: { attempts: [{ attempt: 1, status: 'interrupted' }] } });
    expect(notifications.notifyIllustrationReady).not.toHaveBeenCalled();
  });

  it.each([
    'CODEX_IMAGE_VARIANT_INVALID', 'CODEX_IMAGE_INVALID', 'CODEX_IMAGE_SIZE_INVALID', 'CODEX_IMAGE_DIMENSIONS_INVALID',
  ])('isolates a rejected manual attempt (%s) and keeps the reviewed recommendation adoptable', async code => {
    const { render, pageId, apply, getProject } = setup(false);
    const originRequestId = 'review-with-lost-attempt';
    transport.invoke.mockResolvedValueOnce({ checks: refinementChecks })
      .mockResolvedValueOnce({ filename: candidateA }).mockResolvedValueOnce(refinementReview('fix'))
      .mockResolvedValueOnce({ filename: candidateB, scene: 'The lantern sits on the left.' }).mockResolvedValueOnce({ ...refinementReview('pass'),
        comparison: { verdict: 'better', reason: 'The lantern now satisfies the check on position.' } });
    expect(render().enqueue([{ type: 'illustrate', pageId, instructions: 'Draw the river lantern.', originRequestId,
      autoRefine: { maxAttempts: 2 } }], selection)).toBe(1);
    const ready = await waitForJob(render, queue => queue.jobs[0]?.status === 'review');
    const [job] = ready.jobs;
    expect(job.autoProgress?.best?.candidate).toBe(candidateB);
    const before = getProject();
    transport.invoke.mockRejectedValueOnce(code);
    expect(await ready.acceptRenderedAttempt(job.id, 1, candidateA)).toBe(false);
    const unavailable = render();
    expect(unavailable.jobs[0]).toMatchObject({ status: 'review',
      candidatePreviews: { [candidateA]: { revision: 0, status: 'unavailable' } },
      autoProgress: job.autoProgress });
    expect(unavailable.jobs[0].candidatePreviews?.[candidateB]).toBeUndefined();
    expect(unavailable.getReviewCandidate(pageId, job.id)?.candidate).toBe(candidateB);
    expect(await unavailable.acceptRenderedAttempt(job.id, 1, candidateA)).toBe(false);
    expect(transport.invoke).toHaveBeenCalledTimes(6);
    expect(getProject()).toBe(before);
    expect(apply).not.toHaveBeenCalled();

    transport.invoke.mockResolvedValueOnce(candidateB);
    expect(await unavailable.accept(unavailable.jobs[0])).toBe(true);
    expect(getProject().visible_images[1]).toBe(candidateB);
    expect(render().jobs[0].candidatePreviews?.[candidateA]?.status).toBe('unavailable');
  });

  it('keeps the earlier identical render and lets the duplicate be adopted as an image only', async () => {
    const { render, pageId, apply, getProject } = setup();
    const checks = [keptDetail, { id: 'check-2', dimension: 'style', required: true, requirement: 'Use a matte finish.' }];
    const reviewedScene = 'A lantern with a blue flame is suspended over the middle of a river.';
    const verdict = (status: 'fix' | 'pass') => ({ ...passingContinuity, adoptableScene: reviewedScene,
      checks: [...passingContinuity.checks, { id: 'check-2', dimension: 'style', status, observation: 'Finish inspected.' }],
      ...(status === 'fix' && { repairPrompt: 'Use matte pigments.' }),
    });
    transport.invoke.mockResolvedValueOnce({ checks, continuityPlan: { scene: originalScene, baselinePassedIds: [] } })
      .mockResolvedValueOnce({ filename: candidateA, scene: originalScene }).mockResolvedValueOnce(verdict('fix'))
      .mockResolvedValueOnce({ filename: candidateA, scene: originalScene }).mockResolvedValueOnce({
        ...verdict('pass'), comparison: { verdict: 'better', reason: 'Unexpected comparison for an identical render.' },
      });
    expect(render().refine(pageId, 'Use matte colors.')).toBe(true);
    const ready = await waitForJob(render, queue => queue.jobs[0]?.status === 'review');
    const job = ready.jobs[0];
    expect(job).toMatchObject({ proposedScene: reviewedScene, autoProgress: { reason: 'limit', best: { attempt: 1, candidate: candidateA },
      attempts: [{ decision: 'eligible' }, { decision: 'not-better' }] } });
    expect(transport.invoke.mock.calls[4][1].request).not.toHaveProperty('comparisonImage');
    await expect(ready.acceptRenderedAttempt(job.id, 1, candidateA)).resolves.toBe(false);
    transport.invoke.mockResolvedValueOnce(candidateA);
    await expect(ready.acceptRenderedAttempt(job.id, 2, candidateA)).resolves.toBe(true);
    expect(apply).toHaveBeenCalledExactlyOnceWith([{ type: 'artwork', pageId, filename: candidateA }], expect.any(String));
    expect(render().jobs[0]).toMatchObject({ status: 'applied', manualAdoptedAttempt: 2, autoProgress: { best: { attempt: 1 } } });
    expect(getProject().storyboard?.scenes[pageId]).toBe(originalScene);
    expect(getProject().storyboard?.illustration_continuity).toBeUndefined();
  });

  it('rechecks the exact target after promotion and blocks concurrent, stale and other-edition actions', async () => {
    const { render, pageId, getProject, context, apply, switchLanguage } = setup();
    transport.invoke.mockResolvedValueOnce(continuityPlan())
      .mockResolvedValueOnce({ filename: candidateA, scene: originalScene }).mockRejectedValueOnce('REVIEW_UNAVAILABLE');
    expect(render().refine(pageId, 'Move the lantern.')).toBe(true);
    const ready = await waitForJob(render, queue => queue.jobs.some(job => job.status === 'failed'));
    const job = ready.jobs[0];
    let finishCopy: (filename: string) => void = () => {};
    transport.invoke.mockImplementationOnce(() => new Promise(resolve => { finishCopy = resolve; }));
    const first = ready.acceptRenderedAttempt(job.id, 1, candidateA);
    await vi.waitFor(() => expect(transport.invoke).toHaveBeenLastCalledWith('storyboard_promote', { workspaceId, filename: candidateA }));
    await expect(ready.acceptRenderedAttempt(job.id, 1, candidateA)).resolves.toBe(false);
    expect(render().jobs[0]).toMatchObject({ status: 'applying', manualAdoptingAttempt: 1 });

    apply([{ type: 'artwork', pageId, filename: 'replacement.png' }], context().lastModified);
    apply.mockClear();
    finishCopy(candidateA);
    await expect(first).resolves.toBe(false);
    expect(apply).not.toHaveBeenCalled();
    expect(getProject().visible_images).toContain('replacement.png');
    const expired = render();
    expect(expired.jobs[0].manualAdoptionAvailable).toBeUndefined();
    expect(expired.jobs[0].manualAdoptionError?.attempt).toBe(1);
    const calls = transport.invoke.mock.calls.length;
    await expect(expired.acceptRenderedAttempt(job.id, 1, candidateA)).resolves.toBe(false);
    switchLanguage('zh-CN');
    await expect(render().acceptRenderedAttempt(job.id, 1, candidateA)).resolves.toBe(false);
    expect(transport.invoke).toHaveBeenCalledTimes(calls);
  });
});

describe('background illustration completion notices', () => {
  it('dispatches after automatic adoption and never retries a suppressed notice on rerender', async () => {
    const { render, pageId, getProject } = setup(false);
    notifications.notifyIllustrationReady.mockResolvedValue(false);
    transport.invoke.mockResolvedValueOnce({ filename: candidateA }).mockResolvedValueOnce(candidateA);
    expect(render().enqueue([{ type: 'illustrate', pageId, instructions: 'Paint the lantern' }], selection)).toBe(1);
    const finished = await waitForJob(render, queue => queue.jobs.some(job => job.status === 'applied'));
    expect(getProject().visible_images).toContain(candidateA);
    expect(notifications.notifyIllustrationReady).toHaveBeenCalledExactlyOnceWith(expect.any(Function), expect.objectContaining({
      jobId: finished.jobs[0].id, status: 'applied', page: expect.objectContaining({ id: pageId }),
    }));
    render();
    render();
    expect(notifications.notifyIllustrationReady).toHaveBeenCalledTimes(1);
  });

  it('does not dispatch when the artwork changed during generation', async () => {
    const { render, pageId, context, apply } = setup();
    let complete: (image: { filename: string; scene: string }) => void = () => {};
    transport.invoke.mockResolvedValueOnce(continuityPlan()).mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
    render().enqueue([{ type: 'illustrate', pageId, instructions: 'Move the lantern', review: true }], selection);
    await waitForJob(render, queue => queue.jobs.some(job => job.status === 'drawing') && transport.invoke.mock.calls.length === 2);
    apply([{ type: 'artwork', pageId, filename: 'replacement.png' }], context().lastModified);
    complete({ filename: candidateA, scene: originalScene });
    await waitForJob(render, queue => queue.jobs.some(job => job.status === 'failed' && !job.candidate));
    expect(notifications.notifyIllustrationReady).not.toHaveBeenCalled();
  });

  it('keeps unchecked output outside normal review adoption and notifications after a failed visual review', async () => {
    const { render, pageId, otherPageId } = setup(false);
    transport.invoke.mockResolvedValueOnce({ checks: refinementChecks })
      .mockResolvedValueOnce({ filename: candidateA }).mockRejectedValueOnce(new Error('REVIEW_UNAVAILABLE'))
      .mockRejectedValueOnce(new Error('NO_IMAGE'));
    render().enqueue([{ type: 'illustrate', pageId, instructions: 'Move the lantern', autoRefine: { maxAttempts: 3 } }], selection);
    const failed = await waitForJob(render, queue => queue.jobs.some(job => job.status === 'failed'));
    expect(failed.jobs[0]).toMatchObject({ autoProgress: { reason: 'error',
      attempts: [{ attempt: 1, candidate: candidateA, status: 'interrupted', reason: 'error' }],
    } });
    expect(failed.jobs[0].candidate).toBeUndefined();
    expect(failed.getReviewCandidate(pageId, failed.jobs[0].id)).toBeUndefined();
    expect(notifications.notifyIllustrationReady).not.toHaveBeenCalled();
    failed.enqueue([{ type: 'illustrate', pageId: otherPageId, instructions: 'Illustrate the path' }], selection);
    await waitForJob(render, queue => queue.jobs.some(job => job.page.id === otherPageId && job.status === 'failed'));
    expect(notifications.notifyIllustrationReady).not.toHaveBeenCalled();
  });
});

describe('opening the exact result of a delivered illustration notification', () => {
  it('opens the earlier candidate while a newer result exists, supports read-only stale review, and refuses a discarded image', async () => {
    const { render, pageId, context, apply, getProject, update } = setup();
    mockContinuousResult(candidateA);
    mockContinuousResult(candidateB);
    render().enqueue([{ type: 'illustrate', pageId, instructions: 'Lantern', review: true }], selection);
    const first = await waitForJob(render, queue => queue.jobs.some(job => job.candidate === candidateA));
    const earlier = first.jobs[0];
    expect(first.refine(pageId, '', earlier)).toBe(true);
    const results = await waitForJob(render, queue => queue.jobs.some(job => job.candidate === candidateB));
    const newer = results.jobs.find(job => job.candidate === candidateB)!;
    const target = { workspaceId, pageId, jobId: earlier.id, language: 'en-US' };
    expect(results.resolveNotifiedIllustration(target)).toEqual({ kind: 'candidate', image: candidateA });
    expect(results.resolveNotifiedIllustration({ ...target, jobId: newer.id })).toEqual({ kind: 'candidate', image: candidateB });
    expect(results.resolveNotifiedIllustration({ ...target, language: 'zh-CN' })).toBeUndefined();
    expect(results.resolveNotifiedIllustration({ ...target, regionId: 'image-1' })).toBeUndefined();
    expect(results.resolveNotifiedIllustration({ ...target, workspaceId: 'other-window' })).toBeUndefined();

    apply([{ type: 'edit', pageId, scene: 'A changed direction.' }], context().lastModified);
    const stale = await waitForJob(render, queue => queue.jobs.some(job => job.id === earlier.id && job.stale));
    expect(stale.resolveNotifiedIllustration(target)).toEqual({ kind: 'candidate', image: candidateA });
    stale.keep(earlier);
    expect(render().resolveNotifiedIllustration(target)).toBeUndefined();
    expect(render().resolveNotifiedIllustration({ ...target, jobId: newer.id })).toEqual({ kind: 'candidate', image: candidateB });
    update(deletePage(getProject(), context().pages.find(page => page.id === pageId)!.index));
    expect(render().resolveNotifiedIllustration({ ...target, jobId: newer.id })).toBeUndefined();
  });

  it('keeps the exact applied artwork link when new jobs remove the completed row, and rejects replacement art', async () => {
    const { render, pageId, otherPageId, context, apply } = setup(false);
    transport.invoke.mockResolvedValueOnce({ filename: candidateA }).mockResolvedValueOnce(candidateA)
      .mockResolvedValueOnce({ filename: candidateB });
    render().enqueue([{ type: 'illustrate', pageId, instructions: 'Paint a lantern' }], selection);
    const finished = await waitForJob(render, queue => queue.jobs.some(job => job.status === 'applied'));
    const target = { workspaceId, pageId, jobId: finished.jobs[0].id, language: 'en-US' };
    expect(finished.resolveNotifiedIllustration(target)).toEqual({ kind: 'artwork', image: candidateA });
    finished.enqueue([{ type: 'illustrate', pageId: otherPageId, instructions: 'Paint the path', review: true }], selection);
    const pruned = await waitForJob(render, queue => queue.jobs.some(job => job.candidate === candidateB));
    expect(pruned.jobs.some(job => job.id === target.jobId)).toBe(false);
    expect(pruned.resolveNotifiedIllustration(target)).toEqual({ kind: 'artwork', image: candidateA });
    apply([{ type: 'artwork', pageId, filename: 'changed.png' }], context().lastModified);
    expect(render().resolveNotifiedIllustration(target)).toBeUndefined();
  });

  it('resolves an adopted review candidate only after application and only in its own image region', async () => {
    const { render, pageId, context, apply } = setup();
    apply([{ type: 'layout', pageId, preset: 'columns' }], context().lastModified);
    mockContinuousResult(candidateA);
    const firstRegion = getStudioImageRegion(context(), pageId, 'image-1')!;
    const start = render().prepareRequests([{ type: 'illustrate', pageId, regionId: firstRegion.id, instructions: 'Light the lantern', review: true }], selection);
    expect(start?.()).toBe(1);
    const ready = await waitForJob(render, queue => queue.jobs.some(job => job.status === 'review'));
    const job = ready.jobs[0];
    const target = { workspaceId, pageId, regionId: firstRegion.id, jobId: job.id, language: 'en-US' };
    expect(ready.resolveNotifiedIllustration(target)).toEqual({ kind: 'candidate', image: candidateA });
    expect(ready.resolveNotifiedIllustration({ ...target, regionId: 'image-2' })).toBeUndefined();
    let publish: (filename: string) => void = () => {};
    transport.invoke.mockImplementationOnce(() => new Promise(resolve => { publish = resolve; }));
    const adoption = ready.accept(job);
    await vi.waitFor(() => expect(transport.invoke).toHaveBeenCalledTimes(4));
    expect(render().resolveNotifiedIllustration(target)).toBe('pending');
    publish(candidateA);
    await adoption;
    expect(render().resolveNotifiedIllustration(target)).toEqual({ kind: 'artwork', image: candidateA });
    apply([{ type: 'regions', pageId, edits: [{ kind: 'image', id: firstRegion.id, action: 'remove' }] }], context().lastModified);
    expect(render().resolveNotifiedIllustration(target)).toBeUndefined();
  });
});
