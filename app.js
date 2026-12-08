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
};
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
const smallPortrait = matchMedia('(orientation: portrait) and (max-width: 700px)');
let pdf, spreads = [], current = 0, pageRatio = 0.75;
let pageWidth = 0, pageHeight = 0, busy = true, failed = false, portraitAccepted = false;
let resizePending = false, resizeTimer, gesture = null;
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
  updateControls();
  try {
    const spread = spreads[current];
    const size = fitBook();
    const images = await loadImages([spread.left, spread.right], size);
    showSpread(spread, images);
  } catch (error) {
    console.error(error);
    failed = true;
    setStatus('No se pudo ajustar el tamaño del libro. Intenta abrirlo de nuevo.', true);
  } finally {
    busy = false; updateControls(); trimCache();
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
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.target === ui.progress) return;
  if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
    event.preventDefault(); turn(event.key === 'ArrowRight' ? 1 : -1);
  }
});

// Tap a visible page or swipe horizontally. Works with mouse, touch and pen.
ui.book.addEventListener('pointerdown', event => {
  if (!event.isPrimary || busy || failed || (event.pointerType === 'mouse' && event.button !== 0)) return;
  const page = event.target.closest('.slot');
  if (!page) return;
  gesture = { id: event.pointerId, x: event.clientX, y: event.clientY, side: page === ui.left ? -1 : 1 };
  ui.book.setPointerCapture(event.pointerId);
});
ui.book.addEventListener('pointerup', event => {
  if (!gesture || gesture.id !== event.pointerId) return;
  const { x, y, side } = gesture; gesture = null;
  const dx = event.clientX - x, dy = event.clientY - y;
  if (Math.abs(dx) > 35 && Math.abs(dx) > Math.abs(dy) * 1.2) turn(dx < 0 ? 1 : -1);
  else if (Math.hypot(dx, dy) < 12) turn(side);
});
ui.book.addEventListener('pointercancel', () => { gesture = null; });
ui.book.addEventListener('lostpointercapture', () => { gesture = null; });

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
      const source = LOCAL
        ? { data: decodeBase64(localData.base64) }
        : { url: CONFIG.pdf };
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
