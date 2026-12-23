/**
 * Sends every `/api/**` request to the API. This is a route and not a `routeRules` proxy because a proxy rule does not
 * notice that the browser has left: live updates (`GET /api/bus`) never end, so each page refresh kept one more stream
 * open on the API until the user reached the limit and live updates stopped.
 */
export default defineEventHandler(async (event) => {
  const upstream = new AbortController();
  // only reads are cut off: a write that the browser no longer waits for still finishes
  if (event.method === 'GET') event.node.res.once('close', () => upstream.abort());
  try {
    return await proxyRequest(event, `${useRuntimeConfig(event).apiProxy}${event.path}`, { fetchOptions: { signal: upstream.signal } });
  } catch (error) {
    if (!upstream.signal.aborted) throw error;
    // nobody is left to answer
    event._handled = true;
  }
});
