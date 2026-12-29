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

  test('throws HTTP 429 without PTY when messages header fallback is rate limited without headers', async () => {
    const agent = new ClaudeAgent({ useApi: true });
    jest.spyOn(agent, 'fetchMetadata').mockResolvedValue(null);
    jest.spyOn(agent, '_getAuthToken').mockResolvedValue('setup-token');
    jest.spyOn(agent, '_fetchUsageApi').mockResolvedValue({
      statusCode: 403,
      body: '{"error":{"details":{"error_code":"oauth_scope_insufficient"}}}',
    });
    jest.spyOn(agent, '_fetchUsageFromMessagesHeaders').mockResolvedValue({
      statusCode: 429,
      headers: {},
      body: '{}',
      retryAfter: '120',
    });
    const spawnSpy = jest.spyOn(agent, 'spawnProcess');

    await agent.refresh();

    expect(agent.error).toBe('Claude usage API rate limited (HTTP 429, retry after 120s)');
    expect(spawnSpy).not.toHaveBeenCalled();
  });
});
