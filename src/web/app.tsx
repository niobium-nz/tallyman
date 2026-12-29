import { useState, type CSSProperties } from 'react';
import type { Grid, GridPoint } from '../shared/contracts';
import { dateLabel, isStale, percentage, pointLabel, pointSymbol, rankBand, type Selection } from './model';
import { useDashboard } from './use-dashboard';

function RefreshIcon() {
  return <svg viewBox="0 0 20 20" width="17" height="17" fill="none" aria-hidden="true"><path d="M16 7a6.5 6.5 0 1 0 .3 5M16 3v4h-4" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" /></svg>;
}
function Metric({ label, value, note, featured = false }: { label: string; value: string; note: string; featured?: boolean }) {
  return <article className={`metric ${featured ? 'metric-featured' : ''}`}><h3>{label}</h3><p className="metric-value">{value}</p><p className="metric-note">{note}</p></article>;
}
export function PointDetails({ point }: { point: GridPoint | undefined }) {
  if (!point) return <p>No point selected.</p>;
  return <section className="point-details" aria-labelledby="point-heading" aria-live="polite" aria-atomic="true">
    <p className="eyebrow">POINT DETAILS</p><h3 id="point-heading">Point {point.pointIndex}</h3>
    <div className={`point-result ${rankBand(point)}`}><span>{pointSymbol(point)}</span><strong>{pointLabel(point)}</strong></div>
    <dl><div><dt>Grid position</dt><dd>Row {point.row + 1}, column {point.column + 1}</dd></div>
      <div><dt>Coordinates</dt><dd>{point.latitude.toFixed(5)}, {point.longitude.toFixed(5)}</dd></div>
      <div><dt>Observed</dt><dd>{dateLabel(point.observedAt)}</dd></div></dl>
    {point.state === 'unknown' && <p className="point-explanation">The request outcome could not be confirmed. This point is unmeasured and contributes nothing to rank metrics.</p>}
    {point.outcome === 'not_found' && <p className="point-explanation">A successful measurement found no match in the first 20 organic results. Its rank score is 21.</p>}
    {point.state === 'failed' && <p className="point-explanation">This measurement failed. It is excluded from rank metrics, not treated as a low ranking.</p>}
  </section>;
}

export function Measurement({ grid }: { grid: Grid }) {
  const [view, setView] = useState<'grid' | 'table'>('grid');
  const [selected, setSelected] = useState<number | null>(null);
  const ordered = [...grid.points].sort((a, b) => a.pointIndex - b.pointIndex);
  const point = ordered.find(p => p.pointIndex === selected) ?? ordered.find(p => p.pointIndex === Math.floor(grid.gridSize ** 2 / 2)) ?? ordered[0];
  const byIndex = new Map(ordered.map(p => [p.pointIndex, p]));
  const excluded = grid.gridSize ** 2 - grid.points.length;
  const summary = grid.summary;
  return <>
    <div className="metrics" aria-label="Measurement summary">
      <Metric label={summary.complete ? 'Mean rank score' : 'Mean rank score · partial'} value={summary.meanRankScore?.toFixed(1) ?? '—'} note="Lower is better · not found scores 21" featured />
      <Metric label="In the top 3" value={percentage(summary.top3Rate)} note="Share of measured points" />
      <Metric label="In the top 10" value={percentage(summary.top10Rate)} note="Share of measured points" />
      <Metric label="Measurement coverage" value={`${summary.measuredCount} / ${summary.expectedCount}`} note={summary.complete ? 'Every included point measured' : `${summary.expectedCount - summary.measuredCount} points still unmeasured`} />
    </div>
    <section className="measurement-panel" aria-labelledby="grid-heading">
      <div className="panel-heading"><div><p className="eyebrow">THE LOCAL PICTURE</p><h2 id="grid-heading">{grid.keyword.term}</h2><p className="muted">{grid.gridSize} × {grid.gridSize} grid <span aria-hidden="true">·</span> {grid.spacingMetres.toLocaleString('en-NZ')} m between points</p></div>
        <div className="view-switch" role="group" aria-label="Measurement display"><button type="button" aria-pressed={view === 'grid'} onClick={() => setView('grid')}>Grid</button><button type="button" aria-pressed={view === 'table'} onClick={() => setView('table')}>Table</button></div>
      </div>
      <div className="measurement-body"><div className="visual-area">
        {view === 'grid' ? <>
          <div className="grid-orientation"><span aria-hidden="true">↑</span> N <span className="orientation-note">Schematic view · north up</span></div>
          <div className="rank-grid" style={{ '--grid-size': grid.gridSize } as CSSProperties} role="group" aria-label={`${grid.gridSize} by ${grid.gridSize} geographic ranking grid, north at top`}>
            {Array.from({ length: grid.gridSize ** 2 }, (_, index) => {
              const item = byIndex.get(index);
              return item ? <button type="button" key={index} className={`grid-point ${rankBand(item)}`} aria-pressed={point?.pointIndex === index}
                aria-label={`Point ${index}: ${pointLabel(item)}`} onClick={() => setSelected(index)}><span>{pointSymbol(item)}</span><small>{index}</small></button>
                : <span key={index} className="grid-point excluded" role="img" aria-label={`Point ${index}: excluded from this measurement`} title={`Point ${index}: excluded`}><span>×</span><small>{index}</small></span>;
            })}
          </div><div className="grid-scale"><span>W</span><span>{((grid.gridSize - 1) * grid.spacingMetres / 1000).toLocaleString('en-NZ')} km across</span><span>E</span></div>
        </> : <div className="table-scroll" tabIndex={0} role="region" aria-label="Ranking observations table"><table><caption className="sr-only">Included measurement points. Point indexes remain stable when other points are excluded.</caption><thead><tr><th scope="col">Point</th><th scope="col">Result</th><th scope="col">Coordinates</th><th scope="col">Observed, Auckland</th></tr></thead>
          <tbody>{ordered.map(item => <tr key={item.pointIndex} className={point?.pointIndex === item.pointIndex ? 'selected-row' : ''}><th scope="row"><button type="button" className="table-point" onClick={() => setSelected(item.pointIndex)} aria-label={`Inspect point ${item.pointIndex}`}>{item.pointIndex}</button></th><td><span className={`table-result ${rankBand(item)}`}>{pointLabel(item)}</span></td><td className="coordinates">{item.latitude.toFixed(5)}<br />{item.longitude.toFixed(5)}</td><td>{item.observedAt ? dateLabel(item.observedAt) : 'Unmeasured'}</td></tr>)}</tbody></table></div>}
        <ul className="legend" aria-label="Rank legend"><li><i className="top-three" />1-3</li><li><i className="top-ten" />4-10</li><li><i className="ranked" />11-20</li><li><i className="not-found" />20+ not found</li><li><i className="unmeasured" />? / ! unmeasured</li><li><i className="pending" />· awaiting result</li>{excluded > 0 && <li><i className="excluded" />× excluded ({excluded})</li>}</ul>
      </div><aside className="measurement-aside"><PointDetails point={point} /><div className="reading-note"><h3>Reading this grid</h3><p>Each point is one local search observation. The small number is its permanent point index.</p><p>Unknown and failed requests are unmeasured. Excluded points are outside this measurement.</p></div></aside></div>
      <footer className="panel-footer"><span>{summary.complete ? 'Complete coverage' : 'Partial coverage: metrics use measured points only'}</span><span>{grid.source === 'fixture' ? 'Synthetic fixture data' : 'Source: DataForSEO · Google Maps'}</span></footer>
    </section>
  </>;
}

export function App() {
  const [selection, setSelection] = useState<Selection>({ businessId: '', keywordTerm: '', measurement: 'latest-complete' });
  const { data, failure, loading, refresh } = useDashboard(selection);
  const grid = data?.grid, current = data?.current;
  const latestDifferent = current && current.id !== data?.scan?.id;
  const stale = data?.business?.lastCompleteAt && isStale(data.business.lastCompleteAt);
  const change = (next: Partial<Selection>) => setSelection(previous => ({ ...previous, ...next }));
  const service = data?.status?.service;
  return <div className="app-shell">
    <a className="skip-link" href="#main">Skip to dashboard</a>
    <header className="site-header"><a className="brand" href="/" aria-label="Tallyman home">tallyman<span>.</span></a><span className="header-caption">A little more local perspective.</span><span className="private-badge"><svg viewBox="0 0 16 16" width="13" height="13" fill="none" aria-hidden="true"><rect x="3" y="7" width="10" height="7" rx="2" stroke="currentColor" /><path d="M5 7V5a3 3 0 0 1 6 0v2" stroke="currentColor" /></svg>Private workspace</span></header>
    <main id="main"><div className="page-heading"><div><p className="eyebrow">LOCAL SEARCH, MEASURED</p><h1>Your place in the picture.</h1><p className="intro">A point-by-point view of your Google Maps visibility.</p></div><div className="service-label"><span className={`status-dot ${service ?? 'unknown'}`} /><span>{service === 'healthy' ? 'Collection active' : service === 'paused' ? 'Collection paused' : service === 'degraded' ? 'Collection needs attention' : data ? 'Service status unavailable' : 'Checking service'}</span></div></div>
      {failure === 'session' ? <section className="empty-panel" role="alert"><div className="empty-symbol" aria-hidden="true">↗</div><p className="eyebrow">SESSION ENDED</p><h2>Let’s get you signed in.</h2><p>Your private results have been cleared from this view. Sign in again to continue.</p><a className="primary-button" href="/">Sign in again</a></section> : <>
        <form className="filters" aria-label="Dashboard filters" onSubmit={event => event.preventDefault()}>
          <label><span>Business</span><select value={data?.business?.id ?? selection.businessId} disabled={!data?.businesses.length || loading} onChange={event => change({ businessId: event.target.value, keywordTerm: '', measurement: 'latest-complete' })}>{data?.businesses.length ? data.businesses.map(b => <option key={b.id} value={b.id}>{b.name}</option>) : <option value="">{loading ? 'Loading businesses…' : 'No business available'}</option>}</select></label>
          <label><span>Search term</span><select value={data?.keyword?.term ?? ''} disabled={!data?.keywords.length || loading} onChange={event => change({ keywordTerm: event.target.value })}>{data?.keywords.length ? data.keywords.map(k => <option key={k.id} value={k.term}>{k.term}</option>) : <option value="">Choose a measurement</option>}</select></label>
          <label className="measurement-filter"><span>Measurement</span><select value={selection.measurement} disabled={!data?.scans.length || loading} onChange={event => change({ measurement: event.target.value })}><option value="latest-complete">Latest complete</option><option value="current">Latest run (including partial)</option>{data?.scans.length ? <optgroup label="Recent measurements">{data.scans.map(scan => <option key={scan.id} value={scan.id}>{dateLabel(scan.scheduledAt, false)} · {scan.state}</option>)}</optgroup> : null}</select></label>
          <button type="button" className="refresh-button" onClick={refresh} disabled={loading} aria-label={loading ? 'Refreshing saved observations' : 'Refresh saved observations'}><RefreshIcon /><span>{loading ? 'Checking' : 'Refresh'}</span></button>
        </form><div className="live-message sr-only" aria-live="polite">{loading ? 'Loading saved observations.' : failure ? 'The latest refresh could not be completed.' : 'Saved observations loaded.'}</div>
        {failure && <div className="notice notice-warning" role="alert"><strong>{failure === 'invalid' ? 'We could not verify the latest response.' : 'The latest refresh did not arrive.'}</strong><span>{grid && data ? `Your last loaded measurement is still shown. Last checked ${dateLabel(new Date(data.checkedAt).toISOString())}.` : 'The data service is unavailable. Please try Refresh again.'}</span></div>}
        {grid?.source === 'fixture' && <div className="notice fixture-notice"><strong>Synthetic preview</strong><span>These are fixture observations for testing, not real Google Maps rankings.</span></div>}
        {stale && <div className="notice notice-warning"><strong>Your last complete measurement is over eight days old.</strong><span>Latest success: {dateLabel(data!.business!.lastCompleteAt)}. Rankings may have changed since then.</span></div>}
        {latestDifferent && <div className="notice current-notice"><div><strong>{current.state === 'running' || current.state === 'planned' ? 'A newer measurement is collecting.' : current.state === 'partial' ? 'The latest measurement is incomplete.' : current.state === 'cancelled' ? 'The latest measurement was cancelled.' : 'A newer complete measurement is available.'}</strong><span>{current.measuredJobs} of {current.expectedJobs} observations measured. {grid ? 'Your selected history remains on display.' : 'You can inspect the available observations.'}</span></div><button type="button" className="text-button" onClick={() => change({ measurement: 'current' })} disabled={loading}>View latest run <span aria-hidden="true">↗</span></button></div>}
        {grid && data?.scan ? <><div className="measurement-meta"><span><span className={`completion-dot ${grid.summary.complete ? 'complete' : 'partial'}`} />{grid.summary.complete ? 'Complete keyword grid' : 'Partial keyword grid'} <span className="muted">· {dateLabel(data.scan.scheduledAt)}</span></span><span className="muted">Auckland time (Pacific/Auckland)</span></div><Measurement grid={grid} /><div className="measurement-footnote"><p>Measurement window: {dateLabel(data.scan.scheduledAt)} to {dateLabel(data.scan.finishedAt ?? data.scan.deadlineAt)}{data.scan.finishedAt ? '' : ' (deadline)'}.</p><p>Last complete run: {dateLabel(data.business?.lastCompleteAt ?? null)}.</p></div></>
          : loading && !data ? <section className="empty-panel loading-panel" aria-busy="true"><div className="empty-symbol" aria-hidden="true">···</div><h2>Finding your local picture.</h2><p>Loading saved measurements.</p></section>
          : !failure ? <section className="empty-panel"><div className="empty-symbol" aria-hidden="true">⌖</div><p className="eyebrow">ROOM FOR PERSPECTIVE</p><h2>{data?.business ? 'No complete measurement yet.' : 'Your first local picture starts here.'}</h2><p>{data?.business ? data.historyTruncated && data.business.lastCompleteScanId ? 'The latest complete run is outside the loaded history. Choose a recent run to inspect its coverage.' : 'Saved results will appear after a measurement completes. You can inspect a current run while it is collecting.' : 'There are no tracked businesses in this workspace yet. Once the first business is configured, its saved measurements will appear here.'}</p>{current && selection.measurement !== 'current' && <button type="button" className="primary-button" onClick={() => change({ measurement: 'current' })}>View current measurement</button>}</section> : null}
      </>}
      <footer className="site-footer"><span>Measured locally. Seen clearly.</span><span>Read-only dashboard · refreshes every 60 seconds while visible</span></footer>
    </main>
  </div>;
}
