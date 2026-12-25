import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AiProvider } from '../ai/aiSettings';
import { lowestStudioQuotaWindow, readStudioQuota, STUDIO_QUOTA_TTL_MS, type StudioQuotaTurn, useStudioQuota } from './studioQuota';

const transport = vi.hoisted(() => ({ invoke: vi.fn() }));
const hooks = vi.hoisted(() => {
  const slots: unknown[] = [];
  let cursor = 0;
  let pending: (() => void)[] = [];
  type Effect = { deps: readonly unknown[]; dispose?: () => void };
  const effects = new Map<number, Effect>();
  const same = (previous: readonly unknown[] | undefined, next: readonly unknown[]) => Boolean(previous
    && previous.length === next.length && next.every((value, index) => Object.is(value, previous[index])));
  return {
    render: () => { cursor = 0; },
    flush: () => { const current = pending; pending = []; current.forEach(effect => effect()); },
    reset: () => { effects.forEach(effect => effect.dispose?.()); effects.clear(); slots.length = 0; pending = []; },
    useState<T>(initial: T) {
      const index = cursor++;
      if (!slots[index]) slots[index] = { value: initial };
      const slot = slots[index] as { value: T };
      return [slot.value, (next: T) => { slot.value = next; }] as const;
    },
    useRef<T>(initial: T) {
      const index = cursor++;
      if (!slots[index]) slots[index] = { current: initial };
      return slots[index] as { current: T };
    },
    useCallback<T>(callback: T, deps: readonly unknown[]) {
      const index = cursor++;
      const previous = slots[index] as { callback: T; deps: readonly unknown[] } | undefined;
      if (!same(previous?.deps, deps)) slots[index] = { callback, deps };
      return (slots[index] as { callback: T }).callback;
    },
    useEffect(effect: () => (() => void) | void, deps: readonly unknown[]) {
      const index = cursor++;
      const previous = effects.get(index);
      if (same(previous?.deps, deps)) return;
      pending.push(() => { previous?.dispose?.(); effects.set(index, { deps, dispose: effect() || undefined }); });
    },
  };
});
vi.mock('@tauri-apps/api/core', () => ({ invoke: transport.invoke }));
vi.mock('react', async original => ({ ...await original<typeof import('react')>(),
  useRef: hooks.useRef, useState: hooks.useState, useEffect: hooks.useEffect, useCallback: hooks.useCallback,
}));

const observedAt = 1_798_000_000;
const snapshot = (provider: AiProvider, remainingPercent: number) => ({ provider, observedAt, windows: [
  { group: provider, label: 'Primary', remainingPercent, windowMinutes: 10080, resetAt: observedAt + 3600 },
] });
const revisions = { codex: 0, agy: 0 };
function QuotaSession(provider: AiProvider, { active = true, open = false, turn, revisions: runtimeRevisions = revisions }: {
  active?: boolean; open?: boolean; turn?: StudioQuotaTurn; revisions?: Record<AiProvider, number>;
} = {}) {
  hooks.render();
  const result = useStudioQuota(provider, active, open, runtimeRevisions, turn);
  hooks.flush();
  return result;
}
const render = QuotaSession;
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
async function settle() { await Promise.resolve(); await Promise.resolve(); }

afterEach(() => { hooks.reset(); transport.invoke.mockReset(); vi.restoreAllMocks(); });

describe('Studio provider quota', () => {
  it('retains only actual provider windows and numeric fields, without fabricating balances from other windows or counts', () => {
    const value = { provider: 'agy', observedAt, windows: [
      { group: 'Gemini Models', label: 'Weekly Limit Remaining', remainingPercent: 76.5, resetAt: observedAt + 60, windowMinutes: 10080 },
      { group: 'Claude and GPT models', label: 'Five Hour Limit Remaining', remainingPercent: 18, remainingCount: 0, limitCount: 50 },
      { group: 'Other', label: 'Count only', remainingCount: 9, limitCount: 10, remainingPercent: 120, resetAt: -1 },
      { group: 'Unknown', label: 'No measurement', remainingPercent: '9' }, { label: 'Invalid row', remainingPercent: 2 },
    ] };
    expect(readStudioQuota(value, 'codex')).toBeUndefined();
    const parsed = readStudioQuota(value, 'agy')!;
    expect(parsed.windows).toHaveLength(4);
    expect(parsed.windows[2]).toMatchObject({ group: 'Other', remainingCount: 9, limitCount: 10, remainingPercent: undefined, resetAt: undefined });
    expect(parsed.windows[3].remainingPercent).toBeUndefined();
    const cached = { snapshot: parsed, runtimeRevision: 0, checkedAt: 0, loading: false, failed: false };
    expect(lowestStudioQuotaWindow(cached)).toMatchObject({ group: 'Claude and GPT models', label: 'Five Hour Limit Remaining', remainingPercent: 18 });
    expect(lowestStudioQuotaWindow({ ...cached, failed: true })).toBeUndefined();
    expect(readStudioQuota({ provider: 'codex', observedAt, windows: [] }, 'codex')?.windows).toEqual([]);
  });

  it('keeps the identity and actual zero percent of the limiting window during a refresh', () => {
    const parsed = readStudioQuota({ provider: 'codex', observedAt, windows: [
      { group: 'Codex', label: 'Primary', remainingPercent: 83, windowMinutes: 10080 },
      { group: 'Codex', label: 'Secondary', remainingPercent: 0, windowMinutes: 300, resetAt: observedAt + 200 },
    ] }, 'codex')!;
    const entry = { snapshot: parsed, runtimeRevision: 0, checkedAt: 0, loading: true, failed: false };
    expect(lowestStudioQuotaWindow(entry)).toMatchObject({ label: 'Secondary', remainingPercent: 0, windowMinutes: 300, resetAt: observedAt + 200 });
    const tied = [{ group: 'Codex', label: 'Primary', remainingPercent: 0 }, parsed.windows[1]];
    expect(lowestStudioQuotaWindow({ ...entry, snapshot: { ...parsed, windows: tied } })?.label).toBe('Secondary');
    expect(lowestStudioQuotaWindow({ ...entry, snapshot: { ...parsed, windows: [{ group: 'Codex', label: 'Remaining requests', remainingCount: 0 }] } }))
      .toBeUndefined();
  });

  it('lazily loads the selected visible service, caches each provider, uses completion and opening TTL, and allows manual refresh', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    transport.invoke.mockResolvedValueOnce(snapshot('codex', 95)).mockResolvedValueOnce(snapshot('codex', 90))
      .mockResolvedValueOnce(snapshot('agy', 55)).mockRejectedValueOnce('AGY_QUOTA_UNAVAILABLE');
    render('codex', { active: false });
    expect(transport.invoke).not.toHaveBeenCalled();
    render('codex');
    await settle();
    expect(lowestStudioQuotaWindow(render('codex').entry)?.remainingPercent).toBe(95);
    expect(transport.invoke.mock.calls).toEqual([['get_ai_quota', { provider: 'codex' }]]);
    render('codex', { open: true, turn: { id: '1', provider: 'codex' } });
    expect(transport.invoke).toHaveBeenCalledTimes(1);
    now.mockReturnValue(1_000 + STUDIO_QUOTA_TTL_MS + 1);
    // A later completed turn may refresh; no timer or render alone polls.
    render('codex', { open: true, turn: { id: '1', provider: 'codex' } });
    expect(transport.invoke).toHaveBeenCalledTimes(1);
    render('codex', { open: true, turn: { id: '2', provider: 'codex' } });
    await settle();
    expect(lowestStudioQuotaWindow(render('codex').entry)?.remainingPercent).toBe(90);
    render('agy');
    await settle();
    expect(lowestStudioQuotaWindow(render('agy').entry)?.remainingPercent).toBe(55);
    expect(transport.invoke.mock.lastCall).toEqual(['get_ai_quota', { provider: 'agy' }]);
    render('agy').refresh();
    await settle();
    const failed = render('agy').entry;
    expect(failed).toMatchObject({ failed: true, snapshot: expect.objectContaining({ provider: 'agy' }) });
    expect(lowestStudioQuotaWindow(failed)).toBeUndefined();
    expect(lowestStudioQuotaWindow(render('codex').entry)?.remainingPercent).toBe(90);
    expect(transport.invoke).toHaveBeenCalledTimes(4);
  });

  it('drops an old runtime snapshot immediately and ignores its late response after the executable is changed', async () => {
    const old = deferred<ReturnType<typeof snapshot>>();
    const updated = deferred<ReturnType<typeof snapshot>>();
    transport.invoke.mockReturnValueOnce(old.promise).mockReturnValueOnce(updated.promise);
    render('codex');
    expect(render('codex').entry?.loading).toBe(true);
    // Changing the other runtime leaves the active service alone.
    render('codex', { revisions: { codex: 0, agy: 1 } });
    expect(transport.invoke).toHaveBeenCalledTimes(1);
    const changed = { codex: 1, agy: 1 };
    expect(render('codex', { revisions: changed }).entry).toBeUndefined();
    expect(transport.invoke).toHaveBeenCalledTimes(2);
    old.resolve(snapshot('codex', 15));
    await settle();
    expect(render('codex', { revisions: changed }).entry).toMatchObject({ loading: true, runtimeRevision: 1, snapshot: undefined });
    updated.resolve(snapshot('codex', 99));
    await settle();
    expect(lowestStudioQuotaWindow(render('codex', { revisions: changed }).entry)?.remainingPercent).toBe(99);
  });
});
