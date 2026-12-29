// An inherit binding reads the latest upload, which may differ from the active deployment.
export class WorkerVersionError extends Error {
  constructor(code) { super(code); this.name = 'WorkerVersionError'; this.code = code; }
}
const check = (condition, code) => { if (!condition) throw new WorkerVersionError(code); };
const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value);
const identifier = value => typeof value === 'string' && /^[A-Za-z0-9_-]{8,128}$/.test(value);

function canonical(value, depth = 0) {
  check(depth <= 12, 'inheritance_bindings_invalid');
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') { check(Number.isFinite(value), 'inheritance_bindings_invalid'); return value; }
  if (Array.isArray(value)) return value.map(item => canonical(item, depth + 1));
  check(value && typeof value === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(value)), 'inheritance_bindings_invalid');
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key], depth + 1)]));
}

function inventory(bindings) {
  check(Array.isArray(bindings) && bindings.length > 0 && bindings.length <= 100, 'inheritance_bindings_invalid');
  const names = new Set();
  for (const binding of bindings) {
    check(binding && typeof binding === 'object' && !Array.isArray(binding) && typeof binding.name === 'string' &&
      /^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(binding.name) && !names.has(binding.name), 'inheritance_bindings_invalid');
    names.add(binding.name);
    check(['plain_text', 'secret_text', 'd1', 'queue', 'assets'].includes(binding.type), 'inheritance_binding_type_unsupported');
    if (binding.type === 'plain_text') check(typeof binding.text === 'string', 'inheritance_bindings_invalid');
    if (binding.type === 'secret_text') check(!Object.hasOwn(binding, 'text') || typeof binding.text === 'string', 'inheritance_bindings_invalid');
    if (binding.type === 'd1') check(identifier(binding.id), 'inheritance_bindings_invalid');
    if (binding.type === 'queue') check(typeof binding.queue_name === 'string' && /^[A-Za-z0-9_-]{1,63}$/.test(binding.queue_name), 'inheritance_bindings_invalid');
  }
  const result = JSON.stringify(canonical([...bindings].sort((a, b) => a.name.localeCompare(b.name))));
  check(result.length <= 65536, 'inheritance_bindings_invalid');
  return result;
}

/** Read-only, bounded and fail-closed. API methods return Cloudflare's unwrapped result. */
export async function verifyInheritanceSource(api, workerPath, bindings) {
  check(typeof workerPath === 'string' && /^\/accounts\/[a-f0-9]{32}\/workers\/scripts\/[A-Za-z0-9_-]{1,63}$/i.test(workerPath), 'inheritance_target_invalid');
  const expected = inventory(bindings);
  const versions = await api.get(`${workerPath}/versions?per_page=1`);
  check(Array.isArray(versions?.items) && versions.items.length === 1 && uuid(versions.items[0]?.id), 'inheritance_latest_version_unknown');
  const latest = versions.items[0].id;
  const deployments = await api.get(`${workerPath}/deployments?per_page=1`);
  const active = deployments?.deployments;
  check(Array.isArray(active) && active.length === 1 && Array.isArray(active[0]?.versions) && active[0].versions.length === 1 &&
    active[0].versions[0]?.percentage === 100 && uuid(active[0].versions[0]?.version_id), 'inheritance_active_version_unknown');
  check(active[0].versions[0].version_id === latest, 'inheritance_latest_not_active');
  const detail = await api.get(`${workerPath}/versions/${latest}`);
  check(detail?.id === latest && detail.resources && Array.isArray(detail.resources.bindings), 'inheritance_version_detail_unknown');
  check(inventory(detail.resources.bindings) === expected, 'inheritance_binding_inventory_mismatch');
  return { version: latest, bindings: structuredClone(detail.resources.bindings) };
}
