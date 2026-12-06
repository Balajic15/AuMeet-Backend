/*
 * Security policy settings: every limit, window and cooling period is configuration (environment), read when used,
 * so an operator can tune them without a code change. Defaults are conservative for a small, invitation-only team.
 */

const num = (name: string, fallback: number, min = 0, max = Number.MAX_SAFE_INTEGER): number => {
  const raw = process.env[name];
  const n = raw === undefined || raw.trim() === '' ? NaN : Number(raw);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
};
const list = (name: string, fallback: number[]): number[] => {
  const v = (process.env[name] ?? '').split(',').map((x) => Number(x.trim())).filter((x) => Number.isFinite(x) && x > 0);
  return v.length ? v : fallback;
};
const MIN = 60_000;

export interface Limit {
  limit: number;
  windowMs: number;
}

export function securityConfig() {
  return {
    /**
     * The invitation gate. Always on in production; tests and local development may switch it off
     * (INVITE_GATE=off) – the per-account and per-IP protections stay on either way.
     */
    gateEnabled: process.env['NODE_ENV'] === 'production' || (process.env['INVITE_GATE'] ?? 'on') !== 'off',
    /** How long a passed invitation lets a browser reach the sign-in pages. */
    grantTtlMs: num('GATE_GRANT_MINUTES', 30, 5, 24 * 60) * MIN,
    /** Sign-in / sign-up / reset attempts one grant may make before the key must be entered again. */
    grantMaxAttempts: num('GATE_GRANT_MAX_ATTEMPTS', 15, 3, 1000),
    /** Bind a grant to the network it was issued on (IPv4 /16, IPv6 /48): a copied cookie is useless elsewhere. */
    grantBindNetwork: (process.env['GATE_BIND_NETWORK'] ?? 'on') !== 'off',

    // ---- invitation key failures (separate from password failures) ----
    /** Wrong keys from one IP before it is cooled off from the gate. */
    gateFailures: { limit: num('GATE_MAX_FAILURES', 5, 1, 1000), windowMs: num('GATE_FAILURE_WINDOW_MINUTES', 15, 1) * MIN },
    /** Gate cooling periods, longer each time within a day (minutes). */
    gateCoolingMinutes: list('GATE_COOLING_MINUTES', [15, 60, 240, 1440]),
    /** The same wrong key tried from anywhere this often (a leaked or guessed key being sprayed) is blocked. */
    keyFingerprintFailures: { limit: num('GATE_KEY_MAX_FAILURES', 10, 1), windowMs: 60 * MIN },
    /** Gate failures across all IPs that switch every visitor to a challenge (distributed guessing). */
    globalGateFailures: { limit: num('GATE_GLOBAL_FAILURES_FOR_CHALLENGE', 30, 1), windowMs: num('GATE_GLOBAL_WINDOW_MINUTES', 10, 1) * MIN },
    globalChallengeMs: num('GATE_GLOBAL_CHALLENGE_MINUTES', 30, 1) * MIN,

    // ---- passwords ----
    /** Consecutive wrong passwords for one account before its cooling period (any IP). */
    accountMaxFailures: num('ACCOUNT_MAX_FAILURES', 10, 3, 1000),
    accountCoolingMs: num('ACCOUNT_COOLING_MINUTES', 15, 1, 24 * 60) * MIN,
    /** A run of failures is forgotten after this long without another one. */
    accountFailureMemoryMs: num('ACCOUNT_FAILURE_MEMORY_HOURS', 24, 1, 24 * 30) * 60 * MIN,

    // ---- per-IP request limits (each endpoint family has its own) ----
    ip: {
      gate: { limit: num('LIMIT_GATE_PER_IP', 20, 1), windowMs: 15 * MIN },
      login: { limit: num('LIMIT_LOGIN_PER_IP', 30, 1), windowMs: 15 * MIN },
      register: { limit: num('LIMIT_REGISTER_PER_IP', 10, 1), windowMs: 60 * MIN },
      reset: { limit: num('LIMIT_RESET_PER_IP', 10, 1), windowMs: 60 * MIN },
      api: { limit: num('LIMIT_API_PER_IP', 1200, 10), windowMs: 5 * MIN },
    } satisfies Record<string, Limit>,
    /** Per device (network + browser) for sign-in attempts: catches one attacker rotating accounts. */
    device: { limit: num('LIMIT_LOGIN_PER_DEVICE', 20, 1), windowMs: 15 * MIN },

    // ---- suspicion score and temporary bans ----
    /** Points within the window: a challenge from `challengeAt`, a temporary ban from `banAt`. */
    scoreWindowMs: num('RISK_WINDOW_MINUTES', 60, 5) * MIN,
    challengeAt: num('RISK_CHALLENGE_SCORE', 9, 1),
    banAt: num('RISK_BAN_SCORE', 30, 2),
    /** Ban lengths, longer each time within `banMemoryMs` (minutes). Bans always expire on their own. */
    banMinutes: list('IP_BAN_MINUTES', [15, 60, 360, 1440]),
    banMemoryMs: num('IP_BAN_MEMORY_HOURS', 24, 1) * 60 * MIN,

    // ---- proof-of-work challenge ----
    /** Leading zero bits of SHA-256 (16 ≈ 65 000 hashes: about a second or two in a browser). */
    challengeBits: num('CHALLENGE_BITS', 16, 8, 24),
    challengeTtlMs: 5 * MIN,
  };
}

export type SecurityConfig = ReturnType<typeof securityConfig>;

/** Points a kind of failure adds to the source's suspicion score. */
export const RISK_POINTS = {
  gate_failure: 3,
  login_failure: 1,
  locked_account_attempt: 2,
  rate_limited: 2,
  bad_challenge: 3,
  bad_grant: 2,
} as const;
export type RiskKind = keyof typeof RISK_POINTS;
