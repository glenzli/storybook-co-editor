import { memo } from 'react';
import { Clock3, Ellipsis, ImageIcon, Images, LoaderCircle, Printer } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { StudioPageActivity } from '../storyboard/contract';
import type { StoryPage } from '../utils/storyPageRenderer';
import type { StudioBlankPageProps } from './studio/StudioBlankPage';
import { StoryPageThumbnail } from './StoryPageThumbnail';
import './studio/studio.css';

interface PageThumbnailItemProps {
  pageId: string;
  idx: number;
  isSelected: boolean;
  onSelect: (pageId: string) => void;
  onContextMenu?: (e: React.MouseEvent, pageId: string) => void;
  hasTitle?: boolean;
  isBackCover?: boolean;
  storyPage: StoryPage;
  storyPlaceholder?: StudioBlankPageProps;
  printOnly?: boolean;
  activity?: StudioPageActivity;
}


export const PageThumbnailItem = memo(function PageThumbnailItem({ pageId, idx, isSelected, onSelect, onContextMenu,
  hasTitle, isBackCover, storyPage, storyPlaceholder, printOnly, activity }: PageThumbnailItemProps) {
  const { t } = useTranslation();

  const pageNumber = hasTitle ? idx - 1 : idx;
  const pageLabel = storyPlaceholder?.label ?? (isBackCover ? t('studio.backCover') : idx === 0
    ? t('studio.cover')
    : hasTitle && idx === 1 ? t('studio.titlePage') : t('studio.page', { number: pageNumber }));
  const pageBadge = isBackCover || idx === 0 || (hasTitle && idx === 1) ? pageLabel : pageNumber;

  const isStoryPlaceholder = Boolean(storyPlaceholder && !storyPage.imageLayers);
  const activityLabel = activity ? t(`studio.pageActivity.${activity}`) : undefined;
  const ActivityIcon = activity === 'queued' ? Clock3 : activity === 'review' ? Images : LoaderCircle;
  const pageDescription = [activityLabel, printOnly && t('rightSidebar.printOnly')].filter(Boolean).join(' · ');

  return (
    <div
      id={`sidebar-item-${idx}`}
      data-page-thumbnail-id={pageId}
      onContextMenu={(e) => onContextMenu?.(e, pageId)}
      className={`relative group rounded-md border-2 overflow-hidden transition-colors transition-shadow ${
        isSelected ? 'border-primary ring-2 ring-primary/20 shadow-md scale-[1.02]' : 'border-border/50 shadow-sm hover:border-border hover:shadow-md bg-card'
      }`}
    >
      {storyPlaceholder && isStoryPlaceholder ? (
        <div className={`studio-paper-thumbnail${printOnly ? ' studio-paper-thumbnail--print-only' : ''}`} style={{ aspectRatio: `${storyPage.width} / ${storyPage.height}` }}>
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
          <StoryPageThumbnail page={storyPage} />
        </>
      )}

      {printOnly && <span title={t('rightSidebar.printOnly')} className={`absolute bottom-1 ${isStoryPlaceholder ? 'right-1' : 'left-1'} z-10 rounded bg-black/60 p-1 text-white`}>
        <Printer size={12} aria-hidden="true" />
      </span>}
      {activity && <span data-page-activity={activity} aria-hidden="true"
        className={`pointer-events-none absolute bottom-1 ${isStoryPlaceholder && printOnly ? 'right-7' : 'right-1'} z-20 grid size-6 place-items-center rounded-md border border-border/60 bg-card/95 text-primary shadow-sm`}>
        <ActivityIcon size={14} className={ActivityIcon === LoaderCircle ? 'motion-safe:animate-spin' : undefined} />
      </span>}
      <button type="button" data-page-thumbnail-select aria-label={pageLabel} title={activityLabel}
        aria-description={pageDescription || undefined} aria-current={isSelected ? 'page' : undefined}
        onClick={() => onSelect(pageId)}
        className="absolute inset-0 z-10 cursor-pointer rounded focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary" />
      {onContextMenu && <button type="button" data-page-options-button title={t('rightSidebar.pageOptions')} aria-label={t('rightSidebar.pageOptions')}
        aria-haspopup="menu"
        onClick={event => onContextMenu(event, pageId)}
        className={`absolute right-1 top-1 z-10 rounded bg-black/60 p-1.5 text-white backdrop-blur-sm hover:bg-black/80 focus-visible:opacity-100 ${isSelected ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'}`}>
        <Ellipsis size={12} aria-hidden="true" />
      </button>}
    </div>
  );
});
