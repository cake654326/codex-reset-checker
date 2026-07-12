#!/usr/bin/env node

'use strict';

const path = require('path');
const { createDashboard } = require('../server/dashboard-server');

function parseOptions(args) {
  const options = {
    host: process.env.HOST || '0.0.0.0',
    port: Number(process.env.PORT || 3000),
    authPath: process.env.CODEX_AUTH_PATH || null,
  };

  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    const value = args[index + 1];

    if (argument === '--host' && value) {
      options.host = value;
      index += 1;
    } else if (argument === '--port' && value) {
      options.port = Number(value);
      index += 1;
    } else if (argument === '--auth' && value) {
      options.authPath = path.resolve(value);
      index += 1;
    } else if (argument === '--help' || argument === '-h') {
      console.log(`用法：codex-reset-dashboard [選項]\n\n選項：\n  --host <host>   監聽位址（預設 0.0.0.0）\n  --port <port>   監聽連接埠（預設 3000）\n  --auth <path>   指定 Codex auth.json\n  -h, --help      顯示說明`);
      process.exit(0);
    } else {
      throw new Error(`不支援的參數：${argument}`);
    }
  }

  if (!Number.isInteger(options.port) || options.port < 1 || options.port > 65535) {
    throw new Error('port 必須是 1 到 65535 的整數');
  }

  return options;
}

async function main() {
  const options = parseOptions(process.argv.slice(2));
  const dashboard = createDashboard(options);

  await dashboard.start();
  console.log(`Codex Usage Monitor 已啟動：http://${options.host}:${options.port}`);

  const shutdown = async () => {
    await dashboard.stop();
    process.exit(0);
  };

  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

main().catch((error) => {
  console.error(`啟動失敗：${error.message}`);
  process.exitCode = 1;
});

