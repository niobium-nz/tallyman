// Cloudflare documents script_name for consumer writes. Current consumer GET
// responses also use script; no caller may select one alias over a conflict.
export function ownedConsumer(row, state) {
  if (!row || typeof row !== 'object' || Array.isArray(row) || row.type !== 'worker' ||
      typeof row.consumer_id !== 'string' || !/^[A-Za-z0-9-]{8,128}$/.test(row.consumer_id)) return false;
  const aliases = ['script_name', 'script'].filter(key => Object.hasOwn(row, key));
  return aliases.length > 0 && aliases.every(key => row[key] === state.workerName) &&
    (!Object.hasOwn(row, 'queue_id') || row.queue_id === state.queue.id) &&
    (!Object.hasOwn(row, 'queue_name') || row.queue_name === state.queue.name) &&
    (!Object.hasOwn(row, 'dead_letter_queue') || row.dead_letter_queue === '');
}

// Compare an embedded summary and its consumer-list row only after verifying
// both against the same owner/Queue. Keep each raw endpoint's stable snapshot
// separately; unrelated configuration and setting differences still matter.
export function comparableConsumer(row, state) {
  if (!ownedConsumer(row, state)) throw new TypeError('Unverified Queue consumer identity');
  const { script, script_name, queue_id, queue_name, created_on, modified_on, dead_letter_queue, ...rest } = row;
  return { ...rest, script_name: state.workerName, dead_letter_queue: '' };
}
