// Client-side JavaScript helpers for auto-refresh system
// These helper functions are injected into the client-side code

const { CYCLE_DURATIONS } = require('./usage-formatters');

const colorHelpers = `
    // Color helper functions (mirrored from server-side usage-formatters.js)
    function getColorClassFromPercent(value) {
      if (value < 50) return 'high';
      if (value < 80) return 'medium';
      return 'low';
    }

    function getStatusDotClassFromPercent(value) {
      if (value <= 50) return 'status-green';
      if (value <= 80) return 'status-yellow';
      return 'status-red';
    }

    function getProgressColorFromPercent(value) {
      if (value < 50) return '#48bb78';
      if (value < 80) return '#ecc94b';
      return '#e53e3e';
    }
`;

const timeHelpers = `
    // Parse "Resets in" time string to seconds (mirrored from server-side)
    function parseResetsInToSeconds(resetsIn) {
      if (!resetsIn || typeof resetsIn !== 'string') return null;
      let totalSeconds = 0;
      const dayMatch = resetsIn.match(/(\\d+)\\s*d(?:ay)?s?/i);
      const hourMatch = resetsIn.match(/(\\d+)\\s*h(?:our)?s?/i);
      const minMatch = resetsIn.match(/(\\d+)\\s*m(?:in(?:ute)?)?s?/i);
      const secMatch = resetsIn.match(/(\\d+)\\s*s(?:ec(?:ond)?)?s?/i);
      if (dayMatch) totalSeconds += parseInt(dayMatch[1], 10) * 24 * 60 * 60;
      if (hourMatch) totalSeconds += parseInt(hourMatch[1], 10) * 60 * 60;
      if (minMatch) totalSeconds += parseInt(minMatch[1], 10) * 60;
      if (secMatch) totalSeconds += parseInt(secMatch[1], 10);
      return totalSeconds > 0 ? totalSeconds : null;
    }

    const CYCLE_DURATIONS = ${JSON.stringify(CYCLE_DURATIONS)};
`;

const metricExtractors = `
    // Extract metrics from Claude usage data
    function extractClaudeMetrics(usage, agentId = 'claude') {
      const metrics = [];
      const sections = [
        { data: usage.session, label: 'Session', cycle: 'session' },
        { data: usage.weeklyAll, label: 'Weekly (all)', cycle: 'weekly' },
        { data: usage.weeklyFable, label: 'Weekly (Fable)', cycle: 'weekly' },
        { data: usage.weekly, label: 'Weekly', cycle: 'weekly' }
      ];
      for (const { data, label, cycle } of sections) {
        if (data) {
          const metricId = \`\${agentId}-\${label.toLowerCase().replace(/[^a-z0-9]/g, '-')}\`;
          metrics.push({
            metricId,
            agent: agentId,
            label,
            percent: data.percent ?? 0,
            resetsIn: data.resetsIn || '',
            resetsAt: data.resetsAt || '',
            cycle
          });
        }
      }
      return metrics;
    }

    // Extract metrics from Antigravity usage data
    function extractAgyMetrics(usage, agentId = 'agy') {
      const metrics = [];
      if (usage.models && usage.models.length > 0) {
        for (const model of usage.models) {
          const modelName = model.model;
          const metricId = \`\${agentId}-\${modelName.toLowerCase().replace(/[^a-z0-9]/g, '-')}\`;
          metrics.push({
            metricId,
            agent: agentId,
            label: modelName,
            percent: model.percentUsed ?? 0,
            resetsIn: model.resetsIn || '',
            resetsAt: model.resetsAt || '',
            cycle: model.cycle || 'sessionAgy'
          });
        }
      }
      return metrics;
    }

    function extractGrokMetrics(usage, agentId) {
      const window = usage.weekly || usage.monthly;
      if (!window) return [];
      const { label, percentUsed, cycle, resetsIn, resetsAt } = window;
      return [{
        metricId: \`\${agentId}-\${label.toLowerCase().replace(/[^a-z0-9]/g, '-')}\`,
        agent: agentId, label, cycle, percent: percentUsed,
        resetOptions: { cycleDurationSeconds: window.cycleDurationSeconds, paceData: window.paceEval },
        resetsIn: resetsIn || '', resetsAt: resetsAt || ''
      }];
    }

    // Extract metrics from Codex usage data
    function extractCodexMetrics(usage, agentId = 'codex') {
      const metrics = [];
      const models = [];
      if (usage.fiveHour || usage.weekly) {
        models.push({ name: usage.model || 'Default', fiveHour: usage.fiveHour, weekly: usage.weekly });
      }
      if (usage.modelLimits) {
        models.push(...usage.modelLimits);
      }
      for (const ml of models) {
        const modelSlug = ml.name.toLowerCase().replace(/[^a-z0-9]/g, '-');
        if (ml.fiveHour) {
          metrics.push({
            metricId: \`\${agentId}-\${modelSlug}-5h\`,
            agent: agentId,
            label: '5h limit',
            modelName: ml.name,
            percent: ml.fiveHour.percentUsed ?? 0,
            resetsIn: ml.fiveHour.resetsIn || '',
            resetsAt: ml.fiveHour.resetsAt || '',
            cycle: 'fiveHour'
          });
        }
        if (ml.weekly) {
          metrics.push({
            metricId: \`\${agentId}-\${modelSlug}-weekly\`,
            agent: agentId,
            label: 'Weekly',
            modelName: ml.name,
            percent: ml.weekly.percentUsed ?? 0,
            resetsIn: ml.weekly.resetsIn || '',
            resetsAt: ml.weekly.resetsAt || '',
            cycle: 'weekly'
          });
        }
      }
      return metrics;
    }
`;

module.exports = {
  colorHelpers,
  timeHelpers,
  metricExtractors
};
