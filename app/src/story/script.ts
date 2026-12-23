export interface ParsedStoryScript {
  /** The first caption slot of each physical page, for existing single-caption callers. */
  pageText: Map<number, string>;
  /** Every caption slot, indexed by physical page then stable positive script slot. */
  pageRegions: Map<number, Map<number, string>>;
  author: string;
  hasTitle: boolean;
}

export type StoryPageRole = 'cover' | 'title' | 'body';

export function getStoryPageRole(index: number, hasTitle: boolean): StoryPageRole {
  return index === 0 ? 'cover' : index === 1 && hasTitle ? 'title' : 'body';
}

export interface StoryScriptIssue {
  line: number;
  tag: string;
}

const STORY_TAG_PATTERN = '(?:Cover|封面|Title|扉页|\\d+)(?:\\.[1-9]\\d*)?|Author|作者';
const STORY_TAG_GLOBAL = new RegExp(`\\[(${STORY_TAG_PATTERN})\\]`, 'gi');
const STORY_BLOCK_SPLIT = new RegExp(`(?=\\[(?:${STORY_TAG_PATTERN})\\])`, 'i');
const STORY_BLOCK = new RegExp(`\\[(${STORY_TAG_PATTERN})\\]\\s*([\\s\\S]*)`, 'i');
const VALID_STORY_TAG = new RegExp(`^\\[(${STORY_TAG_PATTERN})\\]$`, 'i');
const START_TAG = /^\[(.*?)\]/;
const TITLE_TAG = /\[(?:Title|扉页)(?:\.[1-9]\d*)?\]/i;

function storyTagParts(key: string) {
  const [label, suffix] = key.split('.');
  return { label: label.toLowerCase(), slot: suffix === undefined ? 1 : Number(suffix), suffix };
}

function storyPageIndex(key: string, hasTitle: boolean): number | null {
  const { label } = storyTagParts(key);
  if (label === 'cover' || label === '封面') return 0;
  if (label === 'title' || label === '扉页') return 1;
  if (label === 'author' || label === '作者') return null;
  return Number.parseInt(label, 10) + (hasTitle ? 1 : 0);
}

export function hasStoryTitle(script: string): boolean {
  return TITLE_TAG.test(script);
}

export function getStoryTags(script: string): { key: string; index: number }[] {
  return Array.from(script.matchAll(STORY_TAG_GLOBAL), match => ({ key: match[1], index: match.index }));
}

export function parseStoryScript(script: string): ParsedStoryScript {
  const pageText = new Map<number, string>();
  const pageRegions = new Map<number, Map<number, string>>();
  let author = '';
  const hasTitle = hasStoryTitle(script);
  const blocks = script.split(STORY_BLOCK_SPLIT);

  blocks.forEach(block => {
    const match = block.match(STORY_BLOCK);
    if (!match) return;

    const key = match[1].toLowerCase();
    const text = match[2].trim();
    if (key === 'author' || key === '作者') {
      author = text;
      return;
    }

    const pageIndex = storyPageIndex(key, hasTitle);
    const { slot } = storyTagParts(key);
    if (pageIndex === null || !Number.isFinite(pageIndex) || !Number.isSafeInteger(slot)) return;
    if (slot === 1) pageText.set(pageIndex, text);
    let slots = pageRegions.get(pageIndex);
    if (!slots) {
      slots = new Map();
      pageRegions.set(pageIndex, slots);
    }
    slots.set(slot, text);
  });

  return { pageText, pageRegions, author, hasTitle };
}

export function getStoryRegionText(script: string, pageIndex: number, slot: number): string | undefined {
  return parseStoryScript(script).pageRegions.get(pageIndex)?.get(slot);
}

export function getStoryPageIndexAtOffset(script: string, offset: number): number | null {
  const textBeforeCursor = script.slice(0, offset);
  const matches = [...textBeforeCursor.matchAll(STORY_TAG_GLOBAL)];
  if (matches.length === 0) return null;

  return storyPageIndex(matches[matches.length - 1][1].toLowerCase(), hasStoryTitle(script));
}

function replaceStoryTagText(script: string, tags: ReturnType<typeof getStoryTags>, index: number, content: string): string {
  const tag = tags[index];
  const start = tag.index + tag.key.length + 2;
  const end = tags[index + 1]?.index ?? script.length;
  const previous = script.slice(start, end);
  if (previous.trim() === content) return script;
  const leading = previous.match(/^\s*/)?.[0] || '\n';
  const trailing = previous.trim() ? previous.match(/\s*$/)?.[0] || '' : index + 1 < tags.length ? '\n\n' : '';
  return script.slice(0, start) + leading + content + trailing + script.slice(end);
}

/** Replace a page's last effective script block without rewriting any other block. */
export function replaceStoryPageText(script: string, index: number, text: string, keepEmpty = false): string {
  return replaceStoryRegionText(script, index, 1, text, keepEmpty);
}

/** Replace one caption slot without changing the other slots or front matter. */
export function replaceStoryRegionText(script: string, index: number, slot: number, text: string, keepEmpty = false): string {
  if (!Number.isSafeInteger(slot) || slot < 1) throw new Error('INVALID_STORY_REGION_SLOT');
  const hasTitle = hasStoryTitle(script);
  const tags = getStoryTags(script);
  const matchIndex = tags.map(tag => storyPageIndex(tag.key, hasTitle) === index
    && storyTagParts(tag.key).slot === slot).lastIndexOf(true);
  const content = text.trim();
  if (matchIndex === -1) {
    if (!content && !keepEmpty) return script;
    const page = index === 0 ? 'Cover' : hasTitle && index === 1 ? 'Title' : String(index - (hasTitle ? 1 : 0));
    const frontLabel = tags.find(tag => storyPageIndex(tag.key, hasTitle) === index)?.key.split('.')[0];
    const label = (index === 0 && frontLabel === '封面' || hasTitle && index === 1 && frontLabel === '扉页') && slot !== 1
      ? frontLabel : page;
    const suffix = slot === 1 ? '' : `.${slot}`;
    const block = `[${label}${suffix}]\n${content}`;
    const next = tags.find(tag => {
      const pageIndex = storyPageIndex(tag.key, hasTitle);
      return (pageIndex ?? -1) > index
        || (pageIndex === index && storyTagParts(tag.key).slot > slot)
        || (index === 0 && pageIndex === null);
    });
    if (next) {
      const prior = script.slice(0, next.index);
      const separation = prior && !/\n\s*$/.test(prior) ? '\n\n' : '';
      return `${prior}${separation}${block}\n\n${script.slice(next.index)}`;
    }
    return `${script.trimEnd()}${script.trim() ? '\n\n' : ''}${block}`;
  }
  return replaceStoryTagText(script, tags, matchIndex, content);
}

/** Replace the effective author byline independently of the cover title and body pages. */
export function replaceStoryAuthorText(script: string, text: string): string {
  const content = text.trim();
  if (getStoryTags(content).length) throw new Error('INVALID_STORY_TAGS');
  const tags = getStoryTags(script);
  const authorIndex = tags.map(tag => ['author', '作者'].includes(tag.key.toLowerCase())).lastIndexOf(true);
  if (authorIndex >= 0) return replaceStoryTagText(script, tags, authorIndex, content);
  if (!content) return script;

  const coverIndex = tags.map(tag => ['cover', '封面'].includes(storyTagParts(tag.key).label)).lastIndexOf(true);
  const insertion = tags[coverIndex + 1]?.index ?? script.length;
  const chinese = tags[coverIndex]?.key.split('.')[0] === '封面'
    || (coverIndex < 0 && tags.some(tag => storyTagParts(tag.key).label === '扉页'));
  const label = chinese ? '作者' : 'Author';
  const prior = script.slice(0, insertion);
  const separation = prior && !/\n\s*$/.test(prior) ? '\n\n' : '';
  const block = '[' + label + ']\n' + content;
  return prior + separation + block + (insertion < script.length ? '\n\n' + script.slice(insertion) : '');
}

function clearStoryTargetText(script: string, pageIndex: number | null, slot?: number): string {
  const tags = getStoryTags(script);
  const hasTitle = hasStoryTitle(script);
  return tags.reduceRight((result, tag, index) => (
    storyPageIndex(tag.key, hasTitle) === pageIndex && (slot === undefined || storyTagParts(tag.key).slot === slot)
      ? replaceStoryTagText(result, tags, index, '') : result
  ), script);
}

/** Clear every matching caption, including any superseded blocks, while retaining page tags. */
export function clearStoryPageText(script: string, pageIndex: number): string {
  return clearStoryTargetText(script, pageIndex);
}

/** Deleting a secondary text region removes its script blocks. Slot 1 keeps the page label. */
export function clearStoryRegionText(script: string, pageIndex: number, slot: number): string {
  if (slot === 1) return clearStoryTargetText(script, pageIndex, slot);
  const tags = getStoryTags(script);
  const hasTitle = hasStoryTitle(script);
  const result = tags.reduceRight((current, tag, index) => {
    if (storyPageIndex(tag.key, hasTitle) !== pageIndex || storyTagParts(tag.key).slot !== slot) return current;
    const end = tags[index + 1]?.index ?? script.length;
    return current.slice(0, tag.index) + current.slice(end);
  }, script);
  if (!hasTitle || hasStoryTitle(result)) return result;
  // A secondary title tag can be the only indication that the title page exists.
  const label = tags.some(tag => storyTagParts(tag.key).label === '扉页') ? '扉页' : 'Title';
  const insertion = getStoryTags(result).find(tag => /^\d+$/.test(storyTagParts(tag.key).label))?.index ?? result.length;
  const prefix = result.slice(0, insertion);
  const separator = prefix && !/\n\s*$/.test(prefix) ? '\n\n' : '';
  return prefix + separator + `[${label}]\n\n` + result.slice(insertion);
}

/** Clear every author block while retaining its tag and the other story blocks. */
export function clearStoryAuthorText(script: string): string {
  return clearStoryTargetText(script, null);
}

/** Discard cover captions and byline blocks when the physical cover itself is deleted. */
export function deleteStoryCoverBlocks(script: string): string {
  const tags = getStoryTags(script);
  const hasTitle = hasStoryTitle(script);
  return tags.reduceRight((current, tag, index) => {
    const page = storyPageIndex(tag.key, hasTitle);
    if (page !== 0 && page !== null) return current;
    return current.slice(0, tag.index) + current.slice(tags[index + 1]?.index ?? script.length);
  }, script);
}

interface StoryPageShiftOptions {
  start?: number;
  end?: number;
  offset: number;
}

export type StoryPageShiftResult = { script: string }
  | { error: 'invalidRange' | 'outOfBounds' | 'noMatches' }
  | { error: 'collision'; page: number };

/** Shift existing positive numeric labels in place, validating the complete mapping before editing. */
export function shiftStoryBodyPageNumbers(script: string, { start, end, offset }: StoryPageShiftOptions): StoryPageShiftResult {
  if ((start !== undefined && (!Number.isSafeInteger(start) || start < 1))
    || (end !== undefined && (!Number.isSafeInteger(end) || end < 1))
    || (start !== undefined && end !== undefined && start > end)
    || !Number.isSafeInteger(offset) || offset === 0) return { error: 'invalidRange' };

  // The parser adds the title-page offset to a numeric label when looking up its caption.
  const maxPage = Number.MAX_SAFE_INTEGER - (hasStoryTitle(script) ? 1 : 0);
  const shiftedPages = new Map<number, number>();
  const shiftedSlots = new Set<string>();
  const untouchedPages = new Set<number>();
  for (const { key } of getStoryTags(script)) {
    const { label, slot } = storyTagParts(key);
    const page = Number.parseInt(label, 10);
    if (!(page >= 1)) continue;
    if (page < (start ?? 1) || page > (end ?? Infinity)) {
      untouchedPages.add(page);
      continue;
    }
    const target = page + offset;
    if (page > maxPage || target < 1 || target > maxPage || !Number.isSafeInteger(slot)) return { error: 'outOfBounds' };
    const slotKey = `${page}.${slot}`;
    if (shiftedSlots.has(slotKey)) return { error: 'collision', page: target };
    shiftedSlots.add(slotKey);
    shiftedPages.set(page, target);
  }

  if (!shiftedPages.size) return { error: 'noMatches' };
  for (const target of shiftedPages.values()) {
    if (untouchedPages.has(target)) return { error: 'collision', page: target };
  }

  return { script: script.replace(STORY_TAG_GLOBAL, (tag, key: string) => {
    const { label, suffix } = storyTagParts(key);
    const target = shiftedPages.get(Number.parseInt(label, 10));
    return target === undefined ? tag : `[${target}${suffix === undefined ? '' : `.${suffix}`}]`;
  }) };
}

/** Move text along with existing body pages while keeping front matter tags intact. */
export function remapStoryBodyPages(
  script: string,
  previousCount: number,
  nextCount: number,
  mapping: (index: number) => number | null,
): string {
  const matches = [...script.matchAll(STORY_TAG_GLOBAL)];
  const titleOffset = hasStoryTitle(script) ? 1 : 0;
  const bodyBlocks: { number: number; value: string }[] = [];
  let changed = false;
  const blocks = matches.map((match, i) => {
    const end = matches[i + 1]?.index ?? script.length;
    const block = script.slice(match.index, end).trimEnd();
    const { label, suffix } = storyTagParts(match[1]);
    const number = Number(label);
    if (!Number.isSafeInteger(number) || number < 1) return block;
    const index = number + titleOffset;
    const nextIndex = index < previousCount ? mapping(index) : index + nextCount - previousCount;
    if (nextIndex !== index) changed = true;
    if (nextIndex !== null && nextIndex > titleOffset) {
      const nextNumber = nextIndex - titleOffset;
      const value = nextNumber === number ? block
        : `[${nextNumber}${suffix === undefined ? '' : `.${suffix}`}]${block.slice(match[0].length)}`;
      bodyBlocks.push({ number: nextNumber, value });
    }
    return null;
  });
  if (!changed) return script;
  const ordered = bodyBlocks.sort((a, b) => a.number - b.number).map(block => block.value);
  let bodyIndex = 0;
  const prefix = script.slice(0, matches[0]?.index ?? script.length);
  return prefix + blocks.map(block => block ?? ordered[bodyIndex++]).filter(Boolean).join('\n\n');
}

export function validateStoryScript(script: string): StoryScriptIssue[] {
  const issues: StoryScriptIssue[] = [];
  script.split('\n').forEach((line, index) => {
    const match = START_TAG.exec(line.trim());
    if (match && (!VALID_STORY_TAG.test(match[0]) || !Number.isSafeInteger(storyTagParts(match[1]).slot))) {
      issues.push({ line: index + 1, tag: match[0] });
    }
  });
  return issues;
}
