/* BlockCopy — content script
 * Внедряется по клику на иконку. Повторный запуск = выключение.
 * Состоит из: 1) выбор элементов  2) сбор CSS по каскаду  3) плавающая панель.
 */
(() => {
  if (window.__blockCopy) { window.__blockCopy.destroy(); return; }

  // ───────────────────────── константы ─────────────────────────
  const CURSOR_ID = 'blockcopy-cursor-style';
  const WRAP_CLASS = 'bc-wrap';
  const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'LINK', 'META', 'NOSCRIPT', 'TEMPLATE', 'HEAD', 'TITLE', 'BASE']);
  const URL_ATTRS = new Set(['src', 'href', 'poster', 'action', 'xlink:href', 'data-src', 'data-bg', 'background']);
  const INHERITED = ['color-scheme', 'color', 'font-family', 'font-size', 'font-weight', 'font-style', 'line-height', 'letter-spacing',
    'word-spacing', 'text-align', 'text-transform', 'text-indent', 'white-space', 'direction',
    '-webkit-font-smoothing', 'text-rendering', 'font-feature-settings'];
  const BORING = new Set(['normal', 'start', 'none', 'auto', '0px', 'ltr', 'visible']);
  const DEFAULT_OPTS = { states: true, pseudo: true, responsive: true, inherit: true, ancestors: true, assets: true, minify: false, wrap: false, scripts: false, jsLinks: false, page: true };
  const UI_ONLY_OPTS = new Set(['wrap']); // не требуют пересчёта
  const PSEUDO_EL_RE = /::([\w-]+)(?:\([^)]*\))?|:(before|after|first-line|first-letter)(?![\w-])/gi;
  const DYN_RE = /:(?:hover|active|focus-visible|focus-within|focus|visited|target|any-link|link)(?![\w-])/gi;
  const FRAG = document.createDocumentFragment();
  const has = (n) => typeof window[n] !== 'undefined';

  const state = {
    paused: false, sel: [], anchor: null, hover: null, scope: null, rootScope: null, drag: null, swallow: false,
    tab: 'all', out: null, opts: { ...DEFAULT_OPTS }, hist: [], fut: [], help: false, jsPick: new Map(), jsq: '', jsBusy: false,
    ui: { x: null, y: 16, w: 460, h: 420, min: false },
  };

  // ───────────────────────── утилиты DOM ─────────────────────────
  const $ = (s, r) => r.querySelector(s);
  const rectOf = (el) => el.getBoundingClientRect();
  const area = (el) => { const r = rectOf(el); return r.width * r.height; };
  const isBoxless = (el) => !el.getClientRects().length;
  const isEditable = (t) => t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));

  function visibleKids(el) {
    const out = [];
    for (const k of el.children) {
      if (SKIP_TAGS.has(k.tagName) || k === host) continue;
      if (k.getClientRects().length || getComputedStyle(k).display === 'contents') out.push(k);
    }
    return out;
  }

  // «Прозрачные» обёртки (единственный потомок почти того же размера) пропускаем при погружении
  function collapse(el) {
    for (let n = 0; n < 60; n++) {
      const k = visibleKids(el);
      if (k.length !== 1) break;
      const a = area(el), b = area(k[0]);
      if (!a || b / a < 0.9) break;
      el = k[0];
    }
    return el;
  }
  // корневой уровень кэшируется в state.rootScope, чтобы draw() не пересчитывал его каждый кадр
  const rootScope = () => (state.rootScope = collapse(document.body));

  // Элемент текущего уровня под курсором
  function targetAt(x, y, deep) {
    const el = document.elementFromPoint(x, y);
    if (!el || el === host || el === document.documentElement || el === document.body) return null;
    if (deep) return el;
    let s = state.scope;
    while (s && !s.contains(el)) s = s.parentElement;
    if (!s) s = document.body;
    if (el === s) return s === document.body ? null : s;
    let c = el;
    while (c.parentElement && c.parentElement !== s) c = c.parentElement;
    while (c !== el && isBoxless(c)) { let n = el; while (n.parentElement !== c) n = n.parentElement; c = n; }
    return c;
  }

  function labelOf(el) {
    let s = el.localName;
    if (el.id) s += '#' + el.id;
    const cls = [...el.classList].slice(0, 2);
    if (cls.length) s += '.' + cls.join('.');
    return s.length > 48 ? s.slice(0, 47) + '…' : s;
  }

  const docOrder = (a, b) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1);

  // O(n log n): после сортировки вложенный элемент идёт сразу за своим предком
  function getRoots() {
    const s = state.sel.filter((e) => e.isConnected).sort(docOrder), out = [];
    for (const e of s) { const last = out[out.length - 1]; if (!last || !last.contains(e)) out.push(e); }
    return out;
  }

  // ───────────────────────── строки CSS ─────────────────────────
  function splitTop(s, sep) {
    const out = []; let depth = 0, q = '', start = 0;
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (q) { if (ch === '\\') i++; else if (ch === q) q = ''; continue; }
      if (ch === '"' || ch === "'") q = ch;
      else if (ch === '(' || ch === '[') depth++;
      else if (ch === ')' || ch === ']') depth--;
      else if (ch === sep && !depth) { out.push(s.slice(start, i)); start = i + 1; }
    }
    out.push(s.slice(start));
    return out.map((x) => x.trim()).filter(Boolean);
  }

  function skipIdent(s, i) { while (i < s.length && /[\w\-\u00a0-\uffff\\]/.test(s[i])) i += s[i] === '\\' ? 2 : 1; return i; }
  function skipBlock(s, i, open, close) {
    let d = 0;
    for (; i < s.length; i++) { if (s[i] === open) d++; else if (s[i] === close && --d === 0) return i + 1; }
    return s.length;
  }

  // Специфичность → число a*1e8 + b*1e4 + c
  function spec(sel) {
    let a = 0, b = 0, c = 0, i = 0;
    const n = sel.length;
    const addMax = (arg) => { let m = 0; for (const p of splitTop(arg, ',')) m = Math.max(m, spec(p)); a += Math.floor(m / 1e8); b += Math.floor((m % 1e8) / 1e4); c += m % 1e4; };
    while (i < n) {
      const ch = sel[i];
      if (ch === '\\') { i += 2; continue; }
      if (ch === '#') { a++; i = skipIdent(sel, i + 1); continue; }
      if (ch === '.') { b++; i = skipIdent(sel, i + 1); continue; }
      if (ch === '[') { b++; i = skipBlock(sel, i, '[', ']'); continue; }
      if (ch === ':') {
        const pe = sel[i + 1] === ':'; i += pe ? 2 : 1;
        const st = i; i = skipIdent(sel, i);
        const name = sel.slice(st, i).toLowerCase();
        let arg = null;
        if (sel[i] === '(') { const e = skipBlock(sel, i, '(', ')'); arg = sel.slice(i + 1, e - 1); i = e; }
        if (pe || /^(before|after|first-line|first-letter)$/.test(name)) { c++; continue; }
        if (name === 'where') continue;
        if (/^(is|not|has|matches|-webkit-any|any)$/.test(name) && arg != null) { addMax(arg); continue; }
        b++;
        if (/^nth-(last-)?child$/.test(name) && arg && / of /i.test(arg)) addMax(arg.split(/ of /i)[1]);
        continue;
      }
      if (ch === '*') { i++; continue; }
      if (/[a-zA-Z_\u00a0-\uffff]/.test(ch)) { c++; i = skipIdent(sel, i); continue; }
      i++;
    }
    return a * 1e8 + b * 1e4 + c;
  }

  // Быстрый фильтр: классы/id/тег самого правого составного селектора
  function reqOf(sel) {
    if (sel.includes('\\')) return null;
    let depth = 0, cut = 0;
    for (let i = 0; i < sel.length; i++) {
      const ch = sel[i];
      if (ch === '(' || ch === '[') depth++;
      else if (ch === ')' || ch === ']') depth--;
      else if (!depth && (ch === ' ' || ch === '>' || ch === '+' || ch === '~')) cut = i + 1;
    }
    const strip = (x) => { let prev; do { prev = x; x = x.replace(/\([^()]*\)/g, ''); } while (x !== prev); return x.replace(/\[[^\]]*\]/g, ''); };
    const c = strip(sel.slice(cut));
    const cls = [...c.matchAll(/\.([\w-]+)/g)].map((m) => m[1]);
    const id = (c.match(/#([\w-]+)/) || [])[1] || null;
    const tag = (c.match(/^([a-zA-Z][\w-]*)/) || [])[1];
    // левая часть: каждый токен должен найтись у предков/соседей области (см. contextTokens)
    const anc = [];
    const left = cut ? strip(sel.slice(0, cut)) : '';
    if (left && !left.includes('|')) {
      for (const comp of left.split(/[\s>+~]+/)) {
        if (!comp) continue;
        const t = comp.match(/^([a-zA-Z][\w-]*)/);
        if (t) anc.push(t[1].toLowerCase());
        for (const x of comp.matchAll(/([.#])([\w-]+)/g)) anc.push(x[1] + x[2]);
      }
    }
    if (!cls.length && !id && !tag && !anc.length) return null;
    return { cls, id, tag: tag ? tag.toLowerCase() : null, anc };
  }
  const reqOk = (q, R, S) => (!q.tag || R.tags.has(q.tag)) && (!q.id || R.ids.has(q.id)) && q.cls.every((c) => R.cls.has(c))
    && q.anc.every((t) => S.has(t));

  // Разбор селектора кэшируется: одни и те же селекторы повторяются в разных @media и при пересборке модели
  const partCache = new Map();
  function parsePart(text) {
    let p = partCache.get(text);
    if (p === undefined) { p = parsePartRaw(text); if (partCache.size > 50000) partCache.clear(); partCache.set(text, p); }
    return p;
  }
  function parsePartRaw(text) {
    let pseudo = '';
    let t = text.replace(PSEUDO_EL_RE, (m, a, b) => { pseudo = pseudo || (a || b).toLowerCase(); return ''; });
    let dyn = false;
    t = t.replace(DYN_RE, () => { dyn = true; return ':is(*)'; }).trim();
    if (!t || /[>+~,]$/.test(t)) t += '*';
    try { FRAG.querySelector(t); } catch { return null; }
    return { text, test: t, pseudo, dyn, spec: spec(text), req: reqOf(t) };
  }

  function absUrl(u, base) { try { return new URL(u, base).href; } catch { return u; } }
  function absCss(text, base) {
    if (!text) return text;
    if (text.includes('image-set(')) {
      // image-set("a.png" 1x, "a@2x.png" 2x) — адреса могут быть строками без url()
      text = text.replace(/((?:-webkit-)?image-set\()([^()]*(?:\([^()]*\)[^()]*)*)\)/g, (m, head, args) =>
        head + args.replace(/(^|,)(\s*)(['"])([^'"]+)\3/g, (x, c, sp, q, u) => (/^(data:|#|https?:|blob:)/i.test(u) ? x : `${c}${sp}"${absUrl(u, base)}"`)) + ')');
    }
    if (!text.includes('url(')) return text;
    return text.replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/g, (m, q, u) =>
      /^(data:|#|https?:|blob:)/i.test(u) ? m : `url("${absUrl(u, base)}")`);
  }

  function splitDecls(text) { return splitTop(text, ';'); }

  function fmtRule(sel, body, depth, min) {
    const d = Array.isArray(body) ? body : splitDecls(body);
    if (min) return `${sel}{${d.join(';')}}`;
    const p = '  '.repeat(depth);
    return `${p}${sel} {\n${d.map((x) => p + '  ' + x + ';').join('\n')}\n${p}}`;
  }
  const innerOf = (t) => t.slice(t.indexOf('{') + 1, t.lastIndexOf('}'));
  const headOf = (r) => r.cssText.slice(0, r.cssText.indexOf('{')).trim();
  const famNorm = (f) => (f || '').trim().replace(/^['"]|['"]$/g, '').toLowerCase();

  // ───────────────────────── модель стилей (кэш) ─────────────────────────
  let model = null, modelP = null;
  const fetchCache = new Map();

  function bgFetch(url) {
    if (!fetchCache.has(url)) {
      fetchCache.set(url, new Promise((res) => {
        try { chrome.runtime.sendMessage({ t: 'fetch', url }, (r) => { void chrome.runtime.lastError; res((r && r.text) || ''); }); }
        catch { res(''); }
      }));
    }
    return fetchCache.get(url);
  }

  function sheetList() {
    const a = [...document.styleSheets].filter((s) => !(s.ownerNode && s.ownerNode.id === CURSOR_ID));
    try { a.push(...(document.adoptedStyleSheets || [])); } catch { /* */ }
    return a;
  }
  function sigOf(list) {
    let n = 0;
    for (const s of list) { try { n += s.cssRules.length; } catch { n += 1; } }
    return `${list.length}|${n}|${state.opts.responsive}`;
  }

  function ensureModel() {
    const list = sheetList();
    const sig = sigOf(list);
    if (model && model.sig === sig) return Promise.resolve(model);
    if (modelP && modelP.sig === sig) return modelP.p;
    const p = buildModel(list, sig).then((m) => { model = m; return m; });
    modelP = { sig, p };
    return p;
  }

  async function buildModel(list, sig) {
    const m = { sig, entries: [], fonts: [], keyframes: new Map(), varBase: new Map(), failed: 0 };
    const responsive = state.opts.responsive;
    let ord = 0;

    const mediaCtx = (ctx, text, header) => {
      text = (text || '').trim();
      if (!text || text === 'all') return ctx;
      if (/\b(print|speech)\b/i.test(text) && !/\b(screen|all)\b/i.test(text)) return null;
      const act = matchMedia(text).matches;
      if (!act && !responsive) return null;
      return { ...ctx, wrappers: [...ctx.wrappers, header || '@media ' + text], conds: responsive ? [...ctx.conds, 'm:' + text] : ctx.conds };
    };

    const addStyle = (r, ctx) => {
      const parts = splitTop(r.selectorText || '', ',').map(parsePart).filter(Boolean);
      if (!parts.length) return;
      const st = r.style, decls = [];
      for (let i = 0; i < st.length; i++) {
        const p = st[i], v = st.getPropertyValue(p);
        decls.push([p, v, st.getPropertyPriority(p) === 'important']);
        if (p.startsWith('--') && v.includes('url(')) m.varBase.set(p, ctx.base); // относительный url() в переменной — от файла CSS
      }
      const nested = !!(r.cssRules && r.cssRules.length);
      if (!decls.length && !nested) return;
      m.entries.push({ parts, decls, nested, rule: r, order: ++ord, ctx });
    };

    async function walk(rules, ctx) {
      for (const r of rules) {
        try {
          if (r instanceof CSSStyleRule) addStyle(r, ctx);
          else if (r instanceof CSSMediaRule) { const c = mediaCtx(ctx, r.media.mediaText, headOf(r)); if (c) await walk(r.cssRules, c); }
          else if (r instanceof CSSSupportsRule) {
            let ok = true; try { ok = CSS.supports(r.conditionText); } catch { /* */ }
            if (ok) await walk(r.cssRules, { ...ctx, wrappers: [...ctx.wrappers, headOf(r)] });
          }
          else if (r instanceof CSSImportRule) {
            const c = mediaCtx(ctx, r.media.mediaText);
            if (c) await sheet(r.styleSheet, c, r.href ? absUrl(r.href, ctx.base) : null);
          }
          else if (r instanceof CSSFontFaceRule) m.fonts.push({ fam: famNorm(r.style.getPropertyValue('font-family')), text: absCss(r.cssText, ctx.base) });
          else if (r instanceof CSSKeyframesRule) m.keyframes.set(r.name, absCss(r.cssText, ctx.base));
          else if (has('CSSContainerRule') && r instanceof CSSContainerRule) await walk(r.cssRules, { ...ctx, wrappers: [...ctx.wrappers, headOf(r)], conds: [...ctx.conds, 'c:' + headOf(r)] });
          else if (has('CSSLayerBlockRule') && r instanceof CSSLayerBlockRule) await walk(r.cssRules, { ...ctx, wrappers: [...ctx.wrappers, headOf(r)], layered: true });
        } catch { /* одно битое правило не должно ронять всё */ }
      }
    }

    async function fromText(text, base, ctx) {
      const imports = [];
      text = text.replace(/@import\s+(?:url\(\s*)?['"]?([^'")\s;]+)['"]?\s*\)?\s*([^;]*);/g, (x, u, media) => { imports.push([absUrl(u, base), media.trim()]); return ''; });
      for (const [u, media] of imports) {
        const c = mediaCtx(ctx, media); if (!c) continue;
        const t = await bgFetch(u); if (t) await fromText(t, u, c); else m.failed++;
      }
      const cs = new CSSStyleSheet();
      try { cs.replaceSync(text); } catch { m.failed++; return; }
      await walk(cs.cssRules, { ...ctx, base });
    }

    async function sheet(s, ctx, hrefHint) {
      if (!s) { if (hrefHint) { const t = await bgFetch(hrefHint); if (t) await fromText(t, hrefHint, ctx); else m.failed++; } return; }
      if (s.disabled) return;
      let rules = null;
      try { rules = s.cssRules; } catch { /* кросс-домен */ }
      const base = s.href || hrefHint || document.baseURI;
      if (!rules) {
        if (!s.href) return;
        const t = await bgFetch(s.href);
        if (t) await fromText(t, s.href, ctx); else m.failed++;
        return;
      }
      await walk(rules, { ...ctx, base });
    }

    const ctx0 = { wrappers: [], conds: [], layered: false, base: document.baseURI };
    for (const s of list) {
      let ctx = ctx0;
      try { if (s.media && s.media.mediaText) ctx = mediaCtx(ctx0, s.media.mediaText); } catch { /* */ }
      if (ctx) await sheet(s, ctx);
    }
    return m;
  }

  // ───────────────────────── сбор результата ─────────────────────────
  const dummy = document.createElement('div');

  function bodyOf(e, keep) {
    if (keep.size >= e.decls.length) return e.rule.style.cssText;
    dummy.style.cssText = '';
    for (const [p, v, imp] of e.decls) {
      if (!keep.has(p)) continue;
      if (v === '') return e.rule.style.cssText; // шортхенд с var() — отдаём правило целиком
      dummy.style.setProperty(p, v, imp ? 'important' : '');
    }
    return dummy.style.cssText;
  }

  function cmp(a, b) {
    if (a.imp !== b.imp) return b.imp - a.imp;
    if (a.inl !== b.inl) return b.inl - a.inl;
    const la = a.imp ? a.lay : 1 - a.lay, lb = b.imp ? b.lay : 1 - b.lay;
    if (la !== lb) return lb - la;
    if (a.spec !== b.spec) return b.spec - a.spec;
    return b.ord - a.ord;
  }
  const subset = (a, b) => a.every((x) => b.includes(x));

  function matchIn(roots, sel) {
    const out = [];
    try { for (const r of roots) { if (r.matches(sel)) out.push(r); for (const x of r.querySelectorAll(sel)) out.push(x); } }
    catch { return []; }
    return out;
  }

  // Токены (.класс, #id, тег), которые могут встретиться в левой части селектора:
  // элементы области, их предки и соседи предков/корней (для + и ~)
  function contextTokens(roots, R) {
    const S = new Set();
    for (const c of R.cls) S.add('.' + c);
    for (const i of R.ids) S.add('#' + i);
    for (const t of R.tags) S.add(t);
    const addEl = (el) => { S.add(el.localName.toLowerCase()); if (el.id) S.add('#' + el.id); for (const c of el.classList) S.add('.' + c); };
    const seen = new Set();
    for (const r of roots) {
      for (let a = r; a && !seen.has(a); a = a.parentElement) {
        seen.add(a); addEl(a);
        for (let s = a.previousElementSibling; s; s = s.previousElementSibling) addEl(s);
      }
    }
    return S;
  }

  function cssOut(items, min) {
    const out = [], stack = [];
    const ind = (n) => (min ? '' : '  '.repeat(n));
    for (const it of items) {
      let k = 0;
      while (k < stack.length && k < it.wr.length && stack[k] === it.wr[k]) k++;
      while (stack.length > k) { stack.pop(); out.push(ind(stack.length) + '}'); }
      while (stack.length < it.wr.length) { const w = it.wr[stack.length]; out.push(ind(stack.length) + w + (min ? '{' : ' {')); stack.push(w); }
      if (it.raw) out.push(min ? it.raw : it.raw.replace(/^/gm, ind(stack.length)));
      else out.push(fmtRule(it.sel, it.body, stack.length, min));
    }
    while (stack.length) { stack.pop(); out.push(ind(stack.length) + '}'); }
    return out.join(min ? '' : '\n');
  }

  function absSrcset(v) {
    return v.split(',').map((p) => { const [u, ...rest] = p.trim().split(/\s+/); return [absUrl(u, document.baseURI), ...rest].join(' '); }).join(', ');
  }

  function cleanNode(n, o) {
    for (const at of [...n.attributes]) {
      const nm = at.name.toLowerCase(), v = at.value;
      if (nm.startsWith('on')) { if (!state.opts.scripts) n.removeAttribute(at.name); }
      else if (URL_ATTRS.has(nm) && v) {
        if (/^javascript:/i.test(v)) { if (!state.opts.scripts) n.setAttribute(at.name, '#'); }
        else if (!/^(data:|#|mailto:|tel:|blob:)/i.test(v)) n.setAttribute(at.name, absUrl(v, document.baseURI));
      }
      else if ((nm === 'srcset' || nm === 'data-srcset' || nm === 'imagesrcset') && v) n.setAttribute(at.name, absSrcset(v));
      else if (nm === 'style' && v.includes('url(')) n.setAttribute('style', absCss(v, document.baseURI));
    }
    if (o && n.localName === 'img' && o.currentSrc) {
      const s = o.getAttribute('src');
      if (!s || /^data:/i.test(s)) n.setAttribute('src', o.currentSrc);
    }
  }

  function cleanClone(orig) {
    const c = orig.cloneNode(true);
    const os = [orig, ...orig.querySelectorAll('*')], cs = [c, ...c.querySelectorAll('*')];
    for (let i = 0; i < cs.length; i++) {
      if (cs[i].localName === 'script') { cs[i].remove(); continue; }
      cleanNode(cs[i], os[i]);
    }
    return c;
  }

  function buildHtml(roots, items) {
    const refCls = new Set(), refIds = new Set();
    if (state.opts.ancestors) {
      for (const it of items) {
        const s = it.sel || it.raw || '';
        for (const x of s.matchAll(/\.(-?[_a-zA-Z][\w-]*)/g)) refCls.add(x[1]);
        for (const x of s.matchAll(/#(-?[_a-zA-Z][\w-]*)/g)) refIds.add(x[1]);
      }
    }
    const keepAnc = (a) => (a.id && refIds.has(a.id)) || [...a.classList].some((c) => refCls.has(c));
    const shells = new Map(), top = [];
    for (const r of roots) {
      const chain = [];
      if (state.opts.ancestors) {
        for (let a = r.parentElement; a && a !== document.body && a !== document.documentElement; a = a.parentElement) if (keepAnc(a)) chain.unshift(a);
      }
      let parent = null;
      for (const a of chain) {
        let s = shells.get(a);
        if (!s) {
          s = a.cloneNode(false); s.removeAttribute('style'); cleanNode(s, null);
          shells.set(a, s); parent ? parent.appendChild(s) : top.push(s);
        }
        parent = s;
      }
      const c = cleanClone(r);
      parent ? parent.appendChild(c) : top.push(c);
    }
    buildHtml.shells = shells;
    return top.map((n) => n.outerHTML).join('\n');
  }

  // getComputedStyle отдаёт line-height в px даже для множителя (1.5 → 24px). Множитель наследуется
  // как множитель, px — как px, поэтому проверяем пробным элементом с другим размером шрифта.
  function lineHeightOf(parent, px) {
    const probe = document.createElement('bc-probe');
    probe.style.cssText = 'all:initial;display:block;position:absolute;visibility:hidden;font-size:100px;line-height:inherit';
    try {
      parent.appendChild(probe);
      const pv = parseFloat(getComputedStyle(probe).lineHeight), fs = parseFloat(getComputedStyle(parent).fontSize);
      if (pv && fs && Math.abs(pv - parseFloat(px)) > 0.5) return String(+(pv / 100).toFixed(3)); // масштабируется → множитель
      return px;
    } catch { return px; } finally { probe.remove(); }
  }

  // атрибуты html/body, от которых зависят селекторы (тема, язык, data-*)
  function pageAttrs() {
    const pick = (el, withStyle) => (el ? [...el.attributes]
      .filter((a) => /^(class|id|dir|lang)$|^data-/.test(a.name) || (withStyle && a.name === 'style' && a.value.includes('--')))
      .filter((a) => a.value !== '' || a.name.startsWith('data-'))
      .map((a) => `${a.name}="${a.value.replace(/&/g, '&amp;').replace(/"/g, '&quot;')}"`).join(' ') : '');
    return { html: pick(document.documentElement, true), body: pick(document.body, false) };
  }

  // для превью/файла: ширина, которую блок занимал на странице, и фон ближайшего предка
  function frameOf(roots, page) {
    let l = Infinity, r = -Infinity;
    for (const x of roots) { const b = rectOf(x); if (b.width) { l = Math.min(l, b.left); r = Math.max(r, b.right); } }
    const w = r > l ? Math.round(r - l) : 0;
    let bg = '';
    for (let a = roots[0].parentElement; a; a = a.parentElement) {
      if (page && (a === document.body || a === document.documentElement)) break; // их фон придёт правилами
      const cs = getComputedStyle(a), c = cs.backgroundColor;
      if (c && !/^(transparent|rgba\(0, 0, 0, 0\))$/.test(c)) { bg = c; break; }
    }
    // раскладка родителя (grid/flex): в превью блок стоит в такой же сетке — растяжение, колонки, отступы
    let layout = '';
    const par = roots[0].parentElement;
    const shelled = buildHtml.shells && buildHtml.shells.has(par);
    if (par && par !== document.body && !shelled && roots.every((x) => x.parentElement === par)) {
      const cs = getComputedStyle(par), d = cs.display;
      const h = +Math.max(...roots.map((x) => rectOf(x).height)).toFixed(2);
      const gap = `column-gap:${cs.columnGap};row-gap:${cs.rowGap};`;
      if (/grid/.test(d)) {
        const tracks = cs.gridTemplateColumns.split(/\s+/).filter((x) => /px$/.test(x)).length || 1;
        const n = Math.max(1, Math.min(tracks, roots.length));
        layout = `display:grid;grid-template-columns:repeat(${n},minmax(0,1fr));grid-auto-rows:minmax(${h}px,auto);${gap}align-items:${cs.alignItems};justify-items:${cs.justifyItems};`;
      } else if (/flex/.test(d)) {
        const row = !/column/.test(cs.flexDirection);
        layout = `display:flex;flex-direction:${cs.flexDirection};flex-wrap:${cs.flexWrap};${gap}align-items:${cs.alignItems};justify-content:${cs.justifyContent};${row ? `min-height:${h}px;` : ''}`;
      }
    }
    return { w, bg, layout };
  }

  async function compute() {
    const roots = getRoots();
    if (!roots.length) return null;
    const m = await ensureModel();
    const o = state.opts;

    // элементы области
    const els = [], idx = new Map(), R = { cls: new Set(), ids: new Set(), tags: new Set() };
    for (const r of roots) {
      for (const el of [r, ...r.querySelectorAll('*')]) {
        idx.set(el, els.length); els.push(el);
        R.tags.add(el.localName.toLowerCase());
        if (el.id) R.ids.add(el.id);
        for (const c of el.classList) R.cls.add(c);
      }
    }
    const nBlock = els.length;
    // html и body участвуют в каскаде как «контекст страницы»: rem, фон, box-sizing, :root-переменные
    const ctxEls = o.page ? [document.documentElement, document.body].filter((x) => x && !idx.has(x)) : [];
    for (const el of ctxEls) {
      idx.set(el, els.length); els.push(el);
      R.tags.add(el.localName); if (el.id) R.ids.add(el.id);
      for (const c of el.classList) R.cls.add(c);
    }
    const S = contextTokens(roots, R);

    // кандидаты каскада: ключ = элемент|псевдоэлемент|свойство
    const cand = new Map(), stSel = new Map(), dySel = new Map(), kept = new Map();
    const push = (k, c) => { const a = cand.get(k); a ? a.push(c) : cand.set(k, [c]); };
    const addTo = (map, e, v) => { let s = map.get(e); if (!s) map.set(e, (s = new Set())); s.add(v); };

    for (const e of m.entries) {
      let hits = null;
      for (const p of e.parts) {
        if (p.dyn && !o.states) continue;
        if (p.pseudo && !o.pseudo) continue;
        if (p.req && !reqOk(p.req, R, S)) continue;
        const found = matchIn(roots, p.test);
        for (const ce of ctxEls) { try { if (ce.matches(p.test)) found.push(ce); } catch { /* */ } }
        if (!found.length) continue;
        if (p.dyn || e.nested) { addTo(dySel, e, p.text); continue; } // состояния — целиком
        addTo(stSel, e, p.text);
        hits = hits || new Map();
        for (const el of found) {
          const k = idx.get(el) + '|' + p.pseudo;
          const prev = hits.get(k);
          if (prev === undefined || p.spec > prev) hits.set(k, p.spec);
        }
      }
      if (hits) {
        const lay = e.ctx.layered ? 1 : 0;
        for (const [k, sp] of hits) for (const d of e.decls) push(k + '|' + d[0], { e, p: d[0], imp: d[2] ? 1 : 0, inl: 0, lay, spec: sp, ord: e.order, conds: e.ctx.conds });
      }
    }
    els.forEach((el, i) => {
      const s = el.style; if (!s || !s.length) return;
      for (let j = 0; j < s.length; j++) push(i + '||' + s[j], { e: null, imp: s.getPropertyPriority(s[j]) ? 1 : 0, inl: 1, lay: 0, spec: 0, ord: 0, conds: [] });
    });

    // объявление нужно, если его не перебивает более сильное, действующее при тех же (или более общих) условиях
    for (const list of cand.values()) {
      if (list.length > 1) list.sort(cmp);
      for (let i = 0; i < list.length; i++) {
        const d = list[i];
        if (d.inl) continue;
        let beaten = false;
        for (let j = 0; j < i; j++) if (subset(list[j].conds, d.conds)) { beaten = true; break; }
        if (!beaten) addTo(kept, d.e, d.p);
      }
    }

    const items = [];
    for (const e of m.entries) {
      const ss = stSel.get(e), ks = kept.get(e);
      if (ss && ks && ks.size) items.push({ wr: e.ctx.wrappers, sel: [...ss].join(', '), body: absCss(bodyOf(e, ks), e.ctx.base) });
      const ds = dySel.get(e);
      if (ds) {
        if (e.nested) items.push({ wr: e.ctx.wrappers, raw: absCss(e.rule.cssText, e.ctx.base) });
        else items.push({ wr: e.ctx.wrappers, sel: [...ds].join(', '), body: absCss(e.rule.style.cssText, e.ctx.base) });
      }
    }

    const rulesCss = cssOut(items, o.minify);
    const body = buildHtml(roots, items);

    // наследуемое от родителя + CSS-переменные
    const wrap = [];
    if (o.inherit && roots[0].parentElement) {
      const cs = getComputedStyle(roots[0].parentElement);
      for (const p of INHERITED) {
        let v = cs.getPropertyValue(p).trim();
        if (p === 'line-height' && v && v !== 'normal') v = lineHeightOf(roots[0].parentElement, v);
        if (v && !BORING.has(v)) wrap.push(`${p}: ${v}`);
      }
    }

    // шрифты и анимации, которые реально используются
    const fonts = [], kfs = [];
    if (o.assets) {
      const hay = (rulesCss + wrap.join(';') + body).toLowerCase();
      for (const f of m.fonts) if (f.fam && hay.includes(f.fam)) fonts.push(f.text);
      const animText = rulesCss + body;
      for (const [name, text] of m.keyframes) {
        const re = new RegExp(`animation[\\w-]*\\s*:[^;}]*(?<![\\w-])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`);
        if (re.test(animText)) kfs.push(text);
      }
    }
    const allText = rulesCss + body + fonts.join('') + kfs.join('');
    const rootCs = getComputedStyle(roots[0]);
    for (const n of new Set([...allText.matchAll(/var\(\s*(--[\w-]+)/g)].map((x) => x[1]))) {
      let v = rootCs.getPropertyValue(n).trim();
      if (v && v.includes('url(')) v = absCss(v, m.varBase.get(n) || document.baseURI);
      if (v) wrap.push(`${n}: ${v}`);
    }

    const parts = [];
    if (fonts.length) parts.push(fonts.map((t) => fmtRule('@font-face', innerOf(t), 0, o.minify)).join(o.minify ? '' : '\n'));
    if (wrap.length) parts.push(fmtRule('.' + WRAP_CLASS, wrap, 0, o.minify));
    if (rulesCss) parts.push(rulesCss);
    if (kfs.length) parts.push(kfs.join('\n'));
    const css = parts.join(o.minify ? '' : '\n\n');

    const stamp = new Date().toLocaleString('ru-RU');
    const pa = pageAttrs(), need = [pa.html && `<html ${pa.html}>`, pa.body && `<body ${pa.body}>`].filter(Boolean).join(' ');
    const comment = `<!-- BlockCopy · ${location.href.replace(/--/g, '%2D%2D')} · ${stamp}${need ? ' · блок рассчитан на ' + need.replace(/--/g, '%2D%2D') : ''} -->`;
    const html = comment + '\n' + (wrap.length ? `<div class="${WRAP_CLASS}">\n${body}\n</div>` : body);
    // JS: считается, если он нужен в результате или открыта вкладка JS
    let js = '', jsRel = null, jsPicked = [];
    if (o.scripts || state.tab === 'js') {
      const jm = await ensureScripts();
      jsRel = relatedScripts(jm, els.slice(0, nBlock), roots, body);
      jsPicked = jm.list.filter((x) => (state.jsPick.has(x.key) ? state.jsPick.get(x.key) : jsRel.has(x)));
      js = buildJs(jm, jsPicked, o.jsLinks);
    }
    const full = `${html}\n<style>\n${css}\n</style>` + (o.scripts && js ? '\n' + js : '');
    return { html, css, js, jsRel, jsPicked, full, frame: frameOf(roots, o.page), pageCtx: pageAttrs(), nEls: nBlock, nRules: items.length + fonts.length + kfs.length, failed: m.failed };
  }

  // ───────────────────────── скрипты: поиск JS, связанного с блоком ─────────────────────────
  // Какой JS «влияет» на блок, точно определить нельзя (обработчики, навешанные через addEventListener,
  // не видны расширению). Поэтому эвристика: строковые литералы каждого скрипта разбираются на
  // .классы, #id, data-атрибуты и теги и сравниваются с тем, что есть в выбранных элементах.
  const JS_TYPE_RE = /^(?:(?:text|application)\/(?:x-)?(?:java|ecma)script|module)?$/i;
  const JS_EMBED_MAX = 1024 * 1024;       // больше — оставляем внешней ссылкой
  const JS_FETCH_MAX = 6 * 1024 * 1024;   // больше — даже не анализируем
  const GENERIC_CLS = new Set(('active open opened show shown hide hidden visible is-active is-open selected current disabled ' +
    'container wrapper wrap inner row col item items list title text btn button icon link image img content header footer ' +
    'main section block left right top bottom small large big first last clearfix fade in out on off').split(' '));
  const LIBS = [
    { name: 'jQuery', is: /jquery/i, head: /jQuery (?:JavaScript Library )?v\d/, uses: /\bjQuery\b|\$\(\s*['"`]|\$\.(?:ajax|fn|each|extend|get|post)\b/ },
    { name: 'Swiper', is: /swiper/i, head: /Swiper \d/, uses: /new\s+Swiper\b|\bswiper(?:-container|-wrapper|-slide)\b/ },
    { name: 'Slick', is: /slick/i, head: /slick/i, uses: /\.slick\s*\(/ },
    { name: 'Owl Carousel', is: /owl\.carousel/i, head: /Owl Carousel/i, uses: /owlCarousel\s*\(/ },
    { name: 'Splide', is: /splide/i, head: /Splide/, uses: /new\s+Splide\b/ },
    { name: 'GSAP', is: /gsap|tweenmax/i, head: /GSAP|GreenSock/, uses: /\bgsap\.|\bScrollTrigger\b|\bTweenMax\b/ },
    { name: 'Bootstrap', is: /bootstrap/i, head: /Bootstrap v\d/, uses: /\bbootstrap\.|data-bs-|data-toggle=/ },
    { name: 'Fancybox', is: /fancybox/i, head: /fancybox/i, uses: /\bFancybox\b|\.fancybox\s*\(|data-fancybox/ },
    { name: 'AOS', is: /(?:^|[/._-])aos(?:[._-]|$)/i, head: /\bAOS\b/, uses: /\bAOS\.init\b|data-aos/ },
    { name: 'Alpine.js', is: /alpine/i, head: /Alpine/, uses: /\bx-data\b|\bAlpine\./ },
    { name: 'Lottie', is: /lottie/i, head: /lottie/i, uses: /\blottie\.|<lottie-player/ },
  ];

  let jsModel = null, jsModelP = null;

  function jsSig() {
    let s = '';
    for (const el of document.scripts) s += (el.src || el.text.length) + '|';
    return document.scripts.length + ':' + s.length + ':' + s.slice(-200);
  }

  function ensureScripts() {
    const sig = jsSig();
    if (jsModel && jsModel.sig === sig) return Promise.resolve(jsModel);
    if (jsModelP && jsModelP.sig === sig) return jsModelP.p;
    const p = buildScripts(sig).then((m) => { jsModel = m; return m; });
    jsModelP = { sig, p };
    return p;
  }

  async function buildScripts(sig) {
    const list = [], importmaps = [];
    let n = 0;
    for (const el of document.scripts) {
      const type = (el.getAttribute('type') || '').trim();
      if (/^importmap$/i.test(type)) { importmaps.push(el.textContent); continue; }
      if (!JS_TYPE_RE.test(type)) continue;
      const url = el.src ? absUrl(el.getAttribute('src'), document.baseURI) : null;
      if (!url) n++; // нумеруем только inline-скрипты
      list.push({
        key: url ? 'u:' + url : 'i:' + n, el, url, n, module: /^module$/i.test(type),
        name: url ? fileName(url) : `inline #${n}`,
        where: url ? hostOf(url) : (el.closest('head') ? '<head>' : '<body>'),
        text: url ? '' : el.textContent, loaded: !url, tok: null,
      });
    }
    await Promise.all(list.filter((s) => s.url).map(async (s) => {
      const t = await bgFetch(s.url);
      s.loaded = !!t;
      s.text = t.length > JS_FETCH_MAX ? '' : t;
      s.huge = t.length > JS_FETCH_MAX;
      s.size = t.length;
    }));
    for (const s of list) {
      if (s.size == null) s.size = s.text.length;
      s.tok = scanJs(s.text);
      s.lib = LIBS.find((l) => (s.url && l.is.test(fileName(s.url))) || l.head.test(s.text.slice(0, 400))) || null;
    }
    return { sig, list, importmaps };
  }

  function fileName(u) {
    try { const x = new URL(u); return decodeURIComponent(x.pathname.split('/').filter(Boolean).pop() || x.hostname); } catch { return u; }
  }
  function hostOf(u) { try { const h = new URL(u).hostname; return h === location.hostname ? 'этот сайт' : h; } catch { return ''; } }

  // Строковые литералы → токены. Регулярка с ограничением длины устойчива к «сбоям» на регэксп-литералах.
  const STR_RE = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:[^"\\\n]|\\.){0,3000}"|'(?:[^'\\\n]|\\.){0,3000}'|`(?:[^`\\]|\\[\s\S]){0,8000}`/g;
  function scanJs(code) {
    const T = { cls: new Set(), ids: new Set(), words: new Set(), data: new Set(), tags: new Set() };
    if (!code) return T;
    STR_RE.lastIndex = 0;
    let m;
    while ((m = STR_RE.exec(code))) {
      const q = m[0][0];
      if (q === '/') continue;
      const s = m[0].slice(1, -1);
      if (!s || s.length > 3000) continue;
      if (s.length < 200 && /^[\w\s-]+$/.test(s)) for (const w of s.split(/\s+/)) if (w) T.words.add(w);
      if (/[.#]/.test(s)) for (const x of s.matchAll(/([.#])(-?[A-Za-z_][\w-]*)/g)) (x[1] === '.' ? T.cls : T.ids).add(x[2]);
      if (s.includes('data-')) for (const x of s.matchAll(/data-([\w-]+)/g)) T.data.add(x[1].toLowerCase());
      if (s.includes('-')) for (const x of s.matchAll(/(?:^|[\s>+~,(<])([a-z][a-z0-9]*-[\w-]*)/g)) T.tags.add(x[1]);
    }
    for (const x of code.matchAll(/\.dataset\.([A-Za-z_$][\w$]*)/g)) T.data.add(x[1].replace(/[A-Z]/g, (c) => '-' + c.toLowerCase()));
    return T;
  }

  // Токены выбранных элементов
  function blockTokens(els) {
    const B = { ids: new Set(), cls: new Set(), data: new Set(), tags: new Set() };
    for (const el of els) {
      if (el.id) B.ids.add(el.id);
      for (const c of el.classList) B.cls.add(c);
      for (const a of el.attributes) if (a.name.startsWith('data-')) B.data.add(a.name.slice(5));
      if (el.localName.includes('-')) B.tags.add(el.localName);
    }
    return B;
  }

  function scoreScript(s, B, roots, freq) {
    const T = s.tok, why = [];
    let score = 0;
    const hit = (w, label) => { score += w; why.push([w, label]); };
    if (roots.some((r) => r.contains(s.el))) hit(100, 'внутри блока');
    for (const id of B.ids) {
      if (T.ids.has(id)) hit(6, '#' + id);
      else if (id.length >= 4 && T.words.has(id)) hit(3, '#' + id);
    }
    for (const c of B.cls) {
      if (GENERIC_CLS.has(c) || c.length < 3) continue;
      const f = freq(c), w = f > 50 ? 0.5 : f > 10 ? 1 : 2;
      if (T.cls.has(c)) hit(3 * w, '.' + c);
      else if (T.words.has(c)) hit(w, '.' + c);
    }
    for (const d of B.data) if (T.data.has(d)) hit(3, 'data-' + d);
    for (const t of B.tags) if (T.tags.has(t) || T.words.has(t)) hit(4, '<' + t + '>');
    why.sort((a, b) => b[0] - a[0]);
    return { score, why: why.map((x) => x[1]) };
  }

  // Связанные скрипты + библиотеки, от которых они зависят
  function relatedScripts(jm, els, roots, bodyHtml) {
    const B = blockTokens(els);
    const fc = new Map();
    const freq = (c) => { let v = fc.get(c); if (v == null) { v = document.getElementsByClassName(c).length; fc.set(c, v); } return v; };
    const res = new Map();
    for (const s of jm.list) {
      const r = scoreScript(s, B, roots, freq);
      if (r.score >= 3) res.set(s, { auto: true, score: r.score, why: r.why });
    }
    const hay = [...res.keys()].map((s) => s.text).join('\n') + '\n' + bodyHtml;
    for (const s of jm.list) {
      if (!s.lib || res.has(s)) continue;
      if (s.lib.uses.test(hay)) res.set(s, { auto: true, score: 2, why: ['библиотека ' + s.lib.name + ' — нужна связанным скриптам'] });
    }
    return res;
  }

  function relImports(code, base) {
    return code.replace(/(\bimport\s*(?:[\w$*{},\s]+from\s*)?|\bexport\s*[\w$*{},\s]+from\s*|\bimport\s*\(\s*)(['"])(\.{1,2}\/[^'"]+|\/[^/'"][^'"]*)\2/g,
      (m, pre, q, u) => pre + q + absUrl(u, base) + q);
  }

  function scriptTag(s, linkOnly) {
    const type = s.module ? ' type="module"' : '';
    if (s.url && (linkOnly || !s.loaded || s.huge || s.size > JS_EMBED_MAX)) {
      const why = !s.loaded ? 'не удалось скачать' : s.huge || s.size > JS_EMBED_MAX ? `файл ${kb(s.size)} — оставлен ссылкой` : '';
      return `<script${type} src="${s.url}"></script>${why ? ` <!-- ${why} -->` : ''}`;
    }
    let code = s.text;
    if (s.module) code = relImports(code, s.url || document.baseURI);
    code = code.replace(/<\/(script)/gi, '<\\/$1');
    const head = s.url ? `/* ${s.url} */` : `/* ${s.name} со страницы */`;
    return `<script${type}>\n${head}\n${code}\n</script>`;
  }

  function buildJs(jm, picked, linkOnly) {
    const out = [];
    if (!picked.length) return '';
    out.push(`<!-- BlockCopy · JS (${picked.length}) — подобран по совпадению селекторов, проверьте вручную -->`);
    if (picked.some((s) => s.module) && jm.importmaps.length) out.push(...jm.importmaps.map((t) => `<script type="importmap">\n${t}\n</script>`));
    for (const s of picked) out.push(scriptTag(s, linkOnly));
    return out.join('\n');
  }

  // Поиск по всем скриптам страницы
  function searchScripts(jm, q) {
    const ql = q.toLowerCase(), res = [];
    for (const s of jm.list) {
      const inName = (s.url || s.name).toLowerCase().includes(ql);
      const t = s.text, tl = t.toLowerCase();
      const hits = [];
      let count = 0;
      for (let i = tl.indexOf(ql); i >= 0 && count < 999; i = tl.indexOf(ql, i + ql.length)) {
        count++;
        if (hits.length < 5) hits.push(i);
      }
      if (!count && !inName) continue;
      res.push({ s, count, inName, hits: hits.map((i) => snippetAt(t, i, ql.length)) });
    }
    res.sort((a, b) => b.inName - a.inName || b.count - a.count);
    return res;
  }
  function snippetAt(t, i, len) {
    let line = 1;
    for (let j = t.indexOf('\n'); j >= 0 && j < i; j = t.indexOf('\n', j + 1)) line++;
    const ls = t.lastIndexOf('\n', i - 1) + 1;
    const col = i - ls + 1;
    const from = Math.max(ls, i - 60), to = Math.min(t.length, i + len + 60);
    let le = t.indexOf('\n', i); if (le < 0) le = t.length;
    return { line, col, pre: (from > ls ? '…' : '') + t.slice(from, i), mid: t.slice(i, i + len), post: t.slice(i + len, Math.min(to, le)) + (to < le ? '…' : '') };
  }

  // ───────────────────────── интерфейс ─────────────────────────
  const ICON = {
    pause: '<svg viewBox="0 0 16 16" fill="currentColor"><rect x="4" y="3" width="3" height="10" rx="1"/><rect x="9" y="3" width="3" height="10" rx="1"/></svg>',
    play: '<svg viewBox="0 0 16 16" fill="currentColor"><path d="M5 3.5v9a.5.5 0 0 0 .77.42l7-4.5a.5.5 0 0 0 0-.84l-7-4.5A.5.5 0 0 0 5 3.5z"/></svg>',
    gear: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><circle cx="8" cy="8" r="2.2"/><path d="M8 1.8v1.6M8 12.6v1.6M14.2 8h-1.6M3.4 8H1.8M12.4 3.6l-1.1 1.1M4.7 11.3l-1.1 1.1M12.4 12.4l-1.1-1.1M4.7 4.7 3.6 3.6"/></svg>',
    min: '<svg viewBox="0 0 16 16" stroke="currentColor" stroke-width="1.6"><path d="M4 8h8"/></svg>',
    undo: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M5.5 4 2.5 7l3 3"/><path d="M2.5 7h7a4 4 0 0 1 0 8H7"/></svg>',
    help: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><circle cx="8" cy="8" r="6.2"/><path d="M6.3 6.2a1.8 1.8 0 1 1 2.4 1.7c-.5.2-.7.6-.7 1.1v.4"/><circle cx="8" cy="11.6" r=".5" fill="currentColor"/></svg>',
    close: '<svg viewBox="0 0 16 16" stroke="currentColor" stroke-width="1.6"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7"/></svg>',
  };

  const UI_CSS = `
  :host{all:initial}
  *{box-sizing:border-box}
  .box{position:fixed;pointer-events:none;display:none;border-radius:2px;z-index:1}
  .hov{outline:1px dashed #f5a524;outline-offset:-1px;background:rgba(245,165,36,.07)}
  .sel{outline:2px solid #4f8cff;outline-offset:-2px;background:rgba(79,140,255,.10)}
  .scp{outline:1px dashed rgba(150,150,165,.85);outline-offset:-1px}
  .mq{border:1px solid #4f8cff;background:rgba(79,140,255,.12)}
  .lbl{position:fixed;display:none;pointer-events:none;z-index:1;font:500 11px/18px ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;color:#e6e7ea;background:#1b1c20;padding:0 6px;border-radius:4px;white-space:nowrap;box-shadow:0 2px 8px rgba(0,0,0,.25)}
  .lbl b{color:#f5a524;font-weight:500}.lbl s{color:#8b8f99;text-decoration:none;margin-left:6px}
  .panel{position:fixed;z-index:2;display:flex;flex-direction:column;background:#16171b;color:#d9dbe1;border:1px solid #2b2d34;border-radius:10px;box-shadow:0 14px 36px rgba(0,0,0,.38);font:12px/1.4 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;overflow:hidden;resize:both;min-width:330px;min-height:170px;max-width:96vw;max-height:94vh}
  .panel.min{resize:none;min-height:0;height:auto!important}
  .panel.min .bd{display:none}
  .hd{display:flex;align-items:center;gap:8px;height:36px;padding:0 6px 0 12px;cursor:grab;user-select:none;border-bottom:1px solid #24262c;flex:none}
  .panel.min .hd{border-bottom:0}
  .hd:active{cursor:grabbing}
  .dot{width:8px;height:8px;border-radius:50%;background:#4f8cff;box-shadow:0 0 0 3px rgba(79,140,255,.18);flex:none}
  .paused .dot{background:#6b6f7a;box-shadow:none}
  .busy .dot{animation:pl .7s infinite alternate}@keyframes pl{to{opacity:.25}}
  .ttl{font-weight:600;color:#fff}
  .st{color:#8b8f99;font-size:11px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .sp{flex:1}
  button{all:unset;cursor:pointer;box-sizing:border-box}
  .ib{width:26px;height:26px;display:grid;place-items:center;border-radius:6px;color:#9a9ea8;flex:none}
  .ib:hover{background:#24262c;color:#fff}.ib.on{color:#4f8cff}.ib.dis{opacity:.3;pointer-events:none}
  .ib svg{width:15px;height:15px}
  .bd{display:flex;flex-direction:column;min-height:0;flex:1}
  .cr{display:flex;align-items:center;gap:1px;padding:5px 10px;font:11px/18px ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;color:#5c606b;white-space:nowrap;overflow:hidden;border-bottom:1px solid #24262c;flex:none}
  .cr button{padding:0 4px;border-radius:4px;color:#9a9ea8;overflow:hidden;text-overflow:ellipsis;max-width:180px}
  .cr button:hover{background:#24262c;color:#fff}.cr .cur{color:#4f8cff}
  .bar{display:flex;align-items:center;gap:6px;padding:6px 8px;flex:none}
  .tabs{display:flex;background:#1e1f24;border-radius:7px;padding:2px}
  .tabs button{padding:3px 9px;border-radius:5px;color:#9a9ea8;font-size:11.5px}
  .tabs button.on{background:#2e3037;color:#fff}
  .btn{padding:4px 10px;border-radius:6px;color:#c9ccd3;font-size:11.5px;background:#1e1f24}
  .btn:hover{background:#2a2c33;color:#fff}
  .btn.pri{background:#4f8cff;color:#fff}.btn.pri:hover{background:#6a9eff}
  .btn.dis{opacity:.35;pointer-events:none}
  .opt{display:grid;grid-template-columns:1fr 1fr;gap:5px 14px;padding:8px 12px;border-top:1px solid #24262c;background:#131418;flex:none}
  .opt[hidden]{display:none}
  .opt label{display:flex;align-items:center;gap:6px;cursor:pointer;color:#b7bac2;font-size:11.5px;user-select:none}
  .opt input{accent-color:#4f8cff;margin:0}
  .code{flex:1;margin:0;overflow:auto;padding:10px 12px;font:11.5px/1.55 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;color:#c9ccd3;white-space:pre;tab-size:2;user-select:text;background:#111215;border-top:1px solid #24262c}
  .code[hidden],.emp[hidden]{display:none}
  .code i{font-style:normal}
  .code .t{color:#7aa2ff}.code .a{color:#c8a2ff}.code .v{color:#9ad18b}.code .p{color:#5c606b}.code .s{color:#f5a524}.code .pr{color:#7fd4e6}.code .k{color:#ff7a90}.code .c{color:#5c606b}
  .code::-webkit-scrollbar{width:10px;height:10px}.code::-webkit-scrollbar-thumb{background:#2b2d34;border-radius:5px;border:2px solid #111215}.code::-webkit-scrollbar-corner{background:#111215}
  .emp{flex:1;display:flex;flex-direction:column;justify-content:center;gap:7px;padding:16px 18px;color:#8b8f99;background:#111215;border-top:1px solid #24262c;font-size:12px}
  .emp div{display:flex;gap:8px;align-items:baseline}
  .emp kbd{font:11px/16px ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;background:#24262c;color:#d9dbe1;border-radius:4px;padding:0 5px;white-space:nowrap}
  .warn{padding:4px 12px;font-size:11px;color:#f5a524;background:#1d1a12;flex:none}
  .warn[hidden]{display:none}
  .code.wrap{white-space:pre-wrap;word-break:break-all}
  .toast{position:absolute;left:50%;bottom:12px;transform:translate(-50%,8px);opacity:0;pointer-events:none;background:#2e3037;color:#fff;padding:6px 12px;border-radius:7px;font-size:11.5px;box-shadow:0 6px 18px rgba(0,0,0,.35);transition:opacity .15s,transform .15s;white-space:nowrap;max-width:90%;overflow:hidden;text-overflow:ellipsis}
  .toast.on{opacity:1;transform:translate(-50%,0)}.toast.err{background:#e5484d}
  .emp h4{margin:0 0 4px;color:#d9dbe1;font-size:12px;font-weight:600}
  .jsv{flex:1;display:flex;flex-direction:column;min-height:0;background:#111215;border-top:1px solid #24262c}
  .jsv[hidden]{display:none}
  .jsbar{display:flex;gap:8px;align-items:center;padding:7px 10px;border-bottom:1px solid #24262c;flex:none}
  .jsq{all:unset;flex:1;min-width:0;padding:5px 9px;border-radius:6px;background:#1e1f24;color:#fff;font-size:12px}
  .jsq:focus{box-shadow:0 0 0 1px #4f8cff}
  .jsq::placeholder{color:#6b6f7a}
  .jsinc{display:flex;gap:5px;align-items:center;color:#9a9ea8;font-size:11.5px;cursor:pointer;white-space:nowrap;user-select:none}
  .jsinc input{accent-color:#4f8cff;margin:0}
  .jsl{flex:1;overflow:auto;padding:4px 0}
  .jsl::-webkit-scrollbar{width:10px}.jsl::-webkit-scrollbar-thumb{background:#2b2d34;border-radius:5px;border:2px solid #111215}
  .jmsg{padding:14px 14px;color:#8b8f99}
  .jsec{padding:8px 12px 3px;color:#6b6f7a;font-size:10.5px;text-transform:uppercase;letter-spacing:.04em}
  .ji{display:flex;gap:8px;align-items:flex-start;padding:6px 10px 6px 12px;border-left:2px solid transparent}
  .ji:hover{background:#16171b}.ji.on{border-left-color:#4f8cff}
  .ji.off .jm{opacity:.6}
  .ji>input{accent-color:#4f8cff;margin:2px 0 0;flex:none}
  .jm{flex:1;min-width:0}
  .jt{display:flex;gap:8px;align-items:baseline;min-width:0}
  .jt b{color:#e6e7ea;font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .jt s{color:#6b6f7a;text-decoration:none;font-size:11px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .jr{color:#8b8f99;font-size:11px;margin-top:1px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .jr em{font-style:normal;color:#9ad18b}
  .jh{font:11px/1.5 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;color:#9a9ea8;white-space:pre;overflow:hidden;text-overflow:ellipsis;margin-top:2px}
  .jh u{color:#5c606b;text-decoration:none;margin-right:6px}
  .jh mark{background:rgba(245,165,36,.25);color:#f5c46a;border-radius:2px}
  .ja{display:flex;gap:2px;flex:none;opacity:.55}.ji:hover .ja{opacity:1}
  .ja button{padding:1px 6px;border-radius:5px;color:#9a9ea8;font-size:11px;line-height:18px}
  .ja button:hover{background:#2a2c33;color:#fff}
  `;

  const OPTS_LABELS = [
    ['states', ':hover, :focus и др.', 'Добавлять правила состояний: наведение, фокус, активная ссылка'],
    ['pseudo', '::before / ::after', 'Добавлять псевдоэлементы, которые подходят к выбранным элементам'],
    ['responsive', 'Все @media (адаптив)', 'Включать медиа-запросы для всех ширин экрана, а не только для текущей'],
    ['inherit', 'Наследуемое от родителя', 'Перенести на обёртку шрифт, цвет, межстрочный интервал родителя'],
    ['ancestors', 'Родители для селекторов', 'Добавлять пустые оболочки предков, если правило вида .page .card их требует'],
    ['assets', '@font-face, @keyframes', 'Подтягивать используемые шрифты и анимации'],
    ['page', 'Стили html/body страницы', 'Правила для html, body и :root: размер rem, фон страницы, box-sizing, переменные, тема. Выключите, если вставляете блок в свой сайт'],
    ['minify', 'Сжатый CSS', 'Без отступов и переносов — меньше размер'],
    ['wrap', 'Перенос строк', 'Переносить длинные строки в окне кода (на результат не влияет)'],
    ['scripts', 'JS блока в результат', 'Добавлять связанные скрипты (вкладка JS) во «Всё», «Сохранить» и «Превью»; inline-обработчики onclick и т.п. сохраняются'],
    ['jsLinks', 'Внешний JS — ссылкой', 'Подключать файлы скриптов через <script src> вместо встраивания их кода'],
  ];

  const host = document.createElement('blockcopy-ui');
  host.style.cssText = 'all:initial!important;position:fixed!important;top:0!important;left:0!important;width:0!important;height:0!important;z-index:2147483647!important;display:block!important;';
  const root = host.attachShadow({ mode: 'open' });
  root.innerHTML = `<style>${UI_CSS}</style>
  <div class="box scp"></div><div class="box hov"></div><div class="box mq"></div><div class="lbl"></div>
  <div class="panel">
    <div class="hd">
      <span class="dot"></span><span class="ttl">BlockCopy</span><span class="st"></span><span class="sp"></span>
      <button class="ib" data-a="undo" title="Отменить выбор (Ctrl+Z)">${ICON.undo}</button>
      <button class="ib" data-a="pause" title="Пауза — работа со страницей (P)">${ICON.pause}</button>
      <button class="ib" data-a="help" title="Горячие клавиши (H или ?)">${ICON.help}</button>
      <button class="ib" data-a="opts" title="Настройки">${ICON.gear}</button>
      <button class="ib" data-a="min" title="Свернуть (двойной клик по шапке)">${ICON.min}</button>
      <button class="ib" data-a="close" title="Закрыть">${ICON.close}</button>
    </div>
    <div class="bd">
      <div class="cr"></div>
      <div class="bar">
        <div class="tabs"><button data-tab="all" class="on" title="HTML + CSS (1)">Всё</button><button data-tab="html" title="Только HTML (2)">HTML</button><button data-tab="css" title="Только CSS (3)">CSS</button><button data-tab="js" title="Связанные скрипты и поиск по JS страницы (4)">JS</button></div>
        <span class="sp"></span>
        <button class="btn" data-a="preview" title="Открыть результат во вкладке превью (V)">Превью</button>
        <button class="btn" data-a="save" title="Скачать готовый .html (S)">Сохранить</button>
        <button class="btn pri" data-a="copy" title="Копировать активную вкладку (Ctrl+C)">Копировать</button>
      </div>
      <div class="opt" hidden>${OPTS_LABELS.map(([k, l, t]) => `<label title="${t}"><input type="checkbox" data-o="${k}">${l}</label>`).join('')}</div>
      <div class="warn" hidden></div>
      <div class="emp">
        <h4>Как выбирать</h4>
        <div><kbd>Клик</kbd> выбрать блок · <kbd>Ctrl + клик</kbd> добавить/убрать</div>
        <div><kbd>Shift + клик</kbd> диапазон соседей · <kbd>тянуть ЛКМ</kbd> рамкой</div>
        <div><kbd>Двойной клик</kbd> войти внутрь · <kbd>Esc</kbd> уровень выше</div>
        <div><kbd>Alt</kbd> самый глубокий элемент под курсором</div>
        <div><kbd>↑</kbd><kbd>↓</kbd> родитель / потомок · <kbd>←</kbd><kbd>→</kbd> соседний блок</div>
        <div><kbd>Ctrl+Z</kbd> отменить · <kbd>Ctrl+Shift+Z</kbd> вернуть</div>
        <h4>Результат</h4>
        <div><kbd>Ctrl+C</kbd> копировать · <kbd>S</kbd> сохранить · <kbd>V</kbd> превью</div>
        <div><kbd>1</kbd>–<kbd>4</kbd> вкладки (4 — JS: связанные скрипты и поиск) · <kbd>/</kbd> поиск по JS</div>
        <div><kbd>P</kbd> пауза · <kbd>H</kbd> эта справка</div>
      </div>
      <pre class="code" hidden></pre>
      <div class="jsv" hidden>
        <div class="jsbar">
          <input class="jsq" type="search" placeholder="Найти в скриптах: функция, текст, имя файла…" spellcheck="false">
          <label class="jsinc" title="Добавлять отмеченные скрипты во «Всё», «Сохранить» и «Превью»"><input type="checkbox" data-o="scripts">в результат</label>
        </div>
        <div class="jsl"></div>
      </div>
      <div class="toast"></div>
    </div>
  </div>`;
  document.documentElement.appendChild(host);

  const panel = $('.panel', root), hd = $('.hd', root), stat = $('.st', root), cr = $('.cr', root);
  const code = $('.code', root), emp = $('.emp', root), optBox = $('.opt', root), warn = $('.warn', root);
  const hovBox = $('.hov', root), scpBox = $('.scp', root), mqBox = $('.mq', root), lbl = $('.lbl', root);
  const selBoxes = [];
  const jsv = $('.jsv', root), jsq = $('.jsq', root), jsl = $('.jsl', root);

  // не пускаем события панели в страницу (пузырьковая фаза)
  for (const t of ['mousedown', 'mouseup', 'click', 'dblclick', 'pointerdown', 'pointerup', 'keydown', 'keyup', 'wheel', 'contextmenu']) {
    host.addEventListener(t, (e) => e.stopPropagation());
  }

  // ───────────────────────── отрисовка оверлея ─────────────────────────
  let raf = 0, lastLbl = '';
  const sched = () => { if (!raf) raf = requestAnimationFrame(draw); };

  function showBox(b, r) {
    if (!r || (!r.width && !r.height)) { b.style.display = 'none'; return; }
    b.style.cssText = `display:block;left:${r.left}px;top:${r.top}px;width:${r.width}px;height:${r.height}px`;
  }

  function draw() {
    raf = 0;
    const live = !state.paused;
    if (pendingMove) {
      const pm = pendingMove; pendingMove = null;
      if (live && !state.drag) state.hover = targetAt(pm.x, pm.y, pm.alt);
    }
    const sc = state.scope;
    showBox(scpBox, live && sc && sc !== state.rootScope && sc.isConnected ? rectOf(sc) : null);
    const s = state.sel.filter((e) => e.isConnected).slice(0, 600);
    while (selBoxes.length < s.length) { const b = document.createElement('div'); b.className = 'box sel'; root.insertBefore(b, panel); selBoxes.push(b); }
    selBoxes.forEach((b, i) => showBox(b, i < s.length ? rectOf(s[i]) : null));
    const d = state.drag;
    const h = live && !(d && d.moved) && state.hover && state.hover.isConnected ? state.hover : null;
    const hr = h ? rectOf(h) : null;
    showBox(hovBox, hr);
    if (hr) {
      const lt = `<b>${esc(labelOf(h))}</b><s>${Math.round(hr.width)}×${Math.round(hr.height)}</s>`;
      if (lt !== lastLbl) { lbl.innerHTML = lt; lastLbl = lt; }
      lbl.style.display = 'block';
      const ly = hr.top > 22 ? hr.top - 21 : Math.min(hr.bottom + 3, innerHeight - 20);
      lbl.style.left = Math.max(2, Math.min(hr.left, innerWidth - lbl.offsetWidth - 4)) + 'px';
      lbl.style.top = ly + 'px';
    } else lbl.style.display = 'none';
    if (d && d.moved) showBox(mqBox, { left: Math.min(d.x, d.cx), top: Math.min(d.y, d.cy), width: Math.abs(d.cx - d.x), height: Math.abs(d.cy - d.y) });
    else mqBox.style.display = 'none';
  }

  // ───────────────────────── выделение ─────────────────────────
  const sameSel = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
  function setSel(list, noHist) {
    const next = [...new Set(list.filter(Boolean))];
    if (sameSel(next, state.sel)) return;
    if (!noHist) { state.hist.push(state.sel); if (state.hist.length > 100) state.hist.shift(); state.fut = []; state.jsPick.clear(); }
    state.sel = next; changed();
  }
  function toggleSel(el) { const i = state.sel.indexOf(el); setSel(i >= 0 ? state.sel.filter((x) => x !== el) : [...state.sel, el]); }
  function undo(redo) {
    const from = redo ? state.fut : state.hist, to = redo ? state.hist : state.fut;
    while (from.length) {
      const prev = from.pop().filter((e) => e.isConnected);
      if (sameSel(prev, state.sel)) continue;
      to.push(state.sel);
      setSel(prev, true);
      if (prev[0]) { fixScope(prev[0]); reveal(prev[0]); }
      toast(redo ? 'Выбор возвращён' : 'Выбор отменён');
      return;
    }
    toast(redo ? 'Нечего возвращать' : 'Нечего отменять');
  }
  // прокрутить к блоку, если он вне экрана
  function reveal(el) {
    const r = rectOf(el);
    if (r.bottom < 0 || r.top > innerHeight || r.right < 0 || r.left > innerWidth) el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }
  function siblingOf(x, dir) {
    for (let s = dir < 0 ? x.previousElementSibling : x.nextElementSibling; s; s = dir < 0 ? s.previousElementSibling : s.nextElementSibling) {
      if (SKIP_TAGS.has(s.tagName) || s === host) continue;
      if (s.getClientRects().length || getComputedStyle(s).display === 'contents') return s;
    }
    return x;
  }
  function moveSel(fn) {
    const next = state.sel.map(fn);
    setSel(next);
    if (state.sel[0]) { fixScope(state.sel[0]); reveal(state.sel[0]); state.anchor = state.sel[state.sel.length - 1]; }
  }
  function rangeSel(el) {
    const a = state.anchor;
    if (a && a.isConnected && a.parentElement && a.parentElement === el.parentElement) {
      const kids = [...el.parentElement.children];
      const [i, j] = [kids.indexOf(a), kids.indexOf(el)].sort((x, y) => x - y);
      setSel([...state.sel, ...kids.slice(i, j + 1).filter((k) => !SKIP_TAGS.has(k.tagName))]);
    } else setSel([...state.sel, el]);
  }

  function marqueeSelect(d) {
    const m = { l: Math.min(d.x, d.cx), r: Math.max(d.x, d.cx), t: Math.min(d.y, d.cy), b: Math.max(d.y, d.cy) };
    const inside = (rc) => rc.left >= m.l - 1 && rc.right <= m.r + 1 && rc.top >= m.t - 1 && rc.bottom <= m.b + 1;
    const inter = (rc) => rc.left < m.r && rc.right > m.l && rc.top < m.b && rc.bottom > m.t;
    const res = [], q = visibleKids(document.body);
    for (let i = 0; i < q.length && i < 10000; i++) {
      const el = q[i], rc = rectOf(el);
      if (!rc.width && !rc.height) { if (isBoxless(el)) q.push(...visibleKids(el)); continue; }
      if (inside(rc)) res.push(el);
      else if (inter(rc)) q.push(...visibleKids(el));
    }
    setSel(d.add ? [...state.sel, ...res] : res);
    if (res.length) fixScope(res[0]);
  }

  function fixScope(el) {
    const sc = state.scope;
    if (!sc || !sc.isConnected || !sc.contains(el) || sc === el) {
      const p = el.parentElement;
      state.scope = !p || p === document.body || p === document.documentElement ? rootScope() : p;
      renderCrumbs();
    }
  }

  function setScope(el) {
    state.scope = !el || el === document.body || el === document.documentElement ? rootScope() : el;
    renderCrumbs(); sched();
  }

  function scopeUp() {
    const rs = rootScope(), x = state.scope;
    if (!x || x === rs || !x.isConnected) return false;
    let p = x.parentElement;
    while (p && p !== document.body && collapse(p) === x) p = p.parentElement;
    setScope(!p || p === document.body ? rs : collapse(p));
    return true;
  }

  // ───────────────────────── события страницы ─────────────────────────
  const ours = (e) => e.target === host;
  const block = (e) => { e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation(); };

  // mousemove приходит чаще кадра — elementFromPoint считаем максимум раз за кадр (в draw)
  let pendingMove = null;
  function onMove(e) {
    if (state.paused) return;
    const d = state.drag;
    if (d) {
      if (!d.moved && Math.hypot(e.clientX - d.x, e.clientY - d.y) > 5) d.moved = true;
      if (d.moved) { d.cx = e.clientX; d.cy = e.clientY; sched(); return; }
    }
    if (ours(e)) { pendingMove = null; if (state.hover) { state.hover = null; sched(); } return; }
    pendingMove = { x: e.clientX, y: e.clientY, alt: e.altKey };
    sched();
  }
  function onDown(e) {
    if (state.paused || ours(e) || e.button !== 0) return;
    block(e);
    state.drag = { x: e.clientX, y: e.clientY, cx: e.clientX, cy: e.clientY, moved: false, add: e.ctrlKey || e.metaKey || e.shiftKey };
  }
  function onUp(e) {
    const d = state.drag;
    if (!d) return;
    state.drag = null;
    if (!ours(e)) block(e);
    if (d.moved) { state.swallow = true; setTimeout(() => (state.swallow = false), 0); marqueeSelect(d); }
    sched();
  }
  function onClick(e) {
    if (state.paused || ours(e)) return;
    block(e);
    if (state.swallow) { state.swallow = false; return; }
    if (e.detail > 1) return;
    const t = targetAt(e.clientX, e.clientY, e.altKey);
    const add = e.ctrlKey || e.metaKey;
    if (!t) { if (!add && !e.shiftKey) setSel([]); return; }
    if (add) toggleSel(t);
    else if (e.shiftKey) rangeSel(t);
    else setSel([t]);
    state.anchor = t;
  }
  function onDbl(e) {
    if (state.paused || ours(e)) return;
    block(e);
    const t = targetAt(e.clientX, e.clientY, false);
    if (!t || !visibleKids(t).length) return;
    state.scope = collapse(t);
    renderCrumbs();
    const inner = targetAt(e.clientX, e.clientY, false) || t;
    if (e.ctrlKey || e.metaKey) setSel([...state.sel.filter((x) => x !== t), inner]);
    else setSel([inner]);
    state.anchor = inner;
    state.hover = inner;
  }
  function onKey(e) {
    if (ours(e) || isEditable(e.target)) return;
    const mod = e.ctrlKey || e.metaKey;
    if (e.code === 'KeyP' && !mod && !e.altKey) { block(e); togglePause(); return; }
    if (state.paused) return;
    const plain = !mod && !e.altKey;
    if (e.key === 'Escape') {
      block(e);
      if (state.help) setHelp(false);
      else if (!scopeUp()) { if (state.sel.length) setSel([]); else destroy(); }
    } else if (e.key === 'ArrowUp' && state.sel.length) {
      block(e);
      moveSel((x) => { const p = x.parentElement; return !p || p === document.body || p === document.documentElement ? x : p; });
    } else if (e.key === 'ArrowDown' && state.sel.length) {
      block(e);
      moveSel((x) => visibleKids(x)[0] || x);
    } else if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && state.sel.length) {
      block(e);
      moveSel((x) => siblingOf(x, e.key === 'ArrowLeft' ? -1 : 1));
    } else if (mod && e.code === 'KeyZ') {
      block(e); undo(e.shiftKey);
    } else if (mod && e.code === 'KeyY') {
      block(e); undo(true);
    } else if (mod && e.code === 'KeyC' && state.out && !String(getSelection())) {
      block(e); doCopy();
    } else if (plain && /^Digit[1-4]$/.test(e.code)) {
      block(e); setTab(['all', 'html', 'css', 'js'][+e.code.slice(5) - 1]);
    } else if (plain && e.key === '/') {
      block(e); setTab('js'); jsq.focus(); jsq.select();
    } else if (plain && e.code === 'KeyS' && state.out) {
      block(e); doSave();
    } else if (plain && e.code === 'KeyV' && state.out) {
      block(e); doPreview();
    } else if (plain && (e.code === 'KeyH' || e.key === '?')) {
      block(e); setHelp(!state.help);
    }
  }
  const stopOnly = (e) => { if (!state.paused && !ours(e)) e.stopPropagation(); };

  const L = [
    ['mousemove', onMove], ['mousedown', onDown], ['mouseup', onUp], ['click', onClick], ['dblclick', onDbl],
    ['keydown', onKey], ['pointerdown', stopOnly], ['pointerup', stopOnly], ['auxclick', stopOnly],
  ];
  L.forEach(([t, f]) => window.addEventListener(t, f, true));
  window.addEventListener('scroll', sched, { capture: true, passive: true });
  window.addEventListener('resize', onResize);

  // ───────────────────────── курсор / пауза ─────────────────────────
  function setCursor(on) {
    let s = document.getElementById(CURSOR_ID);
    if (on && !s) {
      s = document.createElement('style'); s.id = CURSOR_ID;
      s.textContent = 'html,html *{cursor:crosshair!important;user-select:none!important}';
      document.documentElement.appendChild(s);
    } else if (!on && s) s.remove();
  }
  function togglePause() {
    state.paused = !state.paused;
    state.hover = null; state.drag = null;
    setCursor(!state.paused);
    panel.classList.toggle('paused', state.paused);
    const b = $('[data-a="pause"]', root);
    b.innerHTML = state.paused ? ICON.play : ICON.pause;
    b.classList.toggle('on', state.paused);
    b.title = state.paused ? 'Продолжить выбор (P)' : 'Пауза — работа со страницей (P)';
    sched();
  }

  // ───────────────────────── пересчёт ─────────────────────────
  let compT = 0, compSeq = 0;
  const mo = new MutationObserver(() => schedCompute(400));

  function changed() {
    sched();
    mo.disconnect();
    for (const r of getRoots()) mo.observe(r, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['class', 'id', 'src', 'href', 'srcset'] });
    if (!state.sel.length) { compSeq++; clearTimeout(compT); state.out = null; panel.classList.remove('busy'); render(); return; }
    schedCompute(model && model.sig === sigOf(sheetList()) ? 16 : 60);
  }
  function schedCompute(delay) { clearTimeout(compT); compT = setTimeout(runCompute, delay); }
  async function runCompute() {
    const seq = ++compSeq;
    panel.classList.add('busy');
    try {
      const out = await compute();
      if (seq !== compSeq) return;
      state.out = out; render();
    } catch (err) {
      console.error('[BlockCopy]', err);
      if (seq === compSeq) { warn.hidden = false; warn.textContent = 'Ошибка: ' + err.message; }
    } finally {
      if (seq === compSeq) panel.classList.remove('busy');
    }
  }

  // ───────────────────────── вывод в панель ─────────────────────────
  function esc(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
  function hlHtml(s) {
    return esc(s)
      .replace(/&lt;(\/?)([\w-]+)([\s\S]*?)(\/?)&gt;/g, (m, sl, tag, attrs, end) =>
        `<i class="p">&lt;${sl}</i><i class="t">${tag}</i>${attrs.replace(/([\w:@.-]+)(=)("[^"]*")/g, '<i class="a">$1</i>$2<i class="v">$3</i>')}<i class="p">${end}&gt;</i>`)
      .replace(/&lt;!--[\s\S]*?--&gt;/g, (m) => `<i class="c">${m}</i>`);
  }
  function hlCss(s) {
    return esc(s).split('\n').map((l) => {
      let m;
      if (/^\s*@/.test(l)) return `<i class="k">${l}</i>`;
      if ((m = l.match(/^(\s*)(.*?)(\s*\{)$/))) return `${m[1]}<i class="s">${m[2]}</i>${m[3]}`;
      if ((m = l.match(/^(\s+)([-\w]+)(:\s?)(.*)$/))) return `${m[1]}<i class="pr">${m[2]}</i>${m[3]}<i class="v">${m[4]}</i>`;
      return l;
    }).join('\n');
  }
  const kb = (n) => (n < 1024 ? n + ' Б' : (n / 1024).toFixed(1) + ' КБ');
  const plural = (n, a, b, c) => { const m10 = n % 10, m100 = n % 100; return m10 === 1 && m100 !== 11 ? a : m10 >= 2 && m10 <= 4 && (m100 < 10 || m100 >= 20) ? b : c; };

  function currentText() {
    const o = state.out; if (!o) return '';
    return state.tab === 'html' ? o.html : state.tab === 'css' ? o.css : state.tab === 'js' ? o.js : o.full;
  }

  function render() {
    const o = state.out;
    const isJs = state.tab === 'js' && !state.help;
    emp.hidden = (!!o || isJs) && !state.help; code.hidden = !o || state.help || isJs; jsv.hidden = !isJs;
    code.classList.toggle('wrap', !!state.opts.wrap);
    $('[data-a="help"]', root).classList.toggle('on', state.help);
    $('[data-a="undo"]', root).classList.toggle('dis', !state.hist.length);
    root.querySelectorAll('[data-a="copy"],[data-a="save"],[data-a="preview"]').forEach((b) => b.classList.toggle('dis', !o));
    if (o && state.tab === 'js' && !o.js) $('[data-a="copy"]', root).classList.add('dis');
    if (isJs) renderJs();
    if (!o) { stat.textContent = state.sel.length ? '…' : 'ничего не выбрано'; code.textContent = ''; warn.hidden = true; return; }
    const roots = getRoots().length;
    stat.textContent = `${roots} ${plural(roots, 'блок', 'блока', 'блоков')} · ${o.nRules} ${plural(o.nRules, 'правило', 'правила', 'правил')}`
      + (o.jsPicked.length ? ` · ${o.jsPicked.length} JS` : '') + ` · ${kb(o.full.length)}`;
    warn.hidden = !o.failed;
    if (o.failed) warn.textContent = `Не удалось прочитать ${o.failed} CSS-файл(ов) — часть стилей может отсутствовать.`;
    if (!isJs) code.innerHTML = highlighted(o, state.tab);
  }

  // подсветка считается один раз на результат и вкладку; огромный вывод — без подсветки (дорого для DOM)
  function highlighted(o, t) {
    const c = o.hl || (o.hl = {});
    if (c[t] != null) return c[t];
    const big = o.full.length > 200000;
    return (c[t] = t === 'html' ? (big ? esc(o.html) : hlHtml(o.html))
      : t === 'css' ? (big ? esc(o.css) : hlCss(o.css))
      : big ? esc(o.full) : `${hlHtml(o.html)}\n${hlHtml('<style>')}\n${hlCss(o.css)}\n${hlHtml('</style>')}` + (o.full.length > o.html.length + o.css.length + 20 ? '\n' + esc(o.full.slice(o.full.indexOf('</style>') + 9)) : ''));
  }

  // ── вкладка JS: связанные скрипты, ручной выбор, поиск по всем скриптам страницы
  function loadJs() {
    if (jsModel && jsModel.sig === jsSig()) { if (state.out && !state.out.jsRel) schedCompute(0); return; }
    state.jsBusy = true;
    ensureScripts().then(() => {
      state.jsBusy = false;
      if (state.sel.length) schedCompute(0); else render();
    }).catch(() => { state.jsBusy = false; render(); });
  }

  const hesc = (x) => esc(x).replace(/"/g, '&quot;');
  function jsItem(sc, opt) {
    const meta = [sc.where, sc.url && !sc.loaded ? 'не скачан' : kb(sc.size), sc.module ? 'module' : '', sc.lib ? sc.lib.name : ''].filter(Boolean).join(' · ');
    const box = opt.pick == null ? '' : `<input type="checkbox" data-pick="${hesc(sc.key)}" ${opt.pick ? 'checked' : ''} title="Включить в JS результата">`;
    const hits = (opt.hits || []).map((h) => `<div class="jh"><u>стр. ${h.line}:${h.col}</u>${esc(h.pre)}<mark>${esc(h.mid)}</mark>${esc(h.post)}</div>`).join('');
    return `<div class="ji ${opt.pick ? 'on' : opt.pick === false ? 'off' : ''}" data-k="${hesc(sc.key)}">${box}
      <div class="jm"><div class="jt"><b title="${hesc(sc.url || sc.name)}">${esc(sc.name)}</b><s>${esc(meta)}</s></div>
      ${opt.info ? `<div class="jr" title="${hesc(opt.infoTitle || '')}">${opt.info}</div>` : ''}${hits}</div>
      <div class="ja"><button data-ja="open" title="${sc.url ? 'Открыть файл в новой вкладке' : 'Открыть код в новой вкладке'}">↗</button><button data-ja="url" title="Копировать адрес файла">URL</button><button data-ja="copy" title="Копировать код файла">Код</button></div></div>`;
  }

  function renderJs() {
    if (!jsModel && !state.jsBusy) loadJs();
    if (state.jsBusy || !jsModel) { jsl.innerHTML = '<div class="jmsg">Загружаю скрипты страницы…</div>'; return; }
    const jm = jsModel, q = state.jsq.trim(), o = state.out;
    if (!jm.list.length) { jsl.innerHTML = '<div class="jmsg">На странице нет скриптов.</div>'; return; }
    const picked = new Set(o && o.jsPicked ? o.jsPicked : []);
    const pickOf = (sc) => (o && o.jsRel ? picked.has(sc) : null);
    let h = '';
    if (q) {
      const res = searchScripts(jm, q);
      const total = res.reduce((a, r) => a + r.count, 0);
      h += `<div class="jsec">«${esc(q)}»: ${res.length} ${plural(res.length, 'файл', 'файла', 'файлов')}, ${total >= 999 ? '999+' : total} ${plural(total, 'совпадение', 'совпадения', 'совпадений')}</div>`;
      if (!res.length) h += '<div class="jmsg">Ничего не найдено. Ищется подстрока без учёта регистра в коде и в адресах файлов.</div>';
      for (const r of res) h += jsItem(r.s, { pick: pickOf(r.s), info: r.inName && !r.count ? 'совпадение в имени файла' : `${r.count >= 999 ? '999+' : r.count} ${plural(r.count, 'совпадение', 'совпадения', 'совпадений')}`, hits: r.hits });
    } else if (o && o.jsRel) {
      const rel = [...o.jsRel].sort((a, b) => b[1].score - a[1].score);
      const relSet = new Set(o.jsRel.keys());
      h += `<div class="jsec">Связаны с блоком: ${rel.length}${rel.length ? ' · отметьте, что взять' : ''}</div>`;
      if (!rel.length) h += '<div class="jmsg">Скриптов, упоминающих классы, id или data-атрибуты блока, не найдено. Обработчики, навешанные без селекторов, определить нельзя — поищите по коду выше.</div>';
      for (const [sc, r] of rel) h += jsItem(sc, { pick: picked.has(sc), info: r.why.slice(0, 8).map((w) => `<em>${esc(w)}</em>`).join(', '), infoTitle: r.why.join(', ') });
      const rest = jm.list.filter((x) => !relSet.has(x));
      if (rest.length) {
        h += `<div class="jsec">Остальные скрипты страницы: ${rest.length}</div>`;
        for (const sc of rest) h += jsItem(sc, { pick: picked.has(sc) });
      }
    } else {
      h += `<div class="jsec">Скрипты страницы: ${jm.list.length}</div><div class="jmsg" style="padding-top:2px">Выберите блок — покажу связанные с ним. Поиск работает и без выбора.</div>`;
      for (const sc of jm.list) h += jsItem(sc, {});
    }
    const st = jsl.scrollTop;
    jsl.innerHTML = h;
    jsl.scrollTop = st;
  }

  let jsqT = 0;
  jsq.addEventListener('input', () => { clearTimeout(jsqT); jsqT = setTimeout(() => { state.jsq = jsq.value; renderJs(); }, 150); });
  jsq.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.preventDefault(); if (jsq.value) { jsq.value = ''; state.jsq = ''; renderJs(); } else jsq.blur(); }
  });
  jsl.addEventListener('change', (e) => {
    const k = e.target.dataset.pick; if (!k) return;
    state.jsPick.set(k, e.target.checked);
    schedCompute(0);
  });
  jsl.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-ja]'); if (!b || !jsModel) return;
    const sc = jsModel.list.find((x) => x.key === b.closest('[data-k]').dataset.k); if (!sc) return;
    const a = b.dataset.ja;
    if (a === 'open') {
      const u = sc.url || URL.createObjectURL(new Blob([sc.text], { type: 'text/plain;charset=utf-8' }));
      window.open(u, '_blank', 'noopener');
      if (!sc.url) setTimeout(() => URL.revokeObjectURL(u), 60000);
    } else if (a === 'url') {
      const ok = await writeClipboard(sc.url || `${location.href} · ${sc.name}`);
      toast(ok ? (sc.url ? 'Адрес файла скопирован' : 'Это inline-скрипт: скопирован адрес страницы') : 'Не удалось скопировать', !ok);
    } else if (a === 'copy') {
      if (!sc.text) { toast(sc.huge ? 'Файл больше 6 МБ — откройте его по ↗' : 'Код файла не удалось скачать', true); return; }
      const ok = await writeClipboard(sc.text);
      toast(ok ? `Код ${sc.name} скопирован · ${kb(sc.text.length)}` : 'Не удалось скопировать', !ok);
    }
  });

  function renderCrumbs() {
    const chain = [];
    for (let n = state.scope; n && n !== document.documentElement; n = n.parentElement) chain.unshift(n);
    let list = chain, cut = false;
    if (list.length > 5) { list = list.slice(-4); cut = true; }
    cr.innerHTML = '';
    const add = (tag, txt, cls) => { const x = document.createElement(tag); x.textContent = txt; if (cls) x.className = cls; cr.appendChild(x); return x; };
    if (cut) { const b = add('button', '…'); b.title = 'Наверх'; b.onclick = () => setScope(null); }
    list.forEach((n, i) => {
      if (i || cut) add('span', '›');
      const b = add('button', labelOf(n), i === list.length - 1 ? 'cur' : '');
      b.title = 'Уровень выбора: ' + labelOf(n);
      b.onclick = () => setScope(n);
      b.onmouseenter = () => { state.hover = n === document.body ? null : n; sched(); };
      b.onmouseleave = () => { state.hover = null; sched(); };
    });
  }

  // ───────────────────────── действия ─────────────────────────
  async function writeClipboard(text) {
    try { await navigator.clipboard.writeText(text); return true; } catch { /* */ }
    const ta = document.createElement('textarea');
    ta.value = text; ta.style.cssText = 'position:fixed;opacity:0'; root.appendChild(ta); ta.select();
    let ok = false; try { ok = document.execCommand('copy'); } catch { /* */ }
    ta.remove(); return ok;
  }
  function flash(btn, txt) {
    if (!btn.dataset.label) btn.dataset.label = btn.textContent;
    btn.textContent = txt; clearTimeout(btn._t);
    btn._t = setTimeout(() => (btn.textContent = btn.dataset.label), 1100);
  }
  let toastT = 0;
  function toast(msg, err) {
    const t = $('.toast', root);
    t.textContent = msg; t.classList.toggle('err', !!err); t.classList.add('on');
    clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove('on'), err ? 3500 : 1600);
  }
  const TAB_NAMES = { all: 'HTML + CSS', html: 'HTML', css: 'CSS', js: 'JS' };

  async function doCopy() {
    const text = currentText();
    const ok = await writeClipboard(text);
    flash($('[data-a="copy"]', root), ok ? 'Скопировано ✓' : 'Ошибка');
    toast(ok ? `Скопировано: ${TAB_NAMES[state.tab]} · ${kb(text.length)}` : 'Браузер не дал доступ к буферу обмена', !ok);
  }
  function setTab(t) {
    state.tab = t;
    root.querySelectorAll('[data-tab]').forEach((x) => x.classList.toggle('on', x.dataset.tab === t));
    if (t === 'js') loadJs();
    render(); saveUI();
  }
  function setHelp(v) { state.help = v; render(); }
  function docHtml() {
    const o = state.out;
    const pa = state.opts.page ? o.pageCtx : { html: '', body: '' };
    const htmlAttrs = /\blang=/.test(pa.html) ? pa.html : `lang="${document.documentElement.lang || 'ru'}" ${pa.html}`;
    const f = o.frame || {};
    // рамка: блок той же ширины, что на странице, по центру, с фоном ближайшего предка и местом для теней
    const frameCss = `box-sizing:content-box;${f.w ? `max-width:${f.w}px;` : ''}margin:0 auto;padding:32px 24px;${f.bg ? `background:${f.bg};` : ''}${f.layout || ''}`;
    // обёртка не должна ломать сетку: её наследуемые стили и переменные работают и при display:contents
    const frameStyle = f.layout ? '<style>.bc-frame>.bc-wrap{display:contents}</style>\n' : '';
    return `<!doctype html>\n<html ${htmlAttrs.trim()}>\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1">\n<title>BlockCopy — ${esc(location.hostname)}</title>\n</head>\n<body${pa.body ? ' ' + pa.body : ''}>\n${frameStyle}<div class="bc-frame" style="${frameCss}">\n${o.full}\n</div>\n</body>\n</html>\n`;
  }
  function doSave() {
    const d = new Date(), pad = (n) => String(n).padStart(2, '0');
    const name = `blockcopy-${location.hostname || 'page'}-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}.html`;
    const url = URL.createObjectURL(new Blob([docHtml()], { type: 'text/html;charset=utf-8' }));
    const a = document.createElement('a'); a.href = url; a.download = name; root.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
    flash($('[data-a="save"]', root), 'Сохранено ✓');
    toast('Файл: ' + name);
  }
  async function doPreview() {
    try {
      const o = state.out;
      await chrome.storage.local.set({
        blockcopy_preview: docHtml(),
        blockcopy_preview_parts: { html: o.html, css: o.css, js: state.opts.scripts ? o.js : '', title: location.hostname, url: location.href, at: Date.now() },
      });
      chrome.runtime.sendMessage({ t: 'preview' });
      toast('Превью открыто в соседней вкладке');
    } catch { flash($('[data-a="preview"]', root), 'Ошибка'); toast('Не удалось открыть превью — перезагрузите страницу', true); }
  }

  root.addEventListener('click', (e) => {
    const b = e.target.closest('[data-a],[data-tab]');
    if (!b) return;
    if (b.dataset.tab) { setTab(b.dataset.tab); return; }
    const a = b.dataset.a;
    if (a === 'close') destroy();
    else if (a === 'pause') togglePause();
    else if (a === 'help') setHelp(!state.help);
    else if (a === 'undo') undo(false);
    else if (a === 'min') setMin(!state.ui.min);
    else if (a === 'opts') { optBox.hidden = !optBox.hidden; b.classList.toggle('on', !optBox.hidden); }
    else if (a === 'copy') doCopy();
    else if (a === 'save') doSave();
    else if (a === 'preview') doPreview();
  });

  root.addEventListener('change', (e) => {
    const k = e.target.dataset && e.target.dataset.o; if (!k) return;
    state.opts[k] = e.target.checked;
    root.querySelectorAll(`[data-o="${k}"]`).forEach((i) => (i.checked = e.target.checked));
    if (k === 'scripts' && e.target.checked) toast('Связанный JS будет добавлен в результат');
    saveUI();
    if (UI_ONLY_OPTS.has(k)) { render(); return; }
    if (k === 'responsive') { model = null; modelP = null; }
    if (state.sel.length) schedCompute(0);
  });

  // ───────────────────────── окно: перемещение, размер, сворачивание ─────────────────────────
  function place(x, y) {
    const w = panel.offsetWidth, h = panel.offsetHeight;
    x = Math.max(0, Math.min(x, innerWidth - Math.min(w, innerWidth)));
    y = Math.max(0, Math.min(y, innerHeight - Math.min(h, 36)));
    panel.style.left = x + 'px'; panel.style.top = y + 'px';
    state.ui.x = x; state.ui.y = y;
  }
  function setMin(v) { state.ui.min = v; panel.classList.toggle('min', v); place(state.ui.x, state.ui.y); saveUI(); }
  function onResize() { place(state.ui.x, state.ui.y); rootScope(); sched(); }

  hd.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || e.target.closest('button')) return;
    e.preventDefault();
    const r = panel.getBoundingClientRect(), ox = e.clientX - r.left, oy = e.clientY - r.top;
    hd.setPointerCapture(e.pointerId);
    const SNAP = 14;
    const mv = (ev) => {
      let x = ev.clientX - ox, y = ev.clientY - oy;
      const w = panel.offsetWidth, h = panel.offsetHeight;
      if (x < SNAP) x = 0; else if (innerWidth - (x + w) < SNAP) x = innerWidth - w;
      if (y < SNAP) y = 0; else if (innerHeight - (y + h) < SNAP) y = innerHeight - h;
      place(x, y);
    };
    const up = () => { hd.removeEventListener('pointermove', mv); hd.removeEventListener('pointerup', up); saveUI(); };
    hd.addEventListener('pointermove', mv); hd.addEventListener('pointerup', up);
  });
  hd.addEventListener('dblclick', (e) => { if (!e.target.closest('button')) setMin(!state.ui.min); });

  let saveT = 0;
  function saveUI() {
    clearTimeout(saveT);
    saveT = setTimeout(() => {
      try { chrome.storage.local.set({ blockcopy_ui: { ...state.ui, tab: state.tab, opts: state.opts } }); } catch { /* контекст расширения мог исчезнуть */ }
    }, 250);
  }
  const ro = new ResizeObserver(() => {
    if (state.ui.min) return;
    const w = panel.offsetWidth, h = panel.offsetHeight;
    if (w && h && (w !== state.ui.w || h !== state.ui.h)) { state.ui.w = w; state.ui.h = h; saveUI(); }
  });

  function applyUI() {
    const u = state.ui;
    panel.style.width = u.w + 'px'; panel.style.height = u.h + 'px';
    panel.classList.toggle('min', !!u.min);
    place(u.x == null ? innerWidth - u.w - 16 : u.x, u.y);
    root.querySelectorAll('[data-tab]').forEach((x) => x.classList.toggle('on', x.dataset.tab === state.tab));
    root.querySelectorAll('[data-o]').forEach((i) => (i.checked = !!state.opts[i.dataset.o]));
  }

  // ───────────────────────── старт / стоп ─────────────────────────
  function destroy() {
    L.forEach(([t, f]) => window.removeEventListener(t, f, true));
    window.removeEventListener('scroll', sched, true);
    window.removeEventListener('resize', onResize);
    mo.disconnect(); ro.disconnect(); clearTimeout(compT); compSeq++;
    if (raf) cancelAnimationFrame(raf);
    setCursor(false);
    host.remove();
    delete window.__blockCopy;
    try { chrome.runtime.sendMessage({ t: 'badge', on: false }); } catch { /* */ }
  }

  window.__blockCopy = { destroy, state, compute, docHtml: () => docHtml() };
  state.scope = rootScope();
  setCursor(true);
  applyUI();
  renderCrumbs();
  render();
  ro.observe(panel);
  try { chrome.runtime.sendMessage({ t: 'badge', on: true }); } catch { /* */ }
  // модель стилей строим заранее, пока пользователь наводит курсор, — первый клик сразу даёт результат
  (window.requestIdleCallback || setTimeout)(() => { if (host.isConnected) ensureModel().catch(() => {}); }, { timeout: 600 });
  try {
    chrome.storage.local.get('blockcopy_ui').then(({ blockcopy_ui: s }) => {
      if (!s || !host.isConnected) return;
      const { tab, opts, ...ui } = s;
      Object.assign(state.ui, ui);
      if (tab) state.tab = tab;
      if (opts) Object.assign(state.opts, opts);
      applyUI();
    }).catch(() => {});
  } catch { /* */ }
})();
