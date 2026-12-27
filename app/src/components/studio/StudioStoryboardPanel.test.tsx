import { createWorkspaceAssets } from '../../project/instance';
import { createRef, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { createProjectLanguage } from '../../project/languages';
import type { ProjectState } from '../../project/model';
import { applyStudioBatch } from '../../storyboard/operations';
import { buildStudioContext } from '../../storyboard/preview';
import { PageIllustrations } from './IllustrationPanel';
import type { useIllustrationQueue } from './useIllustrationQueue';
import { IllustrationDirectionField, StudioPaginationPanel, StudioStoryboardPanel, type StudioDirectionDraft } from './StudioPanels';

vi.mock('../../i18n', () => ({ localizeAppError: String }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

describe('selected-page inspector identity', () => {
  it('gives every composed caption a read-only preview and an edit action for its own frame', () => {
    const pageId = 'p1';
    let project: ProjectState = {
      project_name: 'Book', last_modified: 'revision', canvas_width: 512, canvas_height: 512,
      visible_images: ['cover.png', 'first.png'], trashed_images: [], default_language: 'en-US',
      languages: { 'en-US': createProjectLanguage('en-US', '[Cover]\nBook\n[1]\nCaption one') },
      storyboard: { page_ids: ['cover', pageId], scenes: { [pageId]: 'Old overall direction' }, source: '', style: '', references: [] },
    };
    project = applyStudioBatch(project, 'en-US', [
      { type: 'layout', pageId, preset: 'columns' },
      { type: 'regions', pageId, edits: [
        { id: 'image-1', kind: 'image', action: 'update', name: 'Forest', scene: 'Trees in daylight.' },
        { id: 'image-2', kind: 'image', action: 'update', name: 'Cottage', scene: 'A roof at night.' },
        { id: 'text-2', kind: 'text', action: 'update', name: 'Second caption', text: 'Caption two' },
        { id: 'text-3', kind: 'text', action: 'create', name: 'Final caption', rect: { x: 0.3, y: 0.7, width: 0.4, height: 0.2 }, text: 'Caption three' },
      ] },
    ]).state;
    const context = buildStudioContext({ workspace_id: 'book', state: project }, 'en-US', pageId);
    const page = context.pages[1];
    type Queue = ReturnType<typeof useIllustrationQueue>;
    const baselineFor: Queue['baselineFor'] = () => undefined;
    const queue = { notice: '', baselineFor, baselinePending: () => false, protectsUnchangedAreas: () => false } as unknown as Queue;
    const markup = renderToStaticMarkup(<StudioStoryboardPanel context={context} page={page}
      showPageSelector={false} selectPage={vi.fn()} onEditCaption={vi.fn()} saveScene={vi.fn()}
      sceneDraftRef={createRef<() => StudioDirectionDraft | null>()}>
      {page.regions?.filter(region => region.kind === 'image').map(region => <PageIllustrations
        key={region.id} assets={createWorkspaceAssets('http://127.0.0.1:18648', 'book')} page={page} region={region} artwork={region.source} jobs={[]} queue={queue} ready busy={false}
        saveScene={vi.fn()} draw={vi.fn()} focusFeedback={vi.fn()} />)}
    </StudioStoryboardPanel>);
    expect(markup).not.toContain('<textarea');
    expect(markup.match(/data-studio-illustration-direction-preview/g)).toHaveLength(2);
    expect(markup.match(/data-studio-edit-illustration-direction="true" aria-expanded="false"/g)).toHaveLength(2);
    for (const content of ['Caption one', 'Caption two', 'Caption three', 'Trees in daylight.', 'A roof at night.', 'Forest', 'Cottage']) {
      expect(markup).toContain(content);
    }
    expect(markup).not.toContain('Old overall direction');
    for (const id of ['text-1', 'text-2', 'text-3']) {
      expect(markup).toContain(`data-studio-caption-preview="${id}"`);
      expect(markup).toContain(`data-studio-edit-caption="${id}"`);
    }
    expect(markup).toContain('aria-label="studio.editCaption · Final caption"');
    expect(markup).toContain('data-studio-region-art="image-1"');
    expect(markup).toContain('data-studio-region-art="image-2"');
    expect(markup).toContain('http://127.0.0.1:18648/workspaces/book/images/first.png');
    expect(markup).toContain('layout.caption');
  });
  it('previews legacy cover title and byline, opening title, and body text with their existing targets', () => {
    const project: ProjectState = {
      project_name: 'Book', last_modified: 'revision', canvas_width: 512, canvas_height: 512,
      visible_images: ['cover.png', 'blank://old-title', 'blank://ordinary-print'], trashed_images: [], default_language: 'en-US',
      languages: { 'en-US': createProjectLanguage('en-US', '[Cover]\nBook\n[Author]\nWriter\n[Title]\nTitle caption\n[1]\nBody caption') },
      page_settings: { '1': { print_only: true }, '2': { print_only: true } },
      storyboard: { page_ids: ['cover', 'title', 'print-page'], scenes: { title: 'Title direction', 'print-page': 'Print direction' }, source: '', style: '', references: [] },
    };
    const context = buildStudioContext({ workspace_id: 'book', state: project }, 'en-US', 'title');
    const renderPage = (index: number) => renderToStaticMarkup(<StudioStoryboardPanel context={context} page={context.pages[index]}
      showPageSelector={false} selectPage={vi.fn()} onEditCaption={vi.fn()} saveScene={vi.fn()}
      sceneDraftRef={createRef<() => StudioDirectionDraft | null>()}>{null}</StudioStoryboardPanel>);
    const cover = renderPage(0);
    expect(cover).toContain('aria-label="studio.editCaption · rightSidebar.coverTitle"');
    expect(cover).toContain('data-studio-edit-caption="text-1"');
    expect(cover).toContain('aria-label="studio.editCaption · rightSidebar.author"');
    expect(cover).toContain('data-studio-edit-caption="author"');
    expect(cover).toContain('Writer');
    const title = renderPage(1);
    expect(title).toContain('Title caption');
    expect(title).toContain('Title direction');
    expect(title).not.toContain('<textarea');
    const printOnly = renderPage(2);
    expect(printOnly).toContain('Body caption');
    expect(printOnly).toContain('Print direction');
    expect(printOnly).not.toContain('<textarea');
  });

  it('gives the fields and artwork separate page- and language-specific keys and previews the exact scene', () => {
    const script = '[Cover]\nCover caption\n[1]\nFirst caption\n[2]\nSecond caption';
    const project: ProjectState = {
      project_name: 'Test book', last_modified: 'revision', canvas_width: 512, canvas_height: 512,
      visible_images: ['cover.png', 'first.png', 'second.png'], trashed_images: [], default_language: 'en-US',
      languages: { 'en-US': createProjectLanguage('en-US', script), 'zh-CN': createProjectLanguage('zh-CN', script) },
      storyboard: { page_ids: ['cover', 'page-1', 'page-2'], scenes: { cover: 'Cover scene', 'page-1': 'First scene', 'page-2': 'Second scene' },
        source: '', style: '', references: [] },
    };
    const sceneDraftRef = createRef<() => StudioDirectionDraft | null>();
    for (const [language, pageId] of [['en-US', 'cover'], ['en-US', 'page-1'], ['en-US', 'page-2'], ['zh-CN', 'page-2'], ['en-US', 'page-1']]) {
      const context = buildStudioContext({ workspace_id: 'book', state: project }, language, pageId);
      const page = context.pages.find(item => item.id === pageId)!;
      const rendered = StudioStoryboardPanel({ context, page, showPageSelector: false, selectPage: vi.fn(), onEditCaption: vi.fn(),
        saveScene: vi.fn(), sceneDraftRef,
        children: <div key={`${language}/${pageId}`} data-test-artwork /> }) as ReactElement<{ children: ReactNode[] }>;
      const siblings = rendered.props.children.filter(isValidElement);
      expect(siblings.map(child => child.key).filter(Boolean)).toEqual([`fields/${language}/${pageId}`, `art/${language}/${pageId}`]);
      const markup = renderToStaticMarkup(rendered);
      expect(markup.match(/class="studio-page-fields"/g)).toHaveLength(1);
      expect(markup).not.toContain('<textarea');
      expect(markup).toContain('data-studio-illustration-direction="@page"');
      expect(markup).toContain('data-studio-edit-illustration-direction="true" aria-expanded="false"');
      expect(markup).toContain(page.scene);
      for (const other of context.pages.filter(item => item.id !== pageId)) expect(markup).not.toContain(other.scene);
    }
  });

  it('uses a heading beside thumbnails and a single stable-ID page selector when they are collapsed', () => {
    const project: ProjectState = {
      project_name: 'Book', last_modified: 'revision', canvas_width: 512, canvas_height: 512,
      visible_images: ['cover.png', 'first.png', 'second.png'], trashed_images: [], default_language: 'en-US',
      languages: { 'en-US': createProjectLanguage('en-US', '[Cover]\nBook\n[1]\nFirst\n[2]\nSecond') },
      storyboard: { page_ids: ['cover-id', 'first-id', 'second-id'], scenes: {}, source: '', style: '', references: [] },
    };
    const context = buildStudioContext({ workspace_id: 'book', state: project }, 'en-US', 'second-id');
    const render = (showPageSelector: boolean) => renderToStaticMarkup(<StudioStoryboardPanel context={context} page={context.pages[2]}
      showPageSelector={showPageSelector} selectPage={vi.fn()} onEditCaption={vi.fn()} saveScene={vi.fn()}
      sceneDraftRef={createRef<() => StudioDirectionDraft | null>()}>{null}</StudioStoryboardPanel>);
    expect(render(false)).toContain('data-studio-page-heading');
    expect(render(false)).not.toContain('<select');
    const collapsed = render(true);
    expect(collapsed.match(/<select\b/g)).toHaveLength(1);
    expect(collapsed).toContain('aria-label="studio.selectPage"');
    expect(collapsed).toMatch(/<option value="second-id" selected="">studio.page<\/option>/);
    expect(collapsed).toContain('<option value="cover-id">studio.cover</option>');
  });

  it('does not invent a caption target on a composed page with zero text regions', () => {
    const project: ProjectState = {
      project_name: 'Book', last_modified: 'revision', canvas_width: 512, canvas_height: 512,
      visible_images: ['cover.png', 'first.png'], trashed_images: [], default_language: 'en-US',
      languages: { 'en-US': createProjectLanguage('en-US', '[Cover]\nBook') },
      storyboard: { page_ids: ['cover', 'artwork'], scenes: {}, source: '', style: '', references: [] },
      page_compositions: { artwork: { preset: 'free', text_regions: [], image_regions: [
        { id: 'art-1', name: 'Image 1', rect: { x: 0, y: 0, width: 0.5, height: 1 }, fit: 'cover', scene: '', source: 'first.png' },
      ] } },
    };
    const context = buildStudioContext({ workspace_id: 'book', state: project }, 'en-US', 'artwork');
    expect(context.pages[1].composed).toBe(true);
    const markup = renderToStaticMarkup(<StudioStoryboardPanel context={context} page={context.pages[1]}
      showPageSelector={false} selectPage={vi.fn()} onEditCaption={vi.fn()} saveScene={vi.fn()}
      sceneDraftRef={createRef<() => StudioDirectionDraft | null>()}><div data-test-artwork /></StudioStoryboardPanel>);
    expect(markup).toContain('data-test-artwork');
    expect(markup).not.toContain('data-studio-edit-caption');
    expect(markup).not.toContain('data-studio-caption-preview');
  });

  it('offers an explicit edit action for an empty scene and shows a bounded, read-only unsaved draft', () => {
    const render = (text?: string) => renderToStaticMarkup(<IllustrationDirectionField value="" label="Direction"
      regionId="image-2" maxLength={4000} fitContents conflict="Conflict" saveLabel="Save" save={vi.fn()}
      draftControl={{ draft: text ? { base: '', text } : null, setDraft: vi.fn() }} />);
    expect(render()).toContain('studio.illustrationDirection.add');
    const draft = render('👩'.repeat(400));
    expect(draft).toContain('data-studio-illustration-direction="image-2"');
    expect(draft).toContain('studio.illustrationDirection.edit');
    expect(draft).toContain(`${'👩'.repeat(320)}…`);
    expect(draft).not.toContain('👩'.repeat(321));
    expect(draft).not.toContain('<textarea');
  });
});

it('keeps a stale pagination draft visible and editable while disabling its confirmation', () => {
  const project: ProjectState = { project_name: 'Book', last_modified: 'draft-revision', visible_images: [], trashed_images: [],
    canvas_width: 320, canvas_height: 240, default_language: 'en-US', languages: { 'en-US': createProjectLanguage('en-US') } };
  const proposal = { context: buildStudioContext({ workspace_id: 'book', state: project }, 'en-US', null), accompanying: [],
    action: { type: 'paginate' as const, cover: 'Book', title: null, author: '', pages: [{ text: 'Retained draft', scene: 'Draft direction' }] } };
  const markup = renderToStaticMarkup(<StudioPaginationPanel proposal={proposal} stale error="" change={vi.fn()}
    confirm={vi.fn()} revise={vi.fn()} dismiss={vi.fn()} />);
  expect(markup).toContain('Retained draft');
  expect(markup).toContain('studio.paginationProposalStale');
  expect(markup).toContain('studio.revisePagination');
  expect(markup).toMatch(/class="studio-button studio-button--primary" disabled=""[^>]*>/);
});
