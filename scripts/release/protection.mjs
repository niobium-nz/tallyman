import { check, isMain, reportError, trustedContext } from './common.mjs';

export function stagingReadinessContext(context = process.env) {
  const identity = trustedContext(context);
  check(context.GITHUB_EVENT_NAME === 'workflow_dispatch' &&
    context.GITHUB_WORKFLOW_REF === 'niobium-nz/tallyman/.github/workflows/staging-readiness.yml@refs/heads/main' &&
    context.GITHUB_JOB === 'readiness', 'readiness_untrusted_context');
  return identity;
}

export function stagingStatusDiagnosticContext(context = process.env) {
  const identity=trustedContext(context);
  check(context.GITHUB_EVENT_NAME==='workflow_dispatch'&&
    context.GITHUB_WORKFLOW_REF==='niobium-nz/tallyman/.github/workflows/staging-status-diagnostic.yml@refs/heads/main'&&
    context.GITHUB_JOB==='status-diagnostic'&&identity.runAttempt==='1'&&
    /^[1-9][0-9]{0,29}$/.test(identity.runId)&&context.TALLYMAN_STAGING_GATE_HOLD==='unclaimed-v1',
    'status_diagnostic_untrusted_context');
  return identity;
}

export function pilotCapacityPlanContext(context = process.env) {
  const identity=trustedContext(context);
  check(context.GITHUB_EVENT_NAME==='workflow_dispatch'&&identity.runAttempt==='1'&&
    context.GITHUB_WORKFLOW_REF==='niobium-nz/tallyman/.github/workflows/staging-pilot-capacity.yml@refs/heads/main'&&
    context.GITHUB_JOB==='pilot-capacity'&&context.TALLYMAN_STAGING_GATE_HOLD==='unclaimed-v1'&&
    /^[1-9][0-9]{0,29}$/.test(identity.runId)&&!context.MONITORING_ACCESS_SERVICE_TOKEN_ID&&
    !Object.keys(context).some(k=>k.toUpperCase().startsWith('DATAFORSEO')),'pilot_capacity_untrusted_context');
  return identity;
}

export function evidenceProofContext(context = process.env) {
  const identity = trustedContext(context);
  check(context.GITHUB_EVENT_NAME === 'workflow_dispatch' &&
    context.GITHUB_WORKFLOW_REF === 'niobium-nz/tallyman/.github/workflows/evidence-proof.yml@refs/heads/main' &&
    context.GITHUB_JOB === 'evidence-proof' && identity.runAttempt === '1',
    'evidence_proof_untrusted_context');
  return identity;
}

export function evidenceAssetsProofContext(context = process.env) {
  const identity = trustedContext(context);
  check(context.GITHUB_EVENT_NAME === 'workflow_dispatch' &&
    context.GITHUB_WORKFLOW_REF === 'niobium-nz/tallyman/.github/workflows/evidence-assets-proof.yml@refs/heads/main' &&
    context.GITHUB_JOB === 'evidence-assets-proof' && identity.runAttempt === '1',
    'evidence_assets_proof_untrusted_context');
  return identity;
}

export function initialPauseContext(context = process.env) {
  const identity = trustedContext(context);
  check(context.GITHUB_EVENT_NAME === 'workflow_dispatch' &&
    context.GITHUB_WORKFLOW_REF === 'niobium-nz/tallyman/.github/workflows/initial-pause.yml@refs/heads/main' &&
    context.GITHUB_JOB === 'initial-pause' && identity.runAttempt === '1',
    'initial_pause_untrusted_context');
  return identity;
}

export function monitoringContext(context = process.env) {
  check(['workflow_dispatch', 'schedule'].includes(context.GITHUB_EVENT_NAME) &&
    (context.GITHUB_EVENT_NAME !== 'schedule' || context.TALLYMAN_RELEASED === 'true') &&
    context.GITHUB_WORKFLOW_REF === 'niobium-nz/tallyman/.github/workflows/health.yml@refs/heads/main' &&
    context.GITHUB_JOB === 'health', 'monitoring_untrusted_context');
  // Schedule is deliberately admitted only here; reuse strict repo/ref/SHA
  // validation without changing release's push/dispatch event restrictions.
  return trustedContext({ ...context, GITHUB_EVENT_NAME: 'workflow_dispatch' });
}

export function productionInfrastructureContext(context = process.env) {
  const identity = trustedContext(context);
  check(context.GITHUB_EVENT_NAME === 'workflow_dispatch' &&
    context.GITHUB_WORKFLOW_REF === 'niobium-nz/tallyman/.github/workflows/infrastructure.yml@refs/heads/main' &&
    context.GITHUB_JOB === 'bootstrap', 'production_infrastructure_untrusted_context');
  return identity;
}

export async function verifyProtection({ environment, token, fetcher = fetch, context = process.env, operation }) {
  const identity = operation === 'pilot-capacity' ? pilotCapacityPlanContext(context) :
    operation === 'staging-status-diagnostic' ? stagingStatusDiagnosticContext(context) :
    operation === 'staging-readiness' ? stagingReadinessContext(context) :
    operation === 'evidence-proof' ? evidenceProofContext(context) :
    operation === 'evidence-assets-proof' ? evidenceAssetsProofContext(context) :
    operation === 'initial-pause' ? initialPauseContext(context) :
    operation === 'production-monitoring' ? monitoringContext(context) :
    operation === 'production-infrastructure' ? productionInfrastructureContext(context) : trustedContext(context);
  const stagingScoped = ['pilot-capacity','staging-status-diagnostic','staging-readiness', 'evidence-proof', 'evidence-assets-proof', 'initial-pause'].includes(operation);
  check(operation === undefined || (stagingScoped && environment === 'staging') ||
    (operation === 'production-monitoring' && environment === 'monitoring') ||
    (operation === 'production-infrastructure' && environment === 'production'), 'invalid_protection_operation');
  check(['staging', 'production', 'sandbox-integration', 'monitoring'].includes(environment) && token, 'missing_environment_protection_input');
  const get = async path => {
    let response;
    try { response = await fetcher(`https://api.github.com/repos/niobium-nz/tallyman/${path}`, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
      redirect: 'error', signal: AbortSignal.timeout(15000) }); } catch { check(false, 'environment_protection_unavailable'); }
    check(response.ok, 'environment_protection_unavailable');
    try { return await response.json(); } catch { check(false, 'environment_protection_unavailable'); }
  };
  const config = await get(`environments/${environment}`);
  check(config.name === environment && config.deployment_branch_policy, 'environment_not_protected');
  if (environment === 'monitoring') {
    // GitHub's documented environment response may include its native
    // branch_policy protection rule even with no approval or wait timer.
    // Verify the actual exact main branch independently below.
    const rules = config.protection_rules;
    const branchRule = Array.isArray(rules) && rules.length === 1 && rules[0]?.type === 'branch_policy' &&
      Object.keys(rules[0]).every(key => ['id', 'node_id', 'type'].includes(key)) &&
      (!Object.hasOwn(rules[0], 'id') || (Number.isSafeInteger(rules[0].id) && rules[0].id > 0)) &&
      (!Object.hasOwn(rules[0], 'node_id') || (typeof rules[0].node_id === 'string' && rules[0].node_id.length > 0));
    check(operation === 'production-monitoring' && Number.isSafeInteger(config.id) && config.id > 0 &&
      config.deployment_branch_policy.custom_branch_policies === true && config.deployment_branch_policy.protected_branches === false &&
      Array.isArray(rules) && (rules.length === 0 || branchRule), 'monitoring_environment_policy');
  }
  if (stagingScoped) check(config.deployment_branch_policy.custom_branch_policies === true,
    operation === 'initial-pause' ? 'initial_pause_requires_exact_main_policy' :
      operation === 'evidence-assets-proof' ? 'evidence_assets_proof_requires_exact_main_policy' :
      operation === 'evidence-proof' ? 'evidence_proof_requires_exact_main_policy' : 'readiness_requires_exact_main_policy');
  if (operation === 'initial-pause') check(config.deployment_branch_policy.protected_branches === false, 'initial_pause_requires_exact_main_policy');
  if(['pilot-capacity','staging-status-diagnostic'].includes(operation))check(config.deployment_branch_policy.protected_branches===false,'status_diagnostic_environment_policy');
  if (environment === 'sandbox-integration') check(context.GITHUB_EVENT_NAME === 'workflow_dispatch' &&
    config.deployment_branch_policy.custom_branch_policies === true, 'sandbox_environment_policy');
  if (config.deployment_branch_policy.custom_branch_policies === true) {
    const branches = await get(`environments/${environment}/deployment-branch-policies?per_page=100`);
    check(branches.total_count === 1 && branches.branch_policies?.length === 1 &&
      branches.branch_policies[0].name === 'main' && branches.branch_policies[0].type === 'branch', 'environment_branch_policy');
  } else {
    check(config.deployment_branch_policy.protected_branches === true, 'environment_branch_policy');
    check((await get('branches/main')).protected === true, 'environment_branch_policy');
  }
  if (stagingScoped) {
    const main = await get('branches/main');
    if(['pilot-capacity','staging-status-diagnostic'].includes(operation))check(main.protected===true,'status_diagnostic_main_unprotected');
    check(main.name === 'main' && main.commit?.sha === identity.commit,
      operation === 'initial-pause' ? 'initial_pause_source_not_current_main' :
      operation === 'evidence-assets-proof' ? 'evidence_assets_proof_source_not_current_main' :
      operation === 'evidence-proof' ? 'evidence_proof_source_not_current_main' : 'readiness_source_not_current_main');
  }
  if (environment === 'monitoring') {
    const main = await get('branches/main');
    check(main.name === 'main' && main.commit?.sha === identity.commit, 'monitoring_source_not_current_main');
  }
  if (environment === 'sandbox-integration') {
    const review = config.protection_rules?.find(rule => rule.type === 'required_reviewers');
    check(Array.isArray(review?.reviewers) && review.reviewers.length > 0, 'sandbox_reviewer_missing');
    const main = await get('branches/main');
    check(main.commit?.sha === identity.commit, 'sandbox_source_not_current_main');
  }
  if (operation === 'production-infrastructure') {
    check(config.deployment_branch_policy.custom_branch_policies === true && config.deployment_branch_policy.protected_branches === false,
      'production_infrastructure_environment_policy');
    const main = await get('branches/main');
    check(main.name === 'main' && main.commit?.sha === identity.commit, 'production_infrastructure_source_not_current_main');
  }
  if (environment === 'production') {
    const review = config.protection_rules?.find(rule => rule.type === 'required_reviewers');
    check(review?.reviewers?.length > 0, 'production_reviewer_missing');
    check(review.prevent_self_review !== true, 'production_owner_cannot_review');
  }
  return true;
}
if (isMain(import.meta)) {
  try {
    await verifyProtection({ environment: process.env.TARGET_ENVIRONMENT, token: process.env.GH_TOKEN, operation: process.env.TARGET_OPERATION });
    console.log('Environment protection verified.');
  } catch (error) { reportError(error); }
}
