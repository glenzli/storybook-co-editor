import { memo, useEffect, useRef, useState } from 'react';
import { useSortable } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { Ellipsis, ImageIcon, Printer, Trash2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useThumbnail } from '../hooks/useThumbnail';
import type { ProAdjustments } from '../utils/imageProcessor';
import type { ImageAdjustments } from '../project/model';
import { StoryTextOverlay } from './StoryTextOverlay';
import type { StoryPage, StoryTextLayer } from '../utils/storyPageRenderer';
import type { StudioBlankPageProps } from './studio/StudioBlankPage';
import { CompositionArtwork } from './CompositionCanvas';
import './studio/studio.css';

interface SortableImageItemProps {
  id: string;
  sortableId?: string;
  idx: number;
  isSelected: boolean;
  onSelect: (idx: number) => void;
  onDelete: (id: string, index: number) => void;
  onContextMenu?: (e: React.MouseEvent, id: string, idx: number) => void;
  hasTitle?: boolean;
  isBackCover?: boolean;
  imageAdjustment?: ImageAdjustments;
  textOverlays?: StoryTextLayer[];
  compositionPage?: StoryPage;
  storyPlaceholder?: StudioBlankPageProps;
  printOnly?: boolean;
  canvasHeight?: number;
  canvasSize?: number; // canvas width for scaling text
}


export const SortableImageItem = memo(function SortableImageItem({ id, sortableId, idx, isSelected, onSelect, onDelete, onContextMenu, hasTitle, isBackCover, imageAdjustment, textOverlays, compositionPage, storyPlaceholder, printOnly, canvasSize, canvasHeight }: SortableImageItemProps) {
  const { t } = useTranslation();
  const pageRef = useRef<HTMLDivElement>(null);
  const [textScale, setTextScale] = useState(0.2);
  const {
    attributes,
    listeners,
    setNodeRef,
    transform,
    transition,
  } = useSortable({ id: sortableId ?? id });

  const pageNumber = hasTitle ? idx - 1 : idx;
  const pageLabel = storyPlaceholder?.label ?? (isBackCover ? t('studio.backCover') : idx === 0
    ? t('studio.cover')
    : hasTitle && idx === 1 ? t('studio.titlePage') : t('studio.page', { number: pageNumber }));
  const pageBadge = isBackCover || idx === 0 || (hasTitle && idx === 1) ? pageLabel : pageNumber;

  const style = {
    transform: CSS.Transform.toString(transform),
    transition,
  };

  const adj = imageAdjustment;
  const scale = adj?.scale ?? 1;
  const offsetX = adj?.offset_x ?? 0;
  const offsetY = adj?.offset_y ?? 0;
  const bgColor = adj?.bg_color || 'transparent';
  const adjustments: ProAdjustments | undefined = adj ? {
    brightness: adj.brightness ?? 0,
    exposure: adj.exposure ?? 0,
    highlights: adj.highlights ?? 0,
    shadows: adj.shadows ?? 0,
    contrast: adj.contrast ?? 0,
    saturate: adj.saturate ?? 0,
    temperature: adj.temperature ?? 0,
    tint: adj.tint ?? 0,
    selective_colors: adj.selective_colors || [],
    remove_white_bg: adj.remove_white_bg ?? 0,
    remove_bg_color: adj.remove_bg_color,
  } : undefined;

  const hasAdj = scale !== 1 || offsetX !== 0 || offsetY !== 0 ||
    (adjustments && (
      adjustments.brightness !== 0 || adjustments.exposure !== 0 || adjustments.highlights !== 0 ||
      adjustments.shadows !== 0 || adjustments.contrast !== 0 || adjustments.saturate !== 0 ||
      adjustments.temperature !== 0 || adjustments.tint !== 0 || adjustments.remove_white_bg !== 0 ||
      (adjustments.selective_colors && adjustments.selective_colors.length > 0)
    ));

  const isBlank = id.startsWith('blank://');

  const thumb = useThumbnail(
    !compositionPage && !storyPlaceholder && !isBlank && hasAdj ? id : '',
    adjustments,
    scale,
    offsetX,
    offsetY,
    bgColor,
  );

  const displaySrc = hasAdj && thumb ? thumb : id;

  const isStoryPlaceholder = Boolean(storyPlaceholder && !compositionPage);
  const isComposed = Boolean(compositionPage);
  useEffect(() => {
    const element = pageRef.current;
    if (!element) return;
    const update = () => {
      if (element.offsetWidth > 0) {
        setTextScale(element.offsetWidth / (canvasSize || 1024));
      }
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => observer.disconnect();
  }, [canvasSize, isStoryPlaceholder, isComposed]);

  return (
    <div 
      id={`sidebar-item-${idx}`}
      ref={setNodeRef} 
      style={style} 
      {...attributes} 
      {...listeners}
      aria-label={pageLabel}
      aria-description={printOnly ? t('rightSidebar.printOnly') : undefined}
      aria-current={isSelected ? 'page' : undefined}
      onClick={() => onSelect(idx)}
      onContextMenu={(e) => onContextMenu?.(e, id, idx)}
      className={`relative group rounded-md border-2 overflow-hidden cursor-pointer transition-colors transition-shadow ${
        isSelected ? 'border-primary ring-2 ring-primary/20 shadow-md scale-[1.02]' : 'border-border/50 shadow-sm hover:border-border hover:shadow-md bg-card'
      }`}
    >
      {storyPlaceholder && !compositionPage ? (
        <div className={`studio-paper-thumbnail${printOnly ? ' studio-paper-thumbnail--print-only' : ''}`} style={{ aspectRatio: `${canvasSize || 1024} / ${canvasHeight || 1024}` }}>
          <div className="studio-paper-thumbnail-header">
            <span>{pageBadge}</span>
            <span><ImageIcon aria-hidden="true" size={11} />{t('studio.pendingShort')}</span>
          </div>
          <p>{storyPlaceholder.text || storyPlaceholder.scene}</p>
        </div>
      ) : (
        <>
          <div className="absolute top-1 left-1 bg-black/60 text-white text-[10px] font-bold px-1.5 py-0.5 rounded backdrop-blur-sm z-10">
            {pageBadge}
          </div>
          <div ref={pageRef} className="relative w-full overflow-hidden" style={{
            backgroundColor: bgColor !== 'transparent' ? bgColor : isBlank ? '#ffffff' : undefined,
            aspectRatio: isBlank || compositionPage ? `${canvasSize || 1024} / ${canvasHeight || 1024}` : undefined,
          }}>
            {compositionPage ? <CompositionArtwork page={compositionPage} thumbnail emptyRegions /> : !isBlank && <img
              src={displaySrc}
              alt={pageLabel}
              className="w-full h-auto object-contain rounded-md"
              draggable={false}
            />}
            {(compositionPage?.textLayers ?? textOverlays)?.map(layer => (
              <StoryTextOverlay key={layer.id} layer={layer} pageWidth={canvasSize || 1024} pageHeight={canvasHeight || 1024} scale={textScale} />
            ))}
          </div>
        </>
      )}
      
      {printOnly && <span title={t('rightSidebar.printOnly')} className={`absolute bottom-1 ${isStoryPlaceholder ? 'right-1' : 'left-1'} z-10 rounded bg-black/60 p-1 text-white`}>
        <Printer size={12} aria-hidden="true" />
      </span>}
      {onContextMenu && <button type="button" data-page-options-button title={t('rightSidebar.pageOptions')} aria-label={t('rightSidebar.pageOptions')}
        aria-haspopup="menu" onPointerDown={event => event.stopPropagation()} onKeyDown={event => event.stopPropagation()}
        onClick={event => onContextMenu(event, id, idx)}
        className={`absolute right-8 top-1 z-10 rounded bg-black/60 p-1.5 text-white backdrop-blur-sm hover:bg-black/80 focus-visible:opacity-100 ${isSelected ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'}`}>
        <Ellipsis size={12} aria-hidden="true" />
      </button>}
      <button 
        onClick={(e) => { e.stopPropagation(); onDelete(id, idx); }}
        className="absolute top-1 right-1 p-1.5 bg-red-500/80 hover:bg-red-500 text-white rounded-md opacity-0 group-hover:opacity-100 focus-visible:opacity-100 transition-opacity z-10 backdrop-blur-sm"
        title={t('sidebar.deleteImage')}
      >
        <Trash2 size={12} />
      </button>
    </div>
  );
});
