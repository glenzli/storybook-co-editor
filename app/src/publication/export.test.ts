import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectState } from '../project/model';
import { PROJECT_SCHEMA_VERSION } from '../project/migrate';
import type { StoryPage, StoryTextLayout } from '../utils/storyPageRenderer';

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  buildStoryPages: vi.fn(),
  layoutStoryPageText: vi.fn(),
  drawStoryPageText: vi.fn(),
  renderStoryPageArtworkToCanvas: vi.fn(),
}));

vi.mock('../i18n', () => ({ default: { t: (key: string) => key, getFixedT: (language: string) => (key: string) => `${language}:${key}` }, getPublicationLanguage: (language: string) => language }));

vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }));
vi.mock(import('../utils/storyPageRenderer'), async importOriginal => ({
  ...await importOriginal(),
  buildStoryPages: mocks.buildStoryPages,
  layoutStoryPageText: mocks.layoutStoryPageText,
  drawStoryPageText: mocks.drawStoryPageText,
  renderStoryPageArtworkToCanvas: mocks.renderStoryPageArtworkToCanvas,
}));

import { buildPublishedTextLayers, exportWebPublication, getWebPublicationPageCount } from './export';

const projectState: ProjectState = {
  schema_version: PROJECT_SCHEMA_VERSION,
  project_name: 'Publication',
  last_modified: '2026-09-05T00:00:00Z',
  visible_images: ['same.png', 'same.png', 'same.png'],
  trashed_images: [],
  default_language: 'zh-CN',
  languages: {
    'zh-CN': {
      script: '[Cover]\n出版物',
      publication_metadata: { title: '出版物', language: 'zh-CN', copyright_page_mode: 'none' },
    },
    'en-US': {
      script: '[Cover]\nPublication',
      publication_metadata: { title: 'Publication', language: 'en-US', copyright_page_mode: 'none' },
    },
  },
  canvas_width: 100,
  canvas_height: 100,
  page_settings: {
    '1': { print_only: true },
  },
};

function storyPage(index: number): StoryPage {
  return {
    index,
    role: index === 0 ? 'cover' : 'body',
    width: 100,
    height: 100,
    image: {
      source: 'same.png',
      scale: 1,
      offsetX: 0,
      offsetY: 0,
      backgroundColor: '#ffffff',
      adjustments: {
        brightness: 0,
        exposure: 0,
        highlights: 0,
        shadows: 0,
        contrast: 0,
        saturate: 0,
        temperature: 0,
        tint: 0,
        selective_colors: [],
        remove_white_bg: 0,
      },
    },
    textLayers: [],
  };
}

function washTextLayout(): StoryTextLayout {
  return {
    id: 'main',
    sourceText: 'A quiet line',
    fontFamily: 'serif',
    fontFamilyStack: 'serif',
    fontWeight: 300,
    fontSize: 20,
    lineHeight: 30,
    color: '#ffffff',
    alignment: 'center',
    baseline: 'bottom',
    maxWidth: 48,
    lines: [{ text: 'A quiet line', x: 50, y: 60, width: 50 }],
    bounds: { x: 25, y: 30, width: 50, height: 30 },
    stroke: null,
    shadow: null,
    backdrop: {
      kind: 'wash',
      color: 'rgba(18,32,46,0.355)',
      x: 10,
      y: 30,
      width: 80,
      height: 40,
      paddingX: 13.6,
      paddingY: 6.4,
      radius: 10,
      feather: 1.8,
      path: 'M10 30 L90 70 Z',
    },
  };
}

describe('web publication export', () => {
  beforeEach(() => {
    mocks.invoke.mockReset().mockImplementation((command: string) => {
      if (command === 'encode_publication_webp') return Promise.resolve('AQ==');
      if (command === 'write_publication_package') {
        return Promise.resolve({ path: '/tmp/book.scpub', bytes: 1, sha256: '0'.repeat(64) });
      }
      return Promise.reject(new Error(`Unexpected command: ${command}`));
    });
    mocks.buildStoryPages.mockReset().mockReturnValue([storyPage(0), storyPage(1), storyPage(2)]);
    mocks.layoutStoryPageText.mockReset().mockReturnValue([]);
    mocks.renderStoryPageArtworkToCanvas.mockReset().mockResolvedValue({
      width: 100, height: 100,
      toBlob: (callback: (blob: Blob) => void) => callback(new Blob([new Uint8Array([1])], { type: 'image/png' })),
    });
    vi.stubGlobal('document', {
      createElement: () => ({ width: 0, height: 0, getContext: () => ({ measureText: (text: string) => ({ width: text.length * 0.8 }), fillRect: vi.fn() }), toBlob: (callback: (blob: Blob) => void) => callback(new Blob([new Uint8Array([1])], { type: 'image/png' })) }),
    });
    vi.stubGlobal('btoa', () => 'AQ==');
    vi.stubGlobal('atob', () => String.fromCharCode(1));
  });

  it('preserves authored apostrophes alongside the display text and frozen web lines', () => {
    mocks.layoutStoryPageText.mockReturnValue([{
      ...washTextLayout(), sourceText: 'Mom’s Board', displayText: 'Momʼs Board',
      lines: [{ text: 'Momʼs Board', x: 60, y: 60, width: 80 }],
    }]);
    const [published] = buildPublishedTextLayers(storyPage(0));
    expect(published.text).toBe('Momʼs Board');
    expect(published.lines[0].text).toBe(published.text);
    expect(published.sourceText).toBe('Mom’s Board');
  });

  it.each([[-12, 70, 0, 58], [35, 90, 35, 65]])('intersects an overhanging text clip with the paper', (x, width, pageX, pageWidth) => {
    const frame = { x, y: 15, width, height: 40 };
    mocks.layoutStoryPageText.mockReturnValue([{ ...washTextLayout(), region: frame, clip: frame }]);
    const [published] = buildPublishedTextLayers(storyPage(0));
    expect(published.clip).toEqual({ x: pageX, y: 15, width: pageWidth, height: 40 });
    expect(published.text).toBe('A quiet line');
  });

  it.each([{ opticalQuoteAlignment: true }, { rotation: -27 }, { punctuationSpacing: 'compact' as const },
    { simulateBold: true }, { spans: [{ start: 1, end: 6, text_color: '#b23456' }] },
  ])('keeps special text paint in separate lossless layers (%o)', async textPaint => {
    const cover = { ...storyPage(0), textLayers: [{
      id: 'main', text: '“Cover”', fontFamily: 'Yozai', fontWeight: 400, fontSize: 40,
      color: '#111111', alignment: 'left' as const, readabilityMode: 'none' as const,
      readabilityStrength: 0, maxWidthPercent: 90, offsetX: 0, offsetY: 0, ...textPaint,
    }] };
    mocks.buildStoryPages.mockReturnValue([cover, storyPage(1), storyPage(2)]);
    mocks.layoutStoryPageText.mockImplementation((_context, page: StoryPage) => page.index === 0 ? [washTextLayout()] : []);
    await exportWebPublication({ projectState, imageSources: projectState.visible_images, resolveImageSource: source => source, targetPath: '/tmp/book.scpub' });
    const manifest = JSON.parse(mocks.invoke.mock.calls[mocks.invoke.mock.calls.length - 1][1].manifestJson);
    expect(manifest.formatVersion).toBe('20270101.01');
    expect(manifest.resources.map((resource: { path: string }) => resource.path)).toEqual([
      'pages/0001.webp', 'pages/0002.webp', 'pages/text-1-1.webp', 'pages/text-2-1.webp',
    ]);
    expect(manifest.languages[0].pages[0].textImage.src).toBe('pages/text-1-1.webp');
    expect(manifest.languages[1].pages[0].textImage.src).toBe('pages/text-2-1.webp');
    expect(manifest.languages[0].pages[1].textImage).toBeUndefined();
    expect(mocks.invoke.mock.calls.filter(([command, args]) => command === 'encode_publication_webp' && args.lossless)).toHaveLength(2);
  });

  it.each([
    ['left', 30, [60, 40]],
    ['center', 60, [60, 60]],
    ['right', 90, [60, 80]],
  ] as const)('freezes a %s editor alignment as legacy-compatible centered line coordinates', (alignment, anchor, frozenX) => {
    mocks.layoutStoryPageText.mockReturnValue([{
      ...washTextLayout(), alignment,
      lines: [{ text: 'Wide line', x: anchor, y: 30, width: 60 }, { text: 'Short', x: anchor, y: 60, width: 20 }],
      bounds: { x: 30, y: 0, width: 60, height: 60 },
    }]);
    const [published] = buildPublishedTextLayers(storyPage(0));
    expect(published.style.align).toBe('center');
    expect(published.position).toMatchObject({ x: 60, y: 60, anchor: 'center-bottom' });
    expect(published.lines).toEqual([
      { text: 'Wide line', x: frozenX[0], y: 30 },
      { text: 'Short', x: frozenX[1], y: 60 },
    ]);
  });

  it.each([false, true])('keeps the region publication format with edge paint enabled: %s', async edgePaint => {
    const composedPage = { ...storyPage(0), imageLayers: [storyPage(0).image, { ...storyPage(0).image, source: 'second.png' }] };
    const region = { x: 10, y: 20, width: 60, height: 70 };
    const secondLayer = { ...washTextLayout(), id: 'text-2', region, ...(!edgePaint && { backdrop: null, clip: region }) };
    mocks.buildStoryPages.mockReturnValue([composedPage, storyPage(1), storyPage(2)]);
    // Publish from the layout measurement rather than the page image projection.
    mocks.layoutStoryPageText.mockImplementation((_context, page: StoryPage) => page.index === 0
      ? [washTextLayout(), secondLayer]
      : []);
    const resolver = (source: string) => `asset:${source}`;
    await exportWebPublication({ projectState, imageSources: projectState.visible_images, resolveImageSource: resolver, targetPath: '/tmp/book.scpub' });
    expect(mocks.renderStoryPageArtworkToCanvas).toHaveBeenNthCalledWith(1, composedPage);
    expect(mocks.buildStoryPages.mock.calls.every(call => call[2] === resolver)).toBe(true);
    const manifest = JSON.parse(mocks.invoke.mock.calls[mocks.invoke.mock.calls.length - 1][1].manifestJson);
    expect(manifest.formatVersion).toBe('20261222.01');
    for (const language of manifest.languages) {
      expect(language.pages[0].textLayers.map((layer: { id: string }) => layer.id)).toEqual(['main', 'text-2']);
      expect(language.pages[0].textLayers[1].clip).toEqual(edgePaint ? { x: 0, y: 0, width: 100, height: 100 } : region);
    }
    mocks.layoutStoryPageText.mockReturnValue([{ ...washTextLayout(), regionOverflow: true }]);
    expect(() => buildPublishedTextLayers(composedPage)).toThrow('PUBLICATION_TEXT_REGION_TOO_SMALL');
  });

  it('omits print-only pages and writes contiguous output order and paths', async () => {
    const progress = vi.fn();
    mocks.layoutStoryPageText.mockReturnValue([washTextLayout()]);

    await exportWebPublication({
      projectState,
      imageSources: projectState.visible_images,
      targetPath: '/tmp/book.scpub',
      createdAt: '2026-09-05T00:00:00Z',
      onProgress: progress,
    });

    expect(mocks.invoke.mock.calls.map(([command]) => command)).toEqual([
      'encode_publication_webp',
      'encode_publication_webp',
      'write_publication_package',
    ]);
    expect(mocks.invoke).toHaveBeenNthCalledWith(1, 'encode_publication_webp', {
      pngBase64: 'AQ==',
    });
    const [command, args] = mocks.invoke.mock.calls[2] as [string, { manifestJson: string }];
    const manifest = JSON.parse(args.manifestJson);

    expect(command).toBe('write_publication_package');
    expect(manifest.formatVersion).toBe('20260908.02');
    expect(manifest.defaultLanguage).toBe('zh-CN');
    expect(manifest.languages.map((language: { language: string }) => language.language)).toEqual([
      'zh-CN',
      'en-US',
    ]);
    expect(manifest.pages.map((page: { order: number }) => page.order)).toEqual([0, 1]);
    expect(manifest.pages.map((page: { image: { src: string } }) => page.image.src)).toEqual([
      'pages/0001.webp',
      'pages/0002.webp',
    ]);
    expect(manifest.pages[0].id).not.toBe(manifest.pages[1].id);
    expect(manifest.pages[0]).not.toHaveProperty('textLayers');
    expect(manifest.languages.every((language: { pages: unknown[] }) => language.pages.length === 2)).toBe(true);
    expect(manifest.languages[0].pages[0].textLayers[0].style).toMatchObject({
      fontWeight: 300,
      backdropKind: 'wash',
      backdropPaddingX: 13.6,
      backdropPaddingY: 6.4,
      backdropFeather: 1.8,
      backdropPath: 'M10 30 L90 70 Z',
    });
    expect(mocks.buildStoryPages.mock.calls.map(([state]) => state.global_script)).toEqual([
      '[Cover]\n出版物',
      '[Cover]\n出版物',
      '[Cover]\nPublication',
    ]);
    expect(progress.mock.calls).toEqual([
      [{ current: 1, total: 2 }],
      [{ current: 2, total: 2 }],
    ]);
  });
  it.each(['electronic', 'all'] as const)('includes localized copyright for %s and respects another language opting out', async mode => {
    const state: ProjectState = { ...projectState, canvas_width: 1024, canvas_height: 1024,
      languages: {
        ...projectState.languages,
        'zh-CN': { ...projectState.languages!['zh-CN'], publication_metadata: {
          title: '出版物', language: 'zh-CN', copyright_page_mode: mode,
          copyright_holder: 'Author', copyright_year: '2026', license_name: 'CC BY-NC-ND 4.0',
          identifiers: [{ scheme: 'DOI', value: '10.1234/example' }],
        } },
      },
    };
    const progress = vi.fn();
    await exportWebPublication({ projectState: state, imageSources: state.visible_images,
      targetPath: '/tmp/book.scpub', onProgress: progress });
    const manifest = JSON.parse(mocks.invoke.mock.calls[mocks.invoke.mock.calls.length - 1][1].manifestJson);
    expect(manifest.pages).toHaveLength(3);
    expect(manifest.pages.map((page: { image: { src: string } }) => page.image.src)).toEqual([
      'pages/0001.webp', 'pages/0002.webp', 'pages/0003.webp',
    ]);
    const [zh, en] = manifest.languages;
    expect(zh.pages.map((page: { role: string }) => page.role)).toEqual(['cover', 'copyright', 'body']);
    expect(en.pages.map((page: { id: string }) => page.id)).toEqual([manifest.pages[0].id, manifest.pages[2].id]);
    const copyright = zh.pages[1].textLayers;
    expect(copyright.map((layer: { text: string }) => layer.text).join(' ')).toContain('© 2026 Author');
    expect(copyright.map((layer: { text: string }) => layer.text).join(' ')).toContain('10.1234/example');
    expect(copyright.every((layer: { style: { baseline: string; align: string } }) =>
      layer.style.baseline === 'top' && layer.style.align === 'left')).toBe(true);
    expect(getWebPublicationPageCount(state)).toBe(3);
    expect(progress.mock.calls[progress.mock.calls.length - 1]).toEqual([{ current: 3, total: 3 }]);
  });

  it('places copyright after a title page and freezes both language editions', async () => {
    mocks.buildStoryPages.mockReturnValue([storyPage(0), { ...storyPage(1), role: 'title' }, storyPage(2)]);
    const state: ProjectState = { ...projectState, page_settings: {}, canvas_width: 1024, canvas_height: 1024,
      languages: Object.fromEntries(Object.entries(projectState.languages!).map(([tag, language]) =>
        [tag, { ...language, publication_metadata: { ...language.publication_metadata,
          copyright_page_mode: 'electronic', copyright_holder: 'Glen Li', copyright_year: '2026' } }])),
    };
    await exportWebPublication({ projectState: state, imageSources: state.visible_images, targetPath: '/tmp/book.scpub' });
    const manifest = JSON.parse(mocks.invoke.mock.calls[mocks.invoke.mock.calls.length - 1][1].manifestJson);
    for (const language of manifest.languages) {
      expect(language.pages.map((page: { role: string }) => page.role)).toEqual(['cover', 'title', 'copyright', 'body']);
    }
    expect(manifest.languages[0].pages[2].textLayers[0].text).not.toBe(manifest.languages[1].pages[2].textLayers[0].text);
    expect(manifest.languages[0].pages[2].id).toBe(manifest.languages[1].pages[2].id);
  });

});
