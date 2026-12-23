import { createWorkspaceAssets } from '../project/instance';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createProjectLanguage } from '../project/languages';
import type { ProjectState } from '../project/model';
import { MAX_STORY_CHARACTERS } from '../project/storyboard';
import type { loadImage, renderStoryPageArtworkToCanvas } from '../utils/storyPageRenderer';
import { parseStudioCharacterExtraction } from './contract';
import { buildStudioContext } from './preview';
import { extractWorkspaceCharacterReferences, type BridgeHost } from './useStudioBridge';

const mocks = vi.hoisted(() => ({
  renderArtwork: vi.fn<typeof renderStoryPageArtworkToCanvas>(),
  loadRaw: vi.fn<typeof loadImage>(),
  importReference: vi.fn<(command: string, input: { workspaceId: string; dataUrl: string }) => Promise<string>>(),
}));

vi.mock('../i18n', () => ({ default: { t: (key: string) => key } }));
vi.mock('../utils/storyPageRenderer', async importOriginal => ({
  ...await importOriginal<typeof import('../utils/storyPageRenderer')>(),
  renderStoryPageArtworkToCanvas: mocks.renderArtwork,
  loadImage: mocks.loadRaw,
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.importReference }));

const workspaceId = 'character-workspace';
const pageId = 'page-a';
const revision = '2026-12-15T00:00:00Z';
const png = 'data:image/png;base64,fixture';
const reference = `style-ref-${'b'.repeat(64)}.png`;
const box = { left: 100, top: 250, right: 600, bottom: 1000 };
const card = { name: ' Mica ', description: 'Yellow jacket', existingCharacterId: 'character-mica', box };

function setup() {
  let state: ProjectState = {
    project_name: 'Character cards', last_modified: revision, canvas_width: 10_000, canvas_height: 53,
    visible_images: ['a.png', 'b.png'], trashed_images: [],
    languages: { 'en-US': createProjectLanguage('en-US', '[Cover]\nCaption on the cover') },
    default_language: 'en-US',
    image_adjustments: { '0': { scale: 1.5, offset_x: 12 } },
    storyboard: {
      page_ids: [pageId, 'page-b'], scenes: {}, source: '', style: '', references: [],
      characters: [{ id: 'character-mica', name: 'Mica', description: 'Yellow jacket', reference }],
    },
  };
  let selected = pageId;
  const host: BridgeHost = {
    workspaceId, assets: createWorkspaceAssets('http://127.0.0.1:18644', workspaceId), language: 'en-US', prepareGeneration: vi.fn(async workspace => ({ workspaceId: workspace })),
    getProjectSnapshot: () => ({ workspace_id: workspaceId, state }),
    getSelectedPageId: () => selected,
    selectPageId: id => { selected = id; },
    updateProjectState: vi.fn(),
  };
  const context = () => buildStudioContext(host.getProjectSnapshot()!, host.language, selected);
  const update = (patch: Partial<ProjectState>) => { state = { ...state, ...patch }; };
  return { host, context, update };
}

function canvasFixture() {
  const artwork = { width: 1280, height: 6 } as HTMLCanvasElement;
  const drawImage = vi.fn();
  const cropSizes: [number, number][] = [];
  vi.stubGlobal('document', { createElement: () => {
    const crop = { width: 0, height: 0, getContext: () => ({ drawImage }), toDataURL: () => {
      cropSizes.push([crop.width, crop.height]);
      return png;
    } };
    return crop;
  } });
  mocks.renderArtwork.mockResolvedValue(artwork);
  mocks.importReference.mockResolvedValue(reference);
  return { artwork, drawImage, cropSizes };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
beforeEach(() => {
  mocks.renderArtwork.mockReset();
  mocks.loadRaw.mockReset();
  mocks.importReference.mockReset();
});

describe('character extraction proposal', () => {
  it('identifies existing cards without exposing reference filenames and preserves a text-only proposal', () => {
    const { context } = setup();
    const live = context();
    expect(live.characters).toEqual([{ id: 'character-mica', name: 'Mica', description: 'Yellow jacket' }]);
    expect(parseStudioCharacterExtraction(undefined, live)).toBeNull();
    expect(parseStudioCharacterExtraction(null, live)).toBeNull();
    expect(parseStudioCharacterExtraction({ pageId, cards: [] }, live)).toEqual({ pageId, cards: [] });
    expect(parseStudioCharacterExtraction({ pageId, cards: [card, { ...card, box: null }] }, live)).toEqual({
      pageId, cards: [{ ...card, name: 'Mica' }, { ...card, name: 'Mica', box: null }],
    });
  });

  it('accepts an actual model-targeted illustrated page including print-only and rejects missing and unillustrated pages', () => {
    const { context, update } = setup();
    expect(parseStudioCharacterExtraction({ pageId: 'page-b', cards: [card], cropSource: 'artwork' }, context()))
      .toMatchObject({ pageId: 'page-b', cropSource: 'artwork' });
    expect(() => parseStudioCharacterExtraction({ pageId: 'missing', cards: [card] }, context())).toThrow('STUDIO_INVALID_CHARACTER_EXTRACTION');
    expect(() => parseStudioCharacterExtraction({ pageId, cards: [card], cropSource: 'some-file.png' }, context())).toThrow('STUDIO_INVALID_CHARACTER_EXTRACTION');
    update({ page_settings: { '0': { print_only: true } } });
    expect(parseStudioCharacterExtraction({ pageId, cards: [card] }, context())).toMatchObject({ pageId });
    update({ page_settings: {}, visible_images: ['blank://story-page-a', 'b.png'] });
    expect(() => parseStudioCharacterExtraction({ pageId, cards: [{ ...card, box: null }] }, context())).toThrow('STUDIO_INVALID_CHARACTER_EXTRACTION');
  });

  it('rejects invented IDs, file paths, invalid regions, and oversized cards', () => {
    const live = setup().context();
    for (const invalid of [
      { ...card, existingCharacterId: 'invented' }, { ...card, filename: '../private.png' },
      { ...card, box: { ...box, bottom: 1001 } }, { ...card, box: { ...box, left: 100.4 } },
      { ...card, box: { ...box, right: box.left } }, { ...card, box: { ...box, path: '/tmp/private.png' } },
      { ...card, name: ' ' }, { ...card, description: 'x'.repeat(1001) },
    ]) {
      expect(() => parseStudioCharacterExtraction({ pageId, cards: [invalid] }, live)).toThrow('STUDIO_INVALID_CHARACTER_EXTRACTION');
    }
    expect(() => parseStudioCharacterExtraction({ pageId, cards: Array(MAX_STORY_CHARACTERS + 1).fill(card) }, live))
      .toThrow('STUDIO_INVALID_CHARACTER_EXTRACTION');
  });
});

describe('selected-page character reference import', () => {
  it.for(['title', 'body'] as const)('reads and crops actual artwork from an illustrated print-only %s page', async role => {
    const { host, context, update } = setup();
    update({ languages: { 'en-US': createProjectLanguage('en-US', `[Cover]\nCaption on the cover\n${role === 'title' ? '[Title]' : '[1]'}\nReader text`) },
      page_settings: { '1': { print_only: true } } });
    expect(context().pages[1]).toMatchObject({ id: 'page-b', role, hasImage: true, printOnly: true, editable: true });
    expect(parseStudioCharacterExtraction({ pageId: 'page-b', cards: [card], cropSource: 'artwork' }, context())).toMatchObject({ pageId: 'page-b' });
    canvasFixture();
    const original = { naturalWidth: 4000, naturalHeight: 2000, width: 10, height: 10 } as HTMLImageElement;
    mocks.loadRaw.mockResolvedValueOnce(original);
    await expect(extractWorkspaceCharacterReferences(() => host, workspaceId, 'page-b', [box], revision, undefined, 'artwork'))
      .resolves.toEqual([reference]);
    expect(mocks.loadRaw).toHaveBeenCalledExactlyOnceWith('http://127.0.0.1:18644/workspaces/character-workspace/images/b.png', expect.any(AbortSignal));
    expect(host.getProjectSnapshot()?.state.page_settings?.['1']?.print_only).toBe(true);
  });

  it('renders one bounded text-free artwork with exact preview proportions and preserves card order', async () => {
    const { host } = setup();
    const { artwork, drawImage, cropSizes } = canvasFixture();
    mocks.importReference.mockRejectedValueOnce('STORYBOARD_REFERENCE_INVALID');
    await expect(extractWorkspaceCharacterReferences(() => host, workspaceId, pageId, [box, null, box], revision))
      .resolves.toEqual([undefined, undefined, reference]);
    expect(mocks.renderArtwork).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      width: 1280, height: 6, image: expect.objectContaining({ source: 'http://127.0.0.1:18644/workspaces/character-workspace/images/a.png', scale: 1.5, offsetX: 12 }),
    }), 1280, expect.any(AbortSignal));
    expect(drawImage.mock.calls).toEqual([[artwork, 128, 1, 640, 5, 0, 0, 512, 4], [artwork, 128, 1, 640, 5, 0, 0, 512, 4]]);
    expect(cropSizes).toEqual([[512, 4], [512, 4]]);
    expect(mocks.importReference.mock.calls).toEqual(Array(2).fill(['storyboard_import_reference', { workspaceId, dataUrl: png }]));
    expect(artwork.width).toBe(0);
    expect(host.updateProjectState).not.toHaveBeenCalled();
  });

  it('uses original normalized artwork geometry for an inspected page without caption or canvas transforms', async () => {
    const { host } = setup();
    const { drawImage, cropSizes } = canvasFixture();
    const original = { naturalWidth: 4000, naturalHeight: 2000, width: 10, height: 10 } as HTMLImageElement;
    mocks.loadRaw.mockResolvedValueOnce(original);
    await expect(extractWorkspaceCharacterReferences(() => host, workspaceId, 'page-b', [box], revision, undefined, 'artwork'))
      .resolves.toEqual([reference]);
    expect(mocks.loadRaw).toHaveBeenCalledExactlyOnceWith('http://127.0.0.1:18644/workspaces/character-workspace/images/b.png', expect.any(AbortSignal));
    expect(mocks.renderArtwork).not.toHaveBeenCalled();
    expect(drawImage).toHaveBeenCalledExactlyOnceWith(original, 400, 500, 2000, 1500, 0, 0, 512, 384);
    expect(cropSizes).toEqual([[512, 384]]);
  });

  it('skips artwork entirely for text-only cards and returns text-only on a recoverable decode error', async () => {
    const { host } = setup();
    await expect(extractWorkspaceCharacterReferences(() => host, workspaceId, pageId, [null], revision)).resolves.toEqual([undefined]);
    expect(mocks.renderArtwork).not.toHaveBeenCalled();
    mocks.renderArtwork.mockRejectedValueOnce(new Error('decoding failed'));
    await expect(extractWorkspaceCharacterReferences(() => host, workspaceId, pageId, [box, box], revision)).resolves.toEqual([undefined, undefined]);
    expect(mocks.importReference).not.toHaveBeenCalled();
  });

  it('keeps cropping the recorded page if the user browses to another page', async () => {
    const { host } = setup();
    const { artwork } = canvasFixture();
    let release!: (canvas: HTMLCanvasElement) => void;
    mocks.renderArtwork.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const pending = extractWorkspaceCharacterReferences(() => host, workspaceId, pageId, [box], revision);
    await vi.waitFor(() => expect(mocks.renderArtwork).toHaveBeenCalled());
    host.selectPageId('page-b');
    release(artwork);
    await expect(pending).resolves.toEqual([reference]);
    expect(mocks.renderArtwork).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      image: expect.objectContaining({ source: 'http://127.0.0.1:18644/workspaces/character-workspace/images/a.png' }),
    }), 1280, expect.any(AbortSignal));
  });

  it('does not import when the revision is old or changes while artwork is loading', async () => {
    const { host, update } = setup();
    await expect(extractWorkspaceCharacterReferences(() => host, workspaceId, pageId, [box], 'old')).rejects.toThrow('STALE_PROJECT_STATE');
    expect(mocks.renderArtwork).not.toHaveBeenCalled();
    const { artwork } = canvasFixture();
    let release!: (canvas: HTMLCanvasElement) => void;
    mocks.renderArtwork.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const pending = extractWorkspaceCharacterReferences(() => host, workspaceId, pageId, [box], revision);
    await vi.waitFor(() => expect(mocks.renderArtwork).toHaveBeenCalled());
    update({ last_modified: '2026-12-15T00:00:01Z' });
    release(artwork);
    await expect(pending).rejects.toThrow('STALE_PROJECT_STATE');
    expect(mocks.importReference).not.toHaveBeenCalled();
  });

  it('throws on cancellation during an import and never starts later imports', async () => {
    const { host } = setup();
    const { artwork } = canvasFixture();
    const controller = new AbortController();
    let release!: (name: string) => void;
    mocks.importReference.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const pending = extractWorkspaceCharacterReferences(() => host, workspaceId, pageId, [box, box], revision, controller.signal);
    await vi.waitFor(() => expect(mocks.importReference).toHaveBeenCalledTimes(1));
    controller.abort();
    release(reference);
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(mocks.importReference).toHaveBeenCalledTimes(1);
    expect(artwork.width).toBe(0);
  });

  it('times out a stalled import, retains completed references, and ignores a late result', async () => {
    vi.useFakeTimers();
    const { host } = setup();
    const { artwork } = canvasFixture();
    let release!: (name: string) => void;
    mocks.importReference.mockResolvedValueOnce(reference).mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const pending = extractWorkspaceCharacterReferences(() => host, workspaceId, pageId, [box, box, box], revision);
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.importReference).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(7_000);
    const references = await pending;
    release(reference);
    await Promise.resolve();
    expect(references).toEqual([reference, undefined, undefined]);
    expect(mocks.importReference).toHaveBeenCalledTimes(2);
    expect(artwork.width).toBe(0);
  });

  it('interrupts a stalled artwork load at the same deadline and retains text-only slots', async () => {
    vi.useFakeTimers();
    const { host } = setup();
    mocks.renderArtwork.mockImplementationOnce((_page, _max, signal) => new Promise((_, reject) => {
      signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
    }));
    const pending = extractWorkspaceCharacterReferences(() => host, workspaceId, pageId, [box], revision);
    await vi.advanceTimersByTimeAsync(7_000);
    await expect(pending).resolves.toEqual([undefined]);
    expect(mocks.importReference).not.toHaveBeenCalled();
  });
});
