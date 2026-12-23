import { describe, expect, it, vi } from 'vitest';
import type { invoke } from '@tauri-apps/api/core';
import { canEditShortcuts, canResetShortcuts, ShortcutSettingsStore } from './shortcutSettingsStore';
import type { ShortcutSettings } from './keyboardShortcuts';

function backend(initial: ShortcutSettings = { revision: '0', overrides: {} }) {
  let record = structuredClone(initial);
  let ordinal = 0;
  let readError: string | null = null;
  const transport = vi.fn(async (command: string, args?: { expectedRevision: string; overrides: ShortcutSettings['overrides'] }) => {
    if (command === 'get_keyboard_shortcut_settings') {
      if (readError) throw new Error(readError);
      return structuredClone(record);
    }
    if (command !== 'save_keyboard_shortcut_settings') throw new Error(command);
    const current = readError === 'KEYBOARD_SHORTCUT_SETTINGS_CORRUPT' ? 'corrupt' : record.revision;
    if (args?.expectedRevision !== current) throw new Error('KEYBOARD_SHORTCUT_SETTINGS_CHANGED');
    record = { revision: `saved-${++ordinal}`, overrides: structuredClone(args.overrides) };
    readError = null;
    return structuredClone(record);
  });
  const createWindow = () => new ShortcutSettingsStore(transport as unknown as typeof invoke);
  return { createWindow, transport, record: () => record, failRead: (code: string | null) => { readError = code; } };
}

describe('native shortcut settings store', () => {
  it('loads independently in multiple windows, detects stale revisions and converges after refresh', async () => {
    const native = backend();
    const first = native.createWindow(), second = native.createWindow();
    await Promise.all([first.refresh(), second.refresh()]);
    expect(await first.setBindings('newWindow', ['Meta+J'], '0')).toEqual({ saved: true });
    expect(first.getSnapshot().overrides).toEqual({ newWindow: ['Meta+J'] });
    expect(await second.setBindings('save', ['F8'], '0')).toEqual({ saved: false });
    expect(second.getSnapshot().saveError).toBe('KEYBOARD_SHORTCUT_SETTINGS_CHANGED');
    expect(second.getSnapshot().overrides).toEqual({ newWindow: ['Meta+J'] });
    expect(native.record().overrides).toEqual({ newWindow: ['Meta+J'] });
    const current = second.getSnapshot().record!.revision;
    expect(await second.setBindings('save', ['F8'], current)).toEqual({ saved: true });
    await first.refresh();
    expect(first.getSnapshot().overrides).toEqual({ newWindow: ['Meta+J'], save: ['F8'] });
    expect(second.getSnapshot().saveError).toBeNull();
  });

  it('validates against all effective defaults before writing, supports explicit disable/reset, and preserves future keys', async () => {
    const native = backend({ revision: '0', overrides: { futureAction: ['Meta+J'] } });
    const store = native.createWindow();
    await store.refresh();
    expect(await store.setBindings('newWindow', ['Meta+S'], '0')).toEqual({ saved: false, issue: { kind: 'conflict', action: 'save' } });
    expect(native.transport).toHaveBeenCalledTimes(1);
    expect(await store.setBindings('save', [], '0')).toEqual({ saved: true });
    expect(native.record().overrides).toEqual({ futureAction: ['Meta+J'], save: [] });
    expect(await store.resetAction('save', store.getSnapshot().record?.revision)).toEqual({ saved: true });
    expect(native.record().overrides).toEqual({ futureAction: ['Meta+J'] });
    expect(await store.resetAll(store.getSnapshot().record?.revision)).toEqual({ saved: true });
    expect(native.record().overrides).toEqual({});
  });

  it('uses safe defaults for invalid saved combinations and requires an explicit corrupt-file reset', async () => {
    const invalid = backend({ revision: 'bad-config', overrides: { save: ['N'] } });
    const store = invalid.createWindow();
    expect(await store.refresh()).toBe(false);
    expect(store.getSnapshot().valid).toBe(false);
    expect(store.getSnapshot().overrides).toEqual({});
    expect(canEditShortcuts(store.getSnapshot())).toBe(false);
    expect(canResetShortcuts(store.getSnapshot())).toBe(true);
    expect(await store.setBindings('save', ['F8'], 'bad-config')).toEqual({ saved: false });
    expect(await store.resetAll('bad-config')).toEqual({ saved: true });
    expect(store.getSnapshot().valid).toBe(true);

    const corrupt = backend();
    corrupt.failRead('KEYBOARD_SHORTCUT_SETTINGS_CORRUPT');
    const damaged = corrupt.createWindow();
    await damaged.refresh();
    expect(canEditShortcuts(damaged.getSnapshot())).toBe(false);
    expect(canResetShortcuts(damaged.getSnapshot())).toBe(true);
    expect(await damaged.resetAll('0')).toEqual({ saved: false, changed: true });
    expect(corrupt.transport).toHaveBeenCalledTimes(1);
    expect(await damaged.resetAll('corrupt')).toEqual({ saved: true });
    expect(corrupt.transport).toHaveBeenLastCalledWith('save_keyboard_shortcut_settings', { expectedRevision: 'corrupt', overrides: {} });
  });

  it('keeps verified bindings during an unavailable read but never sends a blind update', async () => {
    const native = backend({ revision: 'r1', overrides: { sendMessage: ['Meta+Enter'] } });
    const store = native.createWindow();
    await store.refresh();
    native.failRead('KEYBOARD_SHORTCUT_SETTINGS_READ_FAILED');
    await store.refresh();
    expect(store.getSnapshot().overrides).toEqual({ sendMessage: ['Meta+Enter'] });
    expect(canEditShortcuts(store.getSnapshot())).toBe(false);
    expect(canResetShortcuts(store.getSnapshot())).toBe(false);
    expect(await store.setBindings('save', ['F8'], 'r1')).toEqual({ saved: false });
    expect(native.transport).toHaveBeenCalledTimes(2);
    native.failRead(null);
    await store.refresh();
    expect(canEditShortcuts(store.getSnapshot())).toBe(true);
  });

  it('shares the startup read and ignores a delayed old refresh after a successful save', async () => {
    const native = backend();
    const store = native.createWindow();
    const first = store.refresh(), strictReplay = store.refresh();
    expect(first).toBe(strictReplay);
    await first;
    expect(native.transport).toHaveBeenCalledOnce();
    let complete!: (value: ShortcutSettings) => void;
    native.transport.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
    const stale = store.refresh();
    await Promise.resolve();
    expect(await store.setBindings('save', ['F8'], '0')).toEqual({ saved: true });
    complete({ revision: '0', overrides: {} });
    expect(await stale).toBe(false);
    expect(store.getSnapshot().record?.revision).toBe('saved-1');
    expect(store.getSnapshot().overrides).toEqual({ save: ['F8'] });
  });
});
