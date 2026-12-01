import { STATUS, getSettings, urlMatchesDomains } from './config.js';
import { renderState, sendMessage, onStateChange } from './ui.js';

const root = document.getElementById('state');
const targetEl = document.getElementById('target');

function readTarget() {
  const raw = location.hash.slice(1);
  if (!raw) return null;
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.href : null;
  } catch {
    return null;
  }
}

const target = readTarget();
if (target) {
  targetEl.textContent = target;
  targetEl.hidden = false;
}

let lastState = null;
let leaving = false;

async function show(state) {
  lastState = state;
  renderState(root, state);
  if (leaving || !target || state?.status !== STATUS.VPN) return;
  const { domains } = await getSettings();
  if (urlMatchesDomains(target, domains)) {
    leaving = true;
    location.replace(target);
  }
}

onStateChange(show);
sendMessage({ type: 'getState' }).then(show);

function ping() {
  sendMessage({ type: 'activePing' });
}
ping();
setInterval(ping, 1500);
setInterval(() => renderState(root, lastState), 1000);

const retryBtn = document.getElementById('retry');
retryBtn.addEventListener('click', async () => {
  retryBtn.disabled = true;
  const s = await sendMessage({ type: 'checkNow' });
  retryBtn.disabled = false;
  if (s) show(s);
});

document.getElementById('options').addEventListener('click', () => chrome.runtime.openOptionsPage());
