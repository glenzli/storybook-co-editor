import type { TFunction } from 'i18next';
import { getProjectLanguageTags } from '../../project/languages';
import type { ProjectState } from '../../project/model';
import { isStoryPlaceholder } from '../../project/storyboard';
import { getStoryPageIndexAtOffset, getStoryTags, parseStoryScript, validateStoryScript } from '../../story/script';
import {
  MAX_STUDIO_PAGES, MAX_STUDIO_SOURCE_LENGTH, parseStudioActions,
  type StudioAction, type StudioContext, type StudioPageContext,
} from '../../storyboard/contract';

export type IllustrationRequest = Extract<StudioAction, { type: 'illustrate' }>;
export type Pagination = Extract<StudioAction, { type: 'paginate' }>;

export function describeStudioPage(t: TFunction, page?: Pick<StudioPageContext, 'role' | 'number'>) {
  if (!page) return t('studio.book');
  if (page.role === 'cover') return t('studio.cover');
  if (page.role === 'title') return t('studio.titlePage');
  return t('studio.page', { number: page.number });
}

export function sameStudioRevision(start: StudioContext, current: StudioContext) {
  return start.workspaceId === current.workspaceId
    && start.language === current.language
    && start.lastModified === current.lastModified;
}

export function canPaginateStudio(project: ProjectState, context: StudioContext) {
  return getProjectLanguageTags(project).length === 1
    && project.visible_images.every(isStoryPlaceholder)
    && context.pages.every(page => !page.printOnly);
}

export function buildManualPagination(source: string): Pagination | null {
  if (source.length > MAX_STUDIO_SOURCE_LENGTH || validateStoryScript(source).length > 0) return null;
  const script = source.trim();
  const tags = getStoryTags(script);
  if (tags[0]?.index !== 0 || tags.length > MAX_STUDIO_PAGES + 3) return null;

  const parsed = parseStoryScript(script);
  const firstPage = parsed.hasTitle ? 2 : 1;
  const pageNumbers = tags.map(tag => Number(tag.key)).filter(Number.isFinite);
  if (pageNumbers.length === 0 || pageNumbers.length > MAX_STUDIO_PAGES
      || pageNumbers.some((number, index) => number !== index + 1)) return null;
  const positions = tags.map(tag => getStoryPageIndexAtOffset(script, tag.index + tag.key.length + 2));
  if (new Set(positions).size !== positions.length) return null;

  const pagination: Pagination = {
    type: 'paginate',
    cover: parsed.pageText.get(0) ?? '',
    author: parsed.author,
    title: parsed.hasTitle ? parsed.pageText.get(1) ?? '' : null,
    pages: pageNumbers.map((_, index) => ({
      text: parsed.pageText.get(firstPage + index) ?? '',
      scene: '',
    })),
  };
  try {
    parseStudioActions([pagination]);
    return pagination;
  } catch {
    return null;
  }
}

export function studioImageUrl(filename: string, generated = false) {
  return `http://127.0.0.1:14320/${generated ? 'generated-images' : 'images'}/${encodeURIComponent(filename)}`;
}
