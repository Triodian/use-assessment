// Cloudflare Worker entry point for the AI Use Assessment app.
// Static files in /public (the app, /admin and /profile) are served by Cloudflare. Requests to /api/* come here.
// All the app logic is in lib/core (cloud-neutral); this file only connects it to Cloudflare:
//   identity  → lib/identity/cloudflare-access.js (Cloudflare Access sign-in)
//   storage   → lib/store/d1.js (Cloudflare D1); users from lib/identity/people.js when IDENTITY is bound
//   calibration → the AI Risk Appetite app's issued calibration set, through the APPETITE service binding
//                 (plan task 1B.4) or, on a platform without bindings, HTTPS with LINK_SECRET (lib/platform/links.js);
//                 the older Access service token still works where neither is set
//   email     → Cloudflare Email Service binding EMAIL, only when NOTIFY_SENDING is "on" (off by default)
// The same handler runs on Node with SQLite (src/node.js, lib/platform/node.js): env is the platform (development plan ID.3).
import { whoIs, handleAuth, gate, markDemo, demoViewer, viewerRefusal } from '../lib/identity/session.js';
import { serviceLink, handleLink } from '../lib/platform/links.js';
import { statusForService } from './status.js';
import { d1Store } from '../lib/store/d1.js';
import { identityUsers, withIdentity } from '../lib/identity/people.js';
import { handle, issuedFeedback, assessmentEvidence } from '../lib/core/api.js';
import { dueReminders, deliver } from '../lib/core/notify.js';

const json = (obj, status = 200) => new Response(JSON.stringify(obj), {
  status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
});

/** Reads the issued calibration set from the Risk Appetite app, or null while that link is not configured.
 *  First choice: the APPETITE service binding to the app's AppetiteService entrypoint (no URL, no secret).
 *  Kept for one release: APPETITE_URL with an Access service token, for a site that has no binding yet. */
export function calibrationReader(env) {
  const link = serviceLink(env, 'APPETITE', ['calibrationSet']);
  if (link && typeof link.calibrationSet === 'function') return async () => {
    let r;
    try { r = await link.calibrationSet(); }
    catch (e) { console.error(e); return { status: 503, error: 'The Risk Appetite app could not be reached through the APPETITE service binding. Check that the binding names the Risk Appetite Worker deployed in this account.' }; }
    if (!r || r.status !== 200) return { status: (r && r.status) || 502, error: (r && r.body && r.body.error) || 'The Risk Appetite app did not return a calibration set.' };
    return r.body;
  };
  if (!env.APPETITE_URL || !env.APPETITE_CLIENT_ID || !env.APPETITE_CLIENT_SECRET) return null;
  return async () => {
    const r = await fetch(env.APPETITE_URL.replace(/\/$/, '') + '/api/calibration-set', {
      headers: { 'CF-Access-Client-Id': env.APPETITE_CLIENT_ID, 'CF-Access-Client-Secret': env.APPETITE_CLIENT_SECRET, Accept: 'application/json' },
      redirect: 'manual',
    });
    const text = await r.text();
    let body = null; try { body = JSON.parse(text); } catch (e) { /* not JSON: usually the Access sign-in page */ }
    if (!r.ok || !body) return { status: r.status, error: body && body.error ? body.error : `The Risk Appetite app answered ${r.status}. Check the service token and its policy.` };
    return body;
  };
}

/** Returns a function that emails one message, or null while sending is switched off. */
function emailSender(env) {
  if (env.NOTIFY_SENDING !== 'on' || !env.EMAIL || !env.NOTIFY_FROM) return null;
  return m => env.EMAIL.send({ to: m.to, from: { email: env.NOTIFY_FROM, name: 'AI Use Assessment' }, subject: m.subject, text: m.text });
}
const siteUrl = (env, request) => env.SITE_URL || (request ? new URL(request.url).origin : 'https://use-assessment.triodian.com');

/** DEMO ADDITION: emails in DEMO_ADMINS (comma-separated) are made administrators when they sign in. */
const demoAdmins = env => String(env.DEMO_ADMINS || '').split(',').map(e => e.trim().toLowerCase()).filter(Boolean);

/** The app's store. With the IDENTITY binding (the suite's shared identity database, plan task 1B.2) its users and their
 *  roles come from there, so a person is added once for the suite; everything else stays in this app's own database. */
const APP_ID = 'use-assessment';
const storeFor = env => withIdentity(d1Store(env.DB), env.IDENTITY ? identityUsers(env.IDENTITY, APP_ID, env.DB) : null);

/** The in-use feed for another Triodian app over a service binding (src/service.js; plan task 3.7). */
export async function feedbackForService(env) {
  if (!env.DB) return { status: 503, body: { error: 'The database is not connected to the Use Assessment app yet.' } };
  try { return await issuedFeedback(d1Store(env.DB)); }
  catch (e) { console.error(e); return { status: 500, body: { error: 'The Use Assessment app hit an error reading the in-use feed.' } }; }
}

/** The artefacts for the APRA letter evidence index, for another Triodian app over a service binding (task R.2). */
export async function evidenceForService(env) {
  if (!env.DB) return { status: 503, body: { error: 'The database is not connected to the Use Assessment app yet.' } };
  try { return await assessmentEvidence(d1Store(env.DB)); }
  catch (e) { console.error(e); return { status: 500, body: { error: 'The Use Assessment app hit an error listing its artefacts.' } }; }
}

/** What the other apps may read from this one over a link (the service entrypoints in src/service.js and
 *  src/status-service.js on Cloudflare; /api/link/<method> with LINK_SECRET elsewhere, lib/platform/links.js). */
export const LINK_METHODS = { feedback: feedbackForService, evidence: evidenceForService, status: async env => ({ status: 200, body: await statusForService(env) }) };

/** The commit this Worker was deployed from (APP_COMMIT, set by the gated workflow's deploy step), on every response
 *  as X-Triodian-Release and at /api/version, so a test can attest the deployed revision rather than infer it
 *  (penetration retest 16 Nov 2026: "live authentication results alone do not establish that the fixes are deployed";
 *  development plan P.14). The repositories are public, so the commit is not a secret. */
export const release = env => String((env && env.APP_COMMIT) || '').trim() || 'unknown';
const withRelease = (res, env) => { try { const r = new Response(res.body, res); r.headers.set('X-Triodian-Release', release(env)); return r; } catch (e) { return res; } };

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === '/api/version' && request.method === 'GET') return withRelease(json({ app: APP_ID, commit: release(env), site: env.SITE_LABEL || '' }), env);
    return withRelease(await this.app(request, env, ctx), env);
  },
  async app(request, env, ctx) {
    const url = new URL(request.url);
    // Sign-in: /login (a static page), /auth/* (lib/identity/session.js). Pages need a session; assets do not.
    if (url.pathname.startsWith('/auth/')) return (await handleAuth(request, env)) || new Response('Not found', { status: 404 });
    if (!url.pathname.startsWith('/api/')) return (await gate(request, env)) || markDemo(await env.ASSETS.fetch(request), env);
    // Another app of the suite, over HTTPS with the deployment's LINK_SECRET (only where there are no service bindings).
    const link = await handleLink(request, env, LINK_METHODS);
    if (link) return link;

    const who = await whoIs(request, env);
    // The open demo is view-only: a viewer changes nothing, sees no administration and causes no email.
    const refused = await viewerRefusal(request, env);
    if (refused) return refused;
    const viewer = await demoViewer(request, env);
    if (!who.email) return json({ error: who.error }, who.status || 401);
    if (!env.DB) return json({ error: 'The database is not connected to this site yet.' }, 503);

    try {
      const r = await handle({
        method: request.method, path: url.pathname, email: who.email, text: () => request.text(),
        demoAdmins: viewer ? [] : demoAdmins(env),
        firstAdmins: String(env.FIRST_ADMINS || '').split(',').map(e => e.trim().toLowerCase()).filter(Boolean),
        site: env.SITE_LABEL || '', readCalibration: calibrationReader(env),
        // The jurisdiction and sector this deployment starts in (set at install); a new engagement starts on their pack.
        defaults: { jurisdiction: String(env.DEFAULT_JURISDICTION || 'AU').toUpperCase(), sector: env.DEFAULT_SECTOR || '' },
        linkMissing: serviceLink(env, 'APPETITE', ['calibrationSet']) ? [] : ['the APPETITE service binding'],
        origin: siteUrl(env, request), sender: viewer ? null : emailSender(env), defer: p => ctx.waitUntil(p),
      }, storeFor(env));
      return json(r.body, r.status);
    } catch (e) {
      console.error(e);
      return json({ error: 'The server hit an error. Try again.' }, 500);
    }
  },

  // Daily: remind counsel about questions open for a week or more.
  async scheduled(event, env, ctx) {
    if (!env.DB) return;
    const store = storeFor(env);
    ctx.waitUntil((async () => {
      await store.init();
      const e = await store.getEngagement(); if (!e) return;
      const today = new Intl.DateTimeFormat('en-CA', { timeZone: env.REMINDER_TZ || 'Australia/Brisbane' }).format(new Date());
      await deliver(dueReminders(e.data, await store.listUsers(), today, siteUrl(env)), store, emailSender(env), new Date().toISOString());
    })());
  },
};
