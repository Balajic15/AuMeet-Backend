/**
 * docker-compose.yml on the production host (arm64, 1.8 GB RAM, 2 CPUs; measured 2026-12-09): live meetings come
 * first – for memory as well as CPU.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';

/** The host the defaults are sized for (MB). */
const HOST_MB = 1834;
/** Measured outside the containers: Docker, containerd, the OS (MB). */
const OS_MB = 400;

type Service = {
  oom_score_adj?: number;
  stop_grace_period?: string;
  deploy?: { resources?: { limits?: { memory?: string; cpus?: string }; reservations?: { memory?: string } } };
  command?: string[];
  logging?: { driver?: string; options?: Record<string, string> };
};
const compose = parse(readFileSync(new URL('../../docker-compose.yml', import.meta.url), 'utf8')) as { services: Record<string, Service> };
const services = compose.services;

/** `${NAME:-default}` → default (what the host gets without an override). */
const resolve = (v: unknown) => String(v ?? '').replace(/\$\{[A-Z0-9_]+:-([^}]*)\}/g, '$1');
const mb = (v: unknown): number => {
  const m = /^(\d+(?:\.\d+)?)\s*([kmg])?b?$/i.exec(resolve(v).trim());
  if (!m) return 0;
  const n = Number(m[1]);
  return m[2]?.toLowerCase() === 'g' ? n * 1024 : m[2]?.toLowerCase() === 'k' ? n / 1024 : n;
};
const oom = (name: string) => Number(resolve(services[name]!.oom_score_adj ?? 0));
const reservation = (name: string) => mb(services[name]!.deploy?.resources?.reservations?.memory);

describe('when the host runs out of memory', () => {
  it('the kernel ends background work before a live meeting', () => {
    const live = ['agent', 'maaya'];
    for (const name of Object.keys(services).filter((n) => !live.includes(n))) {
      for (const l of live) expect(oom(l), `${l} vs ${name}`).toBeLessThan(oom(name));
    }
    // the worker's jobs resume after a restart (BullMQ): it goes first
    for (const name of Object.keys(services).filter((n) => n !== 'worker')) expect(oom('worker'), name).toBeGreaterThan(oom(name));
    // -1000 would forbid killing it at all: the kernel would then kill everything else, or panic
    for (const name of Object.keys(services)) expect(oom(name), name).toBeGreaterThan(-1000);
  });

  it('a live meeting keeps the memory it uses (reserved), and all reservations fit on the host', () => {
    expect(reservation('agent')).toBeGreaterThan(0);
    expect(reservation('maaya')).toBeGreaterThan(0);
    const total = Object.keys(services).reduce((a, n) => a + reservation(n), 0);
    expect(total).toBeLessThanOrEqual(HOST_MB - OS_MB);
  });
});

describe('background work next to live meetings', () => {
  const env = (name: string) => (services[name] as { environment?: Record<string, unknown> }).environment ?? {};

  it('the worker runs one job at a time on this host (a recap is the one memory burst that can meet a live meeting)', () => {
    expect(resolve(env('worker')['WORKER_CONCURRENCY'])).toBe('1');
  });

  it('the job queue has a memory cap above its own maxmemory (room for the background save)', () => {
    const cmd = (services['redis']!.command ?? []).map(resolve);
    const maxmemory = mb(cmd[cmd.indexOf('--maxmemory') + 1]);
    expect(maxmemory).toBeGreaterThan(0);
    expect(mb(services['redis']!.deploy?.resources?.limits?.memory)).toBeGreaterThanOrEqual(maxmemory * 1.25);
  });
});

describe('stopping (deploys, the nightly switch-off)', () => {
  const seconds = (v: unknown) => {
    const m = /^(\d+)(s|m|h)?$/.exec(resolve(v).trim());
    return m ? Number(m[1]) * ({ s: 1, m: 60, h: 3600 } as Record<string, number>)[m[2] ?? 's']! : 10; // Docker's default: 10 s
  };

  it('the worker gets time to finish the job it is running (a recap takes minutes; Docker would kill it after 10 s)', () => {
    expect(seconds(services['worker']!.stop_grace_period)).toBeGreaterThanOrEqual(120);
  });
});

describe('disk', () => {
  it('every container log is rotated (Docker keeps them forever otherwise)', () => {
    for (const [name, s] of Object.entries(services)) {
      expect(resolve(s.logging?.options?.['max-size']), name).toMatch(/^\d+[km]$/);
      expect(Number(resolve(s.logging?.options?.['max-file'])), name).toBeGreaterThanOrEqual(2);
    }
  });
});

describe('health checks (read by deploy/verify.sh after a deploy, and shown by docker ps)', () => {
  const health = (name: string) => (services[name] as { healthcheck?: { test?: string[] | string; disable?: boolean } }).healthcheck;

  it('the agent reports healthy only while connected to LiveKit (its framework serves that on :8081)', () => {
    expect(health('agent')?.disable).not.toBe(true);
    expect(String(health('agent')?.test)).toContain('127.0.0.1:8081/');
  });

  it('the Zoom bot and the worker are checked by a file they rewrite while their process runs', () => {
    expect(String(health('maaya')?.test)).toContain('/tmp/aumeet-alive');
    expect(health('worker')?.disable).not.toBe(true);
    expect(String(health('worker')?.test)).toContain('/tmp/aumeet-alive');
  });
});
