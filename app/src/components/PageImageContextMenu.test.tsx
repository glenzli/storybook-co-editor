import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { PageImageContextMenu, type PageImageMenuTarget } from './PageImageContextMenu';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

const target: PageImageMenuTarget = {
  workspaceId: 'book', pageId: 'page', index: 1, x: 100, y: 100,
  artwork: { workspaceId: 'book', pageId: 'page' },
};
const noop = () => {};

describe('separate artwork and page menus', () => {
  it('offers paste and import on an empty legacy canvas image without any page actions', () => {
    const markup = renderToStaticMarkup(<PageImageContextMenu target={target} origin="canvas"
      onCopyArtwork={noop} onPasteArtwork={noop} onImportArtwork={noop} onClearArtwork={noop} onDismiss={noop}
      onCopyPage={noop} onDelete={noop} canCopyPage canDelete />);
    expect(markup).toContain('data-artwork-paste');
    expect(markup).toContain('data-artwork-import');
    expect(markup).toMatch(/data-artwork-copy[^>]*disabled/);
    expect(markup).not.toContain('data-page-copy');
    expect(markup).not.toContain('data-page-delete-mode');
  });

  it('offers distinct deletion modes and an image-preview copy for a thumbnail, with compact artwork actions', () => {
    const single = { ...target, artwork: { ...target.artwork!, source: 'original.png' } };
    const markup = renderToStaticMarkup(<PageImageContextMenu target={single} origin="sidebar"
      onCopyArtwork={noop} onPasteArtwork={noop} onCopyPage={noop} onDelete={noop} onDismiss={noop} canDelete canCopyPage />);
    expect(markup).toContain('data-artwork-copy');
    expect(markup).toContain('data-artwork-paste');
    expect(markup).toContain('data-page-copy');
    expect(markup).toContain('data-page-delete-mode="with-script"');
    expect(markup).toContain('data-page-delete-mode="keep-script"');
    expect(markup).not.toContain('data-artwork-clear');
  });

  it('does not guess an image target on an ambiguous canvas', () => {
    const markup = renderToStaticMarkup(<PageImageContextMenu target={{ ...target, artwork: undefined }} origin="canvas"
      composed onCopyArtwork={noop} onPasteArtwork={noop} onDismiss={noop} />);
    expect(markup).toContain('data-artwork-target-hint');
    expect(markup).not.toContain('data-artwork-copy');
    expect(markup).not.toContain('data-artwork-paste');
  });
});
