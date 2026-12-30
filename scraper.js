(() => {
  'use strict';

  // Keep the existing exporter (and its data) while a run is in progress.
  if (window.__mwLogExporter?.state?.running) return;

  const API_URL = '/api/get_analytics_query';
  const TABLE_QUERY = 'operation_logs_table_query';
  const API_PAGE_SIZE = 1000;
  const WORKERS = 8;
  const MAX_ATTEMPTS = 4;             // waits of 0.5 s, 2 s and 4.5 s in between
  const REQUEST_TIMEOUT = 60000;
  const CAPTURE_TIMEOUT = 15000;
  const DIALOG_TIMEOUT = 30000;
  const PAGE_TIMEOUT = 30000;
  const CELL_LIMIT = 32767;
  const PANEL_ID = 'ntlt-panel';

  const state = {
    running: false,
    stopRequested: false,
    mode: '',
    records: [],     // {page, row, timestamp, traceId, id, body, candidates, error}
    errors: [],      // {page, row, traceId, error}
    matches: 0,
    files: [],
  };
  let stopper = new AbortController();
  let search = { terms: [], partial: false };
  let panel = null;

  // ---------------------------------------------------------------- helpers

  class Stopped extends Error {
    constructor() { super('Stopped'); this.name = 'Stopped'; }
  }
  const checkStop = () => { if (state.stopRequested) throw new Stopped(); };
  const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const textOf = (el) => (el?.textContent || '').trim();
  const isObject = (v) => v !== null && typeof v === 'object';
  const errorText = (e) => e?.message || String(e);

  // Like delay(), but rejects as soon as the user presses Stop.
  function sleep(ms) {
    const { signal } = stopper;
    return new Promise((resolve, reject) => {
      if (signal.aborted) { reject(new Stopped()); return; }
      const onStop = () => { clearTimeout(timer); reject(new Stopped()); };
      const timer = setTimeout(() => { signal.removeEventListener('abort', onStop); resolve(); }, ms);
      signal.addEventListener('abort', onStop, { once: true });
    });
  }

  async function waitFor(test, timeout, what) {
    const deadline = Date.now() + timeout;
    for (;;) {
      checkStop();
      const value = test();
      if (value) return value;
      if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${what}`);
      await sleep(50);
    }
  }

  function findButton(label) {
    const buttons = [...document.querySelectorAll('button')].filter((b) => !b.closest(`#${PANEL_ID}`));
    return buttons.find((b) => textOf(b) === label)
      || buttons.find((b) => b.getAttribute('aria-label') === label);
  }

  function formatTimestamp(value) {
    let iso = String(value ?? '').trim().replace(/\s*UTC$/i, 'Z').replace(/^(\d{4}-\d\d-\d\d) /, '$1T');
    // Without an offset the browser would read it as local time; the API sends UTC.
    if (/T/.test(iso) && !/(Z|[+-]\d\d:?\d\d)$/i.test(iso)) iso += 'Z';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(value ?? '');
    const p = (n, width = 2) => String(n).padStart(width, '0');
    const zone = new Intl.DateTimeFormat('en-US', { timeZoneName: 'short' })
      .formatToParts(d).find((part) => part.type === 'timeZoneName')?.value || '';
    return `${p(d.getMonth() + 1)}/${p(d.getDate())}/${d.getFullYear()} `
      + `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)} ${zone}`.trimEnd();
  }

  // ---------------------------------------------------- reading a log body

  // Breadth-first, so the shallowest usable "id" wins.
  function findId(root) {
    const queue = [root];
    for (let i = 0; i < queue.length; i++) {
      const node = queue[i];
      if (!isObject(node)) continue;
      if (!Array.isArray(node) && Object.hasOwn(node, 'id')
          && node.id !== null && node.id !== '' && !isObject(node.id)) return String(node.id);
      for (const child of Object.values(node)) if (isObject(child)) queue.push(child);
    }
    return '';
  }

  // The assignment group Triage chose, in either of the two layouts Moveworks logs use:
  //   assignment_group: { top_triage_candidate: { label: { external_name }, score } }
  //   predictions: [{ meta: { model: { predicted_field } },
  //                   result: { triage_label: { external_name }, triage_candidates: [{ label, score }] } }]
  // In the second one triage_label is empty when Triage chose nothing, and it is not always the
  // highest-scoring candidate. Its score is the best one listed for that group.
  function findCandidates(root) {
    const found = [];
    const add = (candidate) => {
      const name = candidate?.label?.external_name;
      if (name !== undefined && name !== null && name !== '') found.push({ name: String(name), score: candidate.score ?? '' });
    };
    const queue = [root];
    for (let i = 0; i < queue.length; i++) {
      const node = queue[i];
      if (!Array.isArray(node) && isObject(node.assignment_group)) {
        add(node.assignment_group.top_triage_candidate);
      }
      if (node.meta?.model?.predicted_field === 'assignment_group') {
        const chosen = node.result?.triage_label;
        const listed = Array.isArray(node.result?.triage_candidates) ? node.result.triage_candidates : [];
        const scores = listed
          .filter((c) => c?.label?.external_name === chosen?.external_name && typeof c.score === 'number')
          .map((c) => c.score);
        add({ label: chosen, score: scores.length ? Math.max(...scores) : '' });
      }
      for (const child of Object.values(node)) if (isObject(child)) queue.push(child);
    }
    return found;
  }

  // The same lookups for text that is not valid JSON. ANY skips over sibling values without
  // leaving the current object; TYPE allows for the type labels react-json-view displays.
  const STRING = String.raw`"(?:\\.|[^"\\])*"`;
  const ANY = String.raw`(?:[^{}"]|${STRING}|\{(?:[^{}"]|${STRING})*\})*?`;
  const TYPE = String.raw`\s*:\s*(?:[a-z]+\s*)?`;
  const NUMBER = String.raw`-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?`;
  const CANDIDATE_RE = new RegExp(
    String.raw`"assignment_group"\s*:\s*\{${ANY}"top_triage_candidate"\s*:\s*\{${ANY}"label"\s*:\s*\{`
    + `${ANY}"external_name"${TYPE}(${STRING})`
    + String.raw`(?:${ANY}\}${ANY}"score"${TYPE}(${NUMBER}))?`, 'g');
  const TOKEN_RE = new RegExp(`${STRING}|[{}]|\\[|\\]`, 'g');
  const ID_VALUE_RE = new RegExp(`${TYPE}(${STRING}|${NUMBER})`, 'y');

  function unquote(text) {
    try { return String(JSON.parse(text)); } catch { return text.replace(/^"|"$/g, ''); }
  }

  function findIdInText(text) {
    let depth = 0;
    let best = null;
    for (const { 0: token, index } of text.matchAll(TOKEN_RE)) {
      if (token === '{' || token === '[') depth++;
      else if (token === '}' || token === ']') depth--;
      else if (token === '"id"' && (!best || depth < best.depth)) {
        ID_VALUE_RE.lastIndex = index + token.length;
        const value = ID_VALUE_RE.exec(text)?.[1];
        if (value && value !== '""') best = { depth, value };
      }
    }
    return best ? unquote(best.value) : '';
  }

  function readBody(source) {
    let value = source;
    if (typeof source === 'string') {
      try { value = JSON.parse(source); } catch { /* handled as raw text below */ }
    }
    if (isObject(value)) {
      return { body: JSON.stringify(value, null, 2), id: findId(value), candidates: findCandidates(value) };
    }
    const text = String(source);
    return {
      body: text,
      id: findIdInText(text),
      candidates: [...text.matchAll(CANDIDATE_RE)]
        .map((m) => ({ name: unquote(m[1]), score: m[2] === undefined ? '' : Number(m[2]) })),
    };
  }

  // ---------------------------------------------------------------- search

  const normalize = (s) => s.trim().toLowerCase();

  // One result per log; several different matching candidates are joined with "; ".
  function matchRecord(record) {
    const hits = new Map();
    for (const { name, score } of record.candidates || []) {
      const wanted = normalize(name);
      const terms = search.terms.filter((t) => (search.partial ? wanted.includes(normalize(t)) : wanted === normalize(t)));
      if (terms.length) hits.set(`${wanted}\n${score}`, { name, score, terms });
    }
    if (!hits.size) return null;
    const list = [...hits.values()];
    return {
      name: list.map((h) => h.name).join('; '),
      score: list.length === 1 ? list[0].score : list.map((h) => h.score).join('; '),
      terms: [...new Set(list.flatMap((h) => h.terms))].join('; '),
    };
  }

  function makeRecord(meta, source) {
    const record = { ...meta, ...readBody(source), error: '' };
    record.match = matchRecord(record);
    if (record.match) state.matches++;
    return record;
  }

  function makeErrorRecord(meta, error) {
    const message = errorText(error);
    console.error('[NTLT]', `page ${meta.page}, row ${meta.row}:`, error);
    state.errors.push({ page: meta.page, row: meta.row, traceId: meta.traceId, error: message });
    return { ...meta, id: '', body: `ERROR: ${message}`, candidates: [], match: null, error: message };
  }

  // ----------------------------------------------------------------- panel

  function element(tag, css, text) {
    const el = document.createElement(tag);
    el.style.cssText = css;      // set through the DOM, so a strict page CSP does not block it
    if (text) el.textContent = text;
    return el;
  }

  function showPanel() {
    document.getElementById(PANEL_ID)?.remove();
    const root = element('div', 'position:fixed;right:20px;bottom:20px;z-index:2147483647;width:330px;box-sizing:border-box;'
      + 'padding:14px;background:#fff;color:#1f2933;border:1px solid #cbd2d9;border-radius:8px;'
      + 'box-shadow:0 6px 24px rgba(0,0,0,.22);font:13px/1.45 system-ui,sans-serif;text-align:left');
    root.id = PANEL_ID;
    const title = element('div', 'font-size:15px;font-weight:700;margin-bottom:4px', 'NTLT');
    const status = element('div', 'white-space:pre-line;overflow-wrap:anywhere;margin-bottom:10px', 'Starting…');
    status.setAttribute('role', 'status');
    const button = element('button', 'padding:7px 12px;font:inherit;font-weight:600;color:#fff;background:#1d4ed8;'
      + 'border:0;border-radius:5px;cursor:pointer', 'Stop & save');
    button.type = 'button';
    button.addEventListener('click', () => { if (state.running) stop(); else root.remove(); });
    root.append(title, status, button);
    document.body.append(root);
    panel = { status, button };
  }

  const setStatus = (text) => { if (!state.stopRequested) panel.status.textContent = text; };

  function showProgress(done, total, startedAt, { more = false, note = '' } = {}) {
    const parts = [`${done}/${total}${more ? '+' : ''}`];
    if (done > 0 && done < total) {
      const seconds = Math.ceil((Date.now() - startedAt) / done * (total - done) / 1000);
      parts.push(`~${seconds} s left${more ? ' on this page' : ''}`);
    }
    if (search.terms.length) parts.push(`${state.matches} match${state.matches === 1 ? '' : 'es'}`);
    setStatus(parts.join(' · ') + (note ? `\n${note}` : ''));
  }

  // ------------------------------------------------------------- fast mode

  // Clicks Refresh and returns the table request the page sends, or null.
  async function captureTableRequest() {
    const refresh = findButton('Refresh');
    if (!refresh) return null;

    let captured = null;
    const inspect = (text) => {
      if (captured || !text.includes(TABLE_QUERY)) return;
      try {
        const body = JSON.parse(text);
        if (body.queryId === TABLE_QUERY) captured = body;
      } catch { /* not the request we want */ }
    };
    const inspectBody = (body) => {
      if (typeof body === 'string') inspect(body);
      else if (body instanceof Blob || body instanceof ArrayBuffer || ArrayBuffer.isView(body)) {
        new Response(body).text().then(inspect, () => {});
      }
    };

    const originalFetch = window.fetch;
    const originalSend = XMLHttpRequest.prototype.send;
    try {
      window.fetch = function (input, init) {
        try {
          if (init?.body) inspectBody(init.body);
          else if (input instanceof Request && input.method === 'POST') input.clone().text().then(inspect, () => {});
        } catch { /* never disturb the page's own request */ }
        return originalFetch.apply(this, arguments);
      };
      XMLHttpRequest.prototype.send = function (body) {
        try { inspectBody(body); } catch { /* as above */ }
        return originalSend.apply(this, arguments);
      };
      refresh.click();
      const deadline = Date.now() + CAPTURE_TIMEOUT;
      while (!captured && Date.now() < deadline) await sleep(50);
      return captured;
    } finally {
      window.fetch = originalFetch;
      XMLHttpRequest.prototype.send = originalSend;
    }
  }

  async function post(payload, validate) {
    for (let attempt = 1; ; attempt++) {
      checkStop();
      try {
        const response = await fetch(API_URL, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
          signal: AbortSignal.any([stopper.signal, AbortSignal.timeout(REQUEST_TIMEOUT)]),
        });
        if (!response.ok) throw new Error(`HTTP ${response.status} from ${API_URL}`);
        return validate(await response.json());
      } catch (error) {
        checkStop();
        if (attempt >= MAX_ATTEMPTS) throw error;
        await sleep(500 * attempt ** 2);
      }
    }
  }

  async function listLogs(request) {
    const uiPageSize = request.pageSize > 0 ? request.pageSize : 100;
    const seen = new Set();
    const logs = [];
    for (let pageNumber = 0; ; pageNumber++) {
      setStatus(`Listing logs… ${logs.length} found`);
      const { columns, data } = await post({ ...request, pageSize: API_PAGE_SIZE, pageNumber }, (json) => {
        if (!Array.isArray(json?.data) || !Array.isArray(json.columns)) throw new Error('Unexpected table response');
        return json;
      });
      if (!data.length) break;
      const [ts, trace, log] = ['ts_string', 'root_uuid', 'log_id'].map((name) => {
        const index = columns.findIndex((c) => c.name === name);
        if (index < 0) throw new Error(`Column ${name} is missing from the table response`);
        return index;
      });
      const before = logs.length;
      for (const { values } of data) {
        const logId = values[log]?.value;
        if (!logId) throw new Error('The table response has a row without a log_id');
        if (seen.has(logId)) continue;
        seen.add(logId);
        const index = logs.length;
        logs.push({
          logId,
          meta: {
            // Position as shown in the page's own table, to make failed rows easy to find.
            page: Math.floor(index / uiPageSize) + 1,
            row: index % uiPageSize + 1,
            timestamp: formatTimestamp(values[ts]?.value),
            traceId: String(values[trace]?.value ?? ''),
          },
        });
      }
      // A full page with nothing new means paging has no effect: do not loop forever.
      if (data.length < API_PAGE_SIZE || logs.length === before) break;
    }
    return logs;
  }

  const fetchBody = (logId) => post({
    queryId: 'operation_logs_payload_query',
    queryOption: { filters: [{ column: 'log_id', operation: 'OPERATION_EQ', value: [logId] }] },
    baseReportCategory: 'BASE_REPORT_CATEGORY_OPERATION_LOGS',
    queryReportType: 'QUERY_REPORT_TYPE_BASE',
  }, (json) => {
    const value = json?.data?.[0]?.values?.[0]?.value;
    if (value === undefined || value === null || value === '') throw new Error('No log body returned');
    return value;
  });

  async function runFast(request) {
    const logs = await listLogs(request);
    const results = new Array(logs.length);
    const startedAt = Date.now();
    let next = 0;
    let done = 0;
    showProgress(0, logs.length, startedAt);
    const worker = async () => {
      while (next < logs.length) {
        const index = next++;
        const { logId, meta } = logs[index];
        try {
          results[index] = makeRecord(meta, await fetchBody(logId));
        } catch (error) {
          if (error instanceof Stopped) return;
          results[index] = makeErrorRecord(meta, error);
        }
        showProgress(++done, logs.length, startedAt);
      }
    };
    await Promise.all(Array.from({ length: WORKERS }, worker));
    state.records = results.filter(Boolean);     // after a stop, only the logs already fetched
    state.errors.sort((a, b) => a.page - b.page || a.row - b.row);
  }

  // ------------------------------------------------------- row-by-row mode

  const scroller = () => document.querySelector('.MuiDataGrid-virtualScroller');

  const renderedRows = () => [...document.querySelectorAll('.MuiDataGrid-row[data-rowindex]')]
    .map((el) => ({ el, index: Number(el.dataset.rowindex), id: el.dataset.id }))
    .sort((a, b) => a.index - b.index);

  // Returns the row after `last`, scrolling if needed; null at the end of the page.
  async function nextRow(last) {
    const deadline = Date.now() + 5000;
    let idleSince = 0;
    for (;;) {
      checkStop();
      const rows = renderedRows();
      const row = rows.find((r) => r.index > last);
      if (row && (last < 0 || row.index === last + 1)) return row;
      if (Date.now() > deadline) {
        if (row) return row;
        throw new Error(`The table did not show the rows after row ${last + 1}`);
      }
      const box = scroller();
      if (!row) {
        const atBottom = !box || box.scrollTop + box.clientHeight >= box.scrollHeight - 2;
        if (!atBottom) idleSince = 0;
        else if (!idleSince) idleSince = Date.now();
        else if (Date.now() - idleSince > 400) return null;
      }
      if (box && rows.length) {
        // Bring the edge of the rendered block into view so the grid renders its neighbours.
        const edge = row ? rows[0] : rows[rows.length - 1];
        const edgeTop = edge.el.getBoundingClientRect().top - box.getBoundingClientRect().top;
        box.scrollTop += row ? edgeTop - box.clientHeight / 2 : Math.max(edgeTop - box.clientHeight / 3, 20);
      }
      await sleep(60);
    }
  }

  // Finds a cell, scrolling sideways if the grid has not rendered that column.
  async function getCell(rowId, field) {
    const find = () => renderedRows().find((r) => r.id === rowId)?.el.querySelector(`[data-field="${field}"]`);
    for (const side of ['start', 'end']) {
      const cell = find();
      if (cell) return cell;
      const box = scroller();
      if (box) box.scrollLeft = side === 'start' ? 0 : box.scrollWidth;
      await sleep(150);
    }
    return waitFor(find, 2000, `the ${field} cell`);
  }

  const findDialog = () => [...document.querySelectorAll('.MuiDialog-paper')]
    .find((d) => d.textContent.includes('About this Log'));

  function dialogTraceId(dialog) {
    const label = [...dialog.querySelectorAll('p')].find((p) => textOf(p) === 'Trace ID');
    return textOf(label?.closest('.MuiGrid-container')?.querySelector('[class*=valueCell]'));
  }

  // The parsed log is the viewer component's `src` prop; walk up the React tree to it.
  function readViewerSource(viewer) {
    const key = Object.keys(viewer).find((k) => k.startsWith('__reactFiber$'));
    let empty = null;
    for (let fiber = key && viewer[key]; fiber; fiber = fiber.return) {
      // The element can point at the previous render, so look at both versions.
      for (const version of [fiber, fiber.alternate]) {
        const src = version?.memoizedProps?.src;
        if (!isObject(src)) continue;
        if (Object.keys(src).length) return src;
        empty ??= src;
      }
      if (empty) return empty;
    }
    return null;
  }

  async function readDialog(traceId) {
    const viewer = await waitFor(() => {
      const dialog = findDialog();
      return dialog && dialogTraceId(dialog) === traceId && dialog.querySelector('.react-json-view');
    }, DIALOG_TIMEOUT, 'the log details');
    let source = null;
    const deadline = Date.now() + 3000;
    for (;;) {
      const current = findDialog()?.querySelector('.react-json-view') || viewer;
      source = readViewerSource(current);
      if (source && Object.keys(source).length) return source;
      if (Date.now() > deadline) {
        const text = source ? '' : (current.innerText || '').trim();
        if (!source && !text) throw new Error('The log body is empty');
        return source || text;
      }
      await sleep(100);
    }
  }

  // Uses delay(), not sleep(), because it must also work after Stop.
  async function closeDialog() {
    findDialog()?.querySelector('button[aria-label="close"]')?.click();
    for (const deadline = Date.now() + 10000; findDialog(); await delay(50)) {
      if (Date.now() > deadline) throw new Error('The log details dialog did not close');
    }
  }

  async function changePage(button, label) {
    const box = scroller();
    if (box) box.scrollTop = 0;
    await sleep(300);
    const oldId = renderedRows()[0]?.id;
    button.click();
    await waitFor(() => {
      const id = renderedRows()[0]?.id;
      return id !== undefined && id !== oldId;
    }, PAGE_TIMEOUT, `the page to change after clicking ${label}`);
    if (scroller()) scroller().scrollTop = 0;
    await sleep(300);
  }

  function rowsOnPage(seen) {
    const box = scroller();
    const height = renderedRows()[0]?.el.offsetHeight;
    const content = box?.querySelector('.MuiDataGrid-virtualScrollerContent')?.offsetHeight;
    return Math.max(seen, height && content ? Math.round(content / height) : renderedRows().length);
  }

  async function runRowByRow(note) {
    setStatus('Reading the table row by row…');
    if (findDialog()) await closeDialog();
    if (!document.querySelector('.MuiDataGrid-root')) {
      throw new Error('No log table found. Open Setup → Organization Details → Audit Logs → Built-in Plugin Logs and try again.');
    }
    try {
      await waitFor(() => renderedRows().length, 10000, 'the table rows');
    } catch (error) {
      if (error instanceof Stopped) throw error;
      return;                                     // the table is empty
    }
    const first = renderedRows()[0].id;
    try { await getCell(first, 'rootuuid'); } catch (error) {
      if (error instanceof Stopped) throw error;
      throw new Error('This table is not the Built-in Plugin Logs table.');
    }

    // Fast mode exports from the first page, so do the same here.
    for (let previous; (previous = findButton('Previous')) && !previous.disabled;) {
      await changePage(previous, 'Previous');
    }
    if (scroller()) scroller().scrollTop = 0;
    await sleep(300);

    const startedAt = Date.now();
    for (let page = 1; ; page++) {
      let last = -1;
      let rowNumber = 0;
      const before = state.records.length;
      try {
        for (let row; (row = await nextRow(last));) {
          last = row.index;
          const meta = { page, row: ++rowNumber, timestamp: '', traceId: '' };
          let record;
          try {
            meta.timestamp = textOf(await getCell(row.id, 'tsString'));
            meta.traceId = textOf(await getCell(row.id, 'rootuuid'));
            const cell = await getCell(row.id, 'details');
            const button = cell.querySelector('button');
            if (!button) throw new Error('No "View details" button in this row');
            button.click();
            record = makeRecord(meta, await readDialog(meta.traceId));
          } catch (error) {
            if (error instanceof Stopped) throw error;
            record = makeErrorRecord(meta, error);
          }
          state.records.push(record);
          const next = findButton('Next');
          showProgress(state.records.length, before + rowsOnPage(rowNumber), startedAt,
            { more: Boolean(next && !next.disabled), note });
          try { await closeDialog(); } catch (error) {
            state.errors.push({ page, row: rowNumber, traceId: meta.traceId, error: errorText(error) });
            throw new Error(`${errorText(error)}, so the export ended early`);
          }
        }
        const next = findButton('Next');
        if (!next || next.disabled) return;
        await changePage(next, 'Next');
      } catch (error) {
        if (findDialog()) await closeDialog().catch(() => {});
        if (error instanceof Stopped) throw error;
        // Cannot go on, but keep what was collected and say that it is incomplete.
        console.error('[NTLT]', error);
        state.errors.push({ page, row: '', traceId: '', error: `Export incomplete: ${errorText(error)}` });
        state.incomplete = errorText(error);
        return;
      }
    }
  }

  // ----------------------------------------------------------------- Excel

  function getXlsx() {
    // On a page with an AMD loader SheetJS registers itself there and leaves XLSX empty.
    if (!window.XLSX?.utils && typeof window.make_xlsx_lib === 'function') {
      window.XLSX = window.XLSX || {};
      window.make_xlsx_lib(window.XLSX);
    }
    if (!window.XLSX?.utils) throw new Error('SheetJS did not load');
    return window.XLSX;
  }

  function splitBody(text) {
    const parts = [];
    for (let start = 0; start < text.length;) {
      let end = Math.min(start + CELL_LIMIT, text.length);
      // Do not cut an emoji or other surrogate pair in half.
      if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end--;
      parts.push(text.slice(start, end));
      start = end;
    }
    return parts.length ? parts : [''];
  }

  function makeSheet(rows, widths, filter) {
    const { utils } = getXlsx();
    const sheet = utils.aoa_to_sheet(rows);
    sheet['!cols'] = widths.map((wch) => ({ wch }));
    if (filter) sheet['!autofilter'] = { ref: sheet['!ref'] };
    return sheet;
  }

  function makeLogSheet(records, withMatch) {
    const bodies = records.map((r) => splitBody(r.body));
    const bodyColumns = bodies.reduce((max, parts) => Math.max(max, parts.length), 1);
    const header = ['Timestamp', 'Trace ID', 'ID'];
    const widths = [28, 16, 16];
    if (withMatch) {
      header.push('Assignment Group Top Candidate', 'Score', 'Matched Search Value');
      widths.push(34, 10, 28);
    }
    for (let i = 1; i <= bodyColumns; i++) {
      header.push(i === 1 ? 'Log Body' : `Log Body (cont. ${i})`);
      widths.push(100);
    }
    const rows = records.map((r, i) => [
      r.timestamp, r.traceId, r.id,
      ...(withMatch ? [r.match.name, r.match.score, r.match.terms] : []),
      ...bodies[i],
    ]);
    return makeSheet([header, ...rows], widths, true);
  }

  function saveWorkbook(name, sheets) {
    const XLSX = getXlsx();
    const book = XLSX.utils.book_new();
    for (const [title, sheet] of sheets) XLSX.utils.book_append_sheet(book, sheet, title);
    // The shared string table keeps leading/trailing spaces of split bodies intact.
    XLSX.writeFile(book, name, { bookSST: true, compression: true });
    state.files.push(name);
  }

  async function saveFiles() {
    const now = new Date();
    const p = (n) => String(n).padStart(2, '0');
    const stamp = `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}_${p(now.getHours())}${p(now.getMinutes())}`;

    const sheets = [['Logs', makeLogSheet(state.records, false)]];
    if (state.errors.length) {
      sheets.push(['Errors', makeSheet([['Page', 'Row', 'Trace ID', 'Error'],
        ...state.errors.map((e) => [e.page, e.row, e.traceId, e.error])], [8, 8, 40, 80], true)]);
    }
    saveWorkbook(`Plugin_Logs_${stamp}.xlsx`, sheets);

    if (search.terms.length) {
      await delay(1000);
      const mode = search.partial ? 'Partial (name contains the text)' : 'Exact';
      saveWorkbook(`Plugin_Logs_Matches_${stamp}.xlsx`, [
        ['Matches', makeLogSheet(state.records.filter((r) => r.match), true)],
        ['Search', makeSheet([['Search Value', 'Match Mode'], ...search.terms.map((t) => [t, mode])], [50, 34], false)],
      ]);
    }
  }

  // ------------------------------------------------------------------- run

  async function collect() {
    let reason = 'the table filters could not be captured';
    try {
      state.mode = 'Fast';
      setStatus('Reading the current filters…');
      const request = await captureTableRequest();
      if (request) { await runFast(request); return; }
      console.warn('[NTLT] Could not capture the table request; using row-by-row mode.');
    } catch (error) {
      if (error instanceof Stopped) throw error;
      console.error('[NTLT] Fast mode failed; using row-by-row mode.', error);
      reason = errorText(error);
    }
    state.mode = 'Row by row';
    state.records = [];
    state.errors = [];
    state.matches = 0;
    await runRowByRow(`Row-by-row mode: ${reason}`);
  }

  async function run() {
    let summary;
    try {
      try {
        await collect();
      } catch (error) {
        if (!(error instanceof Stopped)) throw error;
      }
      panel.button.disabled = true;
      panel.status.textContent = 'Saving…';
      await delay(50);                            // let the panel repaint first
      await saveFiles();
      summary = [
        state.incomplete ? `Incomplete: ${state.incomplete}` : state.stopRequested ? 'Stopped. Saved what was collected.' : 'Finished.',
        `Mode: ${state.mode}`,
        `Logs: ${state.records.length} · Errors: ${state.errors.length}${search.terms.length ? ` · Matches: ${state.matches}` : ''}`,
        ...state.files,
      ];
    } catch (error) {
      console.error('[NTLT] Export failed.', error);
      summary = [`Export failed: ${errorText(error)}`];
      if (state.records.length) summary.push(`Logs collected: ${state.records.length}`);
      if (state.files.length) summary.push('Saved:', ...state.files);
    } finally {
      state.running = false;
      panel.button.disabled = false;
      panel.button.textContent = 'Close';
    }
    panel.status.textContent = summary.join('\n');
  }

  // Starts an export in the background. Returns false if one is already running.
  function start({ terms = [], partial = false } = {}) {
    if (state.running) return false;
    const unique = new Map();
    for (const term of terms) {
      const key = normalize(String(term));
      if (key && !unique.has(key)) unique.set(key, String(term).trim());
    }
    search = { terms: [...unique.values()], partial: Boolean(partial) };
    stopper = new AbortController();
    Object.assign(state, {
      running: true, stopRequested: false, incomplete: '', mode: '', records: [], errors: [], matches: 0, files: [],
    });
    showPanel();
    run();
    return true;
  }

  function stop() {
    if (!state.running || state.stopRequested) return;
    state.stopRequested = true;
    panel.button.disabled = true;
    panel.status.textContent = 'Stopping…';
    stopper.abort();
  }

  window.__mwLogExporter = { start, stop, state };
})();
