import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { PageImageRegion, ProjectState } from '../../project/model';
import { CanvasImageInspector } from './CanvasImageInspector';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('../../i18n', () => ({ default: { t: (key: string) => key }, localizeAppError: String }));

const project: ProjectState = { project_name: 'Book', last_modified: '1', visible_images: ['page.png'], trashed_images: [], canvas_width: 1024, canvas_height: 768 };
const region: PageImageRegion = {
  id: 'image-2', name: 'Image 2', rect: { x: 0, y: 0, width: .5, height: .5 }, scene: '', fit: 'cover',
};

function inspect(hasImage: boolean, selectedRegion?: PageImageRegion) {
  return renderToStaticMarkup(<CanvasImageInspector project={project} index={0} imageMeta={{ width: 800, height: 600 }}
    hasImage={hasImage} colors={[]} isCurrent={() => true} updateProjectState={vi.fn()} region={selectedRegion}
    frameGeometry={<span data-test-frame-geometry />} />);
}

describe('image inspector', () => {
  it('puts framing and color before separate frame geometry and collapsed adjustment actions', () => {
    const markup = inspect(true);
    expect(markup).toContain('data-image-fit="contain"');
    expect(markup).toContain('data-image-fit="cover"');
    expect(markup).toContain('data-inspector-field="scale"');
    expect(markup.indexOf('rightSidebar.imageFraming')).toBeLessThan(markup.indexOf('rightSidebar.lightAndColor'));
    expect(markup.indexOf('rightSidebar.lightAndColor')).toBeLessThan(markup.indexOf('rightSidebar.imageFrame'));
    expect(markup).toMatch(/<details data-canvas-inspector-section="advanced"[^>]*>/);
    expect(markup).toContain('rightSidebar.copyAdjustments');
    expect(markup).toContain('rightSidebar.pasteAdjustments');
  });

  it('keeps frame placement and fit available for an empty explicit image region', () => {
    const markup = inspect(false, region);
    expect(markup).toMatch(/data-image-fit="cover" aria-pressed="true"/);
    expect(markup).toContain('data-test-frame-geometry');
    expect(markup).not.toContain('data-inspector-field="scale"');
    expect(markup).not.toContain('rightSidebar.advancedAdjustments');
  });
});
