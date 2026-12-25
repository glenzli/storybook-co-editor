import { invoke } from '@tauri-apps/api/core';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

type Permission = 'unsupported' | 'notDetermined' | 'denied' | 'granted';

export function IllustrationNotificationSettings() {
  const { t } = useTranslation();
  const [permission, setPermission] = useState<Permission | null>(null);
  const [requesting, setRequesting] = useState(false);
  const [failed, setFailed] = useState(false);
  const sequence = useRef(0);
  const requestingRef = useRef(false);

  useEffect(() => {
    const refresh = async () => {
      if (requestingRef.current) return;
      const id = sequence.current += 1;
      try {
        const state = await invoke<Permission>('get_illustration_notification_permission');
        if (sequence.current === id) {
          setPermission(state);
          setFailed(false);
        }
      } catch {
        // Until support is confirmed, there is no notification setting to expose.
      }
    };
    void refresh();
    window.addEventListener('focus', refresh);
    return () => {
      sequence.current += 1;
      window.removeEventListener('focus', refresh);
    };
  }, []);

  if (permission === null || permission === 'unsupported') return null;

  const requestPermission = async () => {
    if (permission !== 'notDetermined' || requestingRef.current) return;
    requestingRef.current = true;
    setRequesting(true);
    setFailed(false);
    const id = sequence.current += 1;
    try {
      const state = await invoke<Permission>('request_illustration_notification_permission');
      if (sequence.current === id) setPermission(state);
    } catch {
      if (sequence.current === id) setFailed(true);
    } finally {
      requestingRef.current = false;
      if (sequence.current === id) setRequesting(false);
    }
  };

  const status = failed ? 'failed' : permission === 'notDetermined' ? null : permission;
  return <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3"
    data-ai-illustration-notifications={permission}>
    <span className="text-sm font-medium">{t('ai.illustrationNotifications.label')}</span>
    {permission === 'notDetermined' && <button type="button" data-ai-request-illustration-notifications
      disabled={requesting} onClick={() => { void requestPermission(); }}
      className="rounded border border-border px-2.5 py-1 text-xs hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary disabled:opacity-50">
      {t('ai.illustrationNotifications.allow')}
    </button>}
    {status && <span role="status" data-ai-illustration-notifications-status className="text-xs text-muted-foreground">
      {t(`ai.illustrationNotifications.${status}`)}
    </span>}
  </div>;
}
