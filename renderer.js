/**
 * renderer.js — Main Renderer Process Logic
 * 
 * Responsibilities:
 *  1. UI event handling
 *  2. HTML-to-canvas page renderer (via hidden iframe + Canvas API)
 *  3. Virtual page buffer with LRU caching (renderer-side)
 *  4. Output mode processors (normal/ink-save/grayscale/booklet/reprint)
 *  5. Preview panel management
 *  6. PDF export via pdf-lib
 */

/* ═══════════════════════════════════════════════════════════════════
   § 1. Constants & Paper Sizes
═══════════════════════════════════════════════════════════════════ */
const PAPER_SIZES_MM = {
  A4:     { w: 210, h: 297 },
  A5:     { w: 148, h: 210 },
  Letter: { w: 215.9, h: 279.4 },
  Legal:  { w: 215.9, h: 355.6 },
  B5:     { w: 176, h: 250 },
};

const PX_PER_MM = 3.7795275591; // 96 dpi
const PT_PER_MM = 2.8346456693; // 72 dpi (PDF points)

function mm2px(mm) { return mm * PX_PER_MM; }
function mm2pt(mm) { return mm * PT_PER_MM; }

/* ═══════════════════════════════════════════════════════════════════
   § 2. App State
═══════════════════════════════════════════════════════════════════ */
const state = {
  html: '',
  sourceTitle: '',
  filePath: '',
  mode: 'normal',
  paperSize: 'A4',
  orientation: 'portrait',
  margins: { top: 15, bottom: 15, left: 15, right: 15 },
  fontScale: 100,
  lineHeight: 1.5,
  showHeader: true,
  showFooter: true,
  showPageNum: true,
  headerText: '{title}',
  footerText: '{page} / {total}',
  hfFontSize: 9,
  hfColor: '#555555',
  // Ink-save
  bgThreshold: 230,
  textDarken: 30,
  // Grayscale
  bwBrightness: 0,
  bwContrast: 10,
  // Booklet
  bookletOrder: 'normal',
  bookletGutter: 5,
  // Reprint
  reprintNup: 2,
  reprintBorder: true,
  // Runtime
  pageCount: 0,
  zoom: 1.0,
  renderedPages: [],    // Array<{ canvas, pageIndex }>
  pageCache: new Map(), // LRU canvas cache (pageIndex -> canvas)
  PAGE_CACHE_LIMIT: 20,
  isRendering: false,
};

/* ═══════════════════════════════════════════════════════════════════
   § 3. UI Helpers
═══════════════════════════════════════════════════════════════════ */
const $ = id => document.getElementById(id);

function showProgress(title, sub = '', pct = 0) {
  $('progress-overlay').classList.add('visible');
  $('progress-title').textContent = title;
  $('progress-sub').textContent = sub;
  $('progress-fill').style.width = pct + '%';
}
function updateProgress(pct, sub) {
  $('progress-fill').style.width = pct + '%';
  if (sub) $('progress-sub').textContent = sub;
}
function hideProgress() {
  $('progress-overlay').classList.remove('visible');
}

function setStatus(msg, color = 'var(--text2)') {
  $('sb-status').textContent = msg;
  $('sb-dot').style.background = color;
}

function updatePageInfo() {
  $('sb-pages').textContent = `페이지: ${state.pageCount}`;
  $('preview-info').textContent = `페이지: ${state.pageCount} | 모드: ${modeLabel(state.mode)}`;
}

function modeLabel(mode) {
  return { normal:'화면 그대로', 'ink-save':'잉크 절약', grayscale:'흑백',
           booklet:'소책자', reprint:'재판' }[mode] || mode;
}

function updateVmmUI(stats) {
  if (!stats) return;
  const pct = stats.totalBlocks > 0 ? Math.round((stats.loadedBlocks / stats.maxBlocks) * 100) : 0;
  $('vmm-fill').style.width = pct + '%';
  $('vmm-label').textContent = `${stats.loadedBlocks} / ${stats.maxBlocks} blocks`;
  $('sb-mem').textContent = `메모리: ${stats.memoryUsedKB} KB`;
  $('vmm-bar').style.display = 'block';
}

function showSourceMeta(info) {
  $('source-empty').style.display = 'none';
  $('source-meta-box').style.display = 'block';
  const meta = $('source-meta');
  const rows = [
    ['제목', info.title || '(없음)'],
    ['경로', info.filePath ? truncate(info.filePath, 30) : '–'],
    ['크기', info.size ? formatBytes(info.size) : '–'],
    ['페이지', info.pages || '0'],
  ];
  meta.innerHTML = rows.map(([k, v]) =>
    `<div class="source-meta-row"><span class="key">${k}</span><span class="val" title="${v}">${v}</span></div>`
  ).join('');
}

function truncate(str, n) { return str.length > n ? '…' + str.slice(-n) : str; }
function formatBytes(b) {
  if (b < 1024) return b + ' B';
  if (b < 1024*1024) return (b/1024).toFixed(1) + ' KB';
  return (b/1024/1024).toFixed(2) + ' MB';
}

/* ═══════════════════════════════════════════════════════════════════
   § 4. Settings Collectors
═══════════════════════════════════════════════════════════════════ */
function collectSettings() {
  state.paperSize    = $('paper-size').value;
  state.orientation  = $('orientation').value;
  state.margins.top  = +$('margin-top').value    || 15;
  state.margins.bottom = +$('margin-bottom').value || 15;
  state.margins.left  = +$('margin-left').value   || 15;
  state.margins.right = +$('margin-right').value  || 15;
  state.fontScale    = +$('font-scale').value     || 100;
  state.lineHeight   = (+$('line-height').value || 150) / 100;
  state.showHeader   = $('toggle-header').checked;
  state.showFooter   = $('toggle-footer').checked;
  state.showPageNum  = $('toggle-pagenum').checked;
  state.headerText   = $('header-text').value || '';
  state.footerText   = $('footer-text').value || '{page} / {total}';
  state.hfFontSize   = +$('hf-font-size').value || 9;
  state.hfColor      = $('hf-color').value || '#555';
  state.bgThreshold  = +$('bg-threshold').value || 230;
  state.textDarken   = +$('text-darken').value || 30;
  state.bwBrightness = +$('bw-brightness').value || 0;
  state.bwContrast   = +$('bw-contrast').value || 10;
  state.bookletOrder = $('booklet-order').value;
  state.bookletGutter= +$('booklet-gutter').value || 5;
  state.reprintNup   = +$('reprint-nup').value || 2;
  state.reprintBorder= $('reprint-border').checked;
}

function getPageDimPx() {
  const paper = PAPER_SIZES_MM[state.paperSize] || PAPER_SIZES_MM.A4;
  const isLand = state.orientation === 'landscape';
  const wMM = isLand ? paper.h : paper.w;
  const hMM = isLand ? paper.w : paper.h;
  return { wPx: mm2px(wMM), hPx: mm2px(hMM), wMM, hMM };
}

function getContentDimPx() {
  const { wPx, hPx } = getPageDimPx();
  const ml = mm2px(state.margins.left);
  const mr = mm2px(state.margins.right);
  const mt = mm2px(state.margins.top);
  const mb = mm2px(state.margins.bottom);
  const hfH = mm2px(7); // header/footer area ~7mm
  return {
    x: ml, y: mt + (state.showHeader ? hfH : 0),
    w: wPx - ml - mr,
    h: hPx - mt - mb - (state.showHeader ? hfH : 0) - (state.showFooter ? hfH : 0)
  };
}

/* ═══════════════════════════════════════════════════════════════════
   § 5. HTML → Page Segments (using hidden iframe)
═══════════════════════════════════════════════════════════════════ */
let _iframe = null;

function getIframe() {
  if (!_iframe) {
    _iframe = document.createElement('iframe');
    _iframe.style.cssText =
      'position:fixed;left:-9999px;top:-9999px;border:none;visibility:hidden;';
    document.body.appendChild(_iframe);
  }
  return _iframe;
}

/**
 * Inject HTML into hidden iframe and wait for load.
 * Returns the iframe's document.
 */
function loadHtmlIntoIframe(html, basePath) {
  return new Promise((resolve) => {
    const iframe = getIframe();
    const { wPx, hPx } = getPageDimPx();
    const { w: cw } = getContentDimPx();
    iframe.style.width  = cw + 'px';
    iframe.style.height = hPx * 3 + 'px'; // extra room for measurement

    // Derive base URL for relative resources
    let baseHref = '';
    if (basePath && !basePath.startsWith('http')) {
      const dir = basePath.replace(/\\/g, '/').replace(/\/[^/]*$/, '/');
      baseHref = `<base href="file:///${dir}">`;
    }

    const scaled = `
<!DOCTYPE html><html><head>
<meta charset="UTF-8">
${baseHref}
<style>
  * { box-sizing: border-box !important; }
  body {
    margin: 0 !important; padding: 0 !important;
    font-size: ${state.fontScale}% !important;
    line-height: ${state.lineHeight} !important;
    width: ${cw}px !important;
    background: white !important; color: black !important;
  }
  img { max-width: 100% !important; height: auto !important; }
  @media print { * { background: transparent !important; color: black !important; } }
</style>
</head><body>${html}</body></html>`;

    const blob = new Blob([scaled], { type: 'text/html' });
    const url = URL.createObjectURL(blob);
    iframe.onload = () => {
      URL.revokeObjectURL(url);
      resolve(iframe.contentDocument);
    };
    iframe.src = url;
  });
}

/**
 * Segment iframe content into page-height slices.
 * Returns array of { scrollY, height } segments.
 */
function segmentPages(iframeDoc) {
  const { hPx } = getPageDimPx();
  const { y: contentY, h: contentH } = getContentDimPx();
  const totalH = iframeDoc.documentElement.scrollHeight;
  const segments = [];
  let scrollY = 0;

  while (scrollY < totalH) {
    segments.push({ scrollY, height: contentH });
    scrollY += contentH;
  }
  return segments;
}

/* ═══════════════════════════════════════════════════════════════════
   § 6. Page Canvas Renderer
═══════════════════════════════════════════════════════════════════ */

/**
 * Render a single page to an offscreen canvas.
 * @param {Document} iframeDoc - loaded iframe document
 * @param {Object} segment - { scrollY, height }
 * @param {number} pageNum - 1-based page number
 * @param {number} totalPages - total page count
 * @returns {HTMLCanvasElement}
 */
async function renderPageToCanvas(iframeDoc, segment, pageNum, totalPages) {
  const { wPx, hPx } = getPageDimPx();
  const { x: cx, y: cy, w: cw, h: ch } = getContentDimPx();
  const hfH = mm2px(7);

  const canvas = document.createElement('canvas');
  canvas.width  = Math.round(wPx);
  canvas.height = Math.round(hPx);
  const ctx = canvas.getContext('2d');

  // ── Page background ──
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, wPx, hPx);

  // ── Capture iframe content via html2canvas-lite ──
  // We use a simpler but reliable approach: drawWindow (Firefox) or
  // manual element painting. For Electron/Chromium we use the
  // foreignObject+SVG technique which works in Chromium.
  await paintIframeRegion(ctx, iframeDoc, segment.scrollY, cx, cy, cw, ch);

  // ── Apply mode filter ──
  applyModeFilter(ctx, canvas.width, canvas.height);

  // ── Header ──
  if (state.showHeader) {
    drawHeaderFooter(ctx, 'header', pageNum, totalPages, wPx, hPx, cx, hfH);
  }
  // ── Footer ──
  if (state.showFooter) {
    drawHeaderFooter(ctx, 'footer', pageNum, totalPages, wPx, hPx, cx, hfH);
  }

  return canvas;
}

/**
 * Paint a region of an iframeDoc onto a canvas context.
 * Uses foreignObject SVG rasterisation via an Image element.
 * Works in Chromium (Electron) without any native modules.
 */
async function paintIframeRegion(ctx, iframeDoc, scrollY, x, y, w, h) {
  try {
    // Clone the body to snapshot current state
    const bodyClone = iframeDoc.body.cloneNode(true);
    bodyClone.style.overflow = 'hidden';
    bodyClone.style.width = w + 'px';
    bodyClone.style.background = '#fff';

    const xmlns = 'http://www.w3.org/2000/svg';
    const svgData = `
<svg xmlns="${xmlns}" width="${w}" height="${h}">
  <foreignObject x="0" y="${-scrollY}" width="${w}" height="${scrollY + h}">
    <html xmlns="http://www.w3.org/1999/xhtml">
      <body style="margin:0;padding:0;width:${w}px;background:#fff;overflow:hidden">
        ${iframeDoc.body.innerHTML}
      </body>
    </html>
  </foreignObject>
</svg>`;

    await new Promise((resolve, reject) => {
      const img = new Image();
      const svgBlob = new Blob([svgData], { type: 'image/svg+xml;charset=utf-8' });
      const url = URL.createObjectURL(svgBlob);
      img.onload = () => {
        ctx.drawImage(img, 0, 0, w, h, x, y, w, h);
        URL.revokeObjectURL(url);
        resolve();
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        // Fallback: draw placeholder
        ctx.fillStyle = '#f9f9f9';
        ctx.fillRect(x, y, w, h);
        ctx.fillStyle = '#333';
        ctx.font = `12px sans-serif`;
        ctx.fillText('(렌더링 불가 - 보안 제한)', x + 10, y + 30);
        resolve();
      };
      img.src = url;
    });
  } catch (e) {
    // Fallback
    ctx.fillStyle = '#f9f9f9';
    ctx.fillRect(x, y, w, h);
  }
}

/* ─── Mode Filters ───────────────────────────────────────────── */
function applyModeFilter(ctx, W, H) {
  if (state.mode === 'normal') return;

  const imgData = ctx.getImageData(0, 0, W, H);
  const d = imgData.data;

  if (state.mode === 'grayscale') {
    const bright = state.bwBrightness;
    const contrast = state.bwContrast / 100 + 1;
    for (let i = 0; i < d.length; i += 4) {
      let g = 0.299 * d[i] + 0.587 * d[i+1] + 0.114 * d[i+2];
      // Apply brightness + contrast
      g = g * contrast + bright;
      g = Math.max(0, Math.min(255, g));
      d[i] = d[i+1] = d[i+2] = g;
    }
    ctx.putImageData(imgData, 0, 0);
    return;
  }

  if (state.mode === 'ink-save') {
    const thresh = state.bgThreshold;
    const darken = state.textDarken / 100;
    for (let i = 0; i < d.length; i += 4) {
      const r = d[i], g = d[i+1], b = d[i+2];
      const lum = 0.299*r + 0.587*g + 0.114*b;
      if (lum >= thresh) {
        // Remove near-white backgrounds
        d[i] = d[i+1] = d[i+2] = 255;
      } else {
        // Darken text colors
        d[i]   = Math.max(0, r - r * darken);
        d[i+1] = Math.max(0, g - g * darken);
        d[i+2] = Math.max(0, b - b * darken);
      }
    }
    ctx.putImageData(imgData, 0, 0);
    return;
  }
}

/* ─── Header / Footer Drawing ─────────────────────────────────── */
function drawHeaderFooter(ctx, type, pageNum, totalPages, wPx, hPx, cx, hfH) {
  const m = mm2px(state.margins.left);
  const mr = mm2px(state.margins.right);
  const mt = mm2px(state.margins.top);
  const mb = mm2px(state.margins.bottom);
  const isHeader = (type === 'header');
  const lineY = isHeader ? mt + hfH - 1 : hPx - mb - hfH + 1;
  const textY = isHeader ? mt + hfH - 4 : hPx - mb - 3;

  const rawText = isHeader ? state.headerText : state.footerText;
  const text = rawText
    .replace('{title}', state.sourceTitle || 'Document')
    .replace('{page}',  String(pageNum))
    .replace('{total}', String(totalPages))
    .replace('{date}',  new Date().toLocaleDateString('ko-KR'));

  const fontSize = Math.round(mm2px(state.hfFontSize * 0.352778));

  // Draw separator line
  ctx.save();
  ctx.strokeStyle = state.hfColor;
  ctx.lineWidth = 0.5;
  ctx.globalAlpha = 0.5;
  ctx.beginPath();
  ctx.moveTo(m, lineY);
  ctx.lineTo(wPx - mr, lineY);
  ctx.stroke();
  ctx.globalAlpha = 1;

  // Draw text (split by alignment: left | center | right via pipes)
  ctx.font = `${fontSize}px sans-serif`;
  ctx.fillStyle = state.hfColor;
  ctx.textBaseline = isHeader ? 'bottom' : 'alphabetic';

  const parts = text.split('|').map(p => p.trim());
  const usableW = wPx - m - mr;

  if (parts.length === 1) {
    ctx.textAlign = 'center';
    ctx.fillText(parts[0], m + usableW / 2, textY);
  } else if (parts.length === 2) {
    ctx.textAlign = 'left';
    ctx.fillText(parts[0], m, textY);
    ctx.textAlign = 'right';
    ctx.fillText(parts[1], wPx - mr, textY);
  } else {
    ctx.textAlign = 'left';
    ctx.fillText(parts[0], m, textY);
    ctx.textAlign = 'center';
    ctx.fillText(parts[1], m + usableW / 2, textY);
    ctx.textAlign = 'right';
    ctx.fillText(parts[2], wPx - mr, textY);
  }
  ctx.restore();
}

/* ═══════════════════════════════════════════════════════════════════
   § 7. Booklet & N-up (Reprint) Post-processors
═══════════════════════════════════════════════════════════════════ */

/**
 * Reorder pages for booklet printing:
 * Standard imposition: last, first, second, second-to-last, ...
 */
function computeBookletOrder(pages) {
  const total = pages.length;
  const padded = [...pages];
  // Pad to multiple of 4
  while (padded.length % 4 !== 0) padded.push(null);

  const result = [];
  const n = padded.length;
  let lo = 0, hi = n - 1;
  while (lo < hi) {
    result.push(padded[hi]);   // right side of front sheet
    result.push(padded[lo]);   // left side of front sheet
    result.push(padded[lo+1]); // left side of back sheet
    result.push(padded[hi-1]); // right side of back sheet
    lo += 2; hi -= 2;
  }
  return state.bookletOrder === 'reverse' ? result.reverse() : result;
}

/**
 * Combine two page canvases side-by-side for booklet.
 */
function combineBookletSpread(leftCanvas, rightCanvas, gutter) {
  const { wPx, hPx } = getPageDimPx();
  const gutterPx = mm2px(gutter);
  const spreadW = wPx * 2 + gutterPx;
  const spreadCanvas = document.createElement('canvas');
  spreadCanvas.width  = Math.round(spreadW);
  spreadCanvas.height = Math.round(hPx);
  const ctx = spreadCanvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, spreadW, hPx);

  if (leftCanvas) ctx.drawImage(leftCanvas, 0, 0);
  if (rightCanvas) ctx.drawImage(rightCanvas, wPx + gutterPx, 0);

  // Gutter line
  ctx.strokeStyle = '#ddd';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(wPx, 0); ctx.lineTo(wPx, hPx);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(wPx + gutterPx, 0); ctx.lineTo(wPx + gutterPx, hPx);
  ctx.stroke();

  return spreadCanvas;
}

/**
 * N-up: place 2 or 4 pages on a single landscape sheet
 */
function buildNup(canvases, nup) {
  const { wPx, hPx } = getPageDimPx();
  // N-up is always landscape
  let sheetW, sheetH, cols, rows;
  if (nup === 4) {
    cols = 2; rows = 2;
    sheetW = hPx; sheetH = wPx; // landscape
  } else {
    cols = 2; rows = 1;
    sheetW = hPx * 2; sheetH = wPx; // landscape
    if (state.orientation === 'landscape') {
      sheetW = wPx * 2; sheetH = hPx;
    }
  }

  const cellW = sheetW / cols;
  const cellH = sheetH / rows;
  const results = [];

  for (let i = 0; i < canvases.length; i += nup) {
    const sheet = document.createElement('canvas');
    sheet.width  = Math.round(sheetW);
    sheet.height = Math.round(sheetH);
    const ctx = sheet.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, sheetW, sheetH);

    for (let j = 0; j < nup; j++) {
      const pg = canvases[i + j];
      if (!pg) continue;
      const col = j % cols;
      const row = Math.floor(j / cols);
      const dx = col * cellW, dy = row * cellH;
      const padding = 8;
      ctx.drawImage(pg, dx + padding, dy + padding, cellW - padding*2, cellH - padding*2);

      if (state.reprintBorder) {
        ctx.strokeStyle = '#aaa';
        ctx.lineWidth = 0.5;
        ctx.strokeRect(dx + padding, dy + padding, cellW - padding*2, cellH - padding*2);
      }
    }

    // Draw grid lines
    if (state.reprintBorder) {
      ctx.strokeStyle = '#ccc';
      ctx.lineWidth = 1;
      for (let c = 1; c < cols; c++) {
        ctx.beginPath(); ctx.moveTo(c*cellW, 0); ctx.lineTo(c*cellW, sheetH); ctx.stroke();
      }
      for (let r = 1; r < rows; r++) {
        ctx.beginPath(); ctx.moveTo(0, r*cellH); ctx.lineTo(sheetW, r*cellH); ctx.stroke();
      }
    }

    results.push(sheet);
  }
  return results;
}

/* ═══════════════════════════════════════════════════════════════════
   § 8. Main Render Pipeline
═══════════════════════════════════════════════════════════════════ */
async function renderAllPages() {
  if (!state.html || state.isRendering) return;
  state.isRendering = true;

  try {
    collectSettings();
    showProgress('HTML 분석 중…', '페이지 분할 계산', 5);

    // ── 8.1 Load HTML into hidden iframe ──
    const iframeDoc = await loadHtmlIntoIframe(state.html, state.filePath);
    state.sourceTitle = iframeDoc.title || 'Document';

    // ── 8.2 Segment pages ──
    const segments = segmentPages(iframeDoc);
    const totalPages = segments.length;
    state.pageCount = totalPages;
    updatePageInfo();

    showProgress('페이지 렌더링…', `0 / ${totalPages}`, 10);

    // ── 8.3 Render each page ──
    const rawCanvases = [];
    state.pageCache.clear();

    for (let i = 0; i < segments.length; i++) {
      const canvas = await renderPageToCanvas(iframeDoc, segments[i], i + 1, totalPages);
      rawCanvases.push(canvas);
      // LRU cache management
      if (state.pageCache.size >= state.PAGE_CACHE_LIMIT) {
        const oldest = state.pageCache.keys().next().value;
        state.pageCache.delete(oldest);
      }
      state.pageCache.set(i, canvas);
      updateProgress(10 + Math.round((i / segments.length) * 70), `${i+1} / ${totalPages} 페이지`);
      // Yield every 2 pages to keep UI responsive
      if (i % 2 === 1) await new Promise(r => setImmediate ? setImmediate(r) : setTimeout(r, 0));
    }

    // ── 8.4 Apply mode-specific post-processing ──
    showProgress('출력 형식 적용 중…', modeLabel(state.mode), 82);
    let finalCanvases = rawCanvases;

    if (state.mode === 'booklet') {
      const ordered = computeBookletOrder(rawCanvases);
      const spreads = [];
      for (let i = 0; i < ordered.length; i += 2) {
        spreads.push(combineBookletSpread(ordered[i], ordered[i+1], state.bookletGutter));
      }
      finalCanvases = spreads;
      state.pageCount = spreads.length;
      updatePageInfo();
    } else if (state.mode === 'reprint') {
      finalCanvases = buildNup(rawCanvases, state.reprintNup);
      state.pageCount = finalCanvases.length;
      updatePageInfo();
    }

    state.renderedPages = finalCanvases;

    // ── 8.5 Render preview ──
    showProgress('미리보기 생성 중…', '', 90);
    await buildPreview(finalCanvases);

    showSourceMeta({
      title: state.sourceTitle,
      filePath: state.filePath,
      size: state.html.length,
      pages: state.pageCount
    });
    updateProgress(100, '완료');
    setStatus('렌더링 완료', 'var(--success)');
    setTimeout(hideProgress, 600);

  } catch (err) {
    hideProgress();
    setStatus('오류: ' + err.message, 'var(--error)');
    console.error('Render error:', err);
  } finally {
    state.isRendering = false;
  }
}

/* ═══════════════════════════════════════════════════════════════════
   § 9. Preview Panel
═══════════════════════════════════════════════════════════════════ */
async function buildPreview(canvases) {
  const scroll = $('preview-scroll');
  scroll.innerHTML = '';
  scroll.className = state.mode === 'booklet' ? 'booklet-view' : '';

  const z = state.zoom;

  for (let i = 0; i < canvases.length; i++) {
    const src = canvases[i];
    if (!src) continue;

    const wrapper = document.createElement('div');
    wrapper.className = 'page-canvas-wrapper';
    wrapper.style.width  = Math.round(src.width * z) + 'px';
    wrapper.style.height = Math.round(src.height * z) + 'px';

    // Display canvas (scaled copy for performance)
    const displayCanvas = document.createElement('canvas');
    displayCanvas.className = 'page-canvas';
    displayCanvas.width  = Math.round(src.width * z);
    displayCanvas.height = Math.round(src.height * z);
    const dCtx = displayCanvas.getContext('2d');
    dCtx.drawImage(src, 0, 0, displayCanvas.width, displayCanvas.height);

    const label = document.createElement('div');
    label.className = 'page-num-label';
    label.textContent = `페이지 ${i + 1}`;

    wrapper.appendChild(displayCanvas);
    wrapper.appendChild(label);
    scroll.appendChild(wrapper);

    // Yield every 4 pages
    if (i % 4 === 3) await new Promise(r => setTimeout(r, 0));
  }

  if (canvases.length === 0) {
    scroll.innerHTML = '<div class="source-empty" style="color:#555;margin-top:60px"><div class="icon">📄</div><div>페이지가 없습니다</div></div>';
  }
}

function rebuildPreviewZoom() {
  if (state.renderedPages.length > 0) {
    buildPreview(state.renderedPages);
    $('zoom-label').textContent = Math.round(state.zoom * 100) + '%';
  }
}

/* ═══════════════════════════════════════════════════════════════════
   § 10. PDF Export
═══════════════════════════════════════════════════════════════════ */
async function exportToPdf(filePath) {
  if (state.renderedPages.length === 0) {
    alert('먼저 문서를 렌더링하세요.');
    return;
  }

  showProgress('PDF 생성 중…', '초기화', 0);

  try {
    // Dynamically require pdf-lib from node_modules
    // In Electron renderer we can use require via preload or dynamic import
    const script = document.createElement('script');
    script.src = '../node_modules/pdf-lib/dist/pdf-lib.min.js';

    // Load pdf-lib if not already loaded
    if (typeof PDFLib === 'undefined') {
      await loadScript('./node_modules/pdf-lib/dist/pdf-lib.min.js');
    }

    const { PDFDocument } = PDFLib;
    const pdfDoc = await PDFDocument.create();

    const pages = state.renderedPages;
    const total = pages.length;

    for (let i = 0; i < total; i++) {
      const srcCanvas = pages[i];
      if (!srcCanvas) continue;

      updateProgress(Math.round((i / total) * 90), `페이지 ${i+1} / ${total}`);

      // Convert canvas to PNG bytes
      const dataUrl = srcCanvas.toDataURL('image/png', 1.0);
      const base64 = dataUrl.split(',')[1];
      const pngBytes = Uint8Array.from(atob(base64), c => c.charCodeAt(0));
      const pngImage = await pdfDoc.embedPng(pngBytes);

      const { wMM, hMM } = getPageDimPx();
      const paper = PAPER_SIZES_MM[state.paperSize] || PAPER_SIZES_MM.A4;
      const isLand = state.orientation === 'landscape';
      const pgWMM = isLand ? paper.h : paper.w;
      const pgHMM = isLand ? paper.w : paper.h;

      // For booklet/reprint, use the actual canvas aspect ratio
      const aspectW = srcCanvas.width;
      const aspectH = srcCanvas.height;
      const isBookletSpread = state.mode === 'booklet';
      const pageWPt = mm2pt(isBookletSpread ? pgWMM * 2 + state.bookletGutter : pgWMM);
      const pageHPt = mm2pt(pgHMM);

      const page = pdfDoc.addPage([pageWPt, pageHPt]);
      page.drawImage(pngImage, {
        x: 0, y: 0,
        width: pageWPt, height: pageHPt,
      });

      // Yield every 5 pages
      if (i % 5 === 4) await new Promise(r => setTimeout(r, 0));
    }

    updateProgress(95, 'PDF 저장 중…');
    const pdfBytes = await pdfDoc.save();

    const result = await window.electronAPI.savePdf(filePath, Array.from(pdfBytes));
    if (result.success) {
      updateProgress(100, '완료!');
      setTimeout(() => {
        hideProgress();
        setStatus(`PDF 저장됨: ${filePath}`, 'var(--success)');
        if (confirm('PDF가 저장되었습니다. 파일 위치를 열까요?')) {
          window.electronAPI.showInFolder(filePath);
        }
      }, 500);
    } else {
      throw new Error(result.error);
    }
  } catch (err) {
    hideProgress();
    setStatus('PDF 내보내기 실패: ' + err.message, 'var(--error)');
    alert('PDF 내보내기 실패:\n' + err.message);
  }
}

function loadScript(src) {
  return new Promise((resolve, reject) => {
    if (document.querySelector(`script[src="${src}"]`)) { resolve(); return; }
    const s = document.createElement('script');
    s.src = src;
    s.onload = resolve;
    s.onerror = reject;
    document.head.appendChild(s);
  });
}

/* ═══════════════════════════════════════════════════════════════════
   § 11. Event Wiring
═══════════════════════════════════════════════════════════════════ */
document.addEventListener('DOMContentLoaded', () => {

  // ── Toolbar buttons ──
  $('btn-open-file').addEventListener('click', openFileAction);
  $('btn-load-url').addEventListener('click', loadUrlAction);
  $('url-input').addEventListener('keydown', e => { if (e.key === 'Enter') loadUrlAction(); });
  $('btn-render').addEventListener('click', renderAllPages);
  $('btn-export').addEventListener('click', exportPdfAction);

  // ── Mode buttons ──
  document.querySelectorAll('.mode-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.mode-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      state.mode = btn.dataset.mode;
      updateModeSettings(state.mode);
    });
  });

  // ── Range sliders ──
  const ranges = [
    ['font-scale',      'font-scale-val',     v => v + '%'],
    ['line-height',     'line-height-val',     v => (v/100).toFixed(1)],
    ['hf-font-size',    'hf-font-size-val',    v => v + 'pt'],
    ['bg-threshold',    'bg-threshold-val',    v => v],
    ['text-darken',     'text-darken-val',     v => v + '%'],
    ['bw-brightness',   'bw-brightness-val',   v => v],
    ['bw-contrast',     'bw-contrast-val',     v => v],
  ];
  ranges.forEach(([id, valId, fmt]) => {
    $(id).addEventListener('input', () => {
      $(valId).textContent = fmt($(id).value);
    });
  });

  // ── Panel section toggles ──
  document.querySelectorAll('.panel-section-head').forEach(head => {
    head.addEventListener('click', () => {
      const body = $(head.dataset.target);
      if (body) {
        body.classList.toggle('collapsed');
        head.querySelector('span').textContent = body.classList.contains('collapsed') ? '▸' : '▾';
      }
    });
  });

  // ── Preview zoom controls ──
  $('btn-zoom-in').addEventListener('click', () => {
    state.zoom = Math.min(3.0, state.zoom + 0.1);
    rebuildPreviewZoom();
  });
  $('btn-zoom-out').addEventListener('click', () => {
    state.zoom = Math.max(0.2, state.zoom - 0.1);
    rebuildPreviewZoom();
  });
  $('btn-zoom-fit').addEventListener('click', () => {
    const previewW = $('preview-area').clientWidth - 60;
    const { wPx } = getPageDimPx();
    state.zoom = Math.min(1.5, previewW / wPx);
    $('zoom-label').textContent = Math.round(state.zoom * 100) + '%';
    rebuildPreviewZoom();
  });

  // ── Panel resizer ──
  initResizer();

  // ── IPC listeners ──
  window.electronAPI.onLoadProgress(({ progress, stage }) => {
    updateProgress(progress, stage);
  });
  window.electronAPI.onVmmStats(stats => updateVmmUI(stats));
  window.electronAPI.onMenuOpenFile(() => openFileAction());
  window.electronAPI.onMenuOpenUrl(() => showUrlModal());
  window.electronAPI.onMenuExportPdf(() => exportPdfAction());
  window.electronAPI.onMenuAbout(() => $('about-modal').classList.add('visible'));

  // ── URL Modal ──
  $('url-modal-cancel').addEventListener('click', () => $('url-modal').classList.remove('visible'));
  $('url-modal-ok').addEventListener('click', () => {
    const url = $('url-modal-input').value.trim();
    if (url) { $('url-modal').classList.remove('visible'); $('url-input').value = url; loadUrlFromString(url); }
  });
  $('url-modal-input').addEventListener('keydown', e => { if (e.key === 'Enter') $('url-modal-ok').click(); });

  // ── About Modal ──
  $('about-close').addEventListener('click', () => $('about-modal').classList.remove('visible'));

  // ── Keyboard shortcuts ──
  document.addEventListener('keydown', e => {
    if (e.ctrlKey && e.key === 'o') { e.preventDefault(); openFileAction(); }
    if (e.ctrlKey && e.key === 'e') { e.preventDefault(); exportPdfAction(); }
    if (e.ctrlKey && e.key === 'r') { e.preventDefault(); renderAllPages(); }
    if (e.key === 'Escape') {
      $('url-modal').classList.remove('visible');
      $('about-modal').classList.remove('visible');
    }
  });

  // Auto-fit zoom on startup
  setTimeout(() => {
    const previewW = $('preview-area').clientWidth - 60;
    const { wPx } = getPageDimPx();
    state.zoom = Math.max(0.4, Math.min(1.2, previewW / wPx));
    $('zoom-label').textContent = Math.round(state.zoom * 100) + '%';
  }, 200);

  setStatus('준비됨', 'var(--success)');
});

/* ─── Mode Settings Panel Switcher ──────────────────────────── */
function updateModeSettings(mode) {
  document.querySelectorAll('.mode-settings').forEach(el => el.style.display = 'none');
  const el = $('ms-' + mode);
  if (el) el.style.display = 'block';
  else $('ms-normal').style.display = 'block';
}

/* ─── Resizer (panel drag) ────────────────────────────────────── */
function initResizer() {
  const resizer = $('resizer');
  const leftPanel = $('left-panel');
  let startX, startW, dragging = false;

  resizer.addEventListener('mousedown', e => {
    dragging = true;
    startX = e.clientX;
    startW = leftPanel.offsetWidth;
    resizer.classList.add('dragging');
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
  });
  document.addEventListener('mousemove', e => {
    if (!dragging) return;
    const dx = e.clientX - startX;
    const newW = Math.max(0, Math.min(500, startW + dx));
    leftPanel.style.width = newW + 'px';
    if (newW < 40) leftPanel.classList.add('collapsed');
    else leftPanel.classList.remove('collapsed');
  });
  document.addEventListener('mouseup', () => {
    if (dragging) {
      dragging = false;
      resizer.classList.remove('dragging');
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
    }
  });
}

/* ─── File Actions ────────────────────────────────────────────── */
async function openFileAction() {
  const filePath = await window.electronAPI.openFileDialog();
  if (!filePath) return;

  showProgress('파일 로드 중…', filePath, 0);
  setStatus('파일 읽는 중…', 'var(--accent)');

  const result = await window.electronAPI.readHtmlFile(filePath);
  if (!result.success) {
    hideProgress();
    setStatus('파일 로드 실패', 'var(--error)');
    alert('파일을 열 수 없습니다:\n' + result.error);
    return;
  }

  state.html = result.html;
  state.filePath = filePath;
  updateVmmUI(result.stats);
  setStatus('로드 완료 — 렌더링 중…', 'var(--accent)');
  hideProgress();
  await renderAllPages();
}

async function loadUrlAction() {
  const url = $('url-input').value.trim();
  if (!url) { showUrlModal(); return; }
  await loadUrlFromString(url);
}

async function loadUrlFromString(url) {
  if (!url.startsWith('http')) {
    alert('http:// 또는 https:// 로 시작하는 URL을 입력하세요.');
    return;
  }
  showProgress('URL 로드 중…', url, 0);
  setStatus('다운로드 중…', 'var(--accent)');

  const result = await window.electronAPI.fetchUrl(url);
  if (!result.success) {
    hideProgress();
    setStatus('URL 로드 실패', 'var(--error)');
    alert('URL 로드 실패:\n' + result.error);
    return;
  }

  state.html = result.html;
  state.filePath = url;
  setStatus('로드 완료 — 렌더링 중…', 'var(--accent)');
  hideProgress();
  await renderAllPages();
}

function showUrlModal() {
  $('url-modal').classList.add('visible');
  setTimeout(() => $('url-modal-input').focus(), 50);
}

async function exportPdfAction() {
  if (state.renderedPages.length === 0) {
    alert('먼저 문서를 로드하고 렌더링하세요.');
    return;
  }
  const title = (state.sourceTitle || 'ebook').replace(/[\\/:*?"<>|]/g, '_');
  const filePath = await window.electronAPI.savePdfDialog(title + '.pdf');
  if (!filePath) return;
  await exportToPdf(filePath);
}
