'use strict';

const fs = require('fs');
const path = require('path');
const express = require('express');
const { Pool } = require('pg');
const Redis = require('ioredis');
const { generatePasteId, encryptSecret, decryptSecret } = require('./crypto');
const {
  NODE_NAME,
  register,
  httpRequestsTotal,
  httpRequestDurationSeconds,
  pastesCreatedTotal,
  pastesBurnedTotal,
  pastesExpiredTotal,
  redisOperationDurationSeconds
} = require('./metrics');

const PORT = Number(process.env.PORT || 3001);
const MAX_PAYLOAD_BYTES = 262144; // 256 KiB cap
const MIN_TTL_SECONDS = 10;
const MAX_TTL_SECONDS = 86400; // 24 hours
const PASTE_KEY_PREFIX = 'paste:';
const PASTE_ID_REGEX = /^[A-Za-z0-9_-]{8,32}$/;

const pgPool = process.env.DATABASE_URL
  ? new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: { rejectUnauthorized: false },
      max: 10,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 10000
    })
  : new Pool({
      host: process.env.PGHOST || 'database',
      port: Number(process.env.PGPORT || 5432),
      database: process.env.PGDATABASE || 'pastevault_audit',
      user: process.env.PGUSER || 'pastevault',
      password: process.env.PGPASSWORD,
      max: 10,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 5000
    });

const redisOptions = {
  maxRetriesPerRequest: 3,
  enableReadyCheck: true,
  retryStrategy(times) {
    return Math.min(times * 100, 2000);
  }
};

const redis = process.env.REDIS_URL
  ? new Redis(process.env.REDIS_URL, {
      ...redisOptions,
      tls: process.env.REDIS_URL.startsWith('rediss://') ? {} : undefined
    })
  : new Redis({
      host: process.env.REDIS_HOST || 'redis',
      port: Number(process.env.REDIS_PORT || 6379),
      password: process.env.REDIS_PASSWORD,
      ...redisOptions
    });

// Atomic conditional burn-after-read script executed inside Redis's single-threaded engine.
redis.defineCommand('atomicReadOrBurn', {
  numberOfKeys: 1,
  lua: `
    local raw = redis.call('GET', KEYS[1])
    if not raw then
      return nil
    end
    local ttl = redis.call('TTL', KEYS[1])
    if string.sub(raw, 1, 2) == 'B:' then
      local burned = redis.call('GETDEL', KEYS[1])
      return { burned, 0 }
    end
    return { raw, ttl }
  `
});

async function ensureSchema() {
  await pgPool.query(`
    CREATE TABLE IF NOT EXISTS audit_logs (
      id VARCHAR(32) PRIMARY KEY,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      expires_at TIMESTAMPTZ NOT NULL,
      ttl_seconds INTEGER NOT NULL CHECK (ttl_seconds > 0),
      burn_after_read BOOLEAN NOT NULL DEFAULT FALSE,
      status VARCHAR(16) NOT NULL CHECK (status IN ('ACTIVE', 'BURNED', 'EXPIRED')),
      handled_by_node VARCHAR(64) NOT NULL,
      burned_at TIMESTAMPTZ NULL
    );
  `);
}

function normalizeRoute(req) {
  if (req.route && req.route.path) {
    return `${req.baseUrl || ''}${req.route.path}`;
  }
  if (req.path.startsWith('/api/pastes/')) {
    return '/api/pastes/:id';
  }
  return req.path;
}

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '300kb' }));

// Attach node identity header and instrument HTTP request metrics
app.use((req, res, next) => {
  const startNs = process.hrtime.bigint();
  res.setHeader('X-Handled-By', NODE_NAME);
  res.setHeader('Cache-Control', 'no-store');

  res.on('finish', () => {
    const durationSec = Number(process.hrtime.bigint() - startNs) / 1e9;
    const route = normalizeRoute(req);
    const labels = {
      method: req.method,
      route,
      status_code: String(res.statusCode),
      node: NODE_NAME
    };
    httpRequestsTotal.inc(labels);
    httpRequestDurationSeconds.observe(labels, durationSec);
  });

  next();
});

// Internal Prometheus scrape endpoint
app.get('/metrics', async (_req, res) => {
  try {
    res.set('Content-Type', register.contentType);
    res.end(await register.metrics());
  } catch (err) {
    res.status(500).json({ error: 'Failed to collect metrics' });
  }
});

// Health & telemetry probe
app.get('/api/health', async (_req, res) => {
  const deps = {
    redis: { status: 'down', latencyMs: null },
    postgres: { status: 'down', latencyMs: null }
  };

  const redisStart = process.hrtime.bigint();
  try {
    const pong = await redis.ping();
    const latencySec = Number(process.hrtime.bigint() - redisStart) / 1e9;
    redisOperationDurationSeconds.observe({ operation: 'ping', node: NODE_NAME }, latencySec);
    if (pong === 'PONG') {
      deps.redis = { status: 'healthy', latencyMs: Number((latencySec * 1000).toFixed(2)) };
    }
  } catch (err) {
    deps.redis = { status: 'down', latencyMs: null };
  }

  const pgStart = process.hrtime.bigint();
  try {
    await pgPool.query('SELECT 1');
    const latencyMs = Number(process.hrtime.bigint() - pgStart) / 1e6;
    deps.postgres = { status: 'healthy', latencyMs: Number(latencyMs.toFixed(2)) };
  } catch (err) {
    deps.postgres = { status: 'down', latencyMs: null };
  }

  const allHealthy = deps.redis.status === 'healthy' && deps.postgres.status === 'healthy';
  res.status(allHealthy ? 200 : 503).json({
    status: allHealthy ? 'healthy' : 'degraded',
    handledBy: NODE_NAME,
    uptimeSeconds: Math.floor(process.uptime()),
    dependencies: deps,
    timestamp: new Date().toISOString()
  });
});

// Create encrypted ephemeral secret
app.post('/api/pastes', async (req, res) => {
  try {
    const { content, ttlSeconds, burnAfterRead } = req.body || {};

    if (typeof content !== 'string' || content.trim().length === 0) {
      return res.status(400).json({
        error: 'Secret content must be a non-empty string.',
        handledBy: NODE_NAME
      });
    }

    if (Buffer.byteLength(content, 'utf8') > MAX_PAYLOAD_BYTES) {
      return res.status(413).json({
        error: `Secret content exceeds maximum size of ${MAX_PAYLOAD_BYTES} bytes.`,
        handledBy: NODE_NAME
      });
    }

    const parsedTtl = Number(ttlSeconds);
    if (!Number.isInteger(parsedTtl) || parsedTtl < MIN_TTL_SECONDS || parsedTtl > MAX_TTL_SECONDS) {
      return res.status(400).json({
        error: `ttlSeconds must be an integer between ${MIN_TTL_SECONDS} and ${MAX_TTL_SECONDS}.`,
        handledBy: NODE_NAME
      });
    }

    const burnFlag = Boolean(burnAfterRead);
    const id = generatePasteId();
    const envelope = encryptSecret(content);
    const modePrefix = burnFlag ? 'B:' : 'P:';
    const redisValue = `${modePrefix}${JSON.stringify(envelope)}`;
    const redisKey = `${PASTE_KEY_PREFIX}${id}`;

    const redisStart = process.hrtime.bigint();
    await redis.set(redisKey, redisValue, 'EX', parsedTtl);
    const redisDurationSec = Number(process.hrtime.bigint() - redisStart) / 1e9;
    redisOperationDurationSeconds.observe({ operation: 'set', node: NODE_NAME }, redisDurationSec);

    const auditResult = await pgPool.query(
      `
      INSERT INTO audit_logs (id, expires_at, ttl_seconds, burn_after_read, status, handled_by_node)
      VALUES ($1, NOW() + ($2 * INTERVAL '1 second'), $2, $3, 'ACTIVE', $4)
      RETURNING created_at, expires_at
      `,
      [id, parsedTtl, burnFlag, NODE_NAME]
    );

    pastesCreatedTotal.inc({ burn_after_read: String(burnFlag), node: NODE_NAME });

    return res.status(201).json({
      id,
      ttlSeconds: parsedTtl,
      burnAfterRead: burnFlag,
      cipher: 'AES-256-GCM',
      createdAt: auditResult.rows[0].created_at,
      expiresAt: auditResult.rows[0].expires_at,
      handledBy: NODE_NAME
    });
  } catch (err) {
    console.error('[POST /api/pastes] error:', err.message);
    return res.status(500).json({
      error: 'Internal server error while sealing secret.',
      handledBy: NODE_NAME
    });
  }
});

// Retrieve & decrypt ephemeral secret (atomically burned if burnAfterRead is enabled)
app.get('/api/pastes/:id', async (req, res) => {
  const pasteId = String(req.params.id || '').trim();

  if (!PASTE_ID_REGEX.test(pasteId)) {
    pastesExpiredTotal.inc({ reason: 'NOT_FOUND', node: NODE_NAME });
    return res.status(404).json({
      error: 'Secret expired, burned, or invalid identifier.',
      reason: 'NOT_FOUND',
      handledBy: NODE_NAME
    });
  }

  try {
    const redisKey = `${PASTE_KEY_PREFIX}${pasteId}`;
    const redisStart = process.hrtime.bigint();
    const result = await redis.atomicReadOrBurn(redisKey);
    const redisDurationSec = Number(process.hrtime.bigint() - redisStart) / 1e9;
    redisOperationDurationSeconds.observe(
      { operation: 'atomic_read_or_burn', node: NODE_NAME },
      redisDurationSec
    );

    if (!result || !result[0]) {
      let reason = 'NOT_FOUND';
      const existing = await pgPool.query(
        'SELECT status FROM audit_logs WHERE id = $1',
        [pasteId]
      );

      if (existing.rowCount > 0) {
        const currentStatus = existing.rows[0].status;
        if (currentStatus === 'ACTIVE') {
          await pgPool.query(
            `UPDATE audit_logs SET status = 'EXPIRED', handled_by_node = $2 WHERE id = $1 AND status = 'ACTIVE'`,
            [pasteId, NODE_NAME]
          );
          reason = 'EXPIRED';
        } else {
          reason = currentStatus; // BURNED or EXPIRED
        }
      }

      pastesExpiredTotal.inc({ reason, node: NODE_NAME });
      return res.status(404).json({
        error: 'Secret expired or burned.',
        reason,
        handledBy: NODE_NAME
      });
    }

    const [rawValue, remainingTtl] = result;
    const isBurned = rawValue.startsWith('B:');
    const envelope = JSON.parse(rawValue.slice(2));
    const plaintext = decryptSecret(envelope);

    if (isBurned) {
      await pgPool.query(
        `
        UPDATE audit_logs
        SET status = 'BURNED', burned_at = NOW(), handled_by_node = $2
        WHERE id = $1
        `,
        [pasteId, NODE_NAME]
      );
      pastesBurnedTotal.inc({ node: NODE_NAME });
    }

    return res.status(200).json({
      id: pasteId,
      content: plaintext,
      burnAfterRead: isBurned,
      burned: isBurned,
      remainingTtlSeconds: isBurned ? 0 : Math.max(0, Number(remainingTtl)),
      cipher: 'AES-256-GCM',
      handledBy: NODE_NAME
    });
  } catch (err) {
    console.error('[GET /api/pastes/:id] error:', err.message);
    return res.status(500).json({
      error: 'Internal server error while decrypting secret.',
      handledBy: NODE_NAME
    });
  }
});

// Retrieve recent non-sensitive audit ledger
app.get('/api/audit', async (_req, res) => {
  try {
    await pgPool.query(
      `UPDATE audit_logs SET status = 'EXPIRED' WHERE status = 'ACTIVE' AND expires_at <= NOW()`
    );

    const { rows } = await pgPool.query(
      `
      SELECT
        id,
        created_at,
        expires_at,
        ttl_seconds,
        burn_after_read,
        status,
        handled_by_node,
        burned_at
      FROM audit_logs
      ORDER BY created_at DESC
      LIMIT 50
      `
    );

    return res.status(200).json({
      handledBy: NODE_NAME,
      count: rows.length,
      records: rows
    });
  } catch (err) {
    console.error('[GET /api/audit] error:', err.message);
    return res.status(500).json({
      error: 'Failed to retrieve audit ledger.',
      handledBy: NODE_NAME
    });
  }
});

// Serve static frontend when running as a single Node service (e.g., Render)
const frontendDir = path.join(__dirname, '../../frontend');
if (fs.existsSync(frontendDir)) {
  app.use(express.static(frontendDir));
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api/') || req.path === '/metrics') {
      return next();
    }
    return res.sendFile(path.join(frontendDir, 'index.html'));
  });
}

// Graceful shutdown handling
async function shutdown(signal) {
  console.log(`[${NODE_NAME}] Received ${signal}, closing connections...`);
  try {
    await redis.quit();
    await pgPool.end();
  } catch (err) {
    console.error('Error during shutdown:', err.message);
  }
  process.exit(0);
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

(async () => {
  try {
    await ensureSchema();
    app.listen(PORT, '0.0.0.0', () => {
      console.log(`[${NODE_NAME}] PasteVault API listening on port ${PORT}`);
    });
  } catch (err) {
    console.error(`[${NODE_NAME}] Failed to start:`, err);
    process.exit(1);
  }
})();