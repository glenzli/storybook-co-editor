import { getDefaultProjectLanguage, getProjectLanguage, getProjectLanguageTags, updateProjectLanguage } from '../project/languages';
import type { ProjectState } from '../project/model';
import { getArtworkTrashAfterChange } from '../project/pageComposition';
import { isBackCoverPage } from '../project/pageSettings';
import { getStoryboard, storyPlaceholder } from '../project/storyboard';
import { getStoryTags, hasStoryTitle, parseStoryScript } from '../story/script';
import { MAX_STUDIO_SOURCE_LENGTH } from '../storyboard/contract';
import { changePageCollection, pageHasArtwork } from './pageCollection';

export interface ScriptPageIssue {
  code: 'invalid-tag' | 'duplicate-slot' | 'missing-page' | 'unpaged-text' | 'page-limit'
    | 'outside-primary' | 'script-limit' | 'title-mismatch' | 'translated-title-content'
    | 'translation-conflict' | 'back-cover-conflict';
  line?: number;
  tag?: string;
  page?: number;
  language?: string;
  hasTitle?: boolean;
}

type CaptionSlots = Map<number, string>;

interface ParsedScriptPages {
  cover: CaptionSlots;
  title: CaptionSlots;
  author: string;
  hasTitle: boolean;
  body: Map<number, CaptionSlots>;
}

type ParseScriptPagesResult = { ok: true; pages: ParsedScriptPages }
  | { ok: false; issue: ScriptPageIssue };

export type ScriptPagePlan = {
  ok: true;
  updates: Partial<ProjectState>;
  added: number;
  removed: number;
  removedWithArtwork: number;
  removedWithTranslations: number;
  structureChanged: boolean;
} | { ok: false; issue: ScriptPageIssue };

function failure(issue: ScriptPageIssue): { ok: false; issue: ScriptPageIssue } {
  return { ok: false, issue };
}

type ScriptTag = ReturnType<typeof getStoryTags>[number];

function lineStarts(script: string) {
  return [0, ...Array.from(script.matchAll(/\r\n|\r|\n/g), match => match.index + match[0].length)];
}

function lineAt(starts: number[], offset: number): number {
  let lower = 0;
  let upper = starts.length;
  while (lower + 1 < upper) {
    const middle = Math.floor((lower + upper) / 2);
    if (starts[middle] <= offset) lower = middle;
    else upper = middle;
  }
  return lower + 1;
}

function tagIssue(code: ScriptPageIssue['code'], starts: number[], tag: ScriptTag, page?: number): ScriptPageIssue {
  return { code, line: lineAt(starts, tag.index), tag: '[' + tag.key + ']', ...(page !== undefined && { page }) };
}

function firstInvalidTag(script: string, starts: number[], tags: ScriptTag[]) {
  const validOffsets = new Set(tags.map(tag => tag.index));
  for (let index = 0; index < starts.length; index += 1) {
    const line = script.slice(starts[index], starts[index + 1]);
    const trimmed = line.trimStart();
    const offset = starts[index] + line.length - trimmed.length;
    if (trimmed.startsWith('[') && !validOffsets.has(offset)) {
      const tag = /^\[[^\]\r\n]*\]/.exec(trimmed)?.[0] ?? trimmed.trimEnd();
      return { offset, issue: { code: 'invalid-tag', line: index + 1, tag: tag.slice(0, 120) } as const };
    }
  }
}

function tagParts(key: string) {
  const [label, suffix] = key.toLowerCase().split('.');
  return { label, slot: suffix === undefined ? 1 : Number(suffix) };
}

/** Validate structure without rebuilding or normalizing the submitted script. */
export function parseScriptPages(script: string, primaryBodyLimit?: number): ParseScriptPagesResult {
  if (script.length > MAX_STUDIO_SOURCE_LENGTH) return failure({ code: 'script-limit' });
  const starts = lineStarts(script);
  const nullOffset = script.indexOf('\0');
  if (nullOffset >= 0) return failure({ code: 'invalid-tag', line: lineAt(starts, nullOffset) });
  const tags = getStoryTags(script);
  const invalid = firstInvalidTag(script, starts, tags);
  const unpaged = script.slice(0, tags[0]?.index ?? script.length).search(/\S/u);
  if (unpaged >= 0 && (invalid === undefined || unpaged < invalid.offset)) {
    return failure({ code: 'unpaged-text', line: lineAt(starts, unpaged) });
  }

  const pages: ParsedScriptPages = { cover: new Map(), title: new Map(), author: '', hasTitle: hasStoryTitle(script), body: new Map() };
  let authorSeen = false;
  for (const [index, tag] of tags.entries()) {
    if (invalid && invalid.offset < tag.index) return failure(invalid.issue);
    const { label, slot } = tagParts(tag.key);
    if (!Number.isSafeInteger(slot)) return failure(tagIssue('invalid-tag', starts, tag));
    const text = script.slice(tag.index + tag.key.length + 2, tags[index + 1]?.index).trim();
    if (label === 'author' || label === '作者') {
      if (authorSeen) return failure(tagIssue('duplicate-slot', starts, tag));
      pages.author = text;
      authorSeen = true;
      continue;
    }

    const page = /^\d+$/.test(label) ? Number(label) : undefined;
    let slots = label === 'title' || label === '扉页' || (page === 0 && pages.hasTitle) ? pages.title : pages.cover;
    if (page !== undefined && page > 0) {
      if (!Number.isSafeInteger(page + Number(pages.hasTitle))) {
        return failure(tagIssue('page-limit', starts, tag));
      }
      if (primaryBodyLimit !== undefined && page > primaryBodyLimit) return failure(tagIssue('outside-primary', starts, tag, page));
      const existing = pages.body.get(page);
      if (existing) {
        slots = existing;
      } else {
        const expected = pages.body.size + 1;
        if (primaryBodyLimit === undefined && page !== expected) return failure(tagIssue('missing-page', starts, tag, expected));
        slots = new Map();
        pages.body.set(page, slots);
      }
    }
    if (slots.has(slot)) return failure(tagIssue('duplicate-slot', starts, tag, page));
    slots.set(slot, text);
  }
  return invalid ? failure(invalid.issue) : { ok: true, pages };
}

function captionsKey(slots: CaptionSlots | undefined): string | undefined {
  if (!slots || ![...slots.values()].some(Boolean)) return undefined;
  return JSON.stringify([...slots.entries()].sort(([a], [b]) => a - b)
    .map(([slot, text]) => [slot, text.replace(/\r\n|\r/g, '\n')]));
}

function uniqueCaptions(pages: Iterable<readonly [number, CaptionSlots | undefined]>) {
  const result = new Map<string, number | null>();
  for (const [page, slots] of pages) {
    const key = captionsKey(slots);
    if (key) result.set(key, result.has(key) ? null : page);
  }
  return result;
}

function preservedBackLabel(
  oldBackIndex: number | undefined,
  previous: ReturnType<typeof parseStoryScript>,
  next: ParsedScriptPages,
): number | undefined | ScriptPageIssue {
  if (oldBackIndex === undefined || !next.body.size) return undefined;
  const oldNumber = oldBackIndex - Number(previous.hasTitle);
  const previousSlots = previous.pageRegions.get(oldBackIndex);
  if (oldNumber < 1 || !previousSlots) return undefined;

  const last = next.body.size;
  const key = captionsKey(previousSlots);
  const oldBodies = [...previous.pageRegions.entries()].filter(([index]) => index > Number(previous.hasTitle) && index <= oldBackIndex);
  const oldUnique = uniqueCaptions(oldBodies);
  const nextUnique = uniqueCaptions(next.body);
  const exact = key && oldUnique.get(key) === oldBackIndex ? nextUnique.get(key) : undefined;
  if (typeof exact === 'number') return exact === last ? last : { code: 'back-cover-conflict', page: exact };
  if (last !== oldNumber) return undefined;

  // An existing numbered back cover can be edited in the same logical slot.
  // If another existing page is clearly identified there, keep it independent.
  const lastKey = captionsKey(next.body.get(last));
  const other = lastKey ? oldUnique.get(lastKey) : undefined;
  return typeof other === 'number' && other !== oldBackIndex ? undefined : last;
}

function bodyMatches(
  previous: ReturnType<typeof parseStoryScript>,
  previousBodyEnd: number,
  next: ParsedScriptPages,
  nextBodyEnd: number,
): Map<number, number> {
  const oldOffset = Number(previous.hasTitle);
  const oldBody: [number, CaptionSlots | undefined][] = [];
  for (let index = oldOffset + 1; index < previousBodyEnd; index += 1) {
    oldBody.push([index, previous.pageRegions.get(index)]);
  }
  const newBody = [...next.body].filter(([page]) => page <= nextBodyEnd);
  const oldUnique = uniqueCaptions(oldBody);
  const newUnique = uniqueCaptions(newBody);
  const matched = new Map<number, number>();
  const used = new Set<number>();
  for (const [key, page] of newUnique) {
    const prior = oldUnique.get(key);
    if (typeof prior === 'number' && typeof page === 'number') {
      matched.set(page, prior);
      used.add(prior);
    }
  }
  for (const [page] of newBody) {
    const sameSlot = page + oldOffset;
    if (!matched.has(page) && sameSlot < previousBodyEnd && !used.has(sameSlot)) {
      matched.set(page, sameSlot);
      used.add(sameSlot);
    }
  }
  return matched;
}

/** Remap surviving translation labels by page identity without rewriting their wording. */
export function remapScriptEdition(
  script: string,
  language: string,
  sharedTitle: boolean,
  previousCount: number,
  nextCount: number,
  retained: ReadonlyMap<number, number>,
  removedWithTranslations: Set<number>,
  sortByPage = false,
): { script: string } | { issue: ScriptPageIssue } {
  const tags = getStoryTags(script);
  const hadTitle = hasStoryTitle(script);
  const firstBody = tags.findIndex(tag => Number(/^\d+/.exec(tag.key)?.[0]) > 0);
  const addTitle = sharedTitle && !hadTitle && firstBody >= 0;
  const removeTitle = !sharedTitle && hadTitle;
  const oldOffset = Number(hadTitle);
  const nextOffset = Number(sharedTitle && (hadTitle || addTitle));
  const chinese = language.toLowerCase().startsWith('zh') || tags.some(tag => /^(?:封面|扉页|作者)(?:\.|$)/.test(tag.key));
  const newline = /\r\n|\r|\n/.exec(script)?.[0] ?? '\n';
  const result = [script.slice(0, tags[0]?.index ?? script.length)];
  const attached: { position: number; page: number; block: string }[] = [];
  for (const [index, tag] of tags.entries()) {
    const end = tags[index + 1]?.index ?? script.length;
    const block = script.slice(tag.index, end);
    const digits = /^\d+/.exec(tag.key)?.[0];
    const number = digits ? Number(digits) : 0;
    const content = block.slice(tag.key.length + 2);
    if (removeTitle && (/^(?:title|扉页)(?:\.|$)/i.test(tag.key) || digits && number === 0)) {
      if (content.trim()) {
        return { issue: { ...tagIssue('translated-title-content', lineStarts(script), tag), language } };
      }
      // Leave the existing whitespace and every other block intact.
      result.push(content);
      continue;
    }
    if (addTitle && index === firstBody) result.push((chinese ? '[扉页]' : '[Title]') + newline);
    if (addTitle && digits && number === 0) {
      // Legacy [0] names the cover when no title exists. Preserve that role.
      result.push((chinese ? '[封面' : '[Cover') + block.slice(1 + digits.length));
      continue;
    }
    if (!digits || !Number.isSafeInteger(number) || number < 1) {
      result.push(block);
      continue;
    }
    const oldIndex = number + oldOffset;
    if (oldIndex >= previousCount) {
      // Unattached legacy translation remains byte-for-byte intact. Do not
      // silently place its wording over a newly introduced page.
      if (number + nextOffset < nextCount) {
        return { issue: { ...tagIssue('translation-conflict', lineStarts(script), tag, number), language } };
      }
      result.push(block);
      continue;
    }
    const newIndex = retained.get(oldIndex);
    if (newIndex === undefined) {
      if (content.trim()) removedWithTranslations.add(oldIndex);
      continue;
    }
    const nextNumber = newIndex - nextOffset;
    if (nextNumber < 1) {
      return { issue: { ...tagIssue('translation-conflict', lineStarts(script), tag, number), language } };
    }
    const relabeled = nextNumber === number ? block
      : '[' + String(nextNumber).padStart(digits.length, '0') + block.slice(1 + digits.length);
    if (sortByPage) attached.push({ position: result.length, page: nextNumber, block: relabeled });
    result.push(relabeled);
  }
  if (sortByPage) {
    const sorted = [...attached].sort((a, b) => a.page - b.page);
    attached.forEach(({ position, block }, index) => {
      // Keep separators at their original positions, including inline tags and CRLF.
      const separator = block.slice(block.trimEnd().length);
      result[position] = sorted[index].block.trimEnd() + separator;
    });
  }
  return { script: result.join('') };
}

function scriptOnly(state: ProjectState, language: string, script: string): ScriptPagePlan {
  return {
    ok: true, updates: updateProjectLanguage(state, language, { script }),
    added: 0, removed: 0, removedWithArtwork: 0, removedWithTranslations: 0, structureChanged: false,
  };
}

function translatedPageLimit(state: ProjectState, primary: ReturnType<typeof parseStoryScript>): number {
  const front = 1 + Number(primary.hasTitle);
  const physical = Math.max(0, state.visible_images.length - front);
  const last = state.visible_images.length - 1;
  let largest = 0;
  for (const index of primary.pageRegions.keys()) largest = Math.max(largest, index - front + 1);
  const separateBack = isBackCoverPage(state, last) && !primary.pageRegions.has(last);
  const declared = largest > 0 ? largest + Number(separateBack) : physical;
  return Math.min(physical, declared);
}

/** Build one undoable project update from a confirmed formatted script. */
export function planScriptPages(state: ProjectState, language: string, script: string): ScriptPagePlan {
  const primary = getDefaultProjectLanguage(state);
  const languages = getProjectLanguageTags(state);
  if (!languages.includes(language)) return failure({ code: 'outside-primary', language });
  const previous = parseStoryScript(getProjectLanguage(state, primary).script);
  const parsed = parseScriptPages(script, language === primary ? undefined : translatedPageLimit(state, previous));
  if (!parsed.ok) return parsed;
  const { pages } = parsed;

  if (language !== primary) {
    if (pages.hasTitle !== previous.hasTitle && (pages.hasTitle || pages.body.size)) {
      return failure({ code: 'title-mismatch', language, hasTitle: previous.hasTitle });
    }
    return scriptOnly(state, language, script);
  }

  const previousCount = state.visible_images.length;
  const oldBack = isBackCoverPage(state, previousCount - 1) ? previousCount - 1 : undefined;
  const backLabel = preservedBackLabel(oldBack, previous, pages);
  if (typeof backLabel === 'object') return failure(backLabel);
  const bodyCount = pages.body.size - Number(backLabel !== undefined);
  const matched = bodyMatches(previous, oldBack ?? previousCount, pages, bodyCount);
  const retained = new Map<number, number>();
  const insertedIds: Record<number, string> = {};
  const usedIds = new Set(getStoryboard(state).page_ids);
  const images: string[] = [];
  const revisionPart = state.last_modified.replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 48);
  const append = (previousIndex?: number) => {
    const index = images.length;
    if (previousIndex !== undefined) {
      retained.set(previousIndex, index);
      images.push(state.visible_images[previousIndex]);
      return;
    }
    const base = 'draft-script-' + revisionPart + '-' + (index + 1);
    let id = base;
    let suffix = 0;
    while (usedIds.has(id)) id = base + '-' + (++suffix);
    usedIds.add(id);
    insertedIds[index] = id;
    images.push(storyPlaceholder(id));
  };

  append(previousCount ? 0 : undefined);
  if (pages.hasTitle) append(previous.hasTitle && previousCount > 1 && oldBack !== 1 ? 1 : undefined);
  for (let page = 1; page <= bodyCount; page += 1) append(matched.get(page));
  if (oldBack !== undefined) append(oldBack);

  const structureChanged = pages.hasTitle !== previous.hasTitle || images.length !== previousCount || retained.size !== previousCount
    || [...retained].some(([prior, next]) => prior !== next);
  if (!structureChanged) return scriptOnly(state, language, script);

  const translated = new Map<string, string>();
  const removedWithTranslations = new Set<number>();
  for (const edition of languages.filter(tag => tag !== primary)) {
    const source = getProjectLanguage(state, edition).script;
    const remapped = remapScriptEdition(source, edition, pages.hasTitle, previousCount, images.length, retained, removedWithTranslations);
    if ('issue' in remapped) return failure(remapped.issue);
    if (remapped.script !== source) translated.set(edition, remapped.script);
  }

  const updates = changePageCollection(state, images, index => retained.get(index) ?? null, insertedIds, false);
  const next = { ...state, ...updates };
  if (next.languages) {
    next.languages = Object.fromEntries(Object.entries(next.languages).map(([tag, content]) => [
      tag, translated.has(tag) ? { ...content, script: translated.get(tag)! } : content,
    ]));
  }
  Object.assign(updates, updateProjectLanguage(next, primary, { script }));
  updates.trashed_images = getArtworkTrashAfterChange(state, { ...state, ...updates });
  const removed = Array.from({ length: previousCount }, (_, index) => index).filter(index => !retained.has(index));
  return {
    ok: true,
    updates,
    added: images.length - retained.size,
    removed: removed.length,
    removedWithArtwork: removed.filter(index => pageHasArtwork(state, index)).length,
    removedWithTranslations: removedWithTranslations.size,
    structureChanged,
  };
}
