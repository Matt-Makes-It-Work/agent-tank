/**
 * Unit tests for the Pace Evaluator module
 *
 * Tests the calculatePace function that determines if usage is out-pacing
 * the time window and warns users if they are burning through rate limits
 * faster than time is elapsing.
 */

const { calculatePace, formatPaceWarning, evaluatePace, formatEtaString } = require('../../src/pace-evaluator');

describe('PaceEvaluator', () => {
  describe('calculatePace', () => {
    describe('normal pace scenarios', () => {
      it('returns no warning when usage matches time elapsed', () => {
        // 50% usage, 50% time elapsed
        const result = calculatePace({
          usagePercent: 50,
          resetsInSeconds: 2.5 * 60 * 60, // 2.5h remaining of 5h cycle
          cycleDurationSeconds: 5 * 60 * 60 // 5h cycle
        });

        expect(result.paceRatio).toBe(1);
        expect(result.elapsedPercent).toBe(50);
        expect(result.isWarning).toBe(false);
        expect(result.warningMessage).toBeNull();
      });

      it('returns no warning when usage is less than time elapsed', () => {
        // 30% usage, 50% time elapsed (using less than expected)
        const result = calculatePace({
          usagePercent: 30,
          resetsInSeconds: 2.5 * 60 * 60,
          cycleDurationSeconds: 5 * 60 * 60
        });

        expect(result.paceRatio).toBe(0.6);
        expect(result.isWarning).toBe(false);
      });

      it('returns no warning for zero usage', () => {
        const result = calculatePace({
          usagePercent: 0,
          resetsInSeconds: 2 * 60 * 60,
          cycleDurationSeconds: 5 * 60 * 60
        });

        expect(result.paceRatio).toBe(0);
        expect(result.isWarning).toBe(false);
        expect(result.warningMessage).toBeNull();
      });

      it('returns no warning when just under threshold (1.19x pace)', () => {
        // 60% usage, 50% time elapsed = 1.2x pace (right at threshold)
        // Let's test 59.5% usage = 1.19x
        const result = calculatePace({
          usagePercent: 59.5,
          resetsInSeconds: 2.5 * 60 * 60,
          cycleDurationSeconds: 5 * 60 * 60
        });

        expect(result.paceRatio).toBe(1.19);
        expect(result.isWarning).toBe(false);
      });
    });

    describe('warning scenarios', () => {
      it('returns warning when usage exceeds time elapsed by 20%', () => {
        // 60% usage, 50% time elapsed = 1.2x pace
        const result = calculatePace({
          usagePercent: 60,
          resetsInSeconds: 2.5 * 60 * 60,
          cycleDurationSeconds: 5 * 60 * 60
        });

        expect(result.paceRatio).toBe(1.2);
        expect(result.isWarning).toBe(true);
        expect(result.warningMessage).toBe('Using 1.2x faster than sustainable');
      });

      it('returns warning for double pace usage', () => {
        // 80% usage, 40% time elapsed = 2x pace
        const result = calculatePace({
          usagePercent: 80,
          resetsInSeconds: 3 * 60 * 60, // 3h remaining of 5h
          cycleDurationSeconds: 5 * 60 * 60
        });

        expect(result.paceRatio).toBe(2);
        expect(result.isWarning).toBe(true);
        expect(result.warningMessage).toBe('Using 2.0x faster than sustainable');
      });

      it('returns warning for extreme pace (5x)', () => {
        // 50% usage, 10% time elapsed = 5x pace
        const result = calculatePace({
          usagePercent: 50,
          resetsInSeconds: 4.5 * 60 * 60, // 4.5h remaining of 5h
          cycleDurationSeconds: 5 * 60 * 60
        });

        expect(result.paceRatio).toBe(5);
        expect(result.isWarning).toBe(true);
      });
    });

    describe('edge cases', () => {
      it('handles usage at start of cycle (no time elapsed)', () => {
        const result = calculatePace({
          usagePercent: 10,
          resetsInSeconds: 5 * 60 * 60, // Full 5h remaining
          cycleDurationSeconds: 5 * 60 * 60
        });

        expect(result.paceRatio).toBe(Infinity);
        expect(result.elapsedPercent).toBe(0);
        expect(result.isWarning).toBe(true);
        expect(result.warningMessage).toBe('Usage started before time window opened');
      });

      it('handles zero usage at start of cycle', () => {
        const result = calculatePace({
          usagePercent: 0,
          resetsInSeconds: 5 * 60 * 60,
          cycleDurationSeconds: 5 * 60 * 60
        });

        expect(result.paceRatio).toBe(0);
        expect(result.isWarning).toBe(false);
      });

      it('handles 100% usage near end of cycle', () => {
        // 100% usage, 90% time elapsed = ~1.11x pace (acceptable)
        const result = calculatePace({
          usagePercent: 100,
          resetsInSeconds: 30 * 60, // 30m remaining of 5h
          cycleDurationSeconds: 5 * 60 * 60
        });

        expect(result.paceRatio).toBe(1.11);
        expect(result.isWarning).toBe(false);
      });

      it('handles weekly cycle durations', () => {
        // 50% usage, 50% time elapsed (3.5 days in)
        const weeklySeconds = 7 * 24 * 60 * 60;
        const result = calculatePace({
          usagePercent: 50,
          resetsInSeconds: 3.5 * 24 * 60 * 60,
          cycleDurationSeconds: weeklySeconds
        });

        expect(result.paceRatio).toBe(1);
        expect(result.isWarning).toBe(false);
      });
    });

    describe('custom threshold', () => {
      it('uses custom warning threshold', () => {
        // 45% usage, 30% time elapsed = 1.5x pace
        const result = calculatePace({
          usagePercent: 45,
          resetsInSeconds: 3.5 * 60 * 60,
          cycleDurationSeconds: 5 * 60 * 60,
          warningThreshold: 1.5 // Only warn at 1.5x or above
        });

        expect(result.paceRatio).toBe(1.5);
        expect(result.isWarning).toBe(true);
      });

      it('respects stricter threshold', () => {
        // 40% usage, 30% time elapsed = 1.33x pace
        const result = calculatePace({
          usagePercent: 40,
          resetsInSeconds: 3.5 * 60 * 60,
          cycleDurationSeconds: 5 * 60 * 60,
          warningThreshold: 1.1 // Stricter: warn at 1.1x
        });

        expect(result.paceRatio).toBe(1.33);
        expect(result.isWarning).toBe(true);
      });
    });

    describe('invalid inputs', () => {
      it('returns null for missing usagePercent', () => {
        const result = calculatePace({
          resetsInSeconds: 2 * 60 * 60,
          cycleDurationSeconds: 5 * 60 * 60
        });

        expect(result).toBeNull();
      });

      it('returns null for missing resetsInSeconds', () => {
        const result = calculatePace({
          usagePercent: 50,
          cycleDurationSeconds: 5 * 60 * 60
        });

        expect(result).toBeNull();
      });

      it('returns null for missing cycleDurationSeconds', () => {
        const result = calculatePace({
          usagePercent: 50,
          resetsInSeconds: 2 * 60 * 60
        });

        expect(result).toBeNull();
      });

      it('returns null for zero cycleDurationSeconds', () => {
        const result = calculatePace({
          usagePercent: 50,
          resetsInSeconds: 2 * 60 * 60,
          cycleDurationSeconds: 0
        });

        expect(result).toBeNull();
      });

      it('returns null for negative cycleDurationSeconds', () => {
        const result = calculatePace({
          usagePercent: 50,
          resetsInSeconds: 2 * 60 * 60,
          cycleDurationSeconds: -1
        });

        expect(result).toBeNull();
      });

      it('returns null for non-number usagePercent', () => {
        const result = calculatePace({
          usagePercent: '50',
          resetsInSeconds: 2 * 60 * 60,
          cycleDurationSeconds: 5 * 60 * 60
        });

        expect(result).toBeNull();
      });
    });

    describe('rounding', () => {
      it('rounds pace ratio to 2 decimal places', () => {
        // 45% usage, 30% time elapsed = 1.5x pace
        const result = calculatePace({
          usagePercent: 45,
          resetsInSeconds: 3.5 * 60 * 60,
          cycleDurationSeconds: 5 * 60 * 60
        });

        expect(result.paceRatio).toBe(1.5);
        expect(typeof result.paceRatio).toBe('number');
      });

      it('rounds elapsed percent to 2 decimal places', () => {
        // 1h elapsed of 5h = 20%
        const result = calculatePace({
          usagePercent: 25,
          resetsInSeconds: 4 * 60 * 60,
          cycleDurationSeconds: 5 * 60 * 60
        });

        expect(result.elapsedPercent).toBe(20);
      });
    });
  });

  describe('formatPaceWarning', () => {
    it('returns empty string for null pace data', () => {
      const result = formatPaceWarning(null);
      expect(result).toBe('');
    });

    it('returns empty string when no warning', () => {
      const paceData = {
        paceRatio: 0.8,
        isWarning: false,
        warningMessage: null
      };
      const result = formatPaceWarning(paceData);
      expect(result).toBe('');
    });

    it('returns HTML for warning state', () => {
      const paceData = {
        paceRatio: 1.5,
        isWarning: true,
        warningMessage: 'Using 1.5x faster than sustainable'
      };
      const result = formatPaceWarning(paceData);

      expect(result).toContain('class="pace-warning"');
      expect(result).toContain('1.5x pace');
      expect(result).toContain('title="Using 1.5x faster than sustainable"');
      expect(result).toContain('pace-icon');
      expect(result).toContain('&#9888;'); // Warning symbol
    });

    it('adds critical class for 2x or higher pace', () => {
      const paceData = {
        paceRatio: 2.5,
        isWarning: true,
        warningMessage: 'Using 2.5x faster than sustainable'
      };
      const result = formatPaceWarning(paceData);

      expect(result).toContain('pace-critical');
      expect(result).toContain('2.5x pace');
    });

    it('does not add critical class for pace below 2x', () => {
      const paceData = {
        paceRatio: 1.9,
        isWarning: true,
        warningMessage: 'Using 1.9x faster than sustainable'
      };
      const result = formatPaceWarning(paceData);

      expect(result).not.toContain('pace-critical');
      expect(result).toContain('1.9x pace');
    });

    it('formats pace ratio with one decimal place', () => {
      const paceData = {
        paceRatio: 1.23,
        isWarning: true,
        warningMessage: 'Using 1.2x faster than sustainable'
      };
      const result = formatPaceWarning(paceData);

      // toFixed(1) should give "1.2"
      expect(result).toContain('1.2x pace');
    });

    describe('ETA display', () => {
      it('includes ETA when burning fast with etaSeconds', () => {
        const paceData = {
          paceRatio: 1.5,
          isWarning: true,
          isBurningFast: true,
          etaSeconds: 3600, // 1 hour
          warningMessage: 'Using 1.5x faster than sustainable'
        };
        const result = formatPaceWarning(paceData);

        expect(result).toContain('pace-eta');
        expect(result).toContain('runs out in 1h');
      });

      it('includes ETA in tooltip when burning fast', () => {
        const paceData = {
          paceRatio: 2.0,
          isWarning: true,
          isBurningFast: true,
          etaSeconds: 5400, // 1h 30m
          warningMessage: 'Using 2.0x faster than sustainable'
        };
        const result = formatPaceWarning(paceData);

        expect(result).toContain('Runs out in 1h 30m');
      });

      it('does not include ETA when not burning fast', () => {
        const paceData = {
          paceRatio: 1.3,
          isWarning: true,
          isBurningFast: false,
          etaSeconds: null,
          warningMessage: 'Using 1.3x faster than sustainable'
        };
        const result = formatPaceWarning(paceData);

        expect(result).not.toContain('pace-eta');
        expect(result).not.toContain('runs out');
      });

      it('does not include ETA when etaSeconds is null', () => {
        const paceData = {
          paceRatio: 1.5,
          isWarning: true,
          isBurningFast: true,
          etaSeconds: null,
          warningMessage: 'Using 1.5x faster than sustainable'
        };
        const result = formatPaceWarning(paceData);

        expect(result).not.toContain('pace-eta');
      });

      it('shows ETA for isBurningFast even if isWarning is false', () => {
        const paceData = {
          paceRatio: 1.5,
          isWarning: false,
          isBurningFast: true,
          etaSeconds: 7200, // 2 hours
          warningMessage: null
        };
        const result = formatPaceWarning(paceData);

        expect(result).toContain('pace-warning');
        expect(result).toContain('runs out in 2h');
      });
    });
  });

  describe('formatEtaString', () => {
    it('returns empty string for null etaSeconds', () => {
      expect(formatEtaString(null)).toBe('');
    });

    it('returns empty string for undefined etaSeconds', () => {
      expect(formatEtaString(undefined)).toBe('');
    });

    it('returns empty string for negative etaSeconds', () => {
      expect(formatEtaString(-100)).toBe('');
    });

    it('returns "now" for zero etaSeconds', () => {
      expect(formatEtaString(0)).toBe('now');
    });

    it('returns "< 1m" for less than 60 seconds', () => {
      expect(formatEtaString(30)).toBe('< 1m');
      expect(formatEtaString(59)).toBe('< 1m');
    });

    it('formats minutes only', () => {
      expect(formatEtaString(60)).toBe('1m');
      expect(formatEtaString(300)).toBe('5m');
      expect(formatEtaString(45 * 60)).toBe('45m');
    });

    it('formats hours and minutes', () => {
      expect(formatEtaString(3600)).toBe('1h');
      expect(formatEtaString(3600 + 30 * 60)).toBe('1h 30m');
      expect(formatEtaString(2 * 3600 + 15 * 60)).toBe('2h 15m');
    });

    it('formats hours only when minutes are zero', () => {
      expect(formatEtaString(2 * 3600)).toBe('2h');
      expect(formatEtaString(5 * 3600)).toBe('5h');
    });

    it('formats days and hours', () => {
      expect(formatEtaString(24 * 3600)).toBe('1d');
      expect(formatEtaString(24 * 3600 + 5 * 3600)).toBe('1d 5h');
      expect(formatEtaString(3 * 24 * 3600 + 12 * 3600)).toBe('3d 12h');
    });

    it('omits minutes when days are present for readability', () => {
      // When days are present, minutes are omitted for cleaner display
      expect(formatEtaString(2 * 24 * 3600 + 3 * 3600 + 45 * 60)).toBe('2d 3h');
    });

    it('handles large values', () => {
      expect(formatEtaString(7 * 24 * 3600)).toBe('7d');
      expect(formatEtaString(30 * 24 * 3600)).toBe('30d');
    });
  });

  describe('evaluatePace', () => {
    describe('expected percent calculation', () => {
      it('calculates expected percent based on elapsed time', () => {
        // 50% of time elapsed = 50% expected usage
        const result = evaluatePace({
          usagePercent: 30,
          resetsInSeconds: 2.5 * 60 * 60, // 2.5h remaining of 5h
          cycleDurationSeconds: 5 * 60 * 60
        });

        expect(result.expectedPercent).toBe(50);
        expect(result.elapsedPercent).toBe(50);
      });

      it('calculates expected percent at 25% elapsed', () => {
        const result = evaluatePace({
          usagePercent: 25,
          resetsInSeconds: 3.75 * 60 * 60, // 3.75h remaining of 5h
          cycleDurationSeconds: 5 * 60 * 60
        });

        expect(result.expectedPercent).toBe(25);
      });
    });

    describe('burning fast detection', () => {
      it('detects burning fast when usage exceeds expected by threshold', () => {
        // 60% usage, 50% expected = 1.2x pace (at threshold)
        const result = evaluatePace({
          usagePercent: 60,
          resetsInSeconds: 2.5 * 60 * 60,
          cycleDurationSeconds: 5 * 60 * 60
        });

        expect(result.isBurningFast).toBe(true);
        expect(result.paceRatio).toBe(1.2);
        expect(result.deltaPercent).toBe(10); // 60 - 50 = 10
      });

      it('does not flag burning fast when below threshold', () => {
        // 55% usage, 50% expected = 1.1x pace (below 1.2 threshold)
        const result = evaluatePace({
          usagePercent: 55,
          resetsInSeconds: 2.5 * 60 * 60,
          cycleDurationSeconds: 5 * 60 * 60
        });

        expect(result.isBurningFast).toBe(false);
        expect(result.paceRatio).toBe(1.1);
      });

      it('flags burning fast at 2x pace', () => {
        // 80% usage, 40% expected = 2x pace
        const result = evaluatePace({
          usagePercent: 80,
          resetsInSeconds: 3 * 60 * 60, // 3h remaining of 5h = 40% elapsed
          cycleDurationSeconds: 5 * 60 * 60
        });

        expect(result.isBurningFast).toBe(true);
        expect(result.paceRatio).toBe(2);
        expect(result.deltaPercent).toBe(40); // 80 - 40 = 40
      });
    });

    describe('ETA calculation', () => {
      it('calculates ETA when burning fast', () => {
        // 50% usage in 2.5h elapsed (50% of 5h cycle)
        // Burn rate: 50% per 9000 seconds = 0.00555% per second
        // Remaining: 50% / 0.00555 = 9000 seconds to reach 100%
        const result = evaluatePace({
          usagePercent: 50,
          resetsInSeconds: 2.5 * 60 * 60, // 2.5h = 9000s remaining
          cycleDurationSeconds: 5 * 60 * 60
        });

        // 50% usage, 50% time = 1x pace, not burning fast
        expect(result.isBurningFast).toBe(false);
        expect(result.etaSeconds).toBeNull();
      });

      it('calculates ETA for 1.5x pace', () => {
        // 75% usage, 50% time elapsed = 1.5x pace
        // Elapsed: 2.5h = 9000s
        // Burn rate: 75% / 9000s = 0.00833% per second
        // Remaining: 25% / 0.00833 = 3000 seconds
        const result = evaluatePace({
          usagePercent: 75,
          resetsInSeconds: 2.5 * 60 * 60,
          cycleDurationSeconds: 5 * 60 * 60
        });

        expect(result.isBurningFast).toBe(true);
        expect(result.etaSeconds).toBe(3000);
      });

      it('calculates ETA for 2x pace', () => {
        // 80% usage, 40% time elapsed = 2x pace
        // Elapsed: 2h = 7200s
        // Burn rate: 80% / 7200s
        // Remaining: 20% / burn rate
        const result = evaluatePace({
          usagePercent: 80,
          resetsInSeconds: 3 * 60 * 60, // 3h remaining of 5h
          cycleDurationSeconds: 5 * 60 * 60
        });

        // 80% in 7200s => 20% in 1800s
        expect(result.isBurningFast).toBe(true);
        expect(result.etaSeconds).toBe(1800);
      });

      it('returns etaSeconds 0 when already at 100%', () => {
        const result = evaluatePace({
          usagePercent: 100,
          resetsInSeconds: 2 * 60 * 60,
          cycleDurationSeconds: 5 * 60 * 60
        });

        expect(result.etaSeconds).toBe(0);
      });

      it('returns null etaSeconds when not burning fast', () => {
        const result = evaluatePace({
          usagePercent: 30,
          resetsInSeconds: 2.5 * 60 * 60,
          cycleDurationSeconds: 5 * 60 * 60
        });

        expect(result.isBurningFast).toBe(false);
        expect(result.etaSeconds).toBeNull();
      });
    });

    describe('delta percent', () => {
      it('calculates positive delta when ahead of pace', () => {
        // 70% usage, 50% expected
        const result = evaluatePace({
          usagePercent: 70,
          resetsInSeconds: 2.5 * 60 * 60,
          cycleDurationSeconds: 5 * 60 * 60
        });

        expect(result.deltaPercent).toBe(20);
      });

      it('calculates negative delta when behind pace', () => {
        // 30% usage, 50% expected
        const result = evaluatePace({
          usagePercent: 30,
          resetsInSeconds: 2.5 * 60 * 60,
          cycleDurationSeconds: 5 * 60 * 60
        });

        expect(result.deltaPercent).toBe(-20);
      });

      it('calculates zero delta when on pace', () => {
        const result = evaluatePace({
          usagePercent: 50,
          resetsInSeconds: 2.5 * 60 * 60,
          cycleDurationSeconds: 5 * 60 * 60
        });

        expect(result.deltaPercent).toBe(0);
      });
    });

    describe('edge cases', () => {
      it('handles usage at start of cycle', () => {
        const result = evaluatePace({
          usagePercent: 10,
          resetsInSeconds: 5 * 60 * 60, // Full cycle remaining
          cycleDurationSeconds: 5 * 60 * 60
        });

        expect(result.expectedPercent).toBe(0);
        expect(result.elapsedPercent).toBe(0);
        expect(result.isBurningFast).toBe(true);
        expect(result.paceRatio).toBe(Infinity);
        expect(result.etaSeconds).toBeNull();
      });

      it('returns a zero ETA for exhausted usage at the start of a cycle', () => {
        const result = evaluatePace({
          usagePercent: 100,
          resetsInSeconds: 3600,
          cycleDurationSeconds: 3600
        });

        expect(result.etaSeconds).toBe(0);
      });

      it('handles zero usage at start of cycle', () => {
        const result = evaluatePace({
          usagePercent: 0,
          resetsInSeconds: 5 * 60 * 60,
          cycleDurationSeconds: 5 * 60 * 60
        });

        expect(result.isBurningFast).toBe(false);
        expect(result.paceRatio).toBe(0);
        expect(result.etaSeconds).toBeNull();
      });

      it('handles weekly cycle', () => {
        const weeklySeconds = 7 * 24 * 60 * 60;
        // 40% usage, 50% time elapsed = 0.8x pace (under budget)
        const result = evaluatePace({
          usagePercent: 40,
          resetsInSeconds: 3.5 * 24 * 60 * 60,
          cycleDurationSeconds: weeklySeconds
        });

        expect(result.expectedPercent).toBe(50);
        expect(result.isBurningFast).toBe(false);
        expect(result.deltaPercent).toBe(-10);
      });
    });

    describe('invalid inputs', () => {
      it('returns null for missing usagePercent', () => {
        const result = evaluatePace({
          resetsInSeconds: 2 * 60 * 60,
          cycleDurationSeconds: 5 * 60 * 60
        });

        expect(result).toBeNull();
      });

      it('returns null for missing resetsInSeconds', () => {
        const result = evaluatePace({
          usagePercent: 50,
          cycleDurationSeconds: 5 * 60 * 60
        });

        expect(result).toBeNull();
      });

      it('returns null for missing cycleDurationSeconds', () => {
        const result = evaluatePace({
          usagePercent: 50,
          resetsInSeconds: 2 * 60 * 60
        });

        expect(result).toBeNull();
      });

      it('returns null for zero cycleDurationSeconds', () => {
        const result = evaluatePace({
          usagePercent: 50,
          resetsInSeconds: 2 * 60 * 60,
          cycleDurationSeconds: 0
        });

        expect(result).toBeNull();
      });

      it('returns null for negative cycleDurationSeconds', () => {
        const result = evaluatePace({
          usagePercent: 50,
          resetsInSeconds: 2 * 60 * 60,
          cycleDurationSeconds: -1
        });

        expect(result).toBeNull();
      });
    });

    describe('custom threshold', () => {
      it('uses custom warning threshold for isBurningFast', () => {
        // 45% usage, 30% expected = 1.5x pace
        const result = evaluatePace({
          usagePercent: 45,
          resetsInSeconds: 3.5 * 60 * 60, // 70% remaining
          cycleDurationSeconds: 5 * 60 * 60,
          warningThreshold: 1.5
        });

        expect(result.paceRatio).toBe(1.5);
        expect(result.isBurningFast).toBe(true);
      });

      it('respects stricter threshold', () => {
        // 35% usage, 30% expected = ~1.17x pace
        const result = evaluatePace({
          usagePercent: 35,
          resetsInSeconds: 3.5 * 60 * 60,
          cycleDurationSeconds: 5 * 60 * 60,
          warningThreshold: 1.1
        });

        expect(result.isBurningFast).toBe(true);
      });
    });

    describe('rounding', () => {
      it('rounds all percentages to 2 decimal places', () => {
        const result = evaluatePace({
          usagePercent: 33.333,
          resetsInSeconds: 3 * 60 * 60 + 20 * 60, // 3h 20m remaining of 5h
          cycleDurationSeconds: 5 * 60 * 60
        });

        // All values should be rounded to 2 decimal places
        expect(Number.isInteger(result.expectedPercent * 100)).toBe(true);
        expect(Number.isInteger(result.elapsedPercent * 100)).toBe(true);
        expect(Number.isInteger(result.deltaPercent * 100)).toBe(true);
      });
    });
  });
});
