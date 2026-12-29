import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProjectHistory, sameProjectContent } from '../../project/history';
import { createProjectLanguage } from '../../project/languages';
import type { ProjectState } from '../../project/model';
import { getElectronicStoryPageCount } from '../../project/pageSettings';
import { getStudioImageRegion, type StudioDockProps } from '../../storyboard/contract';
import { applyStudioBatch } from '../../storyboard/operations';
import { buildStudioContext } from '../../storyboard/preview';
import { drawStudioIllustration, promoteStudioIllustration, requiresStudioIllustrationReview, type IllustrationJob } from './useIllustrationQueue';

const transport = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: transport.invoke }));
vi.mock('../../i18n', () => ({ default: { t: (key: string) => key } }));

const scene = 'A lantern on the river bank';
const caption = 'Mica found the light.';
const style = 'Watercolor on ivory paper';
const firstScene = 'A lantern hanging above the river at dusk';
const finalScene = 'A paper lantern reflected in the river at dusk';
const workspace = 'lantern-book';
const initialRevision = 'revision-0';
const selection = { model: 'ink', effort: 'high' };

function setup(approved = true, legacyTitle = false, backCover?: boolean) {
  let project = applyStudioBatch({
    project_name: 'Lantern', last_modified: initialRevision, canvas_width: 320, canvas_height: 240,
    visible_images: [], trashed_images: [], default_language: 'en-US',
    languages: { 'en-US': createProjectLanguage('en-US') },
  }, 'en-US', [
    { type: 'paginate', cover: 'Lantern', author: 'Mica', title: legacyTitle ? 'A small lantern' : null, pages: [
      { text: caption, scene }, { text: 'She went home.', scene: 'Path through the woods' },
    ] },
    { type: 'style', style },
    { type: 'materials', references: ['watercolor.png'] },
  ]).state;
  const [coverId, pageId, nextPageId] = project.storyboard!.page_ids;
  if (legacyTitle) project = { ...project, visible_images: project.visible_images.map((source, index) => index === 1 ? 'blank://historic-title' : source),
    page_settings: { '1': { print_only: true }, '2': { print_only: true } } };
  if (backCover !== undefined) {
    const last = project.visible_images.length - 1;
    project = { ...project, visible_images: project.visible_images.map((source, index) => index === last ? 'blank://historic-last-page' : source),
      page_settings: { [last]: { print_only: true } }, print_settings: {
        has_back_cover: backCover, paper_size: 'A4', paper_orientation: 'portrait', book_size: 'A5', layout_mode: '2-up', binding_method: 'saddle',
        spine_mm: 5, binding_margin_mm: 10, hardware_margin_mm: 0, crop_marks: true, offset_x: 0, offset_y: 0,
        paper_alignment: 'left', auto_snap_content: true, double_sided: true,
      } };
  }
  project = applyStudioBatch(project, 'en-US', [
    { type: 'artwork', pageId: coverId, filename: 'cover.png' },
    ...(approved ? [{ type: 'artwork' as const, pageId, filename: 'adopted.png' }] : []),
  ]).state;
  const original = project;
  const history = new ProjectHistory<ProjectState>(structuredClone, 10, sameProjectContent);
  history.reset(original);
  let workspaceId = workspace;
  let language = 'en-US';
  let revision = 0;
  const context = () => buildStudioContext({ workspace_id: workspaceId, state: project }, language, pageId);
  const change: StudioDockProps['apply'] = (actions, expectedLastModified) => {
    expect(expectedLastModified).toBe(project.last_modified);
    project = { ...applyStudioBatch(project, language, actions).state, last_modified: `revision-${++revision}` };
    history.push(project);
  };
  const apply = vi.fn(change);
  const editor = () => ({ project, context, apply, enabled: true });
  const job: IllustrationJob & { selection: typeof selection } = {
    id: 'first-job', workspaceId, language, page: context().pages[1], status: 'drawing', variant: 1,
    original: approved ? 'adopted.png' : undefined, instructions: 'Move the lantern above the river.',
    refinement: { scene }, selection,
  };
  return {
    snapshot: () => ({ project, context: context() }), editor, history, original, apply, change, job, pageId, nextPageId,
    replaceWorkspace: () => { workspaceId = 'another-book'; }, switchLanguage: () => { language = 'zh-CN'; },
  };
}

beforeEach(() => {
  transport.invoke.mockReset();
});
afterEach(() => vi.unstubAllGlobals());

function stubMeasuringCanvas() {
  const context = {
    font: '', save: vi.fn(), restore: vi.fn(),
    measureText(text: string) {
      return { width: Array.from(text).length * Number(this.font.match(/([0-9.]+)px/)?.[1]) / 2 };
    },
  };
  const createElement = vi.fn(() => ({ getContext: () => context }));
  vi.stubGlobal('document', { createElement });
  return createElement;
}

describe('page illustration candidate and scene', () => {
  it('draws and adopts a legacy print-only title with its proposed scene in one change and keeps publication flags', async () => {
    const { snapshot, editor, apply, history, original, job, pageId, nextPageId } = setup(false, true);
    const drawing = { ...job, review: true, refinement: undefined, plannedScene: firstScene };
    expect(job.page).toMatchObject({ id: pageId, role: 'title', number: null, hasImage: false, printOnly: true, editable: true });
    expect(requiresStudioIllustrationReview(drawing)).toBe(true);
    transport.invoke.mockResolvedValueOnce({ filename: 'title-art.png' });
    const candidate = await drawStudioIllustration(drawing, snapshot(), 1, 'title-drawing', 'invalid');
    expect(transport.invoke).toHaveBeenCalledExactlyOnceWith('storyboard_illustrate', expect.objectContaining({
      instructions: expect.stringContaining('Page role: title page (front matter).'), sourceImage: undefined,
    }));
    expect(snapshot().project).toBe(original);
    expect(apply).not.toHaveBeenCalled();

    expect(snapshot().context.pages[2]).toMatchObject({ id: nextPageId, role: 'body', printOnly: true, editable: true });
    const stale = { ...drawing, page: { ...drawing.page, scene: 'An earlier direction' } };
    await expect(promoteStudioIllustration(stale, candidate, editor, () => true, 'stale image')).rejects.toThrow('stale image');
    expect(transport.invoke).toHaveBeenCalledOnce();
    transport.invoke.mockResolvedValueOnce(candidate.candidate);
    await promoteStudioIllustration(drawing, candidate, editor, () => true, 'stale image');
    expect(apply).toHaveBeenCalledExactlyOnceWith([{ type: 'edit', pageId, scene: firstScene },
      { type: 'artwork', pageId, filename: 'title-art.png' }], initialRevision);
    expect(snapshot().context.pages[1]).toMatchObject({ role: 'title', printOnly: true, editable: true, hasImage: true, scene: firstScene });
    expect(snapshot().project.page_settings).toEqual(original.page_settings);
    expect(getElectronicStoryPageCount(snapshot().project)).toBe(getElectronicStoryPageCount(original));
    expect(history.undo()).toEqual(original);
  });

  it.for([false, true])('stages and adopts a generic print-only last page with stable source and export settings (backCover=%s)', async backCover => {
    const { snapshot, editor, apply, history, original, job, nextPageId } = setup(true, false, backCover);
    const target = snapshot().context.pages.find(page => page.id === nextPageId)!;
    expect(target).toMatchObject({ id: nextPageId, role: 'body', number: 2, isBackCover: backCover, editable: true, printOnly: true, hasImage: false });
    const drawing = { ...job, page: target, original: undefined, review: true, refinement: undefined, plannedScene: firstScene };
    transport.invoke.mockResolvedValueOnce({ filename: 'last-art.png' });
    const candidate = await drawStudioIllustration(drawing, snapshot(), target.index, 'last-page', 'invalid');
    expect(requiresStudioIllustrationReview(drawing)).toBe(true);
    const instruction: string = transport.invoke.mock.calls[0][1].instructions;
    if (backCover) expect(instruction).toContain('Page role: back cover (configured final page).');
    else expect(instruction).not.toContain('Page role: back cover');
    expect(snapshot().project).toBe(original);

    transport.invoke.mockResolvedValueOnce(candidate.candidate);
    await promoteStudioIllustration(drawing, candidate, editor, () => true, 'stale image');
    expect(apply).toHaveBeenCalledExactlyOnceWith([{ type: 'edit', pageId: nextPageId, scene: firstScene },
      { type: 'artwork', pageId: nextPageId, filename: 'last-art.png' }], initialRevision);
    expect(snapshot().project.visible_images).toEqual([...original.visible_images.slice(0, -1), 'last-art.png']);
    expect(snapshot().project.storyboard!.page_ids).toEqual(original.storyboard!.page_ids);
    expect(snapshot().project.print_settings).toEqual(original.print_settings);
    expect(snapshot().project.page_settings).toEqual(original.page_settings);
    expect(snapshot().project.storyboard!.scenes).toEqual({ ...original.storyboard!.scenes, [nextPageId]: firstScene });
    expect(history.undo()).toEqual(original);
  });

  it.for([
    { review: true, expected: true }, { review: false, expected: false }, { review: undefined, expected: false },
  ])('honors blank-page review policy ($review) and keeps the scene and image in the same promotion', async ({ review, expected }) => {
    const { snapshot, editor, apply, history, original, job, pageId } = setup(false);
    const blankJob = { ...job, review, refinement: undefined, plannedScene: firstScene };
    expect(requiresStudioIllustrationReview(blankJob)).toBe(expected);
    transport.invoke.mockResolvedValueOnce({ filename: 'first-art.png' });
    const result = await drawStudioIllustration(blankJob, snapshot(), 1, 'new-art', 'invalid');
    expect(result).toEqual({ candidate: 'first-art.png', generationScene: firstScene });
    expect(snapshot().project).toBe(original);
    expect(apply).not.toHaveBeenCalled();

    transport.invoke.mockResolvedValueOnce(result.candidate);
    await promoteStudioIllustration(blankJob, result, editor, () => true, 'stale image');
    expect(apply).toHaveBeenCalledExactlyOnceWith([{ type: 'edit', pageId, scene: firstScene },
      { type: 'artwork', pageId, filename: result.candidate }], initialRevision);
    expect(history.undo()).toEqual(original);
  });

  it.for([undefined, true, false] as const)('requires review of existing artwork and any refinement regardless of policy (%s)', review => {
    const { job: existing } = setup();
    const { job: blank } = setup(false);
    expect(requiresStudioIllustrationReview({ ...existing, review, refinement: undefined })).toBe(true);
    expect(requiresStudioIllustrationReview({ ...blank, review })).toBe(true);
  });

  it('sends separate measured title and author regions from the active non-default language for a new illustration', async () => {
    const { snapshot, job } = setup(false);
    stubMeasuringCanvas();
    const original = snapshot().project;
    const project: ProjectState = {
      ...original,
      visible_images: ['blank://cover', ...original.visible_images.slice(1)],
      languages: {
        ...original.languages,
        'zh-CN': {
          ...createProjectLanguage('zh-CN', '[Cover]\n海上\n\n[Author]\n作者\n\n[1]\n小灯。\n\n[2]\n回家。'),
          cover_text_settings: { font_size: 40, offset_x: 20, offset_y: -60 },
          author_text_settings: { font_size: 20, offset_x: -30, offset_y: 10 },
        },
      },
    };
    const coverId = project.storyboard!.page_ids[0];
    const context = buildStudioContext({ workspace_id: workspace, state: project }, 'zh-CN', coverId);
    const saved = JSON.stringify(project);
    transport.invoke.mockResolvedValueOnce({ filename: 'cover-art.png' });
    await drawStudioIllustration({
      ...job, language: 'zh-CN', page: context.pages[0], original: undefined, refinement: undefined,
    }, { project, context }, 0, 'cover', 'invalid');
    expect(transport.invoke).toHaveBeenCalledExactlyOnceWith('storyboard_illustrate', expect.objectContaining({
      language: 'zh-CN', sourceImage: undefined,
      textRegions: [
        { layer: 'main', x: 0.5, y: expect.closeTo(80 / 240), width: 0.125, height: expect.closeTo(0.25) },
        { layer: 'author', x: 0.375, y: 0.75, width: 0.0625, height: 0.125 },
      ],
    }));
    expect(JSON.stringify(project)).toBe(saved);
  });

  it('clips the measured, right-aligned multiline reading region to the visible canvas for refinement', async () => {
    const { snapshot, job, pageId } = setup();
    stubMeasuringCanvas();
    const original = snapshot().project;
    const project: ProjectState = {
      ...original,
      languages: {
        ...original.languages,
        'en-US': {
          ...original.languages!['en-US'],
          script: '[Cover]\nLantern\n\n[Author]\nMica\n\n[1]\n123456789\nabc\n\n[2]\nShe went home.',
          inner_text_settings: { font_size: 20 },
          page_text_overrides: { '1': { offset_x: -145, offset_y: 0, text_align: 'right' } },
        },
      },
    };
    const context = buildStudioContext({ workspace_id: workspace, state: project }, 'en-US', pageId);
    transport.invoke.mockResolvedValueOnce({ filename: 'quiet.png', scene: firstScene });
    await drawStudioIllustration({ ...job, page: context.pages[1] }, { project, context }, 1, 'refine', 'invalid');
    expect(transport.invoke).toHaveBeenCalledExactlyOnceWith('storyboard_refine_page', {
      request: expect.objectContaining({
        sourceImage: 'adopted.png', feedback: job.instructions, scene,
        textRegions: [{ layer: 'main', x: 0, y: expect.closeTo(140 / 240), width: 0.1875, height: expect.closeTo(0.25) }],
      }),
    });
  });

  it('omits layout guidance for a page with no visible text', async () => {
    const { snapshot, job, pageId } = setup(false);
    const createElement = stubMeasuringCanvas();
    const original = snapshot().project;
    const project = {
      ...original,
      languages: { ...original.languages, 'en-US': { ...original.languages!['en-US'], script: '' } },
    };
    const context = buildStudioContext({ workspace_id: workspace, state: project }, 'en-US', pageId);
    transport.invoke.mockResolvedValueOnce({ filename: 'art.png' });
    await drawStudioIllustration({ ...job, page: context.pages[1], refinement: undefined },
      { project, context }, 1, 'no-text', 'invalid');
    expect(transport.invoke.mock.calls[0][1]).not.toHaveProperty('textRegions');
    expect(createElement).not.toHaveBeenCalled();
  });

  it('projects only overlapping text bounds into the local coordinates of an independent image', async () => {
    const { snapshot, pageId, job } = setup();
    stubMeasuringCanvas();
    const project = applyStudioBatch(snapshot().project, 'en-US', [
      { type: 'layout', pageId, preset: 'columns' },
      { type: 'regions', pageId, edits: [
        { id: 'text-1', kind: 'text', action: 'update', text: 'Left only.', rect: { x: 0.05, y: 0.1, width: 0.35, height: 0.25 } },
        { id: 'text-2', kind: 'text', action: 'update', text: 'Right only.', rect: { x: 0.6, y: 0.2, width: 0.3, height: 0.25 } },
      ] },
    ]).state;
    const context = buildStudioContext({ workspace_id: workspace, state: project }, 'en-US', pageId);
    const region = getStudioImageRegion(context, pageId, 'image-2')!;
    transport.invoke.mockResolvedValueOnce({ filename: 'art.png' });
    await drawStudioIllustration({ ...job, page: context.pages[1], region, original: undefined, refinement: undefined },
      { project, context }, 1, 'region', 'invalid');
    const wire = transport.invoke.mock.lastCall?.[1];
    expect(wire.textRegions).toHaveLength(1);
    expect(wire.textRegions[0]).toMatchObject({ layer: 'region/text-2' });
    const { x, y, width, height } = wire.textRegions[0];
    expect(x).toBeGreaterThan(0);
    expect(y).toBeGreaterThan(0);
    expect(width).toBeGreaterThan(0);
    expect(height).toBeGreaterThan(0);
    expect(x + width).toBeLessThan(1);
    expect(y + height).toBeLessThan(1);
  });

  it('routes adopted art, then the exact reviewed candidate and its scene, without editing the current page', async () => {
    const { snapshot, apply, history, job } = setup();
    transport.invoke.mockResolvedValueOnce({ filename: 'alternative-a.png', scene: firstScene });
    const first = await drawStudioIllustration(job, snapshot(), 1, 'first', 'invalid response');
    expect(first).toEqual({ candidate: 'alternative-a.png', generationScene: firstScene });
    expect(transport.invoke).toHaveBeenNthCalledWith(1, 'storyboard_refine_page', {
      request: {
        workspaceId: workspace, requestId: 'first', pageId: job.page.id, ...selection, language: 'en-US', width: 320, height: 240,
        expectedLastModified: snapshot().context.lastModified,
        references: ['watercolor.png', 'cover.png'], characters: [], scene, caption, style,
        feedback: 'Move the lantern above the river.', sourceImage: 'adopted.png', candidateImage: undefined,
      },
    });
    transport.invoke.mockResolvedValueOnce({ filename: 'alternative-b.png', scene: finalScene });
    const next = await drawStudioIllustration({
      ...job, id: 'second-job', variant: 2, instructions: 'Make the lantern paper and add its reflection.',
      refinement: { scene: first.generationScene!, candidateImage: first.candidate },
    }, snapshot(), 1, 'second', 'invalid response');
    expect(next).toEqual({ candidate: 'alternative-b.png', generationScene: finalScene });
    expect(transport.invoke).toHaveBeenNthCalledWith(2, 'storyboard_refine_page', {
      request: expect.objectContaining({
        requestId: 'second', pageId: job.page.id, scene: firstScene, caption, sourceImage: undefined, candidateImage: first.candidate,
      }),
    });
    expect(snapshot().project.visible_images[1]).toBe('adopted.png');
    expect(snapshot().context.pages[1].scene).toBe(scene);
    expect(apply).not.toHaveBeenCalled();
    expect(history.canUndo).toBe(false);
  });

  it('pairs first artwork with its scene on acceptance and restores both with one undo', async () => {
    const { snapshot, editor, apply, history, original, job, pageId } = setup(false);
    const authored = { ...job, refinement: { scene, preparedScene: firstScene, preparedSceneIsDraft: true } };
    transport.invoke.mockResolvedValueOnce({ filename: 'first.png', scene: firstScene });
    const candidate = await drawStudioIllustration(authored, snapshot(), 1, 'first', 'invalid response');
    expect(transport.invoke).toHaveBeenLastCalledWith('storyboard_refine_page', {
      request: expect.objectContaining({ sourceImage: undefined, candidateImage: undefined }),
    });
    expect(snapshot().project).toBe(original);
    expect(apply).not.toHaveBeenCalled();
    transport.invoke.mockResolvedValueOnce(candidate.candidate);
    await promoteStudioIllustration(authored, candidate, editor, () => true, 'stale image');
    expect(apply).toHaveBeenCalledExactlyOnceWith([
      { type: 'edit', pageId, scene: firstScene },
      { type: 'artwork', pageId, filename: 'first.png' },
    ], initialRevision);
    expect(snapshot().context.pages[1]).toMatchObject({ hasImage: true, scene: firstScene, text: caption });
    expect(history.undo()).toEqual(original);
    expect(history.canUndo).toBe(false);
  });

  it('uses the prepared scene when drawing from a pending image and preserves saved direction without review evidence', async () => {
    const { snapshot, editor, apply, history, original, job, pageId } = setup();
    const prepared = {
      ...job, instructions: 'Make the lantern paper and add its reflection.',
      refinement: { scene: firstScene, candidateImage: 'candidate-a.png', preparedScene: finalScene },
    };
    transport.invoke.mockResolvedValueOnce({ filename: 'candidate-b.png', scene: finalScene });
    const candidate = await drawStudioIllustration(prepared, snapshot(), 1, 'planned', 'invalid response');
    expect(candidate).toEqual({ candidate: 'candidate-b.png', generationScene: finalScene });
    expect(transport.invoke).toHaveBeenCalledExactlyOnceWith('storyboard_refine_page', {
      request: expect.objectContaining({
        ...selection, requestId: 'planned', scene: firstScene, preparedScene: finalScene,
        sourceImage: undefined, candidateImage: 'candidate-a.png',
      }),
    });
    expect(apply).not.toHaveBeenCalled();
    transport.invoke.mockResolvedValueOnce(candidate.candidate);
    await promoteStudioIllustration(prepared, candidate, editor, () => true, 'stale image');
    expect(apply).toHaveBeenCalledExactlyOnceWith([{ type: 'artwork', pageId, filename: candidate.candidate }], initialRevision);
    expect(snapshot().context.pages[1].scene).toBe(scene);
    expect(history.undo()).toEqual(original);
  });

  it('rejects a drawing result whose scene differs from its prepared scene', async () => {
    const { snapshot, apply, job } = setup();
    transport.invoke.mockResolvedValueOnce({ filename: 'candidate.png', scene: firstScene });
    await expect(drawStudioIllustration({ ...job, refinement: { scene, preparedScene: finalScene } },
      snapshot(), 1, 'planned', 'invalid response')).rejects.toThrow('invalid response');
    expect(apply).not.toHaveBeenCalled();
  });

  it('rerolls from the same scene when feedback is empty and rejects an unexpected scene change', async () => {
    const { snapshot, job } = setup();
    const reroll = { ...job, instructions: '' };
    transport.invoke.mockResolvedValueOnce({ filename: 'rerolled.png', scene });
    await expect(drawStudioIllustration(reroll, snapshot(), 1, 'reroll', 'invalid response'))
      .resolves.toEqual({ candidate: 'rerolled.png', generationScene: scene });
    transport.invoke.mockResolvedValueOnce({ filename: 'wrong.png', scene: firstScene });
    await expect(drawStudioIllustration(reroll, snapshot(), 1, 'wrong', 'invalid response')).rejects.toThrow('invalid response');
  });

  it('feeds a staged Chat scene to the legacy renderer and returns it as part of that candidate', async () => {
    const { snapshot, job } = setup();
    transport.invoke.mockResolvedValueOnce({ filename: 'chat.png' });
    const candidate = await drawStudioIllustration({
      ...job, refinement: undefined, plannedScene: firstScene,
    }, snapshot(), 1, 'chat', 'invalid response');
    expect(transport.invoke).toHaveBeenCalledExactlyOnceWith('storyboard_illustrate', expect.objectContaining({
      instructions: expect.stringContaining(`Scene:\n${firstScene}\n\n`), sourceImage: 'adopted.png',
    }));
    expect(candidate).toEqual({ candidate: 'chat.png', generationScene: firstScene });
  });

  it('sends captured one-time image references on both rendering routes alongside stored character identities', async () => {
    const { snapshot, change, job } = setup();
    const attached = [`style-ref-${'9'.repeat(64)}.png`, `style-ref-${'8'.repeat(64)}.png`];
    const character = { id: 'mica', name: 'Mica', description: 'Blue coat', reference: `style-ref-${'a'.repeat(64)}.png` };
    change([{ type: 'materials', characters: [character] }], snapshot().context.lastModified);
    transport.invoke.mockResolvedValueOnce({ filename: 'refined.png', scene: firstScene }).mockResolvedValueOnce({ filename: 'generic.png' });
    await drawStudioIllustration({ ...job, attachments: attached, refinement: { scene, preparedScene: firstScene } }, snapshot(), 1, 'refine', 'invalid');
    expect(transport.invoke).toHaveBeenLastCalledWith('storyboard_refine_page', {
      request: expect.objectContaining({ attachments: attached, references: ['watercolor.png', 'cover.png'], characters: [character] }),
    });
    await drawStudioIllustration({ ...job, attachments: attached, refinement: undefined }, snapshot(), 1, 'generic', 'invalid');
    expect(transport.invoke).toHaveBeenLastCalledWith('storyboard_illustrate', expect.objectContaining({
      attachments: attached, references: ['watercolor.png', 'cover.png'], characters: [character],
    }));
  });

  it.for(['image', 'scene', 'language', 'workspace'] as const)('rechecks the live %s after promotion', async changed => {
    const { snapshot, editor, apply, change, job, pageId, switchLanguage, replaceWorkspace } = setup();
    transport.invoke.mockImplementationOnce(async () => {
      if (changed === 'image') change([{ type: 'artwork', pageId, filename: 'other-art.png' }], snapshot().context.lastModified);
      if (changed === 'scene') change([{ type: 'edit', pageId, scene: 'Another scene' }], snapshot().context.lastModified);
      if (changed === 'language') switchLanguage();
      if (changed === 'workspace') replaceWorkspace();
      return 'candidate.png';
    });
    const candidate = { candidate: 'candidate.png', proposedScene: finalScene };
    await expect(promoteStudioIllustration(job, candidate, editor, () => true, 'stale image')).rejects.toThrow('stale image');
    expect(apply).not.toHaveBeenCalled();
    await expect(promoteStudioIllustration(job, candidate, editor, () => true, 'stale image')).rejects.toThrow('stale image');
    expect(transport.invoke).toHaveBeenCalledTimes(1);
  });

  it('uses the latest guarded revision after an unrelated page edit during promotion', async () => {
    const { snapshot, editor, apply, change, job, pageId, nextPageId } = setup();
    transport.invoke.mockImplementationOnce(async () => {
      change([{ type: 'edit', pageId: nextPageId, text: 'She ran home.' }], snapshot().context.lastModified);
      return 'candidate.png';
    });
    await promoteStudioIllustration(job, { candidate: 'candidate.png' }, editor, () => true, 'stale image');
    expect(apply).toHaveBeenCalledExactlyOnceWith([{ type: 'artwork', pageId, filename: 'candidate.png' }], 'revision-1');
    expect(snapshot().context.pages[2].text).toBe('She ran home.');
  });
});
