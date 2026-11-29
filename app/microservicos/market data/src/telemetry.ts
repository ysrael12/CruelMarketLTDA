import { context, metrics, propagation, SpanKind, SpanStatusCode, trace } from '@opentelemetry/api';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-http';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { getNodeAutoInstrumentations } from '@opentelemetry/auto-instrumentations-node';
import { NodeSDK } from '@opentelemetry/sdk-node';
import { PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';

const endpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT ?? 'http://localhost:4318';
const sdk = new NodeSDK({
  serviceName: process.env.OTEL_SERVICE_NAME ?? 'market-data',
  traceExporter: new OTLPTraceExporter({ url: `${endpoint}/v1/traces` }),
  metricReaders: [new PeriodicExportingMetricReader({
    exporter: new OTLPMetricExporter({ url: `${endpoint}/v1/metrics` }),
    exportIntervalMillis: 15_000,
  })],
  instrumentations: [getNodeAutoInstrumentations()],
});

if (process.env.OTEL_SDK_DISABLED !== 'true' && process.env.OTEL_EXPORTER_OTLP_ENDPOINT) {
  sdk.start();
  process.once('SIGTERM', () => void sdk.shutdown());
  process.once('SIGINT', () => void sdk.shutdown());
}

const meter = metrics.getMeter('cruelmarket.market-data');
const ticks = meter.createCounter('market.tick.processed', { unit: '{tick}' });
const tickDuration = meter.createHistogram('market.tick.duration', { unit: 's' });
const prices = meter.createCounter('market.price.publications', { unit: '{event}' });
const trades = meter.createCounter('market.trade.processed', { unit: '{trade}' });
const tradeDuration = meter.createHistogram('market.trade.processing.duration', { unit: 's' });
const consumerMessages = meter.createCounter('messaging.consumer.messages', { unit: '{message}' });
const consumerDuration = meter.createHistogram('messaging.consumer.processing.duration', { unit: 's' });
const httpDuration = meter.createHistogram('http.server.request.duration', { unit: 's' });
const activeRequests = meter.createUpDownCounter('http.server.active_requests', { unit: '{request}' });
const httpTracer = trace.getTracer('cruelmarket.http');

type InstrumentedRequest = IncomingMessage & {
  baseUrl?: string;
  route?: { path?: string | string[] };
};

export function instrumentHttpRequest(
  request: InstrumentedRequest,
  response: ServerResponse,
  next: () => void,
): void {
  const method = request.method ?? 'UNKNOWN';
  const methodAttributes = { 'http.request.method': method };
  const parent = propagation.extract(context.active(), request.headers);
  const span = httpTracer.startSpan(`HTTP ${method}`, {
    kind: SpanKind.SERVER,
    attributes: methodAttributes,
  }, parent);
  const spanContext = trace.setSpan(parent, span);
  const startedAt = performance.now();
  activeRequests.add(1, methodAttributes);

  let finished = false;
  const finish = (): void => {
    if (finished) return;
    finished = true;
    const routePath = request.route?.path;
    const route = routePath === undefined
      ? 'unmatched'
      : `${request.baseUrl ?? ''}${Array.isArray(routePath) ? routePath[0] : routePath}`;
    const status = response.statusCode;
    const attributes = {
      ...methodAttributes,
      'http.route': route,
      'http.response.status_code': status,
    };
    const duration = (performance.now() - startedAt) / 1000;
    httpDuration.record(duration, attributes);
    activeRequests.add(-1, methodAttributes);
    span.updateName(`${method} ${route}`);
    span.setAttributes(attributes);
    if (status >= 500) span.setStatus({ code: SpanStatusCode.ERROR });
    span.end();
  };

  response.once('finish', finish);
  response.once('close', finish);
  context.with(spanContext, next);
}

export const marketMetrics = {
  tick(outcome: 'success' | 'error', duration: number): void {
    ticks.add(1, { outcome });
    tickDuration.record(duration, { outcome });
  },
  price(origin: string, outcome: 'published' | 'error' | 'unavailable'): void {
    prices.add(1, { origin, outcome });
  },
  trade(outcome: 'persisted' | 'rejected' | 'inactive_asset', duration: number): void {
    trades.add(1, { outcome });
    tradeDuration.record(duration, { outcome });
  },
  consumer(outcome: 'ack' | 'nack' | 'ignored', duration: number): void {
    const attributes = { 'messaging.destination.name': 'trade.executed' };
    consumerMessages.add(1, { ...attributes, outcome });
    consumerDuration.record(duration, attributes);
  },
};
