import { describe, expect, it } from 'vitest';
import {
  clearStoryAuthorText,
  clearStoryPageText,
  clearStoryRegionText,
  getStoryPageIndexAtOffset,
  getStoryTags,
  hasStoryTitle,
  parseStoryScript,
  remapStoryBodyPages,
  replaceStoryAuthorText,
  replaceStoryRegionText,
  shiftStoryBodyPageNumbers,
  validateStoryScript,
} from './script';

describe('story script', () => {
  it('retains the first-caption interface and independently parses multilingual front matter and secondary slots', () => {
    const script = '[封面]\n书名\n[封面.3]\n封面第二段\n[作者]\n作者名\n[扉页.2]\n扉页续\n[1]\n正文\n[1.2]\n正文第二段';
    const parsed = parseStoryScript(script);
    expect(parsed.author).toBe('作者名');
    expect(parsed.hasTitle).toBe(true);
    expect(parsed.pageText).toEqual(new Map([[0, '书名'], [2, '正文']]));
    expect(parsed.pageRegions.get(0)).toEqual(new Map([[1, '书名'], [3, '封面第二段']]));
    expect(parsed.pageRegions.get(1)?.get(2)).toBe('扉页续');
    expect(parsed.pageRegions.get(2)).toEqual(new Map([[1, '正文'], [2, '正文第二段']]));
    expect(getStoryPageIndexAtOffset(script, script.length)).toBe(2);
    expect(validateStoryScript(script)).toEqual([]);
    expect(validateStoryScript('[Author.2]\nByline\n[1.0]\nInvalid')).toEqual([
      { line: 1, tag: '[Author.2]' }, { line: 3, tag: '[1.0]' },
    ]);
  });

  it('edits individual secondary slots and retains a title page identified only by its secondary tag', () => {
    const initial = '[Cover]Book\n[Title.2]Title caption\n[1]First\n[1.3]Third';
    const edited = replaceStoryRegionText(initial, 2, 2, 'Second');
    expect(parseStoryScript(edited).pageRegions.get(2)).toEqual(new Map([[1, 'First'], [2, 'Second'], [3, 'Third']]));
    const cleared = clearStoryRegionText(edited, 1, 2);
    expect(hasStoryTitle(cleared)).toBe(true);
    expect(parseStoryScript(cleared).pageRegions.get(2)?.get(3)).toBe('Third');
    expect(parseStoryScript(cleared).pageRegions.get(1)?.get(2)).toBeUndefined();
  });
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

  it('clears all matching caption and author blocks while retaining their labels and other text', () => {
    const script = '[Cover]\nBook\n\n[Author]\nMica\n\n[作者]\nLin\n\n[扉页]\nTitle\n[0]\nLegacy title\n[1]\nOld\n\n[01]\nCurrent\n\n[2]\nNext';
    const cleared = clearStoryPageText(script, 2);
    expect(cleared).toBe(script.replace('\nOld\n', '\n\n').replace('\nCurrent\n', '\n\n'));
    expect(parseStoryScript(cleared).pageText).toEqual(new Map([[0, 'Book'], [1, 'Legacy title'], [2, ''], [3, 'Next']]));
    const title = clearStoryPageText(cleared, 1);
    expect(parseStoryScript(title).hasTitle).toBe(true);
    expect(title).toBe(cleared.replace('\nTitle\n', '\n\n').replace('\nLegacy title\n', '\n\n'));
    const byline = clearStoryAuthorText(title);
    expect(byline).toBe(title.replace('\nMica\n', '\n\n').replace('\nLin\n', '\n\n'));
    expect(getStoryTags(byline).map(tag => tag.key)).toEqual(getStoryTags(script).map(tag => tag.key));
    expect(parseStoryScript(byline).author).toBe('');
    expect(clearStoryAuthorText('[Cover]\nNo author')).toBe('[Cover]\nNo author');
    expect(clearStoryPageText(byline, 11)).toBe(byline);
    expect(clearStoryPageText(byline, 1)).toBe(byline);
  });
});

describe('shifting story body page numbers', () => {
  it('moves and shifts each page group with all secondary slots, preserving tag suffixes and collision checks', () => {
    const script = '[Cover]Book\n[Cover.2]Extra\n[Title]Title\n[1]One\n[1.2]One B\n[2]Two\n[2.5]Two E';
    const shifted = shiftStoryBodyPageNumbers(script, { offset: 1 });
    expect(shifted).toEqual({ script: '[Cover]Book\n[Cover.2]Extra\n[Title]Title\n[2]One\n[2.2]One B\n[3]Two\n[3.5]Two E' });
    expect(shiftStoryBodyPageNumbers(script, { start: 1, end: 1, offset: 1 })).toEqual({ error: 'collision', page: 2 });
    expect(shiftStoryBodyPageNumbers('[1.2]A\n[01.2]B', { offset: 1 })).toEqual({ error: 'collision', page: 2 });
    const moved = remapStoryBodyPages(script, 4, 4, index => index === 2 ? 3 : index === 3 ? 2 : index);
    expect(parseStoryScript(moved).pageRegions.get(2)).toEqual(new Map([[1, 'Two'], [5, 'Two E']]));
    expect(parseStoryScript(moved).pageRegions.get(3)).toEqual(new Map([[1, 'One'], [2, 'One B']]));
  });
  it('shifts all body labels in place in both directions with exact text and whitespace preservation', () => {
    const script = 'Draft preface\r\n  [cOvEr]\r\nBook\n\n[作者]\nMica\n\n[扉页]\nTitle\n[000]\nLegacy title\n\n[4]\tFirst \r\n text [7]Inline\n\n[Unknown]\n[-3]\n\n[12]\nLast  \n\n';
    const shifted = script.replace('[4]', '[5]').replace('[7]', '[8]').replace('[12]', '[13]');
    expect(shiftStoryBodyPageNumbers(script, { offset: 1 })).toEqual({ script: shifted });
    expect(shiftStoryBodyPageNumbers(shifted, { offset: -1 })).toEqual({ script });
    const before = parseStoryScript(script);
    const after = parseStoryScript(shifted);
    expect(after.author).toBe(before.author);
    expect(after.pageText.get(1)).toBe(before.pageText.get(1));
    expect(after.pageText.get(6)).toBe(before.pageText.get(5));
    expect(after.pageText.get(9)).toBe(before.pageText.get(8));
    expect(after.pageText.get(14)).toBe(before.pageText.get(13));
  });

  it('uses inclusive, optionally open-ended ranges and preserves gaps and future page labels', () => {
    const script = '[Cover]Book\n[1]One\n[3]Three\n[4]Four\n[10]Ten\n[200]Future';
    expect(shiftStoryBodyPageNumbers(script, { start: 3, end: 4, offset: 1 })).toEqual({
      script: '[Cover]Book\n[1]One\n[4]Three\n[5]Four\n[10]Ten\n[200]Future',
    });
    expect(shiftStoryBodyPageNumbers(script, { start: 10, offset: -2 })).toEqual({
      script: '[Cover]Book\n[1]One\n[3]Three\n[4]Four\n[8]Ten\n[198]Future',
    });
    expect(shiftStoryBodyPageNumbers(script, { end: 4, offset: 2 })).toEqual({
      script: '[Cover]Book\n[3]One\n[5]Three\n[6]Four\n[10]Ten\n[200]Future',
    });
  });

  it('rejects ranges that would collide with an unchanged page or duplicate a selected label', () => {
    const script = '[1]First\n[2]Second\n[004]Fourth';
    expect(shiftStoryBodyPageNumbers(script, { start: 2, end: 2, offset: 2 })).toEqual({ error: 'collision', page: 4 });
    expect(shiftStoryBodyPageNumbers(script, { start: 2, offset: -1 })).toEqual({ error: 'collision', page: 1 });
    expect(shiftStoryBodyPageNumbers('[2]Early\n[002]Late', { offset: 1 })).toEqual({ error: 'collision', page: 3 });
    expect(shiftStoryBodyPageNumbers('[001]First\n[4]Early\n[04]Late', { end: 1, offset: 1 })).toEqual({
      script: '[2]First\n[4]Early\n[04]Late',
    });
  });

  it('rejects invalid intervals, zero targets, and unsafe integers even when a title shifts page indexes', () => {
    const script = '[0]Legacy cover\n[1]First';
    expect(shiftStoryBodyPageNumbers(script, { offset: -1 })).toEqual({ error: 'outOfBounds' });
    for (const options of [{ start: 0, offset: 1 }, { end: -1, offset: 1 }, { start: 3, end: 2, offset: 1 },
      { offset: 0 }, { offset: 1.5 }, { offset: Infinity }]) {
      expect(shiftStoryBodyPageNumbers(script, options)).toEqual({ error: 'invalidRange' });
    }

    const max = Number.MAX_SAFE_INTEGER;
    expect(shiftStoryBodyPageNumbers(`[${max - 1}]Body`, { offset: 1 })).toEqual({ script: `[${max}]Body` });
    expect(shiftStoryBodyPageNumbers(`[${max}]Body`, { offset: 1 })).toEqual({ error: 'outOfBounds' });
    expect(shiftStoryBodyPageNumbers(`[Title]Title\n[${max - 1}]Body`, { offset: 1 })).toEqual({ error: 'outOfBounds' });
    const withUnsafePage = `[1]First\n[${max + 1}]Legacy large number`;
    expect(shiftStoryBodyPageNumbers(withUnsafePage, { start: max, offset: -1 })).toEqual({ error: 'outOfBounds' });
    expect(shiftStoryBodyPageNumbers(withUnsafePage, { end: 1, offset: 1 })).toEqual({ script: withUnsafePage.replace('[1]', '[2]') });
  });

  it('reports an empty selection and leaves non-body labels alone', () => {
    expect(shiftStoryBodyPageNumbers('[Cover]Book\n[Author]Mica\n[Title]\n[0]\n[-1]', { offset: 1 })).toEqual({ error: 'noMatches' });
    expect(shiftStoryBodyPageNumbers('[2]Two\n[4]Four', { start: 3, end: 3, offset: 1 })).toEqual({ error: 'noMatches' });
  });
});
