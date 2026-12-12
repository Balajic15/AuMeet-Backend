import type { NextFunction, Request, Response } from 'express';
import { telemetry } from '../../shared/telemetry/telemetry.js';

/** The API areas a request is counted under – a fixed list, never the full path (ids and codes stay out). */
const GROUPS = new Set(['admin', 'ai', 'analytics', 'auth', 'gate', 'integrations', 'internal', 'livekit', 'meetings', 'memory', 'zoom', 'health']);

export function routeGroup(url: string): string {
  const seg = /^\/api\/([a-z]+)/.exec(url.split('?')[0] ?? '')?.[1];
  return seg && GROUPS.has(seg) ? seg : 'other';
}

/** Counts every API request and its duration (health checks left out: they run every few seconds). */
export function httpMetrics(req: Request, res: Response, next: NextFunction): void {
  const group = routeGroup(req.originalUrl);
  if (group === 'health' && req.originalUrl.split('?')[0] === '/api/health') return next();
  const started = process.hrtime.bigint();
  res.on('finish', () => {
    const seconds = Number(process.hrtime.bigint() - started) / 1e9;
    telemetry().count('http_requests_total', { route_group: group, method: req.method, status_class: `${Math.floor(res.statusCode / 100)}xx` });
    telemetry().observe('http_request_seconds', seconds, { route_group: group });
  });
  next();
}
