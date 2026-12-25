import { invoke } from '@tauri-apps/api/core';
import type { TFunction } from 'i18next';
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

export function lowestStudioQuotaWindow(entry?: StudioQuotaEntry) {
  if (entry?.failed || !entry?.snapshot) return undefined;
  let lowest: (StudioQuotaWindow & { remainingPercent: number }) | undefined;
  for (const window of entry.snapshot.windows) {
    const { remainingPercent } = window;
    const betterLabel = lowest && remainingPercent === lowest.remainingPercent && window.windowMinutes !== undefined && lowest.windowMinutes === undefined;
    if (remainingPercent !== undefined && (!lowest || remainingPercent < lowest.remainingPercent || betterLabel)) {
      lowest = { ...window, remainingPercent };
    }
  }
  return lowest;
}

export function quotaProviderName(t: TFunction, provider: AiProvider) {
  return provider === 'codex' ? 'Codex' : t('ai.runtimeNames.agy');
}

export function quotaGroupName(t: TFunction, group: string) {
  if (group === 'Gemini Models') return t('studio.quota.geminiGroup');
  if (group === 'Claude and GPT models') return t('studio.quota.claudeGptGroup');
  return group;
}

function quotaDuration(t: TFunction, minutes: number) {
  if (minutes % 1440 === 0) return t('studio.quota.days', { count: minutes / 1440 });
  if (minutes % 60 === 0) return t('studio.quota.hours', { count: minutes / 60 });
  return t('studio.quota.minutes', { count: minutes });
}

export function quotaWindowName(t: TFunction, window: StudioQuotaWindow, compact = false) {
  const label = window.label.trim();
  const slot = label.toLowerCase();
  const minutes = window.windowMinutes;
  if (slot === 'weekly limit remaining') return t('studio.quota.weekly');
  if (slot === 'five hour limit remaining') return t('studio.quota.fiveHour');
  const standard = slot === 'primary' || slot === 'secondary';
  if (compact && standard) {
    if (minutes === 300) return t('studio.quota.fiveHour');
    if (minutes === 10080) return t('studio.quota.weekly');
    return minutes ? t('studio.quota.durationWindow', { duration: quotaDuration(t, minutes) }) : '';
  }
  const name = standard ? t(`studio.quota.${slot}`) : label;
  return minutes ? `${name} · ${quotaDuration(t, minutes)}` : name;
}

export function quotaWindowSummary(t: TFunction, provider: AiProvider, window: StudioQuotaWindow) {
  const group = window.group.trim();
  const primaryGroup = [provider, quotaProviderName(t, provider).toLowerCase()].includes(group.toLowerCase());
  return [primaryGroup ? '' : quotaGroupName(t, group), quotaWindowName(t, window, true)].filter(Boolean).join(' · ');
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
