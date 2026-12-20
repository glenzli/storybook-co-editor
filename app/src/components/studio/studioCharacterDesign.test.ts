import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ProjectHistory, sameProjectContent } from '../../project/history';
import { createProjectLanguage } from '../../project/languages';
import type { ProjectState, Storyboard, StoryCharacter } from '../../project/model';
import { getStoryboard, MAX_STORY_CHARACTERS } from '../../project/storyboard';
import type { StudioDockProps } from '../../storyboard/contract';
import { applyStudioBatch } from '../../storyboard/operations';
import {
  applyStudioCharacterDesign, drawStudioCharacterDesign,
  readStudioCharacterDesign, type StudioCharacterDesign,
} from './studioCharacterDesign';

const transport = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: transport.invoke }));

const workspaceId = 'book-paper';
const image = `codex-${'b'.repeat(64)}.png`;
const reference = `style-ref-${'b'.repeat(64)}.png`;
const styleReference = `style-ref-${'c'.repeat(64)}.jpg`;
const originalReference = `style-ref-${'a'.repeat(64)}.png`;
const style = 'Watercolor wash on rough paper';
const selection = { model: 'ink', effort: 'high' };
const design: StudioCharacterDesign = {
  name: '毛毛', description: '穿着蓝色雨衣', existingCharacterId: null,
  instructions: '按当前画风给毛毛生成一张正侧背三视图', layout: 'front-side-back',
};
const original = { id: 'momo', name: '毛毛', description: '作者设定：黄色雨衣', reference: originalReference };
const existingDesign: StudioCharacterDesign = { ...design, existingCharacterId: original.id };

function setup(characters: StoryCharacter[] = []) {
  let project: ProjectState = {
    project_name: 'Paper', last_modified: 'revision-0', canvas_width: 320, canvas_height: 240,
    visible_images: [], trashed_images: [], default_language: 'en-US',
    languages: { 'en-US': createProjectLanguage('en-US') },
    storyboard: { page_ids: [], scenes: {}, source: 'Manuscript', style, references: [styleReference, 'unrelated.png', styleReference], characters },
  };
  let currentWorkspace = workspaceId;
  let revision = 0;
  const history = new ProjectHistory<ProjectState>(structuredClone, 15, sameProjectContent);
  history.reset(project);
  const update = (state: ProjectState) => {
    project = { ...state, last_modified: `revision-${++revision}` };
    history.push(project);
  };
  const changeBoard = (patch: Partial<Storyboard>) => {
    update({ ...project, storyboard: { ...getStoryboard(project), ...patch } });
  };
  const apply = vi.fn<StudioDockProps['apply']>((actions, expectedLastModified) => {
    expect(expectedLastModified).toBe(project.last_modified);
    update(applyStudioBatch(project, 'en-US', actions, true).state);
  });
  const getProjectSnapshot = () => ({ workspace_id: currentWorkspace, state: project });
  const getHost = () => ({ workspaceId, apply, getProjectSnapshot });
  const draw = (requested = design, stillActive = () => true, start = getProjectSnapshot()) =>
    drawStudioCharacterDesign(getHost, start, requested, selection, 'drawing-request', stillActive);
  return {
    apply, getHost, getProjectSnapshot, draw, update, changeBoard, history,
    switchWorkspace: () => { currentWorkspace = 'another-book'; },
    project: () => project,
  };
}

beforeEach(() => {
  transport.invoke.mockReset();
});

describe('Independent character design', () => {
  it('validates role plan fields and bounds', () => {
    expect(readStudioCharacterDesign({ ...design, name: ' 毛毛 ', description: '' })).toEqual({ ...design, description: '' });
    expect(readStudioCharacterDesign({ ...design, existingCharacterId: 'momo', layout: 'single' }))
      .toEqual({ ...design, existingCharacterId: 'momo', layout: 'single' });
    for (const changes of [
      { name: ' ' }, { name: '毛'.repeat(81) }, { description: '字'.repeat(1001) },
      { existingCharacterId: undefined }, { existingCharacterId: '../momo' }, { instructions: ' ' },
      { instructions: '😀'.repeat(4001) }, { instructions: 'prompt\0' }, { layout: 'wide' }, { pageId: 'page-1' },
    ]) {
      expect(readStudioCharacterDesign({ ...design, ...changes })).toBeNull();
    }
  });

  it('stages a standalone candidate for a book with no pages and adopts it in one undoable materials edit', async () => {
    const editor = setup();
    const before = editor.project();
    transport.invoke.mockResolvedValueOnce({ filename: image }).mockResolvedValueOnce(reference);

    const candidate = (await editor.draw())!;
    expect(candidate).toMatchObject({ id: 'drawing-request', name: design.name, image });
    expect(transport.invoke).toHaveBeenCalledExactlyOnceWith('storyboard_generate_character_reference', {
      request: {
        workspaceId, requestId: 'drawing-request', ...selection, name: design.name, description: design.description,
        style, instructions: design.instructions, layout: design.layout, references: [styleReference],
      },
    });
    expect(editor.project()).toBe(before);
    expect(editor.apply).not.toHaveBeenCalled();

    await expect(applyStudioCharacterDesign(editor.getHost, candidate, () => true)).resolves.toBe(true);
    expect(transport.invoke).toHaveBeenLastCalledWith('storyboard_promote_character_reference', { workspaceId, filename: image });
    expect(editor.apply).toHaveBeenCalledExactlyOnceWith([{ type: 'materials', characters: [
      { id: expect.any(String), name: design.name, description: design.description, reference },
    ] }], before.last_modified);
    expect(editor.project().visible_images).toEqual([]);
    expect(editor.project().storyboard?.references).toEqual(before.storyboard?.references);
    expect(editor.history.undo()).toEqual(before);
    expect(editor.history.canUndo).toBe(false);
  });

  it('updates a named existing card by stable ID, preserving the authored name and nonempty description', async () => {
    const existingEnglishRole = { ...original, name: 'Momo' };
    const editor = setup([existingEnglishRole]);
    const role = { ...design, name: 'ＭＯＭＯ', existingCharacterId: existingEnglishRole.id };
    transport.invoke.mockResolvedValueOnce({ filename: image }).mockResolvedValueOnce(reference);
    const candidate = (await editor.draw(role))!;
    expect(transport.invoke).toHaveBeenCalledExactlyOnceWith('storyboard_generate_character_reference', {
      request: expect.objectContaining({
        name: existingEnglishRole.name, description: design.description, existingReference: originalReference,
      }),
    });
    expect(candidate.name).toBe(existingEnglishRole.name);
    expect(getStoryboard(editor.project()).characters).toEqual([existingEnglishRole]);
    await expect(applyStudioCharacterDesign(editor.getHost, candidate, () => true)).resolves.toBe(true);
    expect(getStoryboard(editor.project()).characters).toEqual([{ ...existingEnglishRole, reference }]);
    expect(editor.history.undo()?.storyboard?.characters).toEqual([existingEnglishRole]);
  });

  it('passes a conversation image to standalone drawing without discarding either the book style or the prior role identity', async () => {
    const editor = setup([original]);
    const attached = `style-ref-${'f'.repeat(64)}.png`;
    transport.invoke.mockResolvedValueOnce({ filename: image });
    const candidate = await drawStudioCharacterDesign(editor.getHost, editor.getProjectSnapshot(), {
      ...design, existingCharacterId: original.id,
    }, selection, 'drawing-request', () => true, [attached]);
    expect(candidate?.name).toBe(original.name);
    expect(transport.invoke).toHaveBeenCalledExactlyOnceWith('storyboard_generate_character_reference', {
      request: expect.objectContaining({
        attachments: [attached], references: [styleReference], existingReference: originalReference, description: design.description,
      }),
    });
    expect(editor.apply).not.toHaveBeenCalled();
  });

  it('requires the planner ID for an existing name, then fills an empty description when adopted', async () => {
    const editor = setup([{ ...original, name: 'Momo', description: ' ' }]);
    await expect(editor.draw({ ...design, name: 'ＭＯＭＯ' })).rejects.toThrow('STUDIO_CHARACTER_DESIGN_CONFLICT');
    expect(transport.invoke).not.toHaveBeenCalled();
    transport.invoke.mockResolvedValueOnce({ filename: image }).mockResolvedValueOnce(reference);
    const candidate = (await editor.draw({ ...existingDesign, name: 'ＭＯＭＯ' }))!;
    expect(transport.invoke).toHaveBeenCalledExactlyOnceWith('storyboard_generate_character_reference', {
      request: expect.objectContaining({ existingReference: originalReference, description: design.description }),
    });
    await applyStudioCharacterDesign(editor.getHost, candidate, () => true);
    expect(getStoryboard(editor.project()).characters).toEqual([{ ...original, name: 'Momo', description: design.description, reference }]);
  });

  it('preserves unrelated edits during both awaits and uses the newest project revision', async () => {
    const editor = setup([original]);
    const withPage = applyStudioBatch(editor.project(), 'en-US', [{
      type: 'paginate', cover: 'Paper', title: null, author: 'Momo', pages: [{ text: 'Old caption', scene: 'Rain' }],
    }]).state;
    editor.update(withPage);
    const [, pageId] = getStoryboard(withPage).page_ids;
    const other = { id: 'mica', name: 'Mica', description: 'Green boots' };
    transport.invoke.mockImplementationOnce(async () => {
      editor.update(applyStudioBatch(editor.project(), 'en-US', [{ type: 'edit', pageId, text: 'New caption' }]).state);
      return { filename: image };
    }).mockImplementationOnce(async () => {
      editor.changeBoard({ style: 'Dark ink', characters: [original, other] });
      return reference;
    });
    const candidate = (await editor.draw(existingDesign))!;
    await expect(applyStudioCharacterDesign(editor.getHost, candidate, () => true)).resolves.toBe(true);
    expect(editor.apply).toHaveBeenCalledExactlyOnceWith([{ type: 'materials', characters: [{ ...original, reference }, other] }], 'revision-3');
    expect(editor.project().storyboard?.style).toBe('Dark ink');
    expect(editor.project().languages?.['en-US'].script).toContain('New caption');
    expect(editor.history.undo()?.storyboard?.characters).toEqual([original, other]);
  });

  it('blocks drawing on ambiguous names, conflicting IDs, or a full card list before opening the generator', async () => {
    const ambiguous = setup([original, { ...original, id: 'second' }]);
    const conflicting = setup([original, { ...original, name: 'Ada', id: 'ada' }]);
    const full = setup(Array.from({ length: MAX_STORY_CHARACTERS }, (_, index) =>
      ({ id: `role-${index}`, name: `Role ${index}`, description: '' })));
    await expect(ambiguous.draw()).rejects.toThrow('STUDIO_CHARACTER_DESIGN_CONFLICT');
    await expect(conflicting.draw({ ...design, existingCharacterId: 'ada' })).rejects.toThrow('STUDIO_CHARACTER_DESIGN_CONFLICT');
    await expect(conflicting.draw({ ...design, existingCharacterId: 'missing' })).rejects.toThrow('STUDIO_CHARACTER_DESIGN_CONFLICT');
    await expect(full.draw()).rejects.toThrow('STUDIO_CHARACTER_DESIGN_FULL');
    expect(transport.invoke).not.toHaveBeenCalled();
  });

  it('rechecks drawing inputs before and after calling the generator', async () => {
    const editor = setup([original]);
    const project = editor.getProjectSnapshot();
    editor.changeBoard({ style: 'Fresh pencil' });
    await expect(editor.draw(existingDesign, () => true, project)).rejects.toThrow('STUDIO_CHARACTER_DESIGN_STALE');
    expect(transport.invoke).not.toHaveBeenCalled();
    transport.invoke.mockImplementationOnce(async () => {
      editor.changeBoard({ references: [originalReference] });
      return { filename: image };
    });
    await expect(editor.draw(existingDesign)).rejects.toThrow('STUDIO_CHARACTER_DESIGN_STALE');
    expect(editor.apply).not.toHaveBeenCalled();
  });

  it('keeps a new candidate from overwriting a card created while its adoption is pending', async () => {
    const editor = setup();
    transport.invoke.mockResolvedValueOnce({ filename: image }).mockImplementationOnce(async () => {
      editor.changeBoard({ characters: [original] });
      return reference;
    });
    const candidate = (await editor.draw())!;
    await expect(applyStudioCharacterDesign(editor.getHost, candidate, () => true)).rejects.toThrow('STUDIO_CHARACTER_DESIGN_STALE');
    expect(editor.apply).not.toHaveBeenCalled();
    expect(getStoryboard(editor.project()).characters).toEqual([original]);
  });

  it('leaves the original reference in place after failed promotion and supports retrying the same candidate', async () => {
    const editor = setup([original]);
    transport.invoke.mockResolvedValueOnce({ filename: image }).mockRejectedValueOnce('temporary asset failure')
      .mockResolvedValueOnce(image).mockResolvedValueOnce(reference);
    const candidate = (await editor.draw(existingDesign))!;
    await expect(applyStudioCharacterDesign(editor.getHost, candidate, () => true)).rejects.toBe('temporary asset failure');
    await expect(applyStudioCharacterDesign(editor.getHost, candidate, () => true)).rejects.toThrow('STUDIO_INVALID_CHARACTER_DESIGN');
    expect(editor.apply).not.toHaveBeenCalled();
    expect(getStoryboard(editor.project()).characters).toEqual([original]);
    await expect(applyStudioCharacterDesign(editor.getHost, candidate, () => true)).resolves.toBe(true);
    expect(getStoryboard(editor.project()).characters).toEqual([{ ...original, reference }]);
  });

  it('ignores an image response that arrives after cancellation', async () => {
    const editor = setup();
    let active = true;
    transport.invoke.mockImplementationOnce(async () => {
      active = false;
      return { filename: image };
    });
    await expect(editor.draw(design, () => active)).resolves.toBeNull();
    expect(editor.apply).not.toHaveBeenCalled();
  });

  it('does not apply a candidate when the workspace changes during promotion', async () => {
    const editor = setup();
    transport.invoke.mockResolvedValueOnce({ filename: image }).mockImplementationOnce(async () => {
      editor.switchWorkspace();
      return reference;
    });
    const candidate = (await editor.draw())!;
    await expect(applyStudioCharacterDesign(editor.getHost, candidate, () => true)).rejects.toThrow('PROJECT_WORKSPACE_CHANGED');
    expect(editor.apply).not.toHaveBeenCalled();
  });
});
