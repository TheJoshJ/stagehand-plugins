/*
 * RuneScape 3 Tracker — shared overlay renderer.
 *
 * One renderer, three hosts:
 *   - setup.html           OBS Overlays & Setup preview (assetBase: '')
 *   - overlay/lives.html   OBS Browser Source          (assetBase: '/p/rs3-tracker/')
 *   - overlay/log.html     OBS Browser Source          (assetBase: '/p/rs3-tracker/')
 *
 * Styles are injected once per document and every class is `rs3o-` prefixed, so the
 * preview inside Stagehand and the OBS source render from identical DOM + CSS.
 * Keep SCHEMA in sync with OVERLAY_SCHEMA in plugin.js (the worker cannot load this file).
 */
;(function (global) {
  'use strict'

  var VERSION = '2.0.0'

  var ACCENT_PRESETS = [
    { value: '#f5b142', label: 'Gold' },
    { value: '#c83232', label: 'Crimson' },
    { value: '#34d399', label: 'Emerald' },
    { value: '#38bdf8', label: 'Sky' },
    { value: '#faf9f5', label: 'White' }
  ]

  var CARD_PRESETS = [
    { value: '#0c0c0c', label: 'Obsidian' },
    { value: '#1a1a1d', label: 'Charcoal' },
    { value: '#101827', label: 'Midnight' },
    { value: '#210d10', label: 'Deep Crimson' },
    { value: '#0d1e17', label: 'Pine' },
    { value: '#191128', label: 'Deep Violet' }
  ]

  var SCHEMA = {
    lives: {
      direction: { type: 'enum', values: ['row', 'column'], def: 'row' },
      heartSize: { type: 'num', min: 24, max: 72, step: 1, def: 40 },
      gap: { type: 'num', min: 0, max: 24, step: 1, def: 8 },
      scale: { type: 'num', min: 0.5, max: 2.5, step: 0.05, def: 1 },
      showLabel: { type: 'bool', def: true },
      showCount: { type: 'bool', def: false },
      background: { type: 'enum', values: ['none', 'card'], def: 'none' },
      bgOpacity: { type: 'num', min: 0, max: 100, step: 1, def: 85 },
      bgColor: { type: 'color', def: '#0c0c0c' },
      borderRadius: { type: 'num', min: 0, max: 16, step: 1, def: 8 },
      emptyOpacity: { type: 'num', min: 10, max: 70, step: 1, def: 38 }
    },
    log: {
      layoutMode: { type: 'enum', values: ['auto', 'columns', 'rows'], def: 'auto' },
      columns: { type: 'num', min: 1, max: 15, step: 1, def: 5 },
      rows: { type: 'num', min: 1, max: 8, step: 1, def: 2 },
      slotSize: { type: 'num', min: 32, max: 76, step: 1, def: 50 },
      gap: { type: 'num', min: 0, max: 20, step: 1, def: 6 },
      scale: { type: 'num', min: 0.5, max: 2.5, step: 0.05, def: 1 },
      background: { type: 'enum', values: ['card', 'none'], def: 'card' },
      bgOpacity: { type: 'num', min: 0, max: 100, step: 1, def: 88 },
      bgColor: { type: 'color', def: '#0c0c0c' },
      borderRadius: { type: 'num', min: 0, max: 16, step: 1, def: 8 },
      showHeader: { type: 'bool', def: true },
      useShortName: { type: 'bool', def: false },
      showKc: { type: 'bool', def: true },
      showProgress: { type: 'bool', def: true },
      showCounts: { type: 'bool', def: true },
      showItemNames: { type: 'bool', def: false },
      missingStyle: { type: 'enum', values: ['dim', 'silhouette', 'hidden'], def: 'dim' },
      missingOpacity: { type: 'num', min: 5, max: 65, step: 1, def: 28 },
      accentColor: { type: 'color', def: '#f5b142' }
    }
  }

  function defaultsFor(target) {
    var spec = SCHEMA[target]
    var out = {}
    for (var k in spec) out[k] = spec[k].def
    return out
  }

  var DEFAULT_OVERLAY_CONFIG = { lives: defaultsFor('lives'), log: defaultsFor('log') }

  // ---------- Validation ----------
  function sanitizeValue(spec, v) {
    if (spec.type === 'bool') {
      if (typeof v === 'boolean') return v
      if (v === 1 || v === 0) return v === 1
      return undefined
    }
    if (spec.type === 'num') {
      if (v === null || v === '' || typeof v === 'boolean') return undefined
      var n = Number(v)
      if (!Number.isFinite(n)) return undefined
      n = Math.min(spec.max, Math.max(spec.min, n))
      n = spec.min + Math.round((n - spec.min) / spec.step) * spec.step
      return Math.min(spec.max, parseFloat(n.toFixed(4)))
    }
    if (spec.type === 'enum') {
      var s = String(v)
      return spec.values.indexOf(s) >= 0 ? s : undefined
    }
    if (spec.type === 'color') {
      var c = String(v || '').trim()
      if (/^[0-9a-f]{6}$/i.test(c)) c = '#' + c
      return /^#[0-9a-f]{6}$/i.test(c) ? c.toLowerCase() : undefined
    }
    return undefined
  }

  /** Returns only the valid, clamped fields of `patch` for `target`. */
  function sanitizePatch(target, patch) {
    var spec = SCHEMA[target]
    var out = {}
    if (!spec || !patch || typeof patch !== 'object') return out
    for (var k in spec) {
      if (!Object.prototype.hasOwnProperty.call(patch, k)) continue
      var v = sanitizeValue(spec[k], patch[k])
      if (v !== undefined) out[k] = v
    }
    return out
  }

  /**
   * mergeOverlayConfig('log', saved, overrides, ...) -> full validated log config.
   * mergeOverlayConfig({ lives, log })               -> full validated { lives, log }.
   */
  function mergeOverlayConfig(target) {
    if (target && typeof target === 'object') {
      return {
        lives: mergeOverlayConfig('lives', target.lives),
        log: mergeOverlayConfig('log', target.log)
      }
    }
    if (!SCHEMA[target]) throw new Error('Unknown overlay target: ' + target)
    var out = defaultsFor(target)
    for (var i = 1; i < arguments.length; i++) {
      var p = sanitizePatch(target, arguments[i])
      for (var k in p) out[k] = p[k]
    }
    return out
  }

  /** Explicit Browser Source URL params that override the saved config. */
  function parseQueryOverrides(target, search) {
    var p = new URLSearchParams(search || '')
    var out = {}
    function has(name) { return p.has(name) && String(p.get(name)).trim() !== '' }
    function on(name) { var v = String(p.get(name)).trim().toLowerCase(); return !(v === '0' || v === 'false' || v === 'no' || v === 'off') }
    function flag(name, key) { if (has(name)) out[key] = on(name) }
    function num(name, key) { if (has(name)) out[key] = Number(p.get(name)) }
    function word(name, key) { if (has(name)) out[key] = String(p.get(name)).trim().toLowerCase() }

    num('scale', 'scale')
    num('gap', 'gap')
    num('opacity', 'bgOpacity')
    num('radius', 'borderRadius')
    if (has('transparent')) out.background = on('transparent') ? 'none' : 'card'
    // Card color: 6-digit hex with or without '#' (URL-encode '#' as %23). A color implies the card backdrop
    // unless ?bg / ?transparent says otherwise.
    var cardColor = ['bgColor', 'bgcolor', 'cardColor', 'cardcolor'].filter(has)[0]
    if (cardColor) {
      out.bgColor = String(p.get(cardColor))
      if (!has('bg') && !has('transparent') && sanitizeValue(SCHEMA[target].bgColor, out.bgColor)) out.background = 'card'
    }

    if (target === 'log') {
      if (has('bg')) out.background = on('bg') ? 'card' : 'none'
      word('layout', 'layoutMode')
      if (has('rows')) { out.layoutMode = 'rows'; num('rows', 'rows') }
      if (has('cols')) { out.layoutMode = 'columns'; num('cols', 'columns') }
      num('size', 'slotSize')
      flag('header', 'showHeader')
      flag('short', 'useShortName')
      flag('kc', 'showKc')
      flag('progress', 'showProgress')
      flag('counts', 'showCounts')
      flag('names', 'showItemNames')
      word('missing', 'missingStyle')
      num('missingOpacity', 'missingOpacity')
      if (has('accent')) out.accentColor = String(p.get('accent'))
    } else if (target === 'lives') {
      if (has('bg')) out.background = on('bg') ? 'card' : 'none'
      word('dir', 'direction')
      word('direction', 'direction')
      num('size', 'heartSize')
      flag('label', 'showLabel')
      flag('count', 'showCount')
      num('empty', 'emptyOpacity')
    }
    return sanitizePatch(target, out)
  }

  // ---------- Layout math (shared by renderer + panel hints) ----------
  function autoColumns(n) {
    if (n <= 8) return Math.max(1, n)
    return Math.ceil(n / Math.ceil(n / 8))
  }

  function columnsFor(cfg, visible) {
    var n = Math.max(1, visible)
    if (cfg.layoutMode === 'columns') return Math.max(1, Math.min(cfg.columns, n))
    if (cfg.layoutMode === 'rows') return Math.max(1, Math.ceil(n / Math.max(1, cfg.rows)))
    return autoColumns(n)
  }

  // ---------- Styles ----------
  var CSS = [
    '.rs3o,.rs3o *,.rs3o *::before,.rs3o *::after{box-sizing:border-box}',
    '.rs3o [hidden]{display:none!important}',
    '.rs3o{position:relative;display:inline-flex;flex-direction:column;align-items:flex-start;margin:0;',
    "font-family:'Figtree Variable','Figtree',ui-sans-serif,system-ui,-apple-system,'Segoe UI',Roboto,sans-serif;",
    'font-size:13px;line-height:1.3;font-weight:400;letter-spacing:normal;text-align:left;color:#faf9f5;',
    '-webkit-font-smoothing:antialiased;user-select:none;-webkit-user-select:none;zoom:var(--rs3o-scale,1);',
    'border:1px solid transparent;border-radius:var(--rs3o-radius,8px)}',
    '.rs3o.is-card{background:var(--rs3o-bg);border-color:var(--rs3o-line);box-shadow:inset 0 1px 0 var(--rs3o-hi)}',
    '.rs3o.is-soft .rs3o-shadow,.rs3o.is-soft .rs3o-shadow b{text-shadow:0 1px 3px rgba(0,0,0,.95),0 0 8px rgba(0,0,0,.6)}',
    /* Light cards: ink text + dark hairlines so bright card colors stay crisp in OBS */
    '.rs3o.is-light{color:#17161a}',
    '.rs3o.is-light .rs3o-label{color:#55534c}',
    '.rs3o.is-light .rs3o-count{color:#17161a}',
    '.rs3o.is-light .rs3o-count span{color:#6b6960}',
    '.rs3o.is-light .rs3o-count.zero b{color:#b42323}',
    '.rs3o.is-light .rs3o-stats{color:#5d5b54}',
    '.rs3o.is-light .rs3o-stats b{color:#141413}',
    '.rs3o.is-light .rs3o-rule{background:rgba(0,0,0,.2)}',
    '.rs3o.is-light .rs3o-slot{background:rgba(0,0,0,.045);border-color:rgba(0,0,0,.12)}',
    '.rs3o.is-light .rs3o-cell.got .rs3o-slot{background:rgba(var(--rs3o-accent-rgb),.16);border-color:rgba(var(--rs3o-accent-rgb),.75)}',
    '.rs3o.is-light .rs3o-iname,.rs3o.is-light .rs3o-empty{color:#6b6960}',
    '.rs3o.is-light .rs3o-cell.got .rs3o-iname{color:#17161a}',
    '.rs3o.is-light.ms-silhouette .rs3o-cell:not(.got) img{filter:brightness(0)}',
    '.rs3o.is-light .rs3o-cell.got img{filter:drop-shadow(0 1px 1px rgba(0,0,0,.35))}',

    /* Lives */
    '.rs3o-lives{gap:6px;padding:8px}',
    '.rs3o-lives.is-card{padding:10px 12px 12px}',
    '.rs3o-lives.dir-column{align-items:center}',
    '.rs3o-label{padding-left:2px;font-size:11px;font-weight:600;letter-spacing:.1em;text-transform:uppercase;color:#b7b5a9;white-space:nowrap}',
    '.rs3o-lives.dir-column .rs3o-label{padding-left:0}',
    '.rs3o-lbody{display:flex;align-items:center;gap:max(8px,var(--rs3o-gap))}',
    '.rs3o-lives.dir-column .rs3o-lbody{flex-direction:column}',
    '.rs3o-hearts{display:flex;align-items:center;gap:var(--rs3o-gap)}',
    '.rs3o-lives.dir-column .rs3o-hearts{flex-direction:column}',
    '.rs3o-heart{position:relative;flex:none;width:var(--rs3o-heart);height:var(--rs3o-heart)}',
    '.rs3o-heart img{position:absolute;inset:0;width:100%;height:100%;display:block;image-rendering:pixelated}',
    '.rs3o-lives.is-soft .rs3o-heart img{filter:drop-shadow(0 2px 4px rgba(0,0,0,.7))}',
    '.rs3o-heart .h-empty{opacity:var(--rs3o-empty);transition:opacity .3s ease}',
    '.rs3o-heart .h-full{opacity:1;transform:scale(1);transition:opacity .28s ease,transform .36s cubic-bezier(.22,1,.36,1)}',
    '.rs3o-heart.off .h-full{opacity:0;transform:scale(.55)}',
    '.rs3o-heart.lost{animation:rs3o-lost .52s ease-out}',
    '.rs3o-heart.gained .h-full{animation:rs3o-gained .46s cubic-bezier(.22,1,.36,1)}',
    '.rs3o-count{font-size:max(12px,calc(var(--rs3o-heart) * .38));font-weight:600;line-height:1;white-space:nowrap;font-variant-numeric:tabular-nums;color:#faf9f5}',
    '.rs3o-count span{color:#a3a197;font-weight:500}',
    '.rs3o-count.zero b{color:#f1a7a2}',
    '@keyframes rs3o-lost{0%{transform:translateX(0)}20%{transform:translateX(-3px)}40%{transform:translateX(3px)}60%{transform:translateX(-2px)}80%{transform:translateX(1px)}100%{transform:translateX(0)}}',
    '@keyframes rs3o-gained{0%{transform:scale(.55);opacity:0}60%{transform:scale(1.12);opacity:1}100%{transform:scale(1)}}',

    /* Boss log */
    '.rs3o-log{gap:10px;padding:12px}',
    '.rs3o-log.is-bare{padding:4px}',
    '.rs3o-head{position:relative;align-self:stretch;display:flex;align-items:baseline;justify-content:space-between;gap:12px;padding-bottom:8px;border-bottom:1px solid var(--rs3o-rule)}',
    '.rs3o-head.no-name{justify-content:flex-start}',
    '.rs3o-log.is-stacked .rs3o-head{flex-direction:column;align-items:flex-start;gap:3px}',
    '.rs3o-name{width:0;min-width:0;flex:1 1 auto;font-size:15px;font-weight:600;letter-spacing:-.005em;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
    '.rs3o-log.is-stacked .rs3o-name{flex:none;min-width:100%}',
    '.rs3o-stats{flex:none;display:flex;align-items:baseline;gap:10px;font-size:12px;color:#a3a197;white-space:nowrap;font-variant-numeric:tabular-nums}',
    '.rs3o-stats b{font-weight:600;color:#faf9f5}',
    '.rs3o-rule{align-self:center;width:1px;height:11px;background:rgba(255,255,255,.16)}',
    '.rs3o-prog{display:inline-flex;align-items:baseline;gap:4px}',
    '.rs3o-prog svg{width:12px;height:12px;align-self:center;color:var(--rs3o-accent)}',
    '.rs3o-prog.complete,.rs3o-prog.complete b{color:var(--rs3o-accent-text)}',
    '.rs3o-bar{position:absolute;left:0;bottom:-1px;height:2px;width:var(--rs3o-p,0%);background:var(--rs3o-accent);transition:width .4s cubic-bezier(.22,1,.36,1)}',
    '.rs3o-grid{display:grid;grid-template-columns:repeat(var(--rs3o-cols,5),var(--rs3o-cell));gap:var(--rs3o-gap)}',
    '.rs3o-grid.swap{animation:rs3o-swap .28s ease-out}',
    '.rs3o-cell{display:flex;flex-direction:column;align-items:center;gap:4px;width:var(--rs3o-cell);min-width:0}',
    '.rs3o-slot{position:relative;flex:none;width:var(--rs3o-slot);height:var(--rs3o-slot);display:flex;align-items:center;justify-content:center;',
    'border-radius:var(--rs3o-slot-r);background:rgba(255,255,255,.035);border:1px solid rgba(255,255,255,.07);transition:background .22s ease,border-color .22s ease}',
    '.rs3o-log.is-bare .rs3o-slot{background:rgba(10,10,10,.55);border-color:rgba(255,255,255,.1)}',
    '.rs3o-slot img{width:var(--rs3o-ico);height:var(--rs3o-ico);display:block;object-fit:contain;image-rendering:pixelated;transition:opacity .26s ease,filter .26s ease}',
    '.rs3o-log.ms-dim .rs3o-cell:not(.got) img{opacity:var(--rs3o-miss);filter:grayscale(1) brightness(.8)}',
    '.rs3o-log.ms-silhouette .rs3o-cell:not(.got) img{opacity:var(--rs3o-miss);filter:brightness(0) invert(1)}',
    '.rs3o-cell.got .rs3o-slot{background:rgba(var(--rs3o-accent-rgb),.08);border-color:rgba(var(--rs3o-accent-rgb),.45)}',
    '.rs3o-log.is-bare .rs3o-cell.got .rs3o-slot{background:linear-gradient(rgba(var(--rs3o-accent-rgb),.12),rgba(var(--rs3o-accent-rgb),.12)),rgba(10,10,10,.62)}',
    '.rs3o-cell.got img{opacity:1;filter:drop-shadow(0 1px 2px rgba(0,0,0,.6))}',
    '.rs3o-cell.gain .rs3o-slot{animation:rs3o-gain .9s ease-out}',
    '.rs3o-qty{position:absolute;right:3px;bottom:2px;font-size:max(10px,calc(var(--rs3o-slot) * .22));font-weight:700;line-height:1;color:var(--rs3o-qty-text,var(--rs3o-accent-text));',
    'font-variant-numeric:tabular-nums;text-shadow:0 1px 2px #000,0 0 3px #000}',
    '.rs3o-iname{width:100%;font-size:10px;line-height:1.2;text-align:center;color:#8f8d84;overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow-wrap:anywhere}',
    '.rs3o-cell.got .rs3o-iname{color:#faf9f5}',
    '.rs3o-empty{font-size:12px;color:#8f8d84;padding:2px 2px 0;white-space:nowrap}',
    '@keyframes rs3o-swap{from{opacity:0;transform:translateY(3px)}}',
    '@keyframes rs3o-gain{0%{box-shadow:0 0 0 0 rgba(var(--rs3o-accent-rgb),.6)}100%{box-shadow:0 0 0 8px rgba(var(--rs3o-accent-rgb),0)}}',
    '@media (prefers-reduced-motion:reduce){.rs3o *{animation-duration:1ms!important;transition-duration:1ms!important}}'
  ].join('\n')

  function ensureStyles(doc) {
    doc = doc || document
    if (doc.getElementById('rs3o-styles')) return
    var s = doc.createElement('style')
    s.id = 'rs3o-styles'
    s.textContent = CSS
    ;(doc.head || doc.documentElement).appendChild(s)
  }

  // ---------- Helpers ----------
  var CHECK = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>'

  function count(v) { var n = Math.round(Number(v)); return Number.isFinite(n) && n > 0 ? n : 0 }
  function normBase(b) {
    b = typeof b === 'string' ? b : ''
    return b && b.charAt(b.length - 1) !== '/' ? b + '/' : b
  }
  function assetUrl(base, path) { return normBase(base) + String(path || '').replace(/^\/+/, '') }
  function a3(n) { return String(Math.round(n * 1000) / 1000) }
  function rgbOf(hex, fallback) {
    var h = /^#?([0-9a-f]{6})$/i.exec(hex || '')
    var v = parseInt(h ? h[1] : (fallback || 'f5b142'), 16)
    return [(v >> 16) & 255, (v >> 8) & 255, v & 255]
  }
  /** WCAG relative luminance (0 = black, 1 = white) of a 6-digit hex color. */
  function luminance(hex) {
    var c = rgbOf(hex, '000000').map(function (v) {
      v /= 255
      return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)
    })
    return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]
  }
  var LIGHT_LUMINANCE = 0.55
  function isLightColor(hex) { return luminance(hex) > LIGHT_LUMINANCE }
  function el(doc, tag, cls) {
    var e = doc.createElement(tag)
    if (cls) e.className = cls
    return e
  }
  function restart(node, cls) {
    node.classList.remove(cls)
    void node.offsetWidth
    node.classList.add(cls)
  }

  // Shared frame styling: tinted card / bare, soft text shadows when the backdrop is weak, and an
  // ink-on-light scheme when a bright card color is opaque enough to carry dark text.
  function applyFrame(root, cfg) {
    var card = cfg.background === 'card'
    var a = card ? cfg.bgOpacity / 100 : 0
    var light = card && cfg.bgOpacity >= 40 && isLightColor(cfg.bgColor)
    var rgb = rgbOf(cfg.bgColor, '0c0c0c')
    root.classList.toggle('is-card', card)
    root.classList.toggle('is-bare', !card)
    root.classList.toggle('is-light', light)
    root.classList.toggle('is-soft', !light && a < 0.45)
    root.style.setProperty('--rs3o-scale', String(cfg.scale))
    root.style.setProperty('--rs3o-radius', cfg.borderRadius + 'px')
    root.style.setProperty('--rs3o-bg', 'rgba(' + rgb.join(',') + ',' + a3(a) + ')')
    if (light) {
      root.style.setProperty('--rs3o-line', 'rgba(0,0,0,' + a3(0.18 * Math.min(1, a / 0.6)) + ')')
      root.style.setProperty('--rs3o-hi', 'rgba(255,255,255,' + a3(0.45 * a) + ')')
      root.style.setProperty('--rs3o-rule', 'rgba(0,0,0,0.12)')
    } else {
      root.style.setProperty('--rs3o-line', 'rgba(255,255,255,' + a3(0.1 * Math.min(1, a / 0.6)) + ')')
      root.style.setProperty('--rs3o-hi', 'rgba(255,255,255,' + a3(0.04 * a) + ')')
      root.style.setProperty('--rs3o-rule', 'rgba(255,255,255,' + (a >= 0.45 ? '0.08' : '0.18') + ')')
    }
    return light
  }

  // ---------- HCIM Lives ----------
  /**
   * renderLivesOverlay(container, { state, config, assetBase, animate }) -> root element
   * `config` may be partial; it is merged over defaults.
   */
  function renderLivesOverlay(container, opts) {
    opts = opts || {}
    var doc = container.ownerDocument || document
    ensureStyles(doc)
    var cfg = mergeOverlayConfig('lives', opts.config)
    var st = opts.state && typeof opts.state === 'object' ? opts.state : {}
    var base = normBase(opts.assetBase)
    var animate = opts.animate !== false

    var c = container.__rs3oLives
    if (!c || c.root.parentNode !== container) {
      container.textContent = ''
      var root = el(doc, 'div', 'rs3o rs3o-lives')
      root.setAttribute('role', 'img')
      var label = el(doc, 'div', 'rs3o-label rs3o-shadow')
      var body = el(doc, 'div', 'rs3o-lbody')
      var hearts = el(doc, 'div', 'rs3o-hearts')
      var cnt = el(doc, 'div', 'rs3o-count rs3o-shadow')
      body.appendChild(hearts)
      body.appendChild(cnt)
      root.appendChild(label)
      root.appendChild(body)
      container.appendChild(root)
      c = container.__rs3oLives = { root: root, label: label, hearts: hearts, cnt: cnt, shown: null, max: 0, base: null }
    }

    var max = Math.max(1, Math.min(10, count(st.maxLives) || 3))
    var lives = Math.min(max, count(st.lives))

    if (c.max !== max || c.base !== base) {
      c.hearts.textContent = ''
      for (var i = 0; i < max; i++) {
        var h = el(doc, 'div', 'rs3o-heart')
        var empty = el(doc, 'img', 'h-empty')
        empty.src = assetUrl(base, 'assets/EmptyHeart.png')
        empty.alt = ''
        empty.draggable = false
        var full = el(doc, 'img', 'h-full')
        full.src = assetUrl(base, 'assets/FullHeart.png')
        full.alt = ''
        full.draggable = false
        h.appendChild(empty)
        h.appendChild(full)
        c.hearts.appendChild(h)
      }
      c.max = max
      c.base = base
      c.shown = null
    }

    var root2 = c.root
    applyFrame(root2, cfg)
    root2.classList.toggle('dir-column', cfg.direction === 'column')
    root2.style.setProperty('--rs3o-heart', cfg.heartSize + 'px')
    root2.style.setProperty('--rs3o-gap', cfg.gap + 'px')
    root2.style.setProperty('--rs3o-empty', a3(cfg.emptyOpacity / 100))

    for (var j = 0; j < c.hearts.children.length; j++) {
      var node = c.hearts.children[j]
      var on = j < lives
      var was = c.shown == null ? on : j < c.shown
      node.classList.toggle('off', !on)
      if (animate && was !== on) {
        node.classList.remove('lost', 'gained')
        restart(node, on ? 'gained' : 'lost')
      }
    }
    c.shown = lives

    var text = typeof st.accountLabel === 'string' && st.accountLabel.trim() ? st.accountLabel.trim() : 'HCIM Lives'
    c.label.textContent = text
    c.label.hidden = !cfg.showLabel
    c.cnt.hidden = !cfg.showCount
    c.cnt.classList.toggle('zero', lives === 0)
    c.cnt.innerHTML = '<b>' + lives + '</b><span> / ' + max + '</span>'
    root2.setAttribute('aria-label', lives + ' of ' + max + ' lives')
    return root2
  }

  // ---------- Boss log ----------
  /**
   * renderLogOverlay(container, { state, config, boss, bossId, assetBase, animate }) -> root element
   * `boss` is an entry from window.RS3_BOSSES (null renders an "Unknown boss" frame for `bossId`).
   */
  function renderLogOverlay(container, opts) {
    opts = opts || {}
    var doc = container.ownerDocument || document
    ensureStyles(doc)
    var cfg = mergeOverlayConfig('log', opts.config)
    var st = opts.state && typeof opts.state === 'object' ? opts.state : {}
    var base = normBase(opts.assetBase)
    var animate = opts.animate !== false
    var boss = opts.boss && Array.isArray(opts.boss.drops) ? opts.boss : null

    var c = container.__rs3oLog
    if (!c || c.root.parentNode !== container) {
      container.textContent = ''
      var root = el(doc, 'div', 'rs3o rs3o-log')
      var head = el(doc, 'div', 'rs3o-head')
      var name = el(doc, 'div', 'rs3o-name rs3o-shadow')
      var stats = el(doc, 'div', 'rs3o-stats rs3o-shadow')
      var kc = el(doc, 'span', 'rs3o-kc')
      var rule = el(doc, 'span', 'rs3o-rule')
      var prog = el(doc, 'span', 'rs3o-prog')
      var bar = el(doc, 'i', 'rs3o-bar')
      stats.appendChild(kc)
      stats.appendChild(rule)
      stats.appendChild(prog)
      head.appendChild(name)
      head.appendChild(stats)
      head.appendChild(bar)
      var grid = el(doc, 'div', 'rs3o-grid')
      var empty = el(doc, 'div', 'rs3o-empty rs3o-shadow')
      empty.textContent = 'No drops yet'
      root.appendChild(head)
      root.appendChild(grid)
      root.appendChild(empty)
      container.appendChild(root)
      c = container.__rs3oLog = {
        root: root, head: head, name: name, stats: stats, kc: kc, rule: rule, prog: prog, bar: bar,
        grid: grid, empty: empty, bossKey: undefined, cells: {}, base: null
      }
    }

    var r = c.root
    var light = applyFrame(r, cfg)
    var accent = cfg.accentColor
    var rgb = rgbOf(accent)
    // Accent text is lifted toward white on dark cards and pressed toward ink on light ones.
    var txt = rgb.map(function (v) { return light ? Math.round(v * 0.55) : Math.round(v + (255 - v) * 0.3) })
    r.style.setProperty('--rs3o-accent', accent)
    r.style.setProperty('--rs3o-accent-rgb', rgb.join(','))
    r.style.setProperty('--rs3o-accent-text', 'rgb(' + txt.join(',') + ')')
    // Quantity numerals sit on the sprite with a black outline, so they always use the lifted tint.
    r.style.setProperty('--rs3o-qty-text', 'rgb(' + rgb.map(function (v) { return Math.round(v + (255 - v) * 0.3) }).join(',') + ')')
    r.style.setProperty('--rs3o-miss', a3(cfg.missingOpacity / 100))
    r.style.setProperty('--rs3o-slot', cfg.slotSize + 'px')
    r.style.setProperty('--rs3o-ico', Math.round(cfg.slotSize * 0.72) + 'px')
    r.style.setProperty('--rs3o-slot-r', a3(Math.min(6, cfg.borderRadius * 0.6)) + 'px')
    r.style.setProperty('--rs3o-gap', cfg.gap + 'px')
    var cellW = cfg.showItemNames ? Math.max(cfg.slotSize + 12, 60) : cfg.slotSize
    r.style.setProperty('--rs3o-cell', cellW + 'px')
    r.classList.toggle('ms-dim', cfg.missingStyle === 'dim')
    r.classList.toggle('ms-silhouette', cfg.missingStyle === 'silhouette')
    r.classList.toggle('ms-hidden', cfg.missingStyle === 'hidden')

    var key = boss ? boss.id : '?' + String(opts.bossId || '')
    var fresh = c.bossKey !== key || c.base !== base
    var swapped = fresh && c.bossKey !== undefined && c.base === base
    if (fresh) {
      c.grid.textContent = ''
      c.cells = {}
      if (boss) {
        boss.drops.forEach(function (d) {
          var cell = el(doc, 'div', 'rs3o-cell')
          cell.title = d.name
          var slot = el(doc, 'div', 'rs3o-slot')
          if (d.image) {
            var img = el(doc, 'img')
            img.src = assetUrl(base, d.image)
            img.alt = d.name
            img.draggable = false
            img.decoding = 'async'
            slot.appendChild(img)
          }
          var q = el(doc, 'span', 'rs3o-qty')
          slot.appendChild(q)
          var nm = el(doc, 'span', 'rs3o-iname rs3o-shadow')
          nm.textContent = d.name
          cell.appendChild(slot)
          cell.appendChild(nm)
          c.grid.appendChild(cell)
          c.cells[d.id] = { el: cell, qty: q, nm: nm, n: -1 }
        })
      }
      c.bossKey = key
      c.base = base
    }

    if (!boss) {
      c.name.textContent = 'Unknown boss'
      c.name.hidden = false
      c.kc.hidden = true
      c.rule.hidden = true
      c.prog.hidden = false
      c.prog.textContent = String(opts.bossId || '')
      c.bar.hidden = true
      c.head.hidden = false
      c.grid.hidden = true
      c.empty.hidden = true
      r.classList.add('is-stacked')
      r.style.minWidth = '150px'
      return r
    }

    var entry = (st.bosses && st.bosses[boss.id]) || {}
    var drops = entry.drops || {}
    var got = 0
    var hideMissing = cfg.missingStyle === 'hidden'
    boss.drops.forEach(function (d) {
      var n = count(drops[d.id])
      if (n > 0) got++
      var s = c.cells[d.id]
      if (!s) return
      s.qty.textContent = cfg.showCounts && n > 1 ? String(n) : ''
      s.nm.hidden = !cfg.showItemNames
      s.el.hidden = hideMissing && n === 0
      if (s.n === n) return
      var gained = animate && !fresh && s.n === 0 && n > 0
      s.n = n
      s.el.classList.toggle('got', n > 0)
      if (gained) restart(s.el, 'gain')
    })

    var total = boss.drops.length
    var complete = total > 0 && got >= total
    var visible = hideMissing ? got : total
    var cols = columnsFor(cfg, visible)
    r.style.setProperty('--rs3o-cols', String(cols))
    c.grid.hidden = visible === 0
    c.empty.hidden = visible !== 0

    var showName = cfg.showHeader
    var showStats = cfg.showKc || cfg.showProgress
    c.head.hidden = !showName && !showStats
    c.name.hidden = !showName
    c.head.classList.toggle('no-name', !showName)
    c.name.textContent = cfg.useShortName ? boss.shortName || boss.name : boss.name
    c.name.title = boss.name
    c.stats.hidden = !showStats
    c.kc.hidden = !cfg.showKc
    c.kc.innerHTML = 'KC <b>' + count(entry.kc).toLocaleString('en-US') + '</b>'
    c.rule.hidden = !(cfg.showKc && cfg.showProgress)
    c.prog.hidden = !cfg.showProgress
    c.prog.classList.toggle('complete', complete)
    c.prog.innerHTML = '<b>' + got + '</b> / ' + total + (complete ? CHECK : '')
    c.bar.hidden = !cfg.showProgress
    c.bar.style.setProperty('--rs3o-p', (total ? (got / total) * 100 : 0).toFixed(2) + '%')

    // Narrow grids stack the name above the stats so short names stay legible.
    var gridW = visible ? cols * cellW + (cols - 1) * cfg.gap : 0
    var stacked = showName && gridW < 236
    r.classList.toggle('is-stacked', stacked)
    r.style.minWidth = stacked ? '150px' : ''

    if (swapped && animate) restart(c.grid, 'swap')
    return r
  }

  global.RS3OverlayRenderer = {
    VERSION: VERSION,
    SCHEMA: SCHEMA,
    ACCENT_PRESETS: ACCENT_PRESETS,
    CARD_PRESETS: CARD_PRESETS,
    luminance: luminance,
    isLightColor: isLightColor,
    DEFAULT_OVERLAY_CONFIG: DEFAULT_OVERLAY_CONFIG,
    mergeOverlayConfig: mergeOverlayConfig,
    sanitizePatch: sanitizePatch,
    parseQueryOverrides: parseQueryOverrides,
    columnsFor: columnsFor,
    ensureStyles: ensureStyles,
    renderLivesOverlay: renderLivesOverlay,
    renderLogOverlay: renderLogOverlay
  }
})(typeof window !== 'undefined' ? window : this)
