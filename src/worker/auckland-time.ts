// Reuse the scheduler's existing formatter for the same Auckland business
// calendar. UTC quota and retention calculations remain separate.
const auckland = new Intl.DateTimeFormat('en-NZ', {
  timeZone: 'Pacific/Auckland', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});

export function localParts(epoch: number): Record<string, number> {
  return Object.fromEntries(auckland.formatToParts(new Date(epoch * 1000))
    .filter(({ type }) => type !== 'literal').map(({ type, value }) => [type, Number(value)]));
}

/** The existing budget month uses Auckland's civil year and month, not UTC. */
export function budgetMonthAt(epochMilliseconds: number): string {
  const parts = Object.fromEntries(auckland.formatToParts(new Date(epochMilliseconds))
    .map(({ type, value }) => [type, value]));
  return `${parts.year}-${parts.month}`;
}
