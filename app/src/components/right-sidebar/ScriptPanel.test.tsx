import { createInstance } from 'i18next';
import { I18nextProvider } from 'react-i18next';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { enUS } from '../../i18n/locales/en-US';
import { zhCN } from '../../i18n/locales/zh-CN';
import { createProjectLanguage } from '../../project/languages';
import type { ProjectState } from '../../project/model';
import { ScriptPanel, type ScriptDraftRequest } from './ScriptPanel';

const script = '[Cover]\nBook\n[1]\nFirst';

function book(language: string, value = script, images = ['cover.png', 'first.png']): ProjectState {
  return { project_name: 'Book', last_modified: 'rev', canvas_width: 512, canvas_height: 512,
    visible_images: images, trashed_images: [], default_language: language,
    languages: { [language]: createProjectLanguage(language, value) } };
}

async function markupFor(project: ProjectState, language: string, value: string, request?: ScriptDraftRequest) {
  const i18n = createInstance();
  await i18n.init({ lng: language, resources: { 'en-US': { translation: enUS }, 'zh-CN': { translation: zhCN } } });
  const apply = vi.fn();
  const markup = renderToStaticMarkup(<I18nextProvider i18n={i18n}>
    <ScriptPanel project={project} value={value} request={request} contentLanguage={language} apply={apply}
      onCursorChange={vi.fn()} onSwitchLanguage={vi.fn()} />
  </I18nextProvider>);
  expect(apply).not.toHaveBeenCalled();
  return markup;
}

describe('script page adjustment toolbar', () => {
  it.each([
    { language: 'en-US', label: enUS.rightSidebar.scriptShiftPages, start: enUS.rightSidebar.scriptShiftStart },
    { language: 'zh-CN', label: zhCN.rightSidebar.scriptShiftPages, start: zhCN.rightSidebar.scriptShiftStart },
  ])('starts collapsed above the script in $language', async ({ language, label, start }) => {
    const markup = await markupFor(book(language), language, script);
    expect(markup).toContain('aria-expanded="false"');
    expect(markup).toContain(label);
    expect(markup.indexOf(label)).toBeLessThan(markup.indexOf('<textarea'));
    expect(markup).not.toContain(start);
    expect(markup).toMatch(/data-apply-script="true" disabled=""/);
  });

  it('offers a repair for missing thumbnail pages from the recorded script', async () => {
    const value = script + '\n[2]\nSecond';
    const markup = await markupFor(book('en-US', value, ['cover.png', 'first.png']), 'en-US', value);
    expect(markup).toContain('data-apply-script');
    expect(markup).not.toMatch(/data-apply-script="true" disabled=""/);
    expect(markup).toContain('Update pages from script');
    expect(markup).toContain('Adds 1 page');
  });

  it('presents the imported tagged draft with its secondary caption slots through the same Apply action', async () => {
    const tagged = script + '\n[1.2]\nSecond caption\n[1.3]\nThird caption\n[2]\nAnother page';
    const markup = await markupFor(book('en-US'), 'en-US', script, { id: 1, text: tagged, language: 'en-US' });
    expect(markup).toContain('data-script-draft');
    expect(markup).toContain('[1.2]\nSecond caption\n[1.3]\nThird caption');
    expect(markup).toContain('Apply script');
    expect(markup).not.toMatch(/data-apply-script="true" disabled=""/);
  });

  it('blocks a misnumbered draft and points to the first missing page and its line', async () => {
    const markup = await markupFor(book('en-US'), 'en-US', script,
      { id: 1, text: '[Cover]\nBook\n[3]\nMissing earlier pages', language: 'en-US' });
    expect(markup).toMatch(/data-apply-script="true" disabled=""/);
    expect(markup).toContain('data-script-page-issue="missing-page"');
    expect(markup).toContain('Add [1]');
    expect(markup).toContain('Line 3');
    expect(markup).toContain('<code class="rounded bg-destructive/10 px-1">[3]</code>');
  });

  it('offers the translated script directly when its title text blocks removing the title page', async () => {
    const withTitle = '[Cover]\nBook\n[Title]\nTitle\n[1]\nFirst';
    const project = book('en-US', withTitle, ['cover.png', 'title.png', 'first.png']);
    project.languages!['zh-CN'] = createProjectLanguage('zh-CN', '[封面]\n书名\n[扉页]\n译文\n[1]\n第一章');
    const markup = await markupFor(project, 'en-US', withTitle, { id: 1, text: script, language: 'en-US' });
    expect(markup).toContain('data-script-page-issue="translated-title-content"');
    expect(markup).toContain('data-script-review-edition="zh-CN"');
    expect(markup).toContain('Open zh-CN script');
  });
});
