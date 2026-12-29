import { invoke } from '@tauri-apps/api/core';
import { Check, Copy, Eye, EyeOff, Loader2, Plug, RefreshCw, Sparkles } from 'lucide-react';
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { localizeAppError } from '../../i18n';
import type { useStudioModels } from '../studio/studioModels';
import type { AiSettings } from './aiSettings';
import { AiRuntimeSettings } from './AiRuntimeSettings';
import { IllustrationNotificationSettings } from './IllustrationNotificationSettings';

interface McpConnectionInfo {
  endpoint: string;
  access_token: string;
  codex_config: string;
  brokerAvailable: boolean;
  brokerStatus: 'available' | 'starting' | 'occupied' | 'unavailable';
}

interface AiIntegrationSettingsProps {
  settings: AiSettings;
  models: ReturnType<typeof useStudioModels>;
  onAiEnabledChange: (enabled: boolean) => void;
  onAgyEnabledChange: (enabled: boolean) => void;
  onPolishModelChange: (model: string | null) => void;
}

type McpConfirmation = 'rotate' | 'install';

function McpConfirmationDialog({ kind, available, busy, error, onConfirm, onClose }: {
  kind: McpConfirmation;
  available: boolean;
  busy: boolean;
  error: string | null;
  onConfirm: () => Promise<boolean>;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const descriptionId = useId();
  const rotate = kind === 'rotate';
  useLayoutEffect(() => {
    if (dialog.current && !dialog.current.open) dialog.current.showModal();
  }, []);

  return <dialog ref={dialog} data-mcp-confirmation={kind} aria-labelledby={titleId} aria-describedby={descriptionId}
    onCancel={event => { if (busy) event.preventDefault(); }}
    onClose={event => { if (event.target === event.currentTarget) onClose(); }}
    className="m-auto w-11/12 max-w-md overflow-hidden rounded-lg border border-border bg-card p-0 text-foreground shadow-2xl backdrop:bg-black/45">
    <header className="px-5 pt-5">
      <h3 id={titleId} className="text-sm font-semibold">{t(rotate ? 'ai.rotateTokenTitle' : 'ai.installCodexTitle')}</h3>
    </header>
    <p id={descriptionId} className="px-5 pb-5 pt-2 text-sm leading-6 text-muted-foreground">
      {t(rotate ? 'ai.rotateTokenDescription' : 'ai.installCodexDescription')}
    </p>
    {error && <p role="alert" className="px-5 pb-4 text-xs text-destructive">{error}</p>}
    <footer className="flex justify-end gap-2 border-t border-border bg-muted/20 px-5 py-3">
      <button type="button" onClick={() => dialog.current?.close()} disabled={busy}
        className="h-8 rounded border border-border px-3 text-xs hover:bg-muted disabled:opacity-50">{t('common.cancel')}</button>
      <button type="button" disabled={busy || !available} onClick={async () => { if (await onConfirm()) dialog.current?.close(); }}
        className={`flex h-8 items-center gap-1.5 rounded px-3 text-xs font-medium disabled:opacity-50 ${rotate ? 'bg-destructive text-destructive-foreground hover:bg-destructive/90' : 'bg-primary text-primary-foreground hover:bg-primary/90'}`}>
        {busy ? <Loader2 size={14} className="animate-spin" aria-hidden="true" /> : rotate ? <RefreshCw size={14} aria-hidden="true" /> : <Plug size={14} aria-hidden="true" />}
        {t(rotate ? (busy ? 'ai.rotatingToken' : 'ai.rotateTokenConfirm') : (busy ? 'ai.installingToCodex' : 'ai.installCodexConfirm'))}
      </button>
    </footer>
  </dialog>;
}

export function AiIntegrationSettings({
  settings,
  models,
  onAiEnabledChange,
  onAgyEnabledChange,
  onPolishModelChange,
}: AiIntegrationSettingsProps) {
  const { t } = useTranslation();
  const [info, setInfo] = useState<McpConnectionInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [connectionError, setConnectionError] = useState<string | null>(null);
  const [showToken, setShowToken] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);
  const [confirmation, setConfirmation] = useState<McpConfirmation | null>(null);
  const [isRotating, setIsRotating] = useState(false);
  const [isInstalling, setIsInstalling] = useState(false);
  const [isInstalledInCodex, setIsInstalledInCodex] = useState(false);
  const sequence = useRef(0);
  const brokerOperation = useRef(false);

  const refreshConnection = useCallback(async () => {
    const request = ++sequence.current;
    try {
      const next = await invoke<McpConnectionInfo>('get_mcp_connection_info');
      if (request === sequence.current) {
        setInfo(next);
        setConnectionError(null);
      }
      return next;
    } catch (reason) {
      if (request === sequence.current) {
        setInfo(null);
        setConnectionError(localizeAppError(reason));
      }
      return null;
    }
  }, []);
  useEffect(() => {
    void refreshConnection();
    const timer = window.setInterval(() => {
      if (!brokerOperation.current) void refreshConnection();
    }, 4000);
    return () => { sequence.current += 1; window.clearInterval(timer); };
  }, [refreshConnection]);

  const brokerAvailable = info?.brokerAvailable === true && info.brokerStatus === 'available';
  const brokerStatus = info?.brokerStatus === 'starting' || info?.brokerStatus === 'occupied' ? info.brokerStatus : 'unavailable';
  const copyValue = async (key: 'endpoint' | 'token' | 'config') => {
    try {
      const fresh = await refreshConnection();
      if (!fresh?.brokerAvailable || fresh.brokerStatus !== 'available') return;
      await navigator.clipboard.writeText(key === 'endpoint' ? fresh.endpoint : key === 'token' ? fresh.access_token : fresh.codex_config);
      setCopied(key);
      window.setTimeout(() => setCopied(current => current === key ? null : current), 1500);
    } catch (reason) {
      setError(localizeAppError(reason));
    }
  };

  const copyIcon = (key: string) => (
    copied === key ? <Check size={14} /> : <Copy size={14} />
  );

  const rotateToken = async () => {
    if (!brokerAvailable || brokerOperation.current) return false;
    brokerOperation.current = true;
    setIsRotating(true);
    setError(null);
    try {
      const fresh = await refreshConnection();
      if (!fresh?.brokerAvailable || fresh.brokerStatus !== 'available') return false;
      const nextInfo = await invoke<McpConnectionInfo>('rotate_mcp_access_token');
      setInfo(nextInfo);
      setShowToken(true);
      setCopied(null);
      setIsInstalledInCodex(false);
      return true;
    } catch (reason) {
      setError(t('ai.rotateTokenFailed', { error: localizeAppError(reason) }));
      return false;
    } finally {
      brokerOperation.current = false;
      setIsRotating(false);
    }
  };

  const installIntoCodex = async () => {
    if (!brokerAvailable || brokerOperation.current) return false;
    brokerOperation.current = true;
    setIsInstalling(true);
    setError(null);
    try {
      const fresh = await refreshConnection();
      if (!fresh?.brokerAvailable || fresh.brokerStatus !== 'available') return false;
      await invoke('install_mcp_into_codex');
      setIsInstalledInCodex(true);
      return true;
    } catch (reason) {
      setError(t('ai.installCodexFailed', { error: localizeAppError(reason) }));
      return false;
    } finally {
      brokerOperation.current = false;
      setIsInstalling(false);
    }
  };

  return <div className="space-y-5" data-ai-integration-settings>
    <section className="rounded-md border border-border bg-background p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex items-start gap-2.5">
          <Sparkles size={16} className="mt-0.5 shrink-0 text-primary" />
          <div>
            <h3 className="text-sm font-medium">{t('ai.support')}</h3>
            <p className="mt-1 text-xs leading-5 text-muted-foreground">
              {t('ai.supportDescription')}
            </p>
          </div>
        </div>
        <label className="flex shrink-0 cursor-pointer items-center gap-2 text-xs">
          <input
            type="checkbox"
            checked={settings.enabled}
            onChange={event => onAiEnabledChange(event.target.checked)}
            className="h-4 w-4 accent-primary"
          />
          {t('ai.enableSupport')}
        </label>
      </div>

      <AiRuntimeSettings settings={settings} models={models} onAgyEnabledChange={onAgyEnabledChange}
        onPolishModelChange={onPolishModelChange} />
      <IllustrationNotificationSettings />
    </section>

    <section className="border-t border-border pt-5">
      <div className="mb-4 flex items-start gap-2.5">
        <Plug size={16} className="mt-0.5 shrink-0 text-muted-foreground" />
        <div>
          <h3 className="text-sm font-medium">{t('ai.mcpTitle')}</h3>
          <p className="mt-1 text-xs leading-5 text-muted-foreground">{t('ai.mcpDescription')}</p>
        </div>
      </div>

      {!info && !connectionError && (
        <div className="h-24 flex items-center justify-center text-muted-foreground">
          <Loader2 size={20} className="animate-spin" />
        </div>
      )}

      {(connectionError || error) && (
        <div className="text-xs text-red-500 border border-red-500/30 bg-red-500/10 rounded p-3">
          {t('ai.connectionFailed', { error: connectionError || error })}
        </div>
      )}

      {(!brokerAvailable && (info || connectionError)) && (
        <div className="flex items-start gap-2 rounded-md border border-border bg-muted/30 px-3 py-2"
          role="status" data-mcp-broker-status={brokerStatus}>
          <p className="min-w-0 flex-1 text-xs leading-5 text-muted-foreground">{t(`ai.brokerStatus.${brokerStatus}`)}</p>
          <button type="button" className="flex shrink-0 items-center gap-1 rounded-md border border-border px-2 py-1 text-xs hover:bg-muted"
            data-mcp-refresh onClick={() => { void refreshConnection(); }}>
            <RefreshCw size={12} />{t('studio.retry')}
          </button>
        </div>
      )}

      {info && brokerAvailable && (
        <div className="space-y-5" data-mcp-broker-status="available">
          <p className="text-xs leading-5 text-muted-foreground">{t('ai.multiProjectMcp')}</p>
          <div>
            <div className="flex items-center justify-between mb-1.5">
              <label className="text-xs font-medium">{t('ai.endpoint')}</label>
              <button
                type="button"
                onClick={() => { void copyValue('endpoint'); }}
                className="p-1.5 rounded hover:bg-muted text-muted-foreground hover:text-foreground"
                title={t('ai.copy')}
              >
                {copyIcon('endpoint')}
              </button>
            </div>
            <input
              readOnly
              value={info.endpoint}
              className="w-full h-9 rounded border border-border bg-muted/30 px-3 font-mono text-xs outline-none"
            />
          </div>

          <div>
            <div className="flex items-center justify-between mb-1.5">
              <label className="text-xs font-medium">{t('ai.accessToken')}</label>
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => setShowToken(current => !current)}
                  className="p-1.5 rounded hover:bg-muted text-muted-foreground hover:text-foreground"
                  title={showToken ? t('ai.hideToken') : t('ai.showToken')}
                >
                  {showToken ? <EyeOff size={14} /> : <Eye size={14} />}
                </button>
                <button
                  type="button"
                  onClick={() => { void copyValue('token'); }}
                  className="p-1.5 rounded hover:bg-muted text-muted-foreground hover:text-foreground"
                  title={t('ai.copy')}
                >
                  {copyIcon('token')}
                </button>
                <button
                  type="button"
                  onClick={() => { setError(null); setConfirmation('rotate'); }}
                  disabled={isRotating}
                  className="p-1.5 rounded hover:bg-muted text-muted-foreground hover:text-foreground disabled:opacity-50"
                  title={t('ai.rotateToken')}
                >
                  <RefreshCw size={14} className={isRotating ? 'animate-spin' : undefined} />
                </button>
              </div>
            </div>
            <input
              readOnly
              type={showToken ? 'text' : 'password'}
              value={info.access_token}
              className="w-full h-9 rounded border border-border bg-muted/30 px-3 font-mono text-xs outline-none"
            />
          </div>

          <div>
            <div className="flex items-center justify-between mb-1.5">
              <label className="text-xs font-medium">{t('ai.codexConfig')}</label>
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => { setError(null); setConfirmation('install'); }}
                  disabled={isInstalling}
                  className="h-7 px-2 rounded border border-border text-xs font-medium flex items-center gap-1.5 hover:bg-muted disabled:opacity-50"
                >
                  {isInstalling ? <Loader2 size={14} className="animate-spin" aria-hidden="true" /> : <Plug size={14} aria-hidden="true" />}
                  {isInstalling ? t('ai.installingToCodex') : t('ai.installToCodex')}
                </button>
                <button
                  type="button"
                  onClick={() => { void copyValue('config'); }}
                  className="p-1.5 rounded hover:bg-muted text-muted-foreground hover:text-foreground"
                  title={t('ai.copy')}
                >
                  {copyIcon('config')}
                </button>
              </div>
            </div>
            <textarea
              readOnly
              value={info.codex_config}
              className="w-full h-28 resize-none rounded border border-border bg-muted/30 p-3 font-mono text-xs outline-none"
            />
            {isInstalledInCodex && (
              <p className="mt-2 flex items-center gap-1.5 text-xs text-emerald-600">
                <Check size={14} />
                {t('ai.installedInCodex')}
              </p>
            )}
          </div>

          <p className="text-xs text-muted-foreground leading-5">
            {t('ai.securityNote')}
          </p>
        </div>
      )}
    </section>
    {confirmation && <McpConfirmationDialog kind={confirmation} available={brokerAvailable}
      busy={isRotating || isInstalling} error={error}
      onConfirm={confirmation === 'rotate' ? rotateToken : installIntoCodex} onClose={() => setConfirmation(null)} />}
  </div>;
}
