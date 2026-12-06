# AuMeet invitation gateway and attack protection

This document describes what is implemented, how it was verified, and what it does **not** protect against.
It is not a guarantee of immunity from attacks: it describes defences that raise the cost of specific attacks.

Code: `server/src/security/*`, `server/src/routes/gate.ts`, `server/src/routes/admin.ts`,
`server/src/scripts/security-admin.ts`, `web/src/app/auth/gate.ts`, `web/src/app/pages/admin/security-page.ts`,
`web/nginx.conf.template`. Settings: `server/.env.example` (section "invitation gate").

## 1. Request path

```
browser ──TLS──▶ Caddy (HTTPS, HSTS) ──▶ nginx (web container: static app, CSP, /api proxy, gate pre-check)
                                                   └──▶ server (Express): securityGuard ▶ cors/csrf ▶ inviteGate ▶ routes
```

Client addresses come from `X-Forwarded-For` **only when the hop that sent it is in `TRUSTED_PROXIES`**
(default in Docker: `loopback,uniquelocal` – Caddy and nginx on the private Docker network). A visitor who reaches
nginx directly cannot choose the address the server sees.

## 2. Controls implemented

| Area | Control |
|---|---|
| **Gate, default deny** | Without an account session, every `/api` route answers `401 invitation_required` except: health, gate status/check/challenge/validate/leave, logout, email-verify. Sign-in, registration, password reset, OAuth start, and joining a meeting by code additionally need a valid grant. Path tricks (case, `//`, `%2e`, trailing segments) fall to deny. Forged/old sessions (bad signature, revoked `tokenVersion`) do not count as sessions. If the protection store is unreachable, the gate **fails closed** (503). |
| **Pages** | nginx serves `/login`, `/signup`, `/forgot-password` only after `GET /api/gate/check` says the visitor has a grant or a genuinely signed session (`auth_request`); otherwise 302 to `/gate`. The Angular guards do the same for in-app navigation. |
| **Invitation keys** | 160 bits from the OS CSPRNG, written `AUM-XXXX-…` (Crockford base-32). Stored only as HMAC-SHA-256 keyed with `INVITE_KEY_PEPPER` (or a key derived from `JWT_SECRET`), so a database copy alone cannot test guesses. Shown once, at creation. Expiry, revocation, use limits and single use are checked and the use counted in **one atomic update** (two simultaneous uses of a single-use key: exactly one wins). Every refusal is the same message and code; no "expired" / "revoked" / "used" distinction. |
| **Grant** | `aumeet_gate` cookie: random id + HMAC, httpOnly, `SameSite=Lax`, `Secure` in production. Server-side record (hashed id) with expiry (30 min), an attempt budget (15 sign-in attempts), bound to the browser (user-agent + language hash) and network (IPv4 /16, IPv6 /48). Revoked on sign-in. It opens the sign-in endpoints only – it never grants application access. A copied cookie used elsewhere, a forged one, or a replay after leave/sign-in is refused. |
| **Rate limits** (Redis, atomic Lua sliding windows on Redis's own clock) | Per address: gate 20 / 15 min, login 30 / 15 min, register 10 / h, reset 10 / h, all API 1200 / 5 min. Per device: login 20 / 15 min. Per key fingerprint: 10 failures / h across all addresses. Per account: 3 reset emails / h. Every refusal: `429` with `Retry-After`. IPv6 is counted per /64 so rotating addresses inside one allocation doesn't help; IPv4-mapped IPv6 is treated as IPv4. |
| **Wrong invitation keys** | 5 wrong keys per address in 15 min → pause of 15 min, then 60 min, 4 h, 24 h (progressive within a day). Counted per address, not per cookie, so incognito windows/new cookies don't reset it. 30 wrong keys from anywhere in 10 min → proof-of-work challenge for everyone for 30 min (admin can end it). |
| **Wrong passwords** | 10 consecutive failures for one account → cooling period (15 min, configurable). Applied to non-existent accounts too (no account enumeration by lockout behaviour), counted under an HMAC pseudonym. A password reset by email ends it, so an attacker cannot lock someone out indefinitely; cooling is temporary by design (no permanent lockout DoS). Correct password resets the counter. A constant-time dummy bcrypt check runs for unknown emails. |
| **Suspicion score → challenge → ban** | Failures add points to the address (wrong key 3, wrong password 1, attempt on a cooling account 2, rate-limited 2, bad challenge 3, bad grant 2) over 60 min. ≥ 9 → a SHA-256 proof-of-work challenge (`428 challenge_required`, ~65k hashes, single-use, address-bound, 5-min expiry) before sensitive requests. ≥ 30 → temporary ban: 15 min, 60 min, 6 h, 24 h (progressive). |
| **CSRF / cookies** | Every write with a session or grant cookie needs `X-AuMeet-CSRF` (a custom header a cross-site form cannot send) on top of `SameSite`. Session cookie httpOnly / `SameSite=Lax` / `Secure`. |
| **Headers / input** | helmet on the API; CSP, `X-Frame-Options: DENY`, `nosniff`, Referrer-Policy, Permissions-Policy on pages (nginx); HSTS (Caddy). Gate and auth responses `Cache-Control: no-store`. Body limit 1 MB (nginx) / JSON limits (Express); zod validation of every new body; key input length-capped. CORS unchanged (same-origin app). |
| **Audit** | `security.*` events (invitation created/used/failed/revoked, gate cooling, challenge, ban, restriction lifted, admin granted…) in `audit_events` (TTL) and the structured log. Never recorded: passwords, keys, key digests, tokens, cookies, email addresses of failed sign-ins (pseudonym instead). The migration replaces emails stored in old failed-sign-in events by the pseudonym. |
| **Administration** | `/admin/security` (admins only; `User.role = 'admin'`, server-checked on every request): status, the number of active restrictions (all applied and lifted automatically), 24 h failure counts, an Export CSV button for the whole security trail (not shown on the page; formula-safe; the export itself audited); create keys (shown once), revoke keys, end the global challenge (lifting a restriction early or a manual ban: server script or API only). Every action audited with the admin as actor. Bootstrap / emergencies: `security-admin` CLI on the server. |
| **Production can't switch it off** | `INVITE_GATE=off` is ignored when `NODE_ENV=production`. |

## 3. Verification (results of this change)

| What | Result |
|---|---|
| Server test suite (vitest + supertest + in-memory MongoDB) | 31 files, 250 tests: 249 passed in the full run; 1 (19 password checks in a row) hit the 20 s timeout on a memory-starved PC, then passed in a rerun of the gate file with a 60 s budget (30 / 30) |
| Store tests against a real Redis 7.4 (throwaway container on the host, not the production Redis) | 14 / 14 passed: 200 simultaneous requests → exactly 10 allowed; single-use take won by exactly one of many; sliding window; TTL; index expiry |
| Web unit tests (incl. the in-page SHA-256 against NIST vectors) | 6 files, 35 tests passed |
| Web production build | OK |
| nginx config with the production image (`nginx -t`) and `auth_request` module present | OK |
| Admin CLI smoke test on a throwaway database (migrate, create/list keys, error paths) | OK |
| Server typecheck | clean |

Gate tests cover: default deny and path tricks, forged and revoked sessions, key format/entropy, identical refusals,
single-use under concurrency, N-use keys, grant scope (no app access), replay after leave/sign-in, binding to
browser and network, expiry, attempt budget, gate cooling surviving new cookies (incognito), progressive cooling,
IPv6 /64 and IPv4-mapped addresses, challenge issue/solve/reuse, global challenge, bans with `Retry-After`,
password cooling after 10, cooling of unknown accounts, reset ending the cooling, a concurrent password race not
exceeding the limit, nothing sensitive in the audit trail, spoofed `X-Forwarded-For` from untrusted hops,
CSRF, admin-only access and admin actions, and production refusing to disable the gate.

## 4. Residual risks (not solved, or only mitigated)

1. **Distributed attacks.** Many addresses (botnets, large IPv6 ranges across allocations) each stay under
   per-address limits. Mitigated by per-key-fingerprint limits, the global challenge and per-account cooling;
   not prevented. A WAF / edge rate limiting (e.g. CloudFront + AWS WAF) would add a layer in front.
2. **Proof-of-work is not a CAPTCHA.** It costs a bot CPU time, not human verification. A determined attacker
   pays it. A real CAPTCHA (Turnstile, hCaptcha) could be plugged in at the same point (`challenge.ts`).
3. **A leaked key works for whoever has it** until it expires, is used up or is revoked. Prefer single-use,
   short-lived keys; revoke from the dashboard.
4. **Accounts are the real boundary.** The gate reduces exposure of sign-in; it does not replace strong
   passwords. There is no MFA yet.
5. **Registration reveals whether an email is registered** (409), behind the gate. Account cooling behaves the
   same for unknown accounts, but registration does not.
6. **The web app's JavaScript and the `/gate` page are public** (static files). They contain no secrets.
7. **Network binding** may ask mobile users whose carrier changes network mid-session to enter the key again.
8. **Redis dependency.** If Redis is unreachable, the gate and sign-in fail closed (503); the general API limit
   fails open so signed-in users keep working. Without Redis configured at all, the store is per-process memory
   (development only).
9. **Existing users** need an invitation key to sign in again once their session ends (sessions already signed
   in keep working).
10. **Trust in the host.** Anyone with shell or database access on the server, or the `JWT_SECRET` /
    `INVITE_KEY_PEPPER`, can mint sessions or test keys. Changing `INVITE_KEY_PEPPER` invalidates all keys.
11. **Port 8080 on the host** is bound on all interfaces and only closed by the AWS security group; with
    `TRUSTED_PROXIES` it can no longer be used to spoof addresses, but binding it to 127.0.0.1 is better.

## 5. Operating it

```sh
# first administrator and first key (on the server, after deploying)
docker exec aumeet-server-1 node dist/scripts/security-admin.js migrate
docker exec aumeet-server-1 node dist/scripts/security-admin.js grant-admin you@example.com
docker exec aumeet-server-1 node dist/scripts/security-admin.js create-invite "First key" --days 7 --uses 1
# someone locked out by mistake
docker exec aumeet-server-1 node dist/scripts/security-admin.js restrictions
docker exec aumeet-server-1 node dist/scripts/security-admin.js lift ip_ban 203.0.113.7
```

Set `INVITE_KEY_PEPPER` (32+ random characters) in the server's environment before creating keys, and keep it.
