
import {
  STATUS,
  getSettings,
  saveSettings,
  decide,
  needsDetails,
  urlMatchesDomains,
  parseEntry,
} from './config.js';

const BLOCKED_PAGE = chrome.runtime.getURL('blocked.html');
const OFFSCREEN_URL = chrome.runtime.getURL('offscreen.html');
const ALARM_NAME = 'vpn-guard-check';

const RULE_REDIRECT_MAIN = 1; 
const RULE_BLOCK_MAIN = 2;    
const RULE_BLOCK_OTHER = 3;   
const BLOCK_RULE_IDS = [RULE_REDIRECT_MAIN, RULE_BLOCK_MAIN, RULE_BLOCK_OTHER];
const RULE_ALLOW_MAIN = 100;
const RULE_ALLOW_OTHER = 101;
const ALLOW_RULE_IDS = [RULE_ALLOW_MAIN, RULE_ALLOW_OTHER];

const FETCH_TIMEOUT_MS = 3500;
const DETAILS_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const DETAILS_RETRY_MS = 15 * 1000;
const ACTIVE_PING_WINDOW_MS = 5000;
const NAV_RECHECK_MS = 1500;

const IGNORED_NET_ERRORS = new Set(['net::ERR_BLOCKED_BY_CLIENT', 'net::ERR_ABORTED']);

let settingsCache = null;
let allowedNow = null;       
let lastCheckAt = 0;
let lastActivePing = 0;
let inFlight = null;
let rerunRequested = false;
let rulesQueue = Promise.resolve();
const detailsFailAt = new Map(); 



chrome.runtime.onInstalled.addListener((details) => {
  failClosedBootstrap('install').finally(() => {
    if (details.reason === 'install') chrome.runtime.openOptionsPage().catch(() => {});
  });
});

chrome.runtime.onStartup.addListener(() => {
  failClosedBootstrap('startup');
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== ALARM_NAME) return;
  ensureOffscreen();
  runCheck('alarm');
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.settings) onSettingsChanged();
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id || !msg || typeof msg.type !== 'string') return false;

  switch (msg.type) {
    case 'tick':
      onTick();
      return false;
    case 'netChange':
      runCheck('network-change');
      return false;
    case 'activePing':
      lastActivePing = Date.now();
      onTick();
      return false;
    case 'getState':
      readState().then(sendResponse, () => sendResponse(null));
      return true;
    case 'checkNow':
      runCheck('manual').then(() => readState()).then(sendResponse, () => sendResponse(null));
      return true;
    case 'remember':
      rememberCurrent(msg.kind).then(sendResponse, (e) => sendResponse({ ok: false, error: String(e?.message || e) }));
      return true;
    default:
      return false;
  }
});

chrome.webRequest.onErrorOccurred.addListener(
  (d) => {
    if (IGNORED_NET_ERRORS.has(d.error)) return;
    if (d.initiator && d.initiator.startsWith(`chrome-extension://${chrome.runtime.id}`)) return;
    if (!settingsCache || !urlMatchesDomains(d.url, settingsCache.domains)) return;
    runCheck('net-error');
  },
  { urls: ['<all_urls>'] }
);

chrome.webRequest.onBeforeRequest.addListener(
  (d) => {
    if (!settingsCache || !urlMatchesDomains(d.url, settingsCache.domains)) return;
    lastActivePing = Date.now();
    if (Date.now() - lastCheckAt > NAV_RECHECK_MS) runCheck('navigation');
  },
  { urls: ['<all_urls>'], types: ['main_frame', 'sub_frame'] }
);

init();

async function init() {
  try {
    settingsCache = await getSettings();
    await ensureBlockRules(settingsCache.domains);
    await ensureAlarm();
    await ensureOffscreen();
    if (allowedNow === null) {
      const rules = await chrome.declarativeNetRequest.getSessionRules();
      allowedNow = rules.some((r) => ALLOW_RULE_IDS.includes(r.id));
    }
    const state = await readState();
    await updateBadge(state?.status ?? STATUS.CHECKING);
    runCheck('worker-start');
  } catch (e) {
    console.error('[VPN Guard] init error', e);
  }
}

async function failClosedBootstrap(trigger) {
  try {
    settingsCache = await getSettings();
    await applyBlockRules(settingsCache.domains);
    await setAllowed(false, settingsCache.domains, true);
    await writeState({ status: STATUS.CHECKING, reason: 'Запуск, идёт проверка…', checkedAt: Date.now(), trigger });
    await ensureAlarm();
    await ensureOffscreen();
    await runCheck(trigger);
  } catch (e) {
    console.error('[VPN Guard] bootstrap error', e);
  }
}

async function onSettingsChanged() {
  settingsCache = await getSettings();
  await applyBlockRules(settingsCache.domains);
  if (allowedNow) await setAllowed(true, settingsCache.domains, true);
  runCheck('settings');
}

async function ensureAlarm() {
  const existing = await chrome.alarms.get(ALARM_NAME);
  if (!existing) await chrome.alarms.create(ALARM_NAME, { periodInMinutes: 0.5 });
}

let creatingOffscreen = null;

async function ensureOffscreen() {
  if (!chrome.offscreen) return;
  try {
    const contexts = await chrome.runtime.getContexts({
      contextTypes: ['OFFSCREEN_DOCUMENT'],
      documentUrls: [OFFSCREEN_URL],
    });
    if (contexts.length) return;
    if (!creatingOffscreen) {
      creatingOffscreen = chrome.offscreen
        .createDocument({
          url: 'offscreen.html',
          reasons: ['WORKERS'],
          justification: 'Фоновый таймер и отслеживание смены сети для проверки VPN.',
        })
        .catch((e) => {
          if (!String(e?.message || e).includes('single offscreen')) console.warn('[VPN Guard] offscreen', e);
        })
        .finally(() => {
          creatingOffscreen = null;
        });
    }
    await creatingOffscreen;
  } catch (e) {
    console.warn('[VPN Guard] ensureOffscreen', e);
  }
}


function queueRules(fn) {
  const next = rulesQueue.then(fn, fn);
  rulesQueue = next.catch(() => {});
  return next;
}

function buildBlockRules(domains) {
  return [
    {
      id: RULE_REDIRECT_MAIN,
      priority: 3,
      action: { type: 'redirect', redirect: { regexSubstitution: `${BLOCKED_PAGE}#\\0` } },
      condition: { regexFilter: '^https?://.*$', requestDomains: domains, resourceTypes: ['main_frame'] },
    },
    {
      id: RULE_BLOCK_MAIN,
      priority: 2,
      action: { type: 'block' },
      condition: { requestDomains: domains, resourceTypes: ['main_frame'] },
    },
    {
      id: RULE_BLOCK_OTHER,
      priority: 2,
      action: { type: 'block' },
      condition: { requestDomains: domains },
    },
  ];
}

function buildAllowRules(domains) {
  return [
    {
      id: RULE_ALLOW_MAIN,
      priority: 100,
      action: { type: 'allow' },
      condition: { requestDomains: domains, resourceTypes: ['main_frame'] },
    },
    {
      id: RULE_ALLOW_OTHER,
      priority: 100,
      action: { type: 'allow' },
      condition: { requestDomains: domains },
    },
  ];
}

function applyBlockRules(domains) {
  return queueRules(() =>
    chrome.declarativeNetRequest.updateDynamicRules({
      removeRuleIds: BLOCK_RULE_IDS,
      addRules: buildBlockRules(domains),
    })
  );
}

async function ensureBlockRules(domains) {
  const rules = await chrome.declarativeNetRequest.getDynamicRules();
  const want = JSON.stringify([...domains].sort());
  const ok =
    BLOCK_RULE_IDS.every((id) => rules.some((r) => r.id === id)) &&
    rules.every((r) => JSON.stringify([...(r.condition.requestDomains || [])].sort()) === want);
  if (!ok) await applyBlockRules(domains);
}

function setAllowed(allowed, domains, force = false) {
  return queueRules(async () => {
    if (!force && allowedNow === allowed) return;
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: ALLOW_RULE_IDS,
      addRules: allowed ? buildAllowRules(domains) : [],
    });
    allowedNow = allowed;
  });
}


async function enforceTabs(domains) {
  let tabs = [];
  try {
    tabs = await chrome.tabs.query({});
  } catch (e) {
    console.warn('[VPN Guard] tabs.query', e);
    return;
  }
  await Promise.all(
    tabs.map((tab) => {
      const url = [tab.pendingUrl, tab.url].find((u) => urlMatchesDomains(u, domains));
      if (!url || tab.id === undefined || tab.id === chrome.tabs.TAB_ID_NONE) return null;
      return chrome.tabs.update(tab.id, { url: `${BLOCKED_PAGE}#${url}` }).catch(() => {});
    })
  );
}

async function hasGithubTabs(domains) {
  try {
    const tabs = await chrome.tabs.query({});
    return tabs.some((t) => urlMatchesDomains(t.url, domains) || urlMatchesDomains(t.pendingUrl, domains));
  } catch {
    return false;
  }
}
async function onTick() {
  try {
    if (!settingsCache) settingsCache = await getSettings();
    const s = settingsCache;
    const since = Date.now() - lastCheckAt;
    if (since >= s.intervalIdle * 1000) {
      runCheck('tick');
      return;
    }
    if (since >= s.intervalActive * 1000) {
      const active = Date.now() - lastActivePing < ACTIVE_PING_WINDOW_MS || (await hasGithubTabs(s.domains));
      if (active) runCheck('tick');
    }
  } catch (e) {
    console.warn('[VPN Guard] tick', e);
  }
}
function runCheck(trigger) {
  if (inFlight) {
    if (trigger !== 'tick' && trigger !== 'alarm') rerunRequested = true;
    return inFlight;
  }
  inFlight = (async () => {
    let t = trigger;
    do {
      rerunRequested = false;
      await doCheck(t);
      t = 'rerun';
    } while (rerunRequested);
  })().finally(() => {
    inFlight = null;
  });
  return inFlight;
}

async function doCheck(trigger) {
  let settings;
  let info = null;
  let verdict;
  try {
    settings = settingsCache || (await getSettings());
    settingsCache = settings;
    info = await lookupIp();
    if (needsDetails(settings, info)) {
      const details = await getDetails(info.ip);
      if (details) info = mergeInfo(info, details);
    }
    verdict = decide(settings, info);
  } catch (e) {
    verdict = { status: STATUS.UNKNOWN, reason: `Ошибка проверки: ${e?.message || e}` };
  } finally {
    lastCheckAt = Date.now();
  }
  await applyVerdict(verdict, info, settings || settingsCache, trigger);
}

async function applyVerdict(verdict, info, settings, trigger) {
  const domains = settings?.domains;
  const allowed = verdict.status === STATUS.VPN;
  try {
    if (!domains) throw new Error('нет настроек');
    if (allowed) {
      await setAllowed(true, domains);
    } else {
      await setAllowed(false, domains);
      await enforceTabs(domains);
    }
  } catch (e) {
    console.error('[VPN Guard] applyVerdict', e);
    try {
      await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: ALLOW_RULE_IDS });
      allowedNow = false;
    } catch {}
    verdict = { status: STATUS.UNKNOWN, reason: `Ошибка применения правил: ${e?.message || e}` };
  }

  const prev = await readState();
  await writeState({
    status: verdict.status,
    reason: verdict.reason,
    ip: info?.ip ?? null,
    country: info?.country ?? null,
    asn: info?.asn ?? null,
    org: info?.org ?? null,
    checkedAt: Date.now(),
    changedAt: prev?.status === verdict.status ? prev?.changedAt ?? Date.now() : Date.now(),
    trigger,
  });
  if (prev?.status !== verdict.status) await updateBadge(verdict.status);
}

async function fetchText(url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, { cache: 'no-store', credentials: 'omit', signal: ctrl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.text();
  } finally {
    clearTimeout(timer);
  }
}

async function fetchJson(url) {
  return JSON.parse(await fetchText(url));
}

function parseTrace(text) {
  const map = {};
  for (const line of text.split('\n')) {
    const i = line.indexOf('=');
    if (i > 0) map[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  if (!map.ip) throw new Error('trace: нет ip');
  const loc = (map.loc || '').toUpperCase();
  return { ip: map.ip, country: /^[A-Z]{2}$/.test(loc) ? loc : null };
}

function normCountry(c) {
  const up = String(c || '').toUpperCase();
  return /^[A-Z]{2}$/.test(up) ? up : null;
}

function normAsn(a) {
  if (a === null || a === undefined || a === '') return null;
  const m = String(a).toUpperCase().match(/^(?:AS)?(\d{1,10})\b/);
  return m ? `AS${m[1]}` : null;
}

const IP_SOURCES = [
  async () => parseTrace(await fetchText('https://www.cloudflare.com/cdn-cgi/trace')),
  async () => parseTrace(await fetchText('https://1.1.1.1/cdn-cgi/trace')),
  async () => {
    const j = await fetchJson('https://api64.ipify.org?format=json');
    if (!j?.ip) throw new Error('ipify: нет ip');
    return { ip: String(j.ip), country: null };
  },
];

async function lookupIp() {
  const errors = [];
  for (const src of IP_SOURCES) {
    try {
      const r = await src();
      return { ip: r.ip, country: r.country, asn: null, org: null };
    } catch (e) {
      errors.push(e?.message || String(e));
    }
  }
  throw new Error(`внешний IP недоступен (${errors.join('; ')})`);
}

const DETAIL_SOURCES = [
  async (ip) => {
    const j = await fetchJson(`https://ipwho.is/${encodeURIComponent(ip)}`);
    if (j?.success === false) throw new Error(`ipwho.is: ${j.message || 'ошибка'}`);
    return { ip: j.ip, country: normCountry(j.country_code), asn: normAsn(j.connection?.asn), org: j.connection?.org || j.connection?.isp || null };
  },
  async (ip) => {
    const j = await fetchJson(`https://ipinfo.io/${encodeURIComponent(ip)}/json`);
    const org = String(j?.org || '');
    return { ip: j.ip, country: normCountry(j.country), asn: normAsn(org), org: org.replace(/^AS\d+\s*/i, '') || null };
  },
  async (ip) => {
    const j = await fetchJson(`https://ipapi.co/${encodeURIComponent(ip)}/json/`);
    if (j?.error) throw new Error(`ipapi.co: ${j.reason || 'ошибка'}`);
    return { ip: j.ip, country: normCountry(j.country_code), asn: normAsn(j.asn), org: j.org || null };
  },
];

async function getDetails(ip, { force = false } = {}) {
  const { detailsCache = {} } = await chrome.storage.session.get('detailsCache');
  const cached = detailsCache[ip];
  if (!force && cached && Date.now() - cached.ts < DETAILS_CACHE_TTL_MS) return cached;

  const failedAt = detailsFailAt.get(ip);
  if (!force && failedAt && Date.now() - failedAt < DETAILS_RETRY_MS) return cached || null;

  for (const src of DETAIL_SOURCES) {
    try {
      const d = await src(ip);
      if (!d.asn) continue;
      const entry = { asn: d.asn, country: d.country, org: d.org, ts: Date.now() };
      const next = { ...detailsCache, [ip]: entry };
      const keys = Object.keys(next);
      if (keys.length > 50) {
        keys.sort((a, b) => next[a].ts - next[b].ts).slice(0, keys.length - 50).forEach((k) => delete next[k]);
      }
      await chrome.storage.session.set({ detailsCache: next });
      detailsFailAt.delete(ip);
      return entry;
    } catch {
    }
  }
  detailsFailAt.set(ip, Date.now());
  return cached || null;
}

function mergeInfo(info, details) {
  return {
    ip: info.ip,
    country: info.country || details.country || null,
    asn: details.asn || null,
    org: details.org || null,
  };
}


async function rememberCurrent(kind) {
  if (kind !== 'home' && kind !== 'vpn') throw new Error('неизвестный тип');
  const ipInfo = await lookupIp();
  const details = await getDetails(ipInfo.ip, { force: true });
  const info = details ? mergeInfo(ipInfo, details) : ipInfo;

  const toAdd = [];
  if (info.asn) toAdd.push(info.asn);
  toAdd.push(info.ip);

  const settings = await getSettings();
  const targetKey = kind === 'home' ? 'homeList' : 'vpnList';
  const otherKey = kind === 'home' ? 'vpnList' : 'homeList';
  const sameValue = (a, b) => parseEntry(a)?.value === parseEntry(b)?.value;

  const target = [...settings[targetKey]];
  const added = [];
  for (const item of toAdd) {
    if (!target.some((x) => sameValue(x, item))) {
      target.push(item);
      added.push(item);
    }
  }

  const other = settings[otherKey].filter((x) => !toAdd.some((item) => sameValue(x, item)));

  await saveSettings({ ...settings, [targetKey]: target, [otherKey]: other });
  settingsCache = await getSettings();
  await runCheck('remember');

  return {
    ok: true,
    added,
    info,
    warning: info.asn ? null : 'Не удалось определить провайдера (ASN) — сохранён только IP. Если IP динамический, повторите позже.',
  };
}

async function readState() {
  const { state } = await chrome.storage.session.get('state');
  return state || null;
}

async function writeState(state) {
  await chrome.storage.session.set({ state });
}

const BADGE = {
  [STATUS.VPN]: { text: 'ON', color: '#1a7f37' },
  [STATUS.NO_VPN]: { text: 'OFF', color: '#cf222e' },
  [STATUS.UNKNOWN]: { text: '!', color: '#cf222e' },
  [STATUS.UNCONFIGURED]: { text: 'SET', color: '#9a6700' },
  [STATUS.CHECKING]: { text: '…', color: '#6e7781' },
};

async function updateBadge(status) {
  const b = BADGE[status] || BADGE[STATUS.CHECKING];
  try {
    await chrome.action.setBadgeText({ text: b.text });
    await chrome.action.setBadgeBackgroundColor({ color: b.color });
    if (chrome.action.setBadgeTextColor) await chrome.action.setBadgeTextColor({ color: '#ffffff' });
  } catch {}
}
