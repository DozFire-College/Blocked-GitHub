import {
  DEFAULT_DOMAINS,
  LIMITS,
  getSettings,
  saveSettings,
  parseEntry,
  normalizeDomain,
  hostMatchesDomains,
} from './config.js';
import { renderState, sendMessage, onStateChange } from './ui.js';
import { bindRememberButton } from './remember.js';

const $ = (id) => document.getElementById(id);
const fields = {
  homeList: $('homeList'),
  vpnList: $('vpnList'),
  domains: $('domains'),
  intervalActive: $('intervalActive'),
  intervalIdle: $('intervalIdle'),
};

const lines = (text) => text.split('\n').map((l) => l.trim()).filter(Boolean);


const stateRoot = $('state');
let lastState = null;
const show = (s) => {
  lastState = s;
  renderState(stateRoot, s);
};
onStateChange(show);
sendMessage({ type: 'getState' }).then(show);
setInterval(() => renderState(stateRoot, lastState), 1000);

$('check').addEventListener('click', async () => {
  $('check').disabled = true;
  const s = await sendMessage({ type: 'checkNow' });
  if (s) show(s);
  $('check').disabled = false;
});

async function loadLists() {
  const s = await getSettings();
  fields.homeList.value = s.homeList.join('\n');
  fields.vpnList.value = s.vpnList.join('\n');
  validateAll();
  return s;
}

async function loadAll() {
  const s = await loadLists();
  fields.domains.value = s.domains.join('\n');
  fields.intervalActive.value = s.intervalActive;
  fields.intervalIdle.value = s.intervalIdle;
  validateAll();
}

function renderValidation(el, okText, bad) {
  el.replaceChildren();
  if (!bad.length) {
    el.textContent = okText;
    return;
  }
  const span = document.createElement('span');
  span.className = 'bad';
  span.textContent = `Не распознано (будет проигнорировано): ${bad.join(', ')}`;
  el.append(span);
}

function validateList(textarea, el) {
  const entries = lines(textarea.value).map(parseEntry).filter(Boolean);
  const bad = entries.filter((e) => e.type === 'invalid').map((e) => e.raw);
  const good = entries.length - bad.length;
  renderValidation(el, good ? `Записей: ${good}` : 'Пусто', bad);
}

function validateDomains() {
  const all = lines(fields.domains.value).filter((l) => !l.startsWith('#'));
  const bad = all.filter((l) => !normalizeDomain(l));
  const good = all.length - bad.length;
  renderValidation($('domVal'), good ? `Доменов: ${good}` : 'Пусто — будет использован список по умолчанию', bad);
}

function validateAll() {
  validateList(fields.homeList, $('homeVal'));
  validateList(fields.vpnList, $('vpnVal'));
  validateDomains();
}

fields.homeList.addEventListener('input', validateAll);
fields.vpnList.addEventListener('input', validateAll);
fields.domains.addEventListener('input', validateDomains);

$('resetDomains').addEventListener('click', () => {
  fields.domains.value = DEFAULT_DOMAINS.join('\n');
  validateDomains();
});


bindRememberButton($('rememberHome'), 'home', $('rememberMsg'), loadLists);
bindRememberButton($('rememberVpn'), 'vpn', $('rememberMsg'), loadLists);


$('save').addEventListener('click', async () => {
  const msg = $('saveMsg');
  const domains = [...new Set(lines(fields.domains.value).map(normalizeDomain).filter(Boolean))];

  // Для своих доменов нужен доступ к хосту — иначе расширение не сможет перенаправлять
  // такие страницы на экран блокировки и закрывать уже открытые вкладки
  // (сама блокировка запросов работает и без этого). Запрос разрешения обязан
  // идти синхронно в обработчике клика, до любых await.
  const extra = domains.filter((d) => !hostMatchesDomains(d, DEFAULT_DOMAINS));
  const permPromise = extra.length
    ? chrome.permissions.request({ origins: extra.map((d) => `*://*.${d}/*`) }).catch(() => false)
    : Promise.resolve(true);

  const clampNote = [];
  const clamp = (v, [min, max], name) => {
    const n = Number.parseInt(v, 10);
    if (!Number.isFinite(n) || n < min || n > max) clampNote.push(`${name}: допустимо ${min}–${max}`);
    return n;
  };
  const intervalActive = clamp(fields.intervalActive.value, LIMITS.intervalActive, 'активный интервал');
  const intervalIdle = clamp(fields.intervalIdle.value, LIMITS.intervalIdle, 'фоновый интервал');

  const granted = await permPromise;

  await saveSettings({
    homeList: lines(fields.homeList.value),
    vpnList: lines(fields.vpnList.value),
    domains,
    intervalActive,
    intervalIdle,
  });
  await loadAll();

  const notes = [];
  if (clampNote.length) notes.push(`Значения исправлены (${clampNote.join('; ')}).`);
  if (!granted) notes.push('Доступ к своим доменам не выдан: запросы к ним блокируются, но открытые вкладки не будут закрываться автоматически.');
  msg.className = notes.length ? 'msg err' : 'msg ok';
  msg.textContent = `Сохранено. ${notes.join(' ')}`;
});

loadAll();
