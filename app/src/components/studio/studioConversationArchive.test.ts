import { describe, expect, it, vi } from 'vitest';
import type { invoke } from '@tauri-apps/api/core';
import { restoreStudioConversation, StudioConversationArchive, type StudioConversationSummary } from './studioConversationArchive';
import type { EditorExecutionReceipt, StudioTurn } from './useStudioChat';

const summary = (id: string, turnCount = 0): StudioConversationSummary => ({
  id, title: turnCount ? 'Review the page' : '', createdAt: 100, updatedAt: 100 + turnCount, turnCount,
});
const available = `style-ref-${'a'.repeat(64)}.png`;
const missing = `style-ref-${'b'.repeat(64)}.png`;
const target = { kind: 'page', id: 'page-1' } as const;
const turn: StudioTurn = {
  id: 'request-1', startedAt: 15, intent: { message: 'Review the page', attachments: [available], target },
  selection: { provider: 'agy', model: 'gemini-4-neon-high', effort: 'high' },
  imageSelection: { model: 'gpt-6.2-sol', effort: 'max' }, modelLabel: 'Gemini Neon (High)',
  status: 'applied', language: 'zh-CN', pageId: 'page-1', target, revealTarget: target,
  reply: 'Changed.', usage: { totalTokens: 100, inputTokens: 90, outputTokens: 10 },
};
const receipt: EditorExecutionReceipt = {
  threadId: 'conversation-1', requestId: turn.id, status: 'applied', projectRevision: 'revision-2',
  changed: true, queued: 0, target,
};

describe('durable conversation archive', () => {
  it('restores completed turns, actual receipts and available attachments while interrupting temporary reviews and confirmations', () => {
    const undone = { ...turn, id: 'request-2', status: 'review', characterDesign: { name: 'Cat' },
      intent: { ...turn.intent, attachments: [available, missing], pageFeedback: { candidateId: 'old' } } };
    const question = { ...turn, id: 'request-3', status: 'clarify', clarification: {
      question: 'Which page?', options: [{ kind: 'target', label: 'Page', answer: 'Choose page', target }],
    } };
    const pending = { ...turn, id: 'request-4', status: 'pending', reply: undefined, usage: undefined, intent: { message: 'Continue' } };
    const restored = restoreStudioConversation({
      summary: summary(receipt.threadId, 4), turns: [turn, undone, question, pending], availableAttachments: [available],
      receipt: { ...receipt, requestId: pending.id, status: 'review', review: { kind: 'page', id: 'old' }, queued: 1 },
      nativeHistory: { completedExchanges: 4, entries: [{ requestId: pending.id, user: 'Continue', assistant: 'Prepared a change.',
        provider: 'agy', model: 'gemini-4-neon-high', usage: { totalTokens: 55 }, proposedActions: [{ type: 'edit' }] }] },
    }, 'reopened-workspace', 'zh-CN');
    expect(restored.turns[0]).toMatchObject({ ...turn, workspaceId: 'reopened-workspace', restored: true, unavailableAttachments: [] });
    expect(restored.turns[0].archiveInterrupted).toBeUndefined();
    expect(restored.turns[1]).toMatchObject({ archiveInterrupted: true, status: 'review', unavailableAttachments: [missing], retryRestricted: true });
    expect(restored.turns[1].intent).not.toHaveProperty('pageFeedback');
    expect(restored.turns[2]).toMatchObject({ archiveInterrupted: true, clarification: question.clarification });
    expect(restored.turns[3]).toMatchObject({ status: 'stopped', archiveInterrupted: true, reply: 'Prepared a change.', usage: { totalTokens: 55 } });
    expect(restored.receipt).toMatchObject({ status: 'stopped', changed: true, queued: 0, requestId: pending.id });
    expect(restored.receipt?.review).toBeUndefined();
  });

  it('serializes changes, coalesces waiting snapshots and keeps old history on create and reopen', async () => {
    const records = new Map<string, { summary: StudioConversationSummary; turns: unknown[]; receipt: unknown }>();
    let activeId: string | null = null;
    let unblock: (() => void) | undefined;
    let blocked = false;
    const transport = vi.fn(async (command: string, args: Record<string, unknown>) => {
      expect(args.workspaceId).toBe('book');
      if (command === 'list_storyboard_conversations') return { activeId, conversations: [...records.values()].map(record => record.summary) };
      if (command === 'create_storyboard_conversation') {
        activeId = `conversation-${records.size + 1}`;
        const record = { summary: summary(activeId), turns: [], receipt: null };
        records.set(activeId, record);
        return record;
      }
      const id = args.conversationId as string;
      if (command === 'open_storyboard_conversation') { activeId = id; return records.get(id); }
      if (command === 'save_storyboard_conversation') {
        if (!blocked) { blocked = true; await new Promise<void>(resolve => { unblock = resolve; }); }
        const snapshot = { summary: summary(id, (args.turns as unknown[]).length), turns: args.turns as unknown[], receipt: args.receipt };
        records.set(id, snapshot);
        return snapshot.summary;
      }
      throw new Error(command);
    });
    const archive = new StudioConversationArchive('book', transport as unknown as typeof invoke);
    const restore = vi.fn();
    expect(await archive.activate({ kind: 'initial' }, 'zh-CN', async () => true, restore)).toBe(true);
    expect(archive.getSnapshot().summary?.id).toBe('conversation-1');
    const pending: StudioTurn = { ...turn, status: 'pending', reply: undefined, intent: {
      ...turn.intent, source: 'Temporary manuscript', pageFeedback: { mode: 'auto', candidateId: 'candidate',
        stageIllustration: vi.fn() },
    } };
    archive.stage([pending], null);
    await Promise.resolve();
    expect(transport.mock.calls.filter(([command]) => command === 'save_storyboard_conversation')).toHaveLength(1);
    archive.stage([{ ...pending, status: 'review', reply: 'Draft' }], null);
    const illustrationOutcome = { status: 'declined' as const, queued: 0, review: 0, applied: 0, declined: 0, failed: 0, retained: 2,
      attempts: [{ candidate: 'session-only-render.png' }] };
    archive.stage([{ ...pending, status: 'applied', reply: 'Changed.', illustrationOutcome }], receipt);
    unblock!();
    expect(await archive.flush()).toBe(true);
    const saves = transport.mock.calls.filter(([command]) => command === 'save_storyboard_conversation');
    expect(saves).toHaveLength(2);
    expect(saves[1][1]).toMatchObject({ conversationId: receipt.threadId, receipt, turns: [{ status: 'applied', retryRestricted: true }] });
    expect(saves[1][1]).toMatchObject({ turns: [{ illustrationOutcome: { retained: 2 } }] });
    expect(JSON.stringify(saves[1][1])).not.toMatch(/Temporary manuscript|stageIllustration|candidateId|session-only-render/);
    expect(await archive.activate({ kind: 'create' }, 'zh-CN', () => archive.flush(), restore)).toBe(true);
    expect(archive.getSnapshot().summary?.id).toBe('conversation-2');
    expect(await archive.activate({ kind: 'open', id: 'conversation-1' }, 'zh-CN', () => archive.flush(), restore)).toBe(true);
    expect(restore.mock.lastCall?.[0]).toMatchObject({ turns: [{ reply: 'Changed.', status: 'applied' }], receipt });
    expect(activeId).toBe('conversation-1');
    expect(archive.getSnapshot().conversations).toHaveLength(2);
  });

  it('retains a failed pending save and refuses to switch until it can be flushed', async () => {
    let diskAvailable = false;
    const transport = vi.fn(async (command: string) => {
      if (command === 'list_storyboard_conversations') return { activeId: 'conversation-1', conversations: [summary('conversation-1')] };
      if (command === 'open_storyboard_conversation') return { summary: summary('conversation-1'), turns: [], receipt: null };
      if (command === 'save_storyboard_conversation') {
        if (!diskAvailable) throw new Error('STORYBOARD_CONVERSATION_STORAGE_FAILED');
        return summary('conversation-1', 1);
      }
      if (command === 'create_storyboard_conversation') return { summary: summary('conversation-2'), turns: [], receipt: null };
      throw new Error(command);
    });
    const archive = new StudioConversationArchive('book', transport as unknown as typeof invoke);
    await archive.activate({ kind: 'initial' }, 'en-US', async () => true, vi.fn());
    archive.stage([turn], receipt);
    expect(await archive.flush()).toBe(false);
    expect(archive.getSnapshot().saveError).toBe('STORYBOARD_CONVERSATION_STORAGE_FAILED');
    expect(await archive.activate({ kind: 'create' }, 'en-US', () => archive.flush(), vi.fn())).toBe(false);
    expect(transport.mock.calls.some(([command]) => command === 'create_storyboard_conversation')).toBe(false);
    diskAvailable = true;
    expect(await archive.flush()).toBe(true);
    expect(archive.getSnapshot().saveError).toBeNull();
    expect(await archive.activate({ kind: 'create' }, 'en-US', () => archive.flush(), vi.fn())).toBe(true);
  });
});
