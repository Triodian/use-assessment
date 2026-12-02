# The demo sign-in

The demo sites let people sign in with the shared account `trio_demo`, without an email code. Two Worker secrets make it
work. Neither is in this repository.

| Secret | What it holds | Where |
| --- | --- | --- |
| `DEMO_LOGIN` | The account: `[{"username": "trio_demo", "email": "demo@triodian.com", "hash": "...", "anyCharAt": [3]}]`. The password is held only as a PBKDF2 hash. | The live and test Worker of each engagement app |
| `DEMO_SESSION_KEY` | The key that signs the demo cookie, shared across triodian.com | The same value in every app |

Client deployments set neither: they have no demo sign-in.

## Making the hash and setting it

The hash was public in this repository's history before it became a secret, so the password must be changed when it
moves. In a checkout of any of the four engagement apps, make the new hash (the password is typed at the prompt and
not stored):

```
node -e "import('./lib/identity/session.js').then(async m => { const rl = (await import('node:readline/promises')).createInterface({ input: process.stdin, output: process.stdout }); const p = await rl.question('New trio_demo password: '); rl.close(); console.log(JSON.stringify([{ username: 'trio_demo', email: 'demo@triodian.com', hash: await m.hashPassword(p) }])); })"
```

Then set the printed value as the secret on each Worker, after the change that removes it from `wrangler.jsonc` has
deployed (a Worker cannot hold a variable and a secret with the same name):

```
npx wrangler secret put DEMO_LOGIN                # live
npx wrangler secret put DEMO_LOGIN --env test     # test site
```

Until it is set, the demo sign-in on that site says the username or password is wrong; email sign-in is unaffected.
`anyCharAt` (optional) lists character positions where any character is accepted, for a password with a character
that is not on every keyboard; the hash is then made with `maskPassword()` applied first.

## The open demo (3 December 2026)

On the demo sites a visitor needs no sign-in. With `SUITE_DEMO` and `DEMO_OPEN` both `on` (wrangler.jsonc), a signed-out
visitor to a page is given the demo cookie for the demo account and sent on to the worked example named by
`DEMO_DEFAULT_EXAMPLE` (the app's Australian example), unless the link already names one with `?example=`. Links from
Obligations Atlas and Triodian Start therefore open straight into the app.

That cookie is made without the password, so its holder is a **viewer**, as is anyone who came in by Triodian Start's
Try first. A viewer:

- can read every page and open the worked examples (which are never saved anyway);
- is refused any change (any API call other than GET or HEAD) and all of `/api/admin/*`, with a 403 and the code
  `demo_view_only`;
- causes no email: the Worker passes no sender for a viewer.

Signing in at `/login` with `trio_demo` and its password gives the demo account its full rights, as before. A person who
signs in as themselves is never treated as a viewer, even with a viewer cookie left in the browser.

If a browser refuses the cookie, the visitor is sent to the sign-in page rather than round in a loop. Client
deployments set neither `SUITE_DEMO` nor `DEMO_OPEN`, so their pages keep requiring a sign-in. Tests:
`tests/open-demo.test.mjs` (the same file in all four apps) and `tests/login.test.mjs`.
