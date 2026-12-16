/**
 * Cloudflare Worker: relay between the bot (Railway) and the website (Hostinger).
 *
 * Why: Hostinger's network resets HTTPS connections from Railway's shared IP before they reach the website, and that
 * filter can't be changed from a shared hosting account. Through this Worker the site sees Cloudflare's IPs instead.
 *
 * It forwards ONLY /api_bridge.php (method, query, body, Authorization header) and nothing else, so it is not an open
 * proxy. The website still checks the bridge secret itself; this Worker never sees or stores it beyond passing it on.
 *
 * Set up (free plan is plenty: ~3,000 requests a day, the limit is 100,000):
 *   1. dash.cloudflare.com -> Workers & Pages -> Create -> Worker -> name it (e.g. tygo-relay) -> Deploy
 *   2. Edit code -> replace everything with this file -> Deploy
 *   3. Railway -> the bot -> Variables -> add  BRIDGE_URL = https://tygo-relay.<your-subdomain>.workers.dev
 *   4. Discord: /sitelink netcheck -> "Request through the relay" should be green
 */
const SITE = 'https://tygogambles.com';

export default {
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === '/' || url.pathname === '/health') return new Response('relay ok', { headers: { 'Content-Type': 'text/plain' } });
    if (url.pathname !== '/api_bridge.php') return new Response('Not found', { status: 404 });
    if (!['GET', 'POST'].includes(request.method)) return new Response('Method not allowed', { status: 405 });

    const headers = { 'Content-Type': request.headers.get('Content-Type') || 'application/json' };
    const auth = request.headers.get('Authorization');
    if (auth) headers.Authorization = auth;

    try {
      const res = await fetch(SITE + '/api_bridge.php' + url.search, {
        method: request.method,
        headers,
        body: request.method === 'POST' ? await request.arrayBuffer() : undefined,
        redirect: 'manual',
      });
      return new Response(res.body, { status: res.status, headers: { 'Content-Type': res.headers.get('Content-Type') || 'application/json', 'Cache-Control': 'no-store' } });
    } catch (e) {
      return new Response(JSON.stringify({ ok: false, error: 'relay could not reach the website: ' + (e && e.message ? e.message : 'error') }),
        { status: 502, headers: { 'Content-Type': 'application/json' } });
    }
  },
};
