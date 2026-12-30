#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { mkdir, writeFile } from 'node:fs/promises';
import {telemetryIngestionEnvelopeConsistent,telemetryIngestionEventConsistent} from './telemetry-ingestion.mjs';
import { SCENARIOS } from './contract.mjs';
import { sha256 } from './evaluate.mjs';
import { gateError, privatePath, readPrivateJSON, writePrivateJSON } from './private-files.mjs';
const DAY = 86400000, PAGE_LIMIT = 2000, MAX_PAGES = 5;
const observedCount = scenario => SCENARIOS[scenario.id] === 'queue' && scenario.expectedInvocations === 'observed';

export function handlerMatches(value, scenarioId) {
  return SCENARIOS[scenarioId] === 'scheduled' ? ['scheduled', 'cron'].includes(value) : value === SCENARIOS[scenarioId];
}
function completeQuery(envelope) {
  if (envelope?.result?.run?.status !== 'COMPLETED') gateError('incomplete_telemetry_query');
  for (const level of [envelope.result.statistics?.abr_level, envelope.result.run.statistics?.abr_level]) {
    // The API documents an empty ABR level as 1; any explicit sampling is unsuitable for individual invocation proof.
    if (level !== undefined && level !== null && level !== 1) gateError('sampled_telemetry_query');
  }
  if(!telemetryIngestionEnvelopeConsistent(envelope))gateError('incomplete_telemetry_query');
}

export function validatePlan(plan, now = Date.now()) {
  if (plan?.schemaVersion !== 1 || Object.keys(plan).sort().join(',') !== 'scenarios,schemaVersion' || !Array.isArray(plan.scenarios) || plan.scenarios.length < 1 || plan.scenarios.length > Object.keys(SCENARIOS).length) gateError('invalid_collection_plan');
  const ids = new Set();
  for (const scenario of plan.scenarios) {
    if (!scenario || Object.keys(scenario).sort().join(',') !== 'expectedInvocations,from,id,to,versionId,workerName' ||
      !Object.hasOwn(SCENARIOS, scenario.id) || ids.has(scenario.id) ||
      !/^tallyman-staging$/.test(scenario.workerName) || typeof scenario.versionId !== 'string' || !/^[a-zA-Z0-9-]{8,128}$/.test(scenario.versionId) ||
      (!observedCount(scenario) && (!Number.isSafeInteger(scenario.expectedInvocations) || scenario.expectedInvocations < 100 || scenario.expectedInvocations > 2000)) ||
      !Number.isSafeInteger(scenario.from) || !Number.isSafeInteger(scenario.to) || scenario.from < now - 7 * DAY || scenario.to > now || scenario.to <= scenario.from) gateError('invalid_collection_plan');
    ids.add(scenario.id);
  }
  return plan;
}

async function boundedBody(response, maximum = 8 * 1024 ** 2) {
  const reader = response.body?.getReader(); if (!reader) gateError('missing_telemetry_body');
  const chunks = []; let size = 0;
  while (true) { const { done, value } = await reader.read(); if (done) break; size += value.byteLength;
    if (size > maximum) { await reader.cancel(); gateError('telemetry_response_too_large'); } chunks.push(value); }
  return { body: JSON.parse(Buffer.concat(chunks)), size };
}

export function normalizeInvocations(events, scenario) {
  if(!events.every(telemetryIngestionEventConsistent))gateError('truncated_telemetry_event');
  const invocations = events.filter(event => event.$metadata?.type === 'cf-worker-event');
  // Count every invocation only after complete pagination. Console/workload records
  // are retained in raw evidence but are not additional Worker invocations.
  if (observedCount(scenario)
    ? invocations.length < 100 || invocations.length > 2000
    : invocations.length !== scenario.expectedInvocations) gateError('invocation_count_mismatch');
  return invocations.map(event => {
    const worker = event.$workers;
    if (worker?.scriptName !== scenario.workerName || worker?.scriptVersion?.id !== scenario.versionId || !handlerMatches(worker?.eventType, scenario.id) || worker?.truncated === true ||
      typeof event.$metadata?.id !== 'string' || !Number.isSafeInteger(event.timestamp) || event.timestamp < scenario.from || event.timestamp > scenario.to ||
      !Number.isInteger(worker?.cpuTimeMs) || worker.cpuTimeMs < 0 || !Number.isFinite(worker?.wallTimeMs) || worker.wallTimeMs < 0 || typeof worker?.outcome !== 'string') gateError('missing_or_mismatched_invocation_metrics');
    return { id: sha256(event.$metadata.requestId ?? worker.requestId ?? event.$metadata.id), versionId: worker.scriptVersion.id,
      at: event.timestamp, cpuMs: worker.cpuTimeMs, wallMs: worker.wallTimeMs, outcome: worker.outcome };
  });
}

// Re-derive samples from the hashed private capture. Editing normalized evidence
// cannot hide failures or turn a truncated capture into complete telemetry.
export function capturedEvents(raw, now = Date.now()) {
  if (raw?.source !== 'cloudflare_workers_logs' || !Number.isSafeInteger(raw.capturedAt) || raw.capturedAt > now ||
    !Array.isArray(raw.pages) || raw.pages.length < 1 || raw.pages.length > MAX_PAGES) gateError('invalid_telemetry_proof');
  validatePlan({ schemaVersion: 1, scenarios: [raw.scenario] }, now);
  if (raw.capturedAt < raw.scenario.to) gateError('telemetry_proof_mismatch');
  const events = [], seen = new Set(); let total;
  for (const envelope of raw.pages) {
    completeQuery(envelope);
    const block = envelope?.result?.events;
    if (envelope?.success !== true || !Number.isSafeInteger(block?.count) || block.count < 0 || block.count > PAGE_LIMIT * MAX_PAGES ||
      !Array.isArray(block.events) || block.events.length > PAGE_LIMIT || (total !== undefined && total !== block.count)) gateError('invalid_telemetry_proof');
    total = block.count;
    for (const event of block.events) {
      if (!telemetryIngestionEventConsistent(event)||typeof event?.$metadata?.id !== 'string' || seen.has(event.$metadata.id)) gateError('invalid_telemetry_proof');
      seen.add(event.$metadata.id); events.push(event);
    }
  }
  if (events.length !== total) gateError('incomplete_telemetry_capture');
  return events;
}

export function verifyCapturedScenario(raw, scenario, now = Date.now()) {
  const events = capturedEvents(raw, now);
  const samples = normalizeInvocations(events, raw.scenario);
  if (['id', 'from', 'to'].some(key => raw.scenario[key] !== scenario[key]) ||
    scenario.expectedInvocations !== samples.length) gateError('telemetry_proof_mismatch');
  const canonical = rows => rows.map(row => [row.id, row.versionId, row.at, row.cpuMs, row.wallMs, row.outcome]).sort((a, b) => a[0].localeCompare(b[0]));
  if (JSON.stringify(canonical(samples)) !== JSON.stringify(canonical(scenario.samples))) gateError('telemetry_samples_mismatch');
  return true;
}

export async function collectScenario(scenario, { accountId, token, fetcher = fetch, now = Date.now(), recordDiagnostic }) {
  validatePlan({ schemaVersion: 1, scenarios: [scenario] }, now);
  // Freeze the requested window and count mode across asynchronous page reads.
  // The raw capture keeps this original plan, including the literal observed mode.
  scenario = structuredClone(scenario);
  if (!/^[a-f0-9]{32}$/i.test(accountId ?? '') || typeof token !== 'string' || !token.trim()) gateError('missing_protected_credentials');
  if (recordDiagnostic !== undefined && typeof recordDiagnostic !== 'function') gateError('invalid_diagnostic_recorder');
  const pages = [], events = [], seen = new Set(); let cursor, total, bytes = 0;
  const queryId = `tallyman-private-gate-${randomUUID()}`;
  try {
  for (let page = 0; page < MAX_PAGES; page++) {
    const body = { queryId, timeframe: { from: scenario.from, to: scenario.to }, view: 'events', dry: true, limit: PAGE_LIMIT,
      ...(cursor ? { offset: cursor, offsetDirection: 'next' } : {}),
      parameters: { filterCombination: 'and', filters: [
        { key: '$workers.scriptName', operation: 'eq', type: 'string', value: scenario.workerName },
        { key: '$workers.scriptVersion.id', operation: 'eq', type: 'string', value: scenario.versionId },
        { key: '$workers.eventType', operation: SCENARIOS[scenario.id] === 'scheduled' ? 'in' : 'eq',
          type: 'string', value: SCENARIOS[scenario.id] === 'scheduled' ? 'scheduled,cron' : SCENARIOS[scenario.id] },
      ] } };
    // This POST is a read-only telemetry query. dry=true avoids persisting a saved query.
    // It still executes against Cloudflare; the CLI requires explicit --collect.
    const response = await fetcher(`https://api.cloudflare.com/client/v4/accounts/${accountId}/workers/observability/telemetry/query`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30000),
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    if (!response.ok) gateError('telemetry_query_failed');
    const decoded = await boundedBody(response); bytes += decoded.size;
    if (bytes > 32 * 1024 ** 2) gateError('telemetry_capture_too_large');
    const envelope = decoded.body, block = envelope?.result?.events;
    pages.push(envelope);
    completeQuery(envelope);
    if (envelope.success !== true || !Array.isArray(block?.events) || block.events.length > PAGE_LIMIT ||
      !Number.isSafeInteger(block.count) || block.count < 0 || block.count > PAGE_LIMIT * MAX_PAGES) gateError('invalid_telemetry_response');
    if (total !== undefined && total !== block.count) gateError('unstable_telemetry_window'); total = block.count;
    for (const event of block.events) {
      const id = event?.$metadata?.id;
      if (!telemetryIngestionEventConsistent(event)||typeof id !== 'string' || seen.has(id)) gateError('duplicate_or_missing_event_id'); seen.add(id); events.push(event);
    }
    if (events.length === total) break;
    if (!block.events.length || events.length > total || page + 1 === MAX_PAGES) gateError('incomplete_telemetry_capture');
    cursor = block.events.at(-1).$metadata.id;
  }
  const samples = normalizeInvocations(events, scenario);
  const raw = { source: 'cloudflare_workers_logs', capturedAt: now, scenario, pages };
  const rawBytes = `${JSON.stringify(raw, null, 2)}\n`, digest = sha256(rawBytes);
  return { rawBytes, digest, partial: { id: scenario.id, handler: SCENARIOS[scenario.id], from: scenario.from, to: scenario.to,
    expectedInvocations: samples.length, complete: true, rawProofSha256: digest, cpuPrecision: 'floor-ms', samples } };
  } catch (error) {
    if (recordDiagnostic && pages.length) await recordDiagnostic({ schemaVersion: 1,
      source: 'cloudflare_workers_logs_diagnostic', eligibleForGate: false, capturedAt: now, scenario, pages });
    throw error;
  }
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  if (![5, 7].includes(argv.length) || argv[0] !== '--collect' || argv[1] !== '--plan' || argv[3] !== '--output-dir' ||
    (argv.length === 7 && (argv[5] !== '--queue-loss-facts' || !argv[6]))) gateError('invalid_arguments');
  const plan = validatePlan((await readPrivateJSON(argv[2], 100000)).value);
  const facts = argv.length === 7 ? await readPrivateJSON(argv[6], 4 * 1024 ** 2) : null;
  if (facts && !plan.scenarios.some(scenario => scenario.id === 'queue_over_limit')) gateError('queue_loss_scenario_required');
  const output = await privatePath(resolve(argv[4], 'telemetry.json'), { createParent: true });
  // Never overwrite an earlier capture or silently retry a query.
  const proofDirectory = resolve(argv[4], 'proofs'); await mkdir(proofDirectory, { recursive: false, mode: 0o700 });
  const scenarios = [], proofs = [], workloadCapture = [];
  const factsDigest = facts ? sha256(facts.bytes) : null;
  if (facts) {
    await writeFile(await privatePath(resolve(proofDirectory, `${factsDigest}.json`)), facts.bytes, { mode: 0o600, flag: 'wx' });
    proofs.push({ sha256: factsDigest, file: `proofs/${factsDigest}.json` });
  }
  for (const scenario of plan.scenarios) {
    const captured = await collectScenario(scenario, { accountId: env.CLOUDFLARE_ACCOUNT_ID, token: env.CLOUDFLARE_API_TOKEN,
      recordDiagnostic: value => writePrivateJSON(resolve(argv[4], 'diagnostics', `${scenario.id}.json`), value) });
    const path = await privatePath(resolve(proofDirectory, `${captured.digest}.json`));
    await writeFile(path, captured.rawBytes, { mode: 0o600, flag: 'wx' });
    proofs.push({ sha256: captured.digest, file: `proofs/${captured.digest}.json` });
    if (SCENARIOS[scenario.id] === 'scheduled' || scenario.id === 'queue_over_limit') {
      let workload;
      try {
        if (scenario.id === 'queue_over_limit') {
          if (!facts) gateError('queue_loss_facts_required');
          const { deriveQueueWorkload } = await import('./queue-workload.mjs');
          workload = await deriveQueueWorkload(JSON.parse(captured.rawBytes), facts.value,
            { rawProofSha256: captured.digest, factsProofSha256: factsDigest });
        } else {
          const { deriveScheduledWorkload } = await import('./workload.mjs');
          workload = deriveScheduledWorkload(JSON.parse(captured.rawBytes), { rawProofSha256: captured.digest });
        }
      }
      catch {
        // Failed/missing completion records never erase the raw CPU/error capture or become idle samples.
        workloadCapture.push({ scenarioId: scenario.id, status: 'unavailable' });
      }
      if (workload) {
        const bytes = `${JSON.stringify(workload, null, 2)}\n`, digest = sha256(bytes);
        await writeFile(await privatePath(resolve(proofDirectory, `${digest}.json`)), bytes, { mode: 0o600, flag: 'wx' });
        proofs.push({ sha256: digest, file: `proofs/${digest}.json` });
        captured.partial.workloadProofSha256 = digest;
        captured.partial.workload = Object.fromEntries(['maximumInvocations', 'partialInvocations', 'idleInvocations']
          .map(key => [key, workload.workload[key]]));
        workloadCapture.push({ scenarioId: scenario.id, status: 'verified' });
      }
    }
    scenarios.push(captured.partial);
  }
  // Deliberately incomplete evidence: capture alone cannot pass the gate.
  await writePrivateJSON(output, { schemaVersion: 1, origin: 'deployed_cloudflare', capturedAt: Date.now(), scenarios, proofs, workloadCapture });
  const unavailable = workloadCapture.some(item => item.status === 'unavailable');
  console.log(JSON.stringify({ telemetry_collection: 'passed', workload_collection: unavailable ? 'incomplete' :
    workloadCapture.length ? 'passed' : 'not_requested', validation_gate: 'not_evaluated' }));
  return unavailable ? 1 : 0;
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().then(code => { process.exitCode = code; }).catch(() => { console.log(JSON.stringify({ telemetry_collection: 'failed', validation_gate: 'not_evaluated' })); process.exitCode = 1; });
}
