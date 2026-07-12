'use strict';

const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const checker = require('../bin/codex-reset-checker');

const TIMEZONE = 'Asia/Taipei';
const PUBLIC_DIRECTORY = path.join(__dirname, '..', 'public');
const PUBLIC_FILES = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
  ['/manifest.json', ['manifest.json', 'application/manifest+json; charset=utf-8']],
  ['/icon.svg', ['icon.svg', 'image/svg+xml']],
  ['/sw.js', ['sw.js', 'text/javascript; charset=utf-8']],
]);

function taipeiIso(date) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date).reduce((result, part) => {
    result[part.type] = part.value;
    return result;
  }, {});

  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}+08:00`;
}

function remainingText(seconds) {
  if (seconds <= 0) {
    return '已到期';
  }

  const totalMinutes = Math.floor(seconds / 60);
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const minutes = totalMinutes % 60;
  const parts = [];

  if (days > 0) parts.push(`${days} 天`);
  if (hours > 0 || days > 0) parts.push(`${hours} 小時`);
  if (minutes > 0 || parts.length === 0) parts.push(`${minutes} 分鐘`);
  return parts.join(' ');
}

function normalizeCredits(result, now) {
  const source = Array.isArray(result.credits)
    ? result.credits
    : Array.isArray(result.items)
      ? result.items
      : Array.isArray(result.data)
        ? result.data
        : [];

  return source.map((credit, index) => {
    const grantedAt = credit.granted_at || credit.grantedAt || null;
    const expiresAt = credit.expires_at || credit.expiresAt || null;
    const expiry = expiresAt ? new Date(expiresAt).getTime() : Number.NaN;
    const remainingSeconds = Number.isNaN(expiry)
      ? null
      : Math.floor((expiry - now.getTime()) / 1000);
    const isActive = ['active', 'available'].includes(String(credit.status || '').toLowerCase())
      && remainingSeconds !== null
      && remainingSeconds > 0;

    return {
      id: index + 1,
      status: isActive ? 'active' : remainingSeconds !== null && remainingSeconds <= 0 ? 'expired' : 'inactive',
      grantedAt,
      expiresAt,
      remainingSeconds,
      remainingText: remainingSeconds === null ? '時間未提供' : remainingText(remainingSeconds),
    };
  }).sort((left, right) => {
    const leftTime = left.expiresAt ? new Date(left.expiresAt).getTime() : Number.MAX_SAFE_INTEGER;
    const rightTime = right.expiresAt ? new Date(right.expiresAt).getTime() : Number.MAX_SAFE_INTEGER;
    return leftTime - rightTime;
  }).map((credit, index) => ({ ...credit, id: index + 1 }));
}

function publicError(error) {
  const message = error && error.message ? String(error.message) : '';

  if (error && error.code === 'AUTH_NOT_FOUND') {
    return { code: 'AUTH_NOT_FOUND', message: '找不到 Codex 登入資料' };
  }
  if (/HTTP (401|403)/.test(message)) {
    return { code: 'AUTH_EXPIRED', message: 'Codex 登入已失效，請於伺服器重新執行 Codex 登入。' };
  }
  return { code: 'CODEX_QUERY_FAILED', message: '無法取得最新額度資料' };
}

function defaultAuthPath() {
  return path.join(os.homedir(), '.codex', 'auth.json');
}

function createQuery(authPath) {
  authPath = authPath || defaultAuthPath();
  return async () => {
    if (!fs.existsSync(authPath)) {
      const error = new Error('找不到 auth.json');
      error.code = 'AUTH_NOT_FOUND';
      throw error;
    }

    const auth = JSON.parse(fs.readFileSync(authPath, 'utf8'));
    const tokens = auth && auth.tokens ? auth.tokens : {};
    if (!tokens.access_token) {
      const error = new Error('Codex access token 不存在');
      error.code = 'AUTH_NOT_FOUND';
      throw error;
    }

    const [rateLimitResult, usageResult] = await Promise.allSettled([
      checker.requestRateLimit(tokens.access_token, tokens.account_id),
      checker.requestUsage(tokens.access_token, tokens.account_id),
    ]);
    if (rateLimitResult.status === 'rejected') throw rateLimitResult.reason;

    let usage = null;
    let usageError = null;
    if (usageResult.status === 'fulfilled') {
      try {
        usage = checker.normalizeUsageResponse(usageResult.value);
      } catch {
        usageError = { code: 'USAGE_QUERY_FAILED', message: '無法解析使用額度資料' };
      }
    } else {
      usageError = { code: 'USAGE_QUERY_FAILED', message: '無法取得最新使用額度' };
    }

    return { ...rateLimitResult.value, usage, usageError };
  };
}

function createMonitor(options = {}) {
  const query = options.query || createQuery(options.authPath);
  const now = options.now || (() => new Date());
  const refreshIntervalMs = options.refreshIntervalMs || 30000;
  const manualCooldownMs = options.manualCooldownMs || 10000;
  let timer = null;
  let inFlight = null;
  let lastAttemptAt = null;
  let lastSuccessAt = null;
  let credits = [];
  let availableCount = null;
  let usage = null;
  let usageError = null;
  let lastError = null;

  async function refresh({ manual = false } = {}) {
    const current = now();
    if (inFlight) return inFlight;

    if (manual && lastAttemptAt && current.getTime() - lastAttemptAt.getTime() < manualCooldownMs) {
      const retryAfterMs = manualCooldownMs - (current.getTime() - lastAttemptAt.getTime());
      const error = new Error('更新太頻繁');
      error.code = 'REFRESH_RATE_LIMITED';
      error.retryAfterSeconds = Math.ceil(retryAfterMs / 1000);
      throw error;
    }

    lastAttemptAt = current;
    inFlight = (async () => {
      try {
        const result = await query();
        credits = normalizeCredits(result, now());
        const reportedCount = Number(result.available_count);
        availableCount = Number.isFinite(reportedCount)
          ? Math.max(0, Math.floor(reportedCount))
          : credits.filter((credit) => credit.status === 'active').length;
        if (result.usage) usage = result.usage;
        usageError = result.usageError || null;
        lastSuccessAt = now();
        lastError = null;
      } catch (error) {
        lastError = publicError(error);
        console.error(`[Codex Usage Monitor] ${lastError.code}: ${lastError.message}`);
      } finally {
        inFlight = null;
      }
      return getStatus();
    })();
    return inFlight;
  }

  function getStatus() {
    const current = now();
    const ageSeconds = lastSuccessAt
      ? Math.max(0, Math.floor((current.getTime() - lastSuccessAt.getTime()) / 1000))
      : null;
    let status = 'healthy';

    if (inFlight) status = 'refreshing';
    else if (!lastSuccessAt) status = 'empty';
    else if (ageSeconds >= 120) status = 'stale';
    else if (lastError) status = 'error';

    const currentCredits = credits.map((credit) => {
      if (!credit.expiresAt) return credit;
      const seconds = Math.floor((new Date(credit.expiresAt).getTime() - current.getTime()) / 1000);
      return {
        ...credit,
        status: credit.status === 'inactive' ? 'inactive' : seconds > 0 ? 'active' : 'expired',
        remainingSeconds: seconds,
        remainingText: remainingText(seconds),
      };
    });

    return {
      ok: status === 'healthy' || status === 'refreshing',
      status,
      timezone: TIMEZONE,
      serverTime: taipeiIso(current),
      availableCount: availableCount === null ? 0 : availableCount,
      lastUpdatedAt: lastSuccessAt ? taipeiIso(lastSuccessAt) : null,
      dataAgeSeconds: ageSeconds,
      usage,
      usageError,
      credits: currentCredits,
      error: lastError,
    };
  }

  return {
    refresh,
    getStatus,
    start() {
      refresh();
      timer = setInterval(refresh, refreshIntervalMs);
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}

function sendJson(response, statusCode, body, extraHeaders = {}) {
  response.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  response.end(JSON.stringify(body));
}

function createRequestHandler(monitor) {
  return async (request, response) => {
    const url = new URL(request.url, 'http://localhost');

    if (request.method === 'GET' && url.pathname === '/api/status') {
      sendJson(response, 200, monitor.getStatus());
      return;
    }

    if (request.method === 'POST' && url.pathname === '/api/refresh') {
      try {
        const status = await monitor.refresh({ manual: true });
        sendJson(response, 200, status);
      } catch (error) {
        if (error.code === 'REFRESH_RATE_LIMITED') {
          sendJson(response, 429, {
            ok: false,
            error: { code: error.code, message: '更新太頻繁，請稍後再試。' },
          }, { 'Retry-After': String(error.retryAfterSeconds) });
          return;
        }
        sendJson(response, 500, {
          ok: false,
          error: { code: 'REFRESH_FAILED', message: '無法更新額度資料' },
        });
      }
      return;
    }

    if (request.method === 'GET' && PUBLIC_FILES.has(url.pathname)) {
      const [filename, contentType] = PUBLIC_FILES.get(url.pathname);
      const content = fs.readFileSync(path.join(PUBLIC_DIRECTORY, filename));
      response.writeHead(200, {
        'Content-Type': contentType,
        'Cache-Control': 'no-cache',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; manifest-src 'self'",
        'Referrer-Policy': 'no-referrer',
      });
      response.end(content);
      return;
    }

    sendJson(response, 404, { ok: false, error: { code: 'NOT_FOUND', message: '找不到資源' } });
  };
}

function createDashboard(options = {}) {
  const monitor = options.monitor || createMonitor(options);
  const server = http.createServer(createRequestHandler(monitor));

  return {
    monitor,
    server,
    async start() {
      monitor.start();
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(options.port || 3000, options.host || '0.0.0.0', resolve);
      });
    },
    async stop() {
      monitor.stop();
      if (!server.listening) return;
      await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    },
  };
}

module.exports = {
  createDashboard,
  createMonitor,
  createQuery,
  createRequestHandler,
  normalizeCredits,
  remainingText,
  taipeiIso,
};
