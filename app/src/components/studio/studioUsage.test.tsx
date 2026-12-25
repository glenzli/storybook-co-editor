import { createWorkspaceAssets } from '../../project/instance';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { enUS } from '../../i18n/locales/en-US';
import { zhCN } from '../../i18n/locales/zh-CN';
import type { AiProvider } from '../ai/aiSettings';
import { StudioTurnUsage } from './StudioTurnUsage';
import { StudioModelPicker } from './StudioModelPicker';
import { StudioQuotaPanel } from './StudioQuotaPanel';
import { StudioHistory, StudioRecentResult } from './StudioPanels';
import type { StudioTurn } from './useStudioChat';
import type { StudioQuotaEntry, StudioQuotaWindow } from './studioQuota';
import { readStudioUsage } from './studioUsage';

const locale = vi.hoisted(() => ({ current: 'en-US' }));
const quota = vi.hoisted(() => ({ entry: undefined as StudioQuotaEntry | undefined }));
vi.mock('../../i18n', () => ({ localizeAppError: String }));
vi.mock('./studioQuota', async original => ({ ...await original<typeof import('./studioQuota')>(),
  useStudioQuota: () => ({ entry: quota.entry, refresh: vi.fn() }),
}));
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

function renderPicker(provider: AiProvider, windows: StudioQuotaWindow[], failed = false) {
  quota.entry = { checkedAt: 0, runtimeRevision: 0, loading: false, failed, snapshot: { provider, windows, observedAt: 1_798_000_000 } };
  const runtime = { rows: [], loading: false, error: null, runtimeRevision: 0 };
  const codexSelection = { model: 'gpt-6.2-sol', effort: 'high' };
  const selection = provider === 'codex' ? codexSelection : { model: 'gemini-4-neon-high', provider, effort: 'high' };
  return renderToStaticMarkup(<StudioModelPicker panelActive onOpen={vi.fn()} models={{
    selection, codexSelection, catalog: [], codex: runtime, agy: runtime, agyEnabled: true, codexAvailable: true,
    canUse: () => true, setModel: vi.fn(), setEffort: vi.fn(), retry: vi.fn(),
  }} />);
}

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

  it.each([
    ['zh-CN', '已出图 2 次，未采用', '配图失败'],
    ['en-US', '2 images rendered and left unused', 'illustration failed'],
  ] as const)('describes rejected but rendered results accurately in %s recent results', (language, retained, failed) => {
    locale.current = language;
    const turn: StudioTurn = { id: 'restyle', status: 'replied', startedAt: 0, intent: { message: 'Restyle this illustration.' },
      pageId: 'page-3', language, enqueued: 1, illustrationOutcome: { status: 'declined', queued: 0, review: 0, applied: 0,
        retained: 2, declined: 0, failed: 0 } };
    const markup = renderToStaticMarkup(<StudioRecentResult turn={turn} canRespond retry={vi.fn()} targetLabel={() => undefined}
      open={vi.fn()} clarificationOpen={false} clarificationId="clarification" canAnswerClarification={false}
      reopenClarification={vi.fn()} language={language} />);
    expect(markup).toContain(retained);
    expect(markup).not.toContain(failed);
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
    expect(markup).toContain('Antigravity (AGY) account usage quota');
    expect(markup).toContain('Weekly window');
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

  it.each(['en-US', 'zh-CN'])('labels the numeric minimum with its actual Codex window in %s', language => {
    locale.current = language;
    const markup = renderPicker('codex', [
      { group: 'codex', label: 'Primary', windowMinutes: 10080, remainingPercent: 77 },
      { group: 'codex', label: 'Secondary', windowMinutes: 300, remainingPercent: 42 },
    ]);
    expect(markup).toContain('data-quota-state="available"');
    expect(markup).toContain('data-quota-limiting-window="Secondary"');
    expect(markup).toContain('data-quota-lowest-percent="42"');
    expect(markup).toContain('stroke-dasharray="42 100"');
    expect(markup).toContain('width="16" height="16"');
    expect(markup).toContain('data-quota-track');
    expect(markup).toContain('data-quota-diamond');
    const tooltipId = /aria-describedby="([^"]+)"/.exec(markup)?.[1];
    const text = language === 'zh-CN' ? 'Codex 用量额度 · 5 小时窗口剩余 42%' : 'Codex account usage quota · 5-hour window, 42% remaining';
    expect(markup).toContain(`<span id="${tooltipId}" class="studio-quota-tooltip" role="tooltip" data-studio-quota-tooltip="true">${text}</span>`);
    expect(markup).toContain('data-studio-model-id="gpt-6.2-sol"');
  });

  it('shows only the diamond for unavailable quota, and keeps a distinct ring and explicit percent for a real zero', () => {
    locale.current = 'zh-CN';
    const measured = { group: 'Codex', label: 'Primary', windowMinutes: 10080, remainingPercent: 0 };
    for (const markup of [renderPicker('codex', [{ group: 'Codex', label: 'Remaining requests', remainingCount: 0 }]), renderPicker('codex', [measured], true)]) {
      expect(markup).toContain('data-quota-state="unknown"');
      expect(markup).toContain('data-quota-diamond');
      expect(markup).not.toContain('data-quota-track');
      expect(markup).not.toContain('data-quota-arc');
      expect(markup).not.toContain('data-quota-lowest-percent');
      expect(markup).toContain('Codex 用量额度 · 余量未知');
    }
    const markup = renderPicker('codex', [measured]);
    expect(markup).toContain('data-quota-state="zero"');
    expect(markup).toContain('data-quota-lowest-percent="0"');
    expect(markup).toContain('data-quota-track');
    expect(markup).toContain('data-quota-diamond');
    expect(markup).not.toContain('data-quota-arc');
    expect(markup).toContain('Codex 用量额度 · 每周窗口剩余 0%');
  });

  it('distinguishes Antigravity usage groups and uses a generic minimum when there is no meaningful window name', () => {
    locale.current = 'en-US';
    const agy = renderPicker('agy', [
      { group: 'Claude and GPT models', label: 'Weekly Limit Remaining', remainingPercent: 50 },
      { group: 'Gemini Models', label: 'Weekly Limit Remaining', remainingPercent: 15 },
    ]);
    expect(agy).toContain('Antigravity (AGY) account usage quota · Gemini Models · Weekly window, 15% remaining');
    const codex = renderPicker('codex', [{ group: 'Codex', label: 'Primary', remainingPercent: 12.5 }]);
    expect(codex).toContain('Codex account usage quota · Lowest reported balance 12.5%');
  });
});
