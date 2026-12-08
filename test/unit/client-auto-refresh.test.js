/**
 * Unit tests for the dashboard's client-side /status polling.
 *
 * The browser script is evaluated in a vm sandbox with stubbed DOM and fetch;
 * /status responses come from the real request handler so the test covers the
 * canonical { providers: [...] } shape the page consumes.
 */

jest.mock('node-pty', () => ({
  spawn: jest.fn()
}));

const vm = require('vm');
const { monitorScript } = require('../../src/client-monitor');
const { attachPaceEvaluation } = require('../../src/pace-attachment');
const { formatUsage } = require('../../src/usage-formatters');
const { AgentTank } = require('../../src/index.js');
const { createRequestHandler } = require('../../src/server.js');
const { autoRefreshScript } = require('../../src/client-auto-refresh.js');

function fakeClassList() {
  const classes = new Set();
  return {
    add: (...names) => names.forEach(n => classes.add(n)),
    remove: (...names) => names.forEach(n => classes.delete(n)),
    contains: (name) => classes.has(name),
    values: () => [...classes].sort(),
  };
}

function fakeCard(agentId) {
  return { dataset: { agentId }, classList: fakeClassList(), querySelector: () => null };
}

async function fetchFromHandler(handler, url) {
  const res = {
    statusCode: null,
    body: null,
    setHeader: () => {},
    writeHead: (code) => { res.statusCode = code; },
    end: (body) => { res.body = body; },
  };
  await handler({ method: 'GET', url, headers: {} }, res);
  return { ok: res.statusCode === 200, status: res.statusCode, json: async () => JSON.parse(res.body) };
}

function loadDashboard(handler, cards, extras = [], documentOverrides = {}) {
  const context = {
    console: { log: () => {}, warn: () => {}, error: jest.fn() },
    // Disable the timer-driven loop; tests call performAutoRefresh directly.
    fetch: (url) => url === '/config'
      ? Promise.resolve({ ok: true, json: async () => ({ autoRefresh: { enabled: false, interval: 0 } }) })
      : fetchFromHandler(handler, url),
    document: {
      querySelector: () => null,
      querySelectorAll: (selector) => {
        if (selector === '.agent-card') return cards;
        if (selector === '.usage-extras') return extras;
        return [];
      },
      ...documentOverrides,
    },
    localStorage: { setItem: () => {} },
    autoRefreshConfig: { enabled: false, interval: 0 },
    autoRefreshTimer: null,
    pinnedMetric: null,
    trackedMetric: null,
    highlightTrackedMetric: () => {},
    updateFaviconAndTitle: () => {},
    checkAndNotify: () => {},
    renderHistoryCharts: () => {},
    setTimeout,
    clearInterval,
    setInterval,
  };
  vm.createContext(context);
  vm.runInContext(autoRefreshScript, context);
  context.updatedMetrics = [];
  const updateMetricDOM = context.updateMetricDOM;
  context.updateMetricDOM = metric => {
    context.updatedMetrics.push(metric);
    updateMetricDOM(metric);
  };
  return context;
}

describe('dashboard auto-refresh polling', () => {
  let tank;
  let handler;

  function addClaudeAccount(id, alias, percent, error = null) {
    const agent = tank.createAgent({ provider: 'claude', id, alias, configPath: `/srv/accounts/claude-${id}` });
    agent.usage = {
      session: { label: 'Current session', percent, resetsIn: '1h', resetsAt: '2026-10-03T22:00:00Z', resetsInSeconds: 3600 },
      weeklyAll: null,
      weeklyFable: null,
    };
    agent.error = error;
    agent.lastUpdated = new Date().toISOString();
    tank.agents.set(id, agent);
  }

  beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => {});
    tank = new AgentTank({ autoDiscover: false, autoRefreshEnabled: false });
    addClaudeAccount('work', 'Work', 64);
    addClaudeAccount('personal', 'Personal', 12, 'Timeout waiting for usage data');
    handler = createRequestHandler(tank);
  });

  afterEach(() => {
    tank.stop();
    jest.restoreAllMocks();
  });

  it('updates metrics for each configured account id of the same provider', async () => {
    const dashboard = loadDashboard(handler, [fakeCard('work'), fakeCard('personal')]);

    await dashboard.performAutoRefresh();

    expect(dashboard.console.error).not.toHaveBeenCalled();
    expect(dashboard.updatedMetrics.map(m => [m.metricId, m.agent, m.percent])).toEqual([
      ['work-session', 'work', 64],
      ['personal-session', 'personal', 12],
    ]);
  });

  it('tracks fractional Grok usage on load, manual pin and reload before polling', () => {
    const buttons = ['42.1', '42.9'].map((percent, index) => {
      const agent = ['work', 'personal'][index];
      return {
        dataset: { agent, metricId: `grok:${agent}:weekly`, percent, label: 'Weekly' },
        classList: fakeClassList(),
        closest: () => null,
      };
    });
    const storage = new Map();
    function openDashboard() {
      const dashboard = loadDashboard(handler, [], [], {
        querySelectorAll: selector => selector === '.track-btn' ? buttons : [],
        querySelector: selector => buttons.find(btn => selector === `.track-btn[data-metric-id="${btn.dataset.metricId}"]`),
      });
      dashboard.localStorage = {
        getItem: key => storage.get(key),
        setItem: (key, value) => storage.set(key, value),
        removeItem: key => storage.delete(key),
      };
      Object.assign(dashboard, { window: {}, generateProgressFavicon: jest.fn() });
      vm.runInContext(monitorScript, dashboard);
      return dashboard;
    }

    const dashboard = openDashboard();
    expect(dashboard.trackedMetric).toMatchObject({ agent: 'personal', percent: 42.9 });
    expect(dashboard.document.title).toBe('42.9% Personal | Agent Tank');

    dashboard.toggleTracking(buttons[0]);
    expect(JSON.parse(storage.get('pinnedMetric'))).toMatchObject({ agent: 'work', percent: 42.1 });
    expect(dashboard.document.title).toBe('42.1% Work | Agent Tank');

    buttons[0].dataset.percent = '42.3';
    const restored = openDashboard();
    expect(restored.trackedMetric).toMatchObject({ agent: 'work', percent: 42.3 });
    expect(restored.document.title).toBe('42.3% Work | Agent Tank');
    expect(restored.generateProgressFavicon).toHaveBeenCalledWith(42.3, buttons[0].dataset.color);
  });

  it('refreshes and pins weekly Grok and default-model Codex rows independently', async () => {
    const entries = [['grok', 'work-default', 62], ['codex', 'work', 31]];
    const rows = entries.map(([provider, id, percent]) => {
      const agent = tank.createAgent({ provider, id });
      agent.usage = { weekly: { label: 'Weekly', cycle: 'weekly', percentUsed: 10 } };
      tank.agents.set(id, agent);
      const html = formatUsage(provider, agent.usage, { agentId: id });
      const [rowId, buttonId] = [...html.matchAll(/data-metric-id="([^"]+)"/g)].map(match => match[1]);
      const display = { textContent: 10 };
      const row = {
        dataset: { metricId: rowId }, classList: fakeClassList(), closest: () => null,
        querySelector: selector => selector === '.usage-percent' ? display : null,
      };
      const button = {
        dataset: { metricId: buttonId, agent: id, percent: 10 }, classList: fakeClassList(), closest: () => row,
      };
      agent.usage.weekly.percentUsed = percent;
      return { row, button, display, id, percent };
    });
    const dashboard = loadDashboard(handler, rows.map(({ id }) => fakeCard(id)), [], {
      querySelector(selector) {
        for (const { row, button } of rows) {
          if (selector === `.usage-item[data-metric-id="${row.dataset.metricId}"]`) return row;
          if (selector === `.track-btn[data-metric-id="${button.dataset.metricId}"]`) return button;
        }
        return null;
      },
    });
    const storage = new Map([['pinnedMetric', JSON.stringify({ agent: 'work-default', metricId: rows[0].button.dataset.metricId })]]);
    dashboard.localStorage = {
      getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key),
    };
    Object.assign(dashboard, { window: {}, generateProgressFavicon() {} });
    vm.runInContext(monitorScript, dashboard);
    expect(dashboard.pinnedMetric.metricId).toBe(rows[0].button.dataset.metricId);
    for (const { button, id, percent } of [rows[1], rows[0]]) {
      dashboard.toggleTracking(button);
      await dashboard.performAutoRefresh();
      expect(rows.map(({ display }) => display.textContent)).toEqual([62, 31]);
      expect(JSON.parse(storage.get('pinnedMetric'))).toMatchObject({ metricId: button.dataset.metricId, agent: id, percent });
    }
    expect(dashboard.console.error).not.toHaveBeenCalled();
  });

  const day = 24 * 60 * 60;
  it.each([
    { label: 'Weekly', days: 7 },
    { label: 'Monthly', days: 31, cycleDurationSeconds: 31 * day },
    { label: 'Monthly', days: 30 },
  ])('refreshes the aliased Grok $label row for a $days-day cycle', async ({ label, days, cycleDurationSeconds }) => {
    const id = 'grok-work';
    const cycle = label.toLowerCase();
    const agent = tank.createAgent({ provider: 'grok', id, alias: 'Work Grok' });
    agent.usage = { [cycle]: { label, cycle, percentUsed: 42, resetsIn: '4d' } };
    tank.agents.set(id, agent);

    const html = formatUsage('grok', agent.usage, { agentId: id });
    const metricId = html.match(/data-metric-id="([^"]+)"/)[1];
    const percent = { textContent: html.match(/class="usage-percent">(\d+)</)[1] };
    expect(percent.textContent).toBe('42');
    const [, resetHtml] = html.trim().match(/^<div class="model-container">\s*<div class="usage-item.*?(<div class="reset-info-wrapper".*<\/div>)\s*<\/div>$/s);
    const resetWrapper = { outerHTML: resetHtml };
    expect(resetHtml).toContain('>4d</span>');
    expect(resetHtml).toContain('class="time-progress-fill"');
    const container = { querySelector: selector => selector === '.reset-info-wrapper' ? resetWrapper : null };
    const row = {
      dataset: {}, classList: fakeClassList(),
      closest: selector => selector === '.model-container' ? container : null,
      querySelector: selector => selector === '.usage-percent' ? percent : null,
    };
    const dashboard = loadDashboard(handler, [fakeCard(id)], [], {
      querySelector: selector => selector === `.usage-item[data-metric-id="${metricId}"]` ? row : null,
    });
    dashboard.pinnedMetric = { metricId, percent: 42 };

    const resetsAt = '2030-08-01T00:00:00Z';
    Object.assign(agent.usage[cycle], { percentUsed: 60, resetsIn: '2d', resetsAt, cycleDurationSeconds });
    await dashboard.performAutoRefresh();

    expect(dashboard.console.error).not.toHaveBeenCalled();
    expect(percent.textContent).toBe(60);
    expect(dashboard.trackedMetric).toMatchObject({ metricId: `grok:${id}:${cycle}`, percent: 60, resetsIn: '2d' });
    expect(resetWrapper.outerHTML).toContain('>2d</span>');
    expect(resetWrapper.outerHTML).toContain(`title="${resetsAt}"`);
    const barWidth = () => Number(resetWrapper.outerHTML.match(/class="time-progress-fill" style="width: ([\d.]+)%/)[1]);
    expect(barWidth()).toBeCloseTo(100 * (days - 2) / days);

    agent.usage[cycle].resetsIn = null;
    await dashboard.performAutoRefresh();
    expect(resetWrapper.outerHTML).toContain('class="reset-info-wrapper" style="display:none"');
    expect(resetWrapper.outerHTML).not.toContain('time-progress-fill');

    agent.usage[cycle].resetsIn = '1d';
    await dashboard.performAutoRefresh();
    expect(resetWrapper.outerHTML).toContain('class="reset-info-wrapper">');
    expect(resetWrapper.outerHTML).toContain('>1d</span>');
    expect(barWidth()).toBeCloseTo(100 * (days - 1) / days);
  });

  it('refreshes the next account after a serialized start-of-cycle warning', async () => {
    const id = 'grok-work';
    const agent = tank.createAgent({ provider: 'grok', id });
    agent.usage = { weekly: { label: 'Weekly', cycle: 'weekly', percentUsed: 20, resetsIn: '8d', resetsInSeconds: 8 * day } };
    attachPaceEvaluation('grok', agent.usage);
    expect(agent.usage.weekly.paceEval.paceRatio).toBe(Infinity);
    const initialHtml = formatUsage('grok', agent.usage);
    expect(initialHtml).toContain('>Fast pace</span>');
    expect(initialHtml).not.toMatch(/runs out in/i);
    tank.agents.set(id, agent);
    addClaudeAccount('following', 'Following', 85);

    const wrapper = {};
    const row = {
      dataset: {}, classList: fakeClassList(), querySelector: () => null,
      closest: () => ({ querySelector: () => wrapper }),
    };
    const following = fakeCard('following');
    const dashboard = loadDashboard(handler, [fakeCard(id), following], [], {
      querySelector: selector => selector === '.usage-item[data-metric-id="grok:grok-work:weekly"]' ? row : null,
    });
    await dashboard.performAutoRefresh();

    expect(dashboard.console.error).not.toHaveBeenCalled();
    expect(wrapper.outerHTML).toContain('>Fast pace</span>');
    expect(wrapper.outerHTML).not.toMatch(/runs out in/i);
    expect(wrapper.outerHTML).toContain('>8d<div');
    expect(following.classList.contains('ok')).toBe(true);
    expect(dashboard.trackedMetric).toMatchObject({ metricId: 'following-session', percent: 85 });
  });

  function openWeeklyGrokDashboard(percentUsed, permission = 'granted') {
    const id = 'grok-work';
    const agent = tank.createAgent({ provider: 'grok', id });
    agent.usage = { weekly: { label: 'Weekly', cycle: 'weekly', percentUsed, resetsIn: '4d' } };
    tank.agents.set(id, agent);
    const usage = {
      innerHTML: formatUsage('grok', agent.usage, { agentId: id }),
      querySelector(selector) {
        if (selector === '.trackable') return { dataset: { metricId: this.innerHTML.match(/data-metric-id="([^"]+)"/)[1] } };
        return null;
      },
    };
    const card = fakeCard(id);
    card.querySelector = selector => selector === '.usage' ? usage : null;
    const dashboard = loadDashboard(handler, [card]);
    const storage = new Map();
    const Notification = Object.assign(jest.fn(), { permission, requestPermission: jest.fn() });
    Object.assign(dashboard, {
      Notification, window: { Notification }, generateDefaultFavicon() {}, generateProgressFavicon() {},
      localStorage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key) },
    });
    vm.runInContext(monitorScript, dashboard);
    return { id, agent, dashboard, storage, usage, Notification };
  }

  it('alerts once when permission is granted during the same above-threshold Grok window', async () => {
    const { agent, dashboard, Notification } = openWeeklyGrokDashboard(95, 'default');
    agent.usage.weekly.resetsAt = '2027-01-08T00:00:00.000Z';
    await dashboard.performAutoRefresh();
    expect(Notification.requestPermission).toHaveBeenCalledTimes(1);
    expect(Notification).not.toHaveBeenCalled();

    Notification.permission = 'granted';
    await dashboard.performAutoRefresh();
    await dashboard.performAutoRefresh();
    expect(Notification).toHaveBeenCalledTimes(1);
    expect(Notification.mock.calls[0][1].body).toContain('Weekly is at 95%');
  });

  it('retries a Grok alert when the browser fails to create the notification', async () => {
    const { dashboard, Notification } = openWeeklyGrokDashboard(95);
    dashboard.renderHistoryCharts = jest.fn();
    Notification.mockImplementationOnce(() => { throw new Error('Notification unavailable'); });
    await dashboard.performAutoRefresh();
    expect(dashboard.renderHistoryCharts).toHaveBeenCalledTimes(1);
    expect(Notification).toHaveBeenCalledTimes(1);

    await dashboard.performAutoRefresh();
    await dashboard.performAutoRefresh();
    expect(Notification).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['grok:grok-work:weekly', true],
    ['grok-work-weekly', false],
  ])('finishes startup with saved pin %s when notification creation fails', (savedId, restored) => {
    const { id, dashboard, storage, Notification } = openWeeklyGrokDashboard(95);
    const metricId = `grok:${id}:weekly`;
    const button = { dataset: { agent: id, metricId, percent: '95', label: 'Weekly' }, classList: fakeClassList() };
    dashboard.document.querySelectorAll = selector => selector === '.track-btn' ? [button] : [];
    dashboard.document.querySelector = selector => selector === `.track-btn[data-metric-id="${metricId}"]` ? button : null;
    storage.set('pinnedMetric', JSON.stringify({ agent: id, metricId: savedId, label: 'Weekly' }));
    Notification.mockImplementationOnce(() => { throw new Error('Notification unavailable'); });

    vm.runInContext(monitorScript, dashboard);
    expect(dashboard.trackedMetric).toMatchObject({ metricId, percent: 95 });
    expect(storage.has('pinnedMetric')).toBe(restored);
    expect(Notification).toHaveBeenCalledTimes(1);
    expect(storage.has('notificationWindow:' + id)).toBe(false);
    dashboard.checkAndNotify();
    expect(Notification).toHaveBeenCalledTimes(2);
  });

  it('alerts once for each automatically tracked Grok window', async () => {
    tank.agents.clear();
    const { agent, dashboard, Notification } = openWeeklyGrokDashboard(95);
    await dashboard.performAutoRefresh();
    expect(Notification).toHaveBeenCalledTimes(1);
    expect(Notification.mock.calls[0][1].body).toContain('Weekly is at 95%');

    agent.usage = { monthly: { label: 'Monthly', cycle: 'monthly', percentUsed: 20 } };
    await dashboard.performAutoRefresh();
    expect(dashboard.trackedMetric).toMatchObject({ metricId: 'grok:grok-work:monthly', percent: 20 });
    expect(Notification).toHaveBeenCalledTimes(1);

    agent.usage.monthly.percentUsed = 90;
    await dashboard.performAutoRefresh();
    await dashboard.performAutoRefresh();
    expect(Notification).toHaveBeenCalledTimes(2);
    expect(Notification.mock.calls[1][1].body).toContain('Monthly is at 90%');
    expect(dashboard.console.error).not.toHaveBeenCalled();
  });

  it.each([
    ['weekly', false, false], ['monthly', true, false],
    ['weekly', true, true], ['monthly', false, true],
  ])('alerts once after %s renewal (pinned=%s, reload at renewal=%s)', async (cycle, pinned, reload) => {
    tank.agents.clear();
    const { id, agent, dashboard, Notification } = openWeeklyGrokDashboard(5);
    const period = { label: cycle, cycle, percentUsed: 5, resetsAt: '2027-01-01T00:00:00.000Z' };
    agent.usage = { [cycle]: period };

    function loadPage() {
      const html = formatUsage('grok', agent.usage, { agentId: id });
      const markup = html.match(/<button class="track-btn"[^>]+>/)[0];
      const data = name => markup.match(new RegExp('data-' + name + '="([^"]*)"'))?.[1];
      const button = {
        dataset: { agent: id, metricId: data('metric-id'), percent: data('percent'), resetsAt: data('resets-at') },
        classList: fakeClassList(), closest: () => null,
      };
      const page = loadDashboard(handler, [], [], {
        querySelectorAll: selector => selector === '.track-btn' ? [button] : [],
        querySelector: selector => selector === `.track-btn[data-metric-id="${button.dataset.metricId}"]` ? button : null,
      });
      Object.assign(page, { Notification, window: { Notification }, localStorage: dashboard.localStorage, generateProgressFavicon() {} });
      vm.runInContext(monitorScript, page);
      return { page, button };
    }

    const initial = loadPage();
    if (pinned) initial.page.toggleTracking(initial.button);
    period.percentUsed = 95;
    await initial.page.performAutoRefresh();
    expect(Notification).toHaveBeenCalledTimes(1);

    let { page } = loadPage();
    expect(Notification).toHaveBeenCalledTimes(1);
    const firstDeadline = period.resetsAt;
    period.resetsAt = null;
    await page.performAutoRefresh();
    period.resetsAt = firstDeadline;
    await page.performAutoRefresh();
    expect(Notification).toHaveBeenCalledTimes(1);

    period.resetsAt = cycle === 'weekly' ? '2027-01-08T00:00:00.000Z' : '2027-02-01T00:00:00.000Z';
    if (reload) {
      page = loadPage().page;
      expect(Notification).toHaveBeenCalledTimes(2);
    } else {
      period.percentUsed = 5;
      await page.performAutoRefresh();
      expect(Notification).toHaveBeenCalledTimes(1);
      period.percentUsed = 90;
    }
    await page.performAutoRefresh();
    expect(Boolean(page.pinnedMetric)).toBe(pinned);
    expect(Notification).toHaveBeenCalledTimes(2);
    await loadPage().page.performAutoRefresh();
    expect(Notification).toHaveBeenCalledTimes(2);
    expect(page.console.error).not.toHaveBeenCalled();
  });

  it('preserves the alert for another automatically tracked account when a Grok window changes', async () => {
    addClaudeAccount('other', 'Other', 97);
    const { agent, dashboard, storage, Notification } = openWeeklyGrokDashboard(95);
    await dashboard.performAutoRefresh();
    expect(dashboard.trackedMetric.metricId).toBe('other-session');
    expect(Notification).toHaveBeenCalledTimes(1);

    agent.usage = { monthly: { label: 'Monthly', cycle: 'monthly', percentUsed: 20 } };
    await dashboard.performAutoRefresh();
    expect(dashboard.trackedMetric.metricId).toBe('other-session');
    expect(storage.get('notificationSent')).toBe('true');
    expect(Notification).toHaveBeenCalledTimes(1);
    expect(dashboard.console.error).not.toHaveBeenCalled();
  });

  it('replaces a pinned weekly Grok row with the monthly window on the loaded dashboard', async () => {
    const { id, agent, dashboard, storage, usage } = openWeeklyGrokDashboard(42);
    dashboard.pinnedMetric = { metricId: `grok:${id}:weekly`, agent: id, label: 'Weekly' };
    await dashboard.performAutoRefresh();
    expect(JSON.parse(storage.get('pinnedMetric')).percent).toBe(42);

    // Hold a weekly response while a newer refresh applies the monthly sample.
    const weeklyUsage = agent.usage;
    const weekly = await fetchFromHandler(handler, '/status');
    let releaseWeekly;
    const slowBody = new Promise(resolve => { releaseWeekly = resolve; });
    const fetch = dashboard.fetch;
    dashboard.fetch = async () => ({ ok: true, json: () => slowBody });
    const slowPoll = dashboard.performAutoRefresh();
    dashboard.fetch = fetch;

    agent.usage = { monthly: { label: 'Monthly', cycle: 'monthly', percentUsed: 78, resetsIn: '12d' } };
    await dashboard.performAutoRefresh();
    expect(usage.innerHTML).toBe(formatUsage('grok', agent.usage, { agentId: id }));
    expect(usage.innerHTML).not.toContain(`grok:${id}:weekly`);
    expect(storage.has('pinnedMetric')).toBe(false);
    expect(dashboard.pinnedMetric).toBeNull();
    expect(dashboard.trackedMetric).toMatchObject({ metricId: `grok:${id}:monthly`, percent: 78, resetsIn: '12d' });

    dashboard.pinnedMetric = dashboard.trackedMetric;
    releaseWeekly(await weekly.json());
    await slowPoll;
    expect(dashboard.pinnedMetric.metricId).toBe(`grok:${id}:monthly`);
    expect(usage.innerHTML).toContain('data-metric-id="grok:grok-work:monthly"');

    dashboard.pinnedMetric = { metricId: 'work-session', agent: 'work', label: 'Session' };
    agent.usage = weeklyUsage;
    await dashboard.performAutoRefresh();
    expect(usage.innerHTML).toBe(formatUsage('grok', weeklyUsage, { agentId: id }));
    expect(dashboard.trackedMetric).toMatchObject({ metricId: 'work-session', percent: 64 });
    expect(JSON.parse(storage.get('pinnedMetric')).metricId).toBe('work-session');
    expect(dashboard.console.error).not.toHaveBeenCalled();
  });

  it('applies each account\'s state to its own agent card', async () => {
    const work = fakeCard('work');
    const personal = fakeCard('personal');
    const dashboard = loadDashboard(handler, [work, personal]);

    await dashboard.performAutoRefresh();

    expect(work.classList.values()).toEqual(['ok']);
    expect(personal.classList.values()).toEqual(['error']);
  });

  it('tracks the highest metric across accounts by configured id', async () => {
    const dashboard = loadDashboard(handler, []);

    await dashboard.performAutoRefresh();

    expect(dashboard.trackedMetric).toMatchObject({ metricId: 'work-session', agent: 'work', percent: 64 });
  });

  describe('context window and credits rows', () => {
    function addCodexAccount(id, usage) {
      const agent = tank.createAgent({ provider: 'codex', id, alias: id });
      agent.usage = usage;
      agent.lastUpdated = new Date().toISOString();
      tank.agents.set(id, agent);
      return agent;
    }

    function fakeExtras(agentId) {
      return { dataset: { agentId }, innerHTML: '', style: { display: 'none' } };
    }

    it('fills in a Codex card\'s rows after an XHR refresh', async () => {
      addCodexAccount('codex', {
        fiveHour: null,
        weekly: { percentUsed: 81, percentLeft: 19, resetsIn: '4d 2h' },
        model: 'GPT-6-Astra',
        contextWindow: { percentLeft: 25, usedTokens: 198000, totalTokens: 258000 },
        credits: { remaining: 48405, unit: 'credits' },
      });
      const extras = fakeExtras('codex');
      const dashboard = loadDashboard(handler, [], [extras]);

      await dashboard.performAutoRefresh();

      expect(extras.style.display).toBe('');
      expect(extras.innerHTML).toContain('Context window');
      expect(extras.innerHTML).toContain('198K / 258K');
      expect(extras.innerHTML).toContain('48,405 credits');
    });

    it('redraws the rows with new values and hides them once they disappear', async () => {
      const agent = addCodexAccount('codex', {
        weekly: { percentUsed: 10 },
        contextWindow: { usedTokens: 10000, totalTokens: 258000 },
        credits: { remaining: 100 },
      });
      const extras = fakeExtras('codex');
      const dashboard = loadDashboard(handler, [], [extras]);

      await dashboard.performAutoRefresh();
      expect(extras.innerHTML).toContain('10K / 258K');
      expect(extras.innerHTML).toContain('100 credits');

      agent.usage = { weekly: { percentUsed: 12 }, contextWindow: { usedTokens: 50000, totalTokens: 258000 }, credits: { remaining: 90 } };
      await dashboard.performAutoRefresh();
      expect(extras.innerHTML).toContain('50K / 258K');
      expect(extras.innerHTML).toContain('90 credits');

      agent.usage = { weekly: { percentUsed: 12 } };
      await dashboard.performAutoRefresh();
      expect(extras.innerHTML).toBe('');
      expect(extras.style.display).toBe('none');
    });

    it('leaves a Claude card without a known model hidden', async () => {
      const extras = fakeExtras('work');
      const dashboard = loadDashboard(handler, [], [extras]);

      await dashboard.performAutoRefresh();

      expect(extras.innerHTML).toBe('');
      expect(extras.style.display).toBe('none');
    });
  });
});
