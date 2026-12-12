/*
 * Turns on this process's telemetry (shared/telemetry) when AUMEET_OTLP_ENDPOINT and AUMEET_OTLP_AUTH are set; the
 * OpenTelemetry SDK is loaded only then. Private providers, never the global ones (see shared/telemetry/telemetry.ts).
 */
import { startTelemetry, type OtelSdk, type Telemetry } from '../../shared/telemetry/telemetry.js';

export async function loadOtelSdk(): Promise<OtelSdk> {
  const [metrics, resources, metricExporter, logs, logExporter] = await Promise.all([
    import('@opentelemetry/sdk-metrics'),
    import('@opentelemetry/resources'),
    import('@opentelemetry/exporter-metrics-otlp-proto'),
    import('@opentelemetry/sdk-logs'),
    import('@opentelemetry/exporter-logs-otlp-proto'),
  ]);
  return {
    resourceFromAttributes: resources.resourceFromAttributes,
    MeterProvider: metrics.MeterProvider,
    PeriodicExportingMetricReader: metrics.PeriodicExportingMetricReader,
    OTLPMetricExporter: metricExporter.OTLPMetricExporter,
    LoggerProvider: logs.LoggerProvider,
    BatchLogRecordProcessor: logs.BatchLogRecordProcessor,
    OTLPLogExporter: logExporter.OTLPLogExporter,
  } as unknown as OtelSdk;
}

/** `service`: AUMEET_SERVICE (set per container in docker-compose.yml) or the given default. */
export function startAppTelemetry(defaultService: string, warn: (m: string) => void): Promise<Telemetry> {
  return startTelemetry({ service: process.env.AUMEET_SERVICE || defaultService, env: process.env, loadSdk: loadOtelSdk, warn });
}
