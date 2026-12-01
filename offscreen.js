

function send(type) {
  try {
    chrome.runtime.sendMessage({ type }).catch(() => {});
  } catch {

  }
}

setInterval(() => send('tick'), 1000);

addEventListener('online', () => send('netChange'));
addEventListener('offline', () => send('netChange'));

if (navigator.connection && typeof navigator.connection.addEventListener === 'function') {
  navigator.connection.addEventListener('change', () => send('netChange'));
}

send('tick');
