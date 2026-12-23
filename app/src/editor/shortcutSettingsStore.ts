import { invoke } from '@tauri-apps/api/core';
import { sameProjectValue } from '../project/history';
import {
  DEFAULT_SHORTCUTS, readShortcutSettings, shortcutSettingsValid, validateShortcutBindings, withShortcutBindings,
  type ShortcutAction, type ShortcutIssue, type ShortcutOverrides, type ShortcutSettings,
} from './keyboardShortcuts';

const INVALID = 'KEYBOARD_SHORTCUT_SETTINGS_INVALID';
const CHANGED = 'KEYBOARD_SHORTCUT_SETTINGS_CHANGED';
const CORRUPT = 'KEYBOARD_SHORTCUT_SETTINGS_CORRUPT';
const emptyOverrides: ShortcutOverrides = {};
const errorCode = (error: unknown) => error instanceof Error ? error.message : String(error);
const hasCode = (error: string | null, code: string) => error?.split('|', 1)[0] === code;

export interface ShortcutStoreState {
  record: ShortcutSettings | null;
  overrides: ShortcutOverrides;
  valid: boolean;
  loading: boolean;
  saving: boolean;
  readError: string | null;
  saveError: string | null;
}

export interface ShortcutMutationResult {
  saved: boolean;
  issue?: ShortcutIssue;
  changed?: boolean;
}

const initialState: ShortcutStoreState = {
  record: null, overrides: emptyOverrides, valid: true, loading: true, saving: false, readError: null, saveError: null,
};

export function canEditShortcuts(state: ShortcutStoreState) {
  return Boolean(state.record && state.valid && !state.readError && !state.saving);
}

export function canResetShortcuts(state: ShortcutStoreState) {
  return !state.saving && (Boolean(state.record && !state.readError) || hasCode(state.readError, CORRUPT));
}

/** One store per window. Native revision comparison protects other windows. */
export class ShortcutSettingsStore {
  private state = initialState;
  private listeners = new Set<() => void>();
  private reading: Promise<boolean> | null = null;
  private generation = 0;

  constructor(private transport: typeof invoke = invoke) {}

  getSnapshot = () => this.state;
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };

  private publish(patch: Partial<ShortcutStoreState>) {
    const next = { ...this.state, ...patch };
    if (sameProjectValue(this.state, next)) return;
    this.state = next;
    for (const listener of this.listeners) listener();
  }

  private install(value: unknown) {
    const record = readShortcutSettings(value);
    const valid = shortcutSettingsValid(record.overrides);
    this.publish({ record, valid, overrides: valid ? record.overrides : emptyOverrides, readError: null, loading: false });
    return valid;
  }

  refresh(): Promise<boolean> {
    if (this.state.saving) return Promise.resolve(false);
    if (this.reading) return this.reading;
    const generation = ++this.generation;
    if (!this.state.record) this.publish({ loading: true });
    const reading = Promise.resolve().then(async () => {
      try {
        const value = await this.transport<unknown>('get_keyboard_shortcut_settings');
        return generation === this.generation && this.install(value);
      } catch (error) {
        if (generation === this.generation) {
          const reason = errorCode(error);
          // Keep a previously verified configuration on temporary read failure.
          // Corruption and malformed records have no safe current overrides.
          const unusable = hasCode(reason, CORRUPT) || hasCode(reason, INVALID);
          this.publish({ loading: false, readError: reason, ...(unusable && { record: null, overrides: emptyOverrides, valid: true }) });
        }
        return false;
      } finally {
        if (this.reading === reading) this.reading = null;
      }
    });
    this.reading = reading;
    return reading;
  }

  async setBindings(action: ShortcutAction, bindings: readonly string[], revision: string | undefined): Promise<ShortcutMutationResult> {
    const record = this.state.record;
    if (!canEditShortcuts(this.state) || !record) return { saved: false };
    if (revision !== record.revision) return { saved: false, changed: true };
    const issue = validateShortcutBindings(record.overrides, action, bindings);
    if (issue) return { saved: false, issue };
    const overrides = withShortcutBindings(record.overrides, action, bindings);
    if (sameProjectValue(overrides, record.overrides)) return { saved: true };
    return { saved: await this.persist(record.revision, overrides) };
  }

  resetAction(action: ShortcutAction, revision: string | undefined) {
    return this.setBindings(action, DEFAULT_SHORTCUTS[action], revision);
  }

  async resetAll(revision: string | undefined): Promise<ShortcutMutationResult> {
    if (!canResetShortcuts(this.state)) return { saved: false };
    const expected = hasCode(this.state.readError, CORRUPT) ? 'corrupt' : this.state.record?.revision;
    if (!expected || revision !== expected) return { saved: false, changed: true };
    if (expected !== 'corrupt' && !Object.keys(this.state.record?.overrides ?? {}).length) return { saved: true };
    return { saved: await this.persist(expected, {}) };
  }

  private async persist(expectedRevision: string, overrides: ShortcutOverrides) {
    this.generation += 1;
    this.reading = null;
    this.publish({ saving: true, saveError: null });
    let changed = false;
    try {
      const value = await this.transport<unknown>('save_keyboard_shortcut_settings', { expectedRevision, overrides });
      if (!this.install(value)) {
        this.publish({ saveError: INVALID });
        return false;
      }
      return true;
    } catch (error) {
      const reason = errorCode(error);
      changed = hasCode(reason, CHANGED);
      this.publish({ saveError: reason });
      return false;
    } finally {
      this.publish({ saving: false });
      if (changed) await this.refresh();
    }
  }
}
