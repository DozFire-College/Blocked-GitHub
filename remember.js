
import { sendMessage } from './ui.js';

const CONFIRM_TEXT = {
  home: 'Точно VPN ВЫКЛЮЧЕН? Нажмите ещё раз',
  vpn: 'Точно VPN ВКЛЮЧЁН? Нажмите ещё раз',
};

export function bindRememberButton(button, kind, msgEl, onDone) {
  const original = button.textContent;
  let armedUntil = 0;
  let timer = null;

  function disarm() {
    armedUntil = 0;
    button.textContent = original;
    button.classList.remove('danger');
  }

  button.addEventListener('click', async () => {
    if (Date.now() > armedUntil) {
      armedUntil = Date.now() + 5000;
      button.textContent = CONFIRM_TEXT[kind];
      button.classList.add('danger');
      clearTimeout(timer);
      timer = setTimeout(disarm, 5000);
      return;
    }
    clearTimeout(timer);
    disarm();
    button.disabled = true;
    msgEl.className = 'msg';
    msgEl.textContent = 'Определяю подключение…';

    const res = await sendMessage({ type: 'remember', kind });
    button.disabled = false;

    if (!res || !res.ok) {
      msgEl.className = 'msg err';
      msgEl.textContent = `Ошибка: ${res?.error || 'нет ответа от расширения'}`;
      return;
    }
    const where = kind === 'home' ? 'домашний список' : 'список VPN';
    msgEl.className = res.warning ? 'msg err' : 'msg ok';
    msgEl.textContent = res.added.length
      ? `Добавлено в ${where}: ${res.added.join(', ')}.${res.warning ? ' ' + res.warning : ''}`
      : `Это подключение уже есть в списке (${where}).`;
    if (typeof onDone === 'function') onDone(res);
  });
}
