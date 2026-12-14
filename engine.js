/*
 * QuoteAudit engine — JavaScript port of QuoteAudit Pro v1.1 parse logic.
 *
 * Source of truth: quoteaudit-pro-v1.1-ship/src/quote_audit_app.py
 * (MONEY_RE, SIMPLE_RE, SKIP_PREFIXES, 1-cent tolerance, line-math +
 * subtotal mismatch, unparsed currency lines, CSV DictReader semantics).
 *
 * Browser + Node, no dependencies. UMD-ish:
 *   Browser:  window.QuoteAudit.parseQuoteText(text)
 *   Node:     const { parseQuoteText } = require('./engine.js');
 *
 * Honest limits (inherited from the Python engine, kept for parity):
 * amounts must carry exactly two decimals ("$5" / "$5.5" do not parse as
 * money), quantities in text mode carry no commas, and skip prefixes match
 * without a word boundary ("Totalizer ..." is skipped, same as Python).
 * Deliberate graceful deviations from Python, only where Python crashes or
 * produces NaN: non-finite CSV numbers and absurdly long lines become
 * "unparsed" anomalies here instead of raising.
 */
(function (root, factory) {
  'use strict';
  var api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  } else {
    root.QuoteAudit = api;
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var MAX_LINES = 10000;        // hard cap on processed lines/records
  var MAX_LINE_LENGTH = 5000;   // collapsed chars; longer lines never regex-match
  var TOLERANCE_CENTS = 1;      // one cent, compared in integer cents (as Python)

  // Same patterns as the Python source.
  var MONEY_RE = /^(.+?)\s+(\d+(?:\.\d+)?)\s+\$?([\d,]+\.\d{2})\s+\$?([\d,]+\.\d{2})$/;
  var SIMPLE_RE = /^(.+?)\s+\$?([\d,]+\.\d{2})$/;
  var CURRENCY_TOKEN_RE = /\$[\d,]+\.\d{2}/;
  var AMOUNT_TOKEN_RE = /\$?[\d,]+\.\d{2}/g;
  var AMOUNT_TOKEN_FIRST_RE = /\$?[\d,]+\.\d{2}/;
  var SKIP_PREFIXES = ['subtotal', 'total', 'tax', 'grand total', 'balance due', 'amount due'];

  // Python str.split()/strip() whitespace set (close approximation).
  var PY_WS = '\\t\\n\\v\\f\\r \\x1c-\\x1f\\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000';
  var PY_WS_RUN_RE = new RegExp('[' + PY_WS + ']+');
  var PY_TRIM_RE = new RegExp('^[' + PY_WS + ']+|[' + PY_WS + ']+$', 'g');

  function pyTrim(s) { return s.replace(PY_TRIM_RE, ''); }
  function collapseWs(s) {
    return s.split(PY_WS_RUN_RE).filter(function (p) { return p !== ''; }).join(' ');
  }
  function startsWithSkip(lower) {
    for (var i = 0; i < SKIP_PREFIXES.length; i++) {
      if (lower.indexOf(SKIP_PREFIXES[i]) === 0) return true;
    }
    return false;
  }
  function firstCodePoints(s, n) {
    return Array.from(s).slice(0, n).join('');
  }

  /* ---- Python float()/round()/format() semantics ----------------------- */

  // Python float(str): ASCII digits, optional sign, '.', exponent,
  // single underscores between digits, inf/infinity/nan. Returns NaN for
  // anything Python would raise ValueError on (e.g. hex, commas, '').
  var PY_FLOAT_RE = /^[+-]?(?:\d(?:_?\d)*(?:\.(?:\d(?:_?\d)*)?)?|\.\d(?:_?\d)*)(?:[eE][+-]?\d(?:_?\d)*)?$/;
  var PY_FLOAT_SPECIAL_RE = /^[+-]?(?:inf(?:inity)?|nan)$/i;
  function pythonFloat(raw) {
    var s = pyTrim(String(raw));
    if (PY_FLOAT_SPECIAL_RE.test(s)) return Number(s.replace(/infinity/i, 'Infinity').replace(/inf/i, 'Infinity'));
    if (!PY_FLOAT_RE.test(s)) return NaN;
    return Number(s.replace(/_/g, ''));
  }
  // Python to_float(): strip every '$' and ',', then float().
  function toFloat(raw) {
    return pythonFloat(String(raw).replace(/\$/g, '').replace(/,/g, ''));
  }

  // Exact round-half-even of a double to 2 decimals, as Python round(x, 2).
  // toFixed(20) exposes the true binary value far past the cent digit, so
  // ties (0.125) and near-ties (2.675) resolve exactly like Python.
  // Returns { negative, totalCents: BigInt } for |x| < 1e21, else null.
  function roundedCents(x) {
    var negative = x < 0 || Object.is(x, -0);
    var ax = Math.abs(x);
    if (!isFinite(ax) || ax >= 1e21) return null;
    var s = ax.toFixed(20);
    var dot = s.indexOf('.');
    var intPart = s.slice(0, dot);
    var frac = s.slice(dot + 1);
    var kept = frac.slice(0, 2);
    var rest = frac.slice(2);
    var totalCents = BigInt(intPart) * 100n + BigInt(kept);
    var half = '5' + '0'.repeat(rest.length - 1);
    if (rest > half || (rest === half && (totalCents % 2n) === 1n)) {
      totalCents += 1n;
    }
    return { negative: negative, totalCents: totalCents };
  }
  function round2(x) {
    var r = roundedCents(x);
    if (!r) return x; // huge/non-finite: Python keeps the float; so do we
    var dollars = r.totalCents / 100n;
    var cents = r.totalCents % 100n;
    var text = dollars.toString() + '.' + cents.toString().padStart(2, '0');
    var value = Number(text);
    return r.negative ? -value : value; // preserves -0 like Python
  }
  // Python _cents(val) = int(round(val * 100)) — half-even on the product.
  function centsOf(val) {
    var scaled = val * 100;
    var floor = Math.floor(scaled);
    var diff = scaled - floor;
    if (diff < 0.5) return floor;
    if (diff > 0.5) return floor + 1;
    return floor % 2 === 0 ? floor : floor + 1; // exact tie -> even
  }
  // Python f"${v:,.2f}" — note the sign lands after the '$': "$-5.00".
  function formatMoney(v) {
    var r = roundedCents(v);
    if (!r) return '$' + String(v);
    var dollars = (r.totalCents / 100n).toString();
    var cents = (r.totalCents % 100n).toString().padStart(2, '0');
    var grouped = dollars.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    return '$' + (r.negative ? '-' : '') + grouped + '.' + cents;
  }
  // Python f"{qty:g}" — 6 significant digits, exponent outside [-4, 6).
  function formatQty(qty) {
    if (!isFinite(qty)) return String(qty).toLowerCase().replace('infinity', 'inf');
    if (qty === 0) return Object.is(qty, -0) ? '-0' : '0';
    var sign = qty < 0 ? '-' : '';
    var expForm = Math.abs(qty).toExponential(5); // "d.dddddde±X"
    var ePos = expForm.indexOf('e');
    var digits = expForm.slice(0, ePos).replace('.', '');
    var exp = parseInt(expForm.slice(ePos + 1), 10);
    if (exp < -4 || exp >= 6) {
      var mantissa = (digits[0] + '.' + digits.slice(1)).replace(/\.?0+$/, '');
      var expText = (exp < 0 ? '-' : '+') + String(Math.abs(exp)).padStart(2, '0');
      return sign + mantissa + 'e' + expText;
    }
    var fixed;
    if (exp >= 0) {
      var intPart = digits.slice(0, exp + 1).padEnd(exp + 1, '0');
      var fracPart = digits.slice(exp + 1).replace(/0+$/, '');
      fixed = fracPart ? intPart + '.' + fracPart : intPart;
    } else {
      var frac = ('0'.repeat(-exp - 1) + digits).replace(/0+$/, '');
      fixed = '0.' + frac;
    }
    return sign + fixed;
  }

  // Python check_line_math(): anomaly string or null.
  function checkLineMath(desc, qty, unit, total) {
    var expected = round2(qty * unit);
    if (Math.abs(centsOf(expected) - centsOf(total)) > TOLERANCE_CENTS) {
      return "Line math: '" + desc + "' " + formatQty(qty) + ' x ' + formatMoney(unit) +
        ' = ' + formatMoney(expected) + ' but line total is ' + formatMoney(total);
    }
    return null;
  }

  /* ---- CSV (Python csv.DictReader semantics) --------------------------- */

  // Records as arrays of strings; a blank line yields [] exactly like
  // Python's csv reader (DictReader then skips it without counting it).
  function parseCsvRecords(text) {
    var records = [];
    var record = [];
    var field = '';
    var inQuotes = false;
    var fieldStarted = false; // any char (or opening quote) seen for this field
    var lineHasContent = false;
    var i = 0;
    var n = text.length;

    function endField() { record.push(field); field = ''; fieldStarted = false; }
    function endRecord() {
      if (!lineHasContent && record.length === 0 && field === '') {
        records.push([]); // blank line
      } else {
        endField();
        records.push(record);
      }
      record = [];
      lineHasContent = false;
    }

    while (i < n) {
      var ch = text[i];
      if (inQuotes) {
        if (ch === '"') {
          if (text[i + 1] === '"') { field += '"'; i += 2; }
          else { inQuotes = false; i += 1; }
        } else { field += ch; i += 1; }
        continue;
      }
      if (ch === '"' && !fieldStarted) {
        inQuotes = true; fieldStarted = true; lineHasContent = true; i += 1;
      } else if (ch === ',') {
        lineHasContent = true; endField(); i += 1;
      } else if (ch === '\r' || ch === '\n') {
        if (ch === '\r' && text[i + 1] === '\n') i += 1;
        i += 1;
        endRecord();
      } else {
        field += ch; fieldStarted = true; lineHasContent = true; i += 1;
      }
    }
    if (inQuotes || lineHasContent || record.length > 0 || field !== '') {
      endField();
      records.push(record);
    }
    return records;
  }

  var CSV_DESC_HEADERS = ['Description', 'Item'];
  var CSV_VALUE_HEADERS = ['Qty', 'Quantity', 'Unit_Price', 'Price', 'Line_Total', 'Total', 'Amount'];
  function looksLikeCsvHeader(record) {
    if (!record || record.length < 2) return false;
    // Detection trims fields ("Description, Qty, ..."), but field lookup
    // later stays exact, matching Python DictReader header semantics.
    var fields = record.map(function (f) { return pyTrim(f); });
    var hasDesc = CSV_DESC_HEADERS.some(function (h) { return fields.indexOf(h) !== -1; });
    var hasValue = CSV_VALUE_HEADERS.some(function (h) { return fields.indexOf(h) !== -1; });
    return hasDesc && hasValue;
  }

  function parseCsv(text, maxLines, result) {
    var records = parseCsvRecords(text.replace(/^\uFEFF/, '')); // utf-8-sig, as Python
    result.totalLines = records.length;
    var headers = records.length ? records[0] : [];
    var processed = Math.min(records.length, maxLines);
    result.processedLines = processed;
    result.truncated = records.length > maxLines;

    var rowIdx = 1; // header is row 1; DictReader enumerate starts data at 2
    for (var r = 1; r < processed; r++) {
      var rec = records[r];
      if (rec.length === 0) continue; // blank line: skipped, not counted
      rowIdx += 1;
      var row = {};
      for (var c = 0; c < headers.length; c++) {
        row[headers[c]] = c < rec.length ? rec[c] : null; // dup headers: last wins
      }
      var desc = pyTrim(row.Description || row.Item || '');
      if (!desc) continue;
      var lower = desc.toLowerCase();
      if (startsWithSkip(lower)) {
        if (lower.indexOf('subtotal') === 0) {
          var rawSub = String(row.Line_Total || row.Total || row.Amount || '');
          var mAmt = AMOUNT_TOKEN_FIRST_RE.exec(rawSub);
          if (mAmt) result.statedSubtotal = toFloat(mAmt[0]);
        }
        continue;
      }
      var rawQty = row.Qty || row.Quantity || 1;
      var qty = typeof rawQty === 'number' ? rawQty : pythonFloat(rawQty);
      var total = toFloat(row.Line_Total || row.Total || row.Amount || '0');
      var rawUnit = row.Unit_Price || row.Price || total / Math.max(qty, 1);
      var unit = toFloat(rawUnit);
      if (!isFinite(qty) || !isFinite(total) || !isFinite(unit)) {
        result.anomalies.push({
          type: 'unparsed',
          message: "unparsed numeric value in '" + desc + "'",
          description: desc,
          lineNumber: rowIdx
        });
        continue;
      }
      result.items.push({ description: desc, qty: qty, unitPrice: unit, lineTotal: total });
      var bad = checkLineMath(desc, qty, unit, total);
      if (bad) {
        var expected = round2(qty * unit);
        result.anomalies.push({
          type: 'line-math',
          message: bad,
          description: desc,
          qty: qty,
          unitPrice: unit,
          expected: expected,
          lineTotal: total,
          difference: (centsOf(total) - centsOf(expected)) / 100,
          lineNumber: rowIdx
        });
      }
    }
  }

  /* ---- Plain text (Python extract_pages + line loop) ------------------- */

  function splitLines(text) {
    if (text === '') return [];
    var lines = text.split(/\r\n|[\n\r\v\f\x1c-\x1f\x85\u2028\u2029]/);
    // Python splitlines() drops the empty tail after a final line break.
    if (lines.length > 1 && lines[lines.length - 1] === '' &&
        /[\n\r\v\f\x1c-\x1f\x85\u2028\u2029]$/.test(text)) {
      lines.pop();
    }
    return lines;
  }

  function parseText(text, maxLines, result) {
    var lines = splitLines(text);
    result.totalLines = lines.length;
    var processed = Math.min(lines.length, maxLines);
    result.processedLines = processed;
    result.truncated = lines.length > maxLines;
    var longLineWarned = false;

    for (var i = 0; i < processed; i++) {
      var line = collapseWs(lines[i]);
      if (!line) continue;
      var lineNumber = i + 1;
      var lower = line.toLowerCase();
      if (startsWithSkip(lower)) {
        if (lower.indexOf('subtotal') === 0) {
          var amounts = line.match(AMOUNT_TOKEN_RE);
          if (amounts) result.statedSubtotal = toFloat(amounts[amounts.length - 1]);
        }
        continue;
      }
      if (line.length > MAX_LINE_LENGTH) {
        if (!longLineWarned) {
          result.warnings.push('A line longer than ' + MAX_LINE_LENGTH +
            ' characters was not parsed as a line item.');
          longLineWarned = true;
        }
        if (CURRENCY_TOKEN_RE.test(line)) {
          result.anomalies.push({
            type: 'unparsed',
            message: "unparsed currency line -> '" + firstCodePoints(line, 90) + "'",
            line: firstCodePoints(line, 90),
            lineNumber: lineNumber
          });
        }
        continue;
      }
      var m = MONEY_RE.exec(line);
      if (m) {
        var desc = pyTrim(m[1]);
        var qty = Number(m[2]);
        var unit = toFloat(m[3]);
        var total = toFloat(m[4]);
        if (!isFinite(qty) || !isFinite(unit) || !isFinite(total)) {
          result.anomalies.push({
            type: 'unparsed',
            message: "unparsed currency line -> '" + firstCodePoints(line, 90) + "'",
            line: firstCodePoints(line, 90),
            lineNumber: lineNumber
          });
          continue;
        }
        result.items.push({ description: desc, qty: qty, unitPrice: unit, lineTotal: total });
        var bad = checkLineMath(desc, qty, unit, total);
        if (bad) {
          var expected = round2(qty * unit);
          result.anomalies.push({
            type: 'line-math',
            message: bad,
            description: desc,
            qty: qty,
            unitPrice: unit,
            expected: expected,
            lineTotal: total,
            difference: (centsOf(total) - centsOf(expected)) / 100,
            lineNumber: lineNumber
          });
        }
        continue;
      }
      var s = SIMPLE_RE.exec(line);
      if (s && pyTrim(s[1]).length > 3) {
        var val = toFloat(s[2]);
        if (isFinite(val)) {
          result.items.push({ description: pyTrim(s[1]), qty: 1, unitPrice: val, lineTotal: val });
          continue;
        }
      }
      if (CURRENCY_TOKEN_RE.test(line)) {
        result.anomalies.push({
          type: 'unparsed',
          message: "unparsed currency line -> '" + firstCodePoints(line, 90) + "'",
          line: firstCodePoints(line, 90),
          lineNumber: lineNumber
        });
      }
    }
  }

  /* ---- Public API ------------------------------------------------------- */

  /**
   * Parse pasted quote/invoice text (or CSV text) and flag math problems.
   *
   * @param {string} text  Quote text, or CSV with Description/Qty/
   *                       Unit_Price/Line_Total style headers (auto-detected).
   * @param {object} [options]
   * @param {('auto'|'text'|'csv')} [options.format='auto']
   * @param {number} [options.maxLines=10000]  Cap on processed lines/records.
   * @returns {{
   *   items: Array<{description:string, qty:number, unitPrice:number, lineTotal:number}>,
   *   statedSubtotal: (number|null),
   *   lineSum: number,
   *   anomalies: Array<object>,  // {type:'line-math'|'subtotal'|'unparsed', message, ...}
   *   format: ('text'|'csv'),
   *   truncated: boolean, totalLines: number, processedLines: number,
   *   warnings: string[]
   * }}
   * Anomaly numeric fields: line-math -> description, qty, unitPrice,
   * expected, lineTotal, difference (lineTotal - expected), lineNumber;
   * subtotal -> statedSubtotal, lineSum, difference (stated - lineSum);
   * unparsed -> line (text mode) or description (CSV mode), lineNumber.
   * Messages match the Python engine's wording exactly (without its
   * "Page 1:" / "Row N:" prefixes; lineNumber carries that instead).
   */
  function parseQuoteText(text, options) {
    var opts = options || {};
    var maxLines = typeof opts.maxLines === 'number' && opts.maxLines > 0
      ? Math.floor(opts.maxLines) : MAX_LINES;
    var input = text === null || text === undefined ? '' : String(text);

    var result = {
      items: [],
      statedSubtotal: null,
      lineSum: 0,
      anomalies: [],
      format: 'text',
      truncated: false,
      totalLines: 0,
      processedLines: 0,
      warnings: []
    };

    var format = opts.format || 'auto';
    var useCsv = false;
    if (format === 'csv') {
      useCsv = true;
    } else if (format === 'auto' && input !== '') {
      var firstRecords = parseCsvRecords(input.replace(/^\uFEFF/, '').split(/\r\n|\r|\n/, 1)[0]);
      useCsv = looksLikeCsvHeader(firstRecords[0]);
    }

    if (useCsv) {
      result.format = 'csv';
      parseCsv(input, maxLines, result);
    } else {
      parseText(input, maxLines, result);
    }

    if (result.truncated) {
      result.warnings.push(
        'Input truncated: processed the first ' + result.processedLines + ' of ' +
        result.totalLines + ' lines (cap ' + maxLines + '). ' +
        'Results cover only the processed portion.');
    }

    var sum = 0;
    for (var i = 0; i < result.items.length; i++) sum += result.items[i].lineTotal;
    result.lineSum = round2(sum);

    if (result.statedSubtotal !== null && isFinite(result.lineSum) &&
        Math.abs(centsOf(result.statedSubtotal) - centsOf(result.lineSum)) > TOLERANCE_CENTS) {
      result.anomalies.push({
        type: 'subtotal',
        message: 'Subtotal mismatch: stated ' + formatMoney(result.statedSubtotal) +
          ' but line items sum to ' + formatMoney(result.lineSum),
        statedSubtotal: result.statedSubtotal,
        lineSum: result.lineSum,
        difference: (centsOf(result.statedSubtotal) - centsOf(result.lineSum)) / 100
      });
    }
    return result;
  }

  return {
    parseQuoteText: parseQuoteText,
    checkLineMath: checkLineMath,
    formatMoney: formatMoney,
    formatQty: formatQty,
    MAX_LINES: MAX_LINES,
    MAX_LINE_LENGTH: MAX_LINE_LENGTH,
    TOLERANCE_CENTS: TOLERANCE_CENTS
  };
});
