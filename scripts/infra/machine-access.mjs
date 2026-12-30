// Exact private client IDs are resolved to existing Access resource IDs.
// No token creation, rotation, disclosure or generalized selectors.
const clientId = value => typeof value === 'string' && /^[a-zA-Z0-9._-]{8,253}$/.test(value);
const resourceId = value => typeof value === 'string' && /^[a-zA-Z0-9-]{8,128}$/.test(value);
const exact = (value, key) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === 1 && Object.hasOwn(value, key);

export function monitorInputValid(environment, primary, monitor) {
  return monitor === undefined || monitor === null || monitor === '' ||
    (environment === 'production' && clientId(primary) && clientId(monitor) && primary !== monitor);
}
export function resolveMachineTokens(tokens, environment, primary, monitor, nowMs = Date.now()) {
  if (!monitorInputValid(environment, primary, monitor) || !Array.isArray(tokens) || !clientId(primary))
    return { error: 'service_token_conflict' };
  const ids = [primary, ...(monitor ? [monitor] : [])], resolved = [];
  for (const id of ids) {
    const matched = tokens.filter(token => token.client_id === id);
    if (matched.length !== 1 || !resourceId(matched[0].id) ||
        (id === monitor && matched[0].name !== 'tallyman-production-monitor'))
      return { error: 'service_token_conflict' };
    const token = matched[0];
    if (token.enabled !== true || token.leak_reported_at ||
        !(token.duration === 'forever' || (Number.isFinite(Date.parse(token.expires_at)) && Date.parse(token.expires_at) > nowMs)))
      return { error: 'service_token_inactive' };
    resolved.push(token);
  }
  if (new Set(resolved.map(token => token.id)).size !== resolved.length) return { error: 'service_token_conflict' };
  return { tokens: resolved };
}
export function desiredMachinePolicy(state, ids) {
  return { name: state.workerName + '-machine', decision: 'non_identity', precedence: 2,
    include: ids.map(token_id => ({ service_token: { token_id } })), exclude: [], require: [] };
}
export function machinePolicyMatches(policy, state, ids) {
  // Historical singleton API responses may omit optional empty rule arrays.
  // A new pair requires explicit empty arrays; no malformed value is accepted.
  const emptyRules = value => (ids.length === 1 && value === undefined) || (Array.isArray(value) && value.length === 0);
  if (!policy || policy.name !== state.workerName + '-machine' || policy.decision !== 'non_identity' ||
      policy.precedence !== 2 || !emptyRules(policy.exclude) || !emptyRules(policy.require) || !Array.isArray(policy.include) ||
      policy.include.length !== ids.length || new Set(ids).size !== ids.length) return false;
  return policy.include.every(rule => exact(rule, 'service_token') && exact(rule.service_token, 'token_id') &&
    ids.includes(rule.service_token.token_id)) &&
    new Set(policy.include.map(rule => rule.service_token.token_id)).size === ids.length;
}
