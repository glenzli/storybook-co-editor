import { createWorkspaceAssets } from '../../project/instance';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { zhCN } from '../../i18n/locales/zh-CN';
import type { StudioTarget } from '../../storyboard/contract';
import { StudioClarification } from './StudioClarification';
import { StudioHistory, StudioRecentResult } from './StudioPanels';
import type { StudioTurn } from './useStudioChat';

vi.mock('../../i18n', () => ({ localizeAppError: String }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({
  t: (key: string, values: Record<string, string> = {}) => {
    const [namespace, name] = key.split('.');
    const translations = namespace === 'studio' ? zhCN.studio : zhCN.common;
    const text = (translations as Record<string, unknown>)[name];
    return typeof text === 'string' ? text.replace(/{{\s*(\w+)\s*}}/g, (_, value: string) => values[value] ?? '') : key;
  },
}) }));

const page: StudioTarget = { kind: 'page', id: 'page-2' };
const character: StudioTarget = { kind: 'character', id: 'sun' };
const turn: StudioTurn = {
  id: 'question', startedAt: 0, status: 'clarify', pageId: page.id, language: 'zh-CN',
  intent: { message: '把孙悟空的衣服改成红色。' }, reply: '这个请求可能会影响多个不同的对象，请详细解释您的选择。',
  targetChoices: [page, character],
};
const targetLabel = (target: StudioTarget) => target.kind === 'page' ? '第 2 页' : target.kind === 'character' ? '孙悟空' : undefined;

function renderPopup(question: StudioTurn, visible = true) {
  return renderToStaticMarkup(<StudioClarification id="popup" turn={question} targetLabel={targetLabel} visible={visible}
    canRespond focusRequest={0} choose={vi.fn()} dismiss={vi.fn()} />);
}

const controls = {
  canRespond: true, canAnswerClarification: true, retry: vi.fn(), targetLabel, open: vi.fn(),
  latestClarificationId: turn.id, clarificationOpen: true, clarificationId: 'popup', reopenClarification: vi.fn(), language: turn.language,
};

describe('Studio clarification popup', () => {
  it('shows just the structured question and option labels with their actual answers', () => {
    const markup = renderPopup({ ...turn, clarification: { question: '修改的是哪个对象？', options: [
      { kind: 'answer', label: '修改插画', answer: '请修改第 2 页插画。', target: null },
      { kind: 'target', label: '修改角色卡', answer: '请修改孙悟空角色卡。', target: character },
    ] } });
    expect(markup).toContain('role="dialog"');
    expect(markup).toContain('aria-modal="false"');
    expect(markup).toContain('修改的是哪个对象？');
    expect(markup).toContain('aria-description="请修改第 2 页插画。"');
    expect(markup).toContain('data-studio-clarification-option="answer/0"');
    expect(markup).toContain('data-studio-clarification-option="target/1"');
    expect(markup).not.toContain(turn.reply);
    expect(markup).toContain('自行输入');
  });

  it('distinguishes legacy page and character targets without adding separate editing modes', () => {
    const markup = renderPopup(turn);
    expect(markup).toContain('data-studio-clarification-option="page/page-2"');
    expect(markup).toContain('第 2 页');
    expect(markup).toContain('data-studio-clarification-option="character/sun"');
    expect(markup).toContain('孙悟空');
  });

  it('keeps an open-ended clarification answerable and removes the popup from the document while closed', () => {
    const question = { ...turn, clarification: { question: '需要什么颜色？', options: [] } };
    const markup = renderPopup(question);
    expect(markup).toContain('aria-label="补充说明"');
    expect(markup).toContain('aria-label="发送回答"');
    expect(markup).not.toContain('data-studio-clarification-option=');
    expect(renderPopup(question, false)).toBe('');
    expect(renderPopup({ ...turn, reply: undefined })).toBe('');
  });

  it('keeps the model reply visible alongside a factual candidate status', () => {
    const description = '已设计一张设定图，采用铜版画的细密线条。';
    const candidate = { ...turn, id: 'candidate', status: 'replied' as const, reply: description, styleDesign: {} };
    const markup = renderToStaticMarkup(<StudioRecentResult {...controls} turn={candidate} />);
    expect(markup).toContain(description);
    expect(markup).toContain(zhCN.studio.styleDesignReady);
  });

  it('leaves one compact current-question link in history and recent results and marks older answers', () => {
    const answered = { ...turn, id: 'previous', clarificationAnswered: true, reply: '上一次确认问题' };
    const history = renderToStaticMarkup(<StudioHistory assets={createWorkspaceAssets('http://127.0.0.1:18646', 'book')} {...controls} turns={[answered, turn]} phase={null}
      action={() => undefined} attachmentNames={{}} reuseAttachment={vi.fn()} />);
    expect(history.match(/data-studio-clarification-reopen/g)).toHaveLength(1);
    expect(history).toContain('已回答');
    expect(history).toContain('上一次确认问题');
    expect(history).not.toContain(turn.reply);
    expect(history).not.toContain('data-studio-clarification-option=');
    const recent = renderToStaticMarkup(<StudioRecentResult {...controls} turn={turn} />);
    expect(recent).toContain('需要确认');
    expect(recent).not.toContain(turn.reply);
  });
});
