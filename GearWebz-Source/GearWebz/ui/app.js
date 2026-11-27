const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
const api = async (path, options = {}) => {
  const response = await fetch(path, {
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    ...options,
  });
  const type = response.headers.get('content-type') || '';
  const data = type.includes('application/json') ? await response.json() : await response.text();
  if (!response.ok) throw new Error(data?.message || data?.error || `Request failed (${response.status})`);
  return data;
};
const icon = (name, extra = '') => `<i class="hgi hgi-stroke hgi-${name} icon ${extra}" aria-hidden="true"></i>`;

const state = {
  rows: [], history: [], running: false, stopping: false,
  activeFilter: 'all', search: '', sort: 'status', reverse: false, sortTouched: false,
  settings: { threads: 8, timeout: 1, blacklist: [] }, expanded: new Set(), lastDone: -1,
};

const escapeHTML = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[char]));
const hostOf = (value) => {
  try { return new URL(value).hostname.replace(/^www\./i, ''); } catch { return value; }
};
const formatTime = (seconds) => seconds == null ? '—' : `${Number(seconds).toFixed(2)}s`;

function textFromJSON(text) {
  try {
    const visit = (value) => {
      if (typeof value === 'string') return [value];
      if (Array.isArray(value)) return value.flatMap(visit);
      if (value && typeof value === 'object') return Object.values(value).flatMap(visit);
      return [];
    };
    return visit(JSON.parse(text)).join('\n');
  } catch { return text; }
}

function matchesBlacklist(value, rules = state.settings.blacklist || []) {
  let parsed;
  try { parsed = new URL(value); } catch { return false; }
  const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
  return rules.some((raw) => {
    let rule = String(raw || '').trim().toLowerCase();
    if (!rule) return false;
    if (/^https?:\/\//.test(rule)) {
      const prefix = rule.replace(/\/+$/, '');
      return value.toLowerCase() === prefix || ['/','?','#'].some((separator) => value.toLowerCase().startsWith(prefix + separator));
    }
    const wildcard = rule.startsWith('*.');
    if (wildcard) rule = rule.slice(2);
    const [ruleHostRaw, ...pathParts] = rule.split('/');
    const ruleHost = ruleHostRaw.replace(/^www\./, '');
    const hostMatches = wildcard ? host.endsWith(`.${ruleHost}`) : (host === ruleHost || host.endsWith(`.${ruleHost}`));
    if (!hostMatches) return false;
    if (!pathParts.length) return true;
    const pathPrefix = `/${pathParts.join('/')}`.replace(/\/+$/, '');
    return parsed.pathname.toLowerCase() === pathPrefix || parsed.pathname.toLowerCase().startsWith(`${pathPrefix}/`);
  });
}

function isImageOrIcon(value) {
  try {
    const parsed = new URL(value);
    if (/\.(ico|png|jpe?g|gif|webp|avif|svg|bmp|tiff?)$/i.test(parsed.pathname) || /favicon\.ico/i.test(parsed.pathname)) return true;
    return ['format', 'fm', 'type', 'ext'].some((key) => /^(ico|png|jpe?g|gif|webp|avif|svg|bmp|tiff?)$/i.test(parsed.searchParams.get(key) || ''));
  } catch { return false; }
}

let toastTimer;
let lastTableKey = '';
function toast(message) {
  const node = $('#toast');
  node.textContent = message;
  node.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => node.classList.remove('show'), 2800);
}

function countUrls(text) {
  const matches = textFromJSON(text).replaceAll('&amp;', '&').match(/https?:\/\/[^\s"'<>]+|www\.[^\s"'<>]+/gi) || [];
  const seen = new Set();
  let valid = 0, duplicates = 0, blacklisted = 0, ignored = 0;
  for (const raw of matches) {
    let value = raw.replace(/[.,;:\])}!'">]+$/g, '');
    if (/^(data:|javascript:|mailto:|tel:|blob:|about:|chrome:|file:)/i.test(value)) { ignored += 1; continue; }
    if (value.startsWith('www.')) value = `https://${value}`;
    try {
      const parsed = new URL(value);
      if (!['http:', 'https:'].includes(parsed.protocol) || !parsed.hostname) { ignored += 1; continue; }
      if (isImageOrIcon(value)) { ignored += 1; continue; }
      if (matchesBlacklist(value)) { blacklisted += 1; continue; }
      const key = value.replace(/\/+$/, '');
      if (seen.has(key)) { duplicates += 1; continue; }
      seen.add(key); valid += 1;
    } catch { /* ignore malformed tokens */ }
  }
  return { count: valid, duplicates, blacklisted, ignored };
}

function updateInputCount() {
  const { count, duplicates, blacklisted, ignored } = countUrls($('#urlInput').value);
  $('#urlCount').innerHTML = `<strong class="tabular">${count.toLocaleString()}</strong> ${count === 1 ? 'link' : 'links'} detected`;
  const notes = [];
  if (blacklisted) notes.push(`${blacklisted} blacklisted`);
  if (duplicates) notes.push(`${duplicates} duplicates`);
  if (ignored) notes.push(`${ignored} icons or unsupported links skipped`);
  $('#inputMeta').textContent = notes.join(' · ');
  $('#scanButton').disabled = state.running || count === 0;
}

function setPage(name) {
  const home = name === 'home';
  const scan = name === 'scan';
  const history = name === 'history';
  $('#homePage').classList.toggle('page-active', home);
  $('#scanPage').classList.toggle('page-active', scan);
  $('#historyPage').classList.toggle('page-active', history);
  const selectedTab = scan ? 'home' : name;
  $$('[data-page]').forEach((button) => button.classList.toggle('active', button.dataset.page === selectedTab));
  if (history) loadHistory();
}

function updateControls() {
  $('#scanButton').disabled = state.running || countUrls($('#urlInput').value).count === 0;
  $('#stopButton').disabled = !state.running;
  $('#stopButton').hidden = !state.running;
  $('#retryButton').disabled = state.running || !state.rows.some((row) => row.cat === 'broken');
  $('#copyBrokenButton').disabled = !state.rows.some((row) => row.cat === 'broken');
  $('#exportButton').disabled = state.rows.length === 0;
}

function updateDashboard(data) {
  state.rows = data.rows || [];
  state.running = !!data.running;
  state.stopping = !!data.stopping;
  const oldBlacklist = JSON.stringify(state.settings.blacklist || []);
  state.settings = data.settings || state.settings;
  state.settings.blacklist = state.settings.blacklist || [];
  if (oldBlacklist !== JSON.stringify(state.settings.blacklist)) updateInputCount();
  $('#settingsSummary').textContent = `${state.settings.threads} · ${state.settings.timeout}s`;
  $('#checkedCount').textContent = Number(data.done || 0).toLocaleString();
  $('#goodCount').textContent = Number(data.good || 0).toLocaleString();
  $('#thinCount').textContent = Number(data.thin || 0).toLocaleString();
  $('#brokenCount').textContent = Number(data.broken || 0).toLocaleString();
  $('#elapsedTime').textContent = `${Number(data.elapsed || 0).toFixed(1)}s`;
  $('#progressFill').style.width = `${Math.max(0, Math.min(100, (data.progress || 0) * 100))}%`;
  const scanProgress = Math.max(0, Math.min(100, (data.progress || 0) * 100));
  $('#scanStage').hidden = !state.running;
  $('#scanStageHeading').textContent = state.stopping ? 'Finishing active checks…' : 'Checking your links';
  $('#scanStageCount').textContent = `${Number(data.done || 0).toLocaleString()} of ${Number(data.total || 0).toLocaleString()} links checked`;
  $('#scanStageFill').style.width = `${scanProgress}%`;
  $('#resultsHeading').textContent = state.running
    ? `Checking ${data.done || 0} of ${data.total || 0} links`
    : state.rows.length ? `${Number(data.done || 0)} of ${state.rows.length} links checked` : 'Your results will appear here';
  const liveState = $('#liveState');
  liveState.classList.toggle('scanning', state.running && !state.stopping);
  liveState.classList.toggle('stopping', state.stopping);
  $('#liveStateText').textContent = state.stopping ? 'Stopping after active requests' : state.running ? `Scanning · ${Math.round((data.progress || 0) * 100)}%` : state.rows.length ? 'Scan complete' : 'Ready to scan';
  const hasRows = state.rows.length > 0;
  $('#resultsCard').classList.toggle('results-ready', hasRows);
  $('#resultsTopline').hidden = !hasRows;
  $('#progressTrack').hidden = !hasRows;
  $('#summaryStrip').hidden = !hasRows;
  $('#emptyState').hidden = hasRows;
  $('#tableWrap').hidden = !hasRows;
  updateControls();
  updateTable();
}

function filteredRows() {
  let items = state.rows.map((row, index) => ({ ...row, _index: index }));
  if (state.activeFilter !== 'all') items = items.filter((row) => row.cat === state.activeFilter);
  if (state.search.trim()) {
    const needle = state.search.trim().toLowerCase();
    items = items.filter((row) => `${row.url} ${hostOf(row.url)} ${row.label} ${row.status ?? ''} ${row.final ?? ''} ${row.error ?? ''} ${row.cat}`.toLowerCase().includes(needle));
  }
  const order = { good: 0, thin: 1, broken: 2, pending: 3 };
  items.sort((a, b) => {
    let result = 0;
    if (state.sort === 'url') result = a.url.localeCompare(b.url);
    else if (state.sort === 'time') {
      if (a.time == null || b.time == null) result = a.time == null ? (b.time == null ? 0 : 1) : -1;
      else result = a.time - b.time;
    }
    else result = (order[a.cat] ?? 9) - (order[b.cat] ?? 9) || (a.status ?? 999) - (b.status ?? 999);
    return state.reverse ? -result : result;
  });
  if (state.sort === 'time') {
    const missing = items.filter((row) => row.time == null);
    const present = items.filter((row) => row.time != null);
    present.sort((a, b) => (a.time - b.time) * (state.reverse ? -1 : 1));
    return [...present, ...missing];
  }
  return items;
}

function updateTable() {
  const renderKey = JSON.stringify([state.rows, state.activeFilter, state.search, state.sort, state.reverse, [...state.expanded].sort((a, b) => a - b)]);
  if (renderKey === lastTableKey) return;
  lastTableKey = renderKey;
  const tableScroll = $('.table-scroll');
  const oldScrollTop = tableScroll?.scrollTop || 0;
  const counts = {
    all: state.rows.length,
    good: state.rows.filter((row) => row.cat === 'good').length,
    thin: state.rows.filter((row) => row.cat === 'thin').length,
    broken: state.rows.filter((row) => row.cat === 'broken').length,
  };
  Object.entries(counts).forEach(([key, value]) => {
    const tabCount = $(`#${key}TabCount`);
    if (tabCount) tabCount.textContent = value.toLocaleString();
  });
  $$('.filter-tab').forEach((tab) => {
    const selected = tab.dataset.filter === state.activeFilter;
    tab.classList.toggle('selected', selected);
    tab.setAttribute('aria-pressed', String(selected));
  });
  const rows = filteredRows();
  $('#tableMeta').textContent = `${rows.length.toLocaleString()} shown · ${state.rows.length.toLocaleString()} total`;
  $('#copyVisibleButton').disabled = rows.length === 0;
  $('#noMatches').hidden = rows.length !== 0;
  $('#resultsBody').innerHTML = rows.map((row) => {
    const expanded = state.expanded.has(row._index);
    const cat = ['good', 'thin', 'broken'].includes(row.cat) ? row.cat : 'pending';
    const display = row.status == null ? (cat === 'pending' ? 'Queued' : row.label) : `${row.label}`;
    const elapsedColor = row.time == null ? '' : row.time < .7 ? 'good-text' : row.time < 2 ? 'thin-text' : 'broken-text';
    let favicon = '';
    try { favicon = new URL('/favicon.ico', row.url).href; } catch { /* malformed URLs already have a result row */ }
    const detail = expanded ? `<tr class="detail-row"><td colspan="5"><div class="result-action-menu">
      <a href="${escapeHTML(row.url)}" target="_blank" rel="noopener noreferrer"><i class="hgi hgi-stroke hgi-external-link icon " aria-hidden="true"></i>Open link</a>
      <button type="button" data-copy-field="url" data-row-index="${row._index}"><i class="hgi hgi-stroke hgi-copy icon " aria-hidden="true"></i>Copy link</button>
      <button type="button" data-copy-field="final" data-row-index="${row._index}"><i class="hgi hgi-stroke hgi-copy icon " aria-hidden="true"></i>Copy final URL</button>
      <button type="button" data-block-domain="${escapeHTML(hostOf(row.url))}"><i class="hgi hgi-stroke hgi-shield-01 icon " aria-hidden="true"></i>Block domain</button>
      <span class="row-detail-meta">${escapeHTML(row.status == null ? row.label : `HTTP ${row.status} · ${formatTime(row.time)}`)}</span>
    </div>${row.error ? `<div class="row-error">${escapeHTML(row.error)}</div>` : ''}</td></tr>` : '';
    return `<tr class="result-row" data-row-index="${row._index}" tabindex="0" aria-expanded="${expanded}">
      <td class="col-number">${row._index + 1}</td>
      <td><div class="url-cell"><span class="site-icon-wrap"><img class="site-icon" src="${escapeHTML(favicon)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.hidden=true;this.nextElementSibling.hidden=false"><i class="hgi hgi-stroke hgi-globe icon site-icon-fallback" hidden aria-hidden="true"></i></span><span class="url-info"><span class="url-domain">${escapeHTML(hostOf(row.url))}</span><span class="url-full" title="${escapeHTML(row.url)}">${escapeHTML(row.url)}</span></span></div></td>
      <td><span class="status-pill status-${cat}">${escapeHTML(display)}</span></td>
      <td class="time-cell ${elapsedColor}">${formatTime(row.time)}</td>
      <td><button class="row-action" type="button" title="Show link actions" aria-label="Show actions for ${escapeHTML(hostOf(row.url))}"><i class="hgi hgi-stroke hgi-more icon " aria-hidden="true"></i></button></td>
    </tr>${detail}`;
  }).join('');
  if (tableScroll) tableScroll.scrollTop = oldScrollTop;
}

async function refreshState() {
  try {
    const data = await api('/api/state');
    updateDashboard(data);
    if (state.lastDone !== data.done && data.done > 0 && !data.running) {
      state.lastDone = data.done;
      toast('Scan finished. Results have been saved to history.');
      loadHistory();
    }
  } catch { /* a transient refresh error should not interrupt an active scan */ }
}

async function startScan() {
  if (state.running) return;
  const text = $('#urlInput').value;
  const detected = countUrls(text);
  if (!detected.count) {
    toast(detected.blacklisted ? 'All detected links are on your blacklist.' : 'Add at least one valid HTTP or HTTPS link first.');
    $('#urlInput').focus();
    return;
  }
  try {
    const result = await api('/api/scan', { method: 'POST', body: JSON.stringify({ text }) });
    state.activeFilter = 'all'; state.expanded.clear(); state.lastDone = -1;
    setPage('scan');
    $('#scanStage').hidden = false;
    $('#emptyState').hidden = true;
    $('#scanStageHeading').textContent = 'Preparing your scan';
    $('#scanStageCount').textContent = `0 of ${Number(result.count || 0).toLocaleString()} links checked`;
    $('#scanStageFill').style.width = '0%';
    await refreshState();
    toast(`${result.count} unique links queued for checking.`);
  } catch (error) { toast(error.message); }
}

async function startNewScan() {
  try {
    const result = await api('/api/reset', { method: 'POST', body: '{}' });
    $('#urlInput').value = '';
    $('#resultSearch').value = '';
    state.search = '';
    state.activeFilter = 'all';
    state.sort = 'status';
    state.reverse = false;
    state.sortTouched = false;
    state.expanded.clear();
    state.lastDone = -1;
    updateDashboard(result.state);
    updateInputCount();
    setPage('home');
    $('#urlInput').focus();
  } catch (error) { toast(error.message); }
}

async function stopScan() {
  try { const result = await api('/api/stop', { method: 'POST', body: '{}' }); toast(result.message); await refreshState(); }
  catch (error) { toast(error.message); }
}

async function retryBroken() {
  try {
    const result = await api('/api/retry', { method: 'POST', body: '{}' });
    state.activeFilter = 'all'; state.expanded.clear(); state.lastDone = -1;
    await refreshState(); toast(result.message);
  } catch (error) { toast(error.message); }
}

async function copyBroken() {
  const urls = state.rows.filter((row) => row.cat === 'broken').map((row) => row.url);
  if (!urls.length) return toast('There are no broken links to copy.');
  try {
    await navigator.clipboard.writeText(urls.join('\n'));
    toast(`${urls.length} broken links copied.`);
  } catch { toast('Clipboard access was unavailable.'); }
}

async function copyVisible() {
  const urls = filteredRows().map((row) => row.url);
  if (!urls.length) return toast('There are no visible links to copy.');
  try {
    await navigator.clipboard.writeText(urls.join('\n'));
    toast(`${urls.length} visible links copied.`);
  } catch { toast('Clipboard access was unavailable.'); }
}

function loadSample() {
  $('#urlInput').value = [
    'https://example.com',
    'https://www.wikipedia.org',
    'https://httpstat.us/403',
    'https://httpstat.us/404',
    'https://httpstat.us/503',
  ].join('\n');
  updateInputCount();
  $('#urlInput').focus();
}

async function readFile(file) {
  if (!file) return;
  try {
    const text = await file.text();
    $('#urlInput').value = text;
    updateInputCount();
    toast(`Loaded ${file.name}.`);
  } catch { toast('Could not read that file.'); }
}

async function pasteClipboard() {
  try {
    const text = await navigator.clipboard.readText();
    $('#urlInput').value = [$('#urlInput').value.trim(), text].filter(Boolean).join('\n');
    updateInputCount();
    toast('Clipboard text pasted.');
  } catch { toast('Clipboard permission was unavailable. Use Ctrl+V in the link field.'); $('#urlInput').focus(); }
}

async function loadHistory() {
  try {
    state.history = await api('/api/history');
    renderHistory();
  } catch (error) { toast(error.message); }
}

function renderSidebarHistory() {
  const box = $('#sidebarHistory');
  if (!box) return;
  if (!state.history.length) { box.innerHTML = '<div class="lib-empty">Completed scans appear here.</div>'; return; }
  box.innerHTML = state.history.slice(0, 30).map((e) => {
    const total = Math.max(1, Number(e.checked ?? e.total ?? 0));
    const g = Math.round((e.good || 0) / total * 100), t = Math.round(((e.good || 0) + (e.thin || 0)) / total * 100);
    return `<button class="lib-item" data-history-id="${escapeHTML(e.id)}"><span class="lib-art" style="--g:${g}%;--t:${t}%"><i class="hgi hgi-stroke hgi-link icon " aria-hidden="true"></i></span><span class="lib-copy"><strong>${escapeHTML(e.date || 'Previous scan')}</strong><small>${Number(e.total || 0).toLocaleString()} links${e.broken ? ` · ${e.broken} broken` : ' · all clear'}</small></span></button>`;
  }).join('');
}
function renderHistory() {
  renderSidebarHistory();
  const list = $('#historyList');
  if (!state.history.length) {
    list.innerHTML = '<div class="history-empty">No saved scans yet. Completed scans will appear here.</div>';
    return;
  }
  list.innerHTML = state.history.map((entry) => `
    <article class="history-entry">
      <button class="history-entry-open" type="button" data-history-id="${escapeHTML(entry.id)}">
        <span class="history-entry-main"><strong>${escapeHTML(entry.date || 'Previous scan')}</strong><span>${Number(entry.checked ?? entry.total ?? 0).toLocaleString()} of ${Number(entry.total || 0).toLocaleString()} links checked</span></span>
        <span class="history-entry-stats"><span><b class="good-text">${entry.good || 0}</b> good</span><span><b class="thin-text">${entry.thin || 0}</b> thin</span><span><b class="broken-text">${entry.broken || 0}</b> broken</span><span>Open <span aria-hidden="true">↗</span></span></span>
      </button>
      <button class="icon-button history-delete" type="button" data-delete-history="${escapeHTML(entry.id)}" aria-label="Delete scan from ${escapeHTML(entry.date || 'history')}" title="Delete scan">${icon('delete-01')}</button>
    </article>`).join('');
}

async function deleteHistory(id) {
  const entry = state.history.find((item) => item.id === id);
  if (!entry || !await confirmHistoryAction('Delete this scan?', `Remove the saved results from ${entry.date || 'this scan'}? Your links and filters will stay as they are.`, 'Delete scan')) return;
  try {
    await api('/api/history/delete', { method: 'POST', body: JSON.stringify({ id }) });
    await loadHistory();
    toast('Scan deleted from history.');
  } catch (error) { toast(error.message); }
}

function confirmHistoryAction(title, message, confirmLabel) {
  return new Promise((resolve) => {
    const dialog = $('#deleteHistoryModal');
    const finish = (value) => { dialog.hidden = true; dialog.removeEventListener('click', onClick); resolve(value); };
    const onClick = (event) => {
      if (event.target.closest('[data-delete-confirm]')) finish(true);
      else if (event.target.closest('[data-delete-cancel]') || event.target === dialog) finish(false);
    };
    $('#deleteHistoryTitle').textContent = title;
    $('#deleteHistoryMessage').textContent = message;
    $('#deleteHistoryConfirm').textContent = confirmLabel;
    dialog.addEventListener('click', onClick);
    dialog.hidden = false;
  });
}

async function deleteAllHistory() {
  if (!state.history.length) return toast('There are no saved scans to clear.');
  const accepted = await confirmHistoryAction('Clear recent scans?', 'This permanently removes saved scan results from this device. Your links, filters, and scan settings stay as they are.', 'Clear history');
  if (!accepted) return;
  try {
    await api('/api/history/delete-all', { method: 'POST', body: '{}' });
    await loadHistory();
    toast('Recent scans cleared.');
  } catch (error) { toast(error.message); }
}

async function openHistory(id) {
  try {
    const result = await api('/api/history/load', { method: 'POST', body: JSON.stringify({ id }) });
    updateDashboard(result.state);
    setPage('scan');
    toast('Previous scan loaded.');
  } catch (error) { toast(error.message); }
}

function showSettings() {
  $('#threadsInput').value = state.settings.threads;
  $('#timeoutInput').value = state.settings.timeout;
  $('#blacklistInput').value = (state.settings.blacklist || []).join('\n');
  $('#settingsModal').hidden = false;
  $('#threadsInput').focus();
}
function hideSettings() { $('#settingsModal').hidden = true; }

async function saveSettings(event) {
  event.preventDefault();
  const threads = Math.max(1, Math.min(64, Number($('#threadsInput').value) || 8));
  const timeout = Math.max(1, Math.min(60, Number($('#timeoutInput').value) || 1));
  const blacklist = $('#blacklistInput').value.split(/\r?\n/).map((item) => item.trim()).filter(Boolean);
  try {
    const result = await api('/api/settings', { method: 'POST', body: JSON.stringify({ threads, timeout, blacklist }) });
    state.settings = result.settings;
    $('#settingsSummary').textContent = `${threads} · ${timeout}s`;
    hideSettings(); updateInputCount(); toast('Scan settings saved.');
  } catch (error) { toast(error.message); }
}

async function blockDomain(domain) {
  const blacklist = [...(state.settings.blacklist || []), domain];
  try {
    const result = await api('/api/settings', { method: 'POST', body: JSON.stringify({ ...state.settings, blacklist }) });
    state.settings = result.settings;
    updateInputCount();
    toast(`${domain} added to the blacklist. New scans will skip it.`);
  } catch (error) { toast(error.message); }
}

function wireEvents() {
  $$('[data-page]').forEach((button) => button.addEventListener('click', () => setPage(button.dataset.page)));
  $('#backToScan').addEventListener('click', startNewScan);
  $('#urlInput').addEventListener('input', updateInputCount);
  $('#scanButton').addEventListener('click', startScan);
  $('#stopButton').addEventListener('click', stopScan);
  $('#retryButton').addEventListener('click', retryBroken);
  $('#copyBrokenButton').addEventListener('click', copyBroken);
  $('#copyVisibleButton').addEventListener('click', copyVisible);
  $('#exportButton').addEventListener('click', () => { window.location.href = '/api/export.csv'; });
  $('#pasteButton').addEventListener('click', pasteClipboard);
  $('#openFileButton').addEventListener('click', () => $('#fileInput').click());
  $('#fileInput').addEventListener('change', (event) => readFile(event.target.files?.[0]));
  $('#clearButton').addEventListener('click', () => { $('#urlInput').value = ''; updateInputCount(); $('#urlInput').focus(); });
  $('#sampleButton').addEventListener('click', loadSample);
  $('#resultSearch').addEventListener('input', (event) => { state.search = event.target.value; updateTable(); });
  $$('.filter-tab').forEach((tab) => tab.addEventListener('click', () => { state.activeFilter = tab.dataset.filter; updateTable(); }));
  $$('.sort-button').forEach((button) => button.addEventListener('click', () => {
    const key = button.dataset.sort;
    if (state.sort !== key || !state.sortTouched) { state.sort = key; state.reverse = false; state.sortTouched = true; }
    else state.reverse = !state.reverse;
    updateTable();
  }));
  $('#resultsBody').addEventListener('click', async (event) => {
    const copyButton = event.target.closest('[data-copy-field]');
    if (copyButton) {
      const row = state.rows[Number(copyButton.dataset.rowIndex)];
      const value = row && (copyButton.dataset.copyField === 'final' ? row.final || row.url : row.url);
      if (value) { try { await navigator.clipboard.writeText(value); toast(copyButton.dataset.copyField === 'final' ? 'Final URL copied.' : 'Link copied.'); } catch { toast('Clipboard access was unavailable.'); } }
      return;
    }
    const blockButton = event.target.closest('[data-block-domain]');
    if (blockButton) { await blockDomain(blockButton.dataset.blockDomain); return; }
    const actionButton = event.target.closest('.row-action');
    const tr = actionButton?.closest('tr.result-row') || event.target.closest('tr.result-row');
    if (!tr) return;
    if (!actionButton && event.target.closest('a, button, .result-action-menu')) return;
    const rowIndex = Number(tr.dataset.rowIndex);
    if (!Number.isInteger(rowIndex) || !state.rows[rowIndex]) return;
    if (state.expanded.has(rowIndex)) state.expanded.delete(rowIndex); else state.expanded.add(rowIndex);
    updateTable();
  });
  $('#resultsBody').addEventListener('keydown', (event) => {
    if (!['Enter', ' '].includes(event.key) || event.target.tagName !== 'TR') return;
    event.preventDefault();
    event.target.click();
  });
  $('#resultsBody').addEventListener('contextmenu', (event) => {
    const cell = event.target.closest('.url-cell');
    if (!cell) return;
    const row = state.rows[Number(cell.closest('tr').dataset.rowIndex)];
    if (!row?.url) return;
    event.preventDefault();
    window.pywebview?.api?.open_url(row.url);
    toast(`Opening ${hostOf(row.url)} in your browser…`);
  });
  $('#resultsBody').addEventListener('click', (event) => {
    const link = event.target.closest('a[target="_blank"]');
    if (!link) return;
    event.preventDefault();
    window.pywebview?.api?.open_url(link.href);
  });
  $('#settingsOpen').addEventListener('click', showSettings);
  $('#settingsClose').addEventListener('click', hideSettings);
  $('#settingsCancel').addEventListener('click', hideSettings);
  $('#settingsModal').addEventListener('click', (event) => { if (event.target === $('#settingsModal')) hideSettings(); });
  $('#settingsForm').addEventListener('submit', saveSettings);
  $('#windowClose').addEventListener('click', () => window.pywebview?.api?.close());
  $('#windowMinimize').addEventListener('click', () => window.pywebview?.api?.minimize());
  $('#windowMaximize').addEventListener('click', () => window.pywebview?.api?.maximize());
  $('#windowBar').addEventListener('mousedown', (event) => {
    if (event.button !== 0 || event.target.closest('button')) return;
    window.pywebview?.api?.begin_drag();
  });
  $('#sidebarHistory').addEventListener('click', (event) => {
    const entry = event.target.closest('[data-history-id]');
    if (entry) openHistory(entry.dataset.historyId);
  });
  $('#newScanBtn').addEventListener('click', startNewScan);
  $('.brand').addEventListener('click', (event) => { event.preventDefault(); setPage('home'); });
  $('#sideSettings').addEventListener('click', showSettings);
  $('#tabSettings').addEventListener('click', showSettings);
  $('#historyList').addEventListener('click', (event) => {
    const remove = event.target.closest('[data-delete-history]');
    if (remove) { deleteHistory(remove.dataset.deleteHistory); return; }
    const entry = event.target.closest('[data-history-id]');
    if (entry) openHistory(entry.dataset.historyId);
  });
  $('#deleteAllHistory').addEventListener('click', deleteAllHistory);
  const zone = $('#dropZone');
  ['dragenter', 'dragover'].forEach((name) => zone.addEventListener(name, (event) => { event.preventDefault(); zone.classList.add('dragover'); }));
  ['dragleave', 'drop'].forEach((name) => zone.addEventListener(name, (event) => { event.preventDefault(); zone.classList.remove('dragover'); }));
  zone.addEventListener('drop', async (event) => {
    const file = event.dataTransfer?.files?.[0];
    if (file) return readFile(file);
    const text = event.dataTransfer?.getData('text/plain');
    if (text) { $('#urlInput').value = text; updateInputCount(); }
  });
  document.addEventListener('keydown', (event) => {
    if (event.target?.id === 'urlInput' && event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); startScan(); return; }
    if (event.key === 'Escape') hideSettings();
    if (event.key === '/' && !['INPUT', 'TEXTAREA'].includes(document.activeElement.tagName) && !$('#settingsModal').hidden) return;
    if (event.key === '/' && !['INPUT', 'TEXTAREA'].includes(document.activeElement.tagName)) { event.preventDefault(); $('#resultSearch').focus(); }
    if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') { event.preventDefault(); startScan(); }
  });
}

async function init() {
  wireEvents();
  updateInputCount();
  await refreshState();
  await loadHistory();
  setInterval(refreshState, 450);
}

document.addEventListener('DOMContentLoaded', init);
