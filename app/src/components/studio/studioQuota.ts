import { invoke } from '@tauri-apps/api/core';
import { useCallback, useEffect, useRef, useState } from 'react';
import { isProjectRecord } from '../../project/history';
import type { AiProvider } from '../ai/aiSettings';

export interface StudioQuotaWindow {
  group: string;
  label: string;
  remainingPercent?: number;
  remainingCount?: number;
  limitCount?: number;
  resetAt?: number;
  windowMinutes?: number;
}

export interface StudioQuotaSnapshot {
  provider: AiProvider;
  windows: StudioQuotaWindow[];
  observedAt: number;
}

function nonnegative(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function unixSeconds(value: unknown): number | undefined {
  const seconds = nonnegative(value);
  return seconds !== undefined && seconds <= 8.64e12 ? seconds : undefined;
}

export function readStudioQuota(value: unknown, provider: AiProvider): StudioQuotaSnapshot | undefined {
  if (!isProjectRecord(value) || value.provider !== provider || !Array.isArray(value.windows)) return;
  const observedAt = unixSeconds(value.observedAt);
  if (observedAt === undefined) return;
  const windows = value.windows.flatMap((window): StudioQuotaWindow[] => {
    if (!isProjectRecord(window) || typeof window.group !== 'string' || !window.group.trim()
        || typeof window.label !== 'string' || !window.label.trim()) return [];
    const percent = nonnegative(window.remainingPercent);
    const duration = nonnegative(window.windowMinutes);
    return [{ group: window.group, label: window.label,
      remainingPercent: percent !== undefined && percent <= 100 ? percent : undefined,
      remainingCount: nonnegative(window.remainingCount), limitCount: nonnegative(window.limitCount),
      resetAt: unixSeconds(window.resetAt), windowMinutes: duration && Number.isSafeInteger(duration) ? duration : undefined }];
  });
  return { provider, windows, observedAt };
}

export interface StudioQuotaEntry {
  snapshot?: StudioQuotaSnapshot;
  loading: boolean;
  failed: boolean;
  checkedAt: number;
  runtimeRevision: number;
}

export interface StudioQuotaTurn {
  id: string;
  provider: AiProvider;
}

export const STUDIO_QUOTA_TTL_MS = 60_000;

type QuotaEntries = Partial<Record<AiProvider, StudioQuotaEntry>>;

export function quotaPercentLabel(value: number, locale?: string) {
  return new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 2 }).format(value / 100);
}

export function lowestStudioQuotaPercent(entry?: StudioQuotaEntry) {
  if (entry?.failed || !entry?.snapshot) return undefined;
  const balances = entry.snapshot.windows.flatMap(window => window.remainingPercent === undefined ? [] : [window.remainingPercent]);
  return balances.length ? Math.min(...balances) : undefined;
}

export function useStudioQuota(provider: AiProvider, active: boolean, open: boolean,
  runtimeRevisions: Record<AiProvider, number>, completedTurn?: StudioQuotaTurn) {
  const entriesRef = useRef<QuotaEntries>({});
  const mounted = useRef(false);
  const [entries, setEntries] = useState<QuotaEntries>({});
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const refresh = useCallback((service: AiProvider, runtimeRevision: number, force = false) => {
    const cached = entriesRef.current[service];
    const previous = cached?.runtimeRevision === runtimeRevision ? cached : undefined;
    const now = Date.now();
    if (previous?.loading || (!force && previous && now >= previous.checkedAt && now - previous.checkedAt < STUDIO_QUOTA_TTL_MS)) return;
    const update = (entry: StudioQuotaEntry) => {
      entriesRef.current = { ...entriesRef.current, [service]: entry };
      if (mounted.current) setEntries(entriesRef.current);
    };
    update({ snapshot: previous?.snapshot, checkedAt: now, loading: true, failed: previous?.failed ?? false, runtimeRevision });
    void invoke<unknown>('get_ai_quota', { provider: service }).then(result => {
      const snapshot = readStudioQuota(result, service);
      if (!snapshot) throw new Error('AI_QUOTA_INVALID');
      if (entriesRef.current[service]?.runtimeRevision === runtimeRevision) {
        update({ snapshot, checkedAt: Date.now(), loading: false, failed: false, runtimeRevision });
      }
    }).catch(() => {
      if (entriesRef.current[service]?.runtimeRevision === runtimeRevision) {
        update({ snapshot: previous?.snapshot, checkedAt: Date.now(), loading: false, failed: true, runtimeRevision });
      }
    });
  }, []);

  const providerRevision = runtimeRevisions[provider];
  useEffect(() => {
    if (active) refresh(provider, providerRevision);
  }, [active, provider, providerRevision, refresh]);
  useEffect(() => {
    if (active && open) refresh(provider, providerRevision);
  }, [active, open, provider, providerRevision, refresh]);

  const completedId = completedTurn?.id;
  const completedProvider = completedTurn?.provider;
  const completedRevision = completedProvider ? runtimeRevisions[completedProvider] : undefined;
  useEffect(() => {
    if (completedId && completedProvider && completedRevision !== undefined) refresh(completedProvider, completedRevision);
  }, [completedId, completedProvider, completedRevision, refresh]);

  const entry = entries[provider];
  return { entry: entry?.runtimeRevision === providerRevision ? entry : undefined, refresh: () => refresh(provider, providerRevision, true) };
}
