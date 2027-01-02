import { isProjectRecord, sameProjectValue } from '../project/history';

const PAGE_SHORTCUT_ACTIONS = ['previousPage', 'nextPage', 'firstPage', 'lastPage'] as const;

export const SHORTCUT_GROUPS = [
  { id: 'file', actions: ['newWindow', 'openProject', 'save', 'saveAs'] },
  { id: 'edit', actions: ['undo', 'redo'] },
  { id: 'workspace', actions: ['showEditor', 'showPrepress', 'openSettings', 'openShortcuts'] },
  { id: 'page', actions: PAGE_SHORTCUT_ACTIONS },
  { id: 'canvas', actions: ['zoomIn', 'zoomOut', 'fitCanvas'] },
  { id: 'conversation', actions: ['focusConversation', 'sendMessage'] },
] as const;

export type ShortcutAction = typeof SHORTCUT_GROUPS[number]['actions'][number];
export const SHORTCUT_ACTIONS: readonly ShortcutAction[] = SHORTCUT_GROUPS.flatMap(group => group.actions);
export type ShortcutOverrides = Record<string, string[]>;
export interface ShortcutSettings { revision: string; overrides: ShortcutOverrides }

export const DEFAULT_SHORTCUTS: Record<ShortcutAction, readonly string[]> = {
  newWindow: ['Primary+N'], openProject: ['Primary+O'], save: ['Primary+S'], saveAs: ['Primary+Shift+S'],
  undo: ['Primary+Z'], redo: ['Primary+Shift+Z'],
  showEditor: ['Primary+1'], showPrepress: ['Primary+2'], openSettings: ['Primary+Comma'], openShortcuts: ['Primary+Slash'],
  previousPage: ['ArrowLeft', 'ArrowUp'], nextPage: ['ArrowRight', 'ArrowDown'], firstPage: ['Home'], lastPage: ['End'],
  zoomIn: ['Primary+Equal', 'Primary+Shift+Equal'], zoomOut: ['Primary+Minus'], fitCanvas: ['Primary+0'],
  focusConversation: ['Primary+K'], sendMessage: ['Enter', 'Primary+Enter'],
};
export const MAX_SHORTCUT_BINDINGS = 3;
export const DEFAULT_SHORTCUT_SETTINGS: ShortcutSettings = { revision: '0', overrides: {} };

// Defaults introduced after 1.13.0 can overlap a shortcut already customized by the user.
const DEFAULTS_YIELDING_TO_OVERRIDES = new Set<ShortcutAction>([
  'showEditor', 'showPrepress', 'openSettings', 'openShortcuts', 'firstPage', 'lastPage', 'zoomIn', 'zoomOut', 'fitCanvas',
]);

const MODIFIERS = ['Primary', 'Meta', 'Ctrl', 'Alt', 'Shift'] as const;
type Modifier = typeof MODIFIERS[number];
const ARROWS = ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'] as const;
const NAVIGATION_KEYS = [...ARROWS, 'Home', 'End', 'PageUp', 'PageDown'];
const PUNCTUATION: Record<string, string> = {
  ',': 'Comma', '.': 'Period', '/': 'Slash', ';': 'Semicolon', "'": 'Quote', '[': 'BracketLeft', ']': 'BracketRight',
  '-': 'Minus', '=': 'Equal', '\\': 'Backslash', '`': 'Backquote',
};
const PUNCTUATION_KEYS = Object.values(PUNCTUATION);
const PUNCTUATION_SYMBOLS = Object.fromEntries(Object.entries(PUNCTUATION).map(([symbol, key]) => [key, symbol]));
const NAMED_KEYS = [...NAVIGATION_KEYS, 'Enter', 'Space', 'Backspace', 'Delete', 'Tab', 'Escape', 'Insert', ...PUNCTUATION_KEYS];
const isFunctionKey = (key: string) => /^F(?:[1-9]|1[0-2])$/.test(key);
const isKey = (key: string) => /^[A-Z0-9]$/.test(key) || isFunctionKey(key) || NAMED_KEYS.includes(key);

interface ParsedShortcut { modifiers: Modifier[]; key: string }

function parseShortcut(binding: string): ParsedShortcut | undefined {
  const pieces = binding.split('+');
  const key = pieces.pop()!;
  if (!isKey(key) || pieces.some(piece => !MODIFIERS.includes(piece as Modifier))
    || new Set(pieces).size !== pieces.length || pieces.includes('Primary') && pieces.some(piece => piece === 'Meta' || piece === 'Ctrl')) return;
  return { key, modifiers: MODIFIERS.filter(modifier => pieces.includes(modifier)) };
}

const serializeShortcut = ({ modifiers, key }: ParsedShortcut) => [...modifiers, key].join('+');

function expandedShortcut(binding: string): string[] {
  const parsed = parseShortcut(binding);
  if (!parsed) return [];
  if (!parsed.modifiers.includes('Primary')) return [serializeShortcut(parsed)];
  return (['Meta', 'Ctrl'] as const).map(primary => serializeShortcut({
    key: parsed.key, modifiers: MODIFIERS.filter(modifier => modifier === primary || modifier !== 'Primary' && parsed.modifiers.includes(modifier)),
  }));
}

export function shortcutBindings(overrides: ShortcutOverrides, action: ShortcutAction): readonly string[] {
  const custom = overrides[action];
  if (custom) return custom;
  const defaults = DEFAULT_SHORTCUTS[action];
  if (!DEFAULTS_YIELDING_TO_OVERRIDES.has(action) || !Object.keys(overrides).length) return defaults;
  const claimed = new Set(SHORTCUT_ACTIONS.flatMap(other => overrides[other]?.flatMap(expandedShortcut) ?? []));
  return defaults.filter(binding => !expandedShortcut(binding).some(key => claimed.has(key)));
}

export type ShortcutIssue = { kind: 'invalid' | 'reserved' | 'limit' } | { kind: 'conflict'; action: ShortcutAction };

function bindingIssue(action: ShortcutAction, binding: string): ShortcutIssue | undefined {
  const parsed = parseShortcut(binding);
  if (!parsed) return { kind: 'invalid' };
  const { key, modifiers } = parsed;
  const command = modifiers.some(modifier => modifier === 'Primary' || modifier === 'Meta' || modifier === 'Ctrl');
  const alt = modifiers.includes('Alt');
  const shift = modifiers.includes('Shift');
  const page = PAGE_SHORTCUT_ACTIONS.some(pageAction => pageAction === action);
  const send = action === 'sendMessage';

  // System/window and standard text shortcuts retain their meaning, including
  // image paste and native text undo/redo.
  if (['Escape', 'Tab', 'Backspace', 'Delete', 'Insert', 'Space'].includes(key)
    || command && ['A', 'C', 'V', 'X', 'F', 'P', 'Q', 'W', 'H', 'M', 'T', 'Backquote'].includes(key)
    || command && key === 'Z' && (shift ? action !== 'redo' : action !== 'undo')
    || command && key === 'Y' && action !== 'redo'
    || modifiers.includes('Meta') && shift && ['3', '4', '5'].includes(key)
    || key === 'Enter' && (shift || alt && !command)
    || NAVIGATION_KEYS.includes(key) && (alt || modifiers.includes('Ctrl') && ARROWS.includes(key as typeof ARROWS[number]))) {
    return { kind: 'reserved' };
  }
  if (key === 'Enter' && !send || NAVIGATION_KEYS.includes(key) && !page) return { kind: 'invalid' };
  if (!command && !alt && !isFunctionKey(key) && !(page && NAVIGATION_KEYS.includes(key)) && !(send && key === 'Enter')) {
    return { kind: 'invalid' };
  }
  if (send && alt && !command && !isFunctionKey(key)) return { kind: 'reserved' };
}

export function validateShortcutBindings(overrides: ShortcutOverrides, action: ShortcutAction, bindings: readonly string[]): ShortcutIssue | undefined {
  if (bindings.length > MAX_SHORTCUT_BINDINGS) return { kind: 'limit' };
  const seen = new Set<string>();
  for (const binding of bindings) {
    const issue = bindingIssue(action, binding);
    if (issue) return issue;
    for (const actual of expandedShortcut(binding)) {
      if (seen.has(actual)) return { kind: 'conflict', action };
      seen.add(actual);
    }
  }
  for (const other of SHORTCUT_ACTIONS) {
    if (other !== action && shortcutBindings(overrides, other).some(binding => expandedShortcut(binding).some(actual => seen.has(actual)))) {
      return { kind: 'conflict', action: other };
    }
  }
}

export function withShortcutBindings(overrides: ShortcutOverrides, action: ShortcutAction, bindings: readonly string[]): ShortcutOverrides {
  const next = { ...overrides };
  const canonical = bindings.map(binding => {
    const parsed = parseShortcut(binding);
    return parsed ? serializeShortcut(parsed) : binding;
  });
  if (sameProjectValue(canonical, DEFAULT_SHORTCUTS[action])) delete next[action];
  else next[action] = canonical;
  return next;
}

export function readShortcutSettings(value: unknown): ShortcutSettings {
  if (!isProjectRecord(value) || typeof value.revision !== 'string' || !value.revision || !isProjectRecord(value.overrides)) {
    throw new Error('KEYBOARD_SHORTCUT_SETTINGS_INVALID');
  }
  const overrides: ShortcutOverrides = {};
  if (Object.keys(value.overrides).length > 64) throw new Error('KEYBOARD_SHORTCUT_SETTINGS_INVALID');
  for (const [action, bindings] of Object.entries(value.overrides)) {
    if (!/^[A-Za-z0-9_.-]{1,64}$/.test(action) || !Array.isArray(bindings) || bindings.length > MAX_SHORTCUT_BINDINGS
      || bindings.some(binding => typeof binding !== 'string' || !binding.trim() || binding.length > 96
        || Array.from(binding).some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127))) {
      throw new Error('KEYBOARD_SHORTCUT_SETTINGS_INVALID');
    }
    Object.defineProperty(overrides, action, { value: [...bindings] as string[], enumerable: true, writable: true, configurable: true });
  }
  return { revision: value.revision, overrides };
}

export function shortcutSettingsValid(overrides: ShortcutOverrides): boolean {
  return SHORTCUT_ACTIONS.every(action => !validateShortcutBindings(overrides, action, shortcutBindings(overrides, action)));
}

export interface ShortcutKeyEvent {
  key: string;
  code?: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  isComposing?: boolean;
  keyCode?: number;
  defaultPrevented?: boolean;
  repeat?: boolean;
  getModifierState?: (key: string) => boolean;
}

export function isCompositionShortcutEvent(event: ShortcutKeyEvent) {
  return Boolean(event.isComposing || event.keyCode === 229 || ['Dead', 'Process', 'Unidentified'].includes(event.key)
    || event.getModifierState?.('AltGraph'));
}

export function isUnmodifiedDeleteKey(event: ShortcutKeyEvent): boolean {
  return (event.key === 'Backspace' || event.key === 'Delete') && !event.defaultPrevented
    && !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey && !isCompositionShortcutEvent(event);
}

export function isModifierKey(key: string) {
  return ['Meta', 'Control', 'Alt', 'Shift', 'AltGraph', 'OS', 'CapsLock', 'Fn'].includes(key);
}

function eventKey(event: ShortcutKeyEvent): string | undefined {
  if (event.key === ' ' || event.key === 'Spacebar') return 'Space';
  if (event.key === '+') return 'Equal';
  const letter = event.key.toUpperCase();
  if (/^[A-Z0-9]$/.test(letter)) return letter;
  if (isKey(event.key)) return event.key;
  if (PUNCTUATION[event.key]) return PUNCTUATION[event.key];
  const code = event.code ?? '';
  if (event.shiftKey && /^Digit[0-9]$/.test(code)) return code.slice(-1);
  if (event.shiftKey && PUNCTUATION_KEYS.includes(code)) return code;
  if (event.altKey && /^Key[A-Z]$/.test(code)) return code.slice(-1);
}

export function shortcutFromEvent(event: ShortcutKeyEvent): string | undefined {
  if (event.defaultPrevented || isCompositionShortcutEvent(event) || isModifierKey(event.key)) return;
  const key = eventKey(event);
  if (!key) return;
  const modifiers: Modifier[] = [];
  if (event.metaKey) modifiers.push('Meta');
  if (event.ctrlKey) modifiers.push('Ctrl');
  if (event.altKey) modifiers.push('Alt');
  if (event.shiftKey) modifiers.push('Shift');
  return serializeShortcut({ modifiers, key });
}

export function matchesShortcut(overrides: ShortcutOverrides, action: ShortcutAction, event: ShortcutKeyEvent): boolean {
  const actual = shortcutFromEvent(event);
  return Boolean(actual && shortcutBindings(overrides, action).some(binding => expandedShortcut(binding).includes(actual)));
}

export function shortcutActionForEvent(overrides: ShortcutOverrides, event: ShortcutKeyEvent): ShortcutAction | undefined {
  const actual = shortcutFromEvent(event);
  return actual ? SHORTCUT_ACTIONS.find(action => shortcutBindings(overrides, action).some(binding => expandedShortcut(binding).includes(actual))) : undefined;
}

const KEY_SYMBOLS: Record<string, string> = {
  ArrowLeft: '←', ArrowRight: '→', ArrowUp: '↑', ArrowDown: '↓', Enter: '↵', Backspace: '⌫', Delete: '⌦',
  ...PUNCTUATION_SYMBOLS,
};

function macPlatform() {
  return typeof navigator !== 'undefined' && /Mac|iPhone|iPad/i.test(navigator.platform);
}

export function shortcutLabel(binding: string, mac = macPlatform()): string {
  const parsed = parseShortcut(binding);
  if (!parsed) return binding;
  const { key, modifiers } = parsed;
  const labels = mac
    ? { Primary: '⌘', Meta: '⌘', Ctrl: '⌃', Alt: '⌥', Shift: '⇧' }
    : { Primary: 'Ctrl', Meta: 'Meta', Ctrl: 'Ctrl', Alt: 'Alt', Shift: 'Shift' };
  const order: readonly Modifier[] = mac ? ['Ctrl', 'Alt', 'Shift', 'Primary', 'Meta'] : MODIFIERS;
  return [...order.filter(modifier => modifiers.includes(modifier)).map(modifier => labels[modifier]), KEY_SYMBOLS[key] ?? key].join(mac ? '' : '+');
}

export type ShortcutKeycapSlot = 'control' | 'option' | 'alt' | 'shift' | 'command' | 'meta' | 'key';

/** Display slots have stable positions, independently of wire modifier order. */
export function shortcutKeycapSlots(binding?: string, mac = macPlatform()): { slot: ShortcutKeycapSlot; label: string | null }[] {
  const parsed = binding ? parseShortcut(binding) : undefined;
  const modifiers = parsed?.modifiers ?? [];
  const primary = modifiers.includes('Primary');
  const key = parsed?.key;
  const compactKeys: Record<string, string> = { PageUp: 'PgUp', PageDown: 'PgDn' };
  return [
    { slot: 'control', label: modifiers.includes('Ctrl') || primary && !mac ? (mac ? '⌃' : 'Ctrl') : null },
    { slot: mac ? 'option' : 'alt', label: modifiers.includes('Alt') ? (mac ? '⌥' : 'Alt') : null },
    { slot: 'shift', label: modifiers.includes('Shift') ? (mac ? '⇧' : 'Shift') : null },
    { slot: mac ? 'command' : 'meta', label: modifiers.includes('Meta') || primary && mac ? (mac ? '⌘' : 'Meta') : null },
    { slot: 'key', label: key ? compactKeys[key] ?? KEY_SYMBOLS[key] ?? key : null },
  ];
}

export function shortcutAliasesLabel(binding: string, mac = macPlatform()) {
  return expandedShortcut(binding).map(actual => shortcutLabel(actual, mac)).join(' / ');
}

export function shortcutTitle(label: string, overrides: ShortcutOverrides, action: ShortcutAction): string {
  const bindings = shortcutBindings(overrides, action);
  return bindings.length ? `${label} (${bindings.map(binding => shortcutLabel(binding)).join(' / ')})` : label;
}

export function shortcutAria(overrides: ShortcutOverrides, action: ShortcutAction): string | undefined {
  const actual = shortcutBindings(overrides, action).flatMap(expandedShortcut);
  return actual.length ? actual.map(binding => binding.replace(/\bCtrl\b/g, 'Control')
    .replace(/[^+]+$/, key => PUNCTUATION_SYMBOLS[key] ?? key)).join(' ') : undefined;
}

export interface ShortcutDispatchContext {
  modal: boolean;
  editingText: boolean;
  composer: boolean;
  studio: boolean;
  control: boolean;
}

export function readShortcutDispatchContext(event: KeyboardEvent): ShortcutDispatchContext {
  const active = document.activeElement;
  const target = event.target instanceof Element ? event.target : null;
  const targets = [target, active];
  const inside = (selector: string) => targets.some(element => element?.closest(selector));
  return {
    modal: Array.from(document.querySelectorAll('dialog[open], [aria-modal="true"], [role="dialog"]')).some(dialog => dialog.getClientRects().length > 0),
    editingText: inside('input, textarea, select, [contenteditable]:not([contenteditable="false"])')
      || targets.some(element => element instanceof HTMLElement && element.isContentEditable),
    composer: inside('.studio-composer'),
    studio: inside('[data-storybook-studio]'),
    control: inside('[role="tablist"], [role="separator"], [role="menu"], [role="listbox"], header, [data-canvas-tools], [data-canvas-tool-panel], [data-composition-region][data-guides="true"]'),
  };
}

export function canDispatchAppShortcut(action: ShortcutAction, context: ShortcutDispatchContext, event: ShortcutKeyEvent): boolean {
  if (context.modal || action === 'sendMessage' || event.defaultPrevented || isCompositionShortcutEvent(event)) return false;
  // Option-letter combinations enter text on macOS and must keep doing so.
  if (context.editingText && event.altKey && !event.metaKey && !event.ctrlKey) return false;
  if (action === 'newWindow' || action === 'openProject' || action === 'focusConversation') return true;
  if (action === 'openSettings' || action === 'openShortcuts') return true;
  if (action === 'showEditor' || action === 'showPrepress') return !context.editingText;
  if (action === 'save' || action === 'saveAs') return !context.editingText || context.composer;
  if (context.editingText || context.studio) return false;
  if (context.control && PAGE_SHORTCUT_ACTIONS.some(pageAction => pageAction === action)) return false;
  return true;
}
