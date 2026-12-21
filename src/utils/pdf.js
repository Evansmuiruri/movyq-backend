/**
 * Minimal, dependency-free PDF writer for MovyQ reports.
 *
 * Produces real PDF 1.4 files (A4, built-in Helvetica / Helvetica-Bold, Flate-compressed
 * page streams) so nothing has to be installed. Supports:
 *   - a title band on the first page and a slim running header afterwards
 *   - headings, key/value summary blocks, notes
 *   - tables with wrapped cells, right-aligned numbers, zebra rows, a totals row,
 *     automatic page breaks and a repeated header row
 *   - "Page x of y" footers
 *
 * Usage: renderReport(spec) -> Buffer
 *   spec = { title, subtitle, meta: ['Generated ...'], blocks: [...] }
 *   block = { type: 'heading', text }
 *         | { type: 'kv', rows: [{ label, value, strong }] }
 *         | { type: 'table', columns: [{ key, label, width, align }], rows: [...], totals: {...} }
 *         | { type: 'note', text }
 *   table column.width is a relative weight; column.align is 'left' (default) or 'right'.
 */
const zlib = require('zlib');

const PAGE_W = 595.28;
const PAGE_H = 841.89;
const MARGIN = 40;
const CONTENT_W = PAGE_W - MARGIN * 2;
const FOOTER_Y = 24;
const BOTTOM_LIMIT = 48; // keep content above the footer

// Standard Helvetica advance widths for ASCII 32..126 (units per 1000 em)
const HELV = [278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278,
  556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556,
  1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778,
  667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556,
  333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556,
  556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584];
const HELV_BOLD = [278, 333, 474, 556, 556, 889, 722, 238, 333, 333, 389, 584, 278, 333, 278, 278,
  556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 333, 333, 584, 584, 584, 611,
  975, 722, 722, 722, 722, 667, 611, 778, 722, 278, 556, 722, 611, 833, 722, 778,
  667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 333, 278, 333, 584, 556,
  333, 556, 611, 556, 611, 556, 333, 611, 611, 278, 278, 556, 278, 889, 611, 611,
  611, 611, 389, 556, 333, 611, 556, 778, 556, 556, 500, 389, 280, 389, 584];

// Unicode characters that have a WinAnsi code (what the standard fonts use)
const WINANSI = {
  '\u20AC': '\x80', '\u2026': '\x85', '\u2018': '\x91', '\u2019': '\x92', '\u201C': '\x93',
  '\u201D': '\x94', '\u2022': '\x95', '\u2013': '\x96', '\u2014': '\x97', '\u2122': '\x99',
};

const WINANSI_BYTES = new Set(Object.values(WINANSI));

/**
 * Reduce arbitrary text to single-byte WinAnsi characters (anything else becomes '?').
 * Idempotent: text that has already been cleaned passes through unchanged.
 */
function clean(value) {
  const s = value === null || value === undefined ? '' : String(value);
  let out = '';
  for (const ch of s) {
    const code = ch.codePointAt(0);
    if (WINANSI[ch]) out += WINANSI[ch];
    else if (WINANSI_BYTES.has(ch)) out += ch;
    else if (ch === '\n' || ch === '\r' || ch === '\t') out += ' ';
    else if ((code >= 32 && code <= 126) || (code >= 160 && code <= 255)) out += ch;
    else if (code < 32 || code === 127) out += '';
    else out += '?';
  }
  return out;
}

function charWidth(ch, bold) {
  const code = ch.charCodeAt(0);
  if (code >= 32 && code <= 126) return (bold ? HELV_BOLD : HELV)[code - 32];
  if (ch === '\x95') return 350;
  if (ch === '\x96' || ch === '\x97') return bold ? 556 : 556;
  return bold ? 600 : 556;
}

function textWidth(str, size, bold) {
  let w = 0;
  for (const ch of str) w += charWidth(ch, bold);
  return (w * size) / 1000;
}

/** Word-wrap `str` into lines no wider than maxW. Long unbroken words are split. */
function wrap(str, size, bold, maxW) {
  const text = clean(str).trim();
  if (!text) return [''];
  const lines = [];
  let line = '';
  const flush = () => { if (line !== '') { lines.push(line); line = ''; } };
  for (const word of text.split(/\s+/)) {
    const candidate = line ? `${line} ${word}` : word;
    if (textWidth(candidate, size, bold) <= maxW) { line = candidate; continue; }
    flush();
    if (textWidth(word, size, bold) <= maxW) { line = word; continue; }
    // break an over-long word across lines
    let chunk = '';
    for (const ch of word) {
      if (textWidth(chunk + ch, size, bold) > maxW && chunk) { lines.push(chunk); chunk = ch; } else chunk += ch;
    }
    line = chunk;
  }
  flush();
  return lines;
}

const esc = (s) => s.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
const num = (n) => (Math.round(n * 100) / 100).toString();

function hexToRgb(hex) {
  const h = hex.replace('#', '');
  return [0, 2, 4].map((i) => (parseInt(h.slice(i, i + 2), 16) / 255).toFixed(3)).join(' ');
}

const COLORS = {
  brand: '#0F766E', brandDark: '#115E59', text: '#1F2937', muted: '#6B7280',
  line: '#D1D5DB', zebra: '#F3F4F6', headBg: '#E5F3F1', white: '#FFFFFF',
  good: '#047857', bad: '#B91C1C',
};

class Page {
  constructor() { this.ops = []; }
  rect(x, y, w, h, fill) { this.ops.push(`${hexToRgb(fill)} rg ${num(x)} ${num(y)} ${num(w)} ${num(h)} re f`); }
  line(x1, y1, x2, y2, color = COLORS.line, width = 0.5) {
    this.ops.push(`${hexToRgb(color)} RG ${width} w ${num(x1)} ${num(y1)} m ${num(x2)} ${num(y2)} l S`);
  }
  text(str, x, y, { size = 10, bold = false, color = COLORS.text } = {}) {
    const s = clean(str);
    if (!s) return;
    this.ops.push(`BT /${bold ? 'F2' : 'F1'} ${size} Tf ${hexToRgb(color)} rg ${num(x)} ${num(y)} Td (${esc(s)}) Tj ET`);
  }
}

class PdfBuilder {
  constructor({ title, subtitle, meta = [], footerLeft = 'MovyQ' }) {
    this.title = clean(title || 'Report');
    this.subtitle = clean(subtitle || '');
    this.meta = meta.map(clean);
    this.footerLeft = clean(footerLeft);
    this.pages = [];
    this.newPage(true);
  }

  newPage(first = false) {
    const page = new Page();
    this.pages.push(page);
    this.page = page;
    if (first) {
      const titleLines = wrap(this.title, 18, true, CONTENT_W).slice(0, 3);
      // Work out every baseline top-down, then size the band to fit.
      const titleBase = titleLines.map((_, i) => PAGE_H - 46 - i * 22);
      let last = titleBase[titleBase.length - 1];
      let subtitleBase = null;
      if (this.subtitle) { last -= 18; subtitleBase = last; }
      const metaBase = this.meta.map((_, i) => { last -= (i === 0 ? 15 : 12); return last; });
      if (metaBase.length) last = metaBase[metaBase.length - 1];
      const bandH = PAGE_H - (last - 12);
      page.rect(0, PAGE_H - bandH, PAGE_W, bandH, COLORS.brand);
      page.text('MovyQ', MARGIN, PAGE_H - 22, { size: 9, bold: true, color: '#CCFBF1' });
      titleLines.forEach((l, i) => page.text(l, MARGIN, titleBase[i], { size: 18, bold: true, color: COLORS.white }));
      if (subtitleBase !== null) page.text(this.subtitle, MARGIN, subtitleBase, { size: 10, color: '#E6FFFA' });
      this.meta.forEach((m, i) => page.text(m, MARGIN, metaBase[i], { size: 8, color: '#CCFBF1' }));
      this.y = PAGE_H - bandH - 22;
    } else {
      page.rect(0, PAGE_H - 26, PAGE_W, 26, COLORS.brand);
      page.text(this.title, MARGIN, PAGE_H - 17, { size: 9, bold: true, color: COLORS.white });
      this.y = PAGE_H - 26 - 22;
    }
  }

  ensure(height) {
    if (this.y - height < BOTTOM_LIMIT) { this.newPage(); return true; }
    return false;
  }

  heading(text) {
    this.ensure(46);
    this.y -= 8;
    this.page.text(text, MARGIN, this.y, { size: 12, bold: true, color: COLORS.brandDark });
    this.page.line(MARGIN, this.y - 4, PAGE_W - MARGIN, this.y - 4, COLORS.brand, 1);
    this.y -= 20;
  }

  note(text) {
    const lines = wrap(text, 8.5, false, CONTENT_W);
    this.ensure(lines.length * 11 + 6);
    lines.forEach((l) => { this.page.text(l, MARGIN, this.y, { size: 8.5, color: COLORS.muted }); this.y -= 11; });
    this.y -= 6;
  }

  kv(rows) {
    const size = 10;
    const valueW = 170;
    const labelW = CONTENT_W - valueW - 10;
    rows.forEach((row, i) => {
      const labelLines = wrap(row.label, size, !!row.strong, labelW);
      const h = labelLines.length * 13 + 6;
      this.ensure(h);
      if (row.strong) this.page.rect(MARGIN, this.y - h + 10, CONTENT_W, h, COLORS.headBg);
      else if (i % 2 === 1) this.page.rect(MARGIN, this.y - h + 10, CONTENT_W, h, COLORS.zebra);
      let color = COLORS.text;
      if (row.tone === 'good') color = COLORS.good;
      if (row.tone === 'bad') color = COLORS.bad;
      labelLines.forEach((l, li) => this.page.text(l, MARGIN + 6, this.y - 2 - li * 13, { size, bold: !!row.strong }));
      const v = clean(row.value);
      const vw = textWidth(v, size, !!row.strong);
      this.page.text(v, PAGE_W - MARGIN - 6 - vw, this.y - 2, { size, bold: !!row.strong, color });
      this.y -= h;
    });
    this.y -= 8;
  }

  table({ columns, rows, totals, emptyText = 'No records for this period.' }) {
    const size = 8.5;
    const lead = 11;
    const padX = 4;
    const padY = 4;
    const weightSum = columns.reduce((s, c) => s + (c.width || 1), 0);
    const widths = columns.map((c) => ((c.width || 1) / weightSum) * CONTENT_W);

    const drawHeader = () => {
      const heads = columns.map((c, i) => wrap(c.label, size, true, widths[i] - padX * 2));
      const h = Math.max(...heads.map((l) => l.length)) * lead + padY * 2;
      this.ensure(h + 30);
      this.page.rect(MARGIN, this.y - h + 8, CONTENT_W, h, COLORS.headBg);
      let x = MARGIN;
      heads.forEach((lines, i) => {
        lines.forEach((l, li) => {
          const w = textWidth(l, size, true);
          const tx = columns[i].align === 'right' ? x + widths[i] - padX - w : x + padX;
          this.page.text(l, tx, this.y - padY + 1 - li * lead, { size, bold: true, color: COLORS.brandDark });
        });
        x += widths[i];
      });
      this.y -= h;
    };

    const drawRow = (row, idx, strong) => {
      const cells = columns.map((c, i) => wrap(row[c.key], size, strong, widths[i] - padX * 2));
      const h = Math.max(...cells.map((l) => l.length)) * lead + padY * 2;
      if (this.y - h < BOTTOM_LIMIT) { this.newPage(); drawHeader(); }
      if (strong) this.page.rect(MARGIN, this.y - h + 8, CONTENT_W, h, COLORS.headBg);
      else if (idx % 2 === 1) this.page.rect(MARGIN, this.y - h + 8, CONTENT_W, h, COLORS.zebra);
      let x = MARGIN;
      cells.forEach((lines, i) => {
        lines.forEach((l, li) => {
          const w = textWidth(l, size, strong);
          const tx = columns[i].align === 'right' ? x + widths[i] - padX - w : x + padX;
          this.page.text(l, tx, this.y - padY + 1 - li * lead, { size, bold: strong });
        });
        x += widths[i];
      });
      this.y -= h;
    };

    drawHeader();
    if (!rows.length) {
      this.ensure(20);
      this.page.text(emptyText, MARGIN + padX, this.y - 4, { size, color: COLORS.muted });
      this.y -= 16;
    } else {
      rows.forEach((r, i) => drawRow(r, i, false));
    }
    if (totals) drawRow(totals, 0, true);
    this.page.line(MARGIN, this.y + 8, PAGE_W - MARGIN, this.y + 8, COLORS.line, 0.5);
    this.y -= 14;
  }

  toBuffer() {
    const total = this.pages.length;
    this.pages.forEach((p, i) => {
      p.line(MARGIN, FOOTER_Y + 12, PAGE_W - MARGIN, FOOTER_Y + 12, COLORS.line, 0.5);
      p.text(this.footerLeft, MARGIN, FOOTER_Y, { size: 8, color: COLORS.muted });
      const label = `Page ${i + 1} of ${total}`;
      p.text(label, PAGE_W - MARGIN - textWidth(label, 8, false), FOOTER_Y, { size: 8, color: COLORS.muted });
    });

    // Object layout: 1 Catalog, 2 Pages, 3 Helvetica, 4 Helvetica-Bold, 5 Info, then (page, content) pairs
    const objects = [];
    const add = (body) => { objects.push(body); return objects.length; };
    const FIRST_PAGE_OBJ = 6;
    const kids = this.pages.map((_, i) => `${FIRST_PAGE_OBJ + i * 2} 0 R`).join(' ');
    add(Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1'));
    add(Buffer.from(`<< /Type /Pages /Kids [${kids}] /Count ${total} >>`, 'latin1'));
    add(Buffer.from('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>', 'latin1'));
    add(Buffer.from('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>', 'latin1'));
    add(Buffer.from(`<< /Title (${esc(this.title)}) /Producer (MovyQ) /Creator (MovyQ) /CreationDate (D:${pdfDate(new Date())}) >>`, 'latin1'));
    this.pages.forEach((p, i) => {
      const contentObj = FIRST_PAGE_OBJ + i * 2 + 1;
      add(Buffer.from(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_W} ${PAGE_H}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${contentObj} 0 R >>`, 'latin1'));
      const stream = zlib.deflateSync(Buffer.from(p.ops.join('\n'), 'latin1'));
      add(Buffer.concat([Buffer.from(`<< /Length ${stream.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'), stream, Buffer.from('\nendstream', 'latin1')]));
    });

    const parts = [Buffer.from('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n', 'latin1')];
    const offsets = [];
    let pos = parts[0].length;
    objects.forEach((body, i) => {
      offsets.push(pos);
      const chunk = Buffer.concat([Buffer.from(`${i + 1} 0 obj\n`, 'latin1'), body, Buffer.from('\nendobj\n', 'latin1')]);
      parts.push(chunk);
      pos += chunk.length;
    });
    let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
    offsets.forEach((o) => { xref += `${String(o).padStart(10, '0')} 00000 n \n`; });
    xref += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R /Info 5 0 R >>\nstartxref\n${pos}\n%%EOF\n`;
    parts.push(Buffer.from(xref, 'latin1'));
    return Buffer.concat(parts);
  }
}

function pdfDate(d) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`;
}

function renderReport(spec) {
  const pdf = new PdfBuilder({
    title: spec.title,
    subtitle: spec.subtitle,
    meta: spec.meta || [],
    footerLeft: spec.footer || 'MovyQ',
  });
  for (const block of spec.blocks || []) {
    if (block.type === 'heading') pdf.heading(block.text);
    else if (block.type === 'kv') pdf.kv(block.rows);
    else if (block.type === 'table') pdf.table(block);
    else if (block.type === 'note') pdf.note(block.text);
  }
  return pdf.toBuffer();
}

module.exports = { renderReport, textWidth, wrap, clean };
