import type { PageSettings, ProjectState } from './model';
import { isStoryPlaceholder } from './storyboard';
import type { StoryPageRole } from '../story/script';

const BLANK_PAGE_PREFIX = 'blank://empty-';

/** An intentional blank page, including a title page explicitly set to blank. */
export function blankPageSource(id: string): string {
  return BLANK_PAGE_PREFIX + id;
}

export function isPagePrintOnly(projectState: ProjectState, pageIndex: number): boolean {
  return projectState.page_settings?.[String(pageIndex)]?.print_only === true;
}

export function isPageTextHidden(projectState: ProjectState, pageIndex: number): boolean {
  return projectState.page_settings?.[String(pageIndex)]?.hide_text === true;
}

export function isBackCoverPage(projectState: Pick<ProjectState, 'print_settings' | 'visible_images'>, pageIndex: number): boolean {
  return projectState.print_settings?.has_back_cover === true && pageIndex > 0 && pageIndex === projectState.visible_images.length - 1;
}

export function isStoryDraftPlaceholder(source: string, role: StoryPageRole): boolean {
  return isStoryPlaceholder(source) || (role === 'title' && source.startsWith('blank://')
    && !source.startsWith(BLANK_PAGE_PREFIX));
}

/** Repagination may replace only explicitly planned placeholders or a blank legacy title. */
export function canRepaginatePlaceholder(source: string, role: StoryPageRole, printOnly: boolean): boolean {
  return isStoryDraftPlaceholder(source, role) && (role === 'title' || !printOnly);
}

function setPageFlag(
  pageSettings: ProjectState['page_settings'],
  pageIndex: number,
  flag: keyof PageSettings,
  enabled: boolean,
): Record<string, PageSettings> {
  const next = { ...(pageSettings || {}) };
  const key = String(pageIndex);

  if (enabled) {
    next[key] = { ...next[key], [flag]: true };
  } else {
    const current = { ...next[key] };
    delete current[flag];
    if (Object.keys(current).length === 0) delete next[key];
    else next[key] = current;
  }

  return next;
}

export function setPagePrintOnly(
  pageSettings: ProjectState['page_settings'], pageIndex: number, printOnly: boolean,
): Record<string, PageSettings> {
  return setPageFlag(pageSettings, pageIndex, 'print_only', printOnly);
}

export function setPageTextHidden(
  pageSettings: ProjectState['page_settings'], pageIndex: number, hidden: boolean,
): Record<string, PageSettings> {
  return setPageFlag(pageSettings, pageIndex, 'hide_text', hidden);
}

export function getElectronicStoryPageCount(projectState: ProjectState): number {
  return projectState.visible_images.reduce(
    (count, _source, index) => count + (isPagePrintOnly(projectState, index) ? 0 : 1),
    0,
  );
}
