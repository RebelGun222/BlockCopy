// BlockCopy — service worker
// 1) по клику на иконку / Alt+Shift+B внедряет content.js (повторный клик — выключает)
// 2) скачивает кросс-доменные CSS-файлы, которые страница не даёт прочитать через CSSOM
// 3) открывает вкладку предпросмотра

chrome.action.onClicked.addListener(async (tab) => {
  if (!tab.id) return;
  try {
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content.js'] });
  } catch (e) {
    // chrome://, Web Store, file:// без разрешения и т.п. — внедрение запрещено
    const url = tab.url || '';
    const why = /^file:/.test(url)
      ? 'Для локальных файлов включите «Разрешить доступ к URL файлов» в настройках расширения'
      : /^(chrome|edge|about|chrome-extension|devtools|view-source):|chromewebstore\.google\.com|chrome\.google\.com\/webstore/.test(url) || !url
        ? 'На служебных страницах Chrome расширения не работают — откройте обычный сайт'
        : 'Не удалось запустить: ' + e.message;
    console.warn('[BlockCopy]', why);
    chrome.action.setBadgeBackgroundColor({ tabId: tab.id, color: '#e5484d' });
    chrome.action.setBadgeText({ tabId: tab.id, text: '×' });
    chrome.action.setTitle({ tabId: tab.id, title: 'BlockCopy: ' + why });
    setTimeout(() => {
      chrome.action.setBadgeText({ tabId: tab.id, text: '' });
      chrome.action.setTitle({ tabId: tab.id, title: 'BlockCopy (Alt+Shift+B)' });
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
    chrome.action.setBadgeBackgroundColor({ tabId: sender.tab.id, color: '#4f8cff' });
    chrome.action.setBadgeText({ tabId: sender.tab.id, text: msg.on ? 'ON' : '' });
  }
  if (msg.t === 'preview') openPreview(sender.tab);
});

// Одна вкладка превью на всё: если она уже открыта — переключаемся на неё (она сама обновится
// по chrome.storage.onChanged), иначе открываем рядом с исходной вкладкой.
async function openPreview(src) {
  const url = chrome.runtime.getURL('preview.html');
  try {
    const { previewTab } = await chrome.storage.session.get('previewTab');
    if (previewTab != null) {
      const t = await chrome.tabs.get(previewTab).catch(() => null);
      if (t && t.url && t.url.startsWith(url)) {
        await chrome.tabs.update(t.id, { active: true });
        await chrome.windows.update(t.windowId, { focused: true });
        return;
      }
    }
  } catch { /* storage.session недоступен — просто откроем новую */ }
  const t = await chrome.tabs.create({ url, index: src ? src.index + 1 : undefined, openerTabId: src ? src.id : undefined });
  try { await chrome.storage.session.set({ previewTab: t.id }); } catch { /* */ }
}

chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (info.status === 'loading') chrome.action.setBadgeText({ tabId, text: '' });
});
