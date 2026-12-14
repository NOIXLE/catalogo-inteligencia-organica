/* Artbook viewer - no framework or build step. */
'use strict';

// EDIT THESE VALUES to customize your reader. Hosted: artbook.pdf loads automatically. Local: book-data.js loads automatically.
const CONFIG = {
  pdf: './artbook.pdf',
  previews: './previews/',  // Small page images made by preparar-libro.py (optional).
  pdfjsBase: 'https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/',
  turnMs: 650,
  fastTurnMs: 360,          // Turns requested while another one is still animating.
  rotatePrompt: true,
  maxPixelRatio: 2,
  maxPagePixels: 2400000,
  preloadAhead: 2,          // Spreads prepared ahead, in the reading direction.
  preloadBehind: 1,         // Spreads kept ready behind.
  cacheMegapixels: 40,      // Memory budget for rendered pages (about 4 bytes per pixel).
  parallelRenders: 2,
  thumbWidth: 320,          // Low-resolution previews: instant placeholders and slider preview.
  rangeChunkSize: 65536,    // Smallest piece of the PDF requested on demand.
  backgroundStep: 524288,   // Size of each request while the rest of the book downloads.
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
  download: $('download-pdf'), fullscreen: $('fullscreen'),
  layer: $('zoom-layer'), zoomIn: $('zoom-in'), zoomOut: $('zoom-out'), badge: $('zoom-badge'),
  scrub: $('scrub'), scrubLeft: $('scrub-left'), scrubRight: $('scrub-right'), scrubLabel: $('scrub-label'),
  loadBar: $('load-bar'),
};
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
const smallPortrait = matchMedia('(orientation: portrait) and (max-width: 700px)');
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

let pdf = null, spreads = [], current = 0, pageRatio = 0.75;
let pageWidth = 0, pageHeight = 0, failed = false, opening = true, portraitAccepted = false;
let animating = false, animTarget = null, queued = 0, lastDirection = 1;
let resizePending = false, resizeTimer;
let localData = null, pdfjsPromise = null, loader = null, allDataLoaded = false, backgroundStarted = false;
let previewTarget = null, pendingSeek = null, downloadUrl = null, scrubbing = false;
let previews = null, previewsAllRequested = false; // Preview manifest, once verified.
const previewRequests = new Set();
let generation = 0; // Increases every time the book is (re)opened.
const isBusy = () => opening || animating;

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
  // Whole device pixels, so pages are drawn without needless resampling.
  const dpr = devicePixelRatio || 1;
  pageWidth = Math.max(1, Math.floor(Math.min(w / 2, h * pageRatio) * dpr) / dpr);
  pageHeight = Math.round(pageWidth / pageRatio * dpr) / dpr;
  ui.book.style.setProperty('--page-width', `${pageWidth}px`);
  ui.book.style.setProperty('--page-height', `${pageHeight}px`);
}

function renderSize() {
  const dpr = Math.min(devicePixelRatio || 1, CONFIG.maxPixelRatio);
  // Bucket dimensions so small viewport changes do not cause another PDF render.
  const bucket = n => Math.max(128, Math.ceil(n / 128) * 128);
  return { width: bucket(pageWidth * dpr), height: bucket(pageHeight * dpr) };
}

/* ---------- Rendering ----------
 * Pages are rasterized by a small priority queue: the pages on screen first, then
 * the spreads around them. Each finished page is kept as a canvas (no image
 * encoding) and copied into whichever page element shows it, which takes ~1 ms.
 * A page that is not ready yet shows its best stand-in (another resolution or a
 * thumbnail) or a loading placeholder, and sharpens in place when it is done. */
const jobs = new Map();       // key -> render job (pages and thumbnails)
const thumbs = new Map();     // page number -> small canvas, kept for the whole visit
const brokenPages = new Set();
const pdfPagesInUse = new Set(); // Pages whose decoded PDF.js resources may be in memory.
let running = 0;

const pageElements = () => [ui.left, ui.right, ui.front, ui.back];
const pageKey = (n, size) => `${n}:${size.width}x${size.height}`;
const focusIndex = () => animTarget ?? current;

function newJob(key, n, kind, width, height, priority) {
  const job = { key, n, kind, width, height, priority, wanted: true, started: false, done: false, canvas: null, task: null, used: performance.now() };
  jobs.set(key, job);
  return job;
}

function wantPage(n, size, priority) {
  if (brokenPages.has(n)) return;
  const key = pageKey(n, size);
  const job = jobs.get(key) || newJob(key, n, 'page', size.width, size.height, priority);
  job.wanted = true;
  job.priority = Math.min(job.priority, priority);
  job.used = performance.now();
}

function wantThumb(n, priority) {
  if (thumbs.has(n) || brokenPages.has(n) || !(n > 0)) return;
  const key = `t:${n}`;
  const job = jobs.get(key) || newJob(key, n, 'thumb', CONFIG.thumbWidth, Math.ceil(CONFIG.thumbWidth / pageRatio), priority);
  job.wanted = true;
  job.priority = Math.min(job.priority, priority);
}

// Decide what should be rendered now, based on where the reader is heading.
function planRenders() {
  if (!pdf || failed || !spreads.length) return;
  const size = renderSize();
  for (const job of jobs.values()) { job.wanted = false; job.priority = Infinity; }
  const want = (index, priority) => {
    const spread = spreads[index];
    if (!spread) return;
    for (const n of [spread.left, spread.right]) {
      if (!(n > 0)) continue;
      wantPage(n, size, priority);
      // Until the sharp render is ready, its small preview stands in for it.
      if (previews && !bestSource(n)) requestPreview(n, priority < 1);
    }
  };
  const focus = focusIndex(), dir = lastDirection;
  want(focus, 0);
  if (animating) want(current, 0.5); // Still visible while the sheet turns.
  for (let k = 1; k <= CONFIG.preloadAhead; k++) want(focus + dir * k, k);
  for (let k = 1; k <= CONFIG.preloadBehind; k++) want(focus - dir * k, k + 0.5);
  if (scrubbing && previewTarget !== null) wantScrubThumbs(previewTarget);
  for (const [key, job] of jobs) if (!job.wanted && !job.started) jobs.delete(key);
  releaseHiddenPages();
  pump();
}

function pump() {
  if (!pdf || failed) return;
  for (;;) {
    let best = null, visiblePending = false;
    for (const job of jobs.values()) {
      if (job.done || !job.wanted) continue;
      if (job.priority < 1) visiblePending = true;
      if (!job.started && (!best || job.priority < best.priority)) best = job;
    }
    // Once the pages on screen are done, the rest of the book may start downloading.
    if (!visiblePending && !backgroundStarted && !opening) startBackground();
    if (running >= CONFIG.parallelRenders) return;
    // Pages on screen come first: nothing else competes with them for network or CPU.
    if (best && visiblePending && best.priority >= 1) return;
    if (!best) {
      if (running === 0 && queueIdleThumb()) continue;
      return;
    }
    start(best);
  }
}

// With the whole book downloaded, make thumbnails for pages not visited yet,
// one at a time, nearest first. They make slider previews and far jumps instant.
function queueIdleThumb() {
  if (previews) return false; // The preview images already serve as thumbnails.
  if (!allDataLoaded || scrubbing || !spreads.length) return false;
  const total = pdf.numPages, spread = spreads[focusIndex()];
  const center = spread.right > 0 ? spread.right : spread.left > 0 ? spread.left : 1;
  for (let d = 0; d < total; d++) {
    for (const n of [center + d, center - d - 1]) {
      if (n >= 1 && n <= total && !thumbs.has(n) && !brokenPages.has(n) && !jobs.has(`t:${n}`)) {
        wantThumb(n, 100);
        return true;
      }
    }
  }
  return false;
}

async function start(job) {
  const gen = generation, doc = pdf;
  job.started = true; running++;
  try {
    const canvas = await rasterize(doc, job);
    if (gen !== generation) { canvas.width = canvas.height = 0; return; }
    job.canvas = canvas; job.done = true; job.used = performance.now();
    if (job.kind === 'thumb') {
      jobs.delete(job.key);
      thumbs.set(job.n, canvas);
    } else {
      makeThumb(job.n, canvas);
    }
    onPageReady(job.n);
  } catch (error) {
    if (gen !== generation) return;
    jobs.delete(job.key);
    if (error && error.name === 'RenderingCancelledException') return;
    console.error(error);
    if (!failed) {
      brokenPages.add(job.n);
      onPageReady(job.n);
    }
  } finally {
    if (gen === generation) {
      running--;
      trimCache();
      releaseHiddenPages();
      pump();
    }
  }
}

async function rasterize(doc, job) {
  const page = await doc.getPage(job.n);
  pdfPagesInUse.add(job.n);
  const original = page.getViewport({ scale: 1 });
  // Limit decoded pixel count to avoid exhausting mobile memory.
  const scale = Math.min(
    job.width / original.width,
    job.height / original.height,
    Math.sqrt(CONFIG.maxPagePixels / (original.width * original.height))
  );
  const viewport = page.getViewport({ scale });
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(viewport.width));
  canvas.height = Math.max(1, Math.round(viewport.height));
  // Stretch the page (by under a pixel) to fill the canvas exactly. Otherwise the
  // last column is only partly covered and shows as a light line at the fold.
  const fill = [canvas.width / viewport.width, 0, 0, canvas.height / viewport.height, 0, 0];
  job.task = page.render({ canvasContext: canvas.getContext('2d', { alpha: false }), viewport, transform: fill, background: '#ffffff' });
  try {
    await job.task.promise;
  } catch (error) {
    canvas.width = canvas.height = 0;
    throw error;
  } finally {
    job.task = null;
  }
  return canvas;
}

function makeThumb(n, source) {
  if (thumbs.has(n)) return;
  const thumb = document.createElement('canvas');
  thumb.width = CONFIG.thumbWidth;
  thumb.height = Math.max(1, Math.round(CONFIG.thumbWidth * source.height / source.width));
  const ctx = thumb.getContext('2d', { alpha: false });
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(source, 0, 0, thumb.width, thumb.height);
  thumbs.set(n, thumb);
}

// Keep rendered pages within the memory budget, dropping the least recently used.
function trimCache() {
  const budget = CONFIG.cacheMegapixels * 1e6;
  const done = [...jobs.values()].filter(job => job.done && job.kind === 'page');
  let total = done.reduce((sum, job) => sum + job.canvas.width * job.canvas.height, 0);
  if (total <= budget) return;
  done.sort((a, b) => a.used - b.used);
  for (const job of done) {
    if (total <= budget) break;
    if (job.wanted) continue;
    total -= job.canvas.width * job.canvas.height;
    job.canvas.width = job.canvas.height = 0;
    jobs.delete(job.key);
  }
}

// Let PDF.js free decoded images of pages that are no longer on screen.
function releaseHiddenPages() {
  if (!pdf) return;
  const shown = new Set(pageElements().map(el => Number(el.dataset.page)).filter(n => n > 0));
  for (const n of pdfPagesInUse) {
    if (shown.has(n)) continue;
    if ([...jobs.values()].some(job => job.n === n && job.started && !job.done)) continue;
    pdfPagesInUse.delete(n);
    pdf.getPage(n).then(page => page.cleanup()).catch(() => {});
  }
}

function onPageReady(n) {
  for (const el of pageElements()) if (Number(el.dataset.page) === n) drawBest(el, n);
  if (zoomed() && (Number(ui.left.dataset.page) === n || Number(ui.right.dataset.page) === n)) scheduleDetail();
  refreshScrub();
}

// The sharpest version of a page available right now.
function bestSource(n) {
  const exact = jobs.get(pageKey(n, renderSize()));
  if (exact && exact.done) return { canvas: exact.canvas, id: exact.key, sharp: true, job: exact };
  let other = null;
  for (const job of jobs.values()) {
    if (job.done && job.kind === 'page' && job.n === n && (!other || job.canvas.width > other.canvas.width)) other = job;
  }
  if (other) return { canvas: other.canvas, id: other.key, sharp: false, job: other };
  const thumb = thumbs.get(n);
  return thumb ? { canvas: thumb, id: `t:${n}`, sharp: false } : null;
}

function displayCanvas(element) {
  let canvas = element.querySelector('.page-canvas');
  if (!canvas) {
    canvas = document.createElement('canvas');
    canvas.className = 'page-canvas';
    element.prepend(canvas);
  }
  return canvas;
}

function drawBest(element, n) {
  const source = bestSource(n);
  const canvas = displayCanvas(element);
  if (source) {
    if (source.job) source.job.used = performance.now();
    if (canvas.dataset.src !== source.id) {
      canvas.width = source.canvas.width;
      canvas.height = source.canvas.height;
      canvas.getContext('2d', { alpha: false }).drawImage(source.canvas, 0, 0);
      canvas.dataset.src = source.id;
    }
    canvas.hidden = false;
  } else {
    canvas.hidden = true;
    canvas.dataset.src = '';
  }
  const broken = !source && brokenPages.has(n);
  element.classList.toggle('loading', !source && !broken);
  element.classList.toggle('broken', broken);
}

function paint(element, n) {
  const key = n > 0 ? String(n) : '';
  if (element.dataset.page !== key) removeDetail(element);
  element.dataset.page = key;
  element.hidden = n === null;
  element.classList.remove('loading', 'broken');
  if (!(n > 0)) {
    const canvas = element.querySelector('.page-canvas');
    if (canvas) { canvas.hidden = true; canvas.dataset.src = ''; canvas.width = canvas.height = 0; }
    if (n === null) element.removeAttribute('aria-label');
    else element.setAttribute('aria-label', 'Página en blanco');
    return;
  }
  element.setAttribute('aria-label', `Página ${n}`);
  drawBest(element, n);
}

function setView(spread) {
  ui.book.dataset.view = spread.view;
  // Center a single cover; the spine moves smoothly as the book opens/closes.
  const shift = spread.view === 'front' ? -0.5 : spread.view === 'back' ? 0.5 : 0;
  ui.book.style.setProperty('--shift', `calc(var(--page-width) * ${shift})`);
}

function showSpread(spread) {
  ui.book.classList.remove('turning');
  ui.leaf.hidden = true;
  ui.leaf.className = 'leaf';
  paint(ui.front, null); paint(ui.back, null);
  paint(ui.left, spread.left);
  paint(ui.right, spread.right);
  setView(spread);
  ui.book.hidden = false;
}

/* ---------- Navigation ---------- */
function pageLabel(index) {
  const spread = spreads[index];
  const numbers = [spread.left, spread.right].filter(n => n > 0);
  const prefix = spread.view === 'front' ? 'Portada · ' : spread.view === 'back' ? 'Contraportada · ' : numbers.length === 1 ? 'Página ' : 'Páginas ';
  return `${prefix}${numbers.join('–')} de ${pdf.numPages}`;
}

// Where the reader is heading, counting turns queued during an animation.
function heading() {
  if (animTarget === null) return current;
  return clamp(animTarget + queued, 0, spreads.length - 1);
}

function updateControls() {
  const ready = !!pdf && !failed && spreads.length > 0 && !opening;
  const last = spreads.length - 1, index = heading();
  ui.prev.disabled = !ready || index <= 0;
  ui.next.disabled = !ready || index >= last;
  ui.progress.disabled = !ready || spreads.length <= 1;
  updateZoomControls();
  if (!ready) return;
  const shown = previewTarget ?? pendingSeek ?? index;
  const label = pageLabel(shown);
  ui.progress.max = String(Math.max(1, last));
  ui.progress.value = String(shown);
  ui.progress.style.setProperty('--fill', `${last ? shown / last * 100 : 100}%`);
  ui.progress.setAttribute('aria-valuetext', label);
  ui.label.textContent = label;
  ui.label.title = label;
}

// Dragging previews the destination. Releasing jumps directly to that spread.
function requestSeek(index) {
  previewTarget = null;
  if (failed || !pdf || !spreads.length) return;
  pendingSeek = clamp(index, 0, spreads.length - 1);
  queued = 0;
  updateControls();
  if (!animating) settleNavigation();
}

function settleNavigation() {
  if (isBusy() || failed) return;
  if (resizePending) refreshSize();
  if (!ui.orientation.hidden) { planRenders(); return; }
  if (pendingSeek !== null) {
    const target = pendingSeek;
    pendingSeek = null;
    if (target !== current) { goTo(target, false); return; }
  }
  updateControls();
  planRenders();
}

// Wait for the real CSS animation, with a timeout for background tabs.
function waitForTurn(ms) {
  return new Promise(resolve => {
    let timer;
    const done = event => {
      if (event && event.target !== ui.leaf) return;
      clearTimeout(timer);
      ui.leaf.removeEventListener('animationend', done);
      resolve();
    };
    ui.leaf.addEventListener('animationend', done);
    timer = setTimeout(done, ms + 150);
  });
}

// A turn requested during an animation is queued and plays right after it.
function turn(direction) {
  if (failed || opening || !spreads.length || !ui.orientation.hidden) return;
  previewTarget = null;
  const goal = heading() + direction;
  if (goal < 0 || goal >= spreads.length) return;
  if (animating) { queued += direction; updateControls(); return; }
  goTo(current + direction, true);
}

// The page turns immediately: pages still rendering show a placeholder.
function goTo(target, animate, fast = false) {
  if (failed || isBusy() || target === current || target < 0 || target >= spreads.length || !ui.orientation.hidden) return;
  clearTimeout(tapTimer);
  resetZoom(false); // Every new spread starts at the fitted size.
  const direction = target > current ? 1 : -1;
  lastDirection = direction;
  const from = spreads[current], to = spreads[target];
  const flip = animate && Math.abs(target - current) === 1 && !reducedMotion.matches;
  if (!flip) {
    current = target;
    showSpread(to);
    settleNavigation();
    return;
  }
  animating = true; animTarget = target;
  // The moving sheet has two different PDF pages on its front and back.
  if (direction > 0) {
    paint(ui.left, from.left); paint(ui.right, to.right);
    paint(ui.front, from.right); paint(ui.back, to.left);
    ui.leaf.className = 'leaf forward';
  } else {
    paint(ui.left, to.left); paint(ui.right, from.right);
    paint(ui.front, from.left); paint(ui.back, to.right);
    ui.leaf.className = 'leaf backward';
  }
  planRenders();
  updateControls();
  const ms = fast ? CONFIG.fastTurnMs : CONFIG.turnMs;
  ui.book.style.setProperty('--turn-time', `${ms}ms`);
  ui.leaf.hidden = false;
  ui.book.classList.add('turning');
  void ui.book.offsetWidth; // Commit the starting position before animating.
  const animation = waitForTurn(ms);
  setView(to);
  ui.leaf.classList.add('flipping');
  const gen = generation;
  animation.then(() => {
    if (gen !== generation) return;
    current = target;
    animating = false; animTarget = null;
    showSpread(to);
    if (queued !== 0 && pendingSeek === null && !failed) {
      const step = Math.sign(queued);
      queued -= step;
      const next = current + step;
      if (next >= 0 && next < spreads.length) { goTo(next, true, true); return; }
    }
    queued = 0;
    updateControls();
    settleNavigation();
  });
}

// Resizing never blocks: the current renders are shown scaled until sharp ones are ready.
function refreshSize() {
  if (!pdf || failed || opening) return;
  if (animating) { resizePending = true; return; }
  resizePending = false;
  stopMotion(); clearDetail();
  fitBook();
  showSpread(spreads[current]);
  applyZoom(zoom); // Keep the zoom level across viewport changes, within the new bounds.
  planRenders();
  if (zoomed()) scheduleDetail();
  refreshScrub();
}

function onResize() {
  updateOrientation();
  if (!pdf || failed) return;
  // Update after the browser settles on its new orientation/viewport size.
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(refreshSize, 140);
}

/* ---------- Slider preview ---------- */
function wantScrubThumbs(index) {
  const spread = spreads[index];
  if (!spread) return;
  for (const n of [spread.left, spread.right]) {
    if (!(n > 0)) continue;
    if (previews) requestPreview(n, true); else wantThumb(n, 20);
  }
}

/* ---------- Preview images ----------
 * preparar-libro.py saves a ~15 KB image of every page plus previews.json, which
 * records the exact size of the PDF it was made from. When that matches the
 * published PDF, the book appears with its cover before PDF.js has even loaded,
 * and any page not rendered yet shows its preview instead of a blank page. The
 * sharp page always comes from the PDF and replaces the preview in place. */
async function loadPreviewManifest() {
  if (LOCAL || !CONFIG.previews) return null;
  try {
    const response = await fetch(new URL('previews.json', new URL(CONFIG.previews, location.href)));
    if (!response.ok) return null;
    const m = await response.json();
    const valid = m && m.pages > 0 && m.width > 0 && m.height > 0 && m.pdfBytes > 0 && typeof m.file === 'string';
    return valid ? m : null;
  } catch (_) {
    return null;
  }
}

function previewUrl(n) {
  return new URL(previews.file.replace('{n}', String(n)), new URL(CONFIG.previews, location.href)).href;
}

function requestPreview(n, high = false) {
  if (!previews || !(n > 0) || n > previews.pages || thumbs.has(n) || previewRequests.has(n)) return;
  previewRequests.add(n);
  const gen = generation;
  const image = new Image();
  image.decoding = 'async';
  if (high) image.fetchPriority = 'high';
  image.src = previewUrl(n);
  image.decode().then(() => createImageBitmap(image)).then(bitmap => {
    if (gen !== generation || thumbs.has(n)) { bitmap.close(); return; }
    thumbs.set(n, bitmap);
    onPageReady(n);
  }).catch(() => { /* No preview for this page: the placeholder stays until it renders. */ });
}

// All previews, for instant slider previews and far jumps (about 15 KB each).
function requestAllPreviews() {
  if (!previews || previewsAllRequested) return;
  previewsAllRequested = true;
  for (let n = 1; n <= previews.pages; n++) requestPreview(n);
}

async function showEarlyPreview(gen, manifestPromise, sizePromise) {
  const [manifest, bytes] = await Promise.all([manifestPromise, sizePromise]);
  if (gen !== generation || failed || !manifest || !bytes) return;
  if (manifest.pdfBytes !== bytes) {
    console.info('Las vistas previas no corresponden a este PDF; ejecuta preparar-libro.py para actualizarlas.');
    return;
  }
  if (pdf && pdf.numPages !== manifest.pages) return;
  previews = manifest;
  if (pdf) { planRenders(); return; } // PDF.js was quicker; previews still help as placeholders.
  // Show the book right away with its cover preview; the cover sharpens once rendered.
  pageRatio = manifest.width / manifest.height;
  spreads = buildSpreads(manifest.pages);
  fitBook();
  requestPreview(1, true);
  showSpread(spreads[0]);
  setStatus('');
}

function drawScrubPage(canvas, n) {
  canvas.hidden = n === null;
  if (n === null) return;
  canvas.style.width = `${Math.round(canvas.offsetHeight * pageRatio)}px`;
  const thumb = n > 0 ? thumbs.get(n) : null;
  const id = thumb ? `t:${n}` : n > 0 ? `wait:${n}` : 'blank';
  canvas.classList.toggle('loading', n > 0 && !thumb);
  if (canvas.dataset.src === id) return;
  canvas.dataset.src = id;
  if (thumb) {
    canvas.width = thumb.width; canvas.height = thumb.height;
    canvas.getContext('2d', { alpha: false }).drawImage(thumb, 0, 0);
  } else {
    canvas.width = 4; canvas.height = 3; // Paper colour comes from CSS.
    canvas.getContext('2d').clearRect(0, 0, 4, 3);
  }
}

function showScrub(index) {
  const spread = spreads[index];
  if (!spread) return;
  ui.scrub.hidden = false;
  drawScrubPage(ui.scrubLeft, spread.left);
  drawScrubPage(ui.scrubRight, spread.right);
  ui.scrubLabel.textContent = pageLabel(index);
  const last = spreads.length - 1, thumbPx = 15;
  const x = ui.progress.offsetLeft + thumbPx / 2 + (last ? index / last : 0) * (ui.progress.offsetWidth - thumbPx);
  const half = ui.scrub.offsetWidth / 2, room = ui.scrub.parentElement.clientWidth;
  ui.scrub.style.left = `${room > half * 2 ? clamp(x, half, room - half) : room / 2}px`;
  wantScrubThumbs(index);
  pump();
}

function hideScrub() {
  scrubbing = false;
  ui.scrub.hidden = true;
}

function refreshScrub() {
  if (!ui.scrub.hidden && previewTarget !== null) showScrub(previewTarget);
}

/* ---------- Background download indicator ---------- */
let loadBarTimer = 0;
function setLoadProgress(fraction) {
  clearTimeout(loadBarTimer);
  if (fraction === null) { ui.loadBar.hidden = true; return; }
  ui.loadBar.hidden = false;
  ui.loadBar.classList.toggle('done', fraction >= 1);
  ui.loadBar.style.setProperty('--loaded', String(clamp(fraction, 0, 1)));
  ui.loadBar.title = fraction >= 1 ? 'Libro descargado' : `Descargando el libro: ${Math.round(fraction * 100)} %`;
  if (fraction >= 1) loadBarTimer = setTimeout(() => { ui.loadBar.hidden = true; }, 900);
}

/* ---------- Fullscreen ----------
 * Uses the Fullscreen API where it exists (desktop, Android, iPad). iPhone Safari
 * only allows fullscreen video, so there the button switches to an immersive mode
 * that hides the controls and gives the whole screen to the book. */
const rootElement = document.documentElement;
const nativeFullscreen = !!(rootElement.requestFullscreen || rootElement.webkitRequestFullscreen)
  && !!(document.fullscreenEnabled || document.webkitFullscreenEnabled);

function fullscreenActive() { return !!(document.fullscreenElement || document.webkitFullscreenElement); }
function immersiveActive() { return ui.reader.classList.contains('immersive'); }

function setImmersive(on) {
  ui.reader.classList.toggle('immersive', on);
  updateFullscreenButton();
  onResize();
}

function toggleFullscreen() {
  if (immersiveActive()) { setImmersive(false); return; }
  if (!nativeFullscreen) { setImmersive(true); return; }
  if (fullscreenActive()) {
    (document.exitFullscreen || document.webkitExitFullscreen).call(document);
    return;
  }
  const request = rootElement.requestFullscreen || rootElement.webkitRequestFullscreen;
  const result = request.call(rootElement, { navigationUI: 'hide' });
  if (result && result.catch) result.catch(() => setImmersive(true));
}

function updateFullscreenButton() {
  const on = fullscreenActive() || immersiveActive();
  const label = on ? 'Salir de pantalla completa' : 'Pantalla completa';
  ui.fullscreen.classList.toggle('active', on);
  ui.fullscreen.setAttribute('aria-pressed', String(on));
  ui.fullscreen.setAttribute('aria-label', label);
  ui.fullscreen.title = `${label} (F)`;
}

/* ---------- Events ---------- */
ui.prev.addEventListener('click', () => turn(-1));
ui.next.addEventListener('click', () => turn(1));
ui.retry.addEventListener('click', openBook);
ui.fullscreen.addEventListener('click', toggleFullscreen);
document.addEventListener('fullscreenchange', updateFullscreenButton);
document.addEventListener('webkitfullscreenchange', updateFullscreenButton);
ui.progress.addEventListener('pointerdown', () => { if (!ui.progress.disabled) scrubbing = true; });
ui.progress.addEventListener('input', () => {
  previewTarget = Number(ui.progress.value);
  updateControls();
  if (scrubbing) showScrub(previewTarget);
});
ui.progress.addEventListener('change', () => { hideScrub(); requestSeek(Number(ui.progress.value)); });
ui.progress.addEventListener('pointercancel', () => { hideScrub(); previewTarget = null; updateControls(); });
ui.progress.addEventListener('pointerup', () => {
  hideScrub();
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
  if (key === 'Escape' && immersiveActive()) { event.preventDefault(); setImmersive(false); return; }
  if (key === 'f' || key === 'F') { event.preventDefault(); toggleFullscreen(); return; }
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

function zoomed() { return zoom.s > 1.001; }
function canZoom() { return !!pdf && !failed && !isBusy() && !ui.book.hidden && ui.orientation.hidden; }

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
  const token = detailGeneration;
  ui.layer.style.willChange = '';
  if (!zoomed() || !pdf || isBusy() || failed) { if (!zoomed()) clearDetail(); return; }
  const view = ui.stage.getBoundingClientRect();
  const dpr = Math.min(devicePixelRatio || 1, CONFIG.maxDetailPixelRatio);
  for (const slot of [ui.left, ui.right]) {
    const n = Number(slot.dataset.page);
    if (slot.hidden || !(n > 0)) continue;
    try {
      const page = await pdf.getPage(n);
      if (token !== detailGeneration) return;
      pdfPagesInUse.add(n);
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
      // Skip if the page image on screen is already sharp enough at this zoom.
      const base = slot.querySelector('.page-canvas:not([hidden])');
      if (base && base.width && density <= base.width / cw * 1.1) { removeDetail(slot); continue; }
      const canvas = document.createElement('canvas');
      canvas.className = 'detail';
      const exactW = (x1 - x0) * density, exactH = (y1 - y0) * density;
      canvas.width = Math.max(1, Math.round(exactW));
      canvas.height = Math.max(1, Math.round(exactH));
      const viewport = page.getViewport({
        scale: cw * density / original.width,
        offsetX: -(x0 - ox) * density, offsetY: -(y0 - oy) * density,
      });
      // Fill the canvas exactly (stretch under a pixel), so no partly drawn edge.
      const fill = [canvas.width / exactW, 0, 0, canvas.height / exactH, 0, 0];
      const task = page.render({ canvasContext: canvas.getContext('2d', { alpha: false }), viewport, transform: fill, background: '#ffffff' });
      detailTasks.add(task);
      try { await task.promise; } finally { detailTasks.delete(task); }
      if (token !== detailGeneration) { canvas.width = canvas.height = 0; return; }
      Object.assign(canvas.style, {
        left: `${x0}px`, top: `${y0}px`, width: `${x1 - x0}px`, height: `${y1 - y0}px`,
      });
      removeDetail(slot);
      // Insert right after the page image so the gutter shadow stays on top.
      const anchor = slot.querySelector('.page-canvas');
      if (anchor) anchor.after(canvas); else slot.prepend(canvas);
    } catch (error) {
      if (error && error.name === 'RenderingCancelledException') return;
      console.warn('No se pudo ampliar el detalle de la página', error);
    }
  }
}

/* ---------- Loading the PDF ----------
 * Hosted: PDF.js asks for byte ranges as it needs them, so the cover appears after
 * downloading only its own data. Once the pages on screen are ready, the rest of
 * the book downloads in the background (pages being viewed always go first), so
 * later page turns need no network at all. Data already fetched for a page is
 * never downloaded twice. Without range support, the whole file is downloaded. */
class RangeLoader {
  constructor(url) {
    this.url = url;
    this.length = 0;
    this.initial = null;
    this.pieces = [];      // Ranges fetched on demand, reused by the background download.
    this.urgent = 0;       // On-demand requests in flight; the background download waits.
    this.waiters = [];
    this.loaded = 0;
    this.transport = null;
    this.keepPieces = true;
    this.controller = new AbortController();
  }

  get aborted() { return this.controller.signal.aborted; }

  cancel() {
    this.controller.abort();
    this.pieces = [];
    this.waiters.splice(0).forEach(wake => wake());
  }

  // Ask for the start and the end of the file at once: PDF.js reads both first.
  async open() {
    const size = CONFIG.rangeChunkSize, signal = this.controller.signal;
    const tailAbort = new AbortController();
    // A server that ignores this "last bytes" request would send the whole file:
    // stop it at once, or it would compete with the pages for bandwidth.
    const tailPromise = fetch(this.url, { headers: { Range: `bytes=-${size * 2}` }, signal: tailAbort.signal })
      .then(response => { if (response.status !== 206) { tailAbort.abort(); return null; } return response; })
      .catch(() => null);
    const head = await fetch(this.url, { headers: { Range: `bytes=0-${size - 1}` }, signal });
    if (!head.ok) { tailAbort.abort(); throw new Error(`HTTP ${head.status}`); }
    if (head.status !== 206) { tailAbort.abort(); return { full: head }; }
    const total = Number((/\/(\d+)\s*$/.exec(head.headers.get('Content-Range') || '') || [])[1]);
    if (!total) { tailAbort.abort(); throw new Error('Respuesta parcial sin longitud'); }
    this.length = total;
    this.initial = new Uint8Array(await head.arrayBuffer());
    this.loaded = this.initial.length;
    try {
      const tail = await tailPromise;
      const match = tail && tail.status === 206 && /bytes (\d+)-(\d+)\/(\d+)/.exec(tail.headers.get('Content-Range') || '');
      if (match && Number(match[3]) === total) {
        this.pieces.push({ begin: Number(match[1]), end: Number(match[2]) + 1, bytes: new Uint8Array(await tail.arrayBuffer()) });
      }
    } catch (_) { /* PDF.js will simply request it. */ }
    return { full: null };
  }

  copy(begin, end) {
    for (const p of this.pieces) if (p.begin <= begin && end <= p.end) return p.bytes.slice(begin - p.begin, end - p.begin);
    return null;
  }

  async fetchRange(begin, end, priority) {
    for (let attempt = 0; ; attempt++) {
      try {
        const response = await fetch(this.url, { headers: { Range: `bytes=${begin}-${end - 1}` }, signal: this.controller.signal, priority });
        if (response.status === 200) { // Range ignored this time: keep the whole file.
          const all = new Uint8Array(await response.arrayBuffer());
          this.pieces.push({ begin: 0, end: all.length, bytes: all });
          return all.slice(begin, end);
        }
        if (response.status !== 206) throw new Error(`HTTP ${response.status}`);
        const bytes = new Uint8Array(await response.arrayBuffer());
        if (bytes.length !== end - begin) throw new Error('Respuesta incompleta');
        return bytes;
      } catch (error) {
        if (this.aborted || attempt >= 4) throw error;
        await new Promise(resolve => setTimeout(resolve, 400 * 2 ** attempt)); // Flaky network: retry.
      }
    }
  }

  // A range PDF.js needs right now.
  async request(begin, end) {
    const have = this.copy(begin, end);
    if (have) return have;
    this.urgent++;
    try {
      const bytes = await this.fetchRange(begin, end, 'high');
      // Kept so the background download can skip it; not needed without one.
      if (this.keepPieces) this.pieces.push({ begin, end, bytes });
      return bytes.slice(); // PDF.js takes ownership of the data it receives.
    } finally {
      if (--this.urgent === 0) this.waiters.splice(0).forEach(wake => wake());
    }
  }

  // The rest of the file, in order, pausing whenever pages on screen need data.
  async stream(onProgress) {
    let offset = this.initial.length;
    while (offset < this.length) {
      while (this.urgent > 0 && !this.aborted) await new Promise(resolve => this.waiters.push(resolve));
      if (this.aborted) return;
      let bytes = null;
      for (const p of this.pieces) if (p.begin <= offset && offset < p.end) { bytes = p.bytes.slice(offset - p.begin); break; }
      if (!bytes) {
        let end = Math.min(this.length, offset + CONFIG.backgroundStep);
        for (const p of this.pieces) if (p.begin > offset && p.begin < end) end = p.begin;
        bytes = await this.fetchRange(offset, end, 'low');
      }
      if (this.aborted) return;
      this.transport.onDataProgressiveRead(bytes);
      offset += bytes.length;
      this.loaded = offset;
      this.pieces = this.pieces.filter(p => p.end > offset);
      onProgress(offset / this.length);
    }
    this.transport.onDataProgressiveDone();
    this.pieces = [];
  }
}

async function readWithProgress(response, onProgress) {
  const total = Number(response.headers.get('Content-Length')) || 0;
  if (!response.body || !total) return new Uint8Array(await response.arrayBuffer());
  const reader = response.body.getReader(), parts = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    received += value.length;
    onProgress(received / total);
  }
  const bytes = new Uint8Array(received);
  let offset = 0;
  for (const part of parts) { bytes.set(part, offset); offset += part.length; }
  return bytes;
}

function networkFailed(error) {
  console.error(error);
  if (failed) return;
  failed = true;
  setStatus('Se perdió la conexión mientras se cargaba el libro. Revisa tu internet e intenta de nuevo.', true);
  setLoadProgress(null);
  updateControls();
}

function startBackground() {
  if (backgroundStarted) return;
  backgroundStarted = true;
  // Respect the browser's data saver: then pages are downloaded only when viewed.
  const saveData = !!(navigator.connection && navigator.connection.saveData);
  if (!saveData) requestAllPreviews();
  const l = loader;
  if (!l) return; // Local file or whole-file download: everything is already here.
  if (saveData) { l.keepPieces = false; l.pieces = []; return; }
  setLoadProgress(l.loaded / l.length);
  l.stream(fraction => { if (loader === l) setLoadProgress(fraction); }).then(() => {
    if (loader !== l || l.aborted) return;
    allDataLoaded = true;
    setLoadProgress(1);
    pump();
  }, error => {
    if (loader !== l || l.aborted) return;
    console.warn('La descarga en segundo plano se detuvo; las páginas se cargarán al verlas.', error);
    setLoadProgress(null);
  });
}

// A classic script can load from a sibling file even when file:// fetch is blocked.
// This companion is loaded ONLY on local opening; GitHub Pages reads the PDF itself.
function readLocalData() {
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = './book-data.js';
    script.onload = () => window.ARTBOOK_DATA ? resolve(window.ARTBOOK_DATA) : reject(new Error('El archivo book-data.js está vacío.'));
    script.onerror = () => { script.remove(); reject(new Error('No se encontró book-data.js. Ejecuta preparar-libro.py para generarlo.')); };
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

// Starts at the same time as PDF.js itself is downloading.
// reportSize(bytes) is called as soon as the PDF's size is known (0 if never), so
// the previews can be checked against it before the PDF itself has arrived.
async function openSource(gen, reportSize) {
  if (LOCAL) {
    if (!localData) localData = await readLocalData();
    const data = decodeBase64(localData.base64);
    reportSize(data.length);
    return { data };
  }
  const l = new RangeLoader(new URL(CONFIG.pdf, location.href).href);
  let opened;
  try {
    opened = await l.open();
  } catch (error) {
    console.warn('Carga por partes no disponible; se usa la carga estándar.', error);
    reportSize(0);
    return { url: CONFIG.pdf };
  }
  reportSize(opened.full ? Number(opened.full.headers.get('Content-Length')) || 0 : l.length);
  if (opened.full) {
    // The server ignored the range request: download the whole file, showing progress.
    const data = await readWithProgress(opened.full, fraction => {
      if (gen !== generation) return;
      // With the cover preview on screen, show progress in the slim bar, not over the art.
      if (previews && !ui.book.hidden) setLoadProgress(fraction);
      else setStatus(`Abriendo el libro… ${Math.round(fraction * 100)} %`);
    });
    if (gen === generation && previews) setLoadProgress(1);
    return { data };
  }
  return { loader: l };
}

// Local PDFs are read from embedded bytes; never fetch file://.
// On GitHub Pages the URL is relative, so project subdirectories work too.
async function openBook() {
  const gen = ++generation;
  opening = true; failed = false;
  clearTimeout(resizeTimer); resizePending = false;
  previewTarget = pendingSeek = null;
  animating = false; animTarget = null; queued = 0;
  clearTimeout(tapTimer);
  resetZoom(false);
  hideScrub();
  clearDownload();
  if (loader) loader.cancel();
  loader = null; allDataLoaded = false; backgroundStarted = false;
  setLoadProgress(null);
  for (const job of jobs.values()) {
    if (job.task) job.task.cancel();
    if (job.canvas) job.canvas.width = job.canvas.height = 0;
  }
  for (const thumb of thumbs.values()) if (thumb.close) thumb.close();
  jobs.clear(); thumbs.clear(); brokenPages.clear(); pdfPagesInUse.clear();
  previews = null; previewsAllRequested = false; previewRequests.clear();
  running = 0;
  ui.progress.disabled = true;
  setStatus('Abriendo el libro…');
  ui.book.hidden = true;
  for (const el of pageElements()) {
    el.replaceChildren();
    el.dataset.page = '';
    el.classList.remove('loading', 'broken');
  }
  const oldDocument = pdf;
  pdf = null; spreads = []; current = 0;
  ui.label.textContent = 'Abriendo el libro…'; ui.progress.value = '0';
  ui.progress.style.setProperty('--fill', '0%');
  updateControls();
  updateOrientation();
  try {
    if (oldDocument) await oldDocument.destroy();
    // The PDF, PDF.js and the previews all start downloading at the same time.
    let reportSize;
    const sizePromise = new Promise(resolve => { reportSize = resolve; });
    const sourcePromise = openSource(gen, reportSize);
    sourcePromise.catch(() => reportSize(0)); // Reported below, after PDF.js loads.
    showEarlyPreview(gen, loadPreviewManifest(), sizePromise);
    const pdfjs = await getPdfLibrary();
    const source = await sourcePromise;
    if (gen !== generation) { if (source.loader) source.loader.cancel(); return; }
    const params = {
      cMapUrl: `${CONFIG.pdfjsBase}cmaps/`, cMapPacked: true,
      standardFontDataUrl: `${CONFIG.pdfjsBase}standard_fonts/`,
      isEvalSupported: false,
      rangeChunkSize: CONFIG.rangeChunkSize,
    };
    if (source.loader) {
      const l = source.loader;
      const transport = new pdfjs.PDFDataRangeTransport(l.length, l.initial.slice());
      transport.requestDataRange = (begin, end) => {
        l.request(begin, end).then(bytes => {
          if (loader !== l) return;
          try { transport.onDataRange(begin, bytes); } catch (_) { /* Request no longer pending. */ }
        }, error => { if (loader === l && !l.aborted) networkFailed(error); });
      };
      l.transport = transport;
      loader = l;
      Object.assign(params, { range: transport, disableAutoFetch: true });
    } else if (source.data) {
      allDataLoaded = true;
      params.data = source.data;
    } else {
      Object.assign(params, { url: source.url });
    }
    const doc = await pdfjs.getDocument(params).promise;
    if (gen !== generation) { doc.destroy(); return; }
    pdf = doc;
    const firstPage = await pdf.getPage(1);
    const viewport = firstPage.getViewport({ scale: 1 });
    pageRatio = viewport.width / viewport.height;
    if (previews && previews.pages !== pdf.numPages) {
      // Same file size but a different book: never show the wrong previews.
      previews = null;
      for (const thumb of thumbs.values()) if (thumb.close) thumb.close();
      thumbs.clear();
    }
    spreads = buildSpreads(pdf.numPages);
    fitBook();
    opening = false;
    // The book appears right away; the cover sharpens in as soon as it is rendered.
    showSpread(spreads[0]);
    prepareDownload();
    setStatus('');
  } catch (error) {
    if (gen !== generation) return;
    console.error(error);
    failed = true;
    setStatus(error.message && /^(No se|El archivo|Los datos)/.test(error.message) ? error.message : 'No se pudo abrir el PDF. Verifica que el archivo exista y que sea un PDF válido.', true);
    ui.label.textContent = 'Libro no disponible';
  } finally {
    if (gen === generation) {
      opening = false;
      updateOrientation(); updateControls();
      settleNavigation();
    }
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
updateFullscreenButton();
openBook();
