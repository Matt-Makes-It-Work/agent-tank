jest.mock('node-pty', () => ({ spawn: jest.fn() }));

const { ClaudeAgent } = require('../../../src/agents/claude');

describe('ClaudeAgent HTTP 429 and empty PTY handling', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('throws with retry-after on HTTP 429 without falling back to PTY', async () => {
    const agent = new ClaudeAgent({ useApi: true });
    jest.spyOn(agent, '_getAuthToken').mockResolvedValue('test-oauth-token');
    jest.spyOn(agent, '_fetchUsageApi').mockResolvedValue({
      statusCode: 429,
      body: '{"error":{"type":"rate_limit_error"}}',
      retryAfter: '1800',
    });
    const spawnSpy = jest.spyOn(agent, 'spawnProcess').mockImplementation(async () => {
      throw new Error('PTY fallback should not run after HTTP 429');
    });

    await expect(agent.runCommand()).rejects.toThrow(
      'Claude usage API rate limited (HTTP 429, retry after 1800s)',
    );
    expect(spawnSpy).not.toHaveBeenCalled();
  });

  function mockPty(output, useApi = false) {
    const agent = new ClaudeAgent({ useApi });
    jest.spyOn(agent, 'fetchMetadata').mockResolvedValue(null);
    jest.spyOn(agent, 'spawnProcess').mockResolvedValue();
    jest.spyOn(agent, 'sendCommandAndWait').mockResolvedValue(output);
    if (useApi) {
      jest.spyOn(agent, '_getAuthToken').mockResolvedValue('test-token');
      jest.spyOn(agent, '_fetchUsageApi').mockResolvedValue({ statusCode: 503 });
    }
    return agent;
  }

  test('throws only for unrecognized empty PTY output', async () => {
    const agent = mockPty('Usage dialog unavailable');
    await expect(agent.runCommand()).rejects.toThrow('Claude returned no usage data');
    await agent.refresh();
    expect(agent.error).toBe('Claude returned no usage data');
    expect(agent.usage).toBeNull();
  });

  test.each([
    ['\x1b[31mRate limited.\x1b[0m Please try again later.', 'Rate limited', false],
    ['rate_limit_error', 'Rate limited', true],
    ['Failed to load usage data', 'Session error: Failed to load usage', false],
    ['Session expired', 'Session error: Session expired', true],
  ])('preserves refresh classification and cache timestamps for %s', async (output, error, useApi) => {
    const agent = mockPty(output, useApi);
    expect(agent.hasCompleteOutput(output)).toBe(true);
    await agent.refresh();
    expect(agent.error).toBe(error);
    expect(agent.usage).toBeNull();
    expect(agent.lastUpdated).not.toBeNull();
    expect(agent.usageUpdatedAt).toBeNull();

    const usage = { session: { percent: 42 } };
    const previous = '2024-01-01T00:00:00.000Z';
    agent.usage = usage;
    agent.lastUpdated = agent.usageUpdatedAt = previous;
    await agent.refresh();
    expect(agent.error).toBe(error.split(':')[0] + ' — using cached data');
    expect(agent.usage).toBe(usage);
    expect(Date.parse(agent.lastUpdated)).toBeGreaterThan(Date.parse(previous));
    expect(agent.usageUpdatedAt).toBe(previous);
    expect(agent.isRefreshing).toBe(false);
  });

  test('keeps fresh partial data even when another window is rate limited', async () => {
    const agent = mockPty('Current session\n25% used\nCurrent week (all models)\nRate limited');
    await agent.refresh();
    expect(agent.usage.session.percent).toBe(25);
    expect(agent.error).toBeNull();
  });

  test('extra usage alone is data', async () => {
    const agent = mockPty('Extra usage\n$1 / $10 spent');
    await agent.refresh();
    expect(agent.usage.extraUsage.spent).toBe(1);
    expect(agent.error).toBeNull();
  });

  test.each([['90', ', retry after 90s'], [undefined, ''], ['Wed, 21 Oct 2015 07:28:00 GMT', '']])(
    'reports HTTP 429 after a 401 retry without PTY (Retry-After: %s)', async (retryAfter, detail) => {
      const agent = mockPty('must not fall back', true);
      agent._fetchUsageApi.mockResolvedValueOnce({ statusCode: 401 }).mockResolvedValueOnce({ statusCode: 429, retryAfter });
      jest.spyOn(agent, '_refreshAndGetToken').mockResolvedValue('new-test-token');
      await agent.refresh();
      expect(agent.error).toBe('Claude usage API rate limited (HTTP 429' + detail + ')');
      expect(agent._fetchUsageApi).toHaveBeenCalledTimes(2);
      expect(agent.spawnProcess).not.toHaveBeenCalled();
    },
  );

  test('falls back to /v1/messages unified rate-limit headers on 403 oauth_scope_insufficient', async () => {
    const agent = new ClaudeAgent({ useApi: true });
    jest.spyOn(agent, 'fetchMetadata').mockResolvedValue(null);
    jest.spyOn(agent, '_getAuthToken').mockResolvedValue('setup-token');
    jest.spyOn(agent, '_fetchUsageApi').mockResolvedValue({
      statusCode: 403,
      body: JSON.stringify({
        type: 'error',
        error: {
          type: 'permission_error',
          message: 'OAuth token does not meet scope requirement user:profile',
          details: { error_code: 'oauth_scope_insufficient' },
        },
      }),
    });
    jest.spyOn(agent, '_fetchUsageFromMessagesHeaders').mockResolvedValue({
      statusCode: 200,
      headers: {
        'anthropic-ratelimit-unified-5h-utilization': '0.12',
        'anthropic-ratelimit-unified-5h-reset': '1798581600',
        'anthropic-ratelimit-unified-7d-utilization': '0.03',
        'anthropic-ratelimit-unified-7d-reset': '1798786800',
      },
      body: '{}',
    });
    const spawnSpy = jest.spyOn(agent, 'spawnProcess').mockImplementation(async () => {
      throw new Error('PTY fallback should not run when messages headers succeed');
    });

    await agent.refresh();

    expect(agent.error).toBeNull();
    expect(agent.usage.session.percent).toBe(12);
    expect(agent.usage.session.resetsAt).toBe(new Date(1798581600 * 1000).toISOString());
    expect(agent.usage.weeklyAll.percent).toBe(3);
    expect(agent.usage.weeklyAll.resetsAt).toBe(new Date(1798786800 * 1000).toISOString());
    expect(spawnSpy).not.toHaveBeenCalled();
  });

  test('throws HTTP 429 without PTY even when messages header fallback includes utilization headers', async () => {
    const agent = new ClaudeAgent({ useApi: true });
    jest.spyOn(agent, 'fetchMetadata').mockResolvedValue(null);
    jest.spyOn(agent, '_getAuthToken').mockResolvedValue('setup-token');
    jest.spyOn(agent, '_fetchUsageApi').mockResolvedValue({
      statusCode: 403,
      body: '{"error":{"details":{"error_code":"oauth_scope_insufficient"}}}',
    });
    jest.spyOn(agent, '_fetchUsageFromMessagesHeaders').mockResolvedValue({
      statusCode: 429,
      headers: {
        'anthropic-ratelimit-unified-5h-utilization': '1',
        'anthropic-ratelimit-unified-5h-reset': '1798581600',
      },
      body: '{}',
      retryAfter: '120',
    });
    const spawnSpy = jest.spyOn(agent, 'spawnProcess');

    await agent.refresh();

    expect(agent.error).toBe('Claude usage API rate limited (HTTP 429, retry after 120s)');
    expect(spawnSpy).not.toHaveBeenCalled();
  });

  test('does not invoke /v1/messages probe on unrelated 403 error mentioning user:profile', async () => {
    const agent = new ClaudeAgent({ useApi: true });
    jest.spyOn(agent, 'fetchMetadata').mockResolvedValue(null);
    jest.spyOn(agent, '_getAuthToken').mockResolvedValue('setup-token');
    jest.spyOn(agent, '_fetchUsageApi').mockResolvedValue({
      statusCode: 403,
      body: JSON.stringify({
        error: {
          code: 'access_denied',
          message: 'Access denied despite user:profile grant',
        },
      }),
    });
    const probeSpy = jest.spyOn(agent, '_fetchUsageFromMessagesHeaders');
    jest.spyOn(agent, 'spawnProcess').mockRejectedValue(new Error('PTY unavailable'));

    await agent.refresh();

    expect(probeSpy).not.toHaveBeenCalled();
  });

  test('sends expected User-Agent headers and minimal Haiku probe contract', async () => {
    const https = require('node:https');
    const { EventEmitter } = require('node:events');
    const requests = [];

    jest.spyOn(https, 'request').mockImplementation((url, options, cb) => {
      const req = new EventEmitter();
      let reqBody = '';
      req.write = (chunk) => { reqBody += chunk; };
      req.end = (chunk) => {
        if (chunk) reqBody += chunk;
        requests.push({ url, options, body: reqBody });
        const res = new EventEmitter();
        res.resume = jest.fn();
        res.statusCode = url.includes('/api/oauth/usage') ? 403 : 200;
        res.headers = url.includes('/api/oauth/usage')
          ? {}
          : { 'anthropic-ratelimit-unified-5h-utilization': '0.05', 'anthropic-ratelimit-unified-5h-reset': '1798581600' };
        cb(res);
        res.emit('data', JSON.stringify({
          error: { details: { error_code: 'oauth_scope_insufficient' } },
        }));
        res.emit('end');
      };
      req.destroy = () => {};
      return req;
    });

    const agent = new ClaudeAgent({ useApi: true });
    jest.spyOn(agent, '_getAuthToken').mockResolvedValue('setup-token');
    const result = await agent._runWithApi(5000);

    expect(requests).toHaveLength(2);
    expect(requests[0].url).toBe('https://api.anthropic.com/api/oauth/usage');
    expect(requests[0].options.method).toBe('GET');
    expect(requests[0].options.headers['User-Agent']).toBe('claude-code/2.1.0');
    expect(requests[1].url).toBe('https://api.anthropic.com/v1/messages');
    expect(requests[1].options.method).toBe('POST');
    expect(requests[1].options.headers['User-Agent']).toBe('claude-cli/2.1.0 (external, cli)');
    expect(JSON.parse(requests[1].body)).toEqual({
      model: 'claude-haiku-4-5-20251001',
      max_tokens: 1,
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(result.five_hour.utilization).toBe(5);
  });

  test('propagates 429 from /v1/messages headers even if response body never ends', async () => {
    const https = require('node:https');
    const { EventEmitter } = require('node:events');

    jest.spyOn(https, 'request').mockImplementation((url, options, cb) => {
      const req = new EventEmitter();
      req.end = () => {
        const res = new EventEmitter();
        res.resume = jest.fn();
        if (url.includes('/api/oauth/usage')) {
          res.statusCode = 403;
          res.headers = {};
          cb(res);
          res.emit('data', JSON.stringify({ error: { details: { error_code: 'oauth_scope_insufficient' } } }));
          res.emit('end');
        } else {
          res.statusCode = 429;
          res.headers = { 'retry-after': '90' };
          cb(res);
          // Intentionally never emit 'end' on the 429 response
        }
      };
      req.destroy = () => {};
      return req;
    });

    const agent = new ClaudeAgent({ useApi: true });
    jest.spyOn(agent, 'fetchMetadata').mockResolvedValue(null);
    jest.spyOn(agent, '_getAuthToken').mockResolvedValue('setup-token');
    const spawnSpy = jest.spyOn(agent, 'spawnProcess');

    await agent.refresh();

    expect(agent.error).toBe('Claude usage API rate limited (HTTP 429, retry after 90s)');
    expect(spawnSpy).not.toHaveBeenCalled();
  });
});
