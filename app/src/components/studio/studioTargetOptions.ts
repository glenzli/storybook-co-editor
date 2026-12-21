import type { TFunction } from 'i18next';
import { regionLabel } from '../canvas-tools/compositionGeometry';
import type { StudioContext, StudioTarget } from '../../storyboard/contract';
import { describeStudioPage } from './studioRequests';

export interface StudioTargetOption {
  target: StudioTarget;
  label: string;
  kind: string;
  search: string[];
}

export interface StudioTargetMention {
  start: number;
  end: number;
  query: string;
}

export function studioTargetKey(target: StudioTarget) {
  if (target.kind === 'region') return `region/${target.pageId}/${target.id}`;
  return 'id' in target ? `${target.kind}/${target.id}` : target.kind;
}

export function studioTargetOptions(t: TFunction, context: StudioContext): StudioTargetOption[] {
  const names = context.characters.map(character => character.name);
  return [
    ...context.pages.flatMap((page): StudioTargetOption[] => {
      const search = page.role === 'cover' ? ['cover', '封面'] : page.role === 'title' ? ['title page', '扉页'] : [];
      if (page.isBackCover) {
        search.push('back cover', '封底');
        if (page.number !== null) search.push(`Page ${page.number}`, `第 ${page.number} 页`);
      }
      const pageLabel = describeStudioPage(t, page);
      return [
        { target: { kind: 'page', id: page.id }, label: pageLabel, kind: t('studio.targetPage'), search },
        ...(page.regions ?? []).map((region): StudioTargetOption => ({
          target: { kind: 'region', pageId: page.id, id: region.id },
          label: `${pageLabel} · ${regionLabel(region, t)}`, kind: t('studio.targetRegion'),
          search: [...search, region.id, region.name, regionLabel(region, t)],
        })),
      ];
    }),
    { target: { kind: 'script' }, label: t('studio.bookScriptTarget'), kind: t('studio.scriptTab'),
      search: ['script', 'story script', '剧本', '脚本'] },
    { target: { kind: 'style' }, label: t('studio.bookStyleTarget'), kind: t('studio.styleTab'), search: ['style', '画风'] },
    ...context.characters.map((character, index): StudioTargetOption => ({
      target: { kind: 'character', id: character.id },
      label: names.indexOf(character.name) === names.lastIndexOf(character.name) ? character.name
        : t('studio.duplicateCharacterTarget', { name: character.name, number: index + 1 }),
      kind: t('studio.targetCharacter'),
      search: [character.name],
    })),
  ];
}

function normalizeSearch(value: string) {
  return value.normalize('NFKC').toLocaleLowerCase().replace(/\s+/gu, '');
}

export function filterStudioTargets(options: StudioTargetOption[], query: string) {
  const search = normalizeSearch(query);
  return search ? options.filter(option => [option.label, option.kind, ...option.search]
    .some(label => normalizeSearch(label).includes(search))) : options;
}

export function readStudioTargetMention(value: string, caret: number, selectionEnd: number): StudioTargetMention | null {
  if (caret !== selectionEnd) return null;
  const beforeCaret = value.slice(0, caret);
  const start = Math.max(beforeCaret.lastIndexOf('@'), beforeCaret.lastIndexOf('＠'));
  if (start < 0) return null;
  if (beforeCaret[start] === '@' && /[\p{Script=Latin}\p{N}_.+%-]$/u.test(beforeCaret.slice(0, start))) return null;
  const query = beforeCaret.slice(start + 1);
  if (!/^(?:[\p{L}\p{N}\p{M}\p{Extended_Pictographic}_'-][\p{L}\p{N}\p{M}\p{Extended_Pictographic}_' -]{0,62})?$/u.test(query)) return null;
  return { start, end: caret, query };
}
