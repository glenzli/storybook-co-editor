import { describe, expect, it } from 'vitest';
import {
  canDispatchAppShortcut, DEFAULT_SHORTCUTS, isUnmodifiedDeleteKey, matchesShortcut, readShortcutSettings, shortcutActionForEvent,
  shortcutAria, shortcutBindings, shortcutFromEvent, shortcutAliasesLabel, shortcutKeycapSlots, shortcutLabel, shortcutSettingsValid,
  shortcutTitle, validateShortcutBindings, withShortcutBindings, type ShortcutDispatchContext, type ShortcutKeyEvent,
} from './keyboardShortcuts';

const key = (value: string, modifiers: Partial<ShortcutKeyEvent> = {}): ShortcutKeyEvent => ({
  key: value, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...modifiers,
});
const plainContext: ShortcutDispatchContext = { modal: false, editingText: false, composer: false, studio: false, control: false };

describe('keyboard shortcut bindings', () => {
  it('preserves exact Primary aliases, distinguishes save-as from save, and scopes Enter and arrows', () => {
    expect(shortcutSettingsValid({})).toBe(true);
    expect(shortcutActionForEvent({}, key('n', { metaKey: true }))).toBe('newWindow');
    expect(shortcutActionForEvent({}, key('o', { ctrlKey: true }))).toBe('openProject');
    expect(shortcutActionForEvent({}, key('s', { metaKey: true }))).toBe('save');
    expect(shortcutActionForEvent({}, key('S', { ctrlKey: true, shiftKey: true }))).toBe('saveAs');
    expect(shortcutActionForEvent({}, key('z', { metaKey: true, shiftKey: true }))).toBe('redo');
    expect(shortcutActionForEvent({}, key('n', { metaKey: true, ctrlKey: true }))).toBeUndefined();
    expect(shortcutActionForEvent({}, key('ArrowLeft'))).toBe('previousPage');
    expect(shortcutActionForEvent({}, key('ArrowDown'))).toBe('nextPage');
    expect(shortcutActionForEvent({}, key('ArrowDown', { metaKey: true }))).toBeUndefined();
    expect(matchesShortcut({}, 'sendMessage', key('Enter'))).toBe(true);
    expect(matchesShortcut({}, 'sendMessage', key('Enter', { metaKey: true }))).toBe(true);
    expect(matchesShortcut({}, 'sendMessage', key('Enter', { ctrlKey: true }))).toBe(true);
    expect(matchesShortcut({}, 'sendMessage', key('Enter', { shiftKey: true }))).toBe(false);
    expect(matchesShortcut({}, 'sendMessage', key('Enter', { altKey: true }))).toBe(false);
  });

  it('captures actual modifiers, normalizes shifted keys and ignores IME and modifier-only events', () => {
    expect(shortcutFromEvent(key('K', { metaKey: true, shiftKey: true }))).toBe('Meta+Shift+K');
    expect(shortcutFromEvent(key('k', { ctrlKey: true }))).toBe('Ctrl+K');
    expect(shortcutFromEvent(key('!', { code: 'Digit1', metaKey: true, shiftKey: true }))).toBe('Meta+Shift+1');
    expect(shortcutFromEvent(key('+', { code: 'Equal', ctrlKey: true, shiftKey: true }))).toBe('Ctrl+Shift+Equal');
    expect(shortcutFromEvent(key('Shift', { shiftKey: true }))).toBeUndefined();
    for (const event of [key('Enter', { isComposing: true }), key('Enter', { keyCode: 229 }),
      key('Process', { ctrlKey: true }), key('a', { getModifierState: value => value === 'AltGraph' }),
      key('Enter', { defaultPrevented: true })]) {
      expect(shortcutFromEvent(event)).toBeUndefined();
      expect(matchesShortcut({}, 'sendMessage', event)).toBe(false);
    }
  });

  it('dispatches the new workbench and canvas shortcuts from the catalog', () => {
    expect(shortcutActionForEvent({}, key(',', { metaKey: true }))).toBe('openSettings');
    expect(shortcutActionForEvent({}, key('/', { ctrlKey: true }))).toBe('openShortcuts');
    expect(shortcutActionForEvent({}, key('1', { ctrlKey: true }))).toBe('showEditor');
    expect(shortcutActionForEvent({}, key('2', { metaKey: true }))).toBe('showPrepress');
    expect(shortcutActionForEvent({}, key('Home'))).toBe('firstPage');
    expect(shortcutActionForEvent({}, key('End'))).toBe('lastPage');
    expect(shortcutActionForEvent({}, key('-', { metaKey: true }))).toBe('zoomOut');
    expect(shortcutActionForEvent({}, key('=', { metaKey: true }))).toBe('zoomIn');
    expect(shortcutActionForEvent({}, key('+', { code: 'NumpadAdd', ctrlKey: true }))).toBe('zoomIn');
    expect(shortcutActionForEvent({}, key('0', { ctrlKey: true }))).toBe('fitCanvas');
  });

  it('rejects cross-command and same-command alias collisions and honors unbound and reset', () => {
    expect(validateShortcutBindings({}, 'newWindow', ['Meta+S'])).toEqual({ kind: 'conflict', action: 'save' });
    expect(validateShortcutBindings({}, 'sendMessage', ['Primary+Enter', 'Meta+Enter'])).toEqual({ kind: 'conflict', action: 'sendMessage' });
    const unbound = withShortcutBindings({}, 'save', []);
    expect(shortcutActionForEvent(unbound, key('s', { ctrlKey: true }))).toBeUndefined();
    expect(validateShortcutBindings(unbound, 'newWindow', ['Meta+S'])).toBeUndefined();
    const changed = withShortcutBindings(unbound, 'newWindow', ['Meta+S']);
    expect(shortcutActionForEvent(changed, key('s', { metaKey: true }))).toBe('newWindow');
    expect(shortcutActionForEvent(changed, key('s', { ctrlKey: true }))).toBeUndefined();
    expect(validateShortcutBindings(changed, 'save', DEFAULT_SHORTCUTS.save)).toEqual({ kind: 'conflict', action: 'newWindow' });
    const reset = withShortcutBindings(changed, 'newWindow', DEFAULT_SHORTCUTS.newWindow);
    expect(reset).toEqual({ save: [] });
    expect(withShortcutBindings(reset, 'save', DEFAULT_SHORTCUTS.save)).toEqual({});
  });

  it('reserves native clipboard and editing/window keys and disallows bare typing commands', () => {
    for (const binding of ['Meta+V', 'Ctrl+Shift+V', 'Primary+C', 'Meta+Q', 'Meta+W', 'Meta+Shift+Z', 'Ctrl+Y', 'Tab', 'Escape']) {
      expect(validateShortcutBindings({}, 'newWindow', [binding])).toEqual({ kind: 'reserved' });
    }
    for (const binding of ['A', 'Shift+A', 'ArrowLeft', 'Enter']) {
      expect(validateShortcutBindings({}, 'save', [binding])).toEqual({ kind: 'invalid' });
    }
    expect(validateShortcutBindings({}, 'save', ['F8'])).toBeUndefined();
    expect(validateShortcutBindings({}, 'sendMessage', ['Shift+Enter'])).toEqual({ kind: 'reserved' });
    expect(validateShortcutBindings({}, 'sendMessage', ['Meta+Enter'])).toBeUndefined();
    expect(validateShortcutBindings({}, 'previousPage', ['PageUp'])).toBeUndefined();
  });

  it('renders conventional Mac glyph order and accessible expanded aliases, with no stale label for an unbound command', () => {
    expect(shortcutLabel('Primary+Shift+S', true)).toBe('⇧⌘S');
    expect(shortcutLabel('Meta+Ctrl+Alt+Shift+K', true)).toBe('⌃⌥⇧⌘K');
    expect(shortcutLabel('Ctrl+K', false)).toBe('Ctrl+K');
    expect(shortcutAliasesLabel('Primary+K', true)).toBe('⌘K / ⌃K');
    expect(shortcutAria({}, 'newWindow')).toBe('Meta+N Control+N');
    expect(shortcutAria({}, 'openShortcuts')).toBe('Meta+/ Control+/');
    expect(shortcutAria({ sendMessage: ['Ctrl+Enter'] }, 'sendMessage')).toBe('Control+Enter');
    expect(shortcutTitle('Save', { save: [] }, 'save')).toBe('Save');
    expect(shortcutAria({ save: [] }, 'save')).toBeUndefined();
  });

  it('keeps every modifier in the same visual slot and abbreviates only the keycap label', () => {
    expect(shortcutKeycapSlots('Primary+Shift+S', true)).toEqual([
      { slot: 'control', label: null }, { slot: 'option', label: null }, { slot: 'shift', label: '⇧' },
      { slot: 'command', label: '⌘' }, { slot: 'key', label: 'S' },
    ]);
    expect(shortcutKeycapSlots('Meta+Ctrl+Alt+Shift+F12', true).map(slot => slot.label)).toEqual(['⌃', '⌥', '⇧', '⌘', 'F12']);
    expect(shortcutKeycapSlots('Primary+Shift+PageDown', false)).toEqual([
      { slot: 'control', label: 'Ctrl' }, { slot: 'alt', label: null }, { slot: 'shift', label: 'Shift' },
      { slot: 'meta', label: null }, { slot: 'key', label: 'PgDn' },
    ]);
    expect(shortcutKeycapSlots('Meta+Alt+Home', false).map(slot => slot.label)).toEqual([null, 'Alt', null, 'Meta', 'Home']);
    expect(shortcutKeycapSlots('ArrowLeft', true).map(slot => slot.label)).toEqual([null, null, null, null, '←']);
    expect(shortcutKeycapSlots(undefined, true).map(slot => slot.label)).toEqual([null, null, null, null, null]);
    expect(shortcutLabel('Primary+Shift+PageDown', false)).toBe('Ctrl+Shift+PageDown');
  });

  it('validates known settings while preserving future action entries and rejecting malformed records', () => {
    const record = readShortcutSettings({ revision: 'r1', overrides: { save: ['F8'], futureAction: ['Meta+J'] } });
    expect(shortcutBindings(record.overrides, 'save')).toEqual(['F8']);
    expect(shortcutSettingsValid(record.overrides)).toBe(true);
    expect(withShortcutBindings(record.overrides, 'save', DEFAULT_SHORTCUTS.save)).toEqual({ futureAction: ['Meta+J'] });
    expect(shortcutSettingsValid({ save: ['N'] })).toBe(false);
    expect(shortcutSettingsValid({ save: ['Meta+N'] })).toBe(false);
    expect(() => readShortcutSettings({ revision: 'r', overrides: { save: ['F8', 'F9', 'F10', 'F11'] } })).toThrow('KEYBOARD_SHORTCUT_SETTINGS_INVALID');
    expect(() => readShortcutSettings({ revision: 'r', overrides: { save: 'F8' } })).toThrow('KEYBOARD_SHORTCUT_SETTINGS_INVALID');
  });

  it('keeps existing custom chords when a new default would collide', () => {
    const overrides = { save: ['Meta+1'], previousPage: ['Home'], focusConversation: ['Ctrl+0'], nextPage: [] };
    expect(shortcutSettingsValid(overrides)).toBe(true);
    for (const action of ['showEditor', 'firstPage', 'fitCanvas', 'nextPage'] as const) expect(shortcutBindings(overrides, action)).toEqual([]);
    expect(shortcutActionForEvent(overrides, key('1', { metaKey: true }))).toBe('save');
    expect(shortcutActionForEvent(overrides, key('Home'))).toBe('previousPage');
    expect(shortcutActionForEvent(overrides, key('0', { ctrlKey: true }))).toBe('focusConversation');
    const restored = withShortcutBindings(overrides, 'save', DEFAULT_SHORTCUTS.save);
    expect(shortcutActionForEvent(restored, key('1', { metaKey: true }))).toBe('showEditor');
    expect(validateShortcutBindings(restored, 'save', ['Meta+1'])).toEqual({ kind: 'conflict', action: 'showEditor' });
  });
});

describe('application shortcut contexts', () => {
  it('matches either delete key without treating a modified or composed keystroke as a deletion', () => {
    expect(isUnmodifiedDeleteKey(key('Backspace'))).toBe(true);
    expect(isUnmodifiedDeleteKey(key('Delete'))).toBe(true);
    expect(isUnmodifiedDeleteKey(key('Backspace', { metaKey: true }))).toBe(false);
    expect(isUnmodifiedDeleteKey(key('Delete', { shiftKey: true }))).toBe(false);
    expect(isUnmodifiedDeleteKey(key('Backspace', { isComposing: true }))).toBe(false);
    expect(isUnmodifiedDeleteKey(key('Backspace', { defaultPrevented: true }))).toBe(false);
  });

  it('keeps modal, composition, text editing and sidebar navigation separate from application commands', () => {
    const text = { ...plainContext, editingText: true };
    const composer = { ...text, composer: true, studio: true };
    expect(canDispatchAppShortcut('save', text, key('s', { metaKey: true }))).toBe(false);
    expect(canDispatchAppShortcut('save', composer, key('s', { metaKey: true }))).toBe(true);
    expect(canDispatchAppShortcut('saveAs', composer, key('S', { metaKey: true, shiftKey: true }))).toBe(true);
    expect(canDispatchAppShortcut('focusConversation', text, key('k', { metaKey: true }))).toBe(true);
    expect(canDispatchAppShortcut('focusConversation', text, key('k', { altKey: true }))).toBe(false);
    expect(canDispatchAppShortcut('undo', text, key('z', { metaKey: true }))).toBe(false);
    expect(canDispatchAppShortcut('nextPage', composer, key('ArrowDown'))).toBe(false);
    expect(canDispatchAppShortcut('previousPage', { ...plainContext, control: true }, key('ArrowUp'))).toBe(false);
    expect(canDispatchAppShortcut('firstPage', { ...plainContext, control: true }, key('Home'))).toBe(false);
    expect(canDispatchAppShortcut('lastPage', text, key('End'))).toBe(false);
    expect(canDispatchAppShortcut('fitCanvas', text, key('0', { metaKey: true }))).toBe(false);
    expect(canDispatchAppShortcut('showPrepress', composer, key('2', { metaKey: true }))).toBe(false);
    expect(canDispatchAppShortcut('openShortcuts', { ...plainContext, modal: true }, key('/', { metaKey: true }))).toBe(false);
    expect(canDispatchAppShortcut('nextPage', plainContext, key('ArrowDown'))).toBe(true);
    expect(canDispatchAppShortcut('newWindow', { ...plainContext, modal: true }, key('n', { metaKey: true }))).toBe(false);
    expect(canDispatchAppShortcut('sendMessage', plainContext, key('Enter'))).toBe(false);
    expect(canDispatchAppShortcut('openProject', plainContext, key('o', { metaKey: true, keyCode: 229 }))).toBe(false);
  });
});
