import { BoxRenderable, TextRenderable, StyledText, fg, bold, underline } from '@opentui/core';
import pricing from './pricing.js';

const { estimateNano, estimateModel, estimateBucket, formatCost } = pricing;

const P = {
  bg: '#0a0a0a', panel: '#151515', border: '#484047', text: '#eeeeee', muted: '#9b9298',
  cyan: '#fab283', cyanHover: '#ffd0b0', mutedHover: '#c4bbc0', blue: '#b99aee', green: '#7fd88f', greenHover: '#b0efba', amber: '#f5a742', red: '#e06c75', redHover: '#f5a3a9',
};
const frames = ['\u280b', '\u2819', '\u2839', '\u2838', '\u283c', '\u2834', '\u2826', '\u2827', '\u2807', '\u280f'];
const short = n => (n == null ? '\u2013' : n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1000 ? (n / 1000).toFixed(1) + 'K' : String(n));
const exact = n => Number(n || 0).toLocaleString('en-US');
const fit = (s, n) => { s = String(s ?? ''); return s.length > n ? s.slice(0, Math.max(0, n - 1)) + '\u2026' : s.padEnd(n, ' '); };
const clip = (s, n) => (String(s).length > n ? String(s).slice(0, Math.max(0, n - 1)) + '\u2026' : String(s));
const right = (s, n) => String(s ?? '').padStart(n, ' ');
const dayKey = d => d.toISOString().slice(0, 10);
const utcCountdown = (now = Date.now()) => { const remaining=Math.max(0,86400000-(now%86400000)),seconds=Math.ceil(remaining/1000); return `${String(Math.floor(seconds/3600)).padStart(2,'0')}:${String(Math.floor(seconds%3600/60)).padStart(2,'0')}:${String(seconds%60).padStart(2,'0')}`; };
const units = ms => {
  if (!Number.isFinite(ms) || ms <= 0) return '\u2013';
  if(ms < 60000)return Math.max(1,Math.ceil(ms/1000))+'s';
  const minutes = Math.round(ms / 60000);
  if (minutes < 60) return minutes + 'm';
  const hours = Math.round(minutes / 60);
  return hours < 48 ? hours + 'h' : Math.round(hours / 24) + 'd';
};
const styled = chunks => new StyledText(chunks.map(([color, text, hovered]) => fg(color)(hovered ? underline(text) : text)));
const clock = at => (Number.isFinite(at) ? new Date(at).toLocaleTimeString() : '--:--:--');

/*
 * Cache accounting. Only turns whose provider stated the cached prompt count
 * towards the hit rate, and prompt tokens nobody accounted for stay "unknown"
 * (the asterisk) instead of being counted as a miss.
 */
const cacheStats = (bucket = {}) => {
  const reported = bucket.cacheReported || 0;
  const known = bucket.cacheKnownPromptTokens || 0;
  const cached = bucket.cachedTokens || 0;
  const prompt = bucket.promptTokens || 0;
  return { reported, known, cached, uncached: Math.max(0, known - cached), unknown: Math.max(0, prompt - known) };
};
const hitRate = bucket => {
  const c = cacheStats(bucket);
  if (!c.reported || !c.known) return '\u2013';
  const pct = 100 * c.cached / c.known;
  return (pct > 99.99 && pct < 100 ? '>99.99%' : pct.toFixed(2) + '%') + (c.unknown ? '*' : '');
};
const ttft = ms => (Number.isFinite(ms) ? (ms / 1000).toFixed(2) + 's' : '\u2013');
const metric = (label, value, color = P.text) => [[P.muted, label + ' '], [color, value]];
// A chunk's rendered width: a plain string, a StyledText, or one styled chunk
// from bold(), which returns a chunk object rather than a StyledText.
const plainLength = value => {
  if (typeof value === 'string') return value.length;
  if (Array.isArray(value?.chunks)) return value.chunks.reduce((n, chunk) => n + plainLength(chunk?.text), 0);
  if (typeof value?.text === 'string') return value.text.length;
  return String(value ?? '').length;
};
const lengthOf = chunks => chunks.reduce((n, x) => n + plainLength(x[1]), 0);
const paired = (left, right, max) => {
  const free = max - lengthOf(left) - lengthOf(right);
  return free >= 2 ? [...left, [P.muted, ' '.repeat(free)], ...right] : left;
};

function text(renderer, id, options = {}) {
  return new TextRenderable(renderer, { id, width: '100%', height: 1, fg: P.text, wrapMode: 'none', truncate: true, ...options });
}
function panel(renderer, id, title, options = {}) {
  return new BoxRenderable(renderer, {
    id, title, titleColor: P.muted, width: '100%', border: true, borderStyle: 'rounded',
    borderColor: P.border, backgroundColor: P.panel, flexDirection: 'column', paddingLeft: 1, paddingRight: 1, ...options,
  });
}

export function createDashboard(renderer, initial = {}, options = {}) {
  let state = initial;
  let offset = 0, capacity = 1, filter = 'all', frame = 0;
  let width = renderer.width || 80, height = renderer.height || 24;
  let feedback = '', feedbackColor = P.green, feedbackUntil = 0;
  let rowIds = [], hovered = '', page = 'today', historyView = 'days', selectedDay = null;
  let historyOffset = 0, historyRows = [], historyCapacity = 1, heatCells = [];
  let logsOffset = 0, logsCapacity = 1, channelsOffset = 0, channelsCapacity = 1, channelsFilter='all', activeBusy = false, activeHits = null, resetUntil = 0, resetBusy = false, powerBusy = false, powerAt = -1;

  const copy = options.copy || (() => Promise.resolve('failed'));
  const resetClock = options.resetClock || Date.now;
  const baseUrl = () => 'http://' + (state.host || '127.0.0.1') + ':' + (state.port || 8095) + '/v1';
  const paused = () => state.transport?.cooldowns || {};
  const pausedCount = () => Object.keys(paused()).length;

  renderer.setBackgroundColor(P.bg);
  renderer.root.flexDirection = 'column';

  const header = text(renderer, 'header');
  const home = new BoxRenderable(renderer, { id: 'home', width: '100%', flexGrow: 1, flexShrink: 1, minHeight: 1, flexDirection: 'column' });

  const summary = panel(renderer, 'summary', '  TODAY / USAGE  ', { height: 6 });
  const summaryText = text(renderer, 'summary-text', { height: 4 });
  summary.add(summaryText);

  const connection = panel(renderer, 'connection', '  CLIENT CONNECTION \u00b7 CLICK TO COPY  ', { height: 4 });
  const urlText = text(renderer, 'connection-url');
  const keyText = text(renderer, 'connection-key');
  connection.add(urlText);
  connection.add(keyText);

  const channelProgress = panel(renderer, 'channel-progress', '  CHANNELS / DAILY LIMITS  ', { height: 4, flexShrink: 0 });
  const channelProgressText = text(renderer, 'channel-progress-text', { height: 2 });
  channelProgress.add(channelProgressText);

  const models = panel(renderer, 'models', '  MODEL CATALOG  ', { height: 8, flexGrow: 0, flexShrink: 0, minHeight: 4 });
  const columns = text(renderer, 'columns', { height: 1, fg: P.muted });
  const rows = text(renderer, 'rows', { flexGrow: 1, flexShrink: 1, minHeight: 1 });
  models.add(columns);
  models.add(rows);

  const activity = text(renderer, 'activity', { height: 6, fg: P.muted });
  const footer = text(renderer, 'footer', { height: 1, fg: P.muted });

  for (const component of [summary, connection, channelProgress, models, activity]) home.add(component);

  const historyRoot = new BoxRenderable(renderer, { id: 'history-root', width: '100%', flexGrow: 1, flexShrink: 1, minHeight: 1, flexDirection: 'column' });
  const historySummary = panel(renderer, 'history-summary', '  ALL RECORDED / USAGE  ', { height: 6 });
  const historySummaryText = text(renderer, 'history-summary-text', { height: 4 });
  const heat = panel(renderer, 'history-heat', '  ACTIVITY / LAST 12 WEEKS  ', { height: 10 });
  const heatText = text(renderer, 'history-heat-text', { height: 8 });
  const historyPanel = panel(renderer, 'history-list', '  DAILY HISTORY  ', { flexGrow: 1, flexShrink: 1, minHeight: 4 });
  const historyText = text(renderer, 'history-list-text', { flexGrow: 1, flexShrink: 1, minHeight: 1 });
  historySummary.add(historySummaryText);
  heat.add(heatText);
  historyPanel.add(historyText);
  for (const component of [historySummary, heat, historyPanel]) historyRoot.add(component);

  const logsRoot = panel(renderer, 'logs-root', '  LOGS / LAST 25 EVENTS  ', { flexGrow: 1, flexShrink: 1, minHeight: 4 });
  const logsHeading = text(renderer, 'logs-heading', { height: 2, fg: P.muted });
  const logsText = text(renderer, 'logs-text', { flexGrow: 1, flexShrink: 1, minHeight: 1 });
  logsRoot.add(logsHeading);
  logsRoot.add(logsText);

  const channelsRoot = new BoxRenderable(renderer, { id:'channels-root', width:'100%', flexGrow:1, flexShrink:1, minHeight:1, flexDirection:'column' });
  const channelSummary=panel(renderer,'channel-summary','  CHANNELS / ROUTE64  ',{height:6});
  const channelSummaryText=text(renderer,'channel-summary-text',{height:4});channelSummary.add(channelSummaryText);
  const channelPanel=panel(renderer,'channel-list','  CHANNEL STATUS  ',{flexGrow:1,flexShrink:1,minHeight:4});
  const channelText=text(renderer,'channel-list-text',{flexGrow:1,flexShrink:1,minHeight:1});channelPanel.add(channelText);channelsRoot.add(channelSummary);channelsRoot.add(channelPanel);

  renderer.root.add(header);
  renderer.root.add(home);
  renderer.root.add(footer);

  const pageRoot = { today: home, history: historyRoot, logs: logsRoot, channels: channelsRoot };
  const switchPage = next => {
    if (next === page || !pageRoot[next]) return;
    if (resetUntil) { resetUntil = 0; feedbackUntil = 0; }
    renderer.root.remove(pageRoot[page]);
    renderer.root.remove(footer);
    page = next;
    if (page === 'logs') logsOffset = 0;
    renderer.root.add(pageRoot[page]);
    renderer.root.add(footer);
    hovered = '';
    update();
  };

  const todayFooter = () => [
    [P.cyan, '  H'], [P.muted, ' history  '],
    [P.cyan, 'L'], [P.muted, ' logs  '],
    [P.cyan, 'C'], [P.muted, ' channels  '],
    [P.cyan, 'WHEEL'], [P.muted, ' scroll  '],
    ...(width >= 78 ? [[P.cyan, 'N/P'], [P.muted, ' page  '], [P.cyan, 'TAB'], [P.muted, ' filter  ']] : []),
    ...(width >= 96 ? [[P.cyan, '[ ]'], [P.muted, ' channels  ']] : []),
    [P.cyan, 'X'], [P.muted, ' reset TPS+TTFT  '],
    [P.cyan, 'Q'], [P.muted, ' close'],
  ];

  /* Number of Route64 lanes open at once (1..50). The gateway saves it in data/settings.json. */
  async function setActive(next) {
    const c = state.channels;
    if (activeBusy || !c?.enabled || typeof options.setActiveChannels !== 'function') return;
    const max = Number(c.maxActive) || 50;
    const wanted = Math.max(1, Math.min(max, next));
    if (wanted === c.target) return;
    activeBusy = true;
    state = { ...state, channels: { ...c, target: wanted } };
    update();
    try { state = await options.setActiveChannels(wanted); feedback = 'Active channels: ' + wanted; feedbackColor = P.green; }
    catch (error) { feedback = error?.message || 'Could not change active channels'; feedbackColor = P.red; }
    finally { activeBusy = false; feedbackUntil = Date.now() + 3000; update(); }
  }

  async function togglePower() {
    if(powerBusy || typeof options.togglePower !== 'function') return;
    powerBusy=true; feedback='Switching gateway power…'; feedbackColor=P.amber; feedbackUntil=Date.now()+30000; update();
    try { state=await options.togglePower(); feedback=state.gatewayOffline?'Gateway stopped':'Gateway started'; feedbackColor=P.green; }
    catch(error) { feedback=error?.message||'Could not switch gateway power'; feedbackColor=P.red; }
    finally { powerBusy=false; feedbackUntil=Date.now()+5000; update(); }
  }

  async function resetSpeeds() {
    if (resetBusy) return;
    if (!resetUntil || resetClock() > resetUntil) {
      resetUntil = resetClock() + 5000;
      feedback = 'Press X again within 5 seconds to reset TPS+TTFT  [ X ]';
      feedbackColor = P.amber;
      feedbackUntil = Date.now() + 5000;
      update();
      return;
    }
    resetUntil = 0;
    resetBusy = true;
    feedback = 'Resetting TPS+TTFT\u2026';
    feedbackColor = P.amber;
    feedbackUntil = Date.now() + 5000;
    update();
    try {
      if (typeof options.resetTps !== 'function') throw new Error('TPS+TTFT reset unavailable');
      state = await options.resetTps();
      feedback = 'TPS+TTFT reset for all models';
      feedbackColor = P.green;
    } catch (error) {
      feedback = error?.message || 'Could not reset TPS+TTFT';
      feedbackColor = P.red;
    } finally {
      resetBusy = false;
      feedbackUntil = Date.now() + 4000;
      update();
    }
  }

  function updateLogs() {
    const events = (state.events || []).slice(-100).reverse();
    const compact = width < 112;
    const tokenWidth = width < 120 ? 9 : 12;
    const timeWidth = width < 120 ? 8 : 14;
    const tpsWidth = 10;
    const ttftWidth = 8;
    const costWidth = 9;
    const inner = Math.max(20, width - 5);
    const messageWidth = Math.max(10, inner - 2 - timeWidth - 2 - (compact ? 0 : tokenWidth + tpsWidth + ttftWidth + costWidth + 8));
    logsCapacity = Math.max(1, compact ? Math.floor((height - 6) / 2) : height - 6);
    logsOffset = Math.max(0, Math.min(logsOffset, Math.max(0, events.length - logsCapacity)));
    logsRoot.title = '  LOGS / LAST 100 EVENTS' + '  \u00b7  ' + (events.length ? (logsOffset + 1) + '\u2013' + Math.min(events.length, logsOffset + logsCapacity) + ' / ' + events.length : '0 / 0') + '  ';
    logsHeading.content = styled([
      [P.muted, clip('  Newest first  /  per-request metrics', inner) + '\n'],
      [P.muted, '  ' + fit(timeWidth === 8 ? 'TIME' : 'DATE / TIME', timeWidth) + '  ' + fit('EVENT', messageWidth)
        + (compact ? '' : '  ' + right('TOKENS', tokenWidth) + '  ' + right('TPS', tpsWidth) + '  ' + right('TTFT', ttftWidth) + '  ' + right('EST.USD', costWidth))],
    ]);
    const chunks = [];
    for (const event of events.slice(logsOffset, logsOffset + logsCapacity)) {
      const date = new Date(event.at);
      const pad = value => String(value).padStart(2, '0');
      const clockText = pad(date.getHours()) + ':' + pad(date.getMinutes()) + ':' + pad(date.getSeconds());
      const time = Number.isFinite(date.getTime())
        ? (timeWidth === 8 ? clockText : pad(date.getMonth() + 1) + '/' + pad(date.getDate()) + ' ' + clockText)
        : '\u2013';
      const error = event.level === 'error';
      const tokens = !error && Number.isSafeInteger(event.totalTokens) && event.totalTokens >= 0 ? exact(event.totalTokens) : '\u2013';
      const tps = !error && Number.isFinite(event.tps) && event.tps > 0 ? event.tps.toFixed(1) + ' t/s' : '\u2013';
      const ttftValue = !error && Number.isFinite(event.ttftMs) && event.ttftMs >= 0 ? ttft(event.ttftMs) : '\u2013';
      const costText = !error && Number.isSafeInteger(event.costNanoUsd) && event.costNanoUsd >= 0 ? formatCost(estimateNano(event.costNanoUsd)) : '\u2013';
      const row = '  ' + fit(time, timeWidth) + '  ' + fit(event.text || 'Event', messageWidth);
      if (compact) {
        chunks.push([error ? P.red : P.text, row + '\n']);
        chunks.push([P.muted, '    TOKENS ' + tokens + '  TPS ' + tps + '  TTFT ' + ttftValue + '  COST ' + costText + '\n']);
      } else {
        chunks.push([error ? P.red : P.text, row + '  ']);
        chunks.push([P.cyan, right(tokens, tokenWidth) + '  ']);
        chunks.push([P.green, right(tps, tpsWidth) + '  ' + right(ttftValue, ttftWidth) + '  ']);
        chunks.push([P.amber, right(costText, costWidth) + '\n']);
      }
    }
    if (!chunks.length) chunks.push([P.muted, '  No recent events yet.']);
    logsText.content = styled(chunks);
    footer.content = Date.now() < feedbackUntil
      ? styled([[feedbackColor, '  ' + feedback]])
      : styled([[P.cyan, '  L'], [P.muted, ' today  '], [P.cyan, 'H'], [P.muted, ' history  '], [P.cyan, 'WHEEL'], [P.muted, ' scroll  '], [P.cyan, '\u2191/\u2193'], [P.muted, ' move  '], [P.cyan, 'Q'], [P.muted, ' close']]);
  }

  function selectDay(date) { selectedDay = date; historyView = 'day'; historyOffset = 0; update(); }

  function historyRowsForView() {
    const history = state.history || {};
    const days = history.days || {};
    const rowsOut = [];
    const line = (content, color = P.text, click = null) => rowsOut.push({ text: content, color, click });
    line('  [ D: DAYS ]    [ M: MODELS ]' + (selectedDay ? '    [ ' + selectedDay + ' ]' : ''), P.cyan, 'nav');
    if (historyView === 'days') {
      const n = width >= 110 ? 11 : width >= 80 ? 8 : 6;
      const cells = (date, calls, input, cached, output, total, cost) => '  ' + fit(date, 12) + right(calls, 7) + '  '
        + right(input, n) + '  ' + right(cached, n) + '  ' + right(output, n) + '  ' + right(total, n) + '  ' + right(cost, 10);
      line(cells('DATE', 'CALLS', 'INPUT', 'CACHE', 'OUTPUT', 'TOTAL', 'EST. USD'), P.muted);
      const dates = Object.keys(days).sort().reverse();
      if (!dates.length) line('  No recorded days yet.', P.muted);
      for (const date of dates) {
        const bucket = days[date];
        const cached = bucket.cacheReported ? short(bucket.cachedTokens) : bucket.requests ? '\u2013' : '0';
        line(cells(date, bucket.requests || 0, short(bucket.promptTokens), cached, short(bucket.completionTokens), short(bucket.totalTokens),
          formatCost(estimateBucket(bucket))), P.text, () => selectDay(date));
      }
    } else {
      const bucket = historyView === 'day' ? days[selectedDay] : history.all;
      const perModel = bucket?.perModel || {};
      const n = width >= 110 ? 10 : width >= 80 ? 7 : 5;
      const nameWidth = Math.max(8, width - 8 - 7 - 4 * (n + 2) - 2 - 12);
      const cells = (id, calls, input, cached, output, total, cost) => '  ' + fit(id, nameWidth) + ' ' + right(calls, 6) + '  '
        + right(input, n) + '  ' + right(cached, n) + '  ' + right(output, n) + '  ' + right(total, n) + '  ' + right(cost, 10);
      line(cells('MODEL', 'CALLS', 'INPUT', 'CACHE', 'OUTPUT', 'TOTAL', 'EST. USD'), P.muted);
      const entries = Object.entries(perModel).sort((a, b) => (b[1].totalTokens || 0) - (a[1].totalTokens || 0) || a[0].localeCompare(b[0]));
      if (!entries.length) line('  No model usage recorded for this selection.', P.muted);
      for (const [id, row] of entries) {
        const cached = row.cacheReported ? short(row.cachedTokens) : row.requests ? '\u2013' : '0';
        line(cells(id, row.requests || 0, short(row.promptTokens), cached, short(row.completionTokens), short(row.totalTokens),
          formatCost(estimateModel(id, row))), P.text);
        line('    cache hit ' + hitRate(row) + '  \u00b7  uncached ' + short(cacheStats(row).uncached)
          + '  \u00b7  reasoning ' + short(row.reasoningTokens) + '  \u00b7  errors ' + (row.failed || 0), P.muted);
      }
    }
    return rowsOut;
  }

  function updateHistory() {
    const history = state.history || {};
    const all = history.all || {};
    const days = history.days || {};
    const first = history.firstDay || state.day || dayKey(new Date());
    const today = state.day || dayKey(new Date());
    const fmt = width >= 100 ? exact : short;
    const stats = cacheStats(all);
    const emptyAll = !all.requests;
    const max = Math.max(20, width - 5);
    const tokensLine = [
      [P.muted, '  '], ...metric('INPUT', all.promptReported ? fmt(all.promptTokens) : emptyAll ? '0' : '\u2013'),
      [P.muted, '   '], ...metric('CACHED', stats.reported ? fmt(stats.cached) : emptyAll ? '0' : '\u2013', P.cyan),
      [P.muted, '   '], ...metric('OUTPUT', all.completionReported ? fmt(all.completionTokens) : emptyAll ? '0' : '\u2013'),
    ];
    const uncachedChunks = [[P.muted, '   '], ...metric('UNCACHED', stats.reported ? fmt(stats.uncached) + (stats.unknown ? '*' : '') : emptyAll ? '0' : '\u2013')];
    if (lengthOf(tokensLine) + lengthOf(uncachedChunks) <= max) tokensLine.push(...uncachedChunks);
    const cacheLine = [[P.muted, '  '], ...metric('CACHE HIT', hitRate(all), P.green)];
    const reasoningChunks = [[P.muted, '   '], ...metric('REASONING', fmt(all.reasoningTokens))];
    if (lengthOf(cacheLine) + lengthOf(reasoningChunks) <= max) cacheLine.push(...reasoningChunks);
    const estimateAll = estimateBucket(all);
    const result = [[P.muted, '  ' + (all.requests || 0) + ' requests  |  ' + (all.completed || 0) + ' ok  |  ' + (all.failed || 0) + ' errors']];
    const tailText = 'Since ' + first + (width >= 105 ? '  /  UTC archive' : '');
    historySummaryText.content = styled([
      ...paired([[P.muted, '  TOTAL TOKENS  '], [P.cyan, bold(all.totalReported ? exact(all.totalTokens) : '\u2013')],
        [P.muted, '   /   recorded since ' + first]],
      [[P.muted, 'EST. USD  '], [emptyAll ? P.muted : P.amber, formatCost(estimateAll)]], max), [P.muted, '\n'],
      ...tokensLine, [P.muted, '\n'],
      ...cacheLine, [P.muted, '\n'],
      ...paired(result, [[P.muted, tailText]], max),
    ]);
    const last = new Date(today + 'T00:00:00Z');
    last.setUTCDate(last.getUTCDate() - last.getUTCDay());
    const start = new Date(last);
    start.setUTCDate(start.getUTCDate() - 77);
    const labels = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    const chunks = [];
    heatCells = [];
    const colors = ['#51454c', '#795d79', '#9d7cd8', '#d793a3', '#fab283'];
    for (let weekday = 0; weekday < 7; weekday++) {
      chunks.push([P.muted, '  ' + labels[weekday] + '  ']);
      for (let week = 0; week < 12; week++) {
        const day = new Date(start);
        day.setUTCDate(start.getUTCDate() + week * 7 + weekday);
        const key = dayKey(day);
        const inside = key >= first && key <= today;
        const count = days[key]?.requests || 0;
        const level = count === 0 ? 0 : count < 5 ? 1 : count < 20 ? 2 : count < 50 ? 3 : 4;
        chunks.push([colors[level], inside ? (count ? '\u25a0' : '\u25a1') : ' ', key === selectedDay]);
        chunks.push([P.muted, '  ']);
        if (inside) heatCells.push({ x: 7 + week * 3, y: weekday, key });
      }
      if (width >= 85 && weekday === 0) chunks.push([P.muted, '   ' + (selectedDay ? 'Selected: ' + selectedDay : 'Click a day for model detail')]);
      if (width >= 85 && weekday === 2) chunks.push([P.muted, '   0 '], [colors[0], '\u25a1'], [P.muted, '   1-4 '], [colors[1], '\u25a0'], [P.muted, '   5-19 '], [colors[2], '\u25a0'], [P.muted, '   20-49 '], [colors[3], '\u25a0'], [P.muted, '   50+ '], [colors[4], '\u25a0']);
      chunks.push([P.muted, '\n']);
    }
    chunks.push([P.muted, '  ' + dayKey(start) + '  \u2192  ' + today + '    brighter = more requests']);
    heatText.content = styled(chunks);
    const rowsOut = historyRowsForView();
    historyCapacity = Math.max(1, height - 20);
    historyOffset = Math.max(0, Math.min(historyOffset, Math.max(0, rowsOut.length - historyCapacity)));
    historyRows = rowsOut.slice(historyOffset, historyOffset + historyCapacity);
    historyPanel.title = '  ' + (historyView === 'days' ? 'DAILY HISTORY' : historyView === 'day' ? 'MODELS / ' + selectedDay : 'MODELS / ALL RECORDED')
      + (rowsOut.length > historyCapacity ? '  \u00b7  ' + (historyOffset + 1) + '\u2013' + Math.min(rowsOut.length, historyOffset + historyCapacity) + ' / ' + rowsOut.length : '') + '  ';
    historyText.content = styled(historyRows.map((row, index) => [row.color, clip(row.text, Math.max(20, width - 5)) + (index < historyRows.length - 1 ? '\n' : '')]));
    footer.content = Date.now() < feedbackUntil
      ? styled([[feedbackColor, '  ' + feedback]])
      : styled([[P.cyan, '  H'], [P.muted, ' today  '], [P.cyan, 'L'], [P.muted, ' logs  '], [P.cyan, 'D'], [P.muted, ' days  '], [P.cyan, 'M'], [P.muted, ' models  '], [P.cyan, 'WHEEL'], [P.muted, ' scroll  '], [P.cyan, 'Q'], [P.muted, ' close']]);
  }

  function updateChannels() {
    const c=state.channels;
    if(!c?.enabled){channelSummaryText.content=styled([[P.muted,'  Route64 is not enabled.']]);channelText.content=styled([[P.muted,'  No channel data.']]);return;}
    const current=c.current===null?'—':'CH-'+String(c.current+1).padStart(3,'0');
    const first='  TOTAL '+c.total+'   USED TODAY '+c.used+'   NOT TRIED TODAY '+c.untried;
    const second='  LIMITED '+c.limited+'   NOT MARKED LIMITED '+(c.total-c.limited)+'   CURRENT '+current+'   '+(c.online?'TUNNEL ON':'TUNNEL OFF');
    const third='  UTC rollover in '+utcCountdown()+'; channel retry times may differ.';
    const fourth=c.problem?'  '+c.problem:'  Untried not verified; TURNS = CALLS, STARTS = leases; * means missing usage.';
    channelSummaryText.content=styled([[P.cyan,clip(first,width-6)+'\n'],[c.online?P.green:P.amber,clip(second,width-6)+'\n'],[P.muted,clip(third,width-6)+'\n'],[c.problem?P.red:P.muted,clip(fourth,width-6)]]);
    const all=(c.rows||[]).filter(row=>channelsFilter==='all'||(channelsFilter==='limited'&&row.blockedUntil)||(channelsFilter==='used'&&row.attempts)||(channelsFilter==='untried'&&!row.attempts));channelsCapacity=Math.max(1,height-12);channelsOffset=Math.max(0,Math.min(channelsOffset,Math.max(0,all.length-channelsCapacity)));
    channelPanel.title='  CHANNEL STATUS / '+channelsFilter.toUpperCase()+'  '+(all.length?channelsOffset+1:0)+'-'+Math.min(all.length,channelsOffset+channelsCapacity)+' / '+all.length+'  ';
    const out=[[P.muted,clip('  CHANNEL   STATE       STARTS  TURNS      TOKENS    RETRY / SUBNET / LAST USE',width-6)+'\n']];
    for(const row of all.slice(channelsOffset,channelsOffset+channelsCapacity)){
      const remain=row.blockedUntil?Math.max(0,row.blockedUntil-Date.now()):0;
      const tokens=row.usageReported ? short(row.totalTokens)+(row.usageMissing?'*':'') : (row.usageMissing?'—*':'—');
      const txt='  '+fit(row.label,10)+fit(row.state.toUpperCase(),12)+right(row.attempts||0,5)+right(row.calls||0,7)+right(tokens,12)+'    '+(remain?(row.retryEstimated?'~':'')+units(remain)+' to retry':'—')+(width>=105&&row.subnet?'    '+row.subnet:'')+(width>=145&&row.lastUsed?'    last '+new Date(row.lastUsed).toLocaleString():'');
      out.push([row.blockedUntil?P.amber:row.state==='active'?P.green:P.text,clip(txt,width-6)+'\n']);
    }
    channelText.content=styled(out);footer.content=styled([[P.cyan,'  C'],[P.muted,' today  '],[P.cyan,'WHEEL'],[P.muted,' scroll  '],[P.cyan,'N/P'],[P.muted,' page  '],[P.cyan,'TAB'],[P.muted,' filter  '],[P.cyan,'Q'],[P.muted,' close']]);
  }

  function update(next = state) {
    state = next;
    width = renderer.width || width;
    height = renderer.height || height;
    const ready = !!state.ready;
    const active = state.active || [];
    const spinner = frames[frame++ % frames.length];
    const label = width < 76 ? '  OC' : width < 112 ? '  OPENCODE ADAPTER' : '  OPENCODE ADAPTER  /  CONTROL ROOM';
    const tabs = '  [ TODAY ]  [ HISTORY ]  [ LOGS ]  [ CHANNELS ]';
    const stamp = state.day || dayKey(new Date());
    const power='  [⏻ ] ', headerStatus=ready?'\u25cf ONLINE':'\u25cb OFFLINE';
    const showStatus=width>=label.length+tabs.length+headerStatus.length+power.length;
    const headerRight = (width >= label.length + tabs.length + stamp.length + headerStatus.length + power.length + 5 ? stamp + '   ' : '') + (showStatus?headerStatus:'');
    const gap=Math.max(0,width-label.length-tabs.length-headerRight.length-power.length);
    powerAt=label.length+tabs.length+gap+headerRight.length+2;
    const tabColor=id=>page===id?(hovered==='tab:'+id?P.cyanHover:P.cyan):(hovered==='tab:'+id?P.mutedHover:P.muted);
    const powerColor=powerBusy?P.muted:state.gatewayOffline?(hovered==='power'?P.greenHover:P.green):(hovered==='power'?P.redHover:P.red);
    header.content = styled([
      [P.cyan, label],
      [tabColor('today'), '  [ TODAY ]'],
      [tabColor('history'), '  [ HISTORY ]'],
      [tabColor('logs'), '  [ LOGS ]'],
      [tabColor('channels'), '  [ CHANNELS ]'],
      [P.muted, ' '.repeat(gap)],
      [ready ? P.green : P.red, headerRight],
      [powerColor,power],
    ]);
    if (page === 'history') { updateHistory(); return; }
    if (page === 'logs') { updateLogs(); return; }
    if (page === 'channels') { updateChannels(); return; }

    const fmt = width >= 100 ? exact : short;
    const total = state.totalReported ? exact(state.totalTokens) : '\u2013';
    const input = state.promptReported ? fmt(state.promptTokens) : '\u2013';
    const output = state.completionReported ? fmt(state.completionTokens) : '\u2013';
    const reasoning = state.reasoningReported ? fmt(state.reasoningTokens) : '\u2013';
    const stats = cacheStats(state);
    const empty = !state.requests;
    const cached = stats.reported ? fmt(stats.cached) : empty ? '0' : '\u2013';
    const uncached = stats.reported ? fmt(stats.uncached) + (stats.unknown ? '*' : '') : empty ? '0' : '\u2013';
    const estimateCost = estimateBucket(state);
    const max = Math.max(20, width - 5);
    const tokensLine = [
      [P.muted, '  '], ...metric('INPUT', input), [P.muted, '   '], ...metric('CACHED', cached, P.cyan),
      [P.muted, '   '], ...metric('OUTPUT', output),
    ];
    const uncachedChunks = [[P.muted, '   '], ...metric('UNCACHED', uncached)];
    if (lengthOf(tokensLine) + lengthOf(uncachedChunks) <= max) tokensLine.push(...uncachedChunks);
    const cacheLine = [[P.muted, '  '], ...metric('CACHE HIT', hitRate(state), P.green)];
    const reasoningChunks = [[P.muted, '   '], ...metric('REASONING', reasoning)];
    if (lengthOf(cacheLine) + lengthOf(reasoningChunks) <= max) cacheLine.push(...reasoningChunks);
    const pausedNow = pausedCount();
    const waiting = state.transport?.waitingForTools || 0;
    const queued = state.queue?.waiting || 0;
    const current = active.find(item => item.phase !== 'queued') || active[0];
    const age = current && Number.isFinite(current.startedAt) ? Math.max(0, Math.floor((Date.now() - current.startedAt) / 1000)) : null;
    const activeStatus = current ? spinner + ' ' + current.model + ' / ' + current.phase
      + (age === null ? '' : ' ' + age + 's') + (queued ? ' · ' + queued + ' queued' : '') : '';
    const shortStatus = current ? spinner + ' ' + current.phase + (age === null ? '' : ' ' + age + 's')
      + (queued ? ' · ' + queued + ' queued' : '') : '';
    const status = current
      ? activeStatus
      : ready ? '\u25cf Connected / idle'
        + (queued ? '  \u00b7  ' + queued + ' queued' : '')
        + (pausedNow ? '  \u00b7  ' + pausedNow + ' paused' : '')
        + (waiting ? '  \u00b7  ' + waiting + ' waiting for a tool' : '')
        : 'unavailable: ' + (state.problem?.message || 'offline');
    const narrow = width < 96;
    const resultLine = [[P.muted, '  ' + (state.requests || 0) + (narrow ? ' req' : ' requests') + '  |  ' + (state.completed || 0) + ' ok  |  '
      + (state.failed || 0) + (narrow ? ' err' : ' errors') + (state.unreported ? '  \u00b7  ' + state.unreported + (narrow ? ' no usage' : ' without usage') : '')]];
    const statusWidth = Math.max(10, max - lengthOf(resultLine) - 2);
    const visibleStatus = current && status.length > statusWidth ? shortStatus : status;
    summaryText.content = styled([
      ...paired([[P.muted, '  TOTAL TOKENS TODAY   '], [P.cyan, bold(total)], [P.muted, '   /   ' + (state.day || 'UTC day') + ' UTC']],
        [[P.muted, narrow ? 'EST.USD  ' : 'EST. USD  '], [empty ? P.muted : P.amber, formatCost(estimateCost)]], max), [P.muted, '\n'],
      ...tokensLine, [P.muted, '\n'],
      ...cacheLine, [P.muted, '\n'],
      ...paired(resultLine, [[ready ? P.text : P.amber, clip(visibleStatus + (state.persistenceError ? '   \u00b7   STORAGE: ' + state.persistenceError : ''), statusWidth)]], max), [P.muted, ''],
    ]);
    urlText.content = styled([[P.muted, '  BASE URL  '], [P.cyan, baseUrl(), hovered === 'url']]);
    keyText.content = styled([[P.muted, '  API KEY   '], [P.amber, String(state.localKey || 'unavailable'), hovered === 'key']]);

    const channels = state.channels;
    if (!channels?.enabled || !Number.isFinite(channels.total) || channels.total <= 0 || !Number.isFinite(channels.limited)) {
      channelProgressText.content = styled([[P.muted, '  ' + (channels?.enabled === false ? 'Route64 channels not enabled' : 'Channel data unavailable')]]);
    } else {
      const totalChannels = Math.floor(channels.total);
      const limited = Math.min(totalChannels, Math.max(0, Math.floor(channels.limited)));
      const pct = 100 * limited / totalChannels;
      const label = `  LIMITED ${limited}/${totalChannels}`;
      const available = `  NOT MARKED LIMITED ${totalChannels - limited}`;
      const percent = `  ${pct.toFixed(pct === 0 || pct === 100 ? 0 : 1)}%`;
      const timer = `  UTC RESET ${utcCountdown()}`;
      const suffix = width >= 120 ? available+timer : timer;
      // Lane admission: a fresh lane admits one canary turn; COOLING pauses rotation.
      const g = channels.gate;
      const gateText = !g ? '' : g.state === 'cooling' ? '  COOLING ' + units(g.coolingMs) : g.state === 'probing' ? '  LANE PROBING' + (g.waiting ? ' \u00b7 ' + g.waiting + ' waiting' : '') : '  LANE OPEN';
      const gateColor = !g ? P.muted : g.state === 'cooling' ? P.amber : g.state === 'probing' ? P.cyan : P.green;
      const barWidth = Math.max(5, Math.min(40, width - 8 - label.length - percent.length - suffix.length - gateText.length));
      const filled = limited ? Math.max(1, Math.round(barWidth * limited / totalChannels)) : 0;
      // Second row: how many lanes are open at once, with [-] / [+], and each open lane's running turns.
      const target = Number(channels.target) || 1, open = Array.isArray(channels.active) ? channels.active : [];
      const jobsOf = id => (channels.rows || []).find(row => row.id === id)?.jobs || 0;
      const lead = '  ACTIVE CHANNELS  ', minus = '[ - ]', plus = '[ + ]', count = ' ' + String(target).padStart(2, ' ') + ' ';
      activeHits = { minus: lead.length, plus: lead.length + minus.length + count.length };
      const q = state.queue || {};
      // Narrow terminals keep the counter whole: drop detail that does not fit instead of cutting it.
      const room = width - 6 - lead.length - minus.length - count.length - plus.length;
      const runFull = Number.isFinite(q.limit) ? '   RUNNING ' + (q.active || 0) + '/' + q.limit + (q.perChannel ? ' · ' + q.perChannel + ' PER CH' : '') + (q.waiting ? ' · ' + q.waiting + ' QUEUED' : '') : '';
      const runShort = Number.isFinite(q.limit) ? '   ' + (q.active || 0) + '/' + q.limit + (q.waiting ? ' +' + q.waiting : '') : '';
      const runText = runFull.length + 18 <= room ? runFull : runShort;
      let lanesText = runText + (runText.length + 18 <= room ? '   OPEN ' : '');
      for (const id of (lanesText.endsWith('OPEN ') ? open : [])) { const part = 'CH-' + String(id + 1).padStart(3, '0') + ' ·' + jobsOf(id) + '  '; if (lead.length + minus.length + count.length + plus.length + lanesText.length + part.length > width - 6) { lanesText += '…'; break; } lanesText += part; }
      channelProgressText.content = styled([[P.muted, label + '  '], [P.cyan, '━'.repeat(filled)], [P.border, '─'.repeat(barWidth - filled)], [P.cyan, percent], [P.muted, suffix], [gateColor, gateText + '\n'],
        [P.muted, lead], [hovered === 'active:minus' ? P.cyanHover : P.cyan, minus], [P.text, count], [hovered === 'active:plus' ? P.cyanHover : P.cyan, plus], [P.muted, lanesText.trimEnd()]]);
    }

    const all = state.models || [];
    const blocked = paused();
    const visible = filter === 'all' ? all : filter === 'free' ? all.filter(model => model.free) : all.filter(model => blocked[model.id]);
    const freeCount = all.filter(model => model.free).length;
    const reservedLogRows = Math.max(1, Math.min(5, height - 26));
    capacity = Math.max(1, Math.floor((height - 21 - reservedLogRows) / 2));
    offset = Math.max(0, Math.min(offset, Math.max(0, visible.length - capacity)));
    const displayed = Math.min(capacity, Math.max(0, visible.length - offset));
    const logRows = Math.max(1, height - 21 - displayed * 2);
    activity.height = logRows + 1;
    models.height = 4 + Math.max(1, displayed * 2);
    // When the live catalogue cannot be read, these rows are only the models
    // config.json declares; saying so is better than passing them off as live.
    const catalogDown = state.catalog && state.catalog.ok === false;
    models.title = '  MODELS  ' + all.length + ' TOTAL  /  ' + freeCount + ' FREE  /  ' + pausedNow + ' PAUSED    ' + filter.toUpperCase()
      + '  ' + (visible.length ? offset + 1 : 0) + '-' + Math.min(offset + capacity, visible.length) + '/' + visible.length
      + (catalogDown ? '  ·  CATALOGUE ' + String(state.catalog.reason || 'unavailable').toUpperCase() + ' (DECLARED LIST)' : '') + '  ';
    /*
     * Three table widths, measured from the fixed tail so a long model id is
     * the only thing that gets clipped: full (context + max output + calls + tokens + TPS +
     * TTFT + EST. USD), medium (calls + tokens + TPS + TTFT) and narrow (TPS
     * only). EST. USD is the family's reference list price, not a bill.
     */
    const tier = width >= 118 ? 3 : width >= 96 ? 2 : 1;
    const costCell = 10;
    const tailWidth = (tier === 3 ? 67 : tier === 2 ? 51 : 27) + 9 + (tier === 3 ? 2 + costCell : 0);
    // A panel loses two border columns and two padding columns before the text.
    const nameWidth = Math.max(8, width - 6 - tailWidth);
    columns.content = '  ' + fit('MODEL', nameWidth) + ' ' + fit('PLAN', 5) + ' ' + fit('TOOLS', 10)
      + (tier === 3 ? ' ' + fit('VISION', 6) + ' ' + right('CONTEXT', 8) : '')
      + ' ' + right('MAX OUT', 8)
      + (tier >= 2 ? ' ' + right('CALLS', 5) + ' ' + right('TOKENS', 8) : '')
      + ' ' + right('TPS', 9) + (tier >= 2 ? '  ' + right('TTFT', 7) : '')
      + (tier === 3 ? '  ' + right('EST. USD', costCell) : '');
    const chunks = [];
    rowIds = [];
    for (const model of visible.slice(offset, offset + capacity)) {
      const usage = state.perModel?.[model.id];
      const wait = blocked[model.id] || 0;
      const running = active.some(item => item.model === model.id);
      const speed = state.speeds?.[model.id];
      const first = state.ttfs?.[model.id];
      const tps = Number.isFinite(speed?.average) ? '~' + speed.average.toFixed(1) : '\u2013';
      const plan = wait ? 'PAUSED' : model.free ? 'FREE' : 'PAID';
      const tools = model.tools === true ? 'native' : model.tools === false ? 'off' : 'unverified';
      // NO when the model's facts are declared and exclude images; a dash only when nothing is known.
      const vision = model.vision || model.supports_images ? 'YES' : Number.isFinite(model.context) ? 'NO' : '\u2013';
      const name = (running ? spinner : wait ? '\u25cb' : '\u25cf') + ' ' + String(model.name || model.id);
      const row = '  ' + fit(name, nameWidth) + ' ' + fit(plan, 5) + ' ' + fit(wait ? units(wait) : tools, 10)
        + (tier === 3 ? ' ' + fit(vision, 6) + ' ' + right(short(model.context), 8) : '')
        + ' ' + right(short(model.output), 8)
        + (tier >= 2 ? ' ' + right(usage?.requests || 0, 5) + ' ' + right(usage?.totalReported ? short(usage.totalTokens) : '\u2013', 8) : '')
        + ' ' + right(tps, 9) + (tier >= 2 ? '  ' + right(ttft(first?.average), 7) : '')
        + (tier === 3 ? '  ' + right(formatCost(estimateModel(model.id, usage)), costCell) : '');
      const color = wait ? P.amber : running ? P.cyan : model.free ? P.green : P.muted;
      if (tier === 3) {
        const cut = ('  ' + fit(name, nameWidth) + ' ' + fit(plan, 5) + ' ' + fit(wait ? units(wait) : tools, 10) + ' ').length;
        const visionColor = vision === 'YES' ? P.green : vision === 'NO' ? P.red : color;
        chunks.push([color, row.slice(0, cut)], [visionColor, row.slice(cut, cut + 6)], [color, row.slice(cut + 6) + '\n']);
      } else chunks.push([color, row + '\n']);
      chunks.push([P.muted, '    ID  '], [P.cyan, model.id, hovered === 'model:' + model.id], [P.muted, '\n']);
      rowIds.push(model.id, model.id);
    }
    if (!chunks.length) chunks.push([P.muted, '  No models in this view']);
    rows.content = styled(chunks);

    const last = (state.events || []).slice(-logRows);
    const logChunks = [[P.muted, '  ACTIVITY \u00b7 LAST ' + logRows + '   /   ' + (state.unreported || 0) + ' without usage \u00b7 ' + (state.partial || 0) + ' partial\n']];
    if (!last.length) logChunks.push([P.muted, '  No recent events']);
    for (const event of last) logChunks.push([event.level === 'error' ? P.red : P.text, clip('  ' + clock(event.at) + '  ' + event.text, Math.max(10, width - 3)) + '\n']);
    activity.content = styled(logChunks);
    footer.content = Date.now() < feedbackUntil ? styled([[feedbackColor, '  ' + feedback]]) : styled(todayFooter());
  }

  async function copyValue(value, label) {
    if (!value || value === 'unavailable') return;
    try {
      const result = await copy(value);
      feedback = result === 'written' ? label + ' copied to clipboard' : result === 'attempted' ? label + ' sent to the terminal clipboard' : 'Copy failed \u00b7 clipboard unavailable';
      feedbackColor = result === 'written' ? P.green : result === 'attempted' ? P.amber : P.red;
    } catch { feedback = 'Copy failed \u00b7 clipboard unavailable'; feedbackColor = P.red; }
    feedbackUntil = Date.now() + 3000;
    update();
  }

  function setHover(value) { if (hovered !== value) { hovered = value; update(); } }

  header.onMouseDown = event => {
    if (event.button !== 0) return;
    const line = (width < 76 ? '  OC' : width < 112 ? '  OPENCODE ADAPTER' : '  OPENCODE ADAPTER  /  CONTROL ROOM') + '  [ TODAY ]  [ HISTORY ]  [ LOGS ]  [ CHANNELS ]';
    const x = event.x - header.x;
    const todayAt = line.indexOf('[ TODAY ]');
    const historyAt = line.indexOf('[ HISTORY ]');
    const logsAt = line.indexOf('[ LOGS ]');
    const channelsAt = line.indexOf('[ CHANNELS ]');
    if (x >= powerAt && x < powerAt + 4) { event.preventDefault(); void togglePower(); }
    else if (x >= todayAt && x < todayAt + 9) { event.preventDefault(); switchPage('today'); }
    else if (x >= historyAt && x < historyAt + 11) { event.preventDefault(); switchPage('history'); }
    else if (x >= logsAt && x < logsAt + 8) { event.preventDefault(); switchPage('logs'); }
    else if (x >= channelsAt && x < channelsAt + 12) { event.preventDefault(); switchPage('channels'); }
  };
  header.onMouseMove = event => { const x=event.x-header.x,line=(width<76?'  OC':width<112?'  OPENCODE ADAPTER':'  OPENCODE ADAPTER  /  CONTROL ROOM')+'  [ TODAY ]  [ HISTORY ]  [ LOGS ]  [ CHANNELS ]'; let target=x>=powerAt&&x<powerAt+4?'power':''; for(const [id,label] of [['today','[ TODAY ]'],['history','[ HISTORY ]'],['logs','[ LOGS ]'],['channels','[ CHANNELS ]']]){const at=line.indexOf(label);if(x>=at&&x<at+label.length)target='tab:'+id;} setHover(target); };
  header.onMouseOut = () => { if(hovered==='power'||hovered.startsWith('tab:'))setHover(''); };
  heatText.onMouseDown = event => {
    if (event.button !== 0) return;
    const x = event.x - heatText.x;
    const y = event.y - heatText.y;
    const cell = heatCells.find(entry => entry.y === y && x >= entry.x && x < entry.x + 2);
    if (cell) { event.preventDefault(); selectDay(cell.key); }
  };
  historyText.onMouseDown = event => {
    if (event.button !== 0) return;
    const row = historyRows[event.y - historyText.y];
    if (!row) return;
    if (row.click === 'nav') {
      const x = event.x - historyText.x;
      if (x >= 2 && x < 14) { historyView = 'days'; selectedDay = null; historyOffset = 0; update(); }
      else if (x >= 17 && x < 30) { historyView = 'models'; selectedDay = null; historyOffset = 0; update(); }
    } else if (typeof row.click === 'function') { event.preventDefault(); row.click(); }
  };
  historyPanel.onMouseScroll = event => {
    const direction = event.scroll?.direction;
    if (direction === 'down' || direction === 'up') {
      historyOffset += (direction === 'down' ? 1 : -1) * Math.max(1, Math.min(5, Number(event.scroll?.delta) || 1));
      event.preventDefault();
      event.stopPropagation();
      update();
    }
  };
  logsRoot.onMouseScroll = event => {
    const direction = event.scroll?.direction;
    if (direction === 'down' || direction === 'up') {
      logsOffset += (direction === 'down' ? 1 : -1) * Math.max(1, Math.min(5, Number(event.scroll?.delta) || 1));
      event.preventDefault();
      event.stopPropagation();
      update();
    }
  };
  channelPanel.onMouseScroll = event => {const direction=event.scroll?.direction;if(direction==='down'||direction==='up'){channelsOffset+=(direction==='down'?1:-1)*Math.max(1,Math.min(5,Number(event.scroll?.delta)||1));event.preventDefault();event.stopPropagation();update();}};
  const activeHitAt = event => {
    if (!activeHits || event.y - channelProgressText.y !== 1) return '';
    const x = event.x - channelProgressText.x;
    return x >= activeHits.minus && x < activeHits.minus + 5 ? 'active:minus' : x >= activeHits.plus && x < activeHits.plus + 5 ? 'active:plus' : '';
  };
  channelProgressText.onMouseDown = event => {
    if (event.button !== 0) return;
    const hit = activeHitAt(event);
    if (!hit) return;
    event.preventDefault();
    void setActive((Number(state.channels?.target) || 1) + (hit === 'active:plus' ? 1 : -1));
  };
  channelProgressText.onMouseMove = event => setHover(activeHitAt(event));
  channelProgressText.onMouseOut = () => { if (hovered.startsWith('active:')) setHover(''); };
  urlText.onMouseOver = () => setHover('url');
  urlText.onMouseOut = () => { if (hovered === 'url') setHover(''); };
  keyText.onMouseOver = () => setHover('key');
  keyText.onMouseOut = () => { if (hovered === 'key') setHover(''); };
  const modelHover = event => {
    const y = event.y - event.currentTarget.y;
    const x = event.x - event.currentTarget.x;
    const id = rowIds[y];
    setHover(id && y % 2 === 1 && x >= 8 && x < 8 + id.length ? 'model:' + id : '');
  };
  rows.onMouseOver = modelHover;
  rows.onMouseMove = modelHover;
  rows.onMouseOut = () => { if (hovered.startsWith('model:')) setHover(''); };
  models.onMouseScroll = event => {
    const direction = event.scroll?.direction;
    if (direction === 'down' || direction === 'up') {
      offset += (direction === 'down' ? 1 : -1) * Math.max(1, Math.min(5, Number(event.scroll?.delta) || 1));
      hovered = '';
      event.preventDefault();
      event.stopPropagation();
      update();
    }
  };
  urlText.onMouseDown = event => { if (event.button === 0) { event.preventDefault(); void copyValue(baseUrl(), 'BASE URL'); } };
  keyText.onMouseDown = event => { if (event.button === 0) { event.preventDefault(); void copyValue(state.localKey, 'API KEY'); } };
  rows.onMouseDown = event => {
    if (event.button !== 0) return;
    const id = rowIds[event.y - event.currentTarget.y];
    if (id) { event.preventDefault(); void copyValue(id, 'MODEL ID'); }
  };
  footer.onMouseDown = event => {
    if (page !== 'today' || event.button !== 0 || resetBusy) return;
    const line = Date.now() < feedbackUntil ? '  ' + feedback : todayFooter().map(([, value]) => value).join('');
    const needle = resetUntil && resetClock() <= resetUntil ? '[ X ]' : 'X reset TPS+TTFT';
    const at = line.indexOf(needle);
    const x = event.x - footer.x;
    if (at >= 0 && x >= at && x < at + needle.length) { event.preventDefault(); void resetSpeeds(); }
  };

  function handle(key) {
    const name = String(key.name || '').toLowerCase();
    if (name === 'o') { if(!key.repeated && key.eventType!=='repeat') void togglePower(); return; }
    if (name === 'q' || (name === 'c' && key.ctrl)) return 'quit';
    if (name === 'h') { switchPage(page === 'history' ? 'today' : 'history'); return; }
    if (name === 'l') { switchPage(page === 'logs' ? 'today' : 'logs'); return; }
    if (name === 'c') { switchPage(page === 'channels' ? 'today' : 'channels'); return; }
    if(page==='channels'){if(name==='tab'){channelsFilter=channelsFilter==='all'?'limited':channelsFilter==='limited'?'used':channelsFilter==='used'?'untried':'all';channelsOffset=0}else if(name==='down')channelsOffset++;else if(name==='up')channelsOffset--;else if(name==='n'||name==='pagedown')channelsOffset+=channelsCapacity;else if(name==='p'||name==='pageup')channelsOffset-=channelsCapacity;update();return;}
    if (page === 'logs') {
      if (name === 'down') logsOffset++;
      else if (name === 'up') logsOffset--;
      else if (name === 'n' || name === 'pagedown') logsOffset += logsCapacity;
      else if (name === 'p' || name === 'pageup') logsOffset -= logsCapacity;
      update();
      return;
    }
    if (page === 'history') {
      if (name === 'd' || name === 'escape') { historyView = 'days'; selectedDay = null; historyOffset = 0; }
      else if (name === 'm') { historyView = 'models'; selectedDay = null; historyOffset = 0; }
      else if (name === 'down') historyOffset++;
      else if (name === 'up') historyOffset--;
      else if (name === 'n' || name === 'pagedown') historyOffset += historyCapacity;
      else if (name === 'p' || name === 'pageup') historyOffset -= historyCapacity;
      update();
      return;
    }
    if (name === 'x') { if (!key.repeated && key.eventType !== 'repeat') void resetSpeeds(); return; }
    const seq = String(key.sequence || key.name || '');
    if (seq === '[' || seq === '-') { void setActive((Number(state.channels?.target) || 1) - 1); return; }
    if (seq === ']' || seq === '+' || seq === '=') { void setActive((Number(state.channels?.target) || 1) + 1); return; }
    if (name === 'u') void copyValue(baseUrl(), 'BASE URL');
    else if (name === 'k') void copyValue(state.localKey, 'API KEY');
    else if (name === 'tab') { filter = filter === 'all' ? 'free' : filter === 'free' ? 'paused' : 'all'; offset = 0; hovered = ''; }
    else if (name === 'n' || name === 'right' || name === 'down') { offset += capacity; hovered = ''; }
    else if (name === 'p' || name === 'left' || name === 'up') { offset -= capacity; hovered = ''; }
    update();
  }

  renderer.on('resize', (nextWidth, nextHeight) => { width = nextWidth; height = nextHeight; update(); });
  update();
  return { update, handle };
}
