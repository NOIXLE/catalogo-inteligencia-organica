/* Artbook viewer - no framework or build step. */
'use strict';

// EDIT THESE VALUES to customize your reader. Hosted: artbook.pdf loads automatically. Local: book-data.js loads automatically.
const CONFIG = {
  pdf: './artbook.pdf',
  pdfjsBase: 'https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/',
  turnMs: 650,
  rotatePrompt: true,
  maxPixelRatio: 2,
  maxPagePixels: 2400000,
  cachePages: 8,
  maxZoom: 8,               // Maximum magnification over the fitted size.
  doubleTapZoom: 2.5,       // Zoom level for double tap / double click.
  zoomStep: 1.6,            // Factor for the +/− buttons and keys.
  maxDetailPixelRatio: 3,   // Sharpness of zoomed details on high-DPI screens.
  maxDetailPixels: 6000000, // Memory cap for each page's zoomed detail.
};

const LOCAL = location.protocol === 'file:';
const $ = id => document.getElementById(id);
const ui = {
  reader: $('reader'), stage: $('stage'), book: $('book'),
  left: $('left-page'), right: $('right-page'), leaf: $('leaf'),
  front: $('leaf-front'), back: $('leaf-back'),
  prev: $('prev'), next: $('next'), label: $('page-label'), progress: $('progress'),
  status: $('status'), statusText: $('status-text'), retry: $('retry'),
  orientation: $('orientation'), continuePortrait: $('continue-portrait'),
  download: $('download-pdf'),
  layer: $('zoom-layer'), zoomIn: $('zoom-in'), zoomOut: $('zoom-out'), badge: $('zoom-badge'),
};
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
const smallPortrait = matchMedia('(orientation: portrait) and (max-width: 700px)');
let pdf, spreads = [], current = 0, pageRatio = 0.75;
let pageWidth = 0, pageHeight = 0, busy = true, failed = false, portraitAccepted = false;
let resizePending = false, resizeTimer;
let previewPages = null, localData = null, pdfjsPromise = null;
let previewTarget = null, pendingSeek = null, activeTarget = null, downloadUrl = null;
const cache = new Map(); // Only nearby rendered pages, not the whole PDF.

// PDF page numbers are 1-based. null = no page; 0 = a virtual blank page.
// In an odd-length PDF, a virtual blank keeps the final cover on its own.
function buildSpreads(total) {
  const result = [{ left: null, right: 1, view: 'front' }];
  if (total === 1) return result;
  for (let n = 2; n < total; n += 2) {
    result.push({ left: n, right: n + 1 < total ? n + 1 : 0, view: 'spread' });
  }
  result.push({ left: total, right: null, view: 'back' });
  return result;
}

function setStatus(message, error = false) {
  ui.statusText.textContent = message;
  ui.status.classList.toggle('error', error);
  ui.retry.hidden = !error;
  ui.status.hidden = !message;
}

function updateOrientation() {
  if (!smallPortrait.matches) portraitAccepted = false;
  const show = CONFIG.rotatePrompt && smallPortrait.matches && !portraitAccepted && !failed && !!pdf;
  ui.orientation.hidden = !show;
  ui.reader.inert = show;
}

// Fit a two-page spread to the viewport. Never stretch or crop artwork.
function fitBook() {
  const margin = ui.stage.clientWidth < 700 || ui.stage.clientHeight < 520 ? 12 : 28;
  const w = Math.max(1, ui.stage.clientWidth - margin * 2);
  const h = Math.max(1, ui.stage.clientHeight - margin * 2);
  pageWidth = Math.max(1, Math.min(w / 2, h * pageRatio));
  pageHeight = pageWidth / pageRatio;
  ui.book.style.setProperty('--page-width', `${pageWidth}px`);
  ui.book.style.setProperty('--page-height', `${pageHeight}px`);
  return renderSize();
}

function renderSize() {
  const dpr = Math.min(devicePixelRatio || 1, CONFIG.maxPixelRatio);
  // Bucket dimensions so small viewport changes do not cause another PDF render.
  const bucket = n => Math.max(128, Math.ceil(n / 128) * 128);
  return { width: bucket(pageWidth * dpr), height: bucket(pageHeight * dpr) };
}

function cacheKey(n, size) { return `${n}:${size.width}x${size.height}`; }

// Use PDF.js to rasterize a single page at high DPI into a lossless PNG.
// Limit decoded pixel count to avoid exhausting mobile memory.
async function renderPage(n, size) {
  // The bundled sample has pre-rendered pages for truly offline direct opening.
  if (previewPages) return previewPages[n - 1];
  const pdfDocument = pdf;
  const page = await pdfDocument.getPage(n);
  const original = page.getViewport({ scale: 1 });
  const scale = Math.min(
    size.width / original.width,
    size.height / original.height,
    Math.sqrt(CONFIG.maxPagePixels / (original.width * original.height))
  );
  const viewport = page.getViewport({ scale });
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.ceil(viewport.width));
  canvas.height = Math.max(1, Math.ceil(viewport.height));
  try {
    await page.render({
      canvasContext: canvas.getContext('2d', { alpha: false }), viewport,
      background: '#ffffff',
    }).promise;
    const blob = await new Promise((resolve, reject) => {
      canvas.toBlob(result => result ? resolve(result) : reject(new Error('No se pudo renderizar la página')), 'image/png');
    });
    const url = URL.createObjectURL(blob);
    const image = new Image();
    image.src = url;
    try {
      if (image.decode) await image.decode();
      else await new Promise((resolve, reject) => {
        if (image.complete) return image.naturalWidth ? resolve() : reject(new Error('No se pudo mostrar la imagen de la página'));
        image.onload = resolve; image.onerror = reject;
      });
    } catch (error) { URL.revokeObjectURL(url); throw error; }
    return url;
  } finally {
    canvas.width = canvas.height = 0;
  }
}

function getImage(n, size) {
  const key = cacheKey(n, size);
  if (cache.has(key)) {
    const entry = cache.get(key);
    cache.delete(key); cache.set(key, entry); // LRU ordering
    return entry.promise;
  }
  const entry = { url: null, promise: null };
  entry.promise = renderPage(n, size).then(url => {
    if (cache.get(key) !== entry) {
      URL.revokeObjectURL(url);
      throw new Error('El documento cambió');
    }
    entry.url = url;
    return url;
  }).catch(error => { if (cache.get(key) === entry) cache.delete(key); throw error; });
  cache.set(key, entry);
  return entry.promise;
}

function trimCache() {
  // Preserve URLs currently displayed, plus any in-flight renders.
  const visible = new Set([...ui.book.querySelectorAll('img')].map(img => img.src));
  for (const [key, entry] of cache) {
    if (cache.size <= CONFIG.cachePages) break;
    if (!entry.url || visible.has(entry.url)) continue;
    URL.revokeObjectURL(entry.url);
    cache.delete(key);
  }
}

async function loadImages(numbers, size) {
  const pages = [...new Set(numbers.filter(n => n > 0))];
  return new Map(await Promise.all(pages.map(async n => [n, await getImage(n, size)])));
}

// Keep one spread on either side ready, loading sequentially to limit memory.
let preloadGeneration = 0;
async function preload() {
  const generation = ++preloadGeneration;
  const size = renderSize();
  const nearby = [spreads[current + 1], spreads[current - 1]].filter(Boolean);
  for (const spread of nearby) {
    for (const n of [spread.left, spread.right]) {
      if (generation !== preloadGeneration || busy || failed) return;
      if (n > 0) {
        try { await getImage(n, size); } catch (_) { /* A later turn can retry. */ }
        // Avoid eviction while a foreground turn is collecting images.
        if (!busy && generation === preloadGeneration) trimCache();
      }
    }
  }
}

function paint(element, n, images) {
  element.replaceChildren();
  element.hidden = n === null;
  element.dataset.page = n > 0 ? String(n) : '';
  if (n === null) { element.removeAttribute('aria-label'); return; }
  element.setAttribute('aria-label', n === 0 ? 'Página en blanco' : `Página ${n}`);
  if (n === 0) return;
  const img = document.createElement('img');
  img.alt = `Página ${n} del PDF`;
  img.draggable = false;
  img.src = images.get(n);
  element.append(img);
}

function setView(spread) {
  ui.book.dataset.view = spread.view;
  // Center a single cover; the spine moves smoothly as the book opens/closes.
  const shift = spread.view === 'front' ? -0.5 : spread.view === 'back' ? 0.5 : 0;
  ui.book.style.setProperty('--shift', `calc(var(--page-width) * ${shift})`);
}

function showSpread(spread, images) {
  ui.book.classList.remove('turning');
  ui.leaf.hidden = true;
  ui.leaf.className = 'leaf';
  ui.front.replaceChildren(); ui.back.replaceChildren();
  paint(ui.left, spread.left, images);
  paint(ui.right, spread.right, images);
  setView(spread);
  ui.book.hidden = false;
}

function pageLabel(index) {
  const spread = spreads[index];
  const numbers = [spread.left, spread.right].filter(n => n > 0);
  const prefix = spread.view === 'front' ? 'Portada · ' : spread.view === 'back' ? 'Contraportada · ' : numbers.length === 1 ? 'Página ' : 'Páginas ';
  return `${prefix}${numbers.join('–')} de ${pdf.numPages}`;
}

function updateControls() {
  ui.prev.disabled = busy || failed || current === 0;
  ui.next.disabled = busy || failed || current >= spreads.length - 1;
  ui.progress.disabled = failed || !pdf || spreads.length <= 1;
  updateZoomControls();
  if (!pdf || !spreads.length || failed) return;
  const index = previewTarget ?? pendingSeek ?? activeTarget ?? current;
  const last = spreads.length - 1;
  const label = pageLabel(index);
  ui.progress.max = String(Math.max(1, last));
  ui.progress.value = String(index);
  ui.progress.style.setProperty('--fill', `${last ? index / last * 100 : 100}%`);
  ui.progress.setAttribute('aria-valuetext', label);
  ui.label.textContent = label;
  ui.label.title = label;
}

// Dragging previews the destination. Releasing jumps directly to that spread.
// Keep only the latest requested destination if rendering is already underway.
function requestSeek(index) {
  previewTarget = null;
  if (failed || !pdf || !spreads.length) return;
  pendingSeek = Math.max(0, Math.min(spreads.length - 1, index));
  updateControls();
  if (!busy) settleNavigation();
}

function settleNavigation() {
  if (busy || failed) return;
  if (resizePending) { refreshSize(); return; }
  if (!ui.orientation.hidden) return;
  if (pendingSeek !== null) {
    const target = pendingSeek;
    pendingSeek = null;
    if (target !== current) { goTo(target, false); return; }
    updateControls();
  }
  preload();
}

// Wait for the real CSS animation, with a timeout for background tabs.
function waitForTurn() {
  return new Promise(resolve => {
    let timer;
    const done = event => {
      if (event && event.target !== ui.leaf) return;
      clearTimeout(timer);
      ui.leaf.removeEventListener('animationend', done);
      resolve();
    };
    ui.leaf.addEventListener('animationend', done);
    timer = setTimeout(done, CONFIG.turnMs + 150);
  });
}

function turn(direction) {
  if (busy || failed) return;
  previewTarget = null;
  goTo(current + direction, true);
}

async function goTo(target, animate) {
  const direction = target - current;
  if (busy || failed || target === current || target < 0 || target >= spreads.length || !ui.orientation.hidden) return;
  clearTimeout(tapTimer);
  resetZoom(false); // Every new spread starts at the fitted size.
  activeTarget = target;
  busy = true; ++preloadGeneration; updateControls();
  const from = spreads[current], to = spreads[target];
  try {
    const flip = animate && Math.abs(direction) === 1 && !reducedMotion.matches;
    const numbers = flip ? [from.left, from.right, to.left, to.right] : [to.left, to.right];
    const images = await loadImages(numbers, renderSize());
    if (flip) {
      // The moving sheet has two different PDF pages on its front and back.
      if (direction > 0) {
        paint(ui.left, from.left, images); paint(ui.right, to.right, images);
        paint(ui.front, from.right, images); paint(ui.back, to.left, images);
        ui.leaf.className = 'leaf forward';
      } else {
        paint(ui.left, to.left, images); paint(ui.right, from.right, images);
        paint(ui.front, from.left, images); paint(ui.back, to.right, images);
        ui.leaf.className = 'leaf backward';
      }
      ui.leaf.hidden = false;
      ui.book.classList.add('turning');
      void ui.book.offsetWidth; // Commit the starting position before animating.
      const animation = waitForTurn();
      setView(to);
      ui.leaf.classList.add('flipping');
      await animation;
    }
    current = target;
    showSpread(to, images);
    setStatus('');
  } catch (error) {
    console.error(error);
    failed = true;
    setStatus('No se pudo mostrar una página del PDF. Intenta abrir el libro de nuevo.', true);
  } finally {
    activeTarget = null; busy = false; updateControls(); trimCache();
    settleNavigation();
  }
}

async function refreshSize() {
  if (!pdf || failed) return;
  if (busy) { resizePending = true; return; }
  resizePending = false; busy = true; ++preloadGeneration;
  stopMotion(); clearDetail();
  updateControls();
  try {
    const spread = spreads[current];
    const size = fitBook();
    const images = await loadImages([spread.left, spread.right], size);
    showSpread(spread, images);
    // Keep the zoom level across viewport changes, within the new bounds.
    applyZoom(zoom);
  } catch (error) {
    console.error(error);
    failed = true;
    setStatus('No se pudo ajustar el tamaño del libro. Intenta abrirlo de nuevo.', true);
  } finally {
    busy = false; updateControls(); trimCache();
    if (zoomed()) scheduleDetail();
    settleNavigation();
  }
}

function onResize() {
  updateOrientation();
  if (!pdf || failed) return;
  // Update after the browser settles on its new orientation/viewport size.
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(refreshSize, 140);
}

ui.prev.addEventListener('click', () => turn(-1));
ui.next.addEventListener('click', () => turn(1));
ui.retry.addEventListener('click', openBook);
ui.progress.addEventListener('input', () => {
  previewTarget = Number(ui.progress.value);
  updateControls();
});
ui.progress.addEventListener('change', () => requestSeek(Number(ui.progress.value)));
ui.progress.addEventListener('pointercancel', () => { previewTarget = null; updateControls(); });
ui.progress.addEventListener('pointerup', () => {
  // If the value returns to its starting point, the browser may omit change.
  setTimeout(() => { if (previewTarget !== null) { previewTarget = null; updateControls(); } }, 0);
});
ui.continuePortrait.addEventListener('click', () => { portraitAccepted = true; updateOrientation(); settleNavigation(); });
window.addEventListener('resize', onResize);
if (smallPortrait.addEventListener) smallPortrait.addEventListener('change', onResize);
else smallPortrait.addListener(onResize);
window.addEventListener('keydown', event => {
  if (event.altKey || event.ctrlKey || event.metaKey || event.target === ui.progress) return;
  const key = event.key;
  if (key === '+' || key === '=') { event.preventDefault(); zoomStep(CONFIG.zoomStep); return; }
  if (key === '-' || key === '_') { event.preventDefault(); zoomStep(1 / CONFIG.zoomStep); return; }
  if (key === '0' || (key === 'Escape' && zoomed())) { event.preventDefault(); resetZoom(true); return; }
  if (event.shiftKey) return;
  // Zoomed: arrows move around the artwork. Fitted: left/right turn pages.
  const pan = { ArrowLeft: [1, 0], ArrowRight: [-1, 0], ArrowUp: [0, 1], ArrowDown: [0, -1] }[key];
  if (!pan) return;
  if (zoomed()) {
    event.preventDefault();
    const step = Math.min(ui.stage.clientWidth, ui.stage.clientHeight) * 0.25;
    animateZoom({ s: zoom.s, x: zoom.x + pan[0] * step, y: zoom.y + pan[1] * step }, 160);
  } else if (key === 'ArrowRight' || key === 'ArrowLeft') {
    event.preventDefault(); turn(key === 'ArrowRight' ? 1 : -1);
  }
});

/* ---------- Zoom and pan ----------
 * The zoom layer is scaled with a CSS transform for smooth, immediate feedback.
 * Once a gesture settles, PDF.js re-renders only the visible part of each page
 * at the current magnification, so fine detail stays sharp at any zoom level
 * without rasterizing whole pages at huge sizes. */
const zoom = { s: 1, x: 0, y: 0 }; // Scale and offset (px) from the stage center.
const pointers = new Map();
let touch = null, pinch = null, safariGesture = null, lastTap = null;
let tapTimer = 0, motionFrame = 0, badgeTimer = 0, detailTimer = 0, detailGeneration = 0;
const detailTasks = new Set();
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

function zoomed() { return zoom.s > 1.001; }
function canZoom() { return !!pdf && !failed && !busy && !ui.book.hidden && ui.orientation.hidden; }

function stageCenter() {
  const r = ui.stage.getBoundingClientRect();
  return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
}

// Keep the artwork covering the stage: no panning past its edges.
function bounded({ s, x, y }) {
  const width = (ui.book.dataset.view === 'spread' ? 2 : 1) * pageWidth * s;
  const height = pageHeight * s;
  const mx = Math.max(0, (width - ui.stage.clientWidth) / 2);
  const my = Math.max(0, (height - ui.stage.clientHeight) / 2);
  return { s, x: clamp(x, -mx, mx), y: clamp(y, -my, my) };
}

// The new zoom state that keeps the given screen point fixed under the finger/cursor.
function zoomAround(clientX, clientY, s, base = zoom) {
  const c = stageCenter();
  const px = clientX - c.x, py = clientY - c.y, k = s / base.s;
  return { s, x: px - (px - base.x) * k, y: py - (py - base.y) * k };
}

function applyZoom(next) {
  const previous = zoom.s;
  const z = bounded(next);
  if (Math.abs(z.s - 1) < 0.001 && Math.abs(z.x) < 0.5 && Math.abs(z.y) < 0.5) Object.assign(z, { s: 1, x: 0, y: 0 });
  Object.assign(zoom, z);
  ui.layer.style.transform = z.s === 1 && !z.x && !z.y ? '' : `translate(${z.x}px, ${z.y}px) scale(${z.s})`;
  ui.stage.classList.toggle('zoomed', zoomed());
  updateZoomControls();
  if (Math.abs(previous - z.s) > 0.001) showBadge();
}

function updateZoomControls() {
  ui.zoomOut.disabled = !zoomed();
  ui.zoomIn.disabled = !canZoom() || zoom.s >= CONFIG.maxZoom - 0.001;
}

function showBadge() {
  ui.badge.textContent = `${Math.round(zoom.s * 100)} %`;
  ui.badge.classList.add('visible');
  clearTimeout(badgeTimer);
  badgeTimer = setTimeout(() => ui.badge.classList.remove('visible'), 900);
}

// While moving, let the browser composite cheaply; sharpen once it settles.
function beginMotion() {
  ui.layer.style.willChange = 'transform';
  cancelDetail();
}
function stopMotion() { cancelAnimationFrame(motionFrame); motionFrame = 0; }
function settle() {
  ui.layer.style.willChange = '';
  if (zoomed()) scheduleDetail(60); else clearDetail();
}

function animateZoom(target, ms = 260) {
  stopMotion();
  const to = bounded({ s: clamp(target.s, 1, CONFIG.maxZoom), x: target.x, y: target.y });
  if (reducedMotion.matches) { applyZoom(to); settle(); return; }
  const from = { ...zoom }, start = performance.now();
  beginMotion();
  const step = now => {
    const t = Math.min(1, (now - start) / ms), e = 1 - Math.pow(1 - t, 3);
    applyZoom({
      s: from.s * Math.pow(to.s / from.s, e),
      x: from.x + (to.x - from.x) * e,
      y: from.y + (to.y - from.y) * e,
    });
    if (t < 1) motionFrame = requestAnimationFrame(step);
    else { motionFrame = 0; settle(); }
  };
  motionFrame = requestAnimationFrame(step);
}

function resetZoom(animate) {
  if (animate && zoomed()) { animateZoom({ s: 1, x: 0, y: 0 }); return; }
  stopMotion();
  applyZoom({ s: 1, x: 0, y: 0 });
  ui.layer.style.willChange = '';
  clearDetail();
}

function zoomStep(factor) {
  if (!canZoom()) return;
  const c = stageCenter();
  const s = clamp(zoom.s * factor, 1, CONFIG.maxZoom);
  if (s < 1.02) resetZoom(true); else animateZoom(zoomAround(c.x, c.y, s));
}

// Continue a pan with momentum after a flick, slowing down naturally.
function fling(samples) {
  const now = performance.now();
  const recent = samples.filter(p => now - p.t < 100);
  const a = recent[0], b = recent[recent.length - 1];
  if (reducedMotion.matches || !a || b.t - a.t < 10 || now - b.t > 60) { settle(); return; }
  let vx = (b.x - a.x) / (b.t - a.t), vy = (b.y - a.y) / (b.t - a.t);
  if (Math.hypot(vx, vy) < 0.25) { settle(); return; }
  let last = now;
  const step = time => {
    const dt = Math.min(32, time - last); last = time;
    const before = { x: zoom.x, y: zoom.y };
    applyZoom({ s: zoom.s, x: zoom.x + vx * dt, y: zoom.y + vy * dt });
    if (zoom.x === before.x) vx = 0; // Stop at the artwork's edges.
    if (zoom.y === before.y) vy = 0;
    const decay = Math.pow(0.994, dt);
    vx *= decay; vy *= decay;
    if (Math.hypot(vx, vy) < 0.02) { motionFrame = 0; settle(); return; }
    motionFrame = requestAnimationFrame(step);
  };
  beginMotion();
  motionFrame = requestAnimationFrame(step);
}

function pinchInfo() {
  const [a, b] = [...pointers.values()];
  return { dist: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)), x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
}

// Single tap turns the page (when not zoomed); double tap toggles zoom.
function handleTap(x, y, side) {
  const now = performance.now();
  if (lastTap && now - lastTap.t < 300 && Math.hypot(x - lastTap.x, y - lastTap.y) < 40) {
    clearTimeout(tapTimer); lastTap = null;
    if (zoomed()) resetZoom(true);
    else if (canZoom()) animateZoom(zoomAround(x, y, CONFIG.doubleTapZoom));
    return;
  }
  lastTap = { t: now, x, y };
  clearTimeout(tapTimer);
  if (!zoomed() && side) tapTimer = setTimeout(() => turn(side), 300);
}

// One pointer: tap, swipe to turn (fitted) or drag to pan (zoomed).
// Two pointers: pinch to zoom around the fingers, and move them to pan.
ui.stage.addEventListener('pointerdown', event => {
  if (!pdf || failed || ui.book.hidden) return;
  if (event.pointerType === 'mouse' && event.button !== 0) return;
  stopMotion();
  pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
  try { ui.stage.setPointerCapture(event.pointerId); } catch (_) { /* Not critical. */ }
  if (pointers.size === 1) {
    const slot = event.target.closest('.slot');
    touch = {
      id: event.pointerId, x: event.clientX, y: event.clientY, t: performance.now(),
      side: slot ? (slot === ui.left ? -1 : 1) : 0, start: { ...zoom },
      panning: false, noTap: false, samples: [],
    };
  } else if (pointers.size === 2 && canZoom()) {
    clearTimeout(tapTimer);
    touch = null;
    pinch = pinchInfo();
    beginMotion();
  }
});

ui.stage.addEventListener('pointermove', event => {
  const point = pointers.get(event.pointerId);
  if (!point) return;
  point.x = event.clientX; point.y = event.clientY;
  if (pinch && pointers.size >= 2) {
    const now = pinchInfo();
    const s = clamp(zoom.s * now.dist / pinch.dist, 0.8, CONFIG.maxZoom);
    const moved = { s: zoom.s, x: zoom.x + now.x - pinch.x, y: zoom.y + now.y - pinch.y };
    applyZoom(zoomAround(now.x, now.y, s, moved));
    pinch = now;
    return;
  }
  if (!touch || touch.id !== event.pointerId || !zoomed()) return;
  const dx = event.clientX - touch.x, dy = event.clientY - touch.y;
  if (!touch.panning && Math.hypot(dx, dy) > 4) {
    touch.panning = true;
    ui.stage.classList.add('panning');
    beginMotion();
  }
  if (!touch.panning) return;
  applyZoom({ s: zoom.s, x: touch.start.x + dx, y: touch.start.y + dy });
  const now = performance.now();
  touch.samples.push({ x: event.clientX, y: event.clientY, t: now });
  while (touch.samples.length > 2 && now - touch.samples[0].t > 120) touch.samples.shift();
});

function endPointer(event) {
  if (!pointers.delete(event.pointerId)) return;
  const cancelled = event.type !== 'pointerup';
  if (pinch) {
    if (pointers.size >= 2) { pinch = pinchInfo(); return; }
    pinch = null;
    if (pointers.size === 1) {
      // One finger stays down: keep panning from where it is, without a tap.
      const [[id, p]] = pointers;
      touch = { id, x: p.x, y: p.y, t: 0, side: 0, start: { ...zoom }, panning: zoomed(), noTap: true, samples: [] };
      return;
    }
    if (zoom.s < 1) animateZoom({ s: 1, x: 0, y: 0 }, 200); else settle();
    return;
  }
  if (!touch || touch.id !== event.pointerId) return;
  const t = touch; touch = null;
  ui.stage.classList.remove('panning');
  if (t.panning) { if (cancelled) settle(); else fling(t.samples); return; }
  if (cancelled || t.noTap) { settle(); return; }
  const dx = event.clientX - t.x, dy = event.clientY - t.y;
  if (Math.hypot(dx, dy) < 12 && performance.now() - t.t < 500) handleTap(event.clientX, event.clientY, t.side);
  else if (!zoomed() && Math.abs(dx) > 35 && Math.abs(dx) > Math.abs(dy) * 1.2) turn(dx < 0 ? 1 : -1);
}
ui.stage.addEventListener('pointerup', endPointer);
ui.stage.addEventListener('pointercancel', endPointer);
ui.stage.addEventListener('lostpointercapture', endPointer);

// Mouse wheel zooms at the cursor; trackpad pinch arrives as ctrl + wheel.
ui.stage.addEventListener('wheel', event => {
  if (!pdf || failed) return;
  event.preventDefault(); // Never zoom the whole page instead of the artwork.
  if (!canZoom()) return;
  stopMotion(); beginMotion();
  const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? ui.stage.clientHeight : 1;
  const factor = Math.exp(-event.deltaY * unit * (event.ctrlKey ? 0.01 : 0.0018));
  applyZoom(zoomAround(event.clientX, event.clientY, clamp(zoom.s * factor, 1, CONFIG.maxZoom)));
  scheduleDetail(180);
}, { passive: false });

// Safari on macOS reports trackpad pinches as gesture events instead of wheel.
// On iOS the same pinch is already handled with pointer events above.
ui.stage.addEventListener('gesturestart', event => {
  event.preventDefault();
  if (pointers.size || !canZoom()) return;
  stopMotion(); beginMotion();
  safariGesture = { s: zoom.s };
});
ui.stage.addEventListener('gesturechange', event => {
  event.preventDefault();
  if (!safariGesture) return;
  applyZoom(zoomAround(event.clientX, event.clientY, clamp(safariGesture.s * event.scale, 1, CONFIG.maxZoom)));
});
ui.stage.addEventListener('gestureend', event => {
  event.preventDefault();
  if (safariGesture) { safariGesture = null; settle(); }
});

ui.zoomIn.addEventListener('click', () => zoomStep(CONFIG.zoomStep));
ui.zoomOut.addEventListener('click', () => zoomStep(1 / CONFIG.zoomStep));

/* ---------- Sharp detail while zoomed ---------- */
function scheduleDetail(delay = 120) {
  clearTimeout(detailTimer);
  detailTimer = setTimeout(renderDetail, delay);
}

function cancelDetail() {
  clearTimeout(detailTimer);
  ++detailGeneration;
  for (const task of detailTasks) task.cancel();
  detailTasks.clear();
}

function removeDetail(slot) {
  for (const canvas of slot.querySelectorAll('.detail')) { canvas.width = canvas.height = 0; canvas.remove(); }
}

function clearDetail() {
  cancelDetail();
  removeDetail(ui.left); removeDetail(ui.right);
}

async function renderDetail() {
  cancelDetail();
  const generation = detailGeneration;
  ui.layer.style.willChange = '';
  if (!zoomed() || !pdf || previewPages || busy || failed) { if (!zoomed()) clearDetail(); return; }
  const view = ui.stage.getBoundingClientRect();
  const dpr = Math.min(devicePixelRatio || 1, CONFIG.maxDetailPixelRatio);
  for (const slot of [ui.left, ui.right]) {
    const n = Number(slot.dataset.page);
    if (slot.hidden || !(n > 0)) continue;
    try {
      const page = await pdf.getPage(n);
      if (generation !== detailGeneration) return;
      const original = page.getViewport({ scale: 1 });
      // Where the PDF page sits inside the slot (object-fit: contain), in slot units.
      const ratio = original.width / original.height;
      const cw = ratio > pageRatio ? pageWidth : pageHeight * ratio;
      const ch = ratio > pageRatio ? pageWidth / ratio : pageHeight;
      const ox = (pageWidth - cw) / 2, oy = (pageHeight - ch) / 2;
      const box = slot.getBoundingClientRect();
      const scale = box.width / pageWidth;
      // Visible part of the page, plus a margin so small pans stay sharp.
      const margin = 0.12 * Math.min(view.width, view.height) / scale;
      const x0 = Math.max(ox, (view.left - box.left) / scale - margin);
      const y0 = Math.max(oy, (view.top - box.top) / scale - margin);
      const x1 = Math.min(ox + cw, (view.right - box.left) / scale + margin);
      const y1 = Math.min(oy + ch, (view.bottom - box.top) / scale + margin);
      if (x1 <= x0 || y1 <= y0) { removeDetail(slot); continue; }
      let density = scale * dpr; // Device pixels per slot unit.
      const area = (x1 - x0) * (y1 - y0) * density * density;
      if (area > CONFIG.maxDetailPixels) density *= Math.sqrt(CONFIG.maxDetailPixels / area);
      // Skip if the base image is already sharp enough at this zoom.
      const img = slot.querySelector('img');
      if (img && img.naturalWidth && density <= img.naturalWidth / cw * 1.1) { removeDetail(slot); continue; }
      const canvas = document.createElement('canvas');
      canvas.className = 'detail';
      canvas.width = Math.max(1, Math.ceil((x1 - x0) * density));
      canvas.height = Math.max(1, Math.ceil((y1 - y0) * density));
      const viewport = page.getViewport({
        scale: cw * density / original.width,
        offsetX: -(x0 - ox) * density, offsetY: -(y0 - oy) * density,
      });
      const task = page.render({ canvasContext: canvas.getContext('2d', { alpha: false }), viewport, background: '#ffffff' });
      detailTasks.add(task);
      try { await task.promise; } finally { detailTasks.delete(task); }
      if (generation !== detailGeneration) { canvas.width = canvas.height = 0; return; }
      Object.assign(canvas.style, {
        left: `${x0}px`, top: `${y0}px`,
        width: `${canvas.width / density}px`, height: `${canvas.height / density}px`,
      });
      removeDetail(slot);
      // Insert right after the image so the gutter shadow stays on top.
      if (img) img.after(canvas); else slot.prepend(canvas);
    } catch (error) {
      if (error && error.name === 'RenderingCancelledException') return;
      console.warn('No se pudo ampliar el detalle de la página', error);
    }
  }
}

// A classic script can load from a sibling file even when file:// fetch is blocked.
// This companion is loaded ONLY on local opening; GitHub Pages reads the PDF itself.
function readLocalData() {
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = './book-data.js';
    script.onload = () => window.ARTBOOK_DATA ? resolve(window.ARTBOOK_DATA) : reject(new Error('El archivo book-data.js está vacío.'));
    script.onerror = () => { script.remove(); reject(new Error('No se encontró book-data.js. Verifica los archivos del visor.')); };
    document.head.append(script);
  });
}

function decodeBase64(value) {
  if (typeof value !== 'string' || !value.length) throw new Error('Los datos del PDF local no son válidos.');
  const binary = atob(value);
  return Uint8Array.from(binary, ch => ch.charCodeAt(0));
}

async function getPdfLibrary() {
  if (!pdfjsPromise) {
    pdfjsPromise = import(`${CONFIG.pdfjsBase}legacy/build/pdf.min.mjs`).catch(error => {
      pdfjsPromise = null;
      console.error(error);
      throw new Error('No se pudo cargar PDF.js. Revisa tu conexión a internet e intenta de nuevo.');
    });
  }
  const pdfjs = await pdfjsPromise;
  pdfjs.GlobalWorkerOptions.workerSrc = `${CONFIG.pdfjsBase}legacy/build/pdf.worker.min.mjs`;
  return pdfjs;
}

// Local PDFs are read from embedded bytes; never fetch file://.
// On GitHub Pages the URL is relative, so project subdirectories work too.
async function openBook() {
  busy = true; failed = false; ++preloadGeneration;
  clearTimeout(resizeTimer); resizePending = false;
  previewTarget = pendingSeek = activeTarget = null;
  clearTimeout(tapTimer);
  resetZoom(false);
  clearDownload();
  ui.progress.disabled = true;
  setStatus('Abriendo el libro…');
  ui.book.hidden = true;
  for (const el of [ui.left, ui.right, ui.front, ui.back]) el.replaceChildren();
  for (const entry of cache.values()) if (entry.url) URL.revokeObjectURL(entry.url);
  cache.clear();
  const oldDocument = pdf;
  pdf = null; previewPages = null; spreads = []; current = 0;
  ui.label.textContent = 'Abriendo el libro…'; ui.progress.value = '0';
  ui.progress.style.setProperty('--fill', '0%');
  updateControls();
  updateOrientation();
  try {
    if (oldDocument && oldDocument.destroy) await oldDocument.destroy();
    if (LOCAL && !localData) localData = await readLocalData();

    if (LOCAL && localData.preview && localData.preview.pages.length) {
      // Offline sample: exact pre-rendered pages from the bundled PDF.
      previewPages = localData.preview.pages;
      pdf = { numPages: previewPages.length };
      pageRatio = localData.preview.width / localData.preview.height;
    } else {
      const pdfjs = await getPdfLibrary();
      // Hosted: fetch only the byte ranges of the pages being viewed, instead of the
      // whole book up front (GitHub Pages supports HTTP range requests). Without
      // range support PDF.js falls back to downloading the whole file.
      const source = LOCAL
        ? { data: decodeBase64(localData.base64) }
        : { url: CONFIG.pdf, disableAutoFetch: true, disableStream: true };
      pdf = await pdfjs.getDocument({
        ...source,
        cMapUrl: `${CONFIG.pdfjsBase}cmaps/`, cMapPacked: true,
        standardFontDataUrl: `${CONFIG.pdfjsBase}standard_fonts/`,
        isEvalSupported: false,
      }).promise;
      const firstPage = await pdf.getPage(1);
      const viewport = firstPage.getViewport({ scale: 1 });
      pageRatio = viewport.width / viewport.height;
    }
    spreads = buildSpreads(pdf.numPages);
    const size = fitBook();
    const images = await loadImages([1], size);
    showSpread(spreads[0], images);
    prepareDownload();
    setStatus('');
  } catch (error) {
    console.error(error);
    failed = true;
    setStatus(error.message && /^(No se|El archivo|Los datos)/.test(error.message) ? error.message : 'No se pudo abrir el PDF. Verifica que el archivo exista y que sea un PDF válido.', true);
    ui.label.textContent = 'Libro no disponible';
  } finally {
    busy = false; updateOrientation(); updateControls();
    settleNavigation();
  }
}

// The download is always the original PDF, never a screenshot or page image.
function clearDownload() {
  ui.download.removeAttribute('href');
  ui.download.setAttribute('aria-disabled', 'true');
  if (downloadUrl) { URL.revokeObjectURL(downloadUrl); downloadUrl = null; }
}

function prepareDownload() {
  if (LOCAL) {
    // Decode again: PDF.js may transfer/detach the bytes given to its worker.
    downloadUrl = URL.createObjectURL(new Blob([decodeBase64(localData.base64)], { type: 'application/pdf' }));
    ui.download.href = downloadUrl;
    ui.download.download = localData.name || 'artbook.pdf';
  } else {
    // Same relative URL as the displayed PDF, so GitHub Pages can download it.
    const source = new URL(CONFIG.pdf, location.href);
    ui.download.href = source.href;
    ui.download.download = decodeURIComponent(source.pathname.split('/').pop()) || 'artbook.pdf';
  }
  ui.download.removeAttribute('aria-disabled');
}

document.documentElement.style.setProperty('--turn-time', `${CONFIG.turnMs}ms`);
openBook();
