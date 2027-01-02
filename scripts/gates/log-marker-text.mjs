// Pure recognition of fixed application evidence marker names. A mention
// alone is never a valid record or proof. Conservative detection is used
// before treating an ambiguous or malformed string as unrelated output.
export function mentionsLogMarker(source, marker) {
  if (typeof source !== 'string') return false;
  return source.includes(marker)
    || source.replace(/\\u([0-9a-fA-F]{4})/gu, (_, digits) => String.fromCharCode(Number.parseInt(digits, 16))).includes(marker)
    || (source.match(/"(?:[^"\\]|\\.)*"/gu) ?? []).some(text => {
      try { return JSON.parse(text).includes(marker); } catch { return false; }
    });
}
