// Бенчмарк BlockCopy: node bench.mjs <путь к content.js> [out.json]
// Генерирует тяжёлую страницу (много правил и элементов), выбирает блоки и меряет compute().
import { chromium } from 'playwright';
import fs from 'fs';

const script = fs.readFileSync(process.argv[2], 'utf8');
const outFile = process.argv[3];

function page() {
  let css = ':root{--c1:#123;--gap:8px}\nbody{font:14px/1.5 Arial;color:#222}\n';
  for (let i = 0; i < 4000; i++) {
    css += `.c${i}{color:#${(i * 997 % 4096).toString(16).padStart(3, '0')};padding:${i % 9}px}\n`;
    if (i % 4 === 0) css += `.wrap .c${i} > span{margin:${i % 5}px;color:var(--c1)}\n`;
    if (i % 7 === 0) css += `@media (max-width:${600 + i % 400}px){.c${i}{padding:1px;gap:var(--gap)}}\n`;
    if (i % 11 === 0) css += `.c${i}:hover{background:#eee}\n.c${i}::before{content:"";display:block}\n`;
  }
  for (let i = 0; i < 300; i++) css += `div[data-k="${i}"]{border:1px solid red}\nsection:nth-child(${i}) p{margin:0}\n`;
  css += 'p{margin:0 0 4px}\nspan{display:inline-block}\n*{box-sizing:border-box}\n';
  let html = '<div class="wrap">';
  for (let s = 0; s < 60; s++) {
    html += `<section class="c${s} sec" data-k="${s}" id="s${s}">`;
    for (let j = 0; j < 40; j++) html += `<p class="c${(s * 40 + j) % 4000}"><span class="c${(s * 31 + j) % 4000}">t${j}</span><a href="/x/${j}">l</a></p>`;
    html += '</section>';
  }
  html += '</div>';
  return `<!doctype html><html><head><style>${css}</style></head><body>${html}</body></html>`;
}

const stub = `window.chrome={runtime:{sendMessage(m,cb){cb&&cb({text:''})},lastError:null,getURL:(x)=>x},storage:{local:{get:async()=>({}),set:async()=>{}}}};`;

const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox'] });
const pg = await browser.newPage({ viewport: { width: 1280, height: 900 } });
await pg.setContent(page());
await pg.addScriptTag({ content: stub });
await pg.addScriptTag({ content: script });
const res = await pg.evaluate(async () => {
  const bc = window.__blockCopy;
  const scenarios = {
    one: () => [document.querySelector('#s3')],
    ten: () => [...document.querySelectorAll('section')].slice(0, 10),
    all: () => [document.querySelector('.wrap')],
  };
  const out = {};
  // прогрев модели
  bc.state.sel = scenarios.one();
  let t = performance.now(); await bc.compute(); out.firstMs = +(performance.now() - t).toFixed(1);
  for (const [k, f] of Object.entries(scenarios)) {
    bc.state.sel = f();
    const times = [];
    let r;
    for (let i = 0; i < 5; i++) { t = performance.now(); r = await bc.compute(); times.push(performance.now() - t); }
    times.sort((a, b) => a - b);
    out[k] = { medianMs: +times[2].toFixed(1), rules: r.nRules, els: r.nEls,
      css: r.css, html: r.html.replace(/^<!--.*?-->\n/, '') };
  }
  return out;
});
await browser.close();
const brief = Object.fromEntries(Object.entries(res).map(([k, v]) => [k, typeof v === 'object' ? { ms: v.medianMs, rules: v.rules, els: v.els, cssLen: v.css.length } : v]));
console.log(JSON.stringify(brief));
if (outFile) fs.writeFileSync(outFile, JSON.stringify(res));
