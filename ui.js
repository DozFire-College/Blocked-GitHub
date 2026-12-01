
import { STATUS, STATUS_TEXT } from './config.js';

export function formatTime(ts) {
  if (!ts) return '—';
  const sec = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (sec < 5) return 'только что';
  if (sec < 60) return `${sec} с назад`;
  return new Date(ts).toLocaleTimeString();
}

function setText(root, selector, value) {
  const el = root.querySelector(selector);
  if (el) el.textContent = value;
}


export function renderState(root, state) {
  const status = state?.status || STATUS.CHECKING;
  const box = root.querySelector('.status');
  if (box) box.dataset.status = status;
  setText(root, '.status-text', STATUS_TEXT[status] || STATUS_TEXT[STATUS.CHECKING]);
  setText(root, '.reason', state?.reason || '');
  setText(root, '[data-f="ip"]', state?.ip || '—');
  setText(root, '[data-f="country"]', state?.country || '—');
  setText(root, '[data-f="asn"]', state?.asn ? `${state.asn}${state.org ? ' · ' + state.org : ''}` : '—');
  setText(root, '[data-f="checked"]', formatTime(state?.checkedAt));
}

export function sendMessage(msg) {
  return chrome.runtime.sendMessage(msg).catch(() => null);
}


export function onStateChange(cb) {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'session' && changes.state) cb(changes.state.newValue);
  });
}
