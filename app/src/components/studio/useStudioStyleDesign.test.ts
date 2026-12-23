import { createWorkspaceAssets } from '../../project/instance';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ProjectHistory, sameProjectContent } from '../../project/history';
import { createProjectLanguage } from '../../project/languages';
import type { ProjectState, Storyboard } from '../../project/model';
import { getStoryboard, storyPlaceholder } from '../../project/storyboard';
import { MAX_STUDIO_REFERENCES, parseLocalStudioActions, type StudioAction, type StudioContext, type StudioDockProps } from '../../storyboard/contract';
import { applyStudioBatch } from '../../storyboard/operations';
import { buildStudioContext } from '../../storyboard/preview';
import type { StudioStyleDesign, StudioStyleReferences } from './studioRequests';
import { applyStudioStyleDesign, applyStudioStyleReferences, drawStudioStyleDesign } from './useStudioStyleDesign';

const transport = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: transport.invoke }));
vi.mock('../../i18n', () => ({ default: { t: (key: string) => key }, localizeAppError: String }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

const workspaceId = 'lantern-book';
const language = 'en-US';
const pageId = 'river-page';
const otherPageId = 'forest-page';
const reference = (number: number) => `style-ref-${number.toString(16).padStart(64, '0')}.png`;
const existingReference = reference(1);
const attachment = reference(2);
const copiedReference = reference(3);
const candidateReference = reference(4);
const candidateImage = `codex-${'a'.repeat(64)}.png`;
const existingStyle = 'Watercolor on rough paper';
const newStyle = 'Muted chalk pastels with visible paper grain';
const selection = { model: 'gpt-6.2-sol', effort: 'max' };
const sources: StudioStyleReferences = { attachmentFilenames: [attachment], pageIds: [pageId] };
const design: StudioStyleDesign = {
  description: 'Soft pastel marks and warm colors',
  instructions: 'Use the attached palette and river page as visual references',
  references: sources,
};
const role = { id: 'momo', name: 'Momo', description: 'Red raincoat', reference: reference(5) };

function setup(style = existingStyle, references = [existingReference]) {
  let project: ProjectState = {
    project_name: 'Lantern', last_modified: 'revision-0', canvas_width: 420, canvas_height: 320,
    visible_images: ['cover.png', 'title.png', 'river.png', 'forest.png', storyPlaceholder('blank-page'), 'printed.png'],
    trashed_images: ['removed.png'], default_language: language,
    languages: {
      [language]: createProjectLanguage(language, '[Cover]\nLantern\n[Title]\nA Lantern\n[1]\nOn the river\n[2]\nIn the forest\n[3]\nAt home\n[4]\nThe end'),
      'zh-CN': createProjectLanguage('zh-CN', '[Cover]\n灯笼\n[Title]\n一盏灯\n[1]\n在河边\n[2]\n在森林里\n[3]\n回到家\n[4]\n结束'),
    },
    image_adjustments: { '2': { exposure: 15 } }, page_settings: { '5': { print_only: true } },
    storyboard: {
      page_ids: ['cover-page', 'title-page', pageId, otherPageId, 'blank-page', 'print-page'],
      scenes: { [pageId]: 'A river bank', [otherPageId]: 'A path through the woods' },
      source: 'Original manuscript', style, references, characters: [role],
    },
  };
  let currentWorkspace = workspaceId;
  let currentLanguage = language;
  let revision = 0;
  const history = new ProjectHistory<ProjectState>(structuredClone, 15, sameProjectContent);
  history.reset(project);
  const update = (state: ProjectState) => {
    project = { ...state, last_modified: `revision-${++revision}` };
    history.push(project);
  };
  const changeBoard = (patch: Partial<Storyboard>) => update({ ...project, storyboard: { ...getStoryboard(project), ...patch } });
  const apply = vi.fn<StudioDockProps['apply']>((actions, expectedLastModified) => {
    expect(expectedLastModified).toBe(project.last_modified);
    update(applyStudioBatch(project, currentLanguage, parseLocalStudioActions(actions), true).state);
  });
  const prepareGeneration = vi.fn<StudioDockProps['prepareGeneration']>().mockResolvedValue({ workspaceId });
  const getProjectSnapshot = () => ({ workspace_id: currentWorkspace, state: project });
  const context = () => buildStudioContext(getProjectSnapshot(), currentLanguage, otherPageId);
  const getProps = (): StudioDockProps => ({
    workspaceId: currentWorkspace, assets: createWorkspaceAssets('http://127.0.0.1:18643', currentWorkspace), project, language: currentLanguage, getProjectSnapshot, context, prepareGeneration, apply,
    selectedIndex: getStoryboard(project).page_ids.indexOf(otherPageId), enabled: true, available: true, panelActive: true,
    focusRequest: 0, openManuscriptRequest: 0, onActivityChange: vi.fn(), onSettings: vi.fn(), onImportImages: vi.fn(),
    selectPage: vi.fn(), preview: vi.fn(), extractCharacterReferences: vi.fn(), undo: vi.fn(),
    canUndo: history.canUndo, registerStudioTools: vi.fn(),
    models: { selection, codexSelection: selection, catalog: [],
      codex: { rows: [], loading: false, error: null, runtimeRevision: 0 }, agy: { rows: [], loading: false, error: null, runtimeRevision: 0 },
      agyEnabled: false, codexAvailable: true, canUse: () => true, setModel: vi.fn(), setEffort: vi.fn(), retry: vi.fn() },
  });
  const collect = (requested = sources, actions: Extract<StudioAction, { type: 'style' }>[] = [],
    stillActive = () => true, start: StudioContext = context()) => applyStudioStyleReferences(getProps, start, requested, actions, stillActive);
  const draw = (requested = design, stillActive = () => true, start = context()) =>
    drawStudioStyleDesign(getProps, getProjectSnapshot(), start, requested, selection, 'style-request', stillActive);
  return {
    apply, prepareGeneration, getProps, context, collect, draw, update, changeBoard, history, project: () => project,
    switchWorkspace: () => { currentWorkspace = 'another-book'; },
    switchLanguage: () => { currentLanguage = 'zh-CN'; },
  };
}

beforeEach(() => { transport.invoke.mockReset(); });

describe('Collecting Studio style references', () => {
  it.each([undefined, newStyle])('persists only selected images, with optional style description %j, in one undoable edit', async style => {
    const editor = setup();
    const before = editor.project();
    const styleActions: Extract<StudioAction, { type: 'style' }>[] = style ? [{ type: 'style', style }] : [];
    transport.invoke.mockResolvedValueOnce([attachment, copiedReference]);

    await expect(editor.collect(sources, styleActions)).resolves.toBe(true);
    expect(editor.prepareGeneration).toHaveBeenCalledExactlyOnceWith(workspaceId, before.last_modified);
    expect(transport.invoke).toHaveBeenCalledExactlyOnceWith('storyboard_collect_style_references', {
      workspaceId, expectedLastModified: before.last_modified, language, ...sources,
    });
    const references = [existingReference, attachment, copiedReference];
    expect(editor.apply).toHaveBeenCalledExactlyOnceWith([...styleActions, { type: 'materials', references }], before.last_modified);
    expect(editor.project()).toEqual({ ...before, last_modified: 'revision-1', storyboard: {
      ...before.storyboard, style: style ?? existingStyle, references,
    } });
    expect(editor.history.undo()).toEqual(before);
    expect(editor.history.canUndo).toBe(false);
  });

  it('does not create another history entry when the selected reference was already saved', async () => {
    const editor = setup(existingStyle, [attachment]);
    const before = editor.project();
    transport.invoke.mockResolvedValueOnce([attachment]);
    await expect(editor.collect({ attachmentFilenames: [attachment], pageIds: [] })).resolves.toBe(false);
    expect(editor.project()).toBe(before);
    expect(editor.apply).not.toHaveBeenCalled();
  });

  it.each(['cover-page', 'title-page', 'blank-page', 'missing-page'])('rejects ineligible page %s before copying or drawing', async page => {
    const editor = setup();
    const requested = { attachmentFilenames: [attachment], pageIds: [page] };
    await expect(editor.collect(requested)).rejects.toThrow('STORYBOARD_REFERENCE_INVALID');
    await expect(editor.draw({ ...design, references: requested })).rejects.toThrow('STORYBOARD_REFERENCE_INVALID');
    expect(editor.prepareGeneration).not.toHaveBeenCalled();
    expect(transport.invoke).not.toHaveBeenCalled();
    expect(editor.apply).not.toHaveBeenCalled();
  });

  it('uses an illustrated print-only body page as a style reference and preserves its publication flag', async () => {
    const editor = setup();
    const requested = { attachmentFilenames: [], pageIds: ['print-page'] };
    transport.invoke.mockResolvedValueOnce([copiedReference]);
    await expect(editor.collect(requested)).resolves.toBe(true);
    expect(transport.invoke).toHaveBeenCalledExactlyOnceWith('storyboard_collect_style_references', expect.objectContaining(requested));
    expect(editor.project().page_settings?.['5']?.print_only).toBe(true);
    expect(getStoryboard(editor.project()).references).toContain(copiedReference);
  });

  it.each([{ response: [attachment] }, { response: [attachment, candidateImage] }])('rejects an incomplete or invalid copy response $response without changing the style', async ({ response }) => {
    const editor = setup();
    const before = editor.project();
    transport.invoke.mockResolvedValueOnce(response);
    await expect(editor.collect(sources, [{ type: 'style', style: newStyle }])).rejects.toThrow('STORYBOARD_REFERENCE_INVALID');
    expect(editor.apply).not.toHaveBeenCalled();
    expect(editor.project()).toBe(before);
  });

  it('rejects a collection after the project changed during the native copy', async () => {
    const editor = setup();
    transport.invoke.mockImplementationOnce(async () => {
      editor.changeBoard({ style: 'Author edited the style' });
      return [attachment, copiedReference];
    });
    await expect(editor.collect()).rejects.toThrow('STALE_PROJECT_STATE');
    expect(editor.apply).not.toHaveBeenCalled();
    expect(getStoryboard(editor.project()).references).toEqual([existingReference]);
  });
});

describe('Drawing and adopting a Studio style candidate', () => {
  it.each([
    { initial: existingStyle, proposed: undefined, expected: existingStyle },
    { initial: '   ', proposed: undefined, expected: '   ' },
    { initial: existingStyle, proposed: newStyle, expected: newStyle },
  ])('adopts the generated reference and only the intended style ($initial → $expected)', async ({ initial, proposed, expected }) => {
    const editor = setup(initial, [existingReference, 'legacy-style.png']);
    const before = editor.project();
    transport.invoke.mockResolvedValueOnce({ filename: candidateImage }).mockResolvedValueOnce(candidateReference);

    const candidate = (await editor.draw({ ...design, proposedStyle: proposed }))!;
    expect(candidate).toMatchObject({ id: 'style-request', filename: candidateImage, description: design.description });
    expect(candidate.proposedStyle).toBe(initial !== expected ? expected : undefined);
    expect(editor.prepareGeneration).toHaveBeenCalledExactlyOnceWith(workspaceId, before.last_modified);
    expect(transport.invoke).toHaveBeenCalledExactlyOnceWith('storyboard_generate_style_reference', {
      request: {
        workspaceId, requestId: 'style-request', ...selection, expectedLastModified: before.last_modified, language,
        style: initial, description: design.description, instructions: design.instructions,
        references: [existingReference], attachments: [attachment], pageIds: [pageId],
      },
    });
    expect(editor.project()).toBe(before);
    expect(editor.apply).not.toHaveBeenCalled();

    await expect(applyStudioStyleDesign(editor.getProps, candidate, () => true)).resolves.toBe(true);
    expect(transport.invoke).toHaveBeenLastCalledWith('storyboard_promote_character_reference', { workspaceId, filename: candidateImage });
    const references = [...getStoryboard(before).references, candidateReference];
    const actions: StudioAction[] = [{ type: 'materials', references }];
    if (initial !== expected) actions.push({ type: 'style', style: expected });
    expect(editor.apply).toHaveBeenCalledExactlyOnceWith(actions, before.last_modified);
    expect(editor.project()).toEqual({ ...before, last_modified: 'revision-1', storyboard: {
      ...before.storyboard, references, style: expected,
    } });
    expect(editor.history.undo()).toEqual(before);
    expect(editor.history.canUndo).toBe(false);
  });

  it('holds a candidate from adoption until its promoted reference fits the latest materials list', async () => {
    const references = Array.from({ length: MAX_STUDIO_REFERENCES }, (_, index) => reference(index + 20));
    const editor = setup(existingStyle, references);
    const before = editor.project();
    transport.invoke.mockResolvedValueOnce({ filename: candidateImage }).mockResolvedValue(candidateReference);
    const candidate = (await editor.draw({ ...design, proposedStyle: newStyle }))!;

    await expect(applyStudioStyleDesign(editor.getProps, candidate, () => true)).rejects.toThrow('STORYBOARD_REFERENCE_LIMIT');
    expect(editor.apply).not.toHaveBeenCalled();
    expect(editor.project()).toBe(before);
    editor.changeBoard({ references: references.slice(1) });
    await expect(applyStudioStyleDesign(editor.getProps, candidate, () => true)).resolves.toBe(true);
    expect(editor.apply).toHaveBeenCalledExactlyOnceWith([
      { type: 'materials', references: [...references.slice(1), candidateReference] }, { type: 'style', style: newStyle },
    ], 'revision-1');
  });

  it('merges changes made to other materials and page text during the two awaits', async () => {
    const editor = setup();
    const otherRole = { id: 'fox', name: 'Fox', description: 'Blue scarf' };
    const otherReference = reference(8);
    let adoptionBaseline: ProjectState;
    transport.invoke.mockImplementationOnce(async () => {
      editor.update(applyStudioBatch(editor.project(), language, [{ type: 'edit', pageId: otherPageId, text: 'New caption' }]).state);
      return { filename: candidateImage };
    }).mockImplementationOnce(async () => {
      editor.changeBoard({ characters: [role, otherRole], references: [existingReference, otherReference] });
      adoptionBaseline = editor.project();
      return candidateReference;
    });
    const candidate = (await editor.draw())!;
    await expect(applyStudioStyleDesign(editor.getProps, candidate, () => true)).resolves.toBe(true);
    expect(editor.apply).toHaveBeenCalledExactlyOnceWith([
      { type: 'materials', references: [existingReference, otherReference, candidateReference] },
    ], 'revision-2');
    expect(editor.project().languages?.[language].script).toContain('New caption');
    expect(getStoryboard(editor.project()).characters).toEqual([role, otherRole]);
    expect(editor.history.undo()).toEqual(adoptionBaseline!);
  });

  it('rejects stale captured revisions and rechecks the project after synchronization', async () => {
    const editor = setup();
    const stale = editor.context();
    editor.changeBoard({ style: 'Author revision' });
    await expect(editor.draw(design, () => true, stale)).rejects.toThrow('STALE_PROJECT_STATE');
    editor.prepareGeneration.mockImplementationOnce(async () => {
      editor.switchWorkspace();
      return { workspaceId };
    });
    await expect(editor.draw()).rejects.toThrow('PROJECT_WORKSPACE_CHANGED');
    expect(transport.invoke).not.toHaveBeenCalled();
    expect(editor.apply).not.toHaveBeenCalled();
  });

  it.each([
    { field: 'selected source artwork', change: (editor: ReturnType<typeof setup>) => editor.update({
      ...editor.project(), visible_images: editor.project().visible_images.map((filename, index) => index === 2 ? 'replacement.png' : filename),
    }) },
    { field: 'style direction', change: (editor: ReturnType<typeof setup>) => editor.changeBoard({ style: 'Author revision' }) },
    { field: 'saved references', change: (editor: ReturnType<typeof setup>) => editor.changeBoard({ references: [reference(7)] }) },
    { field: 'edition language', change: (editor: ReturnType<typeof setup>) => editor.switchLanguage() },
  ])('rejects a drawing after its $field changed', async ({ change }) => {
    const editor = setup();
    transport.invoke.mockImplementationOnce(async () => {
      change(editor);
      return { filename: candidateImage };
    });
    await expect(editor.draw()).rejects.toThrow('STALE_PROJECT_STATE');
    expect(editor.apply).not.toHaveBeenCalled();
  });

  it('keeps a generated candidate out of a project that changed during drawing', async () => {
    const editor = setup();
    transport.invoke.mockImplementationOnce(async () => {
      editor.switchWorkspace();
      return { filename: candidateImage };
    });
    await expect(editor.draw()).rejects.toThrow('PROJECT_WORKSPACE_CHANGED');
    expect(editor.apply).not.toHaveBeenCalled();
  });

  it('rejects a candidate before promotion if the authored style changed', async () => {
    const editor = setup();
    transport.invoke.mockResolvedValueOnce({ filename: candidateImage });
    const candidate = (await editor.draw({ ...design, proposedStyle: newStyle }))!;
    editor.changeBoard({ style: 'Another style' });
    await expect(applyStudioStyleDesign(editor.getProps, candidate, () => true)).rejects.toThrow('STALE_PROJECT_STATE');
    expect(transport.invoke).toHaveBeenCalledTimes(1);
    expect(editor.apply).not.toHaveBeenCalled();
  });

  it.each([
    { field: 'authored style', error: 'STALE_PROJECT_STATE', change: (editor: ReturnType<typeof setup>) => editor.changeBoard({ style: 'Another style' }) },
    { field: 'workspace', error: 'PROJECT_WORKSPACE_CHANGED', change: (editor: ReturnType<typeof setup>) => editor.switchWorkspace() },
  ])('rejects a promoted reference if the $field changed during promotion', async ({ change, error }) => {
    const editor = setup();
    transport.invoke.mockResolvedValueOnce({ filename: candidateImage }).mockImplementationOnce(async () => {
      change(editor);
      return candidateReference;
    });
    const candidate = (await editor.draw({ ...design, proposedStyle: newStyle }))!;
    await expect(applyStudioStyleDesign(editor.getProps, candidate, () => true)).rejects.toThrow(error);
    expect(editor.apply).not.toHaveBeenCalled();
    expect(getStoryboard(editor.project()).references).toEqual([existingReference]);
  });

  it('rejects a promoted reference if the editor context has not caught up with the project revision', async () => {
    const editor = setup();
    transport.invoke.mockResolvedValueOnce({ filename: candidateImage }).mockImplementationOnce(async () => {
      editor.changeBoard({ characters: [role, { id: 'fox', name: 'Fox', description: 'Blue scarf' }] });
      return candidateReference;
    });
    const candidate = (await editor.draw())!;
    const captured = editor.context();
    const getProps = () => ({ ...editor.getProps(), context: () => captured });
    await expect(applyStudioStyleDesign(getProps, candidate, () => true)).rejects.toThrow('STALE_PROJECT_STATE');
    expect(editor.apply).not.toHaveBeenCalled();
    expect(getStoryboard(editor.project()).references).toEqual([existingReference]);
  });

  it('ignores a promoted result that arrives after the adoption was cancelled', async () => {
    const editor = setup();
    let active = true;
    transport.invoke.mockResolvedValueOnce({ filename: candidateImage }).mockImplementationOnce(async () => {
      active = false;
      return candidateReference;
    });
    const candidate = (await editor.draw())!;
    await expect(applyStudioStyleDesign(editor.getProps, candidate, () => active)).resolves.toBe(false);
    expect(editor.apply).not.toHaveBeenCalled();
  });
});
