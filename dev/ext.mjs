import { chromium } from 'playwright';
const ext = process.argv[2];
const ctx = await chromium.launchPersistentContext('/tmp/bcprof' + Date.now(), {
  executablePath: '/usr/bin/google-chrome', headless: true,
  args: ['--no-sandbox', '--headless=new', `--disable-extensions-except=${ext}`, `--load-extension=${ext}`],
});
const ok = (n, c, x = '') => console.log((c ? 'PASS ' : 'FAIL ') + n + (x ? ' — ' + x : ''));
let sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker', { timeout: 10000 });
const errs = [];
const pg = await ctx.newPage();
pg.on('pageerror', (e) => errs.push(e.message));
await pg.goto('http://localhost:8765/');
await sw.evaluate(async () => { const [t] = await chrome.tabs.query({ url: 'http://localhost:8765/*' }); await chrome.scripting.executeScript({ target: { tabId: t.id }, files: ['content.js'] }); });
await pg.waitForTimeout(500);
ok('панель появилась', await pg.evaluate(() => !!document.querySelector('blockcopy-ui')));
await pg.mouse.move(60, 60); await pg.mouse.click(60, 60); await pg.waitForTimeout(400);
const st = await pg.evaluate(() => document.querySelector('blockcopy-ui').shadowRoot.querySelector('.st').textContent);
ok('выбор работает в расширении', /1 блок/.test(st), st);
await pg.keyboard.press('v'); await pg.waitForTimeout(1200);
let pages = ctx.pages().filter((p) => p.url().includes('preview.html'));
ok('V открывает превью', pages.length === 1);
const pv = pages[0];
pv.on('pageerror', (e) => errs.push('preview: ' + e.message));
await pv.waitForTimeout(400);
const sbx = async (p) => { const f = p.frames().find((x) => x.url().includes('sandbox.html')); return f ? f.evaluate(() => document.documentElement.outerHTML) : ''; };
const fr = await sbx(pv);
ok('превью содержит блок', fr.includes('One') && fr.includes('.card'));
ok('инфо со ссылкой на источник', await pv.evaluate(() => /КБ · localhost/.test(document.getElementById('info').textContent)), await pv.evaluate(() => document.getElementById('info').textContent));
await pv.click('[data-w="375"]'); ok('ширина 375', await pv.evaluate(() => document.getElementById('f').style.width) === '375px');
await pv.click('[data-bg="dark"]'); ok('тёмный фон', await pv.evaluate(() => document.getElementById('stage').classList.contains('dark')));
// второй блок → V снова: новая вкладка не должна открыться, превью обновится
await pg.bringToFront();
await pg.keyboard.press('ArrowRight'); await pg.waitForTimeout(400);
await pg.keyboard.press('v'); await pg.waitForTimeout(1200);
pages = ctx.pages().filter((p) => p.url().includes('preview.html'));
ok('повторное превью — та же вкладка', pages.length === 1, String(pages.length));
await pages[0].waitForTimeout(500);
const fr2 = await sbx(pages[0]);
ok('превью обновилось', fr2.includes('Two') && !fr2.includes('One'));
ok('настройки превью запомнились', await pages[0].evaluate(() => document.getElementById('f').style.width) === '375px');
// повторный запуск = выключение
await sw.evaluate(async () => { const [t] = await chrome.tabs.query({ url: 'http://localhost:8765/*' }); await chrome.scripting.executeScript({ target: { tabId: t.id }, files: ['content.js'] }); });
await pg.waitForTimeout(300);
ok('повторный клик выключает', !(await pg.evaluate(() => !!document.querySelector('blockcopy-ui'))));
ok('нет ошибок JS', !errs.length, errs.join(' | '));
await ctx.close();
