export interface ParsedStoryScript {
  pageText: Map<number, string>;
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

const STORY_TAG_PATTERN = 'Cover|封面|Title|扉页|Author|作者|\\d+';
const STORY_TAG_GLOBAL = new RegExp(`\\[(${STORY_TAG_PATTERN})\\]`, 'gi');
const STORY_BLOCK_SPLIT = new RegExp(`(?=\\[(?:${STORY_TAG_PATTERN})\\])`, 'i');
const STORY_BLOCK = new RegExp(`\\[(${STORY_TAG_PATTERN})\\]\\s*([\\s\\S]*)`, 'i');
const VALID_STORY_TAG = new RegExp(`^\\[(${STORY_TAG_PATTERN})\\]$`, 'i');
const START_TAG = /^\[(.*?)\]/;
const TITLE_TAG = /\[(?:Title|扉页)\]/i;

function storyPageIndex(key: string, hasTitle: boolean): number | null {
  if (key === 'cover' || key === '封面') return 0;
  if (key === 'title' || key === '扉页') return 1;
  if (key === 'author' || key === '作者') return null;
  return Number.parseInt(key, 10) + (hasTitle ? 1 : 0);
}

export function hasStoryTitle(script: string): boolean {
  return TITLE_TAG.test(script);
}

export function getStoryTags(script: string): { key: string; index: number }[] {
  return Array.from(script.matchAll(STORY_TAG_GLOBAL), match => ({ key: match[1], index: match.index }));
}

export function parseStoryScript(script: string): ParsedStoryScript {
  const pageText = new Map<number, string>();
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
    if (pageIndex !== null && Number.isFinite(pageIndex)) pageText.set(pageIndex, text);
  });

  return { pageText, author, hasTitle };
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
  const hasTitle = hasStoryTitle(script);
  const tags = getStoryTags(script);
  const matchIndex = tags.map(tag => storyPageIndex(tag.key.toLowerCase(), hasTitle)).lastIndexOf(index);
  const content = text.trim();
  if (matchIndex === -1) {
    if (!content && !keepEmpty) return script;
    const label = index === 0 ? 'Cover' : hasTitle && index === 1 ? 'Title' : String(index - (hasTitle ? 1 : 0));
    const block = `[${label}]\n${content}`;
    const next = tags.find(tag => (storyPageIndex(tag.key.toLowerCase(), hasTitle) ?? -1) > index
      || (index === 0 && ['author', '作者'].includes(tag.key.toLowerCase())));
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

  const coverIndex = tags.map(tag => ['cover', '封面'].includes(tag.key.toLowerCase())).lastIndexOf(true);
  const insertion = tags[coverIndex + 1]?.index ?? script.length;
  const chinese = tags[coverIndex]?.key === '封面' || (coverIndex < 0 && tags.some(tag => tag.key === '扉页'));
  const label = chinese ? '作者' : 'Author';
  const prior = script.slice(0, insertion);
  const separation = prior && !/\n\s*$/.test(prior) ? '\n\n' : '';
  const block = '[' + label + ']\n' + content;
  return prior + separation + block + (insertion < script.length ? '\n\n' + script.slice(insertion) : '');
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
    const number = Number(match[1]);
    if (!Number.isSafeInteger(number) || number < 1) return block;
    const index = number + titleOffset;
    const nextIndex = index < previousCount ? mapping(index) : index + nextCount - previousCount;
    if (nextIndex !== index) changed = true;
    if (nextIndex !== null && nextIndex > titleOffset) {
      const nextNumber = nextIndex - titleOffset;
      const value = nextNumber === number ? block : `[${nextNumber}]${block.slice(match[0].length)}`;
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
    if (match && !VALID_STORY_TAG.test(match[0])) {
      issues.push({ line: index + 1, tag: match[0] });
    }
  });
  return issues;
}
