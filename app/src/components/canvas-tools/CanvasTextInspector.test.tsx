import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { ProjectState } from '../../project/model';
import { getPageComposition } from '../../project/pageComposition';
import { getStoryboard } from '../../project/storyboard';
import { CanvasTextInspector } from './CanvasTextInspector';
import { RegionPicker } from './CompositionInspector';
import { compositionRegions } from './compositionGeometry';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('../../i18n', () => ({ default: { t: (key: string) => key }, localizeAppError: String }));

const project: ProjectState = {
  project_name: 'Book', last_modified: '1', visible_images: ['cover.png', 'title.png', 'body.png'], trashed_images: [], canvas_width: 1024, canvas_height: 768,
  global_script: '[Cover]\nBook title text\n[Author]\nThe Author\n[Title]\nOpening title text\n[1]\nThe story begins.',
};

function inspect(index: number, regionId: string) {
  const pageId = getStoryboard(project).page_ids[index];
  const composition = getPageComposition(project, pageId)!;
  const region = compositionRegions(composition).find(item => item.kind === 'text' && item.id === regionId);
  if (!region || region.kind !== 'text') throw new Error('missing fixture text box');
  const pageRole = index === 0 ? 'cover' : index === 1 ? 'title' : 'body';
  return renderToStaticMarkup(<CanvasTextInspector project={project} pageId={pageId} index={index} language="en" pageRole={pageRole}
    region={region} composed={false} updateProjectState={vi.fn()} setGlobalScript={() => true} drafts={{}} setDrafts={vi.fn()}
    onFormatCaption={vi.fn()} onEditTextGroups={vi.fn()} availableTextRegions={15}
    textRegionRects={{ [regionId]: { x: .2, y: .15, width: .6, height: .1 } }} onEdit={() => true} onRectCommit={vi.fn()}
    systemFonts={[]} colors={[]} isCurrent={() => true} />);
}

describe('text box inspector', () => {
  it('shows ordinary caption content and normalized frame controls before typography', () => {
    const markup = inspect(2, 'text-1');
    expect(markup).toContain('The story begins.');
    expect(markup).toContain('rightSidebar.textBoxPosition');
    expect(markup).toContain('aria-label="rightSidebar.duplicateTextBox"');
    expect(markup).toMatch(/data-region-geometry="x"[^>]*value="20"/);
    expect(markup).toMatch(/data-region-geometry="y"[^>]*value="15"/);
    expect(markup).toMatch(/data-region-geometry="width"[^>]*value="60"/);
    expect(markup.indexOf('data-region-text-content')).toBeLessThan(markup.indexOf('rightSidebar.textBoxPosition'));
    expect(markup.indexOf('rightSidebar.textBoxPosition')).toBeLessThan(markup.indexOf('rightSidebar.typography'));
    expect(markup).toContain('data-typography-scope="bodyDefault"');
    expect(markup).toContain('data-punctuation-spacing');
    expect(markup).toContain('data-simulate-text-box-bold');
    expect(markup).toMatch(/<option value="apostrophes" selected="">rightSidebar.punctuationSpacingOptions.apostrophes<\/option>/);
    expect(markup).toContain('rightSidebar.punctuationSpacingOptions.compact');
    expect(markup).not.toContain('data-inspector-field="text-width"');
    expect(markup).not.toContain('data-inspector-field="text-offset-x"');
  });

  it('keeps the cover title, author byline and opening title on distinct editable targets', () => {
    expect(inspect(0, 'text-1')).toContain('Book title text');
    const byline = inspect(0, 'author');
    expect(byline).toContain('data-region-textarea="author"');
    expect(byline).toContain('The Author');
    expect(byline).not.toContain('Book title text');
    expect(inspect(1, 'text-1')).toContain('Opening title text');
    const composition = getPageComposition(project, getStoryboard(project).page_ids[0])!;
    const picker = renderToStaticMarkup(<RegionPicker regions={compositionRegions(composition)} selectedId="author"
      kind="text" pageRole="cover" onSelect={vi.fn()} onAdd={vi.fn()} onRemove={vi.fn()} />);
    expect(picker).toMatch(/<option value="text-1">rightSidebar.coverTitle<\/option>/);
    expect(picker).toMatch(/<option value="author" selected="">rightSidebar.author<\/option>/);
    expect(picker).toContain('data-add-region="text"');
    expect(picker).toContain('data-remove-region="author"');
    expect(picker).toContain('aria-keyshortcuts="Backspace Delete"');
  });
});
