import { describe, expect, it } from 'vitest';
import { busyStudioPages } from './studioConversationMode';
import type { StudioTurn } from './useStudioChat';

const pages = ['one', 'two', 'three'].map((id, index) => ({ id, number: index + 1, role: 'body' as const, isBackCover: false }));
const [one, two, three] = pages;

describe('the book conversation lock', () => {
  it('lists concurrent work in page order, with one entry per page and across editions', () => {
    const question: StudioTurn = { id: 'question', startedAt: 0, intent: { message: 'Revise' },
      pageId: one.id, language: 'zh-CN', status: 'clarify' };
    const busy = busyStudioPages(pages, new Map([
      [two.id, { phase: 'responding', latestClarificationId: null, turns: [] }],
      [one.id, { phase: null, latestClarificationId: question.id, turns: [question] }],
    ]), [
      { page: three, status: 'queued', language: 'en-US' },
      { page: two, status: 'drawing', language: 'en-US' },
      { page: three, status: 'applying', language: 'zh-CN' },
    ]);
    expect(busy.map(({ page, ...work }) => ({ id: page.id, ...work }))).toEqual([
      { id: 'one', status: 'clarification', drawer: 'history', language: 'zh-CN', clarificationId: 'question' },
      { id: 'two', status: 'working', drawer: 'history' },
      { id: 'three', status: 'working', drawer: 'story', language: 'zh-CN' },
    ]);
  });

  it('unlocks after the last queued page finishes even while a candidate and history remain', () => {
    const sessions = new Map([[one.id, { phase: null, latestClarificationId: null, turns: [] }]]);
    const candidate = { page: one, status: 'review' as const, language: 'en-US' };
    const queued = { page: two, status: 'queued' as const, language: 'en-US' };
    expect(busyStudioPages(pages, sessions, [candidate, queued])).toMatchObject([{ page: { id: 'two' }, status: 'queued' }]);
    expect(busyStudioPages(pages, sessions, [candidate, { ...queued, status: 'review' }])).toEqual([]);
    expect(busyStudioPages(pages, sessions, [{ ...queued, page: { ...two, id: 'deleted' } }])).toEqual([]);
  });
});
