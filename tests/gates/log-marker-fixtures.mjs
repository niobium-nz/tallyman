// Entirely invented malformed and ambiguous marker text, for local reader
// integrity regressions. These are never sent to an actual endpoint.
export function malformedMarkerCandidates(marker) {
  const escaped='\\u'+marker.charCodeAt(0).toString(16).padStart(4,'0')+marker.slice(1);
  return [
    '{"event":"'+marker+'","event":"ordinary"}',
    '{"event":"'+escaped+'","event":"ordinary"}',
    '{"event":"'+escaped+'"',
    '{"event":"'+escaped,
  ];
}
export function duplicatedMarkerVersion(value) {
  return JSON.stringify(value).replace('"schemaVersion":1','"schemaVersion":0,"schemaVersion":1');
}
