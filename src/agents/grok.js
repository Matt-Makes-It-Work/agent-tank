const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { BaseAgent } = require('./base.js');
const { parseResetTimestamp } = require('./api-response-parser.js');

const PREFIX = 'https://auth.x.ai::';
const DEFAULT_SCOPE = PREFIX + 'b1a00492-073a-47ea-816f-4c329264a828';
const LEGACY_SCOPE = 'https://accounts.x.ai/sign-in';
const BILLING_URL = 'https://cli-chat-proxy.grok.com/v1/billing?format=credits';

function validEntry(entry) {
  return typeof entry?.key === 'string' && entry.key.trim() &&
    typeof entry.user_id === 'string' && entry.user_id.trim();
}

async function readCredentials(authPath) {
  let auth;
  try {
    auth = JSON.parse(await fs.readFile(authPath, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') throw new Error('Missing Grok auth.json. Run grok login.');
    throw new Error('Cannot read Grok auth.json. Run grok login.');
  }
  const scopes = Object.keys(auth || {}).filter(scope => scope.startsWith(PREFIX));
  for (const scope of [DEFAULT_SCOPE, ...scopes, LEGACY_SCOPE]) {
    if (validEntry(auth?.[scope])) return auth[scope];
  }
  throw new Error('Missing Grok OAuth credentials. Run grok login.');
}

function billingCycle(config) {
  const type = config?.currentPeriod?.type;
  let cycle;
  if (type === 'USAGE_PERIOD_TYPE_WEEKLY') cycle = 'weekly';
  if (type === 'USAGE_PERIOD_TYPE_MONTHLY' || (!config?.currentPeriod && config?.monthlyLimit && config?.used)) {
    cycle = 'monthly';
  }
  if (!cycle) throw new Error('Unknown Grok billing period.');

  return cycle;
}

function billingWindow(config) {
  const cycle = billingCycle(config);
  let percent = config.creditUsagePercent;
  if (!Number.isFinite(percent)) {
    const limit = config.monthlyLimit?.val;
    const used = config.used?.val;
    if (cycle !== 'monthly' || !Number.isFinite(used) || !Number.isFinite(limit) || limit <= 0) {
      throw new Error('Missing Grok billing usage percentage.');
    }
    percent = used / limit * 100;
  }
  const reset = config.currentPeriod?.end ?? (cycle === 'monthly' ? config.billingPeriodEnd : null);
  const resetMs = typeof reset === 'string' ? Date.parse(reset) : NaN;
  const startMs = Date.parse(config.currentPeriod?.start);
  const cycleDurationSeconds = (resetMs - startMs) / 1000;
  return {
    ...(cycleDurationSeconds > 0 && { cycleDurationSeconds }),
    cycle, label: cycle === 'weekly' ? 'Weekly' : 'Monthly',
    percentUsed: Math.round(Math.max(0, Math.min(100, percent)) * 100) / 100,
    ...parseResetTimestamp(Number.isFinite(resetMs) ? new Date(resetMs).toISOString() : null, new Date()),
  };
}

class GrokAgent extends BaseAgent {
  constructor(options = {}) {
    super('grok', 'grok');
    this.configPath = options.configPath || path.join(os.homedir(), '.grok');
    this.authPath = path.join(this.configPath, 'auth.json');
  }

  // Billing is fetched over HTTPS, so there is no CLI session to start or maintain.
  async spawnProcess() {}
  async keepalive() { return true; }

  async runCommand() {
    const entry = await readCredentials(this.authPath);
    let response;
    try {
      response = await fetch(BILLING_URL, {
        method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(this.getTimeout()),
        headers: {
          Authorization: `Bearer ${entry.key}`, 'X-XAI-Token-Auth': 'xai-grok-cli',
          'x-userid': entry.user_id, 'x-grok-client-version': '1.0.92',
          'x-grok-client-mode': 'cli', Accept: 'application/json',
        },
      });
    } catch {
      throw new Error('Grok billing network request failed.');
    }
    if (response.status === 401 || response.status === 403) {
      throw new Error(`Grok authentication failed (HTTP ${response.status}). Run grok login.`);
    }
    if (!response.ok) throw new Error(`Grok billing request failed (HTTP ${response.status}).`);
    let billing;
    try {
      billing = await response.json();
    } catch {
      throw new Error('Cannot read Grok billing response.');
    }
    const window = billingWindow(billing?.config);
    this.metadata = { plan: typeof billing.subscription_tier === 'string' ? billing.subscription_tier : null };
    return JSON.stringify({ [window.cycle]: window });
  }

  parseOutput(output) {
    return JSON.parse(output);
  }
}

module.exports = { GrokAgent };
