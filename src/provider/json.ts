const MAX_CID = '18446744073709551615';

export function isCid(value: unknown): value is string {
  return typeof value === 'string' && /^[1-9]\d{0,19}$/.test(value)
    && (value.length < MAX_CID.length || value <= MAX_CID);
}

/**
 * Preserve the exact decimal token for numeric CID properties before JSON.parse.
 * This scanner skips complete quoted strings, so text resembling JSON inside a
 * title cannot be mistaken for a CID property. JSON.parse validates all syntax.
 */
export function parseLosslessCidJson(text: string): unknown {
  const pieces: string[] = [];
  let copiedThrough = 0;
  let cursor = 0;
  while (cursor < text.length) {
    if (text[cursor] !== '"') { cursor++; continue; }
    const start = cursor++;
    let closed = false;
    while (cursor < text.length) {
      if (text[cursor] === '\\') { cursor += 2; continue; }
      if (text[cursor++] === '"') { closed = true; break; }
    }
    if (!closed) throw new SyntaxError('Invalid JSON string');
    const end = cursor;
    let after = cursor;
    while (/\s/.test(text[after] ?? '') && after < text.length) after++;
    if (text[after] !== ':') continue;
    const rawKey = text.slice(start, end);
    const isCidKey = rawKey === '"cid"'
      || (rawKey.length <= 20 && rawKey.includes('\\') && JSON.parse(rawKey) === 'cid');
    if (!isCidKey) continue;
    after++;
    while (/\s/.test(text[after] ?? '') && after < text.length) after++;
    if (!/[0-9-]/.test(text[after] ?? '')) continue;
    const match = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(text.slice(after));
    if (!match || !isCid(match[0])) throw new SyntaxError('Invalid numeric CID');
    pieces.push(text.slice(copiedThrough, after), `"${match[0]}"`);
    copiedThrough = after + match[0].length;
    cursor = copiedThrough;
  }
  if (!pieces.length) return JSON.parse(text) as unknown;
  pieces.push(text.slice(copiedThrough));
  return JSON.parse(pieces.join('')) as unknown;
}
