import { useCallback, useEffect, useRef, useState } from 'react';
import { DashboardError, loadDashboard, POLL_INTERVAL, type DashboardData, type FailureKind, type Selection } from './model';

export function useDashboard(selection: Selection) {
  const [data, setData] = useState<DashboardData | null>(null);
  const [failure, setFailure] = useState<FailureKind | null>(null);
  const [loading, setLoading] = useState(true);
  const [revision, setRevision] = useState(0);
  const previous = useRef(selection);
  const refresh = useCallback(() => setRevision(value => value + 1), []);
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let running = false, expired = false, lastStarted = 0;
    if (previous.current.businessId !== selection.businessId || previous.current.keywordTerm !== selection.keywordTerm || previous.current.measurement !== selection.measurement) setData(null);
    previous.current = selection; setFailure(null);
    async function update() {
      if (controller.signal.aborted || running || expired) return;
      if (document.hidden) { timer = setTimeout(update, POLL_INTERVAL); return; }
      running = true; lastStarted = Date.now(); setLoading(true);
      try {
        const next = await loadDashboard(selection, controller.signal);
        if (!controller.signal.aborted) { setData(next); setFailure(null); }
      } catch (error) {
        if (!controller.signal.aborted) {
          const kind = error instanceof DashboardError ? error.kind : 'unavailable';
          expired = kind === 'session'; setFailure(kind);
          // Do not retain private observations after an authentication failure.
          if (expired) setData(null);
        }
      } finally {
        running = false;
        if (!controller.signal.aborted) { setLoading(false); if (!expired) timer = setTimeout(update, POLL_INTERVAL); }
      }
    }
    const onVisible = () => {
      if (!document.hidden && !running && !expired && Date.now() - lastStarted >= POLL_INTERVAL) { clearTimeout(timer); void update(); }
    };
    document.addEventListener('visibilitychange', onVisible); void update();
    return () => { controller.abort(); clearTimeout(timer); document.removeEventListener('visibilitychange', onVisible); };
  }, [selection.businessId, selection.keywordTerm, selection.measurement, revision]);
  return { data, failure, loading, refresh };
}
