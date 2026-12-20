import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { TextReadabilityControls } from './TextReadabilityControls';
import { effectsFromLegacyMode, effectsFromMode } from '../../text-design/effects';
import type { TextEffects, TextReadabilityMode } from '../../project/model';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('../../i18n', () => ({ default: { t: (key: string) => key } }));

const render = (effects?: TextEffects, textColor = '#000000', mode: TextReadabilityMode = 'wash') => renderToStaticMarkup(
  <TextReadabilityControls effects={effects} textColor={textColor} mode={mode} strength={55}
    pageSpecific onEffectsChange={vi.fn()} onModeChange={vi.fn()} onStrengthChange={vi.fn()} />,
);

describe('painted wash controls', () => {
  it('offers zero strength in one primary control and retains old advanced options', () => {
    for (const effects of [undefined, effectsFromLegacyMode('wash', 0)]) {
      const markup = render(effects);
      expect(markup.match(/data-inspector-field="readability-strength"/g)).toHaveLength(1);
      expect(markup).toMatch(/data-inspector-field="readability-strength"[^>]*min="0"/);
      expect(markup).toContain('data-backdrop-style="legacy"');
      expect(markup).toMatch(/data-readability-mode="wash"[^>]*aria-pressed="true"/);
      expect(markup).toMatch(/type="color"[^>]*value="#ffffff"/);
      expect(markup).toMatch(/aria-label="textDesign.feather"[^>]*value="80"/);
      expect(markup).toContain('textDesign.resetEdges');
    }
    expect(render(undefined, '#ffffff')).toMatch(/type="color"[^>]*value="#12202e"/);
  });
  it('shows saved low strength, edge softness and custom tint without resetting them', () => {
    const markup = render({ ...effectsFromLegacyMode('wash', 5), feather: 55, color: '#f4e2d0' });
    expect(markup).toMatch(/aria-label="rightSidebar.readabilityStrength"[^>]*value="5"/);
    expect(markup).toMatch(/aria-label="textDesign.feather"[^>]*value="55"/);
    expect(markup).toMatch(/type="color"[^>]*value="#f4e2d0"/);
  });
});

describe('soft backdrop controls', () => {
  it('shows transitional softness and a palette resample action with natural fallback colors', () => {
    const markup = render(effectsFromMode('wash', 55));
    expect(markup).toContain('data-backdrop-style="soft"');
    expect(markup).toContain('data-natural-backdrop-resample');
    expect(markup).toMatch(/type="color"[^>]*value="#f9f3e9"/);
    expect(markup).toMatch(/aria-label="textDesign.softFeather"[^>]*value="80"/);
    expect(markup).not.toContain('textDesign.roughness');
    expect(markup).not.toContain('textDesign.resetEdges');
    expect(markup).not.toContain('textDesign.newWash');
    const detailsTag = markup.match(/<details\b[^>]*>/)?.[0];
    expect(detailsTag).toContain('data-readability-advanced');
    expect(detailsTag).not.toMatch(/\bopen=/);
    expect(render(effectsFromMode('wash', 55), '#ffffff')).toMatch(/type="color"[^>]*value="#302820"/);
  });
  it('keeps the stored tint, transition softness and strength in the controls', () => {
    const markup = render({ ...effectsFromMode('wash', 17), color: '#735741', feather: 37 });
    expect(markup).toMatch(/type="color"[^>]*value="#735741"/);
    expect(markup).toMatch(/aria-label="textDesign.softFeather"[^>]*value="37"/);
    expect(markup).toMatch(/aria-label="rightSidebar.readabilityStrength"[^>]*value="17"/);
  });
  it('keeps combined effects in advanced controls and shows no primary strength for none', () => {
    const none = render(effectsFromMode('none', 55), '#000000', 'none');
    expect(none).not.toContain('data-inspector-field="readability-strength"');
    const outline = render(effectsFromMode('outline', 48), '#000000', 'outline');
    expect(outline).toMatch(/data-readability-mode="outline"[^>]*aria-pressed="true"/);
    expect(outline).toContain('data-inspector-field="readability-strength"');
    expect(outline).not.toContain('data-inspector-field="readability-outline"');
    const combined = render({ ...effectsFromMode('wash', 40), outline: 15, halo: 20 });
    expect(combined).toContain('data-inspector-field="readability-outline"');
    expect(combined).toContain('data-inspector-field="readability-halo"');
    expect(combined.match(/data-inspector-field="readability-strength"/g)).toHaveLength(1);
  });
});
