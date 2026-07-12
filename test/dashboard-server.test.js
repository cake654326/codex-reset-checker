'use strict';

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const checker = require('../bin/codex-reset-checker');
const {
  createMonitor,
  createQuery,
  createRequestHandler,
  normalizeCredits,
  taipeiIso,
} = require('../server/dashboard-server');

function request(server, method, path) {
  const address = server.address();
  return new Promise((resolve, reject) => {
    const call = http.request({
      hostname: '127.0.0.1',
      port: address.port,
      method,
      path,
    }, (response) => {
      let body = '';
      response.on('data', (chunk) => { body += chunk; });
      response.on('end', () => resolve({
        statusCode: response.statusCode,
        headers: response.headers,
        body,
      }));
    });
    call.on('error', reject);
    call.end();
  });
}

async function withServer(monitor, callback) {
  const server = http.createServer(createRequestHandler(monitor));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    await callback(server);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

async function testTaipeiIso() {
  assert.strictEqual(taipeiIso(new Date('2026-07-12T12:45:30.000Z')), '2026-07-12T20:45:30+08:00');
}

async function testNullAuthPathUsesDefault() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-dashboard-home-'));
  const codexDirectory = path.join(home, '.codex');
  const authPath = path.join(codexDirectory, 'auth.json');
  const originalHomedir = os.homedir;
  const originalRequestRateLimit = checker.requestRateLimit;
  const originalRequestUsage = checker.requestUsage;
  fs.mkdirSync(codexDirectory);
  fs.writeFileSync(authPath, JSON.stringify({
    tokens: { access_token: 'test-token', account_id: 'test-account' },
  }));
  os.homedir = () => home;
  checker.requestRateLimit = async (accessToken, accountId) => ({ accessToken, accountId });
  checker.requestUsage = async () => ({ rate_limit: { primary_window: {}, secondary_window: {} } });

  try {
    const result = await createQuery(null)();
    assert.strictEqual(result.accessToken, 'test-token');
    assert.strictEqual(result.accountId, 'test-account');
    assert.strictEqual(result.usage.primary_window.name, '目前工作階段');
    assert.strictEqual(result.usageError, null);
  } finally {
    os.homedir = originalHomedir;
    checker.requestRateLimit = originalRequestRateLimit;
    checker.requestUsage = originalRequestUsage;
    fs.unlinkSync(authPath);
    fs.rmdirSync(codexDirectory);
    fs.rmdirSync(home);
  }
}

async function testCreditsAreSortedAndRecalculated() {
  const credits = normalizeCredits({
    credits: [
      { status: 'available', granted_at: '2026-07-01T00:00:00Z', expires_at: '2026-07-20T00:00:00Z' },
      { status: 'active', granted_at: '2026-07-02T00:00:00Z', expires_at: '2026-07-15T00:00:00Z' },
      { status: 'used', granted_at: '2026-07-03T00:00:00Z', expires_at: '2026-07-18T00:00:00Z' },
    ],
  }, new Date('2026-07-12T00:00:00Z'));

  assert.deepStrictEqual(credits.map((credit) => credit.expiresAt), [
    '2026-07-15T00:00:00Z',
    '2026-07-18T00:00:00Z',
    '2026-07-20T00:00:00Z',
  ]);
  assert.deepStrictEqual(credits.map((credit) => credit.id), [1, 2, 3]);
  assert.strictEqual(credits[0].status, 'active');
  assert.strictEqual(credits[1].status, 'inactive');
  assert.strictEqual(credits[2].status, 'active');
}

async function testReportedAvailableCountWorksWithoutDetails() {
  const monitor = createMonitor({
    query: async () => ({ available_count: 2, credits: [] }),
  });
  await monitor.refresh();
  assert.strictEqual(monitor.getStatus().availableCount, 2);
}

async function testUsageFailureKeepsLastUsage() {
  const usage = {
    primary_window: { used_percent: 42, remaining_percent: 58 },
    secondary_window: { used_percent: 18, remaining_percent: 82 },
    additional_rate_limits: [],
  };
  let usageFails = false;
  const monitor = createMonitor({
    query: async () => ({
      available_count: 1,
      credits: [],
      usage: usageFails ? null : usage,
      usageError: usageFails ? { code: 'USAGE_QUERY_FAILED', message: '無法取得最新使用額度' } : null,
    }),
  });

  await monitor.refresh();
  usageFails = true;
  await monitor.refresh();
  assert.deepStrictEqual(monitor.getStatus().usage, usage);
  assert.strictEqual(monitor.getStatus().usageError.code, 'USAGE_QUERY_FAILED');
  assert.strictEqual(monitor.getStatus().status, 'healthy');
}

async function testFailureKeepsLastSuccessfulData() {
  let currentTime = new Date('2026-07-12T12:00:00Z');
  let shouldFail = false;
  const originalError = console.error;
  console.error = () => {};
  const monitor = createMonitor({
    now: () => new Date(currentTime),
    query: async () => {
      if (shouldFail) throw new Error('Bearer highly-secret-token HTTP 500');
      return {
        credits: [{
          status: 'active',
          granted_at: '2026-07-01T00:00:00Z',
          expires_at: '2026-07-20T00:00:00Z',
        }],
      };
    },
  });

  try {
    await monitor.refresh();
    assert.strictEqual(monitor.getStatus().availableCount, 1);
    assert.strictEqual(monitor.getStatus().status, 'healthy');

    shouldFail = true;
    currentTime = new Date('2026-07-12T12:00:30Z');
    await monitor.refresh();
    const status = monitor.getStatus();
    assert.strictEqual(status.availableCount, 1);
    assert.strictEqual(status.status, 'error');
    assert.strictEqual(status.error.code, 'CODEX_QUERY_FAILED');
    assert.ok(!JSON.stringify(status).includes('highly-secret-token'));

    currentTime = new Date('2026-07-12T12:02:01Z');
    assert.strictEqual(monitor.getStatus().status, 'stale');
  } finally {
    console.error = originalError;
  }
}

async function testManualRefreshIsRateLimited() {
  let currentTime = new Date('2026-07-12T12:00:00Z');
  let queryCount = 0;
  const monitor = createMonitor({
    now: () => new Date(currentTime),
    query: async () => { queryCount += 1; return { credits: [] }; },
  });
  await monitor.refresh();

  await assert.rejects(
    monitor.refresh({ manual: true }),
    (error) => error.code === 'REFRESH_RATE_LIMITED' && error.retryAfterSeconds === 10
  );
  assert.strictEqual(queryCount, 1);

  currentTime = new Date('2026-07-12T12:00:10Z');
  await monitor.refresh({ manual: true });
  assert.strictEqual(queryCount, 2);
}

async function testApiAndStaticFilesExposeOnlySafeData() {
  let currentTime = new Date('2026-07-12T12:00:00Z');
  let queryCount = 0;
  const monitor = createMonitor({
    now: () => new Date(currentTime),
    query: async () => {
      queryCount += 1;
      return {
        access_token: 'must-not-leak',
        authorization: 'Bearer must-not-leak',
        credits: [{
          status: 'active',
          granted_at: '2026-07-01T00:00:00Z',
          expires_at: '2026-07-20T00:00:00Z',
        }],
      };
    },
  });
  await monitor.refresh();

  await withServer(monitor, async (server) => {
    const statusResponse = await request(server, 'GET', '/api/status');
    assert.strictEqual(statusResponse.statusCode, 200);
    assert.strictEqual(statusResponse.headers['cache-control'], 'no-store');
    assert.ok(!statusResponse.body.includes('must-not-leak'));
    assert.strictEqual(JSON.parse(statusResponse.body).availableCount, 1);
    await request(server, 'GET', '/api/status');
    assert.strictEqual(queryCount, 1);

    const homeResponse = await request(server, 'GET', '/');
    assert.strictEqual(homeResponse.statusCode, 200);
    assert.match(homeResponse.body, /Codex Usage Monitor/);
    assert.match(homeResponse.headers['content-security-policy'], /default-src 'self'/);

    const missingAuth = await request(server, 'GET', '/.codex/auth.json');
    assert.strictEqual(missingAuth.statusCode, 404);

    currentTime = new Date('2026-07-12T12:00:05Z');
    const rateLimited = await request(server, 'POST', '/api/refresh');
    assert.strictEqual(rateLimited.statusCode, 429);
    assert.strictEqual(rateLimited.headers['retry-after'], '5');
  });
}

const tests = [
  ['伺服器時間使用 Asia/Taipei ISO 8601', testTaipeiIso],
  ['null auth 路徑會回退到預設登入檔', testNullAuthPathUsesDefault],
  ['額度依到期時間排序並重新計算狀態', testCreditsAreSortedAndRecalculated],
  ['API 回報數量可在沒有明細時顯示', testReportedAvailableCountWorksWithoutDetails],
  ['使用額度失敗時保留最後成功資料', testUsageFailureKeepsLastUsage],
  ['查詢失敗保留最後成功資料且不洩漏錯誤內容', testFailureKeepsLastSuccessfulData],
  ['手動更新有十秒頻率限制', testManualRefreshIsRateLimited],
  ['API 與靜態檔只提供安全內容', testApiAndStaticFilesExposeOnlySafeData],
];

(async () => {
  for (const [name, test] of tests) {
    await test();
    process.stdout.write(`ok - ${name}\n`);
  }
})().catch((error) => {
  process.stderr.write(`${error.stack || error}\n`);
  process.exitCode = 1;
});
