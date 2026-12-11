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

  test('throws when PTY fallback returns no usage windows', async () => {
    const agent = new ClaudeAgent({ useApi: false });
    const baseProto = Object.getPrototypeOf(ClaudeAgent.prototype);
    jest.spyOn(baseProto, 'runCommand').mockResolvedValue('Rate limited. Please try again later.');

    await expect(agent.runCommand()).rejects.toThrow('Claude returned no usage data');
  });
});
