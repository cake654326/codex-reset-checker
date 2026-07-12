'use strict';

const REFRESH_SECONDS = 30;
const TIMEZONE = 'Asia/Taipei';
const elements = Object.fromEntries([
  'systemStatus', 'systemStatusText', 'alert', 'currentDate', 'currentTime',
  'quotaPanel', 'availableCount', 'quotaState', 'expiryBadge', 'nearestExpiry',
  'nearestRemaining', 'usageStatus', 'usageList', 'creditTotal', 'creditsList', 'lastUpdated', 'nextRefresh',
  'refreshButton', 'wakeLockButton', 'wakeNote', 'dimButton', 'fullscreenButton',
].map((id) => [id, document.getElementById(id)]));

let nextRefreshAt = Date.now() + REFRESH_SECONDS * 1000;
let wakeLock = null;
let serverTimeOffset = null;
let isFetching = false;

const dateFormatter = new Intl.DateTimeFormat('zh-TW', {
  timeZone: TIMEZONE,
  year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'long',
});
const timeFormatter = new Intl.DateTimeFormat('zh-TW', {
  timeZone: TIMEZONE,
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});
const detailFormatter = new Intl.DateTimeFormat('zh-TW', {
  timeZone: TIMEZONE,
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  hourCycle: 'h23',
});

function formatDateTime(value) {
  if (!value) return '未提供';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '格式異常' : detailFormatter.format(date);
}

function setSystemStatus(state, label) {
  elements.systemStatus.dataset.state = state;
  elements.systemStatusText.textContent = label;
}

function showAlert(message) {
  elements.alert.textContent = message || '';
  elements.alert.hidden = !message;
}

function getExpiryState(seconds) {
  if (seconds === null || seconds === undefined) return ['未知', 'unknown'];
  if (seconds <= 0) return ['已失效', 'expired'];
  if (seconds < 86400) return ['緊急', 'urgent'];
  if (seconds <= 259200) return ['即將到期', 'warning'];
  return ['正常', 'normal'];
}

function compactDuration(seconds) {
  if (!Number.isFinite(seconds)) return '未提供';
  if (seconds <= 0) return '即將重設';
  const minutes = Math.max(1, Math.floor(seconds / 60));
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const remainingMinutes = minutes % 60;
  return [days && `${days}d`, (hours || days) && `${hours}h`, remainingMinutes && `${remainingMinutes}m`]
    .filter(Boolean).join(' ');
}

function renderUsage(usage, usageError) {
  const cards = [];
  const add = (title, window) => { if (window) cards.push({ title, window }); };
  if (usage) {
    add('5 小時使用情況限制', usage.primary_window);
    add('每週用量上限', usage.secondary_window);
    (usage.additional_rate_limits || []).forEach((limit) => {
      add(`${limit.name} 5 小時使用情況限制`, limit.primary_window);
      add(`${limit.name} 每週用量上限`, limit.secondary_window);
    });
  }

  elements.usageStatus.textContent = usageError ? '資料未更新' : cards.length ? `${cards.length} 項` : '無資料';
  elements.usageList.replaceChildren();
  if (!cards.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.textContent = usageError ? usageError.message : '目前沒有使用額度資料';
    elements.usageList.append(empty);
    return;
  }

  cards.forEach(({ title, window }) => {
    const used = Number.isFinite(window.used_percent) ? window.used_percent : null;
    const remaining = Number.isFinite(window.remaining_percent) ? window.remaining_percent : null;
    const resetSeconds = Number.isFinite(window.reset_at)
      ? window.reset_at - Math.floor(Date.now() / 1000)
      : Number.isFinite(window.reset_after_seconds) ? window.reset_after_seconds : null;
    const card = document.createElement('article');
    card.className = 'usage-card';
    const heading = document.createElement('h3');
    heading.textContent = title;
    const percentages = document.createElement('p');
    percentages.className = 'usage-percentages';
    const remainingLabel = document.createElement('strong');
    remainingLabel.textContent = Number.isFinite(remaining) ? `${remaining}% 剩餘` : 'N/A 剩餘';
    const usedLabel = document.createElement('span');
    usedLabel.textContent = Number.isFinite(used) ? `已使用 ${used}%` : '已使用 N/A';
    percentages.append(remainingLabel, usedLabel);
    const progress = document.createElement('progress');
    progress.max = 100;
    progress.value = Number.isFinite(remaining) ? remaining : 0;
    progress.setAttribute('aria-label', `${title}剩餘比例`);
    const reset = document.createElement('p');
    reset.className = 'usage-reset';
    reset.textContent = `重設時間 ${Number.isFinite(resetSeconds) && resetSeconds > 0 ? `約 ${compactDuration(resetSeconds)} 後重設` : compactDuration(resetSeconds)}`;
    card.append(heading, percentages, progress, reset);
    elements.usageList.append(card);
  });
}

function renderCredits(credits) {
  elements.creditTotal.textContent = `${credits.length} 筆`;
  elements.creditsList.replaceChildren();

  if (!credits.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.textContent = '目前沒有額度明細';
    elements.creditsList.append(empty);
    return;
  }

  credits.forEach((credit) => {
    const card = document.createElement('article');
    card.className = 'credit-card';
    const head = document.createElement('div');
    head.className = 'credit-card-head';
    const number = document.createElement('span');
    number.className = 'credit-number';
    number.textContent = `額度 #${credit.id}`;
    const status = document.createElement('span');
    status.className = `credit-status ${credit.status}`;
    status.textContent = credit.status === 'active' ? '有效' : credit.status === 'expired' ? '已失效' : '無效';
    head.append(number, status);

    const remaining = document.createElement('strong');
    remaining.className = 'credit-remaining';
    remaining.textContent = credit.status === 'active' ? `剩餘 ${credit.remainingText}` : credit.remainingText;

    const meta = document.createElement('dl');
    meta.className = 'credit-meta';
    [['取得時間', credit.grantedAt], ['到期時間', credit.expiresAt]].forEach(([label, value]) => {
      const row = document.createElement('div');
      const term = document.createElement('dt');
      const detail = document.createElement('dd');
      term.textContent = label;
      detail.textContent = formatDateTime(value);
      row.append(term, detail);
      meta.append(row);
    });

    card.append(head, remaining, meta);
    elements.creditsList.append(card);
  });
}

function renderStatus(data) {
  const statusLabels = {
    healthy: '正常', refreshing: '更新中', error: '查詢失敗', stale: '資料已過期', empty: '尚未取得資料',
  };
  setSystemStatus(data.status, statusLabels[data.status] || '狀態未知');

  const count = Number(data.availableCount);
  elements.availableCount.textContent = Number.isFinite(count) ? String(count) : '—';
  const level = !data.lastUpdatedAt || !Number.isFinite(count)
    ? 'unknown'
    : count >= 2
      ? 'normal'
      : count === 1
        ? 'warning'
        : 'danger';
  const labels = { normal: '正常', warning: '注意', danger: '已用完', unknown: '未知' };
  elements.quotaPanel.dataset.level = level;
  elements.quotaState.textContent = labels[level];

  const credits = Array.isArray(data.credits) ? data.credits : [];
  const nearest = credits.find((credit) => credit.status === 'active') || credits[0];
  if (nearest) {
    const [expiryLabel, expiryState] = getExpiryState(nearest.remainingSeconds);
    elements.expiryBadge.textContent = expiryLabel;
    elements.expiryBadge.dataset.state = expiryState;
    elements.nearestExpiry.textContent = formatDateTime(nearest.expiresAt);
    elements.nearestRemaining.textContent = nearest.remainingSeconds > 0 ? `剩餘 ${nearest.remainingText}` : '已到期';
  } else {
    elements.expiryBadge.textContent = '無資料';
    elements.nearestExpiry.textContent = '目前沒有額度';
    elements.nearestRemaining.textContent = '—';
  }
  renderCredits(credits);
  renderUsage(data.usage, data.usageError);

  elements.lastUpdated.textContent = data.lastUpdatedAt ? timeFormatter.format(new Date(data.lastUpdatedAt)) : '—';
  serverTimeOffset = data.serverTime ? new Date(data.serverTime).getTime() - Date.now() : null;

  if (data.error) {
    showAlert(`${data.error.message} 目前顯示最後一次成功取得的資料。`);
  } else if (serverTimeOffset !== null && Math.abs(serverTimeOffset) > 60000) {
    showAlert('注意：手機時間與伺服器時間不同步');
  } else {
    showAlert('');
  }
}

async function fetchStatus({ manual = false } = {}) {
  if (isFetching) return;
  isFetching = true;
  elements.refreshButton.disabled = true;
  setSystemStatus('refreshing', '更新中');

  try {
    const response = await fetch(manual ? '/api/refresh' : '/api/status', {
      method: manual ? 'POST' : 'GET',
      headers: { Accept: 'application/json' },
    });
    const data = await response.json();
    if (response.status === 429) {
      const currentResponse = await fetch('/api/status', { headers: { Accept: 'application/json' } });
      renderStatus(await currentResponse.json());
      showAlert(data.error && data.error.message ? data.error.message : '更新太頻繁，請稍後再試。');
      return;
    }
    if (!response.ok) throw new Error(data.error && data.error.message ? data.error.message : '更新失敗');
    renderStatus(data);
  } catch (error) {
    setSystemStatus('error', '連線中斷');
    showAlert(`與監控伺服器連線中斷。${error.message} 目前顯示最後一次取得的資料。`);
  } finally {
    isFetching = false;
    elements.refreshButton.disabled = false;
    nextRefreshAt = Date.now() + REFRESH_SECONDS * 1000;
  }
}

function updateClock() {
  const now = new Date();
  elements.currentDate.textContent = dateFormatter.format(now);
  elements.currentTime.textContent = timeFormatter.format(now);
  const seconds = Math.max(0, Math.ceil((nextRefreshAt - Date.now()) / 1000));
  elements.nextRefresh.textContent = `${seconds} 秒`;
  if (seconds === 0 && !isFetching) fetchStatus();
}

async function requestWakeLock() {
  if (!('wakeLock' in navigator)) {
    elements.wakeLockButton.disabled = true;
    elements.wakeLockButton.textContent = '螢幕常亮：不支援';
    elements.wakeNote.textContent = '此裝置不支援瀏覽器螢幕常亮，請調整手機系統設定。';
    return;
  }

  try {
    wakeLock = await navigator.wakeLock.request('screen');
    elements.wakeLockButton.textContent = '螢幕常亮：已啟用';
    elements.wakeNote.textContent = '';
    wakeLock.addEventListener('release', () => {
      wakeLock = null;
      elements.wakeLockButton.textContent = '螢幕常亮：未啟用';
    }, { once: true });
  } catch (error) {
    elements.wakeNote.textContent = `無法啟用螢幕常亮：${error.message}`;
  }
}

elements.refreshButton.addEventListener('click', () => fetchStatus({ manual: true }));
elements.wakeLockButton.addEventListener('click', requestWakeLock);
elements.dimButton.addEventListener('click', () => {
  const dimmed = document.body.classList.toggle('dimmed');
  elements.dimButton.setAttribute('aria-pressed', String(dimmed));
});
elements.fullscreenButton.addEventListener('click', async () => {
  if (!document.fullscreenElement && document.documentElement.requestFullscreen) {
    await document.documentElement.requestFullscreen();
  } else if (document.exitFullscreen) {
    await document.exitFullscreen();
  }
});
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    if (Date.now() >= nextRefreshAt) fetchStatus();
    if (!wakeLock) requestWakeLock();
  }
});

if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js');
updateClock();
setInterval(updateClock, 1000);
fetchStatus();
requestWakeLock();
