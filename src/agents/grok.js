const { execFile } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');
const { BaseAgent } = require('./base.js');
const { parseResetTimestamp } = require('./api-response-parser.js');

const execFileAsync = promisify(execFile);

const PREFIX = 'https://auth.x.ai::';
const DEFAULT_SCOPE = PREFIX + 'b1a00492-073a-47ea-816f-4c329264a828';
const LEGACY_SCOPE = 'https://accounts.x.ai/sign-in';
const CURSOR_SESSION_SCOPE = 'cursor::session';
const BILLING_URL = 'https://cli-chat-proxy.grok.com/v1/billing?format=credits';

function validXaiEntry(entry) {
  return typeof entry?.key === 'string' && entry.key.trim() &&
    typeof entry.user_id === 'string' && entry.user_id.trim();
}

function validCursorEntry(entry) {
  return typeof entry?.key === 'string' && entry.key.trim();
}

function isExpired(entry, nowMs = Date.now()) {
  if (typeof entry?.expires_at !== 'string') return false;
  const expiresMs = Date.parse(entry.expires_at);
  return Number.isFinite(expiresMs) && expiresMs <= nowMs;
}

function entryTimestamp(entry) {
  for (const field of ['expires_at', 'create_time']) {
    if (typeof entry?.[field] === 'string') {
      const parsed = Date.parse(entry[field]);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return 0;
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
  let xaiEntry = null;
  for (const scope of [DEFAULT_SCOPE, ...scopes, LEGACY_SCOPE]) {
    if (validXaiEntry(auth?.[scope])) {
      xaiEntry = auth[scope];
      break;
    }
  }
  const cursorEntry = validCursorEntry(auth?.[CURSOR_SESSION_SCOPE]) ? auth[CURSOR_SESSION_SCOPE] : null;
  const nowMs = Date.now();
  if (cursorEntry && (!xaiEntry || isExpired(xaiEntry, nowMs) || (!isExpired(cursorEntry, nowMs) && entryTimestamp(cursorEntry) > entryTimestamp(xaiEntry)))) {
    return { mode: 'cli', entry: cursorEntry };
  }
  if (xaiEntry) {
    return { mode: 'xai', entry: xaiEntry, hasCursorFallback: Boolean(cursorEntry) };
  }
  if (cursorEntry) {
    return { mode: 'cli', entry: cursorEntry };
  }
  throw new Error('Missing Grok OAuth credentials. Run grok login.');
}

function cliUsageWindow(payload) {
  if (!payload || typeof payload !== 'object' || payload.status !== 'ok') {
    throw new Error('Grok CLI usage query failed. Run grok login.');
  }
  const period = typeof payload.period === 'string' ? payload.period.toLowerCase() : '';
  const cycle = period === 'weekly' || period === 'monthly' ? period : null;
  if (!cycle) throw new Error('Unknown Grok billing period.');
  if (!Number.isFinite(payload.usedPercent)) {
    throw new Error('Missing Grok billing usage percentage.');
  }
  const resetMs = typeof payload.resetsAt === 'string' ? Date.parse(payload.resetsAt) : NaN;
  return {
    cycle,
    label: cycle === 'weekly' ? 'Weekly' : 'Monthly',
    percentUsed: Math.round(Math.max(0, Math.min(100, payload.usedPercent)) * 100) / 100,
    ...parseResetTimestamp(Number.isFinite(resetMs) ? new Date(resetMs).toISOString() : null, new Date()),
  };
}

async function defaultExecGrokUsage(authPath, timeoutMs) {
  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-tank-grok-'));
  try {
    const grokDir = path.join(workDir, '.grok');
    const runtimeDir = path.join(workDir, 'runtime');
    const leaderSocket = path.join(workDir, 'leader.sock');
    await fs.mkdir(grokDir, { recursive: true, mode: 0o700 });
    await fs.mkdir(runtimeDir, { recursive: true, mode: 0o700 });
    await fs.copyFile(authPath, path.join(grokDir, 'auth.json'));
    const { stdout } = await execFileAsync('grok', ['usage', '--json', '--leader-socket', leaderSocket], {
      timeout: timeoutMs,
      env: { ...process.env, HOME: workDir, GROK_AGENT_HOST_RUNTIME_DIR: runtimeDir },
      maxBuffer: 1024 * 1024,
    });
    return stdout;
  } finally {
    await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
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
    this.execCli = options.execCli || defaultExecGrokUsage;
  }

  // Billing is fetched over HTTPS or one-shot `grok usage --json`, so there is no persistent CLI session.
  async spawnProcess() {}
  async keepalive() { return true; }

  async _runCliUsage() {
    let stdout;
    try {
      stdout = await this.execCli(this.authPath, this.getTimeout());
    } catch {
      throw new Error('Grok CLI usage request failed. Run grok login.');
    }
    let payload;
    try {
      payload = JSON.parse(stdout);
    } catch {
      throw new Error('Cannot read Grok billing response.');
    }
    const window = cliUsageWindow(payload);
    this.metadata = { plan: typeof payload.plan === 'string' ? payload.plan : null };
    return JSON.stringify({ [window.cycle]: window });
  }

  async runCommand() {
    const creds = await readCredentials(this.authPath);
    if (creds.mode === 'cli') {
      return this._runCliUsage();
    }
    const { entry, hasCursorFallback } = creds;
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
      if (hasCursorFallback) return this._runCliUsage();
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
