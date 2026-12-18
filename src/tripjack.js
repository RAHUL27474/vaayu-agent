// Tripjack supplier API (flights now; hotels once the v3 document arrives).
//   TRIPJACK_API_KEY   the key from Tripjack's API Configuration page (sent as the "apikey" header)
//   TRIPJACK_HOST      apitest.tripjack.com (UAT, the default) or the production host Tripjack gives after sign-off
//   TRIPJACK_BASE_URL  full base URL; overrides the host (the tests point it at a stand-in server)
// Tripjack only answers from IPs whitelisted on its API Configuration page; anything else gets errCode 408.
const env = process.env;

const enabled = () => Boolean(env.TRIPJACK_API_KEY);
const base = () => (env.TRIPJACK_BASE_URL || `https://${env.TRIPJACK_HOST || 'apitest.tripjack.com'}`).replace(/\/$/, '');
const isTest = () => !env.TRIPJACK_BASE_URL && /apitest/.test(env.TRIPJACK_HOST || 'apitest');

class TripjackError extends Error {
  constructor(message, { code = null, status = 0, uncertain = false } = {}) {
    super(message);
    this.code = code;
    this.status = status;
    // true when the request may have reached Tripjack (timeout, gateway error): its effect is unknown.
    this.uncertain = uncertain;
  }
}

// What agents see for Tripjack's error codes; anything else shows Tripjack's own message.
const FRIENDLY = {
  408: 'Tripjack refused the request from this server (IP not whitelisted). Ask VaayuTrip support.',
  412: 'The Tripjack API key is not valid. Ask VaayuTrip support.',
  805: 'The Tripjack API key is not valid. Ask VaayuTrip support.',
  806: 'The VaayuTrip account at Tripjack is inactive. Ask VaayuTrip support.',
};

/** Calls Tripjack. Resolves with the JSON body; throws a TripjackError when Tripjack says it failed. */
async function call(path, body, { method = 'POST', timeout = 60000 } = {}) {
  if (!enabled()) throw new TripjackError('Live flights are not switched on yet.');
  let r;
  try {
    r = await fetch(base() + path, {
      method,
      headers: { apikey: env.TRIPJACK_API_KEY, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeout),
    });
  } catch (e) {
    const timedOut = e.name === 'TimeoutError' || e.name === 'AbortError';
    throw new TripjackError(timedOut ? 'Tripjack took too long to answer.' : 'Could not reach Tripjack.', { uncertain: timedOut });
  }
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* gateway pages are HTML */ }
  if (!json) throw new TripjackError(`Tripjack is not answering properly right now (HTTP ${r.status}). Try again in a minute.`, { status: r.status, uncertain: r.status >= 500 });
  if (json.status && json.status.success === false) {
    const err = (json.errors && json.errors[0]) || {};
    const code = err.errCode ? Number(err.errCode) : null;
    throw new TripjackError(FRIENDLY[code] || err.message || 'Tripjack could not do that.', { code, status: json.status.httpStatus || r.status });
  }
  if (!r.ok) throw new TripjackError(`Tripjack could not do that (HTTP ${r.status}).`, { status: r.status, uncertain: r.status >= 500 });
  return json;
}

module.exports = { call, enabled, isTest, TripjackError };
