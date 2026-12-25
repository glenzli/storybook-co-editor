import { Children, isValidElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IllustrationNotificationSettings } from './IllustrationNotificationSettings';

// Drive the row's real permission effect and interaction without installing a browser runtime.
const hooks = vi.hoisted(() => {
  const slots: unknown[] = [];
  let index = 0;
  let cleanup: (() => void) | undefined;
  let pending: (() => void | (() => void)) | undefined;
  return {
    begin: () => { index = 0; },
    flush: () => { if (pending) { cleanup = pending() || undefined; pending = undefined; } },
    reset: () => { cleanup?.(); cleanup = undefined; pending = undefined; slots.length = 0; },
    useState<T>(initial: T) {
      const i = index++;
      const slot = (slots[i] ??= { value: initial }) as { value: T };
      return [slot.value, (value: T) => { slot.value = value; }] as const;
    },
    useRef<T>(current: T) { return (slots[index++] ??= { current }) as { current: T }; },
    useEffect(effect: () => void | (() => void)) {
      const i = index++;
      if (!slots[i]) { slots[i] = true; pending = effect; }
    },
  };
});
const native = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('react', async importOriginal => ({ ...await importOriginal<typeof import('react')>(),
  useState: hooks.useState, useRef: hooks.useRef, useEffect: hooks.useEffect,
}));
vi.mock('@tauri-apps/api/core', () => native);
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

function render() {
  hooks.begin();
  const content = IllustrationNotificationSettings();
  hooks.flush();
  return content;
}

function allowedButton() {
  return Children.toArray(render()?.props.children).find(child => isValidElement<{ 'data-ai-request-illustration-notifications'?: boolean;
    onClick: () => void; disabled: boolean }>(child) && child.props['data-ai-request-illustration-notifications']);
}

function clickAllow() {
  const button = allowedButton();
  if (!isValidElement<{ onClick: () => void }>(button)) throw new Error('Expected permission button');
  button.props.onClick();
}

beforeEach(() => vi.stubGlobal('window', new EventTarget()));
afterEach(() => {
  hooks.reset();
  native.invoke.mockReset();
  vi.unstubAllGlobals();
});

const markup = () => renderToStaticMarkup(render());

describe('background illustration notification permission', () => {
  it('keeps the row hidden on unsupported platforms and only reads permission', async () => {
    native.invoke.mockResolvedValueOnce('unsupported');
    expect(render()).toBeNull();
    await Promise.resolve();
    expect(render()).toBeNull();
    expect(native.invoke.mock.calls).toEqual([['get_illustration_notification_permission']]);
  });

  it('requests authorization only once per explicit click and refreshes external changes when focus returns', async () => {
    let resolve: (permission: string) => void = () => {};
    native.invoke.mockResolvedValueOnce('notDetermined').mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    render();
    await vi.waitFor(() => expect(markup()).toContain('data-ai-illustration-notifications="notDetermined"'));
    expect(native.invoke.mock.calls).toEqual([['get_illustration_notification_permission']]);
    clickAllow();
    clickAllow();
    window.dispatchEvent(new Event('focus'));
    expect(native.invoke.mock.calls).toEqual([['get_illustration_notification_permission'], ['request_illustration_notification_permission']]);
    resolve('granted');
    await vi.waitFor(() => expect(markup()).toContain('data-ai-illustration-notifications="granted"'));
    expect(markup()).toContain('ai.illustrationNotifications.granted');
    native.invoke.mockResolvedValueOnce('denied');
    window.dispatchEvent(new Event('focus'));
    await vi.waitFor(() => expect(markup()).toContain('ai.illustrationNotifications.denied'));
    expect(allowedButton()).toBeUndefined();
    expect(native.invoke.mock.calls).toEqual([
      ['get_illustration_notification_permission'], ['request_illustration_notification_permission'], ['get_illustration_notification_permission'],
    ]);
  });
});
