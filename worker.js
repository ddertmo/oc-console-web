// OC Console Web IDE — GitHub device-flow CORS proxy (Cloudflare Worker).
//
// Why: github.com/login/device/code and /login/oauth/access_token do not
// send CORS headers, so a browser page cannot read their responses
// ("Failed to fetch"). This worker forwards ONLY those two endpoints and
// adds CORS headers. It stores NO secrets (device flow needs none) and
// never sees your GitHub token values beyond forwarding the token
// response straight back to your browser.
//
// Deploy (free, ~2 minutes):
//   1. dash.cloudflare.com → Workers & Pages → Create → Worker
//   2. Replace the default code with this file → Deploy
//   3. Copy the workers.dev URL into the IDE: Settings → OAuth proxy URL
//
// The IDE calls:  <proxy>/login/device/code
//                 <proxy>/login/oauth/access_token
// with the same form-encoded bodies it would send to github.com.

const ALLOWED_PATHS = new Set(['/login/device/code', '/login/oauth/access_token']);

export default {
  async fetch(request) {
    const url = new URL(request.url);
    const cors = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Accept',
    };
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: cors });
    }
    if (request.method !== 'POST' || !ALLOWED_PATHS.has(url.pathname)) {
      return new Response(JSON.stringify({ error: 'not_found', error_description: 'Only GitHub device-flow endpoints are proxied.' }), {
        status: 404,
        headers: { ...cors, 'Content-Type': 'application/json' },
      });
    }
    const body = await request.text();
    const upstream = await fetch(`https://github.com${url.pathname}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body,
    });
    const text = await upstream.text();
    return new Response(text, {
      status: upstream.status,
      headers: { ...cors, 'Content-Type': upstream.headers.get('Content-Type') || 'application/json' },
    });
  },
};
