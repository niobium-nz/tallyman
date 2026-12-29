const headers = {
  'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
};
export function json(value: unknown, status = 200): Response { return Response.json(value, { status, headers }); }
export function apiError(status: number, code: string, message = code): Response {
  return json({ error: { code, message, requestId: crypto.randomUUID() } }, status);
}
export function privateResponse(response: Response): Response {
  const copy = new Response(response.body, response);
  for (const [key, value] of Object.entries(headers)) copy.headers.set(key, value);
  return copy;
}
