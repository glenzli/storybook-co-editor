import { describe, expect, it, vi } from 'vitest';
import { ProjectHistory, sameProjectContent } from '../../project/history';
import { createProjectLanguage } from '../../project/languages';
import type { ProjectState, StoryCharacter } from '../../project/model';
import { getStoryboard, MAX_STORY_CHARACTERS } from '../../project/storyboard';
import type { StudioCharacterExtraction, StudioDockProps } from '../../storyboard/contract';
import { applyStudioBatch } from '../../storyboard/operations';
import { buildStudioContext } from '../../storyboard/preview';
import { applyStudioCharacterExtraction } from './studioCharacterExtraction';

vi.mock('../../i18n', () => ({ default: { t: (key: string) => key } }));

const cropBox = { left: 120, top: 90, right: 360, bottom: 720 };
const imageReference = (digit: string) => `style-ref-${digit.repeat(64)}.png`;
type Candidate = StudioCharacterExtraction['cards'][number];
const candidate = (name: string, overrides: Partial<Candidate> = {}): Candidate => ({
  name, description: '', existingCharacterId: null, box: cropBox, ...overrides,
});

function setup(characters: StoryCharacter[] = []) {
  const original: ProjectState = {
    project_name: 'Lantern Walk', last_modified: 'initial', visible_images: ['first.png', 'second.png'], trashed_images: [],
    canvas_width: 824, canvas_height: 640, default_language: 'en-US',
    languages: { 'en-US': createProjectLanguage('en-US', '[Cover]\nLantern Walk\n[1]\nThey spotted a lantern.') },
    storyboard: { page_ids: ['first', 'second'], scenes: {}, source: 'Original', style: 'Ink wash', references: [], characters },
  };
  let state = original;
  let selected = 'first';
  const history = new ProjectHistory<ProjectState>(structuredClone, 50, sameProjectContent);
  history.reset(original);
  const context = () => buildStudioContext({ workspace_id: 'book', state }, 'en-US', selected);
  const expected = context();
  const crop = vi.fn<StudioDockProps['extractCharacterReferences']>().mockResolvedValue([]);
  const apply = vi.fn<StudioDockProps['apply']>((actions, expectedLastModified) => {
    expect(expectedLastModified).toBe(state.last_modified);
    const result = applyStudioBatch(state, expected.language, actions);
    expect(result.selectedPageId).toBeUndefined();
    state = { ...result.state, last_modified: 'applied' };
    history.push(state);
  });
  const extract = (cards: Candidate[], hasPreview = true, signal = new AbortController().signal,
    cropSource?: StudioCharacterExtraction['cropSource']) => applyStudioCharacterExtraction(
    () => ({ getProjectSnapshot: () => ({ workspace_id: 'book', state }), context, apply, extractCharacterReferences: crop }),
    { pageId: 'first', cards, cropSource },
    { context: expected, sourceImage: 'first.png', hasPreview }, signal,
  );
  return {
    apply, crop, extract, context, history, original, state: () => state,
    select: (id: string) => { selected = id; },
    update: (patch: Partial<ProjectState>) => { state = { ...state, ...patch }; },
  };
}

describe('chat character extraction', () => {
  it('preserves manual fields, resolves aliases by ID, and saves the result as one undoable change', async () => {
    const mom = { id: 'mom', name: 'Mom', description: 'User-written description', reference: imageReference('a') };
    const child = { id: 'child', name: 'Lina', description: ' ' };
    const other = { id: 'owl', name: 'Owl', description: 'Round glasses' };
    const { apply, crop, extract, history, original, state } = setup([mom, child, other]);
    crop.mockResolvedValueOnce([imageReference('b'), undefined]);

    const result = await extract([
      candidate(' ＭＯＭ ', { existingCharacterId: mom.id, description: 'Different clothing' }),
      candidate('Kid', { existingCharacterId: child.id, box: null, description: 'A red checked coat' }),
      candidate('Kid', { existingCharacterId: child.id }),
      candidate(' Little   fox ', { description: 'A red scarf' }),
    ]);

    expect(crop).toHaveBeenCalledExactlyOnceWith('first', [cropBox, cropBox], original.last_modified, expect.any(AbortSignal), 'preview');
    expect(result).toEqual({ added: 1, updated: 1, references: 1, missingReferences: 1, skipped: 0 });
    expect(apply).toHaveBeenCalledTimes(1);
    expect(state().storyboard?.characters).toEqual([
      mom, { ...child, description: 'A red checked coat', reference: imageReference('b') }, other,
      { id: expect.any(String), name: 'Little   fox', description: 'A red scarf' },
    ]);
    expect(state().storyboard?.style).toBe(original.storyboard?.style);
    expect(state().storyboard?.source).toBe(original.storyboard?.source);
    expect(history.undo()).toEqual(original);
    expect(history.redo()).toEqual(state());
  });

  it('saves text alone after an unavailable preview and never tries to crop another view', async () => {
    const { apply, crop, extract, state } = setup();
    const result = await extract([candidate('Fox', { description: 'Red scarf' })], false);
    expect(crop).not.toHaveBeenCalled();
    expect(apply).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ added: 1, updated: 0, references: 0, missingReferences: 1, skipped: 0 });
    expect(getStoryboard(state()).characters[0]).toEqual({ id: expect.any(String), name: 'Fox', description: 'Red scarf' });
  });

  it('crops the native-inspected artwork even without a rendered preview', async () => {
    const { crop, extract, state } = setup();
    crop.mockResolvedValueOnce([imageReference('a')]);
    await expect(extract([candidate('Fox')], false, undefined, 'artwork')).resolves.toMatchObject({ added: 1, references: 1 });
    expect(crop).toHaveBeenCalledExactlyOnceWith('first', [cropBox], 'initial', expect.any(AbortSignal), 'artwork');
    expect(getStoryboard(state()).characters[0].reference).toBe(imageReference('a'));
  });

  it('does not resolve a colliding model-supplied new name or override an explicit stable ID', async () => {
    const card = { id: 'fox', name: 'Fox', description: '' };
    const other = { id: 'owl', name: 'Owl', description: '' };
    const { apply, crop, extract } = setup([card, other]);
    for (const cards of [[candidate(' ＦＯＸ ')], [candidate('Owl', { existingCharacterId: card.id })],
      [candidate('Little fox'), candidate(' ＬＩＴＴＬＥ  ＦＯＸ ')]]) {
      await expect(extract(cards)).rejects.toThrow('STUDIO_INVALID_CHARACTER_EXTRACTION');
    }
    expect(crop).not.toHaveBeenCalled();
    expect(apply).not.toHaveBeenCalled();
  });

  it('lets the user browse another page while cropping the original illustration', async () => {
    const { apply, crop, context, extract, select } = setup();
    crop.mockImplementationOnce(async () => {
      select('second');
      return [imageReference('c')];
    });
    await expect(extract([candidate('Fox')])).resolves.toMatchObject({ added: 1, references: 1 });
    expect(crop).toHaveBeenCalledExactlyOnceWith('first', [cropBox], 'initial', expect.any(AbortSignal), 'preview');
    expect(context().selectedPageId).toBe('second');
    expect(apply).toHaveBeenCalledTimes(1);
  });

  it('fills an existing card by ID at the limit and skips an overflow candidate', async () => {
    const characters = Array.from({ length: MAX_STORY_CHARACTERS }, (_, index) => ({
      id: `card-${index}`, name: `Card ${index}`, description: '',
    }));
    const { crop, extract, state } = setup(characters);
    crop.mockResolvedValueOnce([imageReference('d')]);
    await expect(extract([candidate('Extra'), candidate('Card 0', { existingCharacterId: characters[0].id })])).resolves.toEqual({
      added: 0, updated: 1, references: 1, missingReferences: 0, skipped: 1,
    });
    expect(state().storyboard?.characters).toHaveLength(MAX_STORY_CHARACTERS);
    expect(state().storyboard?.characters?.[0]).toEqual({ ...characters[0], reference: imageReference('d') });
  });

  it('leaves an already complete match and the project history unchanged', async () => {
    const card = { id: 'fox', name: 'Fox', description: 'Red scarf', reference: imageReference('e') };
    const { apply, crop, extract, history, state } = setup([card]);
    await expect(extract([candidate(' fox ', { existingCharacterId: card.id, description: 'Blue scarf' })])).resolves.toEqual({
      added: 0, updated: 0, references: 0, missingReferences: 0, skipped: 0,
    });
    expect(crop).not.toHaveBeenCalled();
    expect(apply).not.toHaveBeenCalled();
    expect(history.canUndo).toBe(false);
    expect(state().storyboard?.characters).toEqual([card]);
  });

  it('does not save if the original page asset or revision changes during crop import', async () => {
    const retry = setup();
    retry.crop.mockImplementationOnce(async () => {
      retry.update({ visible_images: ['new-first.png', 'second.png'], last_modified: 'replaced' });
      return [imageReference('f')];
    });
    await expect(retry.extract([candidate('Fox')])).rejects.toThrow('STUDIO_CHARACTER_EXTRACTION_STALE');
    expect(retry.apply).not.toHaveBeenCalled();
    expect(retry.state().storyboard?.characters).toEqual([]);
  });

  it('does not save after Stop, even when the in-flight crop returns later', async () => {
    const controller = new AbortController();
    const { apply, crop, extract } = setup();
    let deliver: ((references: string[]) => void) | undefined;
    crop.mockReturnValueOnce(new Promise<string[]>(resolve => { deliver = resolve; }));
    const stopped = extract([candidate('Fox')], true, controller.signal);
    expect(crop).toHaveBeenCalledOnce();
    controller.abort();
    deliver!([imageReference('5')]);
    await expect(stopped).rejects.toMatchObject({ name: 'AbortError' });
    expect(apply).not.toHaveBeenCalled();
  });
});
