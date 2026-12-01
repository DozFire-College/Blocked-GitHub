import { renderState, sendMessage, onStateChange } from './ui.js';
import { bindRememberButton } from './remember.js';

const root = document.getElementById('state');
const checkBtn = document.getElementById('check');

let lastState = null;
function show(state) {
  lastState = state;
  renderState(root, state);
}

onStateChange(show);
sendMessage({ type: 'getState' }).then(show);
sendMessage({ type: 'checkNow' }).then((s) => s && show(s));

setInterval(() => renderState(root, lastState), 1000);

checkBtn.addEventListener('click', async () => {
  checkBtn.disabled = true;
  const s = await sendMessage({ type: 'checkNow' });
  if (s) show(s);
  checkBtn.disabled = false;
});

document.getElementById('options').addEventListener('click', () => chrome.runtime.openOptionsPage());

const msg = document.getElementById('msg');
bindRememberButton(document.getElementById('rememberHome'), 'home', msg);
bindRememberButton(document.getElementById('rememberVpn'), 'vpn', msg);
