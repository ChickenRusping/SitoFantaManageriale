import { useCallback, useEffect, useRef, useState } from 'react';
import { withStartupDeadline } from './service-status.js';

const initial = { data: null, done: 0, error: false, recovering: false };

export function usePageData(total, load, enabled = true, scope = null) {
  const request = useRef(0);
  const [state, setState] = useState(null);

  const refresh = useCallback(async () => {
    const id = ++request.current;
    let done = 0;
    setState(previous => {
      const current = previous?.load === load && previous.scope === scope ? previous : initial;
      return { ...current, load, scope, done: 0, error: false, recovering: current.error || current.recovering };
    });

    async function read(fetchData) {
      if (request.current !== id) throw new DOMException('Caricamento superato', 'AbortError');
      const value = await fetchData();
      done += 1;
      if (request.current === id) setState(previous => ({ ...previous, done }));
      return value;
    }

    try {
      const data = await withStartupDeadline(Promise.resolve().then(() => load(read)));
      if (request.current === id) setState({ data, load, scope, done: total, error: false, recovering: false });
    } catch (error) {
      if (request.current !== id) return;
      request.current++;
      console.warn('FCM: caricamento dati non riuscito', error);
      setState(previous => ({ ...previous, error: true }));
    }
  }, [load, scope, total]);

  const invalidate = useCallback(() => { request.current++; }, []);
  useEffect(() => {
    if (!enabled) return;
    let active = true;
    queueMicrotask(() => { if (active) refresh(); });
    return () => {
      active = false;
      invalidate();
    };
  }, [enabled, invalidate, refresh]);

  const current = enabled && state?.load === load && state.scope === scope ? state : initial;
  return { ...current, total, refresh };
}

export function hasPendingPageData(...sources) {
  return sources.some(source => source.error || source.recovering || source.data === null);
}
