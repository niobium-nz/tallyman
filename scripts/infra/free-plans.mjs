// The subscription API documents Paid and Provisioned as distinct from Trial,
// AwaitingPayment, Failed, Cancelled and Expired. A price of zero by itself is
// not an activation receipt. Never print subscription records or mutate billing.
export function freePlanStatus(rows) {
  if (!Array.isArray(rows)) return 'free_plan_unverified';
  let access = 0, workers = 0;
  for (const row of rows) {
    const state = row?.state;
    if (state === 'Cancelled' || state === 'Expired') continue;
    const id = row?.rate_plan?.id, name = row?.rate_plan?.public_name;
    if (typeof id !== 'string' || !id.trim() || (name != null && typeof name !== 'string')) return 'free_plan_unverified';
    const product = id + ' ' + (name ?? '');
    if (!/worker|teams|zero.?trust|access/i.test(product)) continue;
    if (state !== 'Paid' && state !== 'Provisioned') return 'free_plan_unverified';
    if (typeof row.price !== 'number' || !Number.isFinite(row.price) || row.price < 0) return 'free_plan_unverified';
    if (row.price !== 0 || !['teams_free', 'workers_free'].includes(id)) return 'paid_plan';
    if (id === 'teams_free') access++;
    else workers++;
  }
  if (access > 1 || workers > 1) return 'free_plan_unverified';
  // Workers defaults to Free without a paid product. Access requires an
  // existing, explicit teams_free subscription in the selected account.
  return access === 1 ? 'verified' : 'access_enrollment_required';
}
