// Точность копирования: снимок блока на странице vs снимок того же блока в превью (docHtml)
// node fid.mjs <content.js> <url> <id,id,...> [width]
import { chromium } from 'playwright';
import fs from 'fs';
import { execFileSync } from 'child_process';
const [,, scriptPath, url, ids, w = '1280'] = process.argv;
const script = fs.readFileSync(scriptPath, 'utf8');
const stub = `window.chrome={runtime:{sendMessage(m,cb){cb&&cb({text:''})},lastError:null},storage:{local:{get:async()=>({}),set:async()=>{}}}};`;
const b = await chromium.launch({ executablePath: process.env.CHROME || '/usr/bin/google-chrome', args: ['--no-sandbox'] });
const vp = { width: +w, height: 900 };
const pg = await b.newPage({ viewport: vp });
await pg.goto(url); await pg.waitForLoadState('networkidle');
await pg.addScriptTag({ content: stub }); await pg.addScriptTag({ content: script });
await pg.waitForTimeout(300);
const res = [];
for (const id of ids.split(',')) {
  const doc = await pg.evaluate(async (id) => {
    const bc = window.__blockCopy; bc.state.sel = id.split('+').map((x) => document.getElementById(x));
    bc.state.out = await bc.compute(); return bc.docHtml();
  }, id);
  await pg.evaluate(() => { document.querySelector('blockcopy-ui').style.setProperty('display', 'none', 'important'); document.getElementById('blockcopy-cursor-style')?.remove(); });
  const ids = id.split('+');
  const clip = async (p) => p.evaluate((ids) => { let l = 1e9, t = 1e9, r = -1e9, b = -1e9; for (const x of ids) { const q = document.getElementById(x).getBoundingClientRect(); l = Math.min(l, q.left); t = Math.min(t, q.top); r = Math.max(r, q.right); b = Math.max(b, q.bottom); } return { x: l, y: t, width: r - l, height: b - t }; }, ids);
  await pg.screenshot({ path: `/tmp/o_${id}.png`, clip: await clip(pg) });
  await pg.evaluate(() => document.querySelector('blockcopy-ui').style.removeProperty('display'));
  const pv = await b.newPage({ viewport: vp });
  await pv.setContent(doc); await pv.waitForLoadState('networkidle'); await pv.waitForTimeout(200);
  await pv.screenshot({ path: `/tmp/p_${id}.png`, clip: await clip(pv) });
  await pv.screenshot({ path: `/tmp/pf_${id}.png` });
  fs.writeFileSync(`/tmp/doc_${id}.html`, doc);
  await pv.close();
  const r = execFileSync('python3', ['-c', `
from PIL import Image, ImageChops
a=Image.open('/tmp/o_${id}.png').convert('RGB'); b=Image.open('/tmp/p_${id}.png').convert('RGB')
if a.size!=b.size:
    print('size', a.size, b.size); b=b.resize(a.size)
d=ImageChops.difference(a,b).convert('L')
px=sum(1 for v in d.getdata() if v>24); print(round(100*px/(a.size[0]*a.size[1]),2))
`]).toString().trim();
  res.push(`${id}: diff ${r.replace(/\n/g, ' ')}%`);
}
console.log(res.join('\n'));
await b.close();
