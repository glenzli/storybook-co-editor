import { describe, expect, it } from 'vitest';
import {
  getStoryPageIndexAtOffset,
  hasStoryTitle,
  parseStoryScript,
  replaceStoryAuthorText,
  validateStoryScript,
} from './script';

describe('story script', () => {
  it('parses bilingual tags into stable page indexes', () => {
    const script = '[封面]\n标题\n\n[扉页]\n副标题\n\n[作者]\n作者名\n\n[1]\n正文';
    const parsed = parseStoryScript(script);

    expect(parsed.hasTitle).toBe(true);
    expect(parsed.author).toBe('作者名');
    expect(parsed.pageText.get(0)).toBe('标题');
    expect(parsed.pageText.get(1)).toBe('副标题');
    expect(parsed.pageText.get(2)).toBe('正文');
  });

  it('maps the cursor to the active story page', () => {
    const script = '[Cover]\nCover\n\n[Title]\nTitle\n\n[2]\nBody';
    expect(getStoryPageIndexAtOffset(script, script.length)).toBe(3);
    expect(hasStoryTitle(script)).toBe(true);
  });

  it('reports unknown bracket tags without rejecting regular text', () => {
    expect(validateStoryScript('[Cover]\nText\n[Unknown]\nMore')).toEqual([
      { line: 3, tag: '[Unknown]' },
    ]);
  });

  it('replaces the final effective bilingual author block and permits a blank byline', () => {
    const script = '[封面]\n书名\n\n[Author]\nOld\n\n[作者]\nFormer\n\n[扉页]\n扉页\n\n[1]\n正文';
    const edited = replaceStoryAuthorText(script, '林老师\n插画：陈老师');
    expect(edited).toBe(script.replace('Former', '林老师\n插画：陈老师'));
    expect(parseStoryScript(edited)).toMatchObject({ author: '林老师\n插画：陈老师', pageText: parseStoryScript(script).pageText });
    const cleared = replaceStoryAuthorText(edited, '');
    expect(parseStoryScript(cleared)).toMatchObject({ author: '', pageText: parseStoryScript(script).pageText });
    expect(cleared).toContain('[Author]\nOld');
    expect(replaceStoryAuthorText(cleared, '')).toBe(cleared);
  });

  it('inserts a missing byline alongside the cover without changing any story tag', () => {
    const script = '[封面]\n书名\n\n[扉页]\n标题\n\n[1]\n正文';
    expect(replaceStoryAuthorText(script, '作者')).toBe('[封面]\n书名\n\n[作者]\n作者\n\n[扉页]\n标题\n\n[1]\n正文');
    expect(replaceStoryAuthorText('[1]\nFirst', 'Mica')).toBe('[Author]\nMica\n\n[1]\nFirst');
    expect(replaceStoryAuthorText('', 'Mica')).toBe('[Author]\nMica');
    expect(replaceStoryAuthorText(script, '  ')).toBe(script);
    expect(() => replaceStoryAuthorText(script, '[2]\nInjected page')).toThrow('INVALID_STORY_TAGS');
  });
});
