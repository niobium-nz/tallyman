import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import './style.css';
function App() {
  const [status, setStatus] = useState('Connecting');
  useEffect(() => {
    const controller = new AbortController();
    void fetch('/api/v1/status', { signal: controller.signal }).then(async response => {
      if (!response.ok || !response.headers.get('content-type')?.includes('application/json')) throw new Error();
      const data: unknown = await response.json();
      if (!data || typeof data !== 'object' || !('service' in data) || typeof data.service !== 'string') throw new Error();
      setStatus(data.service);
    }).catch(() => { if (!controller.signal.aborted) setStatus('Unavailable'); });
    return () => controller.abort();
  }, []);
  return <main><header><span className="brand">tallyman<span>.</span></span><span className="badge">Development</span></header><section><p className="eyebrow">LOCAL SEARCH, MEASURED</p><h1>A clearer view<br />of local rankings.</h1><p className="intro">Your private geo-grid rank tracker.</p><div className="panel"><span className="dot" /><div><h2>Collection is paused</h2><p>Service: {status}. No ranking requests run from this dashboard.</p></div></div><p className="note">The application foundation is ready. The ranking dashboard is being implemented.</p></section></main>;
}
createRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode>);
