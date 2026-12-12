import express from 'express';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { httpMetrics, routeGroup } from '../src/httpMetrics.js';
import { recordTelemetry } from '../../shared/telemetry/testing.js';
import { setTelemetry } from '../../shared/telemetry/telemetry.js';

afterEach(() => setTelemetry(null));

describe('API requests in telemetry', () => {
  it('groups by API area only – never ids, codes or query strings', () => {
    expect(routeGroup('/api/meetings/abc-defg-hij/insights?x=1')).toBe('meetings');
    expect(routeGroup('/api/memory/ask')).toBe('memory');
    expect(routeGroup('/api/whatever/123')).toBe('other');
    expect(routeGroup('/index.html')).toBe('other');
  });

  it('counts requests by group, method and status class, with their duration; health checks left out', async () => {
    const t = recordTelemetry();
    const app = express();
    app.use(httpMetrics);
    app.get('/api/health', (_q, r) => r.json({ ok: true }));
    app.get('/api/meetings/:code', (_q, r) => r.status(404).end());
    await request(app).get('/api/health');
    await request(app).get('/api/meetings/abc-defg-hij');
    expect(t.points.map((p) => [p.name, p.labels])).toEqual([
      ['http_requests_total', { route_group: 'meetings', method: 'GET', status_class: '4xx' }],
      ['http_request_seconds', { route_group: 'meetings' }],
    ]);
  });
});
