import { useEffect, useState } from 'react';
import { checkPublicationWatermark } from './watermark';

type Availability = { status: 'checking' | 'ready' } | { status: 'unavailable'; reason: unknown };

export function useWatermarkAvailability() {
  const [availability, setAvailability] = useState<Availability>({ status: 'checking' });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    void checkPublicationWatermark().then(() => {
      if (active) setAvailability({ status: 'ready' });
    }, reason => {
      if (active) setAvailability({ status: 'unavailable', reason });
    });
    return () => { active = false; };
  }, [attempt]);
  return {
    availability,
    refresh: () => {
      setAvailability({ status: 'checking' });
      setAttempt(previous => previous + 1);
    },
  };
}
