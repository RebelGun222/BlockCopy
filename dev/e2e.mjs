import { chromium } from 'playwright';
import fs from 'fs';
const script = fs.readFileSync(process.argv[2], 'utf8');
const src = fs.readFileSync(new URL('./bench.mjs', import.meta.url),'utf8');
const pageFn = eval('(' + src.slice(src.indexOf('function page()'), src.indexOf('const stub')).trim() + ')');
const stub = `window.chrome={runtime:{sendMessage(m,cb){cb&&cb({text:''})},lastError:null},storage:{local:{get:async()=>({}),set:async()=>{}}}};`;
const b = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox'] });
const res = {};
for (const [name, sel] of [['p', '#s1 > p:nth-child(3)'], ['section', '#s1']]) {
  const times = [];
  for (let run = 0; run < 3; run++) {
    const pg = await b.newPage({ viewport: { width: 1280, height: 900 } });
    await pg.setContent(pageFn());
    await pg.addScriptTag({ content: stub });
    await pg.addScriptTag({ content: script });
    await pg.waitForTimeout(1200); // пользователь осматривается
    const t = await pg.evaluate(async (sel) => {
      const bc = window.__blockCopy, code = document.querySelector('blockcopy-ui').shadowRoot.querySelector('.code');
      const el = document.querySelector(sel);
      bc.state.scope = el.parentElement;
      el.scrollIntoView({ block: 'start' }); await new Promise((r) => setTimeout(r, 50));
      const r = el.getBoundingClientRect();
      const t0 = performance.now();
      el.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: r.left + 3, clientY: r.top + 3, detail: 1 }));
      // для .wrap клик даёт дочерний элемент уровня — подменяем выбор напрямую
      for (let k = 0; k < 600 && (code.hidden || !code.firstChild); k++) await new Promise((r) => requestAnimationFrame(r));
      await new Promise((r) => requestAnimationFrame(() => setTimeout(r)));
      return performance.now() - t0;
    }, sel);
    times.push(t); await pg.close();
  }
  times.sort((a, c) => a - c); res[name] = Math.round(times[1]);
}
console.log(JSON.stringify(res));
await b.close();
