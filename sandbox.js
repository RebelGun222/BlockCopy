// BlockCopy — песочница превью. Отдельная страница с собственным CSP (см. manifest.sandbox):
// здесь можно выполнять inline-скрипты и скрипты с CDN, не давая им доступа к API расширения.
addEventListener('message', (e) => {
  const d = e.data || {};
  if (d.t === 'bg') { document.documentElement.style.setProperty('background', d.bg, 'important'); return; }
  if (d.t !== 'doc' || typeof d.doc !== 'string') return;
  let html = d.js ? d.doc : stripJs(d.doc);
  const bg = `<style id="bc-preview-bg">html{background:${d.bg}!important}</style>`;
  html = /<head[^>]*>/i.test(html) ? html.replace(/<head[^>]*>/i, (m) => m + bg) : bg + html;
  document.open();
  document.write(html);
  document.close();
});

// превью без JS: убираем скрипты и обработчики
function stripJs(src) {
  const doc = new DOMParser().parseFromString(src, 'text/html');
  doc.querySelectorAll('script').forEach((s) => s.remove());
  for (const el of doc.querySelectorAll('*')) {
    for (const a of [...el.attributes]) {
      if (/^on/i.test(a.name)) el.removeAttribute(a.name);
      else if (/^javascript:/i.test(a.value.trim())) el.setAttribute(a.name, '#');
    }
  }
  return '<!doctype html>\n' + doc.documentElement.outerHTML;
}
