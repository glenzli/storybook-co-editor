import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useThumbnail } from '../hooks/useThumbnail';
import type { ProjectState } from '../project/model';
import { setPageLayout } from '../project/pageComposition';
import { buildStoryPages } from '../utils/storyPageRenderer';
import { StoryPageThumbnail } from './StoryPageThumbnail';

vi.mock('../i18n', () => ({ default: { t: (key: string) => key } }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('../hooks/useThumbnail', () => ({ useThumbnail: vi.fn(() => 'cached-preview.png') }));
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });

const project: ProjectState = {
  project_name: 'Book', last_modified: '1', canvas_width: 1200, canvas_height: 900,
  visible_images: ['cover.png', 'body.png'], trashed_images: [],
  default_language: 'en-US', global_script: '[Cover]\nThe book\n[1]\nThe monkeys waved goodbye.',
  storyboard: { page_ids: ['cover', 'body'], scenes: {}, source: '', style: '', references: [] },
  image_adjustments: { '1': { scale: 1.35, offset_x: 12, offset_y: -8, bg_color: '#e9dfcd' } },
};

function renderBody(state: ProjectState) {
  const context = { save: vi.fn(), restore: vi.fn(), measureText: (text: string) => ({ width: text.length * 10 }) };
  vi.stubGlobal('document', { createElement: () => ({ getContext: () => context }) });
  return renderToStaticMarkup(<StoryPageThumbnail page={buildStoryPages(state)[1]} />);
}

describe('logical page thumbnails', () => {
  it('renders a normal body caption and fits the original artwork into the book ratio, with cached pixels', () => {
    const markup = renderBody(project);
    expect(markup).toContain('data-thumbnail-role="body"');
    expect(markup).toContain('data-thumbnail-composed="false"');
    expect(markup).toContain('aspect-ratio:1200 / 900');
    expect(markup).toContain('aria-label="The monkeys waved goodbye."');
    expect(markup).toContain('object-fit:contain');
    expect(markup).toContain('translate(12%, -8%) scale(1.35)');
    expect(markup).toContain('background-color:#e9dfcd');
    expect(useThumbnail).toHaveBeenCalledWith('body.png', expect.any(Object), 1, 0, 0, 'transparent');
    expect(markup).toContain('src="cached-preview.png"');

    const hidden = renderBody({ ...project, page_settings: { '1': { hide_text: true } } });
    expect(hidden).toContain('aspect-ratio:1200 / 900');
    expect(hidden).not.toContain('The monkeys waved goodbye.');
  });

  it('uses the same page ratio and visible caption when the page has independent regions', () => {
    const split = { ...project, ...setPageLayout(project, 'body', 'columns') };
    const markup = renderBody(split);
    expect(markup).toContain('data-thumbnail-composed="true"');
    expect(markup).toContain('aspect-ratio:1200 / 900');
    expect(markup).toContain('aria-label="The monkeys waved goodbye."');
    expect(markup).toContain('data-image-region="image-1"');
    expect(markup).toContain('data-image-region="image-2"');
  });
});
