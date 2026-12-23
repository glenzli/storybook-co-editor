import { open as chooseFile } from '@tauri-apps/plugin-dialog';
import { FileSearch, Loader2, RefreshCw, RotateCcw } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { localizeAppError } from '../../i18n';
import type { useStudioModels } from '../studio/studioModels';
import { getAiRuntimeStatus, setAiRuntimePath, type AiRuntimeStatus, type RuntimeStatus } from './aiRuntime';
import type { AiProvider, AiSettings } from './aiSettings';

interface RuntimeSettingsProps {
  settings: AiSettings;
  models: ReturnType<typeof useStudioModels>;
  onAgyEnabledChange: (enabled: boolean) => void;
  onPolishModelChange: (model: string | null) => void;
}

const RUNTIMES = ['codex', 'agy'] as const;
const runtimeButton = 'h-7 px-2 rounded border border-border flex items-center gap-1.5 text-xs hover:bg-muted disabled:opacity-50';

function RuntimeRow({ provider, status, loading, models, settings, busy, onChoose, onAuto, onAgyEnabledChange }: {
  provider: AiProvider;
  status?: RuntimeStatus;
  loading: boolean;
  models: RuntimeSettingsProps['models'];
  settings: AiSettings;
  busy: boolean;
  onChoose: () => void;
  onAuto: () => void;
  onAgyEnabledChange: RuntimeSettingsProps['onAgyEnabledChange'];
}) {
  const { t } = useTranslation();
  const name = t(`ai.runtimeNames.${provider}`);
  const catalog = models[provider];
  const catalogEnabled = settings.enabled && (provider === 'codex' || settings.agyEnabled);
  const effectivePath = status?.resolvedPath;
  const catalogMessage = !catalogEnabled ? t('ai.runtimeModelsDisabled')
    : catalog.loading ? t('ai.runtimeModelsLoading')
      : catalog.error ? t('ai.runtimeModelsFailed', { error: localizeAppError(catalog.error) })
        : catalog.rows.length ? t('ai.runtimeModelsAvailable', { count: catalog.rows.length }) : t('ai.runtimeModelsEmpty');
  return <div data-ai-runtime={provider} className="space-y-1.5 rounded-md border border-border/80 p-3">
    <div className="flex items-center gap-2 min-w-0">
      <div className="flex flex-1 min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1">
        <strong className="text-xs font-semibold">{name}</strong>
        <span className="text-xs text-muted-foreground">{t(`ai.runtimeRoles.${provider}`)}</span>
      </div>
      {provider === 'agy' && <label className="flex shrink-0 cursor-pointer items-center gap-1.5 text-xs">
        <input data-ai-agy-enable type="checkbox" checked={settings.agyEnabled} onChange={event => onAgyEnabledChange(event.target.checked)}
          className="h-3.5 w-3.5 accent-primary" />{t('ai.runtimeEnableOptional')}
      </label>}
    </div>
    <p className="flex flex-wrap items-baseline gap-x-2 text-xs">
      <span data-runtime-status className={status?.available ? 'text-emerald-600 dark:text-emerald-400' : 'text-muted-foreground'}>
        {loading && !status ? t('ai.runtimeChecking') : status?.available ? t('ai.runtimeDetected') : status ? t('ai.runtimeUnavailable') : t('ai.runtimeUnknown')}
      </span>
      {status?.version && <span data-runtime-version className="text-muted-foreground font-mono">{status.version}</span>}
      {status && <span data-runtime-mode={status.mode} className="text-muted-foreground">{t(`ai.runtimeModes.${status.mode}`)}</span>}
    </p>
    <div className="flex items-center gap-2 min-w-0">
      <div data-runtime-path title={effectivePath ?? status?.configuredPath} className="flex-1 min-w-0 select-all truncate rounded border border-border bg-muted/30 px-2 py-1 text-[11px] font-mono text-muted-foreground">
        {effectivePath ?? status?.configuredPath ?? t('ai.runtimeNoPath')}
      </div>
      <button data-runtime-choose type="button" className={runtimeButton} disabled={busy} title={t('ai.runtimeChoosePathFor', { name })} onClick={onChoose}>
        <FileSearch size={13} aria-hidden="true" />{t('ai.runtimeChoosePath')}
      </button>
      <button data-runtime-auto type="button" className={runtimeButton} disabled={busy || (!status?.configuredPath && status?.mode !== 'manual')}
        title={t('ai.runtimeResetPathFor', { name })} onClick={onAuto}><RotateCcw size={12} aria-hidden="true" />{t('ai.runtimeAuto')}</button>
    </div>
    {status?.mode === 'environment' && <p className="text-xs text-muted-foreground break-words">
      {t('ai.runtimeEnvironmentPath')}{status.configuredPath && <> {t('ai.runtimeSavedPath')} <span className="font-mono">{status.configuredPath}</span></>}
    </p>}
    {status?.error && (provider === 'codex' || settings.agyEnabled || status.mode !== 'auto') && <p role={catalogEnabled ? 'status' : undefined} className="text-xs break-words text-amber-700 dark:text-amber-400">{localizeAppError(status.error)}</p>}
    <p data-runtime-catalog className={`text-xs break-words ${catalogEnabled && catalog.error ? 'text-amber-700 dark:text-amber-400' : 'text-muted-foreground'}`}>
      {catalogMessage}
    </p>
  </div>;
}

export function AiRuntimeSettings({ settings, models, onAgyEnabledChange, onPolishModelChange }: RuntimeSettingsProps) {
  const { t } = useTranslation();
  const [status, setStatus] = useState<AiRuntimeStatus>();
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const { retry } = models;

  useEffect(() => {
    let active = true;
    getAiRuntimeStatus().then(next => { if (active) setStatus(next); })
      .catch(reason => { if (active) setError(localizeAppError(reason)); })
      .finally(() => { if (active) setBusy(false); });
    return () => { active = false; };
  }, []);

  const changePath = async (provider: AiProvider, manual: boolean) => {
    setBusy(true);
    setError('');
    try {
      const path = manual ? await chooseFile({ multiple: false, directory: false,
        title: t('ai.runtimeChoosePathFor', { name: t(`ai.runtimeNames.${provider}`) }) }) : null;
      if (manual && typeof path !== 'string') return;
      setStatus(await setAiRuntimePath(provider, typeof path === 'string' ? path : null));
      retry(provider, true);
    } catch (reason) {
      setError(localizeAppError(reason));
    } finally {
      setBusy(false);
    }
  };

  const refresh = async () => {
    setBusy(true);
    setError('');
    retry();
    try {
      setStatus(await getAiRuntimeStatus());
    } catch (reason) {
      setError(localizeAppError(reason));
    } finally {
      setBusy(false);
    }
  };

  const polishModels = models.agy.rows;
  const savedPolishModel = settings.polishModel;
  return <div className="mt-3 space-y-2">
    <div className="flex items-center justify-between gap-2">
      <span className="text-xs font-medium">{t('ai.runtimeServices')}</span>
      <button data-runtime-refresh type="button" className={runtimeButton} disabled={busy} onClick={() => { void refresh(); }}>
        {busy ? <Loader2 size={13} className="animate-spin" /> : <RefreshCw size={13} />}{t('ai.runtimeRefresh')}
      </button>
    </div>
    {RUNTIMES.map(provider => <RuntimeRow key={provider} provider={provider} status={status?.[provider]} loading={!status && !error}
      models={models} settings={settings} busy={busy} onChoose={() => { void changePath(provider, true); }}
      onAuto={() => { void changePath(provider, false); }} onAgyEnabledChange={onAgyEnabledChange} />)}
    {error && <p role="alert" className="text-xs break-words text-destructive">{t('ai.runtimeError', { error })}</p>}
    <p className="text-xs text-muted-foreground">{t('ai.runtimeCatalogNote')}</p>
    {settings.agyEnabled && <label className="flex items-center justify-between gap-2 border-t border-border pt-2 text-xs">
      <span className="shrink-0 font-medium">{t('ai.defaultPolishModel')}</span>
      <select data-ai-polish-model value={savedPolishModel ?? ''} onChange={event => onPolishModelChange(event.target.value || null)}
        className="h-8 min-w-0 max-w-[66%] flex-1 rounded border border-border bg-card px-2 text-xs outline-none focus:ring-1 focus:ring-primary">
        <option value="">{t('ai.followConversationModel')}</option>
        {savedPolishModel && !polishModels.some(item => item.model === savedPolishModel) && <option value={savedPolishModel}>
          {t('ai.polishModelUnavailable', { model: savedPolishModel })}</option>}
        {polishModels.map(item => <option key={item.model} value={item.model}>{item.displayName || item.model}</option>)}
      </select>
    </label>}
  </div>;
}
