import { createInstance } from 'i18next';
import { I18nextProvider } from 'react-i18next';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { enUS } from '../../i18n/locales/en-US';
import { zhCN } from '../../i18n/locales/zh-CN';
import { ScriptPanel } from './ScriptPanel';

describe('script page adjustment toolbar', () => {
  it.each([
    { language: 'en-US', label: enUS.rightSidebar.scriptShiftPages, start: enUS.rightSidebar.scriptShiftStart },
    { language: 'zh-CN', label: zhCN.rightSidebar.scriptShiftPages, start: zhCN.rightSidebar.scriptShiftStart },
  ])('starts collapsed above the script in $language', async ({ language, label, start }) => {
    const i18n = createInstance();
    await i18n.init({ lng: language, resources: { 'en-US': { translation: enUS }, 'zh-CN': { translation: zhCN } } });
    const commit = vi.fn();
    const markup = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <ScriptPanel value={'[Cover]\nBook\n[1]\nFirst'} contentLanguage={language} onChange={commit} onCursorChange={vi.fn()} />
      </I18nextProvider>,
    );
    expect(markup).toContain('aria-expanded="false"');
    expect(markup).toContain(label);
    expect(markup.indexOf(label)).toBeLessThan(markup.indexOf('<textarea'));
    expect(markup).not.toContain(start);
    expect(commit).not.toHaveBeenCalled();
  });
});
