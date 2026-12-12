import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { setTelemetry, startTelemetry } from '../../shared/telemetry/telemetry.js';
import { loadOtelSdk } from '../src/telemetry.js';

/** A local OTLP receiver: records each request's path, headers and body. */
const received: Array<{ path: string; headers: IncomingHttpHeaders; body: Buffer }> = [];
let server: Server;
let url = '';
beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      received.push({ path: req.url ?? '', headers: req.headers, body: Buffer.concat(chunks) });
      res.writeHead(200, { 'content-type': 'application/x-protobuf' }).end();
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/otlp`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));
afterEach(() => {
  received.length = 0;
  setTelemetry(null);
});

describe('telemetry with the real OpenTelemetry SDK', () => {
  it('metrics and warn logs reach the endpoint with the Authorization header – and only allowlisted content', async () => {
    const t = await startTelemetry({ service: 'server-test', env: { AUMEET_OTLP_ENDPOINT: url, AUMEET_OTLP_AUTH: 'Basic dGVzdA==' }, loadSdk: loadOtelSdk, strict: true });
    expect(t.enabled).toBe(true);
    t.count('ai_calls_total', { provider: 'groq', task: 'router', outcome: 'ok' });
    t.observe('ai_call_seconds', 0.42, { provider: 'groq', task: 'router' });
    t.log('error', { msg: 'memory answer failed', component: 'memory', transcript: 'TOP-SECRET-LINE', userId: 'user-123' });
    await t.flush();

    const metrics = received.find((r) => r.path === '/otlp/v1/metrics');
    const logs = received.find((r) => r.path === '/otlp/v1/logs');
    expect(metrics?.headers.authorization).toBe('Basic dGVzdA==');
    expect(metrics?.headers['content-type']).toBe('application/x-protobuf');
    const m = metrics!.body.toString('latin1');
    for (const s of ['aumeet_ai_calls_total', 'aumeet_ai_call_seconds', 'aumeet_process_resident_memory_bytes', 'server-test', 'groq']) expect(m).toContain(s);
    const l = logs!.body.toString('latin1');
    expect(l).toContain('memory answer failed');
    expect(l).not.toContain('TOP-SECRET-LINE');
    expect(l).not.toContain('user-123');
    await t.shutdown();
  });

  it('an unreachable endpoint never throws or delays the caller; the failure is reported once', async () => {
    const warn = vi.fn();
    const t = await startTelemetry({ service: 'server-test', env: { AUMEET_OTLP_ENDPOINT: 'http://127.0.0.1:9/otlp', AUMEET_OTLP_AUTH: 'Basic x' }, loadSdk: loadOtelSdk, warn });
    const started = performance.now();
    for (let i = 0; i < 1000; i++) t.count('http_requests_total', { route_group: 'memory', method: 'GET', status_class: '2xx' });
    expect(performance.now() - started).toBeLessThan(200);
    await expect(t.flush()).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('metrics export failed'));
    await t.shutdown();
  });
});
