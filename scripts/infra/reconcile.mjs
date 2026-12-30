import { isDeepStrictEqual } from 'node:util';
import { coversExactHostname } from './access-host.mjs';
import { ownedConsumer, comparableConsumer } from './queue-consumer.mjs';
import { fail } from './cloudflare.mjs';
import { freePlanStatus } from './free-plans.mjs';
import { monitorInputValid, resolveMachineTokens, desiredMachinePolicy, machinePolicyMatches } from './machine-access.mjs';
import { requireInfrastructureEpochHold, verifyInfrastructureEpoch } from './epoch-admission.mjs';

export const ENVIRONMENTS = Object.freeze({
  staging: { hostname: 'staging.tallyman.niobium.co.nz', workerName: 'tallyman-staging' },
  production: { hostname: 'tallyman.niobium.co.nz', workerName: 'tallyman-production' },
});
const QUEUE_SETTINGS = { batch_size: 1, max_concurrency: 2, max_retries: 3, max_wait_time_ms: 1000, retry_delay: 60 };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const contains = (actual, wanted) => Object.entries(wanted).every(([key, value]) => same(actual?.[key], value));
const identifier = value => typeof value === 'string' && /^[a-zA-Z0-9-]{8,128}$/.test(value);
const check = (condition, code, message) => { if (!condition) fail(code, message); };

export function emptyManifest(environment) {
  check(ENVIRONMENTS[environment], 'invalid_environment', 'Choose staging or production explicitly.');
  const { hostname, workerName } = ENVIRONMENTS[environment];
  return { schemaVersion: 1, environment, hostname, workerName, ownership: { marker: `tallyman:v1:${environment}`, workerCreated: false },
    database: { name: workerName, id: null }, queue: { name: `${workerName}-jobs`, id: null },
    access: { applicationId: null, policyId: null, servicePolicyId: null, audience: null, issuer: null }, domain: { id: null } };
}

// Reject extra keys so a state file can never accidentally serialize private configuration.
export function validateManifest(state, environment, peer) {
  const base = emptyManifest(environment);
  // Existing v1 manifests predate the optional machine policy. Never infer a token identity.
  if (state?.access && !Object.hasOwn(state.access, 'servicePolicyId')) state.access.servicePolicyId = null;
  const keys = (actual, expected) => actual && same(Object.keys(actual).sort(), Object.keys(expected).sort());
  check(keys(state, base), 'invalid_manifest', 'Manifest schema is invalid.');
  for (const key of ['schemaVersion', 'environment', 'hostname', 'workerName']) check(state[key] === base[key], 'invalid_manifest', 'Manifest environment does not match committed configuration.');
  for (const key of ['ownership', 'database', 'queue', 'access', 'domain']) check(keys(state[key], base[key]), 'invalid_manifest', 'Manifest resource schema is invalid.');
  check(state.ownership.marker === base.ownership.marker && typeof state.ownership.workerCreated === 'boolean', 'invalid_manifest', 'Manifest ownership marker is invalid.');
  check(state.database.name === base.database.name && state.queue.name === base.queue.name, 'invalid_manifest', 'Manifest resource name is invalid.');
  for (const value of [state.database.id, state.queue.id, state.access.applicationId, state.access.policyId, state.access.servicePolicyId, state.access.audience, state.domain.id]) {
    check(value === null || identifier(value), 'invalid_manifest', 'Manifest contains an invalid resource identifier.');
  }
  check(!state.access.servicePolicyId || (state.access.applicationId && state.access.servicePolicyId !== state.access.policyId), 'invalid_manifest', 'Machine policy ownership is invalid.');
  check(state.access.issuer === null || /^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/.test(state.access.issuer), 'invalid_manifest', 'Manifest Access issuer is invalid.');
  if (peer) {
    check(peer.environment !== environment, 'cross_environment', 'Peer manifest must identify the other environment.');
    for (const resource of ['database', 'queue']) check(!state[resource].id || state[resource].id !== peer[resource]?.id, 'cross_environment', 'Staging and production must use isolated resources.');
    check(!state.access.applicationId || state.access.applicationId !== peer.access?.applicationId, 'cross_environment', 'Staging and production must use isolated Access applications.');
  }
  return state;
}

function onlyOwned(items, name, key, expectedId, idKey = 'id') {
  const matches = items.filter(item => item[key] === name || (expectedId && item[idKey] === expectedId));
  check(matches.length <= 1, 'ownership_conflict', 'More than one resource matches the expected identity.');
  const found = matches[0];
  check(!found || (expectedId && found[idKey] === expectedId && found[key] === name), 'ownership_conflict', 'An existing resource is not recorded in this environment manifest. Refusing automatic adoption.');
  check(!expectedId || found, 'resource_missing', 'A recorded resource is missing. Refusing to replace it automatically.');
  return found;
}

function applicationMatchesHost(app, hostname) {
  const domains = [app.domain, ...(app.self_hosted_domains ?? []), ...(app.destinations ?? []).map(d => d.uri)].filter(Boolean);
  return domains.some(domain => {
    const host = domain.replace(/^https?:\/\//, '').split('/')[0];
    return host === hostname || (host.startsWith('*.') && hostname.endsWith(host.slice(1)));
  });
}

function routeMatchesHost(pattern, hostname) {
  const host = String(pattern).replace(/^https?:\/\//, '').split('/')[0];
  const escaped = host.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`, 'i').test(hostname);
}

function queuePauseState(queue) {
  check(queue?.settings&&typeof queue.settings==='object'&&!Array.isArray(queue.settings)&&
    (!Object.hasOwn(queue.settings,'delivery_paused')||typeof queue.settings.delivery_paused==='boolean'),
    'queue_conflict','Queue delivery state is malformed.');
  return Object.hasOwn(queue.settings,'delivery_paused')?queue.settings.delivery_paused:null;
}
export async function inspect(api, config, state, peer) {
  validateManifest(state, state.environment, peer);
  const a = `/accounts/${config.accountId}`;
  const zone = await api.get(`/zones/${config.zoneId}`);
  check(zone.name === 'niobium.co.nz' && zone.account?.id === config.accountId && zone.status === 'active', 'zone_conflict', 'The selected active zone must belong to the selected account and match the committed hostnames.');
  const plan = freePlanStatus(await api.get(`${a}/subscriptions`));
  check(plan === 'verified', plan, plan === 'access_enrollment_required'
    ? 'An existing Free Access subscription is required. Verify the owner-managed onboarding before retrying; no billing changes are made.'
    : 'An unambiguous current Free Workers and Access plan could not be verified; no billing changes are made.');
  const databases = await api.list(`${a}/d1/database`);
  const queues = await api.list(`${a}/queues`);
  const scripts = await api.list(`${a}/workers/scripts`);
  const domains = await api.list(`${a}/workers/domains`);
  const database = onlyOwned(databases, state.database.name, 'name', state.database.id, 'uuid');
  const queueSummary = onlyOwned(queues, state.queue.name, 'queue_name', state.queue.id, 'queue_id');
  check(databases.length + (database ? 0 : 1) <= 10, 'capacity', 'Creating the database would exceed the Free account database count.');
  check(databases.every(d => Number.isFinite(d.file_size)) && databases.reduce((sum, d) => sum + d.file_size, 0) < 5 * 1024 ** 3, 'capacity', 'D1 aggregate storage is unavailable or has reached the Free allowance.');
  check(!database || database.file_size < 500 * 1024 ** 2, 'capacity', 'The environment database has reached its Free size limit.');
  check(queues.length + (queueSummary ? 0 : 1) <= 10000 && scripts.length + (scripts.some(s => s.id === state.workerName) ? 0 : 1) <= 100, 'capacity', 'A Free resource-count allowance would be exceeded.');
  const worker = scripts.find(s => s.id === state.workerName);
  check(!worker || state.ownership.workerCreated, 'ownership_conflict', 'An existing Worker is not recorded as owned by this environment.');
  check(!state.ownership.workerCreated || worker, 'resource_missing', 'The recorded Worker is missing; refusing automatic replacement.');
  const settings = worker ? await api.get(`${a}/workers/scripts/${state.workerName}/settings`) : null;
  if (settings) {
    check(!settings.bindings?.some(binding => binding.name === 'RECOVERY_LOCK' &&
      (binding.type !== 'plain_text' || !['', 'clear'].includes(binding.text))),
    'recovery_locked', 'An incident recovery lock is active or unreadable. Complete the approved recovery workflow before infrastructure reconciliation.');
    const dbBinding = settings.bindings?.find(b => b.name === 'DB');
    const queueBinding = settings.bindings?.find(b => b.name === 'JOBS');
    check(dbBinding?.type === 'd1' && dbBinding.id === state.database.id && queueBinding?.type === 'queue' && queueBinding.queue_name === state.queue.name, 'binding_conflict', 'Worker bindings do not match this environment manifest.');
    check(!settings.bindings?.some(b => peer && ((b.type === 'd1' && b.id === peer.database?.id) || (b.type === 'queue' && b.queue_name === peer.queue?.name))), 'cross_environment', 'Worker contains a cross-environment binding.');
    check(state.environment !== 'staging' || !settings.bindings?.some(b => b.name.startsWith('DATAFORSEO_')), 'staging_secret', 'Staging must never contain provider credentials.');
    check(settings.bindings?.find(b => b.name === 'SCANS_ENABLED')?.text === 'false', 'scans_enabled', 'Bootstrap requires SCANS_ENABLED=false; pause scans through the release controls first.');
  }
  const subdomain = worker ? await api.get(`${a}/workers/scripts/${state.workerName}/subdomain`) : null;
  const schedulesResult = worker ? await api.get(`${a}/workers/scripts/${state.workerName}/schedules`) : null;
  const schedules = schedulesResult?.schedules ?? schedulesResult ?? [];
  check(Array.isArray(schedules) && schedules.length === 0, 'schedule_conflict', 'Bootstrap expects no automatic Cron Triggers. Schedule activation belongs to the release gate.');
  const matchingDomains = domains.filter(d => d.hostname === state.hostname || d.id === state.domain.id);
  check(matchingDomains.length <= 1, 'domain_conflict', 'More than one Custom Domain matches the expected hostname.');
  const domain = matchingDomains[0];
  check(!domain || (domain.id === state.domain.id && domain.hostname === state.hostname && domain.service === state.workerName && domain.zone_id === config.zoneId), 'domain_conflict', 'The hostname is already attached to an unowned Worker or zone.');
  check(!state.domain.id || domain, 'resource_missing', 'The recorded Custom Domain is missing.');
  const records = await api.list(`/zones/${config.zoneId}/dns_records`, { name: state.hostname });
  check(domain || records.length === 0, 'dns_conflict', 'The hostname has an existing DNS record. This tool never replaces DNS records.');
  check(!records.some(record => ['CNAME', 'NS'].includes(record.type)), 'dns_conflict', 'A conflicting DNS record exists at the Custom Domain hostname.');
  const routes = await api.list(`/zones/${config.zoneId}/workers/routes`);
  check(!routes.some(route => route.script && routeMatchesHost(route.pattern, state.hostname)), 'route_conflict', 'An existing Worker Route intercepts this hostname. Refusing origin reassignment.');
  const queue = queueSummary ? await api.get(`${a}/queues/${queueSummary.queue_id}`) : null;
  check(!queueSummary || (queue?.queue_id === state.queue.id && queue.queue_name === state.queue.name),
    'queue_conflict', 'The Queue readback does not match this environment manifest.');
  if(queue)queuePauseState(queue);
  const consumers = queue ? await api.list(`${a}/queues/${queue.queue_id}/consumers`) : [];
  check(Array.isArray(consumers) && consumers.length <= 1 && consumers.every(c => ownedConsumer(c, state)) &&
    (queue?.consumers_total_count === undefined || queue.consumers_total_count === consumers.length),
    'queue_conflict', 'Queue consumer ownership conflicts with this environment.');
  if (queue?.consumers !== undefined) {
    check(Array.isArray(queue.consumers) && queue.consumers.length === consumers.length && queue.consumers.every((c, i) =>
      ownedConsumer(c, state) && isDeepStrictEqual(comparableConsumer(c, state), comparableConsumer(consumers[i], state))),
      'queue_conflict', 'The Queue and consumer inventories disagree.');
  }
  check(!queue || (queue.producers ?? []).every(p => p.type === 'worker' && p.script === state.workerName), 'queue_conflict', 'An unrelated producer uses this environment queue.');
  // Do not mistake a 403 for an absent organization; insufficient scope must stop the job.
  const organization = await api.optional(`${a}/access/organizations`);
  const apps = organization ? await api.list(`${a}/access/apps`) : [];
  const app = onlyOwned(apps, state.workerName, 'name', state.access.applicationId);
  check(apps.filter(other => applicationMatchesHost(other, state.hostname)).every(other => other.id === app?.id), 'access_conflict', 'Another Access application overlaps the entire hostname or a path on it.');
  check(!app || coversExactHostname(app, state.hostname), 'access_conflict', 'Access application coverage differs from the approved full hostname.');
  const policies = app ? await api.list(`${a}/access/apps/${app.id}/policies`) : [];
  const managedPolicyIds = [state.access.policyId, state.access.servicePolicyId].filter(Boolean);
  check(policies.length <= managedPolicyIds.length && new Set(policies.map(p => p.id)).size === policies.length && policies.every(p => managedPolicyIds.includes(p.id)), 'access_conflict', 'An unrecorded Access policy exists; refusing to remove or adopt it.');
  check(!state.access.policyId || policies.some(p => p.id === state.access.policyId), 'resource_missing', 'The recorded Access policy is missing.');
  check(!state.access.servicePolicyId || policies.some(p => p.id === state.access.servicePolicyId), 'resource_missing', 'The recorded machine Access policy is missing.');
  check(!state.access.servicePolicyId || config.serviceTokenClientId, 'missing_service_token', 'The protected machine identity is required while a managed machine policy exists.');
  check(monitorInputValid(state.environment, config.serviceTokenClientId, config.monitoringClientId), 'service_token_conflict', 'Monitoring identity is production-only and distinct.');
  let serviceToken = null, serviceTokens = [];
  if (config.serviceTokenClientId) {
    const resolved = resolveMachineTokens(await api.list(`${a}/access/service_tokens`), state.environment,
      config.serviceTokenClientId, config.monitoringClientId);
    check(!resolved.error, resolved.error, 'Configured machine identities must uniquely resolve, be active and have no leak report.');
    serviceTokens = resolved.tokens; serviceToken = serviceTokens[0];
  }
  const existingMachine = policies.find(p => p.id === state.access.servicePolicyId);
  // Production supports only the exact known singleton -> pair transition.
  // Never treat missing monitor configuration or a foreign include as a repair.
  if (state.environment === 'production' && existingMachine) {
    const ids = serviceTokens.map(token => token.id);
    check(machinePolicyMatches(existingMachine, state, ids) ||
      (ids.length === 2 && machinePolicyMatches(existingMachine, state, [ids[0]])),
      'access_conflict', 'Recorded production machine policy is not the exact configured singleton or pair.');
  }
  check(!config.monitoringClientId || existingMachine, 'access_conflict', 'Monitoring requires the existing recorded production machine policy.');
  const idps = organization ? await api.list(`${a}/access/identity_providers`) : [];
  const otp = idps.find(p => p.type === 'onetimepin');
  if (organization) {
    check(/^[a-z0-9-]+\.cloudflareaccess\.com$/.test(organization.auth_domain), 'access_conflict', 'Access organization does not expose a supported issuer.');
    check(!state.access.issuer || state.access.issuer === `https://${organization.auth_domain}`, 'access_conflict', 'Recorded Access issuer has changed.');
    const users = await api.list(`${a}/access/users`);
    const usedSeats = users.filter(u => u.access_seat === true).length;
    const alreadySeated = users.some(u => u.email?.toLowerCase() === config.email && u.access_seat === true);
    check(users.every(u => typeof u.access_seat === 'boolean') && usedSeats + (alreadySeated ? 0 : 1) <= 50, 'capacity', 'Access seat availability is unknown or the Free allowance is full.');
  }
  return { organization, otp, database, queue, consumer: consumers[0], worker, subdomain, domain, app,
    policy: policies.find(p => p.id === state.access.policyId), servicePolicy: existingMachine, serviceToken, serviceTokens };
}

function desiredApp(state, otpId) {
  return { name: state.workerName, domain: state.hostname, type: 'self_hosted', session_duration: '4h',
    allowed_idps: [otpId], auto_redirect_to_identity: true, app_launcher_visible: false,
    http_only_cookie_attribute: true, same_site_cookie_attribute: 'lax', options_preflight_bypass: false,
    allow_authenticate_via_warp: false };
}
function desiredPolicy(state, email) {
  return { name: `${state.workerName}-owner`, decision: 'allow', precedence: 1, include: [{ email: { email } }], exclude: [], require: [], session_duration: '4h' };
}

export function changes(snapshot, state, config) {
  const actions = [];
  const add = (condition, action) => { if (condition) actions.push(action); };
  add(!snapshot.organization, 'create Access organization');
  add(!snapshot.otp, 'enable email one-time PIN authentication');
  add(!snapshot.app, 'create whole-host Access application');
  add(snapshot.app && (!snapshot.otp || !contains(snapshot.app, desiredApp(state, snapshot.otp.id))), 'reconcile Access application settings');
  add(!snapshot.policy, 'create single-owner Access policy');
  add(snapshot.policy && !contains(snapshot.policy, desiredPolicy(state, config.email)), 'reconcile single-owner Access policy');
  add(snapshot.serviceToken && !snapshot.servicePolicy, 'create exact-token Service Auth policy');
  add(snapshot.servicePolicy && !machinePolicyMatches(snapshot.servicePolicy, state, snapshot.serviceTokens.map(token => token.id)), 'reconcile exact-token Service Auth policy');
  add(!snapshot.database, 'create isolated D1 database');
  add(!snapshot.queue, 'create isolated queue');
  add(snapshot.queue && !contains(snapshot.queue.settings, { message_retention_period: 86400, delivery_delay: 0 }), 'reconcile 24-hour queue retention');
  add(!snapshot.worker, 'create paused denying Worker');
  add(!snapshot.subdomain || snapshot.subdomain.enabled || snapshot.subdomain.previews_enabled, 'disable workers.dev and version previews');
  add(!snapshot.consumer, 'create bounded queue consumer');
  add(snapshot.consumer && !contains(snapshot.consumer.settings, QUEUE_SETTINGS), 'reconcile bounded queue consumer');
  add(!snapshot.domain, 'attach Workers Custom Domain with managed DNS and TLS');
  add(snapshot.domain && (snapshot.domain.previews_enabled || snapshot.domain.enabled === false), 'disable Custom Domain previews');
  return actions;
}

function denyingWorker(state) {
  const form = new FormData();
  form.append('metadata', new Blob([JSON.stringify({ main_module: 'bootstrap.mjs', compatibility_date: '2026-12-17', tags: [state.ownership.marker],
    bindings: [{ name: 'DB', type: 'd1', id: state.database.id }, { name: 'JOBS', type: 'queue', queue_name: state.queue.name },
      { name: 'SCANS_ENABLED', type: 'plain_text', text: 'false' }, { name: 'ENVIRONMENT', type: 'plain_text', text: state.environment },
      { name: 'PROVIDER_MODE', type: 'plain_text', text: 'fixture' }],
  })], { type: 'application/json' }));
  form.append('bootstrap.mjs', new Blob([`export default { fetch() { return new Response('Deployment pending', {status:503,headers:{'Cache-Control':'no-store'}}); }, queue(batch) { batch.retryAll({delaySeconds:60}); } };`], { type: 'application/javascript+module' }), 'bootstrap.mjs');
  return form;
}

export async function reconcile({ api, config, state, peer, mode, save = async () => {}, ready, verifyMonitoring }) {
  check(['plan', 'apply'].includes(mode), 'invalid_mode', 'Specify plan or apply explicitly.');
  check(mode !== 'apply' || typeof ready === 'function', 'missing_readiness_check', 'Apply requires a DNS, TLS and Access readiness verifier.');
  requireInfrastructureEpochHold(state, config, mode);
  if (mode === 'plan' && state.environment === 'staging' &&
      !['unclaimed-v1','closed-v1'].includes(config.stagingGateHold)) {
    // Read-only diagnostic: not an empty successful plan or an apply authorization.
    return { environment:'staging',mode:'plan',actions:[],plan:'not evaluated',readiness:'not checked',
      epochHold:config.stagingGateHold==='held-v1'?'held':'unverified' };
  }
  let snapshot = await inspect(api, config, state, peer);
  if (state.environment === 'staging')
    await verifyInfrastructureEpoch({ api, config, state, snapshot });
  const actions = changes(snapshot, state, config);
  if (config.monitoringClientId && actions.includes('reconcile exact-token Service Auth policy'))
    check(actions.length === 1, 'access_conflict', 'Monitoring enrollment must change only the recorded machine policy.');
  const report = { environment: state.environment, mode, actions, plan: 'Free only', readiness: 'not checked',
    limitations: ['Daily usage quotas are shared account-wide; resource counts and current D1 size do not establish remaining daily usage.', 'Authenticated owner smoke and deployed CPU measurements are separate release gates.'] };
  if (mode === 'plan') return report;
  const a = `/accounts/${config.accountId}`;
  // Enrollment is a dedicated one-effect path. Do not enter generic reconcile
  // or checkpoint ownership: the recorded domain/app and resources already exist.
  if (config.monitoringClientId && actions.includes('reconcile exact-token Service Auth policy')) {
    check(typeof verifyMonitoring === 'function', 'missing_monitoring_context', 'Monitoring enrollment requires current protected workflow verification.');
    const originalManifest = structuredClone(state);
    const before = await inspect(api, config, state, peer);
    const ids = before.serviceTokens.map(token => token.id);
    check(isDeepStrictEqual(before, snapshot) && ids.length === 2 &&
      machinePolicyMatches(before.servicePolicy, state, [ids[0]]) &&
      isDeepStrictEqual(changes(before, state, config), ['reconcile exact-token Service Auth policy']),
      'access_conflict', 'Monitoring enrollment preconditions changed before the policy update.');
    // Cloudflare's application inventory may embed the same policy objects
    // returned by the separate policies endpoint. Only the uniquely recorded
    // machine entry's exact include set and read-only update timestamps may
    // change in that mirror. Do not discard the app's whole policies array,
    // owner entry, order, IDs, or other app fields. A missing mirror on both
    // reads or unchanged ID/precedence references is also a valid shape.
    const withoutExpectedChange = policy => Object.fromEntries(Object.entries(policy)
      .filter(([key]) => !['include', 'updated_at', 'modified_on'].includes(key)));
    const comparableEnrollment = ({ servicePolicy, app, ...resources }, expectedIds, code) => {
      check(machinePolicyMatches(servicePolicy, state, expectedIds), code, 'Monitoring machine policy readback is not exact.');
      let comparableApp = app;
      if (Object.hasOwn(app, 'policies')) {
        const embedded = app.policies;
        check(Array.isArray(embedded) && embedded.length === 2 &&
          embedded.every(policy => policy && typeof policy === 'object' && !Array.isArray(policy)) &&
          new Set(embedded.map(policy => policy.id)).size === 2 &&
          embedded.every(policy => [state.access.policyId, state.access.servicePolicyId].includes(policy.id)),
        code, 'Monitoring application policy mirror is not exact.');
        const owner = embedded.find(policy => policy.id === state.access.policyId);
        const machine = embedded.find(policy => policy.id === state.access.servicePolicyId);
        check(owner.precedence === 1 && machine.precedence === 2, code, 'Monitoring application policy mirror precedence is not exact.');
        if (Object.hasOwn(owner, 'include')) {
          const empty = rules => rules === undefined || (Array.isArray(rules) && rules.length === 0);
          check(owner.decision === 'allow' && owner.name === resources.policy.name &&
            isDeepStrictEqual(owner.include, resources.policy.include) && empty(owner.exclude) && empty(owner.require),
          code, 'Monitoring application owner-policy mirror differs.');
        } else {
          check(Object.keys(owner).sort().join(',') === 'id,precedence', code, 'Monitoring application owner-policy reference differs.');
        }
        if (Object.hasOwn(machine, 'include')) {
          check(machinePolicyMatches(machine, state, expectedIds), code, 'Monitoring application machine-policy mirror differs.');
          comparableApp = { ...app, policies: embedded.map(policy => policy.id === state.access.servicePolicyId ?
            withoutExpectedChange(policy) : policy) };
        } else {
          // A reference-only mirror may not hide a malformed rule object.
          check(Object.keys(machine).sort().join(',') === 'id,precedence', code, 'Monitoring application machine-policy reference differs.');
        }
      }
      return { ...resources, app: comparableApp, servicePolicy: withoutExpectedChange(servicePolicy) };
    };
    const comparableBefore = comparableEnrollment(before, [ids[0]], 'access_conflict');
    await verifyMonitoring();
    await api.write('PUT', `${a}/access/apps/${state.access.applicationId}/policies/${state.access.servicePolicyId}`,
      desiredMachinePolicy(state, ids));
    const after = await inspect(api, config, state, peer);
    check(isDeepStrictEqual(comparableBefore, comparableEnrollment(after, ids, 'readback_failed')) &&
      isDeepStrictEqual(state, originalManifest) && changes(after, state, config).length === 0,
      'readback_failed', 'Monitoring enrollment readback changed unrelated configuration.');
    await ready(state, after);
    report.readiness = 'managed domain, DNS, TLS and unauthenticated Access checks passed';
    return report;
  }
  const checkpoint = async () => { validateManifest(state, state.environment, peer); await save(structuredClone(state)); };
  // Creating the org is account-wide. Reuse an existing org without modifying its settings.
  if (!snapshot.organization) snapshot.organization = await api.optional(`${a}/access/organizations`) ?? await api.write('POST', `${a}/access/organizations`, { name: 'Tallyman' });
  state.access.issuer = `https://${snapshot.organization.auth_domain}`;
  await checkpoint();
  if (!snapshot.otp) {
    snapshot.otp = (await api.list(`${a}/access/identity_providers`)).find(p => p.type === 'onetimepin') ??
      await api.write('POST', `${a}/access/identity_providers`, { name: 'Tallyman email code', type: 'onetimepin', config: {} });
  }
  if (!snapshot.app) {
    snapshot.app = await api.write('POST', `${a}/access/apps`, desiredApp(state, snapshot.otp.id));
    state.access.applicationId = snapshot.app.id;
    state.access.audience = snapshot.app.aud;
    await checkpoint();
  } else if (!contains(snapshot.app, desiredApp(state, snapshot.otp.id))) {
    await api.write('PUT', `${a}/access/apps/${snapshot.app.id}`, { ...desiredApp(state, snapshot.otp.id), policies:
      [snapshot.policy && { id: snapshot.policy.id, precedence: 1 }, snapshot.servicePolicy && { id: snapshot.servicePolicy.id, precedence: 2 }].filter(Boolean) });
  }
  if (!snapshot.policy) {
    snapshot.policy = await api.write('POST', `${a}/access/apps/${snapshot.app.id}/policies`, desiredPolicy(state, config.email));
    state.access.policyId = snapshot.policy.id;
    await checkpoint();
  } else if (!contains(snapshot.policy, desiredPolicy(state, config.email))) {
    await api.write('PUT', `${a}/access/apps/${snapshot.app.id}/policies/${snapshot.policy.id}`, desiredPolicy(state, config.email));
  }
  if (snapshot.serviceToken && !snapshot.servicePolicy) {
    snapshot.servicePolicy = await api.write('POST', `${a}/access/apps/${snapshot.app.id}/policies`, desiredMachinePolicy(state, snapshot.serviceTokens.map(token => token.id)));
    state.access.servicePolicyId = snapshot.servicePolicy.id;
    await checkpoint();
  } else if (snapshot.servicePolicy && !machinePolicyMatches(snapshot.servicePolicy, state, snapshot.serviceTokens.map(token => token.id))) {
    await api.write('PUT', `${a}/access/apps/${snapshot.app.id}/policies/${snapshot.servicePolicy.id}`, desiredMachinePolicy(state, snapshot.serviceTokens.map(token => token.id)));
  }
  // Verify Access policy before attaching a routable hostname.
  const policyReadback = await api.list(`${a}/access/apps/${state.access.applicationId}/policies`);
  check(policyReadback.length === (snapshot.serviceToken ? 2 : 1) &&
    contains(policyReadback.find(p => p.id === state.access.policyId), desiredPolicy(state, config.email)) &&
    (!snapshot.serviceToken || machinePolicyMatches(policyReadback.find(p => p.id === state.access.servicePolicyId), state, snapshot.serviceTokens.map(token => token.id))),
  'readback_failed', 'Access policy readback failed. No hostname will be attached.');
  if (!snapshot.database) {
    snapshot.database = await api.write('POST', `${a}/d1/database`, { name: state.database.name, primary_location_hint: 'oc' });
    state.database.id = snapshot.database.uuid;
    await checkpoint();
  }
  if (!snapshot.queue) {
    snapshot.queue = await api.write('POST', `${a}/queues`, { queue_name: state.queue.name, settings: { message_retention_period: 86400, delivery_delay: 0 } });
    state.queue.id = snapshot.queue.queue_id;
    await checkpoint();
  } else if (!contains(snapshot.queue.settings, { message_retention_period: 86400, delivery_delay: 0 })) {
    const path=`${a}/queues/${state.queue.id}`, pause=queuePauseState(snapshot.queue);
    const before=await api.get(path);
    check(before?.queue_id===state.queue.id&&before.queue_name===state.queue.name&&queuePauseState(before)===pause&&
      isDeepStrictEqual(before.settings,snapshot.queue.settings),'queue_conflict','Queue settings changed before retention repair.');
    await api.write('PATCH', path, { settings: { message_retention_period: 86400, delivery_delay: 0 } });
    const after=await api.get(path);
    check(after?.queue_id===state.queue.id&&after.queue_name===state.queue.name&&queuePauseState(after)===pause&&
      isDeepStrictEqual(after.settings,{...before.settings,message_retention_period:86400,delivery_delay:0}),
      'readback_failed','Queue retention repair changed delivery state or unrelated settings.');
  }
  if (!snapshot.worker) {
    await api.write('PUT', `${a}/workers/scripts/${state.workerName}`, denyingWorker(state));
    state.ownership.workerCreated = true;
    await checkpoint();
  }
  if (!snapshot.subdomain || snapshot.subdomain.enabled || snapshot.subdomain.previews_enabled) {
    await api.write('POST', `${a}/workers/scripts/${state.workerName}/subdomain`, { enabled: false, previews_enabled: false });
  }
  const consumerBody = { type: 'worker', script_name: state.workerName, settings: QUEUE_SETTINGS };
  if (!snapshot.consumer) await api.write('POST', `${a}/queues/${state.queue.id}/consumers`, consumerBody);
  else if (!contains(snapshot.consumer.settings, QUEUE_SETTINGS)) await api.write('PUT', `${a}/queues/${state.queue.id}/consumers/${snapshot.consumer.consumer_id}`, consumerBody);
  if (!snapshot.domain || snapshot.domain.previews_enabled || snapshot.domain.enabled === false) {
    const domain = await api.write('PUT', `${a}/workers/domains`, { hostname: state.hostname, service: state.workerName, zone_id: config.zoneId, enabled: true, previews_enabled: false });
    state.domain.id = domain.id;
    await checkpoint();
  }
  snapshot = await inspect(api, config, state, peer);
  check(changes(snapshot, state, config).length === 0 && snapshot.app.aud === state.access.audience, 'readback_failed', 'Readback differs from the desired infrastructure. Promotion must remain blocked.');
  await ready(state, snapshot);
  report.readiness = 'managed domain, DNS, TLS and unauthenticated Access checks passed';
  return report;
}
