import type { Ref } from 'react';
import type { TFunction } from 'i18next';
import { RefreshCw } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { AiProvider } from '../ai/aiSettings';
import { quotaPercentLabel, type StudioQuotaEntry, type StudioQuotaWindow } from './studioQuota';

function quotaGroupName(t: TFunction, group: string): string {
  if (group === 'Gemini Models') return t('studio.quota.geminiGroup');
  if (group === 'Claude and GPT models') return t('studio.quota.claudeGptGroup');
  return group;
}

function quotaDuration(t: TFunction, minutes: number): string {
  if (minutes % 1440 === 0) return t('studio.quota.days', { count: minutes / 1440 });
  if (minutes % 60 === 0) return t('studio.quota.hours', { count: minutes / 60 });
  return t('studio.quota.minutes', { count: minutes });
}

function quotaWindowName(t: TFunction, window: StudioQuotaWindow): string {
  switch (window.label.toLowerCase()) {
    case 'primary': return window.windowMinutes ? `${t('studio.quota.primary')} · ${quotaDuration(t, window.windowMinutes)}` : t('studio.quota.primary');
    case 'secondary': return window.windowMinutes ? `${t('studio.quota.secondary')} · ${quotaDuration(t, window.windowMinutes)}` : t('studio.quota.secondary');
    case 'weekly limit remaining': return t('studio.quota.weekly');
    case 'five hour limit remaining': return t('studio.quota.fiveHour');
    default: return window.windowMinutes ? `${window.label} · ${quotaDuration(t, window.windowMinutes)}` : window.label;
  }
}

function QuotaTime({ seconds, locale }: { seconds: number; locale?: string }) {
  const date = new Date(seconds * 1_000);
  return <time dateTime={date.toISOString()} title={date.toLocaleString(locale, { timeZoneName: 'short' })}>
    {new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(date)}
  </time>;
}

function QuotaWindow({ window, locale }: { window: StudioQuotaWindow; locale?: string }) {
  const { t } = useTranslation();
  const format = new Intl.NumberFormat(locale);
  const remaining = window.remainingCount !== undefined ? format.format(window.remainingCount) : undefined;
  const limit = window.limitCount !== undefined ? format.format(window.limitCount) : undefined;
  const counts = remaining !== undefined ? (limit !== undefined ? `${remaining} / ${limit}` : remaining) : undefined;
  return <li className="studio-quota-window" data-studio-quota-window={window.label}
    data-quota-group={window.group} data-quota-remaining-percent={window.remainingPercent} data-quota-remaining-count={window.remainingCount}
    data-quota-limit-count={window.limitCount} data-quota-window-minutes={window.windowMinutes} data-quota-reset-at={window.resetAt}>
    <div className="studio-quota-row">
      <span title={window.label}>{quotaWindowName(t, window)}</span>
      {window.remainingPercent !== undefined ? <strong title={counts}>
        {quotaPercentLabel(window.remainingPercent, locale)}
      </strong> : counts ? <strong title={t('studio.quota.remaining')}>{counts}</strong>
        : <span className="studio-quota-muted" title={t('studio.quota.remainingUnknown')}>—</span>}
    </div>
    {window.remainingPercent !== undefined && <div className="studio-quota-meter" aria-hidden="true">
      <span style={{ width: `${window.remainingPercent}%` }} />
    </div>}
    {window.resetAt !== undefined && <p className="studio-quota-muted">
      {t('studio.quota.resets')} <QuotaTime seconds={window.resetAt} locale={locale} />
    </p>}
  </li>;
}

export function StudioQuotaPanel({ id, panelRef, provider, entry, refresh }: {
  id: string;
  panelRef: Ref<HTMLDivElement>;
  provider: AiProvider;
  entry?: StudioQuotaEntry;
  refresh: () => void;
}) {
  const { t, i18n } = useTranslation();
  const locale = i18n.resolvedLanguage || i18n.language;
  const heading = t('studio.quota.heading', { provider: t(`ai.runtimeNames.${provider}`) });
  const windows = entry?.snapshot?.windows ?? [];
  const groups = new Map<string, StudioQuotaWindow[]>();
  for (const window of windows) {
    const group = groups.get(window.group);
    if (group) group.push(window);
    else groups.set(window.group, [window]);
  }
  const loading = !entry || entry.loading;
  return <div ref={panelRef} id={id} className="studio-model-settings studio-quota-panel" role="dialog" aria-modal="false"
    aria-label={heading} aria-busy={loading} tabIndex={-1} data-studio-quota-panel={provider} data-provider={provider}>
    <header className="studio-quota-header">
      <strong>{heading}</strong>
      <button type="button" className="studio-icon-button" data-studio-quota-refresh disabled={loading}
        title={t('studio.quota.refresh')} aria-label={t('studio.quota.refresh')} onClick={refresh}>
        <RefreshCw size={14} className={loading ? 'animate-spin' : undefined} aria-hidden="true" />
      </button>
    </header>
    {!windows.length && <p className="studio-quota-empty" role="status">
      {t(loading ? 'studio.quota.loading' : 'studio.quota.unavailable')}
    </p>}
    {windows.length > 0 && <>
      <div className="studio-quota-groups">
        {[...groups].map(([group, values]) => <section key={group} data-studio-quota-group={group}>
          {(groups.size > 1 || group.toLowerCase() !== provider) && <h4 title={group}>{quotaGroupName(t, group)}</h4>}
          <ul>{values.map((window, index) => <QuotaWindow key={`${window.label}/${index}`} window={window} locale={locale} />)}</ul>
        </section>)}
      </div>
      {entry?.failed && <p className="studio-quota-muted" role="status">{t('studio.quota.refreshUnavailable')}</p>}
    </>}
    {entry?.snapshot && <p className="studio-quota-observed" data-quota-observed-at={entry.snapshot.observedAt}>
      {t('studio.quota.updated')} <QuotaTime seconds={entry.snapshot.observedAt} locale={locale} />
    </p>}
  </div>;
}
