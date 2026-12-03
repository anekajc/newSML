/*!
 * report-export.js — shared Excel (.xlsx) export and Excel-like print for the report pages
 * (masterreport*.blade.php). Replaces the per-view "HTML disguised as .xls" hack.
 *
 * Source of truth is the RENDERED <table> (so custom layouts that override
 * setRowTable()/setRowHeader() export exactly what is on screen), but:
 *   - right-aligned numeric cells are converted back into REAL numbers
 *     (handles both "1,234.56" from format_number() and "1.234,56" from
 *     toLocaleString('id-ID'); codes / leading-zero values stay text),
 *   - every column is auto-fitted to its content (capped at MAX_COL_WIDTH),
 *   - colspan/rowspan become merged cells,
 *   - header row is styled, borders applied, header row frozen.
 *
 * Print ("Cetak Laporan") is built from the SAME data as the export, not from
 * window.print() of the page: a standalone HTML sheet (A4 landscape, thin borders, grey bold
 * header repeated on every page, title + periode on the first page only) is written into a
 * hidden iframe and printed from there. Wide tables are zoomed down to fit the page width.
 * fromRows() formats numbers Indonesian style (1.234,50; negatives in brackets: (1.234,50)).
 *
 * Needs: public/js/exceljs.min.js (global ExcelJS) for .xlsx. Print has no dependency.
 *
 * API:
 *   ReportExport.toXlsx (tableId, { baseName, customName, sheetName })
 *   ReportExport.toPrint(tableId, { customName, baseName, title, periode })
 *   ReportExport.fromRows(rows, 'Excel' | 'xlsx' | 'Print', { baseName, customName, sheetName, title, periode, titleLines })
 *     rows       — 2D array, row 0 = header (fromRows only)
 *   .xlsx (toXlsx & fromRows) always gets title rows above the table + a "Tanggal Cetak ...
 *   Dicetak oleh : ..." footer below it — see buildTitleLines(). Extra opts:
 *     titleLines     — replace the automatic title rows; perkiraanLabel — e.g. 'Bank';
 *     periode        — periode text override; noTitle — true = no title/footer.
 *     baseName   — file name prefix, normally $akses['xlsfilename']; "_YYYYMMDD_HHMMSS" is appended
 *     customName — if set, used as the file name as-is (replaces baseName + timestamp);
 *                  for Print it becomes the document title (= suggested PDF file name)
 *     title      — first line of the printed sheet (default: document.title)
 *     periode    — second line of the printed sheet (default: auto-read from #periodBulan +
 *                  #periodTahun, or #inputDate1 [/ #inputDate2]; omitted when empty)
 *   Any other fromRows format -> alert 'Format export tidak dikenal'.
 */
(function (window, document) {
  'use strict';

  if (window.ReportExport) { return; }

  var MAX_COL_WIDTH = 60;
  var MIN_COL_WIDTH = 6;
  var MAX_SPAN      = 200;

  var SKIP_SELECTOR = 'button, script, style, select, input, textarea, [data-noexport], .rt-colmenu, .rt-drop-menu';

  /* ------------------------------------------------------------------ */
  /* small helpers                                                       */
  /* ------------------------------------------------------------------ */

  function notify(msg) {
    if (window.alertify && typeof window.alertify.alert === 'function') {
      try { window.alertify.alert(msg); return; } catch (e) { /* fall through */ }
    }
    window.alert(msg);
  }

  function pad2(n) { return ('0' + n).slice(-2); }

  function stamp() {
    var d = new Date();
    var date = (typeof window.getDateNow === 'function')
      ? window.getDateNow('')
      : d.getFullYear() + pad2(d.getMonth() + 1) + pad2(d.getDate());
    var time = (typeof window.getTimeNow === 'function')
      ? window.getTimeNow('')
      : pad2(d.getHours()) + pad2(d.getMinutes()) + pad2(d.getSeconds());
    return date + '_' + time;
  }

  function safeFileName(name) {
    return String(name).replace(/[\\\/:*?"<>|]+/g, '_').trim();
  }

  function buildFileName(opts, ext) {
    var name;
    if (opts.customName) {
      name = opts.customName;
    } else {
      name = (opts.baseName || 'report') + '_' + stamp();
    }
    return safeFileName(name) + '.' + ext;
  }

  function download(blob, fileName) {
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    setTimeout(function () {
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    }, 1500);
  }

  // run fn after the browser had a chance to paint the "busy" cursor
  function withBusy(fn) {
    document.body.style.cursor = 'progress';
    setTimeout(function () {
      var done = function () { document.body.style.cursor = ''; };
      try {
        var p = fn();
        if (p && typeof p.then === 'function') {
          p.then(done, function (err) { done(); fail(err); });
        } else {
          done();
        }
      } catch (err) {
        done();
        fail(err);
      }
    }, 30);
  }

  function fail(err) {
    if (window.console) { console.error(err); }
    notify('Export gagal: ' + (err && err.message ? err.message : err));
  }

  /* ------------------------------------------------------------------ */
  /* reading the DOM table                                               */
  /* ------------------------------------------------------------------ */

  function isHidden(el) {
    return !!(el.style && el.style.display === 'none');
  }

  function collectText(node, out) {
    if (node.nodeType === 3) { out.push(node.nodeValue); return; }
    if (node.nodeType !== 1) { return; }
    if (node.tagName === 'BR') { out.push('\n'); return; }
    if (node.matches(SKIP_SELECTOR) || isHidden(node)) { return; }
    var kids = node.childNodes;
    for (var i = 0; i < kids.length; i++) { collectText(kids[i], out); }
  }

  function cellText(cell) {
    var out = [];
    collectText(cell, out);
    return out.join('')
      .replace(/ /g, ' ')
      .replace(/[ \t\r\f\v]+/g, ' ')
      .replace(/ ?\n ?/g, '\n')
      .trim();
  }

  function isRightAligned(cell) {
    var ta = cell.style.textAlign;
    if (ta === 'right' || ta === 'end') { return true; }
    var cl = cell.classList;
    return cl.contains('text-right') || cl.contains('text-end') ||
           cl.contains('cellcompact-right') || cl.contains('num');
  }

  function horizontalAlign(cell, isTh) {
    var ta = cell.style.textAlign;
    if (ta === 'center' || ta === 'left' || ta === 'right') { return ta; }
    var cl = cell.classList;
    if (cl.contains('text-center')) { return 'center'; }
    if (cl.contains('text-right') || cl.contains('cellcompact-right') || cl.contains('num')) { return 'right'; }
    return isTh ? 'center' : 'left';
  }

  function isBoldStyle(el) {
    var fw = el.style && el.style.fontWeight;
    return fw === 'bold' || fw === 'bolder' || /^[6-9]00$/.test(fw || '');
  }

  // "rgb(222, 226, 230)" -> "FFDEE2E6"; null for transparent / unknown
  function toArgb(css) {
    if (!css) { return null; }
    var m = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*(?:,\s*([\d.]+)\s*)?\)$/.exec(css);
    if (!m) { return null; }
    if (m[4] !== undefined && parseFloat(m[4]) === 0) { return null; }
    var hex = function (v) { return ('0' + parseInt(v, 10).toString(16)).slice(-2); };
    return ('FF' + hex(m[1]) + hex(m[2]) + hex(m[3])).toUpperCase();
  }

  /**
   * Flatten the table into cell records, honouring colspan/rowspan.
   * Returns { cells:[], rows:[], colCount }
   */
  function readTable(table) {
    var trs = table.rows;
    var occupied = [];          // occupied[outRow][col] = true (covered by an earlier rowspan/colspan)
    var cells = [];
    var rows = [];
    var colCount = 0;
    var outRow = 0;

    for (var r = 0; r < trs.length; r++) {
      var tr = trs[r];
      if (isHidden(tr)) { continue; }

      var section = tr.parentNode && tr.parentNode.tagName;
      var domCells = tr.cells;
      var allTh = domCells.length > 0;
      for (var k = 0; k < domCells.length; k++) {
        if (domCells[k].tagName !== 'TH') { allTh = false; break; }
      }

      var info = {
        index: outRow,
        inThead: section === 'THEAD',
        isHeader: tr.classList.contains('tabel_header_kolom') || (allTh && domCells.length >= 2),
        isTitle: false,
        rowBold: isBoldStyle(tr),
        rowBg: toArgb(tr.style.backgroundColor)
      };
      rows[outRow] = info;

      var col = 0;
      for (var i = 0; i < domCells.length; i++) {
        var cell = domCells[i];
        if (isHidden(cell)) { continue; }

        occupied[outRow] = occupied[outRow] || [];
        while (occupied[outRow][col]) { col++; }

        var cs = Math.min(Math.max(1, cell.colSpan || 1), MAX_SPAN);
        var rs = Math.min(Math.max(1, cell.rowSpan || 1), MAX_SPAN);
        var isTh = cell.tagName === 'TH';

        for (var rr = 0; rr < rs; rr++) {
          occupied[outRow + rr] = occupied[outRow + rr] || [];
          for (var cc = 0; cc < cs; cc++) { occupied[outRow + rr][col + cc] = true; }
        }

        var bold = info.rowBold || isBoldStyle(cell) || isTh ||
                   (cell.children.length === 1 && /^(B|STRONG)$/.test(cell.firstElementChild.tagName));

        cells.push({
          r: outRow, c: col, cs: cs, rs: rs,
          text: cellText(cell),
          isTh: isTh,
          right: isRightAligned(cell),
          align: horizontalAlign(cell, isTh),
          bold: bold,
          bg: toArgb(cell.style.backgroundColor) || info.rowBg,
          num: null,              // filled by markNumbers()
          decimals: 0
        });

        if (col + cs > colCount) { colCount = col + cs; }
        col += cs;
      }
      outRow++;
    }

    // title rows = everything before the first column-header row
    var firstHeader = -1;
    for (var x = 0; x < rows.length; x++) {
      if (rows[x] && rows[x].isHeader) { firstHeader = x; break; }
    }
    for (var y = 0; y < firstHeader; y++) { if (rows[y]) { rows[y].isTitle = true; } }

    // last row of the first contiguous run of header rows (-> freeze panes)
    var lastHeader = -1;
    if (firstHeader >= 0) {
      lastHeader = firstHeader;
      while (rows[lastHeader + 1] && rows[lastHeader + 1].isHeader) { lastHeader++; }
    }

    return { cells: cells, rows: rows, colCount: colCount, firstHeader: firstHeader, lastHeader: lastHeader };
  }

  /* ------------------------------------------------------------------ */
  /* number detection                                                    */
  /* ------------------------------------------------------------------ */

  function count(str, ch) {
    var n = 0;
    for (var i = 0; i < str.length; i++) { if (str.charAt(i) === ch) { n++; } }
    return n;
  }

  function validGroups(str, sep) {
    var parts = str.split(sep);
    if (!/^\d{1,3}$/.test(parts[0])) { return false; }
    for (var i = 1; i < parts.length; i++) {
      if (!/^\d{3}$/.test(parts[i])) { return false; }
    }
    return true;
  }

  // Strip sign/parentheses. Returns { neg, body } or null when text is not number-shaped.
  function splitSign(text) {
    var s = text.replace(/\s+/g, '');
    var neg = false;
    if (/^\(.*\)$/.test(s)) { neg = true; s = s.slice(1, -1); }
    if (s.charAt(0) === '-') { neg = true; s = s.slice(1); }
    else if (s.charAt(0) === '+') { s = s.slice(1); }
    if (!/^\d[\d.,]*$/.test(s) || /[.,]$/.test(s)) { return null; }
    return { neg: neg, body: s };
  }

  /**
   * decimalChar: '.' | ',' | null — what the table as a whole uses as decimal
   * separator (null when it can't be told).
   */
  function parseNumber(text, decimalChar) {
    var sp = splitSign(text);
    if (!sp) { return null; }
    var s = sp.body;
    var dots = count(s, '.'), commas = count(s, ',');
    var intPart = s, fracPart = '';

    if (dots && commas) {
      var last = Math.max(s.lastIndexOf('.'), s.lastIndexOf(','));
      var decCh = s.charAt(last);
      var thouCh = decCh === '.' ? ',' : '.';
      if (count(s, decCh) !== 1) { return null; }
      var head = s.slice(0, last);
      if (!validGroups(head, thouCh)) { return null; }
      intPart = head.split(thouCh).join('');
      fracPart = s.slice(last + 1);
    } else if (dots || commas) {
      var ch = dots ? '.' : ',';
      var n = dots || commas;
      var idx = s.lastIndexOf(ch);
      var before = s.slice(0, idx);
      var after = s.length - idx - 1;
      var asThousands;

      if (n > 1) {
        asThousands = true;
      } else if (decimalChar) {
        asThousands = (ch !== decimalChar);
      } else {
        asThousands = (after === 3 && /^[1-9]\d{0,2}$/.test(before));
      }

      // A page can mix formats (e.g. data rows "1,234.50" + id-ID summary "0,00"). If the
      // table-wide guess says "thousands" but the grouping is invalid, read it as a decimal.
      if (asThousands && n === 1 && !validGroups(s, ch)) { asThousands = false; }

      if (asThousands) {
        if (!validGroups(s, ch)) { return null; }
        intPart = s.split(ch).join('');
      } else {
        intPart = before;
        fracPart = s.slice(idx + 1);
      }
    }

    // codes like 007 / 0123 are text, not numbers
    if (intPart.length > 1 && intPart.charAt(0) === '0') { return null; }
    // beyond double precision (barcodes, NPWP, account numbers...) stay text
    if (intPart.length + fracPart.length > 15) { return null; }

    var num = parseFloat(intPart + (fracPart ? '.' + fracPart : ''));
    if (!isFinite(num)) { return null; }
    return { num: sp.neg ? -num : num, decimals: fracPart.length };
  }

  // Vote for the table's decimal separator using unambiguous numbers only.
  function detectDecimalChar(cells) {
    var dotVotes = 0, commaVotes = 0, seen = 0;
    for (var i = 0; i < cells.length && seen < 3000; i++) {
      var cell = cells[i];
      if (!cell.right || !cell.text) { continue; }
      var sp = splitSign(cell.text);
      if (!sp) { continue; }
      seen++;
      var s = sp.body;
      var dots = count(s, '.'), commas = count(s, ',');
      if (dots && commas) {
        if (s.lastIndexOf('.') > s.lastIndexOf(',')) { dotVotes++; } else { commaVotes++; }
      } else if (dots === 1 || commas === 1) {
        var ch = dots ? '.' : ',';
        var idx = s.indexOf(ch);
        var after = s.length - idx - 1;
        var before = s.slice(0, idx);
        if (after !== 3 || before === '0') {
          if (ch === '.') { dotVotes++; } else { commaVotes++; }
        }
      }
    }
    if (dotVotes > commaVotes) { return '.'; }
    if (commaVotes > dotVotes) { return ','; }
    return null;
  }

  function markNumbers(cells) {
    var decimalChar = detectDecimalChar(cells);
    for (var i = 0; i < cells.length; i++) {
      var cell = cells[i];
      if (!cell.right || !cell.text || cell.isTh) { continue; }
      var parsed = parseNumber(cell.text, decimalChar);
      if (parsed) { cell.num = parsed.num; cell.decimals = parsed.decimals; }
    }
  }

  /* ------------------------------------------------------------------ */
  /* column widths                                                       */
  /* ------------------------------------------------------------------ */

  function computeWidths(model) {
    var widths = [];
    for (var c = 0; c < model.colCount; c++) { widths[c] = MIN_COL_WIDTH; }

    model.cells.forEach(function (cell) {
      if (cell.cs !== 1 || model.rows[cell.r].isTitle || !cell.text) { return; }
      var longest = 0;
      cell.text.split('\n').forEach(function (line) {
        if (line.length > longest) { longest = line.length; }
      });
      var w = longest * (cell.bold ? 1.15 : 1.05) + 2;
      if (w > widths[cell.c]) { widths[cell.c] = w; }
    });

    return widths.map(function (w) { return Math.min(Math.max(w, MIN_COL_WIDTH), MAX_COL_WIDTH); });
  }

  /* ------------------------------------------------------------------ */
  /* .xlsx                                                               */
  /* ------------------------------------------------------------------ */

  var THIN = { style: 'thin', color: { argb: 'FF000000' } };
  var BORDER = { top: THIN, left: THIN, bottom: THIN, right: THIN };
  var FILL_HEADER = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD9D9D9' } };
  var FONT_PLAIN = { name: 'Calibri', size: 11 };
  var FONT_BOLD  = { name: 'Calibri', size: 11, bold: true };

  function numFmt(decimals) {
    var pos = decimals > 0 ? '#,##0.' + new Array(decimals + 1).join('0') : '#,##0';
    return pos + ';(' + pos + ')';        // positif;negatif-dalam-kurung (nilai tetap angka negatif asli)
  }

  function sheetName(opts) {
    var n = String(opts.sheetName || opts.baseName || 'Report').replace(/[\\\/?*\[\]:]+/g, ' ').trim();
    return (n || 'Report').slice(0, 31);
  }

  /* ------------------------------------------------------------------ */
  /* judul & footer Excel (semua report)                                 */
  /*                                                                     */
  /*   CV. ...   NAMA REPORT              <- perusahaan + nama menu       */
  /*   Perkiraan : 113100 (Piutang Usaha) <- hanya bila ada #modalPerkiraan */
  /*   Periode : 01/09/2026 s/d 30/09/2026                                */
  /*   [header kolom] [data ...]                                          */
  /*   Tanggal Cetak 17-11-2026 15.43.16 Dicetak oleh : USER              */
  /*                                                                     */
  /* Data perusahaan/nama menu/user dari window.ReportExportInfo (diisi   */
  /* layout masterreport*). opts yang bisa dipakai halaman:              */
  /*   titleLines     — ganti seluruh baris judul otomatis               */
  /*   perkiraanLabel — label baris perkiraan (mis. 'Bank')              */
  /*   periode        — teks periode (tanpa "Periode :")                 */
  /*   noTitle        — true = tanpa judul & footer                      */
  /* ------------------------------------------------------------------ */

  function exportInfo() { return window.ReportExportInfo || {}; }

  function slashDate(v) {
    var m = /^(\d{4})-(\d{2})-(\d{2})/.exec(v || '');
    return m ? m[3] + '/' + m[2] + '/' + m[1] : (v || '');
  }

  // input yang disembunyikan (display:none pada dirinya / induknya) tidak dihitung
  function visibleField(id) {
    var el = document.getElementById(id);
    if (!el) { return null; }
    var cs = window.getComputedStyle ? window.getComputedStyle(el) : null;
    if (el.offsetParent === null && !(cs && cs.position === 'fixed')) { return null; }
    return el;
  }

  function reportName(opts) {
    var n = String(exportInfo().namaReport || '').trim();
    // nama menu belum terdaftar -> AksesTrait mengirim href mentah (mis. "reportxxx")
    if (!n || /^(report|laporan)[a-z0-9_]*$/i.test(n)) {
      var pt = document.querySelector('.page-title');
      n = (opts.title || (pt && pt.textContent) || n || '').trim();
    }
    return n.toUpperCase();
  }

  function excelPeriode(opts) {
    if (opts.periode) { return String(opts.periode).replace(/^periode\s*:?\s*/i, ''); }
    var bulan = document.getElementById('periodBulan');
    var tahun = document.getElementById('periodTahun');
    if (bulan && tahun) { return (fieldText(bulan) + ' ' + fieldText(tahun)).trim(); }
    var d1 = visibleField('inputDate1'), d2 = visibleField('inputDate2');
    var a = d1 ? slashDate(String(d1.value || '').trim()) : '';
    var b = d2 ? slashDate(String(d2.value || '').trim()) : '';
    if (a && b) { return a + ' s/d ' + b; }
    return a || b;
  }

  // "113100 - Piutang Usaha" -> "113100 (Piutang Usaha)"
  function perkiraanText() {
    var sel = document.getElementById('modalPerkiraan');
    if (!sel || sel.selectedIndex < 0 || !sel.options[sel.selectedIndex]) { return ''; }
    var opt = sel.options[sel.selectedIndex];
    var t = String(opt.text || '').trim();
    var v = String(opt.value || '').trim();
    if (v && t.indexOf(v + ' - ') === 0) {
      var ket = t.slice(v.length + 3).trim();
      return ket ? v + ' (' + ket + ')' : v;
    }
    return t;
  }

  function buildTitleLines(opts, legacy) {
    if (opts.titleLines) { return opts.titleLines.filter(function (t) { return t !== null && t !== undefined && String(t) !== ''; }); }
    legacy = legacy || {};
    var lines = [];
    var head = ((exportInfo().perusahaan || '').trim() + '   ' + reportName(opts)).trim();
    if (head) { lines.push(head); }
    var perk = perkiraanText();
    if (perk) { lines.push((opts.perkiraanLabel || 'Perkiraan') + ' : ' + perk); }
    var per = legacy.periode || excelPeriode(opts);
    if (per) { lines.push('Periode : ' + per); }
    (legacy.extra || []).forEach(function (t) { lines.push(t); });
    return lines;
  }

  function footerLine() {
    var d = new Date();
    var tgl = pad2(d.getDate()) + '-' + pad2(d.getMonth() + 1) + '-' + d.getFullYear() + ' ' +
              pad2(d.getHours()) + '.' + pad2(d.getMinutes()) + '.' + pad2(d.getSeconds());
    var user = String(exportInfo().user || '').trim();
    return 'Tanggal Cetak ' + tgl + (user ? ' Dicetak oleh : ' + user : '');
  }

  // Tanpa border/merge: teks meluber ke sel kosong di kanannya. Baris pertama sedikit lebih besar.
  function writeTitleLines(ws, titles) {
    titles.forEach(function (t, i) {
      var tc = ws.getCell(i + 1, 1);
      tc.value = String(t);
      tc.font = (i === 0) ? { name: 'Calibri', size: 12, bold: true } : FONT_BOLD;
      tc.alignment = { horizontal: 'left', vertical: 'middle' };
    });
  }

  function writeFooterLine(ws, rowNo) {
    var fc = ws.getCell(rowNo, 1);
    fc.value = footerLine();
    fc.font = FONT_PLAIN;
    fc.alignment = { horizontal: 'left', vertical: 'middle' };
  }

  // Layout lama (doSetRowHeader) menaruh perusahaan+judul, PERIODE, "Dicetak Oleh" sebagai
  // baris judul DI DALAM tabel. Untuk Excel baris itu dibuang (tabel di layar tidak berubah)
  // dan diganti format baru; teks PERIODE & baris info lain dipakai ulang.
  function stripLegacyTitleRows(model) {
    var legacy = { periode: '', extra: [] };
    var cut = model.firstHeader;
    if (!(cut > 0)) { return legacy; }
    var perusahaan = String(exportInfo().perusahaan || '').trim().toUpperCase();

    for (var t = 0; t < cut; t++) {
      var txt = model.cells.filter(function (c) { return c.r === t; })
                           .map(function (c) { return c.text; }).join(' ')
                           .replace(/\s+/g, ' ').trim();
      if (!txt) { continue; }
      if (/dicetak\s+oleh/i.test(txt)) { continue; }
      var pm = /^periode\s*:?\s*(.*)$/i.exec(txt);
      if (pm) { legacy.periode = pm[1].trim(); continue; }
      if (perusahaan ? txt.toUpperCase().indexOf(perusahaan) !== -1 : t === 0) { continue; }
      legacy.extra.push(txt);
    }

    model.cells = model.cells.filter(function (c) { return c.r >= cut; });
    model.cells.forEach(function (c) { c.r -= cut; });
    model.rows = model.rows.slice(cut);
    model.firstHeader -= cut;
    if (model.lastHeader >= 0) { model.lastHeader -= cut; }
    return legacy;
  }

  function toXlsx(tableId, opts) {
    opts = opts || {};

    if (typeof window.ExcelJS === 'undefined') {
      notify('Library ExcelJS belum termuat (public/js/exceljs.min.js). Export Excel dibatalkan.');
      return;
    }

    var table = document.getElementById(tableId);
    if (!table || !table.rows.length) { notify('Tidak ada data untuk di-export.'); return; }

    withBusy(function () {
      var model = readTable(table);
      if (!model.cells.length) { notify('Tidak ada data untuk di-export.'); return; }
      var legacy = opts.noTitle ? null : stripLegacyTitleRows(model);
      var titles = opts.noTitle ? [] : buildTitleLines(opts, legacy);
      var off = titles.length;   // semua baris tabel bergeser turun sebanyak baris judul
      markNumbers(model.cells);
      var widths = computeWidths(model);

      var wb = new window.ExcelJS.Workbook();
      wb.creator = 'AJC';
      wb.created = new Date();
      var ws = wb.addWorksheet(sheetName(opts));

      ws.columns = widths.map(function (w) { return { width: w }; });

      var alignCache = {};
      function alignment(horizontal, wrap) {
        var key = horizontal + '|' + (wrap ? 1 : 0);
        return alignCache[key] || (alignCache[key] = { horizontal: horizontal, vertical: 'middle', wrapText: !!wrap });
      }
      var fillCache = {};
      function fill(argb) {
        return fillCache[argb] || (fillCache[argb] = { type: 'pattern', pattern: 'solid', fgColor: { argb: argb } });
      }

      var titleRowLines = {};
      var lastRow = 0;   // baris tabel terakhir (0-based, sebelum offset judul)

      writeTitleLines(ws, titles);

      model.cells.forEach(function (cell) {
        var info = model.rows[cell.r];
        var x = ws.getCell(cell.r + 1 + off, cell.c + 1);
        if (cell.r + cell.rs > lastRow) { lastRow = cell.r + cell.rs; }

        if (cell.num !== null) {
          x.value = cell.num;
          x.numFmt = numFmt(cell.decimals);
        } else {
          x.value = cell.text;      // plain string: never interpreted as a formula by ExcelJS
        }

        x.font = cell.bold ? FONT_BOLD : FONT_PLAIN;

        var lines = cell.text.split('\n').length;
        var wrap = lines > 1 || cell.text.length > MAX_COL_WIDTH || info.isHeader;

        if (info.isTitle) {
          x.alignment = alignment('left', lines > 1);
          if (lines > 1) { titleRowLines[cell.r] = Math.max(titleRowLines[cell.r] || 1, lines); }
        } else if (info.isHeader) {
          x.alignment = alignment('center', true);
          x.border = BORDER;
          x.fill = FILL_HEADER;
        } else {
          x.alignment = alignment(cell.num !== null ? 'right' : cell.align, wrap);
          x.border = BORDER;
          if (cell.bg) { x.fill = fill(cell.bg); }
        }
      });

      // merges (colspan / rowspan) — applied after values so the master cell keeps its value
      model.cells.forEach(function (cell) {
        if (cell.cs > 1 || cell.rs > 1) {
          ws.mergeCells(cell.r + 1 + off, cell.c + 1, cell.r + cell.rs + off, cell.c + cell.cs);
          if (!model.rows[cell.r].isTitle) {
            // keep borders on the whole merged block
            for (var rr = 0; rr < cell.rs; rr++) {
              for (var cc = 0; cc < cell.cs; cc++) {
                ws.getCell(cell.r + 1 + rr + off, cell.c + 1 + cc).border = BORDER;
              }
            }
          }
        }
      });

      // merged title cells do not auto-grow their row, so set the height explicitly
      Object.keys(titleRowLines).forEach(function (r) {
        ws.getRow(parseInt(r, 10) + 1 + off).height = 15 * titleRowLines[r];
      });

      if (model.lastHeader >= 0) {
        ws.views = [{ state: 'frozen', ySplit: model.lastHeader + 1 + off }];
      }

      // footer "Tanggal Cetak ... Dicetak oleh : ..." tepat di bawah baris tabel terakhir
      if (!opts.noTitle) { writeFooterLine(ws, lastRow + off + 1); }

      ws.pageSetup = { orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0 };

      return wb.xlsx.writeBuffer().then(function (buffer) {
        var blob = new Blob([buffer], {
          type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
        });
        download(blob, buildFileName(opts, 'xlsx'));
      });
    });
  }

  /* ------------------------------------------------------------------ */
  /* print — Excel-like sheet in a hidden iframe (no new tab)            */
  /*                                                                     */
  /* Both entry points (toPrint / fromRows 'Print') build the same sheet */
  /* model { extra:[], head:[[cell]], body:[[cell]] } and hand it to     */
  /* printSheet(). cell = { t, cs, rs, a:'left|right|center', b, bg }    */
  /* ------------------------------------------------------------------ */

  var PRINT_FRAME_ID = 'reportExportPrintFrame';
  var PRINT_WIDTH_PX = 1047;      // A4 landscape (297mm) minus 2 x 10mm margin, at 96dpi

  function escapeHtml(s) {
    return String(s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  // Indonesian style: '.' thousands, ',' decimals, negatives in brackets without minus sign
  function formatNumberId(v, decimals) {
    var neg = v < 0;
    var parts = Math.abs(v).toFixed(decimals).split('.');
    var out = parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, '.') + (parts[1] ? ',' + parts[1] : '');
    if (neg && /^[0.,]*$/.test(out)) { neg = false; }      // rounds to zero -> no brackets
    return neg ? '(' + out + ')' : out;
  }

  // 'YYYY-MM-DD' -> 'DD-MM-YYYY' (anything else is returned untouched)
  function dmy(v) {
    var m = /^(\d{4})-(\d{2})-(\d{2})/.exec(v || '');
    return m ? m[3] + '-' + m[2] + '-' + m[1] : (v || '');
  }

  // visible text of a <select> (selected option) or the value of any other field
  function fieldText(el) {
    if (!el) { return ''; }
    if (el.tagName === 'SELECT' && el.selectedIndex >= 0 && el.options[el.selectedIndex]) {
      var t = String(el.options[el.selectedIndex].text || '').trim();
      if (t) { return t; }
    }
    return String(el.value || '').trim();
  }

  function autoPeriode() {
    var bulan = document.getElementById('periodBulan');
    var tahun = document.getElementById('periodTahun');
    if (bulan && tahun) {
      var txt = (fieldText(bulan) + ' ' + fieldText(tahun)).trim();
      return txt ? 'Periode: ' + txt : '';
    }
    var d1 = document.getElementById('inputDate1');
    if (d1) {
      var d2 = document.getElementById('inputDate2');
      var a = dmy(String(d1.value || '').trim());
      if (!a) { return ''; }
      var b = d2 ? dmy(String(d2.value || '').trim()) : '';
      return 'Periode: ' + a + (b ? ' s/d ' + b : '');
    }
    return '';
  }

  function printDocTitle(opts, title) {
    var name = opts.customName || title ||
               (opts.baseName ? opts.baseName + '_' + stamp() : '') || 'report';
    return safeFileName(name);
  }

  function renderPrintCell(cell, tag) {
    var cls = cell.a === 'right' ? 'r' : (cell.a === 'center' ? 'c' : '');
    if (cell.b && tag === 'td') { cls += ' b'; }
    var attrs = '';
    if (cls.trim()) { attrs += ' class="' + cls.trim() + '"'; }
    if (cell.cs > 1) { attrs += ' colspan="' + cell.cs + '"'; }
    if (cell.rs > 1) { attrs += ' rowspan="' + cell.rs + '"'; }
    if (cell.bg && tag === 'td') { attrs += ' style="background:' + escapeHtml(cell.bg) + '"'; }
    return '<' + tag + attrs + '>' + escapeHtml(cell.t).replace(/\r?\n/g, '<br>') + '</' + tag + '>';
  }

  function renderPrintRows(rows, tag) {
    return rows.map(function (row) {
      return '<tr>' + row.map(function (cell) { return renderPrintCell(cell, tag); }).join('') + '</tr>';
    }).join('');
  }

  var PRINT_CSS =
    '@page { size: A4 landscape; margin: 10mm; }' +
    '* { box-sizing: border-box; -webkit-print-color-adjust: exact; print-color-adjust: exact; }' +
    'html, body { margin: 0; padding: 0; background: #fff; }' +
    'body { font-family: Calibri, Arial, sans-serif; font-size: 10px; color: #000; }' +
    '.ttl { font-size: 14px; font-weight: bold; margin: 0 0 2px; }' +
    '.per, .ext { font-size: 10px; margin: 0 0 2px; }' +
    '.gap { height: 6px; }' +
    'table { width: 100%; border-collapse: collapse; }' +
    'th, td { border: 1px solid #000; padding: 2px 4px; font-size: 9px; vertical-align: middle;' +
    ' text-align: left; overflow-wrap: break-word; }' +
    'th { background: #D9D9D9; font-weight: bold; text-align: center; }' +
    'td.b { font-weight: bold; }' +
    '.r { text-align: right; white-space: nowrap; }' +
    '.c { text-align: center; }' +
    'thead { display: table-header-group; }' +
    'tr { page-break-inside: avoid; break-inside: avoid; }';

  function buildPrintHtml(sheet, opts) {
    var title = String(opts.title || document.title || '').trim();
    var periode = String(opts.periode || autoPeriode() || '').trim();

    var top = '';
    if (title) { top += '<div class="ttl">' + escapeHtml(title) + '</div>'; }
    if (periode) { top += '<div class="per">' + escapeHtml(periode) + '</div>'; }
    (sheet.extra || []).forEach(function (line) {
      var low = line.toLowerCase();
      if (low === title.toLowerCase() || low === periode.toLowerCase()) { return; }
      if (periode && /^periode/i.test(line)) { return; }
      top += '<div class="ext">' + escapeHtml(line) + '</div>';
    });
    if (top) { top += '<div class="gap"></div>'; }

    var table = '<table id="sheet">' +
      (sheet.head.length ? '<thead>' + renderPrintRows(sheet.head, 'th') + '</thead>' : '') +
      '<tbody>' + renderPrintRows(sheet.body, 'td') + '</tbody></table>';

    return '<!DOCTYPE html><html><head><meta charset="utf-8"><title>' +
      escapeHtml(printDocTitle(opts, title)) + '</title><style>' + PRINT_CSS + '</style></head><body>' +
      top + '<div id="wrap">' + table + '</div></body></html>';
  }

  function removeFrame(frame) {
    if (frame && frame.parentNode) { frame.parentNode.removeChild(frame); }
  }

  // Shrink the table (CSS zoom, Chrome/Edge) when its natural width exceeds the printable width.
  function fitToWidth(doc) {
    var table = doc.getElementById('sheet');
    var wrap = doc.getElementById('wrap');
    if (!table || !wrap) { return; }
    var avail = wrap.clientWidth;
    var natural = table.offsetWidth;
    if (avail > 0 && natural > avail + 1) {
      table.style.zoom = String(Math.max(0.25, avail / natural));
    }
  }

  // Resolves once the print dialog has been handed over (print() blocks in Chrome/Edge).
  function printSheet(sheet, opts) {
    var html = buildPrintHtml(sheet, opts);

    var old = document.getElementById(PRINT_FRAME_ID);
    while (old) { removeFrame(old); old = document.getElementById(PRINT_FRAME_ID); }

    return new Promise(function (resolve, reject) {
      var frame = document.createElement('iframe');
      frame.id = PRINT_FRAME_ID;
      frame.setAttribute('aria-hidden', 'true');
      frame.style.cssText = 'position:fixed;left:-10000px;top:0;width:' + PRINT_WIDTH_PX +
                            'px;height:100px;border:0;';

      frame.onload = function () {
        frame.onload = null;
        try {
          var win = frame.contentWindow;
          fitToWidth(frame.contentDocument);

          var cleaned = false;
          var cleanup = function () {
            if (cleaned) { return; }
            cleaned = true;
            removeFrame(frame);
          };
          win.addEventListener('afterprint', function () { setTimeout(cleanup, 300); });
          setTimeout(cleanup, 60000);

          win.focus();
          win.print();
          resolve();
        } catch (err) {
          removeFrame(frame);
          reject(err);
        }
      };

      frame.srcdoc = html;
      document.body.appendChild(frame);
    });
  }

  // table model (readTable) -> sheet model
  function modelToSheet(model) {
    var byRow = {};
    model.cells.forEach(function (cell) { (byRow[cell.r] = byRow[cell.r] || []).push(cell); });

    var sheet = { extra: [], head: [], body: [] };
    for (var r = 0; r < model.rows.length; r++) {
      var info = model.rows[r];
      var cells = byRow[r];
      if (!info || !cells || !cells.length) { continue; }
      cells.sort(function (a, b) { return a.c - b.c; });

      if (info.isTitle) {
        var line = cells.map(function (cell) { return cell.text; })
          .filter(function (t) { return t; }).join(' ').replace(/\s*\n\s*/g, ' ').trim();
        if (line) { sheet.extra.push(line); }
        continue;
      }

      var inHead = model.firstHeader >= 0 && r >= model.firstHeader && r <= model.lastHeader;
      var out = cells.map(function (cell) {
        return {
          t: cell.text, cs: cell.cs, rs: cell.rs,
          a: inHead ? 'center' : (cell.right ? 'right' : cell.align),
          b: cell.bold,
          bg: inHead ? null : (cell.bg ? '#' + cell.bg.slice(2) : null)
        };
      });
      (inHead ? sheet.head : sheet.body).push(out);
    }
    return sheet;
  }

  // 2D array (row 0 = header) -> sheet model
  function rowsToSheet(rows, colCount, decs, boldRows) {
    boldRows = boldRows || {};
    var sheet = { extra: [], head: [], body: [] };
    var head = [];
    for (var c = 0; c < colCount; c++) {
      head.push({ t: textOf(rows[0][c]), cs: 1, rs: 1, a: 'center', b: true, bg: null });
    }
    sheet.head.push(head);

    for (var r = 1; r < rows.length; r++) {
      var out = [];
      for (var c2 = 0; c2 < colCount; c2++) {
        var v = rows[r][c2];
        var bold = !!boldRows[r];
        if (isNum(v)) {
          out.push({ t: formatNumberId(v, decs[c2]), cs: 1, rs: 1, a: 'right', b: bold, bg: null });
        } else {
          out.push({ t: textOf(v), cs: 1, rs: 1, a: 'left', b: bold, bg: null });
        }
      }
      sheet.body.push(out);
    }
    return sheet;
  }

  function toPrint(tableId, opts) {
    opts = opts || {};

    var table = document.getElementById(tableId);
    if (!table || !table.rows.length) { notify('Tidak ada data untuk dicetak.'); return; }

    withBusy(function () {
      var model = readTable(table);
      var sheet = modelToSheet(model);
      if (!sheet.body.length) { notify('Tidak ada data untuk dicetak.'); return; }
      return printSheet(sheet, opts);
    });
  }

  /* ------------------------------------------------------------------ */
  /* fromRows — export a plain 2D array (row 0 = header)                 */
  /*                                                                     */
  /* For pages that build their own flat data array (instead of reading  */
  /* the on-screen table). JS numbers become real Excel numbers; strings */
  /* stay text. Same look as toXlsx: styled header, borders, frozen      */
  /* header + filter, auto-fit widths.                                  */
  /*   fmt: 'Excel' | 'xlsx' | 'Print'                                   */
  /* ------------------------------------------------------------------ */

  function isNum(v) { return typeof v === 'number' && isFinite(v); }

  // decimals per column: 0 when every value is an integer, else max seen (min 2, max 4)
  function columnDecimals(rows, colCount) {
    var decs = [];
    for (var c = 0; c < colCount; c++) { decs[c] = 0; }
    for (var r = 1; r < rows.length; r++) {
      var row = rows[r];
      for (var c2 = 0; c2 < colCount; c2++) {
        var v = row[c2];
        if (!isNum(v) || Math.floor(v) === v) { continue; }
        var s = String(Math.round(v * 10000) / 10000);
        var idx = s.indexOf('.');
        var d = idx < 0 ? 0 : s.length - idx - 1;
        if (d > decs[c2]) { decs[c2] = d; }
      }
    }
    return decs.map(function (d) { return d > 0 ? Math.min(Math.max(d, 2), 4) : 0; });
  }

  function textOf(v) { return (v === null || v === undefined) ? '' : String(v); }

  function derivedSheetName(opts) {
    if (opts.sheetName) { return opts.sheetName; }
    var n = String(opts.customName || opts.baseName || '').replace(/[_\-\s]*\d.*$/, '').replace(/_/g, ' ').trim();
    return n || 'Report';
  }

  function fromRows(rows, fmt, opts) {
    opts = opts || {};
    var isXlsx = (fmt === 'Excel' || fmt === 'xlsx');
    if (!isXlsx && fmt !== 'Print') { notify('Format export tidak dikenal: ' + fmt); return; }
    if (!rows || rows.length < 2) { notify('Tidak ada data untuk di-export.'); return; }

    var colCount = 0;
    rows.forEach(function (row) { if (row.length > colCount) { colCount = row.length; } });
    var decs = columnDecimals(rows, colCount);

    // opts.boldRows: indeks baris (di `rows`, header = 0) yang dicetak tebal, mis. baris
    // subtotal/grand total. Opsional -- tanpa opsi ini hasilnya sama seperti sebelumnya.
    var boldRows = {};
    (opts.boldRows || []).forEach(function (i) { boldRows[i] = true; });

    if (!isXlsx) {
      withBusy(function () {
        return printSheet(rowsToSheet(rows, colCount, decs, boldRows), opts);
      });
      return;
    }

    if (typeof window.ExcelJS === 'undefined') {
      notify('Library ExcelJS belum termuat (public/js/exceljs.min.js). Export Excel dibatalkan.');
      return;
    }

    withBusy(function () {
      // widths from content (header counts a little wider because it is bold)
      var widths = [];
      for (var c = 0; c < colCount; c++) { widths[c] = MIN_COL_WIDTH; }
      rows.forEach(function (row, r) {
        for (var c2 = 0; c2 < colCount; c2++) {
          var v = row[c2], text;
          if (r > 0 && isNum(v)) {
            text = v.toLocaleString('en-US', { minimumFractionDigits: decs[c2], maximumFractionDigits: decs[c2] });
          } else {
            text = textOf(v);
          }
          var longest = 0;
          text.split('\n').forEach(function (line) { if (line.length > longest) { longest = line.length; } });
          var w = longest * (r === 0 ? 1.15 : 1.05) + 2;
          if (w > widths[c2]) { widths[c2] = w; }
        }
      });
      widths = widths.map(function (w) { return Math.min(Math.max(w, MIN_COL_WIDTH), MAX_COL_WIDTH); });

      var wb = new window.ExcelJS.Workbook();
      wb.creator = 'AJC';
      wb.created = new Date();
      var ws = wb.addWorksheet(String(derivedSheetName(opts)).replace(/[\\\/?*\[\]:]+/g, ' ').trim().slice(0, 31) || 'Report');
      ws.columns = widths.map(function (w) { return { width: w }; });

      var ALIGN_HEAD  = { horizontal: 'center', vertical: 'middle', wrapText: true };
      var ALIGN_NUM   = { horizontal: 'right',  vertical: 'middle' };
      var ALIGN_TEXT  = { horizontal: 'left',   vertical: 'middle' };
      var ALIGN_WRAP  = { horizontal: 'left',   vertical: 'middle', wrapText: true };
      var fmts = decs.map(numFmt);

      // Judul (perusahaan + nama report, perkiraan/bank, periode) di atas header kolom --
      // lihat buildTitleLines(). Footer "Tanggal Cetak ..." ditulis setelah data.
      var titles = opts.noTitle ? [] : buildTitleLines(opts);
      var off = titles.length;
      writeTitleLines(ws, titles);

      rows.forEach(function (row, r) {
        for (var c3 = 0; c3 < colCount; c3++) {
          var v = row[c3];
          var x = ws.getCell(r + 1 + off, c3 + 1);
          x.border = BORDER;

          if (r === 0) {
            x.value = textOf(v);
            x.font = FONT_BOLD;
            x.fill = FILL_HEADER;
            x.alignment = ALIGN_HEAD;
          } else if (isNum(v)) {
            x.value = v;
            x.numFmt = fmts[c3];
            x.font = boldRows[r] ? FONT_BOLD : FONT_PLAIN;
            x.alignment = ALIGN_NUM;
          } else {
            var t = textOf(v);
            x.value = t;               // plain string: never a formula
            x.font = boldRows[r] ? FONT_BOLD : FONT_PLAIN;
            x.alignment = (t.indexOf('\n') >= 0 || t.length > MAX_COL_WIDTH) ? ALIGN_WRAP : ALIGN_TEXT;
          }
        }
      });

      if (!opts.noTitle) { writeFooterLine(ws, rows.length + off + 1); }

      ws.views = [{ state: 'frozen', ySplit: 1 + off }];
      ws.autoFilter = { from: { row: 1 + off, column: 1 }, to: { row: 1 + off, column: colCount } };
      ws.pageSetup = { orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0 };

      return wb.xlsx.writeBuffer().then(function (buffer) {
        var blob = new Blob([buffer], {
          type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
        });
        download(blob, buildFileName(opts, 'xlsx'));
      });
    });
  }

  window.ReportExport = { toXlsx: toXlsx, toPrint: toPrint, fromRows: fromRows };

})(window, document);
