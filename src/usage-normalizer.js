/* eslint-disable max-lines -- One registry keeps every provider mapping and canonical field in one place. */

/**
 * Usage normalization layer.
 *
 * Every agent collects usage in its own vendor-specific shape (Claude nests
 * limits under session/weeklyAll/weeklyFable, Antigravity reports a flat
 * `models` array, Codex reports fiveHour/weekly objects). This module maps each
 * of those raw payloads onto one canonical shape so API consumers never have
 * to special-case a provider: `{ providers: CanonicalProvider[] }` (see the
 * typedefs below).
 *
 * Adding a new provider means registering one normalizer in NORMALIZERS.
 */

const logger = require('./logger.js');
const { detectContextWindow } = require('./context-window.js');

/** Canonical window types. */
const WINDOW_TYPES = Object.freeze(['session', 'five_hour', 'weekly', 'monthly']);

/** Canonical provider family names, keyed by internal agent provider. */
const PROVIDER_FAMILIES = Object.freeze({
  claude: 'claude',
  grok: 'grok',
  codex: 'codex',
  agy: 'antigravity',
});

/**
 * @typedef {Object} CanonicalPace
 * @property {number} ratio - Usage rate vs elapsed-time rate (>1 means out-pacing)
 * @property {boolean} burning_fast - Whether usage is on track to exhaust the window early
 */

/**
 * @typedef {Object} CanonicalWindow
 * @property {'session'|'five_hour'|'weekly'|'monthly'} type
 * @property {string} label - Human-readable label
 * @property {string|null} model - Model (group) the window is specific to, e.g. "Fable";
 *   null when it covers all models. Disambiguates windows that share a `type`.
 * @property {number} used_percent
 * @property {number} remaining_percent
 * @property {string|null} resets_at - ISO 8601 timestamp, null when unknown
 * @property {number|null} resets_in_seconds - Whole seconds until reset, null when unknown
 * @property {CanonicalPace|null} pace - Null when there is no pace signal
 */

/**
 * @typedef {Object} CanonicalProvider
 * @property {string} id - Configured agent id (stable key used by /status/:id and /refresh/:id)
 * @property {string} provider - Provider family ("claude", "codex", "antigravity")
 * @property {string|null} plan - Plan name where known (e.g. "max", "plus")
 * @property {'ok'|'error'|'refreshing'|'pending'} status - Collection status for this agent
 * @property {string|null} last_updated - ISO 8601 time the usage in `windows` was captured
 *   (last successful refresh); failed refreshes that keep cached usage do not move
 *   it. Falls back to the last refresh attempt when no capture time is known.
 * @property {string|null} error - Last refresh error message, if any
 * @property {CanonicalWindow[]} windows
 * @property {CanonicalContextWindow|null} context_window - Best-effort model context window
 * @property {CanonicalCredits|null} credits - Credit balance (Codex only)
 * @property {Object} raw - Untouched per-agent status payload
 */

/**
 * @typedef {Object} CanonicalContextWindow
 * @property {number} total_tokens - Window size in tokens
 * @property {number|null} used_tokens - Tokens in use; null unless the CLI reported it
 * @property {number|null} used_percent
 * @property {number|null} remaining_percent
 * @property {string|null} model - Model the window belongs to
 * @property {'cli'|'override'|'known-model'} source - Where the size came from:
 *   printed by the CLI, the config-file `contextWindows` table, or the built-in table
 */

/**
 * @typedef {Object} CanonicalCredits
 * @property {number} remaining - Credit balance
 * @property {'credits'} unit
 */

const ISO_DATE_PREFIX = /^\d{4}-\d{2}-\d{2}/;

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

// Clamped to [0, 100]: vendor glitches can report e.g. 102% used or -1% left.
function roundPercent(value) {
  return Math.round(Math.min(100, Math.max(0, value)) * 100) / 100;
}

function toTimestampMs(value) {
  if (value == null || value === '') return null;
  if (typeof value === 'number' || /^\d+(?:\.\d+)?$/.test(String(value).trim())) {
    const number = Number(value);
    if (!Number.isFinite(number)) return null;
    // Unix epochs below 1e12 are seconds; larger values are milliseconds.
    return number < 1e12 ? number * 1000 : number;
  }
  if (typeof value === 'string' && ISO_DATE_PREFIX.test(value.trim())) {
    const ms = Date.parse(value);
    return Number.isNaN(ms) ? null : ms;
  }
  return null;
}

/**
 * Resolve a reset instant to ISO 8601.
 *
 * Accepts ISO strings and unix epochs (seconds or milliseconds) directly. Human
 * strings such as "12:20am (Europe/Berlin)" are resolved from the countdown
 * that was computed when the payload was parsed, anchored at `anchorMs`.
 *
 * @param {string|number|null} resetsAt - Raw reset value
 * @param {number|null} resetsInSeconds - Raw countdown, relative to anchorMs
 * @param {number} anchorMs - Time the countdown was measured at
 * @returns {string|null} ISO 8601 timestamp or null when unknown
 */
function resolveResetsAt(resetsAt, resetsInSeconds, anchorMs) {
  const direct = toTimestampMs(resetsAt);
  if (direct !== null) return new Date(direct).toISOString();
  if (isFiniteNumber(resetsInSeconds) && isFiniteNumber(anchorMs)) {
    return new Date(anchorMs + resetsInSeconds * 1000).toISOString();
  }
  return null;
}

/**
 * Map raw pace data (calculatePace and/or evaluatePace output) to the
 * canonical { ratio, burning_fast } shape.
 * @param {Object} entry - Raw usage entry that may carry `pace` and `paceEval`
 * @returns {CanonicalPace|null}
 */
function normalizePace(entry) {
  const { pace, paceEval } = entry;
  const ratio = paceEval?.paceRatio ?? pace?.paceRatio;
  // A non-finite ratio (usage at the very start of a window) cannot be
  // serialized as a JSON number, so treat it as no pace signal.
  if (!isFiniteNumber(ratio)) return null;
  const burningFast = paceEval?.isBurningFast ?? pace?.isWarning ?? false;
  return { ratio, burning_fast: Boolean(burningFast) };
}

/**
 * Build a canonical window from already-extracted values.
 *
 * Only one percentage is authoritative: `usedPercent` when finite, otherwise
 * `remainingPercent`. The other is the complement of the clamped, rounded value,
 * so the pair sums to 100 even when a vendor reports a separately rounded pair
 * such as Antigravity's `usageLeft: 90.31` / `percentUsed: 9.7`.
 *
 * @returns {CanonicalWindow|null} Null when no usage percentage is available
 */
function buildWindow({ type, label, model = null, usedPercent, remainingPercent, resetsAt, resetsInSeconds, entry }, context) {
  let used;
  if (isFiniteNumber(usedPercent)) {
    used = roundPercent(usedPercent);
  } else if (isFiniteNumber(remainingPercent)) {
    used = roundPercent(100 - remainingPercent);
  } else {
    return null;
  }
  const remaining = roundPercent(100 - used);

  const resetsAtIso = resolveResetsAt(resetsAt, resetsInSeconds, context.anchorMs);
  const resetsInSecondsOut = resetsAtIso === null
    ? null
    : Math.max(0, Math.floor((Date.parse(resetsAtIso) - context.nowMs) / 1000));

  return {
    type,
    label,
    model,
    used_percent: used,
    remaining_percent: remaining,
    resets_at: resetsAtIso,
    resets_in_seconds: resetsInSecondsOut,
    pace: normalizePace(entry),
  };
}

// ---------------------------------------------------------------------------
// Claude
// ---------------------------------------------------------------------------

// Session, weekly all-models and weekly Fable are distinct limits, so each
// becomes its own window. `weekly` is the legacy single weekly row emitted by
// older Claude builds. Extra usage is a spend budget, not a rate-limit window,
// so it stays in `raw` only.
const CLAUDE_SECTIONS = [
  { key: 'session', type: 'session', label: 'Current session', model: null },
  { key: 'weeklyAll', type: 'weekly', label: 'Current week (all models)', model: null },
  { key: 'weeklyFable', type: 'weekly', label: 'Current week (Fable)', model: 'Fable' },
  { key: 'weekly', type: 'weekly', label: 'Current week', model: null },
];

/** @returns {CanonicalWindow[]} Windows for raw Claude `usage` */
function normalizeClaudeWindows(usage, context) {
  const windows = [];
  for (const { key, type, label, model } of CLAUDE_SECTIONS) {
    const entry = usage[key];
    if (!entry) continue;
    const window = buildWindow({
      type,
      label: entry.label || label,
      model,
      usedPercent: entry.percent,
      resetsAt: entry.resetsAt,
      resetsInSeconds: entry.resetsInSeconds,
      entry,
    }, context);
    if (window) windows.push(window);
  }
  return windows;
}

// /status "Login method: Claude Max account"; redraws may drop the spaces.
const CLAUDE_LOGIN_PLAN = /claude\s*(max|pro|team|enterprise)/i;

function claudePlan(agentStatus) {
  const metadata = agentStatus.metadata || {};
  if (metadata.plan) return String(metadata.plan).toLowerCase();
  const reported = String(metadata.loginMethod ?? '').match(CLAUDE_LOGIN_PLAN);
  if (reported) return reported[1].toLowerCase();
  // Heuristic fallback: Claude only renders the weekly Fable allowance for Max.
  return agentStatus.usage?.weeklyFable ? 'max' : null;
}

// ---------------------------------------------------------------------------
// Antigravity
// ---------------------------------------------------------------------------

// Allow-list of Antigravity cycles (see AgyAgent#_cycleTypeFor).
const AGY_CYCLE_TYPES = Object.freeze({
  weekly: 'weekly',
  fiveHour: 'five_hour',
  sessionAgy: 'session',
});

const warnedAgyCycles = new Set();

// Entries without a cycle predate cycle detection and are per-model session
// quotas. An unknown cycle still maps to `session` so the limit is not hidden,
// but is logged (once per cycle, as this runs on every poll) so the mislabel
// is visible rather than silent.
function agyWindowType(cycle) {
  if (cycle == null) return 'session';
  if (Object.hasOwn(AGY_CYCLE_TYPES, cycle)) return AGY_CYCLE_TYPES[cycle];
  if (!warnedAgyCycles.has(cycle)) {
    warnedAgyCycles.add(cycle);
    logger.warn(`Unknown Antigravity cycle "${cycle}", reporting it as a session window`);
  }
  return 'session';
}

/**
 * Flatten the Antigravity `models` array into windows.
 *
 * Entries without a reset countdown (Antigravity shows "Quota available"
 * instead, e.g. the "Claude and GPT" group limits) are KEPT with their
 * reported percentages and `resets_at`/`resets_in_seconds` set to null: they
 * are real limits whose window simply has not started counting down, and
 * dropping them would hide a limit (and any usage already recorded on it).
 *
 * @param {Object} usage - Raw Antigravity usage
 * @param {Object} context - Normalization context
 * @returns {CanonicalWindow[]}
 */
function normalizeAgyWindows(usage, context) {
  if (!Array.isArray(usage.models)) return [];
  const windows = [];
  for (const entry of usage.models) {
    if (!entry) continue;
    // Antigravity reports the remaining percentage; percentUsed is derived from
    // it and rounded to one decimal, so usageLeft wins when it is present.
    // Grouped limits ("Gemini · Weekly Limit") identify their group, not the label.
    const window = buildWindow({
      type: agyWindowType(entry.cycle),
      label: entry.model || 'Model quota',
      model: entry.group || entry.model || null,
      usedPercent: isFiniteNumber(entry.usageLeft) ? null : entry.percentUsed,
      remainingPercent: entry.usageLeft,
      resetsAt: entry.resetsAt,
      resetsInSeconds: entry.resetsInSeconds,
      entry,
    }, context);
    if (window) windows.push(window);
  }
  return windows;
}

// ---------------------------------------------------------------------------
// Codex
// ---------------------------------------------------------------------------

const CODEX_SECTIONS = [
  { key: 'fiveHour', type: 'five_hour', label: '5h limit' },
  { key: 'weekly', type: 'weekly', label: 'Weekly limit' },
];

const GROK_SECTIONS = [
  { key: 'weekly', type: 'weekly', label: 'Weekly' },
  { key: 'monthly', type: 'monthly', label: 'Monthly' },
];

function limitWindowsFor(source, model, context, sections = CODEX_SECTIONS) {
  const windows = [];
  for (const { key, type, label } of sections) {
    const entry = source[key];
    // fiveHour is null on accounts that only expose a weekly window.
    if (!entry) continue;
    const window = buildWindow({
      type,
      label: model ? `${model} ${entry.label || label}` : (entry.label || label),
      model,
      usedPercent: entry.percentUsed,
      remainingPercent: entry.percentLeft,
      resetsAt: entry.resetsAt,
      resetsInSeconds: entry.resetsInSeconds,
      entry,
    }, context);
    if (window) windows.push(window);
  }
  return windows;
}

/** @returns {CanonicalWindow[]} Windows for raw Codex `usage` */
function normalizeCodexWindows(usage, context) {
  const windows = limitWindowsFor(usage, null, context);
  // Per-model limits (e.g. "GPT-5.3-Codex-Spark") are separate windows.
  if (Array.isArray(usage.modelLimits)) {
    for (const modelLimit of usage.modelLimits) {
      if (!modelLimit) continue;
      windows.push(...limitWindowsFor(modelLimit, modelLimit.name || 'Model', context));
    }
  }
  return windows;
}

// Antigravity's banner names the plan, e.g. "Google AI Pro".
function agyPlan(agentStatus) {
  const plan = agentStatus.metadata?.plan;
  return plan ? String(plan).toLowerCase() : null;
}

function codexPlan(agentStatus) {
  const plan = agentStatus.metadata?.planType ?? agentStatus.metadata?.plan;
  return plan ? String(plan).toLowerCase() : null;
}

// Credits are a balance, not a time window, so they get their own field.
// Claude's extraUsage is a dollar budget and deliberately stays in `raw`.
function codexCredits(usage) {
  const remaining = usage?.credits?.remaining;
  return isFiniteNumber(remaining) ? { remaining, unit: 'credits' } : null;
}

// ---------------------------------------------------------------------------
// Context window
// ---------------------------------------------------------------------------

/**
 * Best-effort context window: the CLI-reported window (Codex) wins, then the
 * config-file override table, then the built-in known-model table.
 * @returns {CanonicalContextWindow|null}
 */
function normalizeContextWindow(agentStatus, overrides) {
  const model = agentStatus.usage?.model || agentStatus.metadata?.model || null;
  return detectContextWindow({
    reported: agentStatus.usage?.contextWindow || null,
    model,
    overrides,
  });
}

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

/**
 * One normalizer per internal provider key.
 * `windows(usage, context)` maps raw usage to canonical windows;
 * `plan(agentStatus)` extracts the plan name where known;
 * `credits(usage)` extracts a credit balance where the provider has one.
 */
const NORMALIZERS = {
  claude: { windows: normalizeClaudeWindows, plan: claudePlan, credits: () => null },
  agy: { windows: normalizeAgyWindows, plan: agyPlan, credits: () => null },
  grok: { windows: (usage, context) => limitWindowsFor(usage, null, context, GROK_SECTIONS), plan: codexPlan, credits: () => null },
  codex: { windows: normalizeCodexWindows, plan: codexPlan, credits: codexCredits },
};

function deriveStatus(agentStatus) {
  if (agentStatus.error) return 'error';
  if (agentStatus.isRefreshing) return 'refreshing';
  if (!agentStatus.usage) return 'pending';
  return 'ok';
}

/**
 * Normalize a single agent status (as returned by AgentTank#getAgentStatus).
 * @param {Object} agentStatus - Raw per-agent status
 * @param {Object} [options]
 * @param {number} [options.now=Date.now()] - Current time in ms
 * @param {Object<string, number>} [options.contextWindows] - Config-file context
 *   window overrides, keyed by model-name pattern
 * @returns {CanonicalProvider|null}
 */
function normalizeAgentStatus(agentStatus, options = {}) {
  if (!agentStatus) return null;
  const nowMs = options.now ?? Date.now();
  const providerKey = agentStatus.provider || agentStatus.name;
  const normalizer = NORMALIZERS[providerKey];
  // Countdowns in `usage` were measured when it was captured. `lastUpdated` also
  // moves on failed refreshes that keep cached usage, so it cannot anchor them.
  const capturedMs = toTimestampMs(agentStatus.usageUpdatedAt) ?? toTimestampMs(agentStatus.lastUpdated);
  const context = { nowMs, anchorMs: capturedMs ?? nowMs };

  const windows = normalizer && agentStatus.usage
    ? normalizer.windows(agentStatus.usage, context)
    : [];

  return {
    id: agentStatus.id || agentStatus.name,
    provider: PROVIDER_FAMILIES[providerKey] || providerKey || null,
    plan: normalizer ? normalizer.plan(agentStatus) : null,
    status: deriveStatus(agentStatus),
    last_updated: capturedMs === null ? null : new Date(capturedMs).toISOString(),
    error: agentStatus.error || null,
    windows,
    context_window: normalizeContextWindow(agentStatus, options.contextWindows),
    credits: normalizer && agentStatus.usage ? normalizer.credits(agentStatus.usage) : null,
    raw: agentStatus,
  };
}

/**
 * Normalize the full status map (as returned by AgentTank#getStatus).
 * @param {Object<string, Object>} statusMap - Raw status keyed by agent id
 * @param {Object} [options] - See normalizeAgentStatus
 * @returns {{providers: CanonicalProvider[]}}
 */
function normalizeStatus(statusMap, options = {}) {
  const now = options.now ?? Date.now();
  // The map key is the configured agent id (e.g. "work" for a second codex
  // account), so it takes precedence over any id carried in the payload.
  const providers = Object.entries(statusMap || {}).map(([id, agentStatus]) =>
    normalizeAgentStatus({ ...agentStatus, id }, { ...options, now })
  );
  return { providers };
}

module.exports = {
  WINDOW_TYPES,
  PROVIDER_FAMILIES,
  NORMALIZERS,
  normalizeStatus,
  normalizeAgentStatus,
  normalizeClaudeWindows,
  normalizeAgyWindows,
  normalizeCodexWindows,
  normalizePace,
  normalizeContextWindow,
  resolveResetsAt,
};
