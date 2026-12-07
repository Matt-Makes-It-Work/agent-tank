/**
 * Unit tests for the canonical usage normalization layer.
 */

const logger = require('../../src/logger.js');
const {
  WINDOW_TYPES,
  NORMALIZERS,
  normalizeStatus,
  normalizeAgentStatus,
  normalizePace,
  resolveResetsAt,
} = require('../../src/usage-normalizer.js');

const NOW = Date.parse('2026-10-03T20:00:00.000Z');
// Raw payloads were captured 60 seconds before "now".
const LAST_UPDATED = '2026-10-03T19:59:00.000Z';
const LAST_UPDATED_MS = Date.parse(LAST_UPDATED);

// Nested Claude payload (PTY /usage) with human reset strings.
const claudeStatus = {
  name: 'claude',
  id: 'claude',
  alias: null,
  provider: 'claude',
  usage: {
    session: {
      label: 'Current session',
      percent: 42,
      resetsAt: '12:20am (Europe/Berlin)',
      resetsIn: '1h 20m',
      resetsInSeconds: 4800,
      pace: { paceRatio: 0.8, isWarning: false, message: null },
    },
    weeklyAll: {
      label: 'Current week (all models)',
      percent: 31,
      resetsAt: 'Oct 8, 3am (Europe/Berlin)',
      resetsIn: '4d 5h',
      resetsInSeconds: 364364,
      pace: { paceRatio: 1.1, isWarning: false },
      paceEval: { paceRatio: 1.1, isBurningFast: true, etaSeconds: 1000 },
    },
    weeklyFable: {
      label: 'Current week (Fable)',
      percent: 82,
      resetsAt: 'Oct 8, 3am (Europe/Berlin)',
      resetsIn: '4d 5h',
      resetsInSeconds: 364364,
      pace: { paceRatio: 2.91, isWarning: true },
    },
    extraUsage: { label: 'Extra usage', percent: 5, spent: 1, budget: 20, resetsAt: null, resetsInSeconds: null },
  },
  metadata: { email: 'user@example.com', version: '2.1.71' },
  lastUpdated: LAST_UPDATED,
  usageUpdatedAt: LAST_UPDATED,
  error: null,
  isRefreshing: false,
};

// Flat Antigravity models array, including "Quota available" null-reset groups.
const agyStatus = {
  name: 'agy',
  id: 'agy',
  provider: 'agy',
  usage: {
    models: [
      {
        model: 'Gemini · Weekly Limit', usageLeft: 100, percentUsed: 0,
        resetsIn: null, resetsInSeconds: null, resetsAt: null, cycle: 'weekly', group: 'Gemini',
      },
      {
        model: 'Gemini · Five Hour Limit', usageLeft: 80, percentUsed: 20,
        resetsIn: '3h 15m', resetsInSeconds: 11700, resetsAt: '2026-10-03T23:14:00.000Z',
        cycle: 'fiveHour', group: 'Gemini',
        pace: { paceRatio: 0.57, isWarning: false },
        paceEval: { paceRatio: 0.57, isBurningFast: false, etaSeconds: null },
      },
      {
        model: 'Claude and GPT · Weekly Limit', usageLeft: 60, percentUsed: 40,
        resetsIn: null, resetsInSeconds: null, resetsAt: null, cycle: 'weekly', group: 'Claude and GPT',
      },
      {
        model: 'Claude and GPT · Five Hour Limit', usageLeft: 100, percentUsed: 0,
        resetsIn: null, resetsInSeconds: null, resetsAt: null, cycle: 'fiveHour', group: 'Claude and GPT',
      },
      // Real Antigravity output: usageLeft is parsed verbatim while percentUsed
      // is 100 - usageLeft rounded to one decimal, so the pair sums to 100.01.
      {
        model: 'Gemini 3 Pro', usageLeft: 90.31, percentUsed: 9.7,
        resetsIn: '20h', resetsInSeconds: 72000, resetsAt: '2026-10-04T15:59:00.000Z', cycle: 'sessionAgy',
      },
    ],
  },
  metadata: { cli: 'agy' },
  lastUpdated: LAST_UPDATED,
  error: null,
  isRefreshing: false,
};

// Codex JSON-RPC payload: unix-epoch resets and a null fiveHour window.
const codexWeeklyResetEpoch = Math.floor(LAST_UPDATED_MS / 1000) + 604000;
const codexStatus = {
  name: 'codex',
  id: 'codex',
  provider: 'codex',
  usage: {
    fiveHour: null,
    weekly: {
      percentUsed: 12, percentLeft: 88, resetsAt: codexWeeklyResetEpoch,
      label: 'Weekly limit', resetsIn: '6d 23h', resetsInSeconds: 604000,
      windowDurationMins: 10080,
      pace: { paceRatio: 1.5e1, isWarning: true },
    },
    modelLimits: [{
      name: 'GPT-5.3-Codex-Spark',
      fiveHour: {
        percentUsed: 3, percentLeft: 97, resetsAt: Math.floor(LAST_UPDATED_MS / 1000) + 3600,
        label: '5h limit', resetsIn: '1h 0m', resetsInSeconds: 3600,
      },
      weekly: null,
    }],
  },
  metadata: { planType: 'plus', email: 'user@example.com' },
  lastUpdated: LAST_UPDATED,
  error: null,
  isRefreshing: false,
};

describe('usage-normalizer', () => {
  describe('Claude normalizer', () => {
    const result = normalizeAgentStatus(claudeStatus, { now: NOW });

    it('emits session, weekly all-models and weekly Fable as three distinct windows', () => {
      expect(result.windows.map(w => [w.type, w.label])).toEqual([
        ['session', 'Current session'],
        ['weekly', 'Current week (all models)'],
        ['weekly', 'Current week (Fable)'],
      ]);
    });

    it('maps percent to used/remaining percentages', () => {
      expect(result.windows[2].used_percent).toBe(82);
      expect(result.windows[2].remaining_percent).toBe(18);
    });

    it('converts human reset strings to ISO anchored at lastUpdated', () => {
      const session = result.windows[0];
      expect(session.resets_at).toBe(new Date(LAST_UPDATED_MS + 4800 * 1000).toISOString());
      // Countdown is re-measured from "now": 60s have elapsed since the refresh.
      expect(session.resets_in_seconds).toBe(4740);
    });

    it('maps pace, preferring paceEval.isBurningFast over pace.isWarning', () => {
      expect(result.windows[0].pace).toEqual({ ratio: 0.8, burning_fast: false });
      expect(result.windows[1].pace).toEqual({ ratio: 1.1, burning_fast: true });
      expect(result.windows[2].pace).toEqual({ ratio: 2.91, burning_fast: true });
    });

    it('fills provider-level fields and keeps the raw payload', () => {
      expect(result).toMatchObject({
        id: 'claude',
        provider: 'claude',
        plan: 'max',
        status: 'ok',
        last_updated: LAST_UPDATED,
        error: null,
      });
      expect(result.raw).toBe(claudeStatus);
    });

    it('passes ISO resets from Claude API mode straight through', () => {
      const apiStatus = {
        ...claudeStatus,
        usage: { session: { percent: 10, resetsAt: '2026-10-03T22:00:00Z', resetsInSeconds: 7260 } },
      };
      const [session] = normalizeAgentStatus(apiStatus, { now: NOW }).windows;
      expect(session.resets_at).toBe('2026-10-03T22:00:00.000Z');
      expect(session.resets_in_seconds).toBe(7200);
      expect(session.pace).toBeNull();
    });

    it('tags only the Fable window with a model so same-type windows are distinguishable', () => {
      expect(result.windows.map(w => [w.type, w.model])).toEqual([
        ['session', null],
        ['weekly', null],
        ['weekly', 'Fable'],
      ]);
    });

    it.each([
      ['Claude Pro account', 'pro'],
      ['ClaudeMaxaccount', 'max'],
      ['Claude Team account', 'team'],
    ])('prefers the plan reported by the /status login method %j over the Fable heuristic', (loginMethod, plan) => {
      const reported = normalizeAgentStatus({
        ...claudeStatus,
        metadata: { ...claudeStatus.metadata, loginMethod },
      }, { now: NOW });
      expect(reported.plan).toBe(plan);
    });

    it('falls back to the Fable heuristic when the login method names no plan', () => {
      const apiKey = normalizeAgentStatus({
        ...claudeStatus,
        metadata: { ...claudeStatus.metadata, loginMethod: 'Anthropic API key' },
      }, { now: NOW });
      expect(apiKey.plan).toBe('max');
    });

    it('maps the legacy single weekly row and reports an unknown plan without Fable', () => {
      const legacy = normalizeAgentStatus({
        ...claudeStatus,
        usage: { session: null, weeklyAll: null, weeklyFable: null, weekly: { label: 'Current week', percent: 50, resetsAt: null, resetsInSeconds: null } },
      }, { now: NOW });
      expect(legacy.plan).toBeNull();
      expect(legacy.windows).toEqual([{
        type: 'weekly', label: 'Current week', model: null, used_percent: 50, remaining_percent: 50,
        resets_at: null, resets_in_seconds: null, pace: null,
      }]);
    });
  });

  describe('Antigravity normalizer', () => {
    const result = normalizeAgentStatus(agyStatus, { now: NOW });

    it('flattens the models array into one window per entry', () => {
      expect(result.provider).toBe('antigravity');
      expect(result.plan).toBeNull();
      expect(result.windows.map(w => [w.type, w.label])).toEqual([
        ['weekly', 'Gemini · Weekly Limit'],
        ['five_hour', 'Gemini · Five Hour Limit'],
        ['weekly', 'Claude and GPT · Weekly Limit'],
        ['five_hour', 'Claude and GPT · Five Hour Limit'],
        ['session', 'Gemini 3 Pro'],
      ]);
    });

    it('maps percentUsed/usageLeft and passes ISO resets through', () => {
      expect(result.windows[1]).toEqual({
        type: 'five_hour',
        label: 'Gemini · Five Hour Limit',
        model: 'Gemini',
        used_percent: 20,
        remaining_percent: 80,
        resets_at: '2026-10-03T23:14:00.000Z',
        resets_in_seconds: 11640,
        pace: { ratio: 0.57, burning_fast: false },
      });
    });

    it('keeps null-reset placeholder groups with null reset fields', () => {
      const placeholder = result.windows[2];
      expect(placeholder.used_percent).toBe(40);
      expect(placeholder.remaining_percent).toBe(60);
      expect(placeholder.resets_at).toBeNull();
      expect(placeholder.resets_in_seconds).toBeNull();
      expect(placeholder.pace).toBeNull();
    });

    it('keeps the reported decimal usageLeft and derives used_percent from it', () => {
      const decimal = result.windows[4];
      expect(decimal.remaining_percent).toBe(90.31);
      expect(decimal.used_percent).toBe(9.69);
      expect(decimal.used_percent + decimal.remaining_percent).toBe(100);
    });

    it('falls back to percentUsed when usageLeft is missing', () => {
      const fallback = normalizeAgentStatus({
        ...agyStatus,
        usage: { models: [{ model: 'Gemini Pro', percentUsed: 12.5, resetsAt: null, resetsInSeconds: null, cycle: 'sessionAgy' }] },
      }, { now: NOW });
      expect(fallback.windows[0]).toMatchObject({ used_percent: 12.5, remaining_percent: 87.5 });
    });

    it('maps legacy per-model entries without a group cycle to session windows', () => {
      const legacy = normalizeAgentStatus({
        ...agyStatus,
        usage: { models: [{ model: 'Gemini Pro', usageLeft: 75, percentUsed: 25, resetsAt: null, resetsInSeconds: null, cycle: 'sessionAgy' }] },
      }, { now: NOW });
      expect(legacy.windows[0].type).toBe('session');
    });

    describe('cycle allow-list', () => {
      let warnSpy;

      beforeEach(() => {
        warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => {});
      });

      afterEach(() => {
        warnSpy.mockRestore();
      });

      function windowTypeFor(entry) {
        return normalizeAgentStatus({
          ...agyStatus,
          usage: { models: [{ model: 'Gemini Pro', usageLeft: 75, resetsAt: null, resetsInSeconds: null, ...entry }] },
        }, { now: NOW }).windows[0].type;
      }

      it('maps entries without a cycle to session silently', () => {
        expect(windowTypeFor({})).toBe('session');
        expect(warnSpy).not.toHaveBeenCalled();
      });

      it.each(['daily', 'hourly', 'toString'])('logs an unrecognised %s cycle instead of silently treating it as a session', (cycle) => {
        expect(windowTypeFor({ cycle })).toBe('session');
        expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining(`"${cycle}"`));
      });

      it('logs each unrecognised cycle only once across repeated normalizations', () => {
        windowTypeFor({ cycle: 'monthly' });
        windowTypeFor({ cycle: 'monthly' });
        expect(warnSpy).toHaveBeenCalledTimes(1);
      });

      it('does not log for allow-listed cycles', () => {
        expect(['weekly', 'fiveHour', 'sessionAgy'].map(cycle => windowTypeFor({ cycle })))
          .toEqual(['weekly', 'five_hour', 'session']);
        expect(warnSpy).not.toHaveBeenCalled();
      });
    });

    it('carries the group name in the model field while keeping the qualified label', () => {
      expect(result.windows.map(w => [w.label, w.model])).toEqual([
        ['Gemini · Weekly Limit', 'Gemini'],
        ['Gemini · Five Hour Limit', 'Gemini'],
        ['Claude and GPT · Weekly Limit', 'Claude and GPT'],
        ['Claude and GPT · Five Hour Limit', 'Claude and GPT'],
        ['Gemini 3 Pro', 'Gemini 3 Pro'],
      ]);
    });

    it('gives the weekly and five-hour windows of one group the same model identity', () => {
      const gemini = result.windows.filter(w => w.model === 'Gemini');
      expect(gemini.map(w => w.type)).toEqual(['weekly', 'five_hour']);
    });

    it('falls back to the entry name for ungrouped legacy entries and to null when unnamed', () => {
      const windows = normalizeAgentStatus({
        ...agyStatus,
        usage: { models: [
          { model: 'Gemini Pro', usageLeft: 75, cycle: 'sessionAgy' },
          { usageLeft: 50, cycle: 'sessionAgy' },
        ] },
      }, { now: NOW }).windows;
      expect(windows.map(w => [w.label, w.model])).toEqual([
        ['Gemini Pro', 'Gemini Pro'],
        ['Model quota', null],
      ]);
    });
  });

  describe('Codex normalizer', () => {
    const result = normalizeAgentStatus(codexStatus, { now: NOW });

    it('omits a null fiveHour window and converts epoch resets to ISO', () => {
      const weekly = result.windows[0];
      expect(weekly).toEqual({
        type: 'weekly',
        label: 'Weekly limit',
        model: null,
        used_percent: 12,
        remaining_percent: 88,
        resets_at: new Date(codexWeeklyResetEpoch * 1000).toISOString(),
        resets_in_seconds: 603940,
        pace: { ratio: 15, burning_fast: true },
      });
    });

    it('adds per-model limits as qualified windows', () => {
      expect(result.windows.map(w => [w.type, w.label])).toEqual([
        ['weekly', 'Weekly limit'],
        ['five_hour', 'GPT-5.3-Codex-Spark 5h limit'],
      ]);
    });

    it('carries the per-model limit name in the model field', () => {
      expect(result.windows.map(w => [w.type, w.model])).toEqual([
        ['weekly', null],
        ['five_hour', 'GPT-5.3-Codex-Spark'],
      ]);
    });

    it('reports the plan from metadata', () => {
      expect(result.plan).toBe('plus');
      expect(result.provider).toBe('codex');
    });

    it('emits both windows when fiveHour is present', () => {
      const both = normalizeAgentStatus({
        ...codexStatus,
        usage: {
          fiveHour: { percentUsed: 50, percentLeft: 50, resetsAt: '1791100000', resetsInSeconds: 100, label: '5h limit' },
          weekly: codexStatus.usage.weekly,
        },
      }, { now: NOW });
      expect(both.windows.map(w => w.type)).toEqual(['five_hour', 'weekly']);
      expect(both.windows[0].resets_at).toBe(new Date(1791100000 * 1000).toISOString());
    });

    it('resolves human PTY reset strings from the countdown', () => {
      const pty = normalizeAgentStatus({
        ...codexStatus,
        usage: { fiveHour: { percentUsed: 1, percentLeft: 99, resetsAt: '02:44 on 9 Mar', resetsInSeconds: 600 }, weekly: null },
      }, { now: NOW });
      expect(pty.windows[0].resets_at).toBe(new Date(LAST_UPDATED_MS + 600 * 1000).toISOString());
      expect(pty.windows[0].resets_in_seconds).toBe(540);
    });

    it('keeps decimal PTY percentages complementary', () => {
      // codex-pty-helpers computes percentUsed as 100 - percentLeft (9.689999...).
      const pty = normalizeAgentStatus({
        ...codexStatus,
        usage: { fiveHour: null, weekly: { percentUsed: 100 - 90.31, percentLeft: 90.31, resetsAt: null, resetsInSeconds: null } },
      }, { now: NOW });
      expect(pty.windows[0]).toMatchObject({ used_percent: 9.69, remaining_percent: 90.31 });
    });

    it('derives remaining_percent from percentUsed when a payload reports an inconsistent pair', () => {
      const rpc = normalizeAgentStatus({
        ...codexStatus,
        usage: { fiveHour: null, weekly: { percentUsed: 12.4, percentLeft: 88, resetsAt: null, resetsInSeconds: null } },
      }, { now: NOW });
      expect(rpc.windows[0]).toMatchObject({ used_percent: 12.4, remaining_percent: 87.6 });
    });
  });

  describe('multiple accounts from the same provider', () => {
    const work = { ...codexStatus, name: 'codex', alias: 'Work', metadata: { planType: 'pro' } };
    const personal = {
      ...codexStatus,
      name: 'codex',
      alias: 'Personal',
      usage: { ...codexStatus.usage, weekly: { ...codexStatus.usage.weekly, percentUsed: 55, percentLeft: 45 } },
    };
    const { providers } = normalizeStatus({ work, personal }, { now: NOW });

    it('uses the configured id from the status map key, not the provider name', () => {
      expect(providers.map(p => [p.id, p.provider, p.plan])).toEqual([
        ['work', 'codex', 'pro'],
        ['personal', 'codex', 'plus'],
      ]);
    });

    it('keeps each account\'s windows and raw payload separate', () => {
      expect(providers.map(p => p.windows[0].used_percent)).toEqual([12, 55]);
      expect(providers.map(p => p.raw.alias)).toEqual(['Work', 'Personal']);
      expect(providers.map(p => p.raw.id)).toEqual(['work', 'personal']);
    });

    it('normalizes a single account under its configured id', () => {
      const single = normalizeAgentStatus({ ...personal, id: 'personal' }, { now: NOW });
      expect(single).toMatchObject({ id: 'personal', provider: 'codex' });
    });
  });

  describe('canonical schema conformance', () => {
    const { providers } = normalizeStatus({
      claude: claudeStatus,
      agy: agyStatus,
      codex: codexStatus,
    }, { now: NOW });

    const PROVIDER_KEYS = ['context_window', 'credits', 'error', 'id', 'last_updated', 'plan', 'provider', 'raw', 'status', 'windows'];
    const WINDOW_KEYS = ['label', 'model', 'pace', 'remaining_percent', 'resets_at', 'resets_in_seconds', 'type', 'used_percent'];
    const ISO_8601 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

    it('returns a providers array with one entry per agent', () => {
      expect(providers.map(p => p.id)).toEqual(['claude', 'agy', 'codex']);
    });

    it.each(['claude', 'agy', 'codex'])('%s conforms to the provider schema', (id) => {
      const provider = providers.find(p => p.id === id);
      expect(Object.keys(provider).sort()).toEqual(PROVIDER_KEYS);
      expect(typeof provider.provider).toBe('string');
      expect(provider.plan === null || typeof provider.plan === 'string').toBe(true);
      expect(typeof provider.status).toBe('string');
      expect(provider.last_updated).toMatch(ISO_8601);
      expect(Array.isArray(provider.windows)).toBe(true);
      expect(provider.windows.length).toBeGreaterThan(0);
    });

    it.each(['claude', 'agy', 'codex'])('%s windows conform to the window schema', (id) => {
      const provider = providers.find(p => p.id === id);
      for (const window of provider.windows) {
        expect(Object.keys(window).sort()).toEqual(WINDOW_KEYS);
        expect(WINDOW_TYPES).toContain(window.type);
        expect(typeof window.label).toBe('string');
        expect(window.model === null || typeof window.model === 'string').toBe(true);
        expect(typeof window.used_percent).toBe('number');
        expect(typeof window.remaining_percent).toBe('number');
        // The two percentages are complements; only float error is tolerated.
        expect(window.used_percent + window.remaining_percent).toBeCloseTo(100, 10);
        if (window.resets_at === null) {
          expect(window.resets_in_seconds).toBeNull();
        } else {
          expect(window.resets_at).toMatch(ISO_8601);
          expect(Number.isInteger(window.resets_in_seconds)).toBe(true);
          expect(window.resets_in_seconds).toBeGreaterThanOrEqual(0);
        }
        if (window.pace !== null) {
          expect(Object.keys(window.pace).sort()).toEqual(['burning_fast', 'ratio']);
          expect(typeof window.pace.ratio).toBe('number');
          expect(typeof window.pace.burning_fast).toBe('boolean');
        }
      }
    });

    it.each(['claude', 'agy', 'codex'])('%s reports context_window and credits as null when unknown', (id) => {
      const provider = providers.find(p => p.id === id);
      expect(provider.context_window).toBeNull();
      expect(provider.credits).toBeNull();
    });

    it('registers a normalizer for every built-in provider', () => {
      expect(Object.keys(NORMALIZERS).sort()).toEqual(['agy', 'claude', 'codex', 'grok']);
    });

    it('survives a JSON round trip unchanged', () => {
      const { raw: _raw, ...provider } = providers[0];
      expect(JSON.parse(JSON.stringify(provider))).toEqual(provider);
    });
  });

  describe('reset anchor after a failed refresh that kept cached usage', () => {
    // Usage captured at 19:00; a failed refresh at 19:30 bumped only lastUpdated.
    const CAPTURED_AT = '2026-10-03T19:00:00.000Z';
    const FAILED_AT = '2026-10-03T19:30:00.000Z';
    const LATER = Date.parse('2026-10-03T19:45:00.000Z');
    const failed = { lastUpdated: FAILED_AT, usageUpdatedAt: CAPTURED_AT, error: 'Session error — using cached data' };

    it('anchors Claude human reset strings at the capture time, not lastUpdated', () => {
      const result = normalizeAgentStatus({
        ...claudeStatus,
        ...failed,
        usage: { session: { percent: 40, resetsAt: '8pm (Europe/London)', resetsInSeconds: 3600 } },
      }, { now: LATER });
      expect(result.status).toBe('error');
      expect(result.last_updated).toBe(CAPTURED_AT);
      expect(result.windows[0].resets_at).toBe('2026-10-03T20:00:00.000Z');
      expect(result.windows[0].resets_in_seconds).toBe(900);
    });

    it('anchors Codex PTY human reset strings at the capture time, not lastUpdated', () => {
      const result = normalizeAgentStatus({
        ...codexStatus,
        ...failed,
        usage: { fiveHour: { percentUsed: 1, percentLeft: 99, resetsAt: '20:00 on 3 Oct', resetsInSeconds: 3600 }, weekly: null },
      }, { now: LATER });
      expect(result.last_updated).toBe(CAPTURED_AT);
      expect(result.windows[0].resets_at).toBe('2026-10-03T20:00:00.000Z');
      expect(result.windows[0].resets_in_seconds).toBe(900);
    });

    it('falls back to lastUpdated for payloads without a capture time', () => {
      const result = normalizeAgentStatus({
        ...codexStatus,
        lastUpdated: FAILED_AT,
        usage: { fiveHour: { percentUsed: 1, percentLeft: 99, resetsAt: '21:30 on 3 Oct', resetsInSeconds: 3600 }, weekly: null },
      }, { now: LATER });
      expect(result.last_updated).toBe(FAILED_AT);
      expect(result.windows[0].resets_at).toBe('2026-10-03T20:30:00.000Z');
    });
  });

  describe('provider status and edge cases', () => {
    it('reports pending with no windows before the first refresh', () => {
      const result = normalizeAgentStatus({ name: 'claude', provider: 'claude', usage: null, lastUpdated: null, error: null, isRefreshing: false }, { now: NOW });
      expect(result).toMatchObject({ id: 'claude', status: 'pending', last_updated: null, windows: [], plan: null });
    });

    it('reports error and refreshing states', () => {
      expect(normalizeAgentStatus({ ...codexStatus, error: 'Timeout' }, { now: NOW })).toMatchObject({ status: 'error', error: 'Timeout' });
      expect(normalizeAgentStatus({ ...codexStatus, isRefreshing: true }, { now: NOW }).status).toBe('refreshing');
    });

    it('returns null for an unknown agent', () => {
      expect(normalizeAgentStatus(null)).toBeNull();
    });

    it('returns no windows for providers without a registered normalizer', () => {
      const result = normalizeAgentStatus({ name: 'other', provider: 'other', usage: { foo: 1 } }, { now: NOW });
      expect(result.provider).toBe('other');
      expect(result.windows).toEqual([]);
    });

    it('clamps resets in the past to zero seconds', () => {
      const result = normalizeAgentStatus({
        ...agyStatus,
        usage: { models: [{ model: 'X', usageLeft: 50, percentUsed: 50, resetsAt: '2026-10-03T19:00:00.000Z', resetsInSeconds: 1, cycle: 'fiveHour' }] },
      }, { now: NOW });
      expect(result.windows[0].resets_in_seconds).toBe(0);
    });

    describe('percentage clamping', () => {
      it('clamps a used percentage above 100', () => {
        const result = normalizeAgentStatus({
          ...claudeStatus,
          usage: { session: { percent: 102, resetsAt: null } },
        }, { now: NOW });
        expect(result.windows[0]).toMatchObject({ used_percent: 100, remaining_percent: 0 });
      });

      it('clamps a negative used percentage', () => {
        const result = normalizeAgentStatus({
          ...codexStatus,
          usage: { weekly: { percentUsed: -3, resetsAt: null } },
        }, { now: NOW });
        expect(result.windows[0]).toMatchObject({ used_percent: 0, remaining_percent: 100 });
      });

      it.each([
        [-1, 100, 0],
        [101, 0, 100],
      ])('clamps a remaining percentage of %p', (usageLeft, used, remaining) => {
        const result = normalizeAgentStatus({
          ...agyStatus,
          usage: { models: [{ model: 'X', usageLeft, cycle: 'sessionAgy' }] },
        }, { now: NOW });
        expect(result.windows[0]).toMatchObject({ used_percent: used, remaining_percent: remaining });
      });
    });
  });

  describe('normalizePace', () => {
    it('returns null without pace data', () => {
      expect(normalizePace({})).toBeNull();
    });

    it('returns null for a non-finite ratio', () => {
      expect(normalizePace({ pace: { paceRatio: Infinity, isWarning: true } })).toBeNull();
    });
  });

  describe('resolveResetsAt', () => {
    it('handles epoch seconds, epoch milliseconds and ISO strings', () => {
      expect(resolveResetsAt(1791100000, null, NOW)).toBe('2026-10-04T07:46:40.000Z');
      expect(resolveResetsAt(1791100000000, null, NOW)).toBe('2026-10-04T07:46:40.000Z');
      expect(resolveResetsAt('2026-10-04T07:46:40+00:00', null, NOW)).toBe('2026-10-04T07:46:40.000Z');
    });

    it('returns null for unparseable strings without a countdown', () => {
      expect(resolveResetsAt('12:20am (Europe/Berlin)', null, NOW)).toBeNull();
      expect(resolveResetsAt(null, null, NOW)).toBeNull();
    });
  });
});

describe('context_window and credits', () => {
  const codexWithBalances = {
    name: 'codex',
    provider: 'codex',
    usageUpdatedAt: LAST_UPDATED,
    usage: {
      fiveHour: null,
      weekly: null,
      model: 'GPT-6-Astra',
      contextWindow: { percentLeft: 25, usedTokens: 198000, totalTokens: 258000 },
      credits: { remaining: 48405, unit: 'credits' },
    },
  };

  it('maps a CLI-reported Codex context window and credit balance', () => {
    const provider = normalizeAgentStatus(codexWithBalances, { now: NOW });

    expect(provider.context_window).toEqual({
      total_tokens: 258000,
      used_tokens: 198000,
      used_percent: 76.74,
      remaining_percent: 23.26,
      model: 'GPT-6-Astra',
      source: 'cli',
    });
    expect(provider.credits).toEqual({ remaining: 48405, unit: 'credits' });
  });

  it('prefers the CLI-reported window over a config-file override', () => {
    const provider = normalizeAgentStatus(codexWithBalances, {
      now: NOW,
      contextWindows: { 'gpt-6-astra': 300000 },
    });

    expect(provider.context_window).toMatchObject({ total_tokens: 258000, source: 'cli' });
  });

  it('applies a config-file override when the CLI reports no window', () => {
    const status = { ...codexWithBalances, usage: { ...codexWithBalances.usage, contextWindow: undefined } };
    const provider = normalizeAgentStatus(status, { now: NOW, contextWindows: { 'gpt-6-astra': 300000 } });

    expect(provider.context_window).toEqual({
      total_tokens: 300000,
      used_tokens: null,
      used_percent: null,
      remaining_percent: null,
      model: 'GPT-6-Astra',
      source: 'override',
    });
  });

  it('looks up a Claude model reported by /status in the known-model table', () => {
    const provider = normalizeAgentStatus({
      ...claudeStatus,
      metadata: { ...claudeStatus.metadata, model: 'claude-opus-5-5' },
    }, { now: NOW });

    expect(provider.context_window).toMatchObject({
      total_tokens: 1000000,
      used_tokens: null,
      model: 'claude-opus-5-5',
      source: 'known-model',
    });
  });

  it('looks up a Claude display name without the claude- prefix', () => {
    const provider = normalizeAgentStatus({
      ...claudeStatus,
      metadata: { ...claudeStatus.metadata, model: 'Opus 5.5' },
    }, { now: NOW });

    expect(provider.context_window).toEqual({
      total_tokens: 1000000,
      used_tokens: null,
      used_percent: null,
      remaining_percent: null,
      model: 'Opus 5.5',
      source: 'known-model',
    });
  });

  it('keeps Claude extra usage out of credits (it is a dollar budget)', () => {
    const provider = normalizeAgentStatus({
      ...claudeStatus,
      usage: { ...claudeStatus.usage, extraUsage: { percent: 10, spent: 5, budget: 50 }, credits: { remaining: 3 } },
    }, { now: NOW });

    expect(provider.credits).toBeNull();
    expect(provider.raw.usage.extraUsage).toMatchObject({ spent: 5, budget: 50 });
  });

  it('reports a known window for a pending agent whose model is already known', () => {
    const provider = normalizeAgentStatus({ name: 'claude', provider: 'claude', usage: null, metadata: { model: 'claude-haiku-4-5' } }, { now: NOW });

    expect(provider.status).toBe('pending');
    expect(provider.context_window).toMatchObject({ total_tokens: 200000, source: 'known-model' });
    expect(provider.credits).toBeNull();
  });

  it('passes context window overrides through normalizeStatus', () => {
    const { providers } = normalizeStatus({
      work: { name: 'agy', provider: 'agy', usage: { models: [] }, metadata: { model: 'Gemini 4 Argon (Medium)' } },
    }, { now: NOW, contextWindows: { 'gemini 4 argon': 2000000 } });

    expect(providers[0].context_window).toMatchObject({ total_tokens: 2000000, source: 'override' });
  });
});
