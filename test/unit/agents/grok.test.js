const fs = require('node:fs/promises');
const http = require('node:http');
const { once } = require('node:events');
const os = require('node:os');
const path = require('node:path');
const { GrokAgent } = require('../../../src/agents/grok');
const { normalizeAgentStatus } = require('../../../src/usage-normalizer');
const { extractUsageMetrics } = require('../../../src/snapshot-metrics');
const { formatUsage } = require('../../../src/usage-formatters');
const { attachPaceEvaluation } = require('../../../src/pace-attachment');

const nativeFetch = global.fetch;
const scope = 'https://auth.x.ai::b1a00492-073a-47ea-816f-4c329264a828';
const other = 'https://auth.x.ai::other';
const legacy = 'https://accounts.x.ai/sign-in';
const entry = { key: 'private-access', refresh_token: 'private-refresh', user_id: 'user' };
const end = new Date(Date.now() + 86400000).toISOString();
let agent;
let request;

function writeAuth(auth) {
  return fs.writeFile(agent.authPath, JSON.stringify(auth));
}

function respond(config) {
  request.mockResolvedValue({ ok: true, json: async () => ({ config, subscription_tier: 'SuperGrok Heavy' }) });
}

beforeEach(async () => {
  agent = new GrokAgent({ configPath: await fs.mkdtemp(path.join(os.tmpdir(), 'grok-test-')) });
  request = jest.spyOn(global, 'fetch');
  await writeAuth({ [other]: { ...entry, key: 'alternate' }, [scope]: entry });
});

afterEach(async () => {
  jest.restoreAllMocks();
  await fs.rm(agent.configPath, { recursive: true, force: true });
});

test.each([
  ['weekly', 'Weekly', 42.5, { creditUsagePercent: 42.5, currentPeriod: { type: 'USAGE_PERIOD_TYPE_WEEKLY', end }, used: { val: 0 }, monthlyLimit: { val: 100 } }],
  ['monthly', 'Monthly', 100, { creditUsagePercent: 105, currentPeriod: { type: 'USAGE_PERIOD_TYPE_MONTHLY', end } }],
  ['monthly', 'Monthly', 33.33, { used: { val: 1 }, monthlyLimit: { val: 3 }, billingPeriodEnd: end }],
])('collects and displays %s usage (%s, %s%%)', async (cycle, label, percentUsed, config) => {
  respond(config);
  await agent.refresh();
  expect(agent.error).toBeNull();
  expect(request).toHaveBeenCalledWith('https://cli-chat-proxy.grok.com/v1/billing?format=credits', expect.objectContaining({
    method: 'GET',
    headers: {
      Authorization: 'Bearer private-access', 'X-XAI-Token-Auth': 'xai-grok-cli', 'x-userid': 'user',
      'x-grok-client-version': '1.0.92', 'x-grok-client-mode': 'cli', Accept: 'application/json',
    },
  }));
  attachPaceEvaluation('grok', agent.usage);
  expect(normalizeAgentStatus(agent)).toMatchObject({
    plan: 'supergrok heavy', windows: [{ type: cycle, label, used_percent: percentUsed, resets_at: end, pace: expect.any(Object) }],
  });
  expect(extractUsageMetrics('grok', agent.usage)).toMatchObject([{ key: cycle, cycle, label, percentUsed }]);
  expect(formatUsage('grok', agent.usage)).toContain(`data-percent="${percentUsed}"`);
  expect(JSON.stringify(agent.usage)).not.toMatch(/private-/);
});

test('keeps weekly usage without a reset or pace when only the monthly deadline is available', async () => {
  respond({
    currentPeriod: { type: 'USAGE_PERIOD_TYPE_WEEKLY' },
    creditUsagePercent: 42.5,
    billingPeriodEnd: new Date(Date.now() + 20 * 86400000).toISOString(),
  });
  await agent.refresh();
  attachPaceEvaluation('grok', agent.usage);
  expect(agent.usage.weekly).toMatchObject({
    percentUsed: 42.5, resetsAt: null, resetsIn: null, resetsInSeconds: null,
  });
  expect(agent.usage.weekly).not.toHaveProperty('paceEval');
});

test('preserves cached weekly usage when only a monthly limit is available', async () => {
  const currentPeriod = { type: 'USAGE_PERIOD_TYPE_WEEKLY', end };
  respond({ currentPeriod, creditUsagePercent: 42 });
  await agent.refresh();
  const cached = agent.usage;
  expect(cached.weekly.percentUsed).toBe(42);

  respond({ currentPeriod, used: { val: 25 }, monthlyLimit: { val: 100 } });
  await agent.refresh();
  expect(agent.error).toBe('Missing Grok billing usage percentage.');
  expect(agent.usage).toBe(cached);
});

test.each([other, legacy])('finds valid credentials in %s', async fallback => {
  await writeAuth({ [scope]: { key: ' ' }, [fallback]: entry });
  respond({ creditUsagePercent: 0, currentPeriod: { type: 'USAGE_PERIOD_TYPE_MONTHLY' } });
  await agent.refresh();
  expect(agent.usage.monthly).toMatchObject({ percentUsed: 0, resetsAt: null });
});

test('reports a missing auth file', async () => {
  await fs.unlink(agent.authPath);
  await expect(agent.runCommand()).rejects.toThrow(/missing.*auth.json.*grok login/i);
  expect(request).not.toHaveBeenCalled();
});

test('reports empty OAuth credentials', async () => {
  await writeAuth({ [scope]: { ...entry, user_id: '' } });
  await expect(agent.runCommand()).rejects.toThrow('Missing Grok OAuth credentials. Run grok login.');
  expect(request).not.toHaveBeenCalled();
});

test.each([401, 403, 503])('reports HTTP %i without exposing secrets', async status => {
  request.mockResolvedValue({ ok: false, status, statusText: entry.key, text: async () => entry.refresh_token });
  await agent.refresh();
  expect(agent.error).toContain(`HTTP ${status}`);
  if (status < 500) expect(agent.error).toContain('grok login');
  expect(agent.error).not.toMatch(/private-/);
});

test('reports HTTP 302 without requesting the redirect destination', async () => {
  const paths = [];
  const server = http.createServer((req, res) => {
    paths.push(req.url);
    if (req.url === '/billing') res.writeHead(302, { Location: '/destination' });
    res.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const billingUrl = `http://127.0.0.1:${server.address().port}/billing`;
    request.mockImplementation((_url, options) => nativeFetch(billingUrl, options));
    await agent.refresh();
    expect(agent.error).toBe('Grok billing request failed (HTTP 302).');
    expect(paths).toEqual(['/billing']);
  } finally {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  }
});

test('sanitizes network errors', async () => {
  request.mockRejectedValue(new Error(entry.key));
  await expect(agent.runCommand()).rejects.toThrow('Grok billing network request failed.');
});

test('uses the actual calendar month for pace evaluation', async () => {
  const duration = 31 * 86400;
  const start = new Date(Date.parse(end) - duration * 1000).toISOString();
  respond({ creditUsagePercent: 50, currentPeriod: { type: 'USAGE_PERIOD_TYPE_MONTHLY', start, end } });
  await agent.refresh();
  expect(agent.usage.monthly.cycleDurationSeconds).toBe(duration);
  attachPaceEvaluation('grok', agent.usage);
  expect(agent.usage.monthly.paceEval.expectedPercent).toBeCloseTo(100 * 30 / 31, 1);
});

test('preserves cached usage after an unreadable billing response', async () => {
  respond({ creditUsagePercent: 0, currentPeriod: { type: 'USAGE_PERIOD_TYPE_WEEKLY' } });
  await agent.refresh();
  const cached = agent.usage;
  request.mockResolvedValue({ ok: true, json: async () => { throw new Error(entry.key); } });
  await agent.refresh();
  expect(agent.error).toBe('Cannot read Grok billing response.');
  expect(agent.usage).toBe(cached);
});

test('reads unified Grok CLI usage via grok usage --json for cursor::session', async () => {
  const execCli = jest.fn().mockResolvedValue(JSON.stringify({
    status: 'ok',
    plan: 'Ultra',
    period: 'weekly',
    usedPercent: 12.345,
    resetsAt: end,
  }));
  const cliAgent = new GrokAgent({ configPath: agent.configPath, execCli });
  await writeAuth({
    [scope]: { ...entry, expires_at: '2020-01-01T00:00:00Z' },
    'cursor::session': { key: 'private-cursor-token', expires_at: end },
  });
  await cliAgent.refresh();
  expect(cliAgent.error).toBeNull();
  expect(request).not.toHaveBeenCalled();
  expect(execCli).toHaveBeenCalledWith(cliAgent.authPath, cliAgent.getTimeout());
  expect(cliAgent.usage.weekly).toMatchObject({ cycle: 'weekly', label: 'Weekly', percentUsed: 12.35, resetsAt: end });
  expect(cliAgent.metadata).toEqual({ plan: 'Ultra' });
});

test('falls back to grok usage --json when xAI billing returns 401 and cursor::session exists', async () => {
  const execCli = jest.fn().mockResolvedValue(JSON.stringify({
    status: 'ok',
    plan: 'Ultra',
    period: 'monthly',
    usedPercent: 45,
    resetsAt: end,
  }));
  const cliAgent = new GrokAgent({ configPath: agent.configPath, execCli });
  await writeAuth({
    [scope]: entry,
    'cursor::session': { key: 'private-cursor-token' },
  });
  request.mockResolvedValue({ ok: false, status: 401 });
  await cliAgent.refresh();
  expect(cliAgent.error).toBeNull();
  expect(cliAgent.usage.monthly).toMatchObject({ cycle: 'monthly', label: 'Monthly', percentUsed: 45 });
});
