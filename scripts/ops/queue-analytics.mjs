// Fixed read-only Cloudflare Analytics query. GraphQL uses HTTP POST even for
// queries; this module accepts no script, mutation, host or arbitrary filter.
const ENDPOINT = 'https://api.cloudflare.com/client/v4/graphql';
const LIMIT = 1441; // UTC minute buckets in one day, plus one truncation sentinel.
const MAX_BYTES = 1_048_576, DAY = 86400;
const nowSeconds = () => Math.floor(Date.now() / 1000);
const object = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const number = v => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= Number.MAX_SAFE_INTEGER;
const integer = v => Number.isSafeInteger(v) && v >= 0;
const id = v => typeof v === 'string' && /^[a-f0-9]{32}$/i.test(v);
const unknown = reason => ({ value: null, reason });
const known = value => ({ value, reason: null });
const bothUnknown = reason => ({ owned: unknown(reason), account: unknown(reason) });
function utcMinute(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00(?:\.000)?Z$/.test(value)) return NaN;
  const milliseconds = Date.parse(value);
  const canonical = value.endsWith('.000Z') ? value : value.slice(0, -1) + '.000Z';
  return Number.isFinite(milliseconds) && new Date(milliseconds).toISOString() === canonical ? milliseconds / 1000 : NaN;
}

// Account and queue use the documented string variables. Inline dates are
// generated exclusively from validated Unix seconds and JSON-escaped, avoiding
// reliance on the conflicting Date/Time variable examples in the Queue docs.
// The official metrics page spells the dimension queueID, but a separately
// authorized, empty-result schema smoke rejected queueID and accepted queueId.
// The wire form below is strict; do not accept both spellings or infer identity.
function requestBody(accountId, queueId, start, end) {
  const from = JSON.stringify(new Date(start * 1000).toISOString());
  const through = JSON.stringify(new Date(end * 1000).toISOString());
  return {
    query: `query TallymanQueueUsage($accountTag: string!, $queueId: string!) {
      viewer { accounts(filter: { accountTag: $accountTag }) {
        owned: queueMessageOperationsAdaptiveGroups(limit: ${LIMIT},
          filter: { queueId: $queueId, datetime_geq: ${from}, datetime_leq: ${through} },
          orderBy: [datetimeMinute_DESC]) {
          sum { billableOperations } dimensions { datetimeMinute queueId }
        }
        accountTotals: queueMessageOperationsAdaptiveGroups(limit: ${LIMIT},
          filter: { datetime_geq: ${from}, datetime_leq: ${through} },
          orderBy: [datetimeMinute_DESC]) {
          sum { billableOperations } dimensions { datetimeMinute }
        }
      } }
    }`.replace(/\s+/g, ' ').trim(),
    variables: { accountTag: accountId, queueId },
  };
}
async function readBoundedJSON(response, signal) {
  if (!response.body) throw new Error('missing_body');
  const reader = response.body.getReader(), decoder = new TextDecoder('utf-8', { fatal: true });
  const abort = () => { void reader.cancel().catch(() => undefined); };
  signal.addEventListener('abort', abort, { once: true });
  let bytes = 0; const parts = [];
  try {
    while (true) {
      if (signal.aborted) throw new Error('response_timeout');
      const item = await reader.read();
      if (signal.aborted) throw new Error('response_timeout');
      if (item.done) break;
      bytes += item.value.byteLength;
      if (bytes > MAX_BYTES) throw new Error('response_too_large');
      parts.push(decoder.decode(item.value, { stream: true }));
    }
    parts.push(decoder.decode());
    return JSON.parse(parts.join(''));
  } catch (error) {
    void reader.cancel().catch(() => undefined); throw error;
  } finally {
    signal.removeEventListener('abort', abort); reader.releaseLock();
  }
}
function aggregate(rows, start, end, queueId = null) {
  // No data is not evidence of zero operations (sampling, delay or access).
  if (!Array.isArray(rows) || !rows.length || rows.length >= LIMIT ||
      rows.length > Math.floor((end - start) / 60) + 1) return unknown('incomplete');
  let total = 0, previous = Infinity;
  for (const row of rows) {
    const dims = row?.dimensions, sum = row?.sum;
    if (!object(row) || !object(dims) || !object(sum) ||
        Object.keys(dims).sort().join(',') !== (queueId === null ? 'datetimeMinute' : 'datetimeMinute,queueId') ||
        (queueId !== null && dims.queueId !== queueId) ||
        Object.keys(sum).join(',') !== 'billableOperations' || !number(sum.billableOperations))
      return unknown('incomplete');
    const minute = utcMinute(dims.datetimeMinute);
    // Descending order is requested, so equal/reordered buckets cannot
    // duplicate or obscure a total; enforce UTC window and exact minute.
    if (!integer(minute) || minute % 60 !== 0 || minute < start || minute > end || minute >= previous)
      return unknown('incomplete');
    previous = minute;
    total += sum.billableOperations;
    if (!number(total)) return unknown('incomplete');
  }
  return known(total);
}
export async function readQueueAnalytics({ token, accountId, queueId, now = nowSeconds, fetcher = fetch }) {
  const end = now(), start = Math.floor(end / DAY) * DAY;
  const record = result => ({ ...result, start, end, observedAt: now() });
  if (!id(accountId) || !id(queueId) || typeof token !== 'string' || !token.trim() ||
      !integer(end) || end <= start || end > 253402300799)
    return record(bothUnknown('incomplete'));
  let data;
  try {
    const signal = AbortSignal.timeout(30000);
    const response = await fetcher(ENDPOINT, {
      method: 'POST', redirect: 'error', signal,
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify(requestBody(accountId, queueId, start, end)),
    });
    if (!response.ok || response.redirected || (response.url && response.url !== ENDPOINT)) {
      void response.body?.cancel().catch(() => undefined);
      return record(bothUnknown(response.status === 401 || response.status === 403 ? 'permission_denied' : 'unavailable'));
    }
    try { data = await readBoundedJSON(response, signal); }
    catch { return record(bothUnknown('incomplete')); }
  } catch { return record(bothUnknown('unavailable')); }
  // GraphQL may respond HTTP 200 with errors or partial data. Never trust it
  // or try another account or data source on failure. Do not surface messages.
  if (!object(data) || !Object.hasOwn(data, 'errors') ||
      !(data.errors === null || (Array.isArray(data.errors) && data.errors.length === 0)))
    return record(bothUnknown('unavailable'));
  const accounts = data.data?.viewer?.accounts;
  // The service requires an exact accountTag filter and disallows multi-
  // account queries; the result must contain precisely that one account node.
  if (!Array.isArray(accounts) || accounts.length !== 1 || !object(accounts[0]) ||
      Object.keys(accounts[0]).sort().join(',') !== 'accountTotals,owned')
    return record(bothUnknown('incomplete'));
  const account = accounts[0];
  const owned = aggregate(account.owned, start, end, queueId);
  const total = aggregate(account.accountTotals, start, end);
  // Independently sampled aggregates need not reconcile exactly. Do not
  // report account headroom from a lower estimate than a known owned subset.
  if (owned.value !== null && total.value !== null && total.value < owned.value)
    return record({ owned, account: unknown('incomplete') });
  return record({ owned, account: total });
}
