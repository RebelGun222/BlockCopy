// Смоук-тест UI: node smoke.mjs <content.js>
import { chromium } from 'playwright';
import fs from 'fs';
const script = fs.readFileSync(process.argv[2], 'utf8');
const stub = `window.__msgs=[];window.chrome={runtime:{sendMessage(m,cb){__msgs.push(m);cb&&cb({text:''})},lastError:null,getURL:(x)=>x,onMessage:{addListener(){}}},storage:{local:{get:async()=>({}),set:async(o)=>{window.__stored=o}}}};`;
const html = `<!doctype html><html><head><style>
body{margin:0;font:16px Arial} .row{display:flex;gap:10px;padding:20px} .card{width:200px;height:120px;background:#eef;border-radius:8px;padding:10px}
.card h3{margin:0;color:navy} .card:hover{background:#dde} .card::before{content:"";display:block}
@media (max-width:500px){.card{width:100%}}</style></head><body>
<div class="row"><div class="card" id="a"><h3>One</h3><p>text <b>bold</b></p></div><div class="card" id="b"><h3>Two</h3></div><div class="card" id="c"><h3>Three</h3></div></div>
</body></html>`;
const b = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox'] });
const pg = await b.newPage({ viewport: { width: 1200, height: 800 } });
const errors = [];
pg.on('pageerror', (e) => errors.push(e.message));
await pg.setContent(html);
await pg.addScriptTag({ content: stub });
await pg.addScriptTag({ content: script });
const st = () => pg.evaluate(() => document.querySelector('blockcopy-ui').shadowRoot.querySelector('.st').textContent);
const ok = (name, cond, extra = '') => console.log((cond ? 'PASS ' : 'FAIL ') + name + (extra ? ' — ' + extra : ''));

await pg.waitForTimeout(300);
await pg.mouse.move(80, 60); await pg.waitForTimeout(50);
await pg.mouse.click(80, 60); await pg.waitForTimeout(400);
let s = await st(); ok('клик выбирает блок', /1 блок/.test(s), s);
let out = await pg.evaluate(() => window.__blockCopy.state.out && window.__blockCopy.state.out.full);
ok('CSS содержит .card и @media', out && out.includes('.card') && out.includes('@media'));
ok(':hover попал в CSS', out && out.includes(':hover'));
await pg.keyboard.down('Control'); await pg.mouse.click(300, 60); await pg.keyboard.up('Control'); await pg.waitForTimeout(400);
s = await st(); ok('Ctrl+клик добавляет', /2 блока/.test(s), s);
if (process.env.EXTRA) { const r = await pg.evaluate(process.env.EXTRA); console.log('EXTRA', r); }
for (const step of (process.env.STEPS || '').split(';').filter(Boolean)) {
  const [kind, arg, expect] = step.split('|');
  if (kind === 'key') await pg.keyboard.press(arg);
  await pg.waitForTimeout(350);
  s = await st(); ok(`клавиша ${arg}`, new RegExp(expect).test(s), s);
}
await pg.keyboard.press('Escape'); await pg.waitForTimeout(200);
await pg.keyboard.press('Escape'); await pg.waitForTimeout(200);
ok('Esc×2 закрывает', !(await pg.evaluate(() => !!document.querySelector('blockcopy-ui'))));
ok('нет ошибок JS', !errors.length, errors.join(' | '));
await b.close();
