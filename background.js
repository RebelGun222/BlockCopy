// BlockCopy — service worker
// 1) по клику на иконку / Alt+Shift+B внедряет content.js (повторный клик — выключает)
// 2) скачивает кросс-доменные CSS-файлы, которые страница не даёт прочитать через CSSOM
// 3) открывает вкладку предпросмотра

// Ignore tab-specific operations rejected after the tab has closed.
function handleTabError(error) {
  if (!/No tab with id|Invalid tab ID/i.test(String(error?.message || error))) {
    console.error('[BlockCopy]', error);
  }
}

chrome.action.onClicked.addListener(async (tab) => {
  if (!tab.id) return;
  try {
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content.js'] });
  } catch (e) {
    if (/No tab with id|Invalid tab ID/i.test(String(e?.message || e))) return;
    // chrome://, Web Store, file:// без разрешения и т.п. — внедрение запрещено
    const url = tab.url || '';
    const why = /^file:/.test(url)
      ? 'Для локальных файлов включите «Разрешить доступ к URL файлов» в настройках расширения'
      : /^(chrome|edge|about|chrome-extension|devtools|view-source):|chromewebstore\.google\.com|chrome\.google\.com\/webstore/.test(url) || !url
        ? 'На служебных страницах Chrome расширения не работают — откройте обычный сайт'
        : 'Не удалось запустить: ' + e.message;
    console.warn('[BlockCopy]', why);
    chrome.action.setBadgeBackgroundColor({ tabId: tab.id, color: '#e5484d' }).catch(handleTabError);
    chrome.action.setBadgeText({ tabId: tab.id, text: '×' }).catch(handleTabError);
    chrome.action.setTitle({ tabId: tab.id, title: 'BlockCopy: ' + why }).catch(handleTabError);
    setTimeout(() => {
      chrome.action.setBadgeText({ tabId: tab.id, text: '' }).catch(handleTabError);
      chrome.action.setTitle({ tabId: tab.id, title: 'BlockCopy (Alt+Shift+B)' }).catch(handleTabError);
    }, 4000);
  }
});

const cssCache = new Map();

chrome.runtime.onMessage.addListener((msg, sender, send) => {
  if (msg.t === 'fetch') {
    if (cssCache.has(msg.url)) { send({ text: cssCache.get(msg.url) }); return; }
    fetch(msg.url, { credentials: 'omit' })
      .then((r) => (r.ok ? r.text() : ''))
      .then((text) => { if (cssCache.size > 200) cssCache.clear(); cssCache.set(msg.url, text); send({ text }); })
      .catch(() => send({ text: '' }));
    return true; // async
  }
  if (msg.t === 'badge' && sender.tab) {
    chrome.action.setBadgeBackgroundColor({ tabId: sender.tab.id, color: '#4f8cff' }).catch(handleTabError);
    chrome.action.setBadgeText({ tabId: sender.tab.id, text: msg.on ? 'ON' : '' }).catch(handleTabError);
  }
  if (msg.t === 'preview') {
    chrome.tabs.create({
      url: chrome.runtime.getURL('preview.html'),
      index: sender.tab ? sender.tab.index + 1 : undefined,
    }).catch(handleTabError);
  }
});

chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (info.status === 'loading') chrome.action.setBadgeText({ tabId, text: '' }).catch(handleTabError);
});
