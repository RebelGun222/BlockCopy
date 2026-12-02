// BlockCopy — страница превью: ширина, фон, копирование, скачивание, CodePen. Обновляется сама при новом «Превью».
const $ = (s) => document.querySelector(s);
const frame = $('#f'), stage = $('#stage');
let doc = '', parts = null, hasJs = false;
const EMPTY = '<p style="font:14px system-ui;padding:20px;color:#888">Нет данных для превью. Выберите блок в BlockCopy и нажмите «Превью».</p>';

// Документ рисуется в sandbox.html (своя политика безопасности: скрипты блока могут работать,
// но без доступа к расширению). При каждом показе фрейм перезагружается — скрипты стартуют заново.
let pending = false;
function show() {
  pending = true;
  frame.src = 'sandbox.html?' + Date.now();
}
frame.addEventListener('load', () => {
  if (!pending) return; // повторный load после document.write внутри песочницы
  pending = false;
  frame.contentWindow.postMessage({ t: 'doc', doc: doc || EMPTY, js: runJs(), bg: BG_CSS[curBg] }, '*');
  updSize();
});
const runJs = () => store.get('js', '1') === '1';
function setJs(v) {
  store.set('js', v ? '1' : '0');
  const b = $('#js');
  b.textContent = v ? 'JS: вкл' : 'JS: выкл';
  b.classList.toggle('on', v);
  b.title = v ? 'Скрипты блока выполняются (J — выключить)' : 'Скрипты блока не выполняются (J — включить)';
}

const store = {
  get(k, d) { try { return localStorage.getItem('bc_' + k) || d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem('bc_' + k, v); } catch { /* */ } },
};

function toast(msg) {
  const t = $('#toast');
  t.textContent = msg; t.classList.add('on');
  clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.remove('on'), 1500);
}

function load() {
  chrome.storage.local.get(['blockcopy_preview', 'blockcopy_preview_parts']).then((r) => {
    doc = r.blockcopy_preview || '';
    parts = r.blockcopy_preview_parts || null;
    hasJs = /<script\b|\son[a-z]+\s*=/i.test(doc);
    $('#js').hidden = !hasJs;
    show();
    const info = $('#info');
    info.textContent = '';
    if (doc) {
      info.append((doc.length / 1024).toFixed(1) + ' КБ');
      if (parts && parts.url) {
        info.append(' · ');
        const a = document.createElement('a');
        a.href = parts.url; a.target = '_blank'; a.rel = 'noopener'; a.textContent = parts.title || parts.url;
        info.append(a);
      }
      document.title = 'BlockCopy — ' + ((parts && parts.title) || 'превью');
    }
  });
}

function setWidth(w) {
  w = String(w);
  const full = w.endsWith('%');
  frame.style.width = full ? w : w + 'px';
  stage.classList.toggle('full', full);
  document.querySelectorAll('[data-w]').forEach((x) => x.classList.toggle('on', x.dataset.w === w));
  $('#custom').value = full || document.querySelector(`[data-w="${w}"]`) ? '' : w;
  store.set('w', w);
  updSize();
}
function updSize() { $('#size').textContent = Math.round(frame.getBoundingClientRect().width) + ' px'; }

const BGS = ['light', 'dark', 'checker'];
// фон рисуется внутри документа превью: снаружи iframe его не видно
const BG_CSS = {
  light: '#fff',
  dark: '#1a1b1f',
  checker: '#fff repeating-conic-gradient(#e9e9ee 0 25%, #fff 0 50%) 0 0 / 16px 16px',
};
let curBg = 'light';
function applyBg() { if (doc) show(); }
function setBg(bg) {
  curBg = BGS.includes(bg) ? bg : 'light';
  BGS.forEach((b) => stage.classList.toggle(b, b === curBg));
  document.querySelectorAll('[data-bg]').forEach((x) => x.classList.toggle('on', x.dataset.bg === curBg));
  store.set('bg', curBg);
  applyBg();
}

async function copy() {
  if (!parts) return;
  const text = `${parts.html}\n<style>\n${parts.css}\n</style>` + (parts.js ? '\n' + parts.js : '');
  try { await navigator.clipboard.writeText(text); toast('Скопировано'); } catch { toast('Не удалось скопировать'); }
}
function download() {
  if (!doc) return;
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([doc], { type: 'text/html;charset=utf-8' }));
  a.download = `blockcopy-${(parts && parts.title) || 'block'}.html`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  toast('Файл сохранён');
}
// CodePen принимает POST-форму с JSON (https://blog.codepen.io/documentation/prefill/)
function codepen() {
  if (!parts) return;
  const f = document.createElement('form');
  f.method = 'POST'; f.action = 'https://codepen.io/pen/define'; f.target = '_blank';
  const i = document.createElement('input');
  i.type = 'hidden'; i.name = 'data';
  i.value = JSON.stringify({ title: 'BlockCopy · ' + (parts.title || ''), html: parts.html + (parts.js ? '\n' + parts.js : ''), css: parts.css, editors: parts.js ? '111' : '110' });
  f.append(i); document.body.append(f); f.submit(); f.remove();
}

document.querySelectorAll('[data-w]').forEach((b) => (b.onclick = () => setWidth(b.dataset.w)));
document.querySelectorAll('[data-bg]').forEach((b) => (b.onclick = () => setBg(b.dataset.bg)));
$('#custom').addEventListener('keydown', (e) => {
  if (e.key !== 'Enter') return;
  const v = Math.max(200, Math.min(3840, parseInt(e.target.value, 10) || 0));
  if (v) setWidth(String(v));
});
$('#copy').onclick = copy;
$('#dl').onclick = download;
$('#pen').onclick = codepen;
$('#js').onclick = () => { setJs(!runJs()); show(); };

document.addEventListener('keydown', (e) => {
  if (e.target.tagName === 'INPUT') return;
  const mod = e.ctrlKey || e.metaKey;
  if (mod && e.code === 'KeyS') { e.preventDefault(); download(); }
  else if (mod && e.code === 'KeyC' && !String(getSelection())) { e.preventDefault(); copy(); }
  else if (!mod && /^Digit[1-4]$/.test(e.code)) setWidth(['375', '768', '1280', '100%'][+e.code.slice(5) - 1]);
  else if (!mod && e.code === 'KeyJ' && hasJs) { setJs(!runJs()); show(); }
  else if (!mod && e.code === 'KeyB') setBg(BGS[(BGS.indexOf(curBg) + 1) % BGS.length]);
});

addEventListener('resize', updSize);
frame.addEventListener('transitionend', updSize);

chrome.storage.onChanged.addListener((ch, area) => {
  if (area === 'local' && ch.blockcopy_preview) { load(); toast('Превью обновлено'); }
});

setWidth(store.get('w', '100%'));
curBg = BGS.includes(store.get('bg')) ? store.get('bg') : 'light';
setBg(curBg);
setJs(runJs());
load();
