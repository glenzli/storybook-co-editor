import { memo, useLayoutEffect, useRef, useState } from 'react';
import type { StoryPage } from '../utils/storyPageRenderer';
import { CompositionArtwork } from './CompositionCanvas';
import { StoryTextOverlay } from './StoryTextOverlay';

/** The miniature uses the same logical page, artwork fit and reader-text geometry as the editor. */
export const StoryPageThumbnail = memo(function StoryPageThumbnail({ page }: { page: StoryPage }) {
  const elementRef = useRef<HTMLDivElement>(null);
  const [scale, setScale] = useState(.2);
  useLayoutEffect(() => {
    const element = elementRef.current;
    if (!element) return;
    const update = () => { if (element.offsetWidth > 0) setScale(element.offsetWidth / page.width); };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => observer.disconnect();
  }, [page.width]);

  const composed = page.imageLayers !== undefined;
  return <div ref={elementRef} data-storybook-page-thumbnail data-thumbnail-role={page.role} data-thumbnail-composed={composed}
    className="relative w-full overflow-hidden" style={{ aspectRatio: `${page.width} / ${page.height}` }}>
    <CompositionArtwork page={page} thumbnail emptyRegions={composed} />
    {page.textLayers.map(layer => <StoryTextOverlay key={layer.id} layer={layer} pageWidth={page.width} pageHeight={page.height} scale={scale} />)}
  </div>;
});
