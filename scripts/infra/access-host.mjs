// Read-only coverage check for the exact same-origin Access application. The
// API may mirror its legacy domain in a public destination; accept only the
// precise two-field form observed (never paths, alternate hosts or overrides).
export function coversExactHostname(app, hostname) {
  if (typeof hostname !== 'string' || !hostname || !app || app.type !== 'self_hosted' || app.domain !== hostname)
    return false;
  if (Object.hasOwn(app, 'self_hosted_domains')) {
    const domains = app.self_hosted_domains;
    if (!Array.isArray(domains) || !(domains.length === 0 || (domains.length === 1 && domains[0] === hostname)))
      return false;
  }
  if (!Object.hasOwn(app, 'destinations')) return true;
  const rows = app.destinations;
  if (!Array.isArray(rows) || rows.length > 1) return false;
  if (rows.length === 0) return true;
  const row = rows[0];
  return row !== null && typeof row === 'object' && !Array.isArray(row) && Object.keys(row).length === 2 &&
    Object.hasOwn(row, 'type') && row.type === 'public' && Object.hasOwn(row, 'uri') && row.uri === hostname;
}
