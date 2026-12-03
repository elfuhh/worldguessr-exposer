// ==UserScript==
// @name         WorldGuessr exposer
// @namespace    secret
// @version      2.2
// @description  Shows the round's location, pins it on the game's own map, optional auto-pin
// @match        https://www.worldguessr.com/*
// @match        https://worldguessr.com/*
// @run-at       document-start
// @grant        none
// ==/UserScript==

// ranked duels get moderated, use singleplayer/private or expect a ban on your account
(() => {
  'use strict';

  // ---- config ----
  const kPollMs      = 400;
  const kAutoKey     = 'wgr_autopin';
  const kPosKey      = 'wgr_pos';
  const kColKey      = 'wgr_collapsed';
  const kPinHotkey   = 'KeyP';            // Alt + P = pin, Alt + H = hide/show panel
  const kHideHotkey  = 'KeyH';
  const kGeocode     = true;
  const kSettleMs    = 500;               // round must look live this long before auto-pin fires
  const kRepinGapMs  = 450;               // min gap between auto-pin attempts
  const kMaxPins     = 8;                 // per round
  const kArmTimeout  = 120000;            // give up waiting for a round to start

  // ---- capture Leaflet map instances ----
  // Map._resetView does `this._zoom = z`; setter on Object.prototype sees the instance
  const maps = new Set();
  try {
    Object.defineProperty(Object.prototype, '_zoom', {
      configurable: true,
      get() { return undefined; },
      set(v) {
        Object.defineProperty(this, '_zoom', { value: v, writable: true, configurable: true, enumerable: true });
        if (typeof this.latLngToContainerPoint === 'function' && this._container) maps.add(this);
      },
    });
  } catch (e) { console.warn('[wgr] map hook failed', e); }

  // ---- visibility helpers ----
  const visible = el => {
    if (!el || !el.isConnected) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 20 || r.height < 20) return false;
    const s = getComputedStyle(el);
    return s.display !== 'none' && s.visibility !== 'hidden' && parseFloat(s.opacity) > 0.5;
  };

  function getMap() {
    let best = null;
    for (const m of maps) {
      const c = m._container;
      if (c && c.isConnected && m._loaded && visible(c)) best = m;   // newest visible one wins
    }
    return best;
  }

  const getFrame = () => document.querySelector('iframe[src*="streetview"], iframe[src*="maps/embed"]');
  const guessBtn = () => [...document.querySelectorAll('button')]
    .find(b => /guess/i.test(b.textContent) && !/next|continue|again/i.test(b.textContent) && visible(b));
  const markerCount = m => m._container.querySelectorAll(
    '.leaflet-marker-icon, .leaflet-overlay-pane path, .leaflet-overlay-pane circle').length;

  // round is live only when street view, minimap and guess button are all on screen
  function liveMap() {
    const f = getFrame();
    if (!f || !visible(f) || !guessBtn()) return null;
    return getMap();
  }

  // ---- location from the street view embed ----
  function readLoc() {
    const f = getFrame();
    if (!f) return null;
    try {
      const raw = new URL(f.src).searchParams.get('location');
      if (!raw) return null;
      const [lat, lng] = raw.split(',').map(Number);
      if (Number.isFinite(lat) && Number.isFinite(lng)) return { lat, lng };
    } catch {}
    return null;
  }

  // ---- pin ----
  function pin(loc) {
    const m = getMap();
    if (!m || !loc) return false;
    const ll = m.unproject(m.project([loc.lat, loc.lng]));
    const cp = m.latLngToContainerPoint(ll);
    const lp = m.latLngToLayerPoint(ll);
    const r  = m._container.getBoundingClientRect();
    m.fire('click', {
      latlng: ll, layerPoint: lp, containerPoint: cp,
      originalEvent: new MouseEvent('click', { bubbles: true, clientX: r.left + cp.x, clientY: r.top + cp.y }),
    });
    return true;
  }

  // ---- reverse geocode ----
  const geoCache = new Map();
  async function lookup({ lat, lng }) {
    const k = lat.toFixed(4) + ',' + lng.toFixed(4);
    if (geoCache.has(k)) return geoCache.get(k);
    let out;
    try {
      const r = await fetch(`https://nominatim.openstreetmap.org/reverse?format=jsonv2&zoom=10&accept-language=en&lat=${lat}&lon=${lng}`);
      const j = await r.json();
      const a = j.address || {};
      const primary = a.city || a.town || a.village || a.municipality || a.county || a.state || a.region || (j.display_name || '').split(',')[0] || 'Unknown area';
      const secondary = [a.state && a.state !== primary ? a.state : null, a.country].filter(Boolean).join(', ');
      out = { primary, secondary, cc: (a.country_code || '').toUpperCase() };
    } catch { out = { primary: 'Lookup failed', secondary: 'coordinates are still exact', cc: '' }; }
    geoCache.set(k, out);
    return out;
  }

  // ---- UI (shadow DOM) ----
  const css = `
    :host { all: initial; }
    * { box-sizing: border-box; }
    .wrap {
      position: fixed; z-index: 2147483647; top: 16px; left: 16px; width: 300px;
      font: 13px/1.45 -apple-system, "Segoe UI Variable", "Segoe UI", Inter, system-ui, sans-serif;
      color: #f2f4f8; -webkit-font-smoothing: antialiased;
      opacity: 0; transform: translateY(-10px) scale(.97);
      transition: opacity .35s ease, transform .45s cubic-bezier(.2,.9,.25,1.15);
      will-change: transform, opacity;
    }
    .wrap.in { opacity: 1; transform: none; }
    .wrap.hidden { opacity: 0; transform: translateY(-8px) scale(.97); pointer-events: none; }
    .card {
      position: relative; overflow: hidden; border-radius: 18px;
      background: linear-gradient(160deg, rgba(30,34,46,.82), rgba(16,18,26,.86));
      backdrop-filter: blur(22px) saturate(1.6); -webkit-backdrop-filter: blur(22px) saturate(1.6);
      border: 1px solid rgba(255,255,255,.09);
      box-shadow: 0 18px 50px rgba(0,0,0,.45), 0 2px 8px rgba(0,0,0,.3), inset 0 1px 0 rgba(255,255,255,.06);
    }
    .card::before {
      content: ""; position: absolute; inset: -40% -20% auto auto; width: 220px; height: 220px; pointer-events: none;
      background: radial-gradient(closest-side, rgba(88,230,170,.18), transparent);
      transition: background .6s ease;
    }
    .card.live::before { background: radial-gradient(closest-side, rgba(88,230,170,.26), transparent); }
    header {
      display: flex; align-items: center; gap: 9px; padding: 12px 12px 12px 16px; cursor: grab; touch-action: none;
    }
    header:active { cursor: grabbing; }
    .dot { width: 8px; height: 8px; border-radius: 50%; background: #5b6272; transition: background .3s; position: relative; flex: none; }
    .live .dot { background: #58e6aa; }
    .live .dot::after {
      content: ""; position: absolute; inset: 0; border-radius: 50%; background: #58e6aa;
      animation: ping 1.8s cubic-bezier(0,0,.2,1) infinite;
    }
    @keyframes ping { 0% { transform: scale(1); opacity: .7; } 80%,100% { transform: scale(3); opacity: 0; } }
    .title { flex: 1; font-weight: 600; letter-spacing: .02em; font-size: 12px; text-transform: uppercase; color: #aab1c0; }
    .iconbtn {
      all: unset; cursor: pointer; width: 26px; height: 26px; border-radius: 8px; display: grid; place-items: center;
      color: #aab1c0; transition: background .2s, color .2s, transform .2s;
    }
    .iconbtn:hover { background: rgba(255,255,255,.08); color: #fff; }
    .iconbtn:active { transform: scale(.92); }
    .iconbtn svg { width: 14px; height: 14px; transition: transform .35s cubic-bezier(.2,.9,.25,1); }
    .collapsed .chev { transform: rotate(180deg); }
    .body { display: grid; grid-template-rows: 1fr; transition: grid-template-rows .4s cubic-bezier(.2,.9,.25,1); }
    .collapsed .body { grid-template-rows: 0fr; }
    .inner { overflow: hidden; min-height: 0; }
    .pad { padding: 2px 16px 16px; }
    .place { display: flex; align-items: center; gap: 8px; }
    .primary { font-size: 20px; font-weight: 650; letter-spacing: -.01em; line-height: 1.15; word-break: break-word; }
    .cc {
      flex: none; font-size: 10px; font-weight: 700; letter-spacing: .08em; padding: 3px 6px; border-radius: 6px;
      background: rgba(88,230,170,.14); color: #7df0bd; display: none;
    }
    .cc.show { display: inline-block; }
    .secondary { color: #9aa2b3; margin-top: 3px; min-height: 18px; word-break: break-word; }
    .coords {
      all: unset; cursor: pointer; margin-top: 12px; display: flex; align-items: center; justify-content: space-between; gap: 8px;
      width: 100%; padding: 8px 10px; border-radius: 10px; background: rgba(255,255,255,.045);
      border: 1px solid rgba(255,255,255,.06); transition: background .2s, border-color .2s, transform .15s;
    }
    .coords:hover { background: rgba(255,255,255,.08); border-color: rgba(255,255,255,.12); }
    .coords:active { transform: scale(.985); }
    .coords span { font: 12px ui-monospace, "SF Mono", Consolas, monospace; color: #cfd5e2; }
    .coords small { color: #6f7788; font-size: 11px; transition: color .2s; }
    .coords.copied small { color: #7df0bd; }
    .actions { display: flex; align-items: center; gap: 12px; margin-top: 14px; }
    .pin {
      all: unset; cursor: pointer; flex: 1; text-align: center; padding: 10px 0; border-radius: 12px; font-weight: 650; font-size: 13px;
      color: #07140e; background: linear-gradient(135deg, #6af2b8, #3fd08f); position: relative; overflow: hidden;
      box-shadow: 0 6px 18px rgba(63,208,143,.28), inset 0 1px 0 rgba(255,255,255,.35);
      transition: transform .18s, box-shadow .25s, filter .2s, background .3s;
    }
    .pin:hover { transform: translateY(-1px); box-shadow: 0 10px 24px rgba(63,208,143,.36), inset 0 1px 0 rgba(255,255,255,.35); filter: brightness(1.05); }
    .pin:active { transform: translateY(0) scale(.97); }
    .pin[disabled] { filter: grayscale(.9) brightness(.7); cursor: default; box-shadow: none; transform: none; }
    .pin.fail { background: linear-gradient(135deg, #ff8e8e, #f0586a); box-shadow: 0 6px 18px rgba(240,88,106,.3); }
    .pin .ripple {
      position: absolute; border-radius: 50%; background: rgba(255,255,255,.5); transform: scale(0); pointer-events: none;
      animation: rip .6s ease-out forwards;
    }
    @keyframes rip { to { transform: scale(4); opacity: 0; } }
    .toggle { all: unset; cursor: pointer; display: flex; align-items: center; gap: 8px; color: #aab1c0; font-size: 12px; transition: color .2s; }
    .toggle:hover { color: #fff; }
    .track {
      width: 36px; height: 20px; border-radius: 20px; background: rgba(255,255,255,.12); position: relative;
      transition: background .3s; flex: none;
    }
    .knob {
      position: absolute; top: 2px; left: 2px; width: 16px; height: 16px; border-radius: 50%; background: #fff;
      box-shadow: 0 2px 6px rgba(0,0,0,.35); transition: transform .35s cubic-bezier(.3,1.5,.5,1);
    }
    .toggle[aria-checked="true"] .track { background: #3fd08f; }
    .toggle[aria-checked="true"] .knob { transform: translateX(16px); }
    .toggle[aria-checked="true"] { color: #e6fff5; }
    .skel {
      color: transparent !important; border-radius: 6px; user-select: none;
      background: linear-gradient(90deg, rgba(255,255,255,.06) 25%, rgba(255,255,255,.14) 50%, rgba(255,255,255,.06) 75%);
      background-size: 200% 100%; animation: shimmer 1.2s linear infinite;
    }
    @keyframes shimmer { to { background-position: -200% 0; } }
    .hint { margin-top: 12px; color: #596072; font-size: 11px; text-align: center; }
    kbd { font: 10px ui-monospace, Consolas, monospace; padding: 1px 5px; border-radius: 4px; background: rgba(255,255,255,.07); color: #8b93a5; }
    @media (prefers-reduced-motion: reduce) { * { animation: none !important; transition-duration: .01ms !important; } }
  `;

  const html = `
    <div class="wrap" id="wrap">
      <div class="card" id="card">
        <header id="drag">
          <span class="dot"></span>
          <span class="title" id="status">waiting for round</span>
          <button class="iconbtn" id="collapse" title="Collapse">
            <svg class="chev" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 10l4-4 4 4"/></svg>
          </button>
        </header>
        <div class="body"><div class="inner"><div class="pad">
          <div class="place"><div class="primary" id="primary">-</div><span class="cc" id="cc"></span></div>
          <div class="secondary" id="secondary"></div>
          <button class="coords" id="coords" title="Click to copy"><span id="coordText">-- , --</span><small id="copyHint">copy</small></button>
          <div class="actions">
            <button class="pin" id="pin" disabled>Pin location</button>
            <button class="toggle" id="auto" role="switch" aria-checked="false"><span class="track"><span class="knob"></span></span>auto</button>
          </div>
          <div class="hint"><kbd>Alt</kbd> + <kbd>P</kbd> pin &nbsp; <kbd>Alt</kbd> + <kbd>H</kbd> hide</div>
        </div></div></div>
      </div>
    </div>`;

  let $ = {}, cur = null, curKey = '', autoOn = localStorage.getItem(kAutoKey) === '1';
  const ease = 'cubic-bezier(.2,.8,.2,1)';
  const setStatus = t => { if ($.status) $.status.textContent = t; };

  function swapText(el, text) {
    el.classList.remove('skel');
    el.textContent = text;
    el.animate([{ opacity: 0, transform: 'translateY(5px)' }, { opacity: 1, transform: 'none' }], { duration: 300, easing: ease });
  }
  function setLoading(on) {
    for (const el of [$.primary, $.secondary]) {
      el.classList.toggle('skel', on);
      if (on) el.textContent = el === $.primary ? 'Locating somewhere' : 'resolving the place name';
    }
    if (on) $.cc.classList.remove('show');
  }
  function ripple(e) {
    const b = $.pin, r = b.getBoundingClientRect(), s = Math.max(r.width, r.height);
    const d = document.createElement('span');
    d.className = 'ripple';
    d.style.cssText = `width:${s}px;height:${s}px;left:${e.clientX - r.left - s / 2}px;top:${e.clientY - r.top - s / 2}px`;
    b.appendChild(d); setTimeout(() => d.remove(), 650);
  }
  function flashPin(ok, label) {
    $.pin.classList.toggle('fail', !ok);
    $.pin.textContent = label;
    $.pin.animate(ok
      ? [{ transform: 'scale(1)' }, { transform: 'scale(1.04)' }, { transform: 'scale(1)' }]
      : [{ transform: 'translateX(0)' }, { transform: 'translateX(-5px)' }, { transform: 'translateX(5px)' }, { transform: 'translateX(0)' }],
      { duration: 380, easing: ease });
    setTimeout(() => { $.pin.classList.remove('fail'); $.pin.textContent = 'Pin location'; }, 1400);
  }
  function doPin() {
    const ok = pin(cur);
    flashPin(ok, ok ? 'Pinned' : 'Map not ready');
    return ok;
  }

  // ---- auto-pin: wait for the round to be live, pin, keep guarding until the round ends ----
  let armId = 0;

  function armAuto() {
    const id = ++armId, key = curKey, t0 = Date.now();
    let readySince = 0, lastPin = 0, pins = 0, confirmed = false;
    const alive = () => id === armId && autoOn && curKey === key;

    setStatus('waiting for round to start');

    const loop = () => {
      if (!alive()) return;
      const now = Date.now();
      const m = liveMap();

      if (!m) {
        readySince = 0;
        if (confirmed && !guessBtn()) { setStatus('round over'); return; }   // guessed / results screen, done
        if (now - t0 < kArmTimeout) setTimeout(loop, 150);
        else setStatus('auto-pin timed out');
        return;
      }

      if (!readySince) readySince = now;
      if (now - readySince < kSettleMs) { setTimeout(loop, 100); return; }   // let the round finish starting

      const hasPin = markerCount(m) > 0;
      if (hasPin) {
        if (!confirmed) {
          confirmed = true;
          setStatus('auto-pinned');
          $.pin.animate([{ transform: 'scale(1)' }, { transform: 'scale(1.04)' }, { transform: 'scale(1)' }], { duration: 380, easing: ease });
        }
      } else if (now - lastPin >= kRepinGapMs) {
        if (pins >= kMaxPins) { setStatus('pin unverified'); return; }
        pins++; lastPin = now;
        confirmed = false;                                                   // pin got wiped, or never landed
        pin(cur);
        setStatus(pins > 1 ? `re-pinning (${pins})` : 'pinning');
      }
      setTimeout(loop, 200);
    };
    loop();
  }

  function setAuto(v) {
    autoOn = v;
    $.auto.setAttribute('aria-checked', String(v));
    localStorage.setItem(kAutoKey, v ? '1' : '0');
    if (v && cur) armAuto(); else { armId++; if (cur) setStatus('round detected'); }
  }

  function buildUI() {
    const host = document.createElement('div');
    host.id = 'wgr-reveal-host';
    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = `<style>${css}</style>${html}`;
    document.documentElement.appendChild(host);
    for (const id of ['wrap', 'card', 'drag', 'status', 'collapse', 'primary', 'cc', 'secondary', 'coords', 'coordText', 'copyHint', 'pin', 'auto'])
      $[id] = root.getElementById(id);

    // restore position + collapsed
    try {
      const p = JSON.parse(localStorage.getItem(kPosKey) || 'null');
      if (p) { $.wrap.style.left = Math.min(p.x, innerWidth - 80) + 'px'; $.wrap.style.top = Math.min(p.y, innerHeight - 60) + 'px'; }
    } catch {}
    if (localStorage.getItem(kColKey) === '1') $.card.classList.add('collapsed');
    requestAnimationFrame(() => requestAnimationFrame(() => $.wrap.classList.add('in')));

    $.auto.setAttribute('aria-checked', String(autoOn));
    $.auto.onclick = () => setAuto(!autoOn);
    $.pin.onclick = e => { ripple(e); doPin(); };
    $.collapse.onclick = e => {
      e.stopPropagation();
      const c = $.card.classList.toggle('collapsed');
      localStorage.setItem(kColKey, c ? '1' : '0');
    };
    $.coords.onclick = async () => {
      if (!cur) return;
      try { await navigator.clipboard.writeText(`${cur.lat}, ${cur.lng}`); } catch {}
      $.coords.classList.add('copied'); $.copyHint.textContent = 'copied';
      setTimeout(() => { $.coords.classList.remove('copied'); $.copyHint.textContent = 'copy'; }, 1200);
    };

    // drag (pointer events, clamped to viewport)
    let ox = 0, oy = 0, dragging = false;
    $.drag.addEventListener('pointerdown', e => {
      if (e.target.closest('.iconbtn')) return;
      dragging = true; $.drag.setPointerCapture(e.pointerId);
      const r = $.wrap.getBoundingClientRect(); ox = e.clientX - r.left; oy = e.clientY - r.top;
    });
    $.drag.addEventListener('pointermove', e => {
      if (!dragging) return;
      const x = Math.max(8, Math.min(innerWidth - $.wrap.offsetWidth - 8, e.clientX - ox));
      const y = Math.max(8, Math.min(innerHeight - 56, e.clientY - oy));
      $.wrap.style.left = x + 'px'; $.wrap.style.top = y + 'px';
    });
    const end = () => {
      if (!dragging) return; dragging = false;
      localStorage.setItem(kPosKey, JSON.stringify({ x: parseFloat($.wrap.style.left), y: parseFloat($.wrap.style.top) }));
    };
    $.drag.addEventListener('pointerup', end);
    $.drag.addEventListener('pointercancel', end);

    // hotkeys
    addEventListener('keydown', e => {
      if (!e.altKey || e.ctrlKey || e.metaKey) return;
      if (e.code === kPinHotkey) {
        e.preventDefault();
        if (cur) { const r = $.pin.getBoundingClientRect(); ripple({ clientX: r.left + 20, clientY: r.top + 10 }); doPin(); }
      }
      if (e.code === kHideHotkey) { e.preventDefault(); $.wrap.classList.toggle('hidden'); }
    });
  }

  // ---- main loop ----
  async function tick() {
    const loc = readLoc();
    if (!loc) {
      armId++;                                           // frame gone, kill any pending auto-pin
      if (cur) {
        cur = null; curKey = '';
        $.card.classList.remove('live'); setStatus('waiting for round');
        $.pin.disabled = true; $.cc.classList.remove('show');
        swapText($.primary, '-'); swapText($.secondary, ''); $.coordText.textContent = '-- , --';
      }
      return;
    }
    const key = loc.lat + ',' + loc.lng;
    if (key === curKey) return;
    curKey = key; cur = loc;
    $.card.classList.add('live'); setStatus('round detected'); $.pin.disabled = false;
    $.coordText.textContent = `${loc.lat.toFixed(6)}, ${loc.lng.toFixed(6)}`;
    $.coordText.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 300, easing: ease });
    if (autoOn) armAuto();
    if (!kGeocode) { swapText($.primary, 'Location locked'); swapText($.secondary, ''); return; }
    setLoading(true);
    const g = await lookup(loc);
    if (curKey !== key) return;
    setLoading(false);
    swapText($.primary, g.primary);
    swapText($.secondary, g.secondary);
    if (g.cc) { $.cc.textContent = g.cc; $.cc.classList.add('show'); }
  }

  function start() { buildUI(); setInterval(tick, kPollMs); }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();