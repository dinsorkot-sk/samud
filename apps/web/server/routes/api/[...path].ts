/** True for `.` or `..` steps in any spelling (`%2e%2e`, `%252e`, backslash): they could leave `/api` on the API server. */
function leavesApi(path: string): boolean {
  let plain = path.split('?')[0]!;
  // only the characters that matter: a stray `%` elsewhere must not switch the check off
  for (let before = ''; before !== plain;) {
    before = plain;
    plain = plain.replace(/%(?:25)+/g, '%').replace(/%2e/gi, '.').replace(/%2f/gi, '/').replace(/%5c/gi, '\\');
  }
  return /(^|[\\/])\.{1,2}([\\/]|$)/.test(plain);
}

/** These POST requests change nothing; one that nobody waits for must leave the print queue. */
function makesPdf(path: string): boolean {
  return /^\/api\/(reports\/\d+\/(pdf|design-preview)|ui\/action\/[^/]+\/pdf)$/.test(path.split('?')[0]!);
}

/**
 * Sends every `/api/**` request to the API. This is a route and not a `routeRules` proxy because a proxy rule does not
 * notice that the browser has left: live updates (`GET /api/bus`) never end, so each page refresh kept one more stream
 * open on the API until the user reached the limit and live updates stopped.
 */
export default defineEventHandler(async (event) => {
  if (leavesApi(event.path)) throw createError({ statusCode: 400, statusMessage: 'Bad Request' });
  const upstream = new AbortController();
  // only reads and PDFs are cut off: a write that the browser no longer waits for still finishes
  if (event.method === 'GET' || makesPdf(event.path)) event.node.res.once('close', () => upstream.abort());
  try {
    return await proxyRequest(event, `${useRuntimeConfig(event).apiProxy}${event.path}`, { fetchOptions: { signal: upstream.signal } });
  } catch (error) {
    if (!upstream.signal.aborted) throw error;
    // nobody is left to answer
    event._handled = true;
  }
});
