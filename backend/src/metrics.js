'use strict';

const os = require('os');
const promClient = require('prom-client');

const NODE_NAME = os.hostname();

const register = new promClient.Registry();
register.setDefaultLabels({ service: 'pastevault-api' });

promClient.collectDefaultMetrics({
  register,
  prefix: 'pastevault_nodejs_'
});

const httpRequestsTotal = new promClient.Counter({
  name: 'pastevault_http_requests_total',
  help: 'Total HTTP requests processed by PasteVault API replicas',
  labelNames: ['method', 'route', 'status_code', 'node'],
  registers: [register]
});

const httpRequestDurationSeconds = new promClient.Histogram({
  name: 'pastevault_http_request_duration_seconds',
  help: 'HTTP request duration in seconds',
  labelNames: ['method', 'route', 'status_code', 'node'],
  buckets: [0.002, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1],
  registers: [register]
});

const pastesCreatedTotal = new promClient.Counter({
  name: 'pastevault_pastes_created_total',
  help: 'Total encrypted ephemeral pastes created',
  labelNames: ['burn_after_read', 'node'],
  registers: [register]
});

const pastesBurnedTotal = new promClient.Counter({
  name: 'pastevault_pastes_burned_total',
  help: 'Total one-time secrets atomically burned on read',
  labelNames: ['node'],
  registers: [register]
});

const pastesExpiredTotal = new promClient.Counter({
  name: 'pastevault_pastes_expired_total',
  help: 'Total failed secret lookups due to expiration, prior burn, or unknown ID',
  labelNames: ['reason', 'node'],
  registers: [register]
});

const redisOperationDurationSeconds = new promClient.Histogram({
  name: 'pastevault_redis_operation_duration_seconds',
  help: 'Redis operation execution latency in seconds',
  labelNames: ['operation', 'node'],
  buckets: [0.0005, 0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1],
  registers: [register]
});

// Pre-seed zero-valued time series so Grafana dashboards render cleanly on cold start
pastesCreatedTotal.inc({ burn_after_read: 'true', node: NODE_NAME }, 0);
pastesCreatedTotal.inc({ burn_after_read: 'false', node: NODE_NAME }, 0);
pastesBurnedTotal.inc({ node: NODE_NAME }, 0);
pastesExpiredTotal.inc({ reason: 'EXPIRED', node: NODE_NAME }, 0);
pastesExpiredTotal.inc({ reason: 'BURNED', node: NODE_NAME }, 0);
pastesExpiredTotal.inc({ reason: 'NOT_FOUND', node: NODE_NAME }, 0);

module.exports = {
  NODE_NAME,
  register,
  httpRequestsTotal,
  httpRequestDurationSeconds,
  pastesCreatedTotal,
  pastesBurnedTotal,
  pastesExpiredTotal,
  redisOperationDurationSeconds
};