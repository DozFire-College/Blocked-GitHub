
export const DEFAULT_DOMAINS = [
  'github.com',
  'github.io',
  'githubusercontent.com',
  'githubassets.com',
  'githubapp.com',
  'github.dev',
  'ghcr.io',
  'githubcopilot.com',
  'github.blog',
  'githubstatus.com',
];

export const DEFAULT_SETTINGS = Object.freeze({
  homeList: [],
  vpnList: [],
  domains: DEFAULT_DOMAINS,
  intervalActive: 2,
  intervalIdle: 10,
});

export const LIMITS = Object.freeze({
  intervalActive: [1, 60],
  intervalIdle: [2, 300],
});

export const STATUS = Object.freeze({
  CHECKING: 'checking',
  VPN: 'vpn',
  NO_VPN: 'no-vpn',
  UNKNOWN: 'unknown',
  UNCONFIGURED: 'unconfigured',
});

export const STATUS_TEXT = Object.freeze({
  [STATUS.CHECKING]: 'Проверка подключения…',
  [STATUS.VPN]: 'VPN активен — GitHub доступен',
  [STATUS.NO_VPN]: 'VPN не обнаружен — GitHub заблокирован',
  [STATUS.UNKNOWN]: 'Не удалось проверить VPN — GitHub заблокирован',
  [STATUS.UNCONFIGURED]: 'Расширение не настроено — GitHub заблокирован',
});


function clampInt(value, [min, max], fallback) {
  const n = Number.parseInt(value, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function cleanStringArray(value) {
  if (!Array.isArray(value)) return [];
  return value.filter((x) => typeof x === 'string').map((x) => x.trim()).filter(Boolean);
}

export function sanitizeSettings(raw) {
  const s = raw && typeof raw === 'object' ? raw : {};
  const domains = cleanStringArray(s.domains).map(normalizeDomain).filter(Boolean);
  return {
    homeList: cleanStringArray(s.homeList),
    vpnList: cleanStringArray(s.vpnList),
    domains: domains.length ? [...new Set(domains)] : [...DEFAULT_DOMAINS],
    intervalActive: clampInt(s.intervalActive, LIMITS.intervalActive, DEFAULT_SETTINGS.intervalActive),
    intervalIdle: clampInt(s.intervalIdle, LIMITS.intervalIdle, DEFAULT_SETTINGS.intervalIdle),
  };
}

export async function getSettings() {
  const { settings } = await chrome.storage.local.get('settings');
  return sanitizeSettings(settings);
}

export async function saveSettings(settings) {
  await chrome.storage.local.set({ settings: sanitizeSettings(settings) });
}

export function normalizeDomain(input) {
  let d = String(input || '').trim().toLowerCase();
  if (!d || d.startsWith('#')) return '';
  d = d.replace(/^[a-z][a-z0-9+.-]*:\/\//, ''); // схема
  d = d.replace(/^\*\./, '');                    // "*.example.com"
  d = d.split(/[/?#:]/)[0];                      // путь, порт
  d = d.replace(/\.+$/, '');                     // завершающая точка
  if (!/^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9-]{2,63}$/.test(d)) return '';
  return d;
}

export function hostMatchesDomains(host, domains) {
  const h = String(host || '').toLowerCase().replace(/\.+$/, '');
  if (!h) return false;
  return domains.some((d) => h === d || h.endsWith('.' + d));
}

export function urlMatchesDomains(url, domains) {
  if (!url) return false;
  try {
    const u = new URL(url);
    if (!/^(https?|wss?):$/.test(u.protocol)) return false;
    return hostMatchesDomains(u.hostname, domains);
  } catch {
    return false;
  }
}


function ipv4ToInt(ip) {
  const parts = String(ip).split('.');
  if (parts.length !== 4) return null;
  let n = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const v = Number(p);
    if (v > 255) return null;
    n = n * 256 + v;
  }
  return n;
}

function isIpv6(s) {
  return /^[0-9a-f:.]+$/i.test(s) && s.includes(':') && s.split('::').length <= 2;
}

export function parseEntry(line) {
  const text = String(line || '').split('#')[0].trim();
  if (!text) return null;
  const up = text.toUpperCase();

  if (/^AS\d{1,10}$/.test(up)) return { type: 'asn', value: up, raw: text };
  if (/^[A-Z]{2}$/.test(up)) return { type: 'country', value: up, raw: text };

  if (text.includes('/')) {
    const [base, bitsStr, extra] = text.split('/');
    const bits = Number(bitsStr);
    if (extra === undefined && ipv4ToInt(base) !== null && /^\d{1,2}$/.test(bitsStr) && bits <= 32) {
      return { type: 'cidr4', value: `${base}/${bits}`, base: ipv4ToInt(base), bits, raw: text };
    }
    return { type: 'invalid', value: text, raw: text };
  }

  if (ipv4ToInt(text) !== null) return { type: 'ip', value: text, raw: text };
  if (isIpv6(text)) return { type: 'ip', value: text.toLowerCase(), raw: text };

  return { type: 'invalid', value: text, raw: text };
}

export function parseList(lines) {
  return cleanStringArray(lines).map(parseEntry).filter(Boolean);
}


export function entryMatches(entry, info) {
  switch (entry.type) {
    case 'asn':
      return !!info.asn && info.asn === entry.value;
    case 'country':
      return !!info.country && info.country === entry.value;
    case 'ip':
      return !!info.ip && info.ip.toLowerCase() === entry.value;
    case 'cidr4': {
      const ip = ipv4ToInt(info.ip);
      if (ip === null) return false;
      const size = 2 ** (32 - entry.bits);
      return Math.floor(ip / size) === Math.floor(entry.base / size);
    }
    default:
      return false;
  }
}

export function needsDetails(settings, info) {
  const entries = [...parseList(settings.homeList), ...parseList(settings.vpnList)];
  if (entries.some((e) => e.type === 'asn') && !info.asn) return true;
  if (entries.some((e) => e.type === 'country') && !info.country) return true;
  return false;
}

function entryCheckable(entry, info) {
  if (entry.type === 'asn') return !!info.asn;
  if (entry.type === 'country') return !!info.country;
  if (entry.type === 'ip' || entry.type === 'cidr4') return !!info.ip;
  return false;
}


export function decide(settings, info) {
  if (!info || !info.ip) {
    return { status: STATUS.UNKNOWN, reason: 'Не удалось определить внешний IP-адрес.' };
  }

  const vpn = parseList(settings.vpnList).filter((e) => e.type !== 'invalid');
  const home = parseList(settings.homeList).filter((e) => e.type !== 'invalid');

  if (vpn.length) {
    const hit = vpn.find((e) => entryMatches(e, info));
    if (hit) return { status: STATUS.VPN, reason: `Совпадение со списком VPN: ${hit.raw}` };
    if (vpn.some((e) => !entryCheckable(e, info))) {
      return { status: STATUS.UNKNOWN, reason: 'Не удалось получить провайдера/страну для сверки со списком VPN.' };
    }
    return { status: STATUS.NO_VPN, reason: 'Текущее подключение не входит в список VPN.' };
  }

  if (home.length) {
    const hit = home.find((e) => entryMatches(e, info));
    if (hit) return { status: STATUS.NO_VPN, reason: `Обнаружено домашнее подключение: ${hit.raw}` };
    if (home.some((e) => !entryCheckable(e, info))) {
      return { status: STATUS.UNKNOWN, reason: 'Не удалось получить провайдера/страну для сверки с домашним списком.' };
    }
    return { status: STATUS.VPN, reason: 'Подключение отличается от домашнего.' };
  }

  return {
    status: STATUS.UNCONFIGURED,
    reason: 'Списки пусты. Откройте настройки и запомните домашнее подключение (VPN выключен).',
  };
}
