/**
 * cloud-config.js — where the app talks to, baked in at deploy time.
 *
 * The endpoint is committed because it is not a secret: the worker refuses
 * every request that does not carry the token, so knowing the URL buys nothing.
 *
 * The token is NOT committed. `.github/workflows/pages.yml` substitutes the
 * placeholder below with the KCAL_APP_TOKEN repository secret while building the
 * Pages artifact, so the value reaches the published site without ever entering
 * git history. That matters because this repository is public: a token in a
 * commit stays readable forever, survives rotation, and is harvested by the
 * credential scanners that crawl public repos.
 *
 * Be clear about what this does NOT achieve. The published bundle contains the
 * token in plain text, so anyone who opens devtools on the live site can read
 * it, and CORS does not help -- ALLOWED_ORIGIN only restrains other pages'
 * JavaScript, never curl. Build-time injection keeps the token out of git and
 * makes rotation a secret change instead of a commit; it does not make a
 * client-side token secret. The control that actually bounds the damage is the
 * worker's daily request cap plus a spend limit at the model provider.
 */

export const CLOUD_ENDPOINT = 'https://kcal-vision-proxy.ianwu-kcal.workers.dev';

/** Replaced at deploy time. Left as-is for local development. */
export const CLOUD_TOKEN = '__KCAL_APP_TOKEN__';

/**
 * True when the build substituted a real token.
 *
 * Tested by prefix rather than by comparing against the placeholder spelled out
 * again -- a second literal copy would itself be substituted, and the check
 * would then compare the token to itself and always report "injected".
 */
export const tokenInjected = () => !/^__KCAL_/.test(CLOUD_TOKEN) && CLOUD_TOKEN.length > 0;
