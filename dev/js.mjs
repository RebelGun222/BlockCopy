// Тест функции «JS блока» и поиска по скриптам с загруженным расширением.
// Перед запуском: cd dev/site && python3 -m http.server 8765
// node dev/js.mjs <папка расширения>
import { chromium } from 'playwright';
const ext = process.argv[2];
const ctx = await chromium.launchPersistentContext('/tmp/bcjs' + Date.now(), {
  executablePath: process.env.CHROME || '/usr/bin/google-chrome', headless: true, viewport: { width: 1280, height: 800 },
  args: ['--no-sandbox', '--headless=new', `--disable-extensions-except=${ext}`, `--load-extension=${ext}`],
});
const ok = (n, c, x = '') => console.log((c ? 'PASS ' : 'FAIL ') + n + (x ? ' — ' + x : ''));
const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker', { timeout: 10000 });
const errs = [];
const pg = await ctx.newPage();
pg.on('pageerror', (e) => errs.push(e.message));
await pg.goto('http://localhost:8765/js.html');
const inject = () => sw.evaluate(async () => { const [t] = await chrome.tabs.query({ url: 'http://localhost:8765/*' }); await chrome.scripting.executeScript({ target: { tabId: t.id }, files: ['content.js'] }); });
await inject();
await pg.waitForTimeout(400);
const R = (fn, arg) => pg.evaluate(fn, arg);
// состояние расширения живёт в изолированном мире content script — читаем его оттуда
const X = (body) => sw.evaluate(async (body) => {
  const [t] = await chrome.tabs.query({ url: 'http://localhost:8765/*' });
  // eval в content script запрещён CSP расширения — поэтому фиксированный набор запросов
  const [r] = await chrome.scripting.executeScript({ target: { tabId: t.id }, args: [body], func: (k) => {
    const st = window.__blockCopy.state;
    return k === 'sel' ? st.sel.map((e) => e.id || e.className) : k === 'js' ? st.out.js : st.out.full;
  } });
  return r.result;
}, body);
const shadow = () => 'document.querySelector("blockcopy-ui").shadowRoot';
const items = () => R(() => [...document.querySelector('blockcopy-ui').shadowRoot.querySelectorAll('.ji')].map((x) => ({
  name: x.querySelector('b').textContent, on: !!(x.querySelector('input') || {}).checked, info: (x.querySelector('.jr') || {}).textContent || '' })));

// 1. поиск без выбора
await pg.keyboard.press('4'); await pg.waitForTimeout(700);
let list = await items();
ok('вкладка JS без выбора показывает все скрипты', list.length === 7 && list[4].name === 'inline #2', list.map((x) => x.name).join(', '));
await pg.keyboard.press('/'); await pg.waitForTimeout(100);
await pg.keyboard.type('autoplay'); await pg.waitForTimeout(400);
list = await items();
const hits = await R(() => [...document.querySelector('blockcopy-ui').shadowRoot.querySelectorAll('.jh')].map((x) => x.textContent));
ok('поиск «autoplay» находит slider.js', list.length === 1 && list[0].name === 'slider.js', JSON.stringify(list));
ok('у совпадения есть номер строки', hits.some((h) => /стр\. 5:/.test(h)), hits.join(' | '));
await pg.keyboard.press('Escape'); await pg.waitForTimeout(300);
ok('Esc в поиске очищает, панель жива', await R(() => !!document.querySelector('blockcopy-ui') && document.querySelector('blockcopy-ui').shadowRoot.querySelector('.jsq').value === ''));
await R(() => document.querySelector('blockcopy-ui').shadowRoot.querySelector('.jsq').blur());

// 2. выбор слайдера
await pg.mouse.click(40, 25); await pg.waitForTimeout(900);
const sel = await X('sel');
list = await items();
const on = list.filter((x) => x.on).map((x) => x.name);
ok('выбран #hero', sel.join() === 'hero', sel.join());
ok('связаны: inline в head, slider.js, скрипт внутри блока', ['inline #1', 'slider.js', 'inline #2'].every((n) => on.includes(n)), on.join(', '));
ok('не связаны: analytics.js, jquery, промо-скрипт', !on.includes('analytics.js') && !on.includes('jquery.min.js') && !on.includes('inline #3'), on.join(', '));
ok('причины показаны', list.find((x) => x.name === 'slider.js').info.includes('.slider'), list.find((x) => x.name === 'slider.js').info);

// 3. промо-карточка → нужна зависимость jQuery
await pg.keyboard.press('Escape'); await pg.waitForTimeout(200);
const pr = await R(() => { const r = document.querySelector('.promo-card').getBoundingClientRect(); return [r.left + 5, r.top + 5]; });
await pg.mouse.click(pr[0], pr[1]); await pg.waitForTimeout(900);
list = await items();
const on2 = list.filter((x) => x.on).map((x) => x.name);
ok('промо: init-скрипт и библиотека jQuery', on2.includes('inline #3') && on2.includes('jquery.min.js'), on2.join(', '));

// 4. снять галочку → скрипт уходит из результата
await R(() => { const i = [...document.querySelector('blockcopy-ui').shadowRoot.querySelectorAll('.ji')].find((x) => x.querySelector('b').textContent === 'jquery.min.js').querySelector('input'); i.click(); });
await pg.waitForTimeout(500);
let js = await X('js');
ok('ручное снятие галочки работает', !js.includes('jQuery v3') && js.includes("$('.promo-card')"));

// 5. «в результат»: JS попадает во «Всё», onclick сохраняется
await pg.keyboard.press('Escape'); await pg.waitForTimeout(200);
await pg.mouse.click(40, 25); await pg.waitForTimeout(700);
await R(() => document.querySelector('blockcopy-ui').shadowRoot.querySelector('.jsinc input').click());
await pg.waitForTimeout(800);
const full = await X('full');
ok('JS во «Всё»: код slider.js встроен', full.includes('function initSlider') && full.includes('/* http://localhost:8765/js/slider.js */'));
ok('onclick сохранён', full.includes(`onclick="this.textContent='клик'"`));
ok('настройка в меню синхронизирована', await R(() => document.querySelector('blockcopy-ui').shadowRoot.querySelector('.opt [data-o="scripts"]').checked));

// 6. превью выполняет JS в песочнице
await pg.keyboard.press('v'); await pg.waitForTimeout(1500);
const pv = ctx.pages().find((p) => p.url().includes('preview.html'));
pv.on('pageerror', (e) => errs.push('preview: ' + e.message));
await pv.waitForTimeout(800);
const fr = pv.frames().find((f) => f.url().includes('sandbox.html'));
const txt = fr ? await fr.evaluate(() => typeof window.initSlider + '/' + document.scripts.length) : null;
ok('превью: скрипты блока выполнились в песочнице', /^function\/[1-9]/.test(txt), String(txt));
ok('кнопка JS видна', await pv.evaluate(() => !document.getElementById('js').hidden));
await pv.click('.info'); await pv.keyboard.press('j'); await pv.waitForTimeout(1000);
const fr2 = pv.frames().find((f) => f.url().includes('sandbox.html'));
const txt2 = await fr2.evaluate(() => typeof window.initSlider + '/' + document.scripts.length + '/' + document.querySelectorAll('[onclick]').length);
ok('превью без JS (J): скриптов и обработчиков нет', txt2 === 'undefined/0/0', txt2);
await pv.click('[data-bg="dark"]'); await pv.waitForTimeout(900);
const fr3 = pv.frames().find((f) => f.url().includes('sandbox.html'));
ok('фон в песочнице', (await fr3.evaluate(() => getComputedStyle(document.documentElement).backgroundColor)) === 'rgb(26, 27, 31)');
const copied = await pv.evaluate(async () => { document.getElementById('copy').click(); await new Promise((r) => setTimeout(r, 200)); return 1; });
ok('нет ошибок JS', !errs.length, errs.join(' | '));
await ctx.close();
