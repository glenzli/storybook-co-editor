import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

export function StudioElapsedTime({ startedAt }: { startedAt: number }) {
  const { t } = useTranslation();
  const [now, setNow] = useState(() => performance.now());

  useEffect(() => {
    const timer = window.setInterval(() => setNow(performance.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  const seconds = Math.floor(Math.max(0, now - startedAt) / 1000);
  return <span className="studio-elapsed" aria-hidden="true">{t('ai.imageElapsed', { seconds })}</span>;
}
