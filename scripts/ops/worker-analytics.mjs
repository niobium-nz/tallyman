// Opt-in read-only Worker HTTP fetch-handler invocation estimates, not billing.
const ENDPOINT = 'https://api.cloudflare.com/client/v4/graphql';
const LIMIT = 2048, MAX_BYTES = 1_048_576, DAY = 86400;
const nowSeconds = () => Math.floor(Date.now() / 1000);
const object = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const exact = (v, keys) => object(v) && Object.keys(v).sort().join(',') === [...keys].sort().join(',');
const integer = v => Number.isSafeInteger(v) && v >= 0;
const id = v => typeof v === 'string' && /^[a-f0-9]{32}$/i.test(v);
const tag = v => typeof v === 'string' && /^[A-Za-z0-9_-]{8,128}$/.test(v);
const uuid = v => typeof v === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(v);
const unknown = reason => ({ value: null, reason });
const known = value => ({ value, reason: null });
const bothUnknown = reason => ({ owned: unknown(reason), account: unknown(reason) });
function utcMinute(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00(?:\.000)?Z$/.test(value)) return NaN;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString() === (value.endsWith('.000Z') ? value : value.slice(0,-1)+'.000Z') ? ms/1000 : NaN;
}
function body(accountId, workerName, scriptTag, start, end) {
  const from = JSON.stringify(new Date(start*1000).toISOString()), to = JSON.stringify(new Date(end*1000).toISOString());
  const window = `datetime_geq: ${from}, datetime_lt: ${to}`;
  // Do not filter out status 0 (no response), non-2xx or older versions.
  // Unknown-event probes are bounded to one group; a returned row is ambiguity.
  return {
    query: `query TallymanWorkerFetchUsage($accountTag: string!, $workerName: string!, $scriptTag: string!) {
      viewer { accounts(filter: { accountTag: $accountTag }) {
        owned: workersInvocationsAdaptive(limit: ${LIMIT}, filter: {
          scriptName: $workerName, scriptTag: $scriptTag, eventType: "fetch", ${window} }) {
          sum { requests } avg { sampleInterval }
          dimensions { datetimeMinute eventType httpResponseStatus scriptName scriptTag scriptVersion }
        }
        accountTotals: workersInvocationsAdaptive(limit: ${LIMIT}, filter: { eventType: "fetch", ${window} }) {
          sum { requests } avg { sampleInterval }
          dimensions { datetimeMinute eventType httpResponseStatus }
        }
        ownedUnknown: workersInvocationsAdaptive(limit: 1, filter: {
          scriptName: $workerName, scriptTag: $scriptTag, eventType: "unknown", ${window} }) {
          dimensions { eventType } sum { requests }
        }
        accountUnknown: workersInvocationsAdaptive(limit: 1, filter: { eventType: "unknown", ${window} }) {
          dimensions { eventType } sum { requests }
        }
      } }
    }`.replace(/\s+/g,' ').trim(), variables: { accountTag: accountId, workerName, scriptTag },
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
function aggregate(rows, unknownRows, start, end, identity) {
  if (!Array.isArray(rows) || rows.length === 0 || rows.length >= LIMIT ||
      !Array.isArray(unknownRows) || unknownRows.length !== 0) return unknown('incomplete');
  const seen = new Set(); let total = 0;
  for (const row of rows) {
    const dims = row?.dimensions, sum = row?.sum, avg = row?.avg;
    const keys = ['datetimeMinute','eventType','httpResponseStatus',...(identity ? ['scriptName','scriptTag','scriptVersion'] : [])];
    if (!exact(row,['dimensions','sum','avg']) || !exact(dims,keys) ||
      dims.eventType !== 'fetch' || !(dims.httpResponseStatus === 0 ||
        (integer(dims.httpResponseStatus) && dims.httpResponseStatus >= 100 && dims.httpResponseStatus <= 599)) ||
      (identity && (dims.scriptName !== identity.workerName || dims.scriptTag !== identity.scriptTag || !uuid(dims.scriptVersion))) ||
      !exact(sum,['requests']) || !integer(sum.requests) || sum.requests === 0 ||
      !exact(avg,['sampleInterval']) || typeof avg.sampleInterval !== 'number' || !Number.isFinite(avg.sampleInterval) ||
      avg.sampleInterval < 1 || avg.sampleInterval > Number.MAX_SAFE_INTEGER) return unknown('incomplete');
    const minute = utcMinute(dims.datetimeMinute);
    if (!integer(minute) || minute % 60 !== 0 || minute < start || minute >= end) return unknown('incomplete');
    const key = JSON.stringify([minute,dims.httpResponseStatus,identity ? dims.scriptVersion.toLowerCase() : null]);
    if (seen.has(key)) return unknown('incomplete');
    seen.add(key);
    // GraphQL sums are already ABR-adjusted estimates. Never scale by sampleInterval.
    total += sum.requests;
    if (!integer(total)) return unknown('incomplete');
  }
  return total > 0 ? known(total) : unknown('incomplete');
}
export async function readWorkerAnalytics({token,accountId,workerName,scriptTag,now=nowSeconds,fetcher=fetch}) {
  const end=now(), start=Math.floor(end/DAY)*DAY;
  const record=result=>({...result,start,end,observedAt:now()});
  if (!id(accountId) || !['tallyman-staging','tallyman-production'].includes(workerName) || !tag(scriptTag) ||
    typeof token!=='string' || !token.trim() || !integer(end) || end<=start || end>253402300799)
    return record(bothUnknown('incomplete'));
  let data;
  try {
    const signal=AbortSignal.timeout(30000);
    const response=await fetcher(ENDPOINT,{method:'POST',redirect:'error',signal,
      headers:{Authorization:`Bearer ${token}`,Accept:'application/json','Content-Type':'application/json'},
      body:JSON.stringify(body(accountId,workerName,scriptTag,start,end))});
    if (!response.ok || response.redirected || (response.url && response.url!==ENDPOINT)) {
      void response.body?.cancel().catch(()=>undefined);
      return record(bothUnknown(response.status===401 || response.status===403 ? 'permission_denied':'unavailable'));
    }
    try { data=await readBoundedJSON(response,signal); } catch { return record(bothUnknown('incomplete')); }
  } catch { return record(bothUnknown('unavailable')); }
  if (!object(data) || !Object.hasOwn(data,'errors') || !(data.errors===null || (Array.isArray(data.errors)&&data.errors.length===0)))
    return record(bothUnknown('unavailable'));
  const accounts=data.data?.viewer?.accounts;
  if (!Array.isArray(accounts) || accounts.length!==1 || !exact(accounts[0],['owned','accountTotals','ownedUnknown','accountUnknown']))
    return record(bothUnknown('incomplete'));
  const node=accounts[0];
  const owned=aggregate(node.owned,node.ownedUnknown,start,end,{workerName,scriptTag});
  const account=aggregate(node.accountTotals,node.accountUnknown,start,end,null);
  // Independent sampling may differ. Never publish contradictory account totals.
  return record({owned,account:owned.value!==null && account.value!==null && account.value<owned.value ? unknown('incomplete'):account});
}
