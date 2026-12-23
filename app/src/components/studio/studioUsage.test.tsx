import { createWorkspaceAssets } from '../../project/instance';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { enUS } from '../../i18n/locales/en-US';
import { zhCN } from '../../i18n/locales/zh-CN';
import { StudioTurnUsage } from './StudioTurnUsage';
import { StudioQuotaPanel } from './StudioQuotaPanel';
import { StudioHistory, StudioRecentResult } from './StudioPanels';
import type { StudioTurn } from './useStudioChat';
import { readStudioUsage } from './studioUsage';

const locale = vi.hoisted(() => ({ current: 'en-US' }));
vi.mock('../../i18n', () => ({ localizeAppError: String }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({
  i18n: { resolvedLanguage: locale.current },
  t: (key: string, values: Record<string, unknown> = {}) => {
    const language = locale.current === 'zh-CN' ? zhCN : enUS;
    let text: unknown = language;
    for (const segment of key.split('.')) {
      const group = text as Record<string, unknown>;
      text = group?.[segment] ?? group?.[`${segment}_${values.count === 1 ? 'one' : 'other'}`];
    }
    return typeof text === 'string' ? text.replace(/{{(\w+)}}/g, (_, name: string) => String(values[name] ?? '')) : key;
  },
}) }));

describe('Studio token and quota rendering', () => {
  it('accepts explicit zero and valid integer counters while discarding missing or malformed fields', () => {
    expect(readStudioUsage({ inputTokens: 100, cachedInputTokens: 0, cacheWriteInputTokens: -1, outputTokens: 15,
      reasoningOutputTokens: '5', totalTokens: Infinity, unknown: 10 })).toEqual({ inputTokens: 100, cachedInputTokens: 0, outputTokens: 15 });
    expect(readStudioUsage({ totalTokens: -1, inputTokens: 1.25, outputTokens: Number.MAX_SAFE_INTEGER + 1 })).toBeUndefined();
    expect(readStudioUsage(null)).toBeUndefined();
  });

  it('shows actual chat token fields, including cache write and reasoning, and never adds subcounts again', () => {
    locale.current = 'zh-CN';
    const markup = renderToStaticMarkup(<StudioTurnUsage usage={{ totalTokens: 1_200, inputTokens: 1_000,
      cachedInputTokens: 120, cacheWriteInputTokens: 40, outputTokens: 200, reasoningOutputTokens: 0 }} />);
    expect(markup).toContain('对话 Token · 1,200');
    expect(markup.match(/data-studio-token-field/g)).toHaveLength(6);
    expect(markup).toContain('缓存写入');
    expect(markup).toContain('推理');
    expect(markup).not.toContain('1,360');
    locale.current = 'en-US';
    const partial = renderToStaticMarkup(<StudioTurnUsage usage={{ inputTokens: 100, outputTokens: 20 }} />);
    expect(partial).toContain('Chat tokens · Input 100 · Output 20');
    expect(partial).not.toContain('120');
    expect(partial).not.toContain('data-studio-token-field="totalTokens"');
    expect(renderToStaticMarkup(<StudioTurnUsage />)).toBe('');
  });

  it('shows each completed native turn in history and recent results while hiding pending or external asserted usage', () => {
    locale.current = 'en-US';
    const attachment = `style-ref-${'a'.repeat(64)}.png`;
    const turn: StudioTurn = { id: 'conversation', status: 'replied', startedAt: 0, intent: { message: 'Review the script.', attachments: [attachment] },
      pageId: null, language: 'en-US', reply: 'Done.', selection: { model: 'gpt-6.2-sol' }, usage: { totalTokens: 155 } };
    const controls = { canRespond: true, retry: vi.fn(), targetLabel: () => undefined, open: vi.fn(),
      clarificationOpen: false, clarificationId: 'clarification', canAnswerClarification: false, reopenClarification: vi.fn(), language: 'en-US' };
    const turns: StudioTurn[] = [turn, { ...turn, id: 'agy', selection: { provider: 'agy', model: 'gemini-4-neon-high' }, usage: { outputTokens: 70 } },
      { ...turn, id: 'pending', status: 'pending' }, { ...turn, id: 'external', external: true }];
    const history = renderToStaticMarkup(<StudioHistory assets={createWorkspaceAssets('http://127.0.0.1:18647', 'book')} {...controls} turns={turns} phase="responding" action={() => undefined}
      attachmentNames={{}} reuseAttachment={() => false} />);
    expect(history.match(/data-studio-token-usage/g)).toHaveLength(2);
    expect(history).toContain('Chat tokens · 155');
    expect(history).toContain('Chat tokens · Output 70');
    expect(history).toContain(`http://127.0.0.1:18647/workspaces/book/images/${attachment}`);
    expect(renderToStaticMarkup(<StudioRecentResult {...controls} turn={turn} />)).toContain('Chat tokens · 155');
    expect(renderToStaticMarkup(<StudioRecentResult {...controls} turn={turns[3]} />)).not.toContain('Chat tokens');
  });

  it('renders native quota bucket identities, count-only and percent fields, documented reset and observation timestamps', () => {
    locale.current = 'en-US';
    const observedAt = 1_798_000_000;
    const markup = renderToStaticMarkup(<StudioQuotaPanel id="quota" provider="agy" panelRef={null} refresh={() => {}}
      entry={{ checkedAt: 0, runtimeRevision: 0, failed: false, loading: false, snapshot: {
        provider: 'agy', observedAt, windows: [
          { group: 'Gemini Models', label: 'Weekly Limit Remaining', remainingPercent: 82, resetAt: observedAt + 900, windowMinutes: 10080 },
          { group: 'Claude and GPT models', label: 'Count only', remainingCount: 0, limitCount: 30 },
        ],
      } }} />);
    expect(markup).toContain('data-studio-quota-panel="agy"');
    expect(markup).toContain('data-quota-group="Gemini Models"');
    expect(markup).toContain('data-quota-remaining-percent="82"');
    expect(markup).toContain('data-quota-reset-at="1798000900"');
    expect(markup).toContain('data-quota-window-minutes="10080"');
    expect(markup).toContain('data-quota-observed-at="1798000000"');
    expect(markup).toContain('0 / 30');
    expect(markup).not.toContain('0%');
    const unavailable = renderToStaticMarkup(<StudioQuotaPanel id="quota" provider="codex" panelRef={null} refresh={() => {}}
      entry={{ checkedAt: 0, runtimeRevision: 0, failed: true, loading: false }} />);
    expect(unavailable).toContain('No quota data available.');
    expect(unavailable).not.toContain('100%');
  });
});
