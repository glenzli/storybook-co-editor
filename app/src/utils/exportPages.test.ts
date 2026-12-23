import { describe, expect, it, vi } from 'vitest';

vi.mock('../i18n', () => ({
  default: {
    t: (key: string) => key,
    getFixedT: () => (key: string) => key,
  },
  getPublicationLanguage: () => 'en-US',
}));

import type { ProjectState } from '../project/model';
import { createWorkspaceAssets } from '../project/instance';
import { adoptPageRegionArtwork, setPageLayout } from '../project/pageComposition';
import { buildExportPages } from './exportPages';

const projectState: ProjectState = {
  schema_version: 2,
  project_name: 'Output pages',
  last_modified: '2026-09-05T00:00:00Z',
  visible_images: ['cover.png', 'blank://print', 'page-2.png'],
  trashed_images: [],
  global_script: '[Cover]\nCover\n\n[1]\nPrint blank\n\n[2]\nElectronic page',
  canvas_width: 1024,
  canvas_height: 1024,
  page_settings: {
    '1': { print_only: true },
  },
};

describe('export page selection', () => {
  it('skips print-only pages electronically without changing source indexes', () => {
    const pages = buildExportPages(projectState, projectState.visible_images, 'electronic');
    const stories = pages.filter(page => page.kind === 'story');

    expect(stories.map(page => page.story.index)).toEqual([0, 2]);
    expect(stories[1].story.textLayers[0].text).toBe('Electronic page');
    expect(pages.map(page => page.exportIndex)).toEqual([0, 1]);
  });

  it('keeps print-only pages in print output', () => {
    const pages = buildExportPages(projectState, projectState.visible_images, 'print');

    expect(pages.filter(page => page.kind === 'story').map(page => page.story.index)).toEqual([0, 1, 2]);
  });

  it('uses the captured window and workspace address for original and composition-region artwork in both PDF targets', () => {
    const book: ProjectState = { ...projectState, storyboard: {
      page_ids: ['cover', 'print', 'body'], source: '', style: '', scenes: {}, references: [], characters: [],
    } };
    const split = { ...book, ...setPageLayout(book, 'body', 'columns') };
    const composed = { ...split, ...adoptPageRegionArtwork(split, 'body', 'image-2', 'second region.png', 'A scene') };
    const original = createWorkspaceAssets('http://127.0.0.1:49221', 'book-a');
    const other = createWorkspaceAssets('http://127.0.0.1:49222', 'book-b');
    for (const mode of ['print', 'electronic'] as const) {
      const first = buildExportPages(composed, composed.visible_images.map(original.image), mode, original.image);
      const second = buildExportPages(composed, composed.visible_images.map(other.image), mode, other.image);
      const firstStories = first.flatMap(page => page.kind === 'story' ? [page.story] : []);
      const secondStories = second.flatMap(page => page.kind === 'story' ? [page.story] : []);
      expect(firstStories[0].image.source).toBe('http://127.0.0.1:49221/workspaces/book-a/images/cover.png');
      expect(firstStories[firstStories.length - 1].imageLayers?.map(layer => layer.source)).toEqual([
        'http://127.0.0.1:49221/workspaces/book-a/images/page-2.png',
        'http://127.0.0.1:49221/workspaces/book-a/images/second%20region.png',
      ]);
      expect(secondStories[secondStories.length - 1].imageLayers?.[1].source).toBe('http://127.0.0.1:49222/workspaces/book-b/images/second%20region.png');
    }
  });
});
