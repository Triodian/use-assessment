// The open demo (lib/identity/session.js, 3 Dec 2026): on the demo site a signed-out visitor is signed in as a viewer of
// the shared demo account and the page opens on the Australian worked example; a viewer changes nothing, sees no
// administration and causes no email. Uses the settings committed in wrangler.jsonc, live and test. The same file is in
// all four engagement apps.
//   node tests/open-demo.test.mjs
import fs from 'node:fs';
import worker from '../src/worker.js';
import { whoIs, hashPassword, demoViewer, demoOpenOn } from '../lib/identity/session.js';
let fails = 0; const check = (n, ok) => { console.log((ok ? 'PASS' : 'FAIL') + ' · ' + n); if (!ok) fails++; };

const cfg = JSON.parse(fs.readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8').split('\n').filter(l => !l.trim().startsWith('//')).join('\n'));
const sessions = new Map();
const DB = { prepare(sql) { let args = []; return { bind(...a) { args = a; return this; },
  async run() { if (/^INSERT INTO sessions/.test(sql)) sessions.set(args[0], { email: args[1], expires_at: args[3] }); return {}; },
  async all() { return { results: [] }; },
  async first() { return /FROM sessions/.test(sql) ? sessions.get(args[0]) || null : null; } }; } };
const TEST_PASSWORD = 'open-demo-test-password';
const DEMO_LOGIN = JSON.stringify([{ username: 'trio_demo', email: 'demo@triodian.com', hash: await hashPassword(TEST_PASSWORD) }]);
const sent = [];
console.error = () => {}; // the mock database has no tables, so reads end in the worker's 500; the test checks only that they are not refused

for (const [label, vars, route] of [['live', cfg.vars, cfg.routes[0]], ['test', cfg.env.test.vars, cfg.env.test.routes[0]]]) {
  const env = { DEMO_SESSION_KEY: 'unit-test-key-not-used-anywhere-else', ...vars, DB, DEMO_LOGIN, EMAIL: { send: async m => { sent.push(m); } },
    ASSETS: { fetch: r => new Response('asset ' + new URL(r.url).pathname + new URL(r.url).search) } };
  const HOST = 'https://' + route.pattern;
  const go = (path, init = {}) => worker.fetch(new Request(HOST + path, { redirect: 'manual', ...init }), env, { waitUntil() {} });

  check(`${label}: the open demo is on, with an Australian worked example`, demoOpenOn(env) && vars.DEMO_OPEN === 'on' && !!vars.DEMO_DEFAULT_EXAMPLE && (vars.DEFAULT_JURISDICTION || 'AU') === 'AU');
  let r = await go('/');
  const sc = r.headers.get('Set-Cookie') || '';
  check(`${label}: a signed-out visitor is not sent to the sign-in page`, r.status === 303 && !r.headers.get('Location').startsWith('/login'));
  check(`${label}: they are signed in across triodian.com, HttpOnly and Secure`, /^tri_demo=/.test(sc) && /Domain=triodian\.com/.test(sc) && /HttpOnly/.test(sc) && /Secure/.test(sc));
  const loc = new URL(r.headers.get('Location'), HOST);
  check(`${label}: and sent on to the worked example (${vars.DEMO_DEFAULT_EXAMPLE})`, loc.pathname === '/' && loc.searchParams.get('example') === vars.DEMO_DEFAULT_EXAMPLE && loc.searchParams.get('demo') === 'open');
  const cookie = sc.split(';')[0];
  r = await go(loc.pathname + loc.search, { headers: { Cookie: cookie } });
  check(`${label}: the marker is taken off the address and the example kept`, r.status === 303 && r.headers.get('Location') === '/?example=' + encodeURIComponent(vars.DEMO_DEFAULT_EXAMPLE));
  r = await go('/?example=' + encodeURIComponent(vars.DEMO_DEFAULT_EXAMPLE), { headers: { Cookie: cookie } });
  check(`${label}: then the page opens`, r.status === 200 && (await r.text()).startsWith('asset /'));
  r = await go('/?example=other');
  check(`${label}: a link naming an example keeps it`, new URL(r.headers.get('Location'), HOST).searchParams.get('example') === 'other');
  r = await go('/?demo=open');
  check(`${label}: a browser that refuses the cookie gets the sign-in page, not a loop`, r.status === 303 && r.headers.get('Location') === '/login?next=%2F');

  const req = (p, init = {}) => new Request(HOST + p, { ...init, headers: { Cookie: cookie, ...(init.headers || {}) } });
  check(`${label}: the API sees the demo account`, (await whoIs(req('/api/me'), env)).email === 'demo@triodian.com');
  check(`${label}: as a viewer`, await demoViewer(req('/api/me'), env));
  r = await go('/api/me', { headers: { Cookie: cookie } });
  check(`${label}: a viewer can read`, r.status !== 403 && r.status !== 401);
  for (const [m, p] of [['POST', '/api/engagement'], ['PUT', '/api/engagement'], ['DELETE', '/api/engagement'], ['POST', '/api/admin/users'], ['GET', '/api/admin/users'], ['GET', '/api/admin/notifications']]) {
    r = await go(p, { method: m, headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: m === 'GET' ? undefined : '{"email":"someone@example.com"}' });
    check(`${label}: a viewer is refused ${m} ${p}`, r.status === 403 && (await r.json()).code === 'demo_view_only');
  }
  check(`${label}: and nothing was emailed`, sent.length === 0);

  // The demo password gives the demo account's full rights, as before.
  r = await go('/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ username: 'trio_demo', password: TEST_PASSWORD, next: '/' }).toString() });
  const full = (r.headers.get('Set-Cookie') || '').split(';')[0];
  check(`${label}: signing in with the demo password is not a viewer`, /^tri_demo=/.test(full) && !(await demoViewer(new Request(HOST + '/', { headers: { Cookie: full } }), env)));
  r = await go('/api/admin/users', { headers: { Cookie: full } });
  check(`${label}: and is not refused as one`, r.status !== 403 || (await r.json()).code !== 'demo_view_only');

  // A person who signs in as themselves is never held back by a viewer cookie left from the open demo.
  sessions.set('person', { email: 'person@example.com', expires_at: '2999-01-01T00:00:00Z' });
  const realReq = new Request(HOST + '/', { headers: { Cookie: cookie + '; ' + (vars.SUITE_SESSION_COOKIE || 'tri_suite') + '=x; tri_session=x' } });
  const realEnv = { ...env, IDENTITY: { prepare: () => ({ bind() { return this; }, async run() { return {}; }, async first() { return { email: 'person@example.com', expires_at: '2999-01-01T00:00:00Z' }; } }) } };
  check(`${label}: a person's own session comes before a viewer cookie`, (await whoIs(realReq, realEnv)).email === 'person@example.com' && !(await demoViewer(realReq, realEnv)));

  // Off: a client site (no SUITE_DEMO), or DEMO_OPEN off, keeps the sign-in page.
  for (const [why, e] of [['DEMO_OPEN off', { ...env, DEMO_OPEN: 'off' }], ['SUITE_DEMO off', { ...env, SUITE_DEMO: 'off' }], ['no demo account', { ...env, DEMO_LOGIN: '' }], ['no session key', { ...env, DEMO_SESSION_KEY: '' }]]) {
    r = await worker.fetch(new Request(HOST + '/', { redirect: 'manual' }), e, { waitUntil() {} });
    check(`${label}: with ${why}, a signed-out visitor gets the sign-in page`, r.headers.get('Location') === '/login?next=%2F' && !r.headers.get('Set-Cookie'));
  }
}
console.log(fails ? fails + ' failed' : 'all passed'); if (fails) process.exit(1);
