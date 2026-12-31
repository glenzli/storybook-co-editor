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
  it('offers paste, import and print-only settings on an empty legacy canvas image', () => {
    const markup = renderToStaticMarkup(<PageImageContextMenu target={target} origin="canvas"
      onCopyArtwork={noop} onPasteArtwork={noop} onImportArtwork={noop} onClearArtwork={noop} onDismiss={noop}
      onCopyPage={noop} onSetBlank={noop} onTogglePrintOnly={noop} printOnly canCopyPage />);
    expect(markup).toContain('data-artwork-paste');
    expect(markup).toContain('data-artwork-import');
    expect(markup).toMatch(/data-artwork-copy[^>]*disabled/);
    expect(markup).toContain('data-page-print-only');
    expect(markup).toContain('aria-checked="true"');
    expect(markup).not.toContain('data-page-copy');
    expect(markup).not.toContain('data-page-set-blank');
    expect(markup).not.toContain('data-page-delete-mode');
  });

  it('offers separate artwork and blank-page actions in the thumbnail menu', () => {
    const single = { ...target, artwork: { ...target.artwork!, source: 'original.png' } };
    const markup = renderToStaticMarkup(<PageImageContextMenu target={single} origin="sidebar"
      onCopyArtwork={noop} onPasteArtwork={noop} onImportArtwork={noop} onCopyPage={noop}
      onClearPageArtwork={noop} onSetBlank={noop} onExportPage={noop} onTogglePrintOnly={noop} onDismiss={noop} hasArtwork canCopyPage />);
    expect(markup).toContain('data-artwork-copy');
    expect(markup).toContain('data-artwork-paste');
    expect(markup).toContain('data-artwork-import');
    expect(markup).toContain('data-page-copy');
    expect(markup).toContain('data-page-clear-artwork');
    expect(markup).toContain('data-page-set-blank');
    expect(markup).toContain('data-page-export');
    for (const obsolete of ['data-page-delete', 'data-page-print-only', 'sidebar.moveTop', 'sidebar.insertStoryBefore']) {
      expect(markup).not.toContain(obsolete);
    }
    expect(markup).not.toContain('data-artwork-clear');
  });

  it('offers blank-page conversion for a draft without an artwork target', () => {
    const markup = renderToStaticMarkup(<PageImageContextMenu target={{ ...target, artwork: undefined }} origin="sidebar"
      onClearPageArtwork={noop} onSetBlank={noop} onDismiss={noop} />);
    expect(markup).toContain('data-page-set-blank');
    expect(markup).not.toContain('data-page-clear-artwork');
  });

  it('does not guess an image target on an ambiguous canvas', () => {
    const markup = renderToStaticMarkup(<PageImageContextMenu target={{ ...target, artwork: undefined }} origin="canvas"
      composed onCopyArtwork={noop} onPasteArtwork={noop} onDismiss={noop} />);
    expect(markup).toContain('data-artwork-target-hint');
    expect(markup).not.toContain('data-artwork-copy');
    expect(markup).not.toContain('data-artwork-paste');
  });
});
