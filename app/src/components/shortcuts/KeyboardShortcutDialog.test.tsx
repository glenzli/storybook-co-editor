import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { enUS } from '../../i18n/locales/en-US';
import { ShortcutSettingsStore, type ShortcutStoreState } from '../../editor/shortcutSettingsStore';
import { shortcutKeycapSlots, type ShortcutOverrides } from '../../editor/keyboardShortcuts';
import { KeyboardShortcutSettings } from './KeyboardShortcutSettings';
import { EditorHeader } from '../EditorHeader';

const selected = vi.hoisted(() => ({ overrides: {} as ShortcutOverrides }));
vi.mock('./KeyboardShortcutProvider', () => ({
  useKeyboardShortcuts: () => ({ overrides: selected.overrides }),
}));
vi.mock('../../i18n', () => ({ localizeAppError: String }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({
  t: (key: string, values: Record<string, unknown> = {}) => {
    let value: unknown = enUS;
    for (const part of key.split('.')) value = (value as Record<string, unknown>)?.[part];
    return typeof value === 'string' ? value.replace(/{{(\w+)}}/g, (_, name: string) => String(values[name] ?? '')) : key;
  },
}) }));

describe('shortcut settings and action labels', () => {
  it('renders the searchable command groups, custom and unassigned bindings, defaults and recovery controls', () => {
    const overrides = { sendMessage: ['Meta+Enter'], previousPage: [] };
    const state: ShortcutStoreState = {
      record: { revision: 'r1', overrides }, overrides, valid: true, loading: false, saving: false, readError: null, saveError: null,
    };
    const store = new ShortcutSettingsStore();
    const markup = renderToStaticMarkup(<KeyboardShortcutSettings state={state} store={store} />);
    expect(markup).toContain('data-keyboard-shortcuts-settings');
    expect(markup).toContain('aria-label="Search commands or keys"');
    expect(markup.match(/data-shortcut-command=/g)).toHaveLength(19);
    for (const group of ['File', 'Edit', 'Workspace', 'Page navigation', 'Canvas', 'Conversation']) expect(markup).toContain(`aria-label="${group}"`);
    expect(markup).toContain('data-shortcut-binding="Meta+Enter"');
    expect(markup).toContain('Unassigned');
    expect(markup.match(/data-shortcut-default=/g)).toHaveLength(2);
    expect(markup).toContain('data-shortcut-reset-all');
    const corrupted = renderToStaticMarkup(<KeyboardShortcutSettings state={{ ...state, record: null, overrides: {},
      readError: 'KEYBOARD_SHORTCUT_SETTINGS_CORRUPT' }} store={store} />);
    expect(corrupted).toContain('data-shortcut-error');
    expect(corrupted.match(/<button[^>]*data-shortcut-reset-all[^>]*>/)?.[0]).not.toMatch(/\sdisabled(?:=|\s|>)/);
  });

  it('renders each complete chord in a five-slot grid with the main key in the same position', () => {
    const overrides = { previousPage: [], nextPage: ['ArrowRight', 'PageDown'] };
    const state: ShortcutStoreState = {
      record: { revision: 'r1', overrides }, overrides, valid: true, loading: false, saving: false, readError: null, saveError: null,
    };
    const markup = renderToStaticMarkup(<KeyboardShortcutSettings state={state} store={new ShortcutSettingsStore()} />);
    const chords = Array.from(markup.matchAll(/<button[^>]*data-shortcut-binding="([^"]*)"[^>]*>[\s\S]*?<\/button>/g));
    expect(chords).toHaveLength(22);
    for (const [button, binding] of chords) {
      const slots = Array.from(button.matchAll(/data-shortcut-key-slot="([^"]+)" data-shortcut-key-occupied="([^"]+)"/g));
      const expected = shortcutKeycapSlots(binding || undefined);
      expect(slots.map(slot => [slot[1], slot[2]])).toEqual(expected.map(slot => [slot.slot, String(slot.label !== null)]));
      expect(button).toContain('aria-hidden="true"');
      expect(slots[4][1]).toBe('key');
    }
    const pageDown = chords.find(chord => chord[1] === 'PageDown')?.[0];
    expect(pageDown).toContain('PgDn');
    expect(pageDown).toContain('PageDown');
    expect(markup.match(/data-shortcut-binding-line=/g)).toHaveLength(22);
  });

  it('uses the effective shortcut configuration for real editor toolbar titles and aria-keyshortcuts', () => {
    selected.overrides = { newWindow: ['Ctrl+J'], openProject: [], save: ['F8'], saveAs: ['Meta+J'], showPrepress: ['F9'] };
    const action = vi.fn();
    const markup = renderToStaticMarkup(<EditorHeader projectState={null} isDirty currentProjectPath={null}
      activeTab="edit" setActiveTab={action} undo={action} redo={action} canUndo canRedo
      saveProject={action} saveProjectAs={action} closeProject={action} openProject={action} openNewWindow={action}
      exportElectronicPdf={action} exportWebPublication={action} openImagePublication={action} isPublicationExportBusy={false}
      markPublications={false} openWatermarkSettings={action} openWatermarkVerification={action}
      openPublicationMetadata={action} hasPublicationMetadata={false} openProjectConfiguration={action}
      openAppSettings={action} />);
    const newWindow = markup.match(/<button[^>]*data-storybook-new-window[^>]*>/)?.[0];
    const open = markup.match(/<button[^>]*data-storybook-open-project[^>]*>/)?.[0];
    expect(newWindow).toContain('aria-keyshortcuts="Control+J"');
    expect(newWindow).not.toContain('Meta+N');
    expect(open).not.toContain('aria-keyshortcuts');
    expect(markup).toContain('aria-keyshortcuts="F8"');
    expect(markup).toContain('aria-keyshortcuts="Meta+J"');
    expect(markup).toContain('aria-keyshortcuts="F9"');
    expect(markup).toContain('aria-keyshortcuts="Meta+, Control+,"');
    expect(markup).not.toContain('Meta+Shift+S');
  });
});
