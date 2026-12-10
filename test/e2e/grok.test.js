const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const request = require('supertest');
const { AgentTank } = require('../../src/index');
const { createRequestHandler } = require('../../src/server');

it('serves the configured Grok account and its billing window after startup', async () => {
  const configPath = await fs.mkdtemp(path.join(os.tmpdir(), 'grok-e2e-'));
  const tank = new AgentTank({
    agents: [{ provider: 'grok', id: 'work', alias: 'Work Grok', configPath }],
    skipServer: true, historyEnabled: false,
  });
  try {
    await fs.writeFile(path.join(configPath, 'auth.json'), JSON.stringify({
      'https://accounts.x.ai/sign-in': { key: 'fixture-token', user_id: 'fixture-user' },
    }));
    const end = '2030-05-08T00:00:00.000Z';
    jest.spyOn(global, 'fetch').mockImplementation(async (url, options) => {
      expect(url).toBe('https://cli-chat-proxy.grok.com/v1/billing?format=credits');
      expect(options.headers.Authorization).toBe('Bearer fixture-token');
      return Response.json({ config: {
        currentPeriod: { type: 'USAGE_PERIOD_TYPE_WEEKLY', end }, creditUsagePercent: 42,
      } });
    });

    await tank.start();
    const { body } = await request(createRequestHandler(tank)).get('/status').expect(200);
    expect(body.providers).toMatchObject([{
      id: 'work', windows: [{ type: 'weekly', label: 'Weekly', resets_at: end, used_percent: 42 }],
    }]);
  } finally {
    tank.stop();
    jest.restoreAllMocks();
    await fs.rm(configPath, { recursive: true, force: true });
  }
});
