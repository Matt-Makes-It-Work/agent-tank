const { trackIcon } = require('./icons');
const { formatPaceWarning } = require('./pace-evaluator');

// Cycle duration constants in seconds
const CYCLE_DURATIONS = {
  session: 5 * 60 * 60,        // 5 hours = 18000 seconds
  sessionAgy: 24 * 60 * 60, // 24 hours = 86400 seconds
  monthly: 30 * 24 * 60 * 60,
  weekly: 7 * 24 * 60 * 60,    // 7 days = 604800 seconds
  fiveHour: 5 * 60 * 60        // 5 hours = 18000 seconds
};

// Parse "Resets in" time string to seconds
function parseResetsInToSeconds(resetsIn) {
  if (!resetsIn || typeof resetsIn !== 'string') return null;

  let totalSeconds = 0;

  // Match patterns like "2h 30m", "5 hours", "3d 12h", "45 minutes", etc.
  const dayMatch = resetsIn.match(/(\d+)\s*d(?:ay)?s?/i);
  const hourMatch = resetsIn.match(/(\d+)\s*h(?:our)?s?/i);
  const minMatch = resetsIn.match(/(\d+)\s*m(?:in(?:ute)?)?s?/i);
  const secMatch = resetsIn.match(/(\d+)\s*s(?:ec(?:ond)?)?s?/i);

  if (dayMatch) totalSeconds += parseInt(dayMatch[1], 10) * 24 * 60 * 60;
  if (hourMatch) totalSeconds += parseInt(hourMatch[1], 10) * 60 * 60;
  if (minMatch) totalSeconds += parseInt(minMatch[1], 10) * 60;
  if (secMatch) totalSeconds += parseInt(secMatch[1], 10);

  return totalSeconds > 0 ? totalSeconds : null;
}

// Helper to determine color class based on usage percentage
function getColorClass(value, isUsed) {
  if (isUsed) {
    if (value < 50) return 'high';
    if (value < 80) return 'medium';
    return 'low';
  }
  if (value > 50) return 'high';
  if (value > 20) return 'medium';
  return 'low';
}

// Helper to determine status dot class based on value
function getStatusDotClass(value) {
  if (value <= 50) return 'status-green';
  if (value <= 80) return 'status-yellow';
  return 'status-red';
}

function resetInfoItem(resetsIn, originalValue, cycleType, options = {}) {
  const { paceData = null } = options;
  // Always render the wrapper so XHR updates can show/hide it dynamically.
  // Hidden only when there is no reset information to show.
  const hidden = resetsIn ? '' : ' style="display:none"';
  const tooltip = originalValue ? ` title="${originalValue}"` : '';

  // Calculate elapsed time progress bar
  let timeProgressHtml = '';
  const resetsInSeconds = parseResetsInToSeconds(resetsIn);
  const cycleDuration = options.cycleDurationSeconds ?? CYCLE_DURATIONS[cycleType];

  if (resetsInSeconds !== null && cycleDuration) {
    const elapsedSeconds = cycleDuration - resetsInSeconds;
    const elapsedPercent = Math.min(100, Math.max(0, (elapsedSeconds / cycleDuration) * 100));

    timeProgressHtml = `<div class="time-progress-bar" title="Time elapsed in cycle: ${Math.round(elapsedPercent)}%">
      <div class="time-progress-fill" style="width: ${elapsedPercent}%;"></div>
    </div>`;
  }

  // Add pace warning if applicable
  const paceWarningHtml = formatPaceWarning(paceData);

  return `<div class="reset-info-wrapper"${hidden}>
    <div class="usage-item reset-info"${tooltip}><span class="usage-label">↳ Resets in</span><span class="usage-value">${resetsIn || ''}${paceWarningHtml}</span></div>
    ${timeProgressHtml}
  </div>`;
}

function usageItem(label, value, suffix, options = {}) {
  const { isUsed = true, isZero = false, isModelName = false, isNestedMetric = false, agentName = '', resetsIn = '', metricId = '' } = options;
  const colorClass = getColorClass(value, isUsed);
  const progressPercent = isUsed ? value : (100 - value);
  const progressColor = colorClass === 'high' ? '#48bb78' : colorClass === 'medium' ? '#ecc94b' : '#e53e3e';
  const zeroClass = isZero ? ' zero-usage' : '';
  const nestedClass = isNestedMetric ? ' nested-metric' : '';
  const statusDotClass = getStatusDotClass(value);
  // All usage items now have status dots (LEDs) for unified monitoring station look
  const labelHtml = `<span class="usage-label${isModelName ? ' model-name' : ''}"><span class="status-dot ${statusDotClass}"></span>${label}</span>`;

  // Generate unique metric ID for tracking
  const trackingId = metricId || `${agentName}-${label.toLowerCase().replace(/[^a-z0-9]/g, '-')}`;

  // Track button with data attributes for client-side tracking
  const trackButton = `<button class="track-btn"
    data-metric-id="${trackingId}"
    data-agent="${agentName}"
    data-label="${label}"
    data-percent="${value}"
    data-color="${progressColor}"
    data-resets-in="${resetsIn}"${options.resetsAt ? ` data-resets-at="${options.resetsAt}"` : ''}
    onclick="event.stopPropagation(); toggleTracking(this)"
    title="Track this metric in tab">${trackIcon}</button>`;

  return `
    <div class="usage-item${zeroClass}${nestedClass} trackable"
      data-metric-id="${trackingId}"
      data-agent="${agentName}"
      data-label="${label}"
      data-percent="${value}"
      data-color="${progressColor}"
      data-resets-in="${resetsIn}"
      onclick="toggleTrackingFromRow(this)"
      title="Click to track this metric">
      ${labelHtml}
      <span class="usage-value ${colorClass}"><span class="usage-percent">${value}</span><span class="usage-suffix">${suffix}</span>${trackButton}</span>
    </div>
    <div class="progress-bar${zeroClass}${nestedClass}">
      <div class="progress-fill" style="width: ${progressPercent}%; background: ${progressColor};"></div>
    </div>
  `;
}

function formatClaudeUsage(usage, agentId = 'claude') {
  let html = '';
  const sections = [
    { data: usage.session, label: 'Session', cycle: 'session' },
    { data: usage.weeklyAll, label: 'Weekly (all)', cycle: 'weekly' },
    { data: usage.weeklyFable, label: 'Weekly (Fable)', cycle: 'weekly' },
    { data: usage.weekly, label: 'Weekly', cycle: 'weekly' },
  ];
  for (const { data, label, cycle } of sections) {
    if (data) {
      const percent = data.percent ?? 0;
      const isZero = percent === 0;
      const resetsIn = data.resetsIn || '';

      // Use pre-calculated pace data from the usage object
      const paceData = data.pace || null;

      html += '<div class="model-container">';
      html += usageItem(label, percent, '% used', { isZero, agentName: agentId, resetsIn });
      html += resetInfoItem(data.resetsIn, data.resetsAt, cycle, { isZero, paceData });
      html += '</div>';
    }
  }
  // Extra usage (paid overage budget)
  if (usage.extraUsage) {
    const extra = usage.extraUsage;
    const percent = extra.percent ?? 0;
    const isZero = percent === 0;
    const resetsIn = extra.resetsIn || '';

    // Use pre-calculated pace data from the usage object
    const paceData = extra.pace || null;

    const spentLabel = extra.spent != null && extra.budget != null
      ? `$${extra.spent.toFixed(2)} / $${extra.budget.toFixed(2)}`
      : '';
    html += '<div class="model-container">';
    html += usageItem('Extra', percent, '% used', { isZero, agentName: agentId, resetsIn });
    if (spentLabel) {
      html += `<div class="usage-item reset-info"><span class="usage-label">↳ Budget</span><span class="usage-value">${spentLabel}</span></div>`;
    }
    html += resetInfoItem(extra.resetsIn, extra.resetsAt, 'weekly', { isZero, paceData });
    html += '</div>';
  }
  return html;
}

function formatAgyUsage(usage, agentId = 'agy') {
  let html = '';
  if (usage.models && usage.models.length > 0) {
    for (const model of usage.models) {
      const percent = model.percentUsed ?? 0;
      const isZero = percent === 0;
      const modelName = model.model;
      const resetsIn = model.resetsIn || '';

      // Use pre-calculated pace data from the usage object
      const paceData = model.pace || null;

      html += '<div class="model-container">';
      html += usageItem(modelName, percent, '% used', { isZero, isModelName: true, agentName: agentId, resetsIn });
      // Weekly and five-hour limits share this list, so each entry carries the
      // cycle its countdown belongs to; older payloads have no cycle field.
      html += resetInfoItem(model.resetsIn, model.resetsAt || null, model.cycle || 'sessionAgy', { isZero, paceData });
      html += '</div>';
    }
  }
  return html;
}

// Colons cannot occur in configured account IDs or other providers' metric slugs.
function grokMetricId(agentId, cycle) {
  return `grok:${agentId}:${cycle}`;
}

function formatGrokUsage(usage, agentId) {
  const window = usage.weekly || usage.monthly;
  if (!window) return '';
  const { label, cycle, percentUsed, resetsIn, resetsAt, paceEval } = window;
  return '<div class="model-container">' +
    usageItem(label, percentUsed, '% used', { agentName: agentId, metricId: grokMetricId(agentId, cycle), resetsIn, resetsAt, isZero: percentUsed === 0 }) +
    resetInfoItem(resetsIn, resetsAt, cycle, { paceData: paceEval, cycleDurationSeconds: window.cycleDurationSeconds }) +
    '</div>';
}

function formatCodexUsage(usage, agentId = 'codex') {
  let html = '';
  const models = [];
  if (usage.fiveHour || usage.weekly) {
    models.push({ name: usage.model || 'Default', fiveHour: usage.fiveHour, weekly: usage.weekly });
  }
  if (usage.modelLimits) {
    models.push(...usage.modelLimits);
  }
  for (const ml of models) {
    // Use model-subheading class for Codex models to create visual grouping (keeps ALL CAPS)
    // CSS :first-child handles the first item styling automatically
    const modelSlug = ml.name.toLowerCase().replace(/[^a-z0-9]/g, '-');
    html += `<div class="usage-item model-subheading"><span class="usage-label">${ml.name.toUpperCase()}</span></div>`;
    if (ml.fiveHour) {
      const fiveHourPercent = ml.fiveHour.percentUsed ?? 0;
      const isZero = fiveHourPercent === 0;
      const resetsIn = ml.fiveHour.resetsIn || '';

      // Use pre-calculated pace data from the usage object
      const paceData = ml.fiveHour.pace || null;

      html += '<div class="model-container nested-container">';
      html += usageItem('5h limit', fiveHourPercent, '% used', { isZero, isNestedMetric: true, agentName: agentId, resetsIn, metricId: `${agentId}-${modelSlug}-5h` });
      html += resetInfoItem(ml.fiveHour.resetsIn, ml.fiveHour.resetsAt, 'fiveHour', { isZero, paceData });
      html += '</div>';
    }
    if (ml.weekly) {
      const weeklyPercent = ml.weekly.percentUsed ?? 0;
      const isZero = weeklyPercent === 0;
      const resetsIn = ml.weekly.resetsIn || '';

      // Use pre-calculated pace data from the usage object
      const paceData = ml.weekly.pace || null;

      html += '<div class="model-container nested-container">';
      html += usageItem('Weekly', weeklyPercent, '% used', { isZero, isNestedMetric: true, agentName: agentId, resetsIn, metricId: `${agentId}-${modelSlug}-weekly` });
      html += resetInfoItem(ml.weekly.resetsIn, ml.weekly.resetsAt, 'weekly', { isZero, paceData });
      html += '</div>';
    }
  }
  return html;
}

/**
 * Inner HTML for a card's context-window and credits rows.
 *
 * Self-contained (no closures or module references) because the client-side
 * auto-refresh script embeds this function's source via toString() to redraw
 * the rows after an XHR refresh; keep it that way.
 *
 * @param {Object|null} contextWindow - Canonical `context_window`
 * @param {Object|null} credits - Canonical `credits`
 * @returns {string} Empty string when there is nothing to show
 */
function renderUsageExtras(contextWindow, credits) {
  function esc(value) {
    return String(value).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
  }
  function tokens(count) {
    if (count >= 1e6) return (Math.round(count / 1e5) / 10) + 'M';
    if (count >= 1e3) return Math.round(count / 1e3) + 'K';
    return String(count);
  }
  let html = '';
  if (contextWindow && typeof contextWindow.total_tokens === 'number') {
    const sources = { cli: 'reported by the CLI', override: 'from the config file', 'known-model': 'known model window' };
    const title = esc((contextWindow.model ? contextWindow.model + ': ' : '') + (sources[contextWindow.source] || contextWindow.source));
    const used = contextWindow.used_percent;
    html += '<div class="model-container context-window-row">';
    if (typeof used === 'number') {
      const color = used < 50 ? '#48bb78' : used < 80 ? '#ecc94b' : '#e53e3e';
      const colorClass = used < 50 ? 'high' : used < 80 ? 'medium' : 'low';
      html += '<div class="usage-item" title="' + title + '"><span class="usage-label">Context window</span>' +
        '<span class="usage-value ' + colorClass + '"><span class="usage-percent">' + Math.round(used) + '</span><span class="usage-suffix">% used</span></span></div>';
      html += '<div class="progress-bar"><div class="progress-fill" style="width: ' + Math.min(100, Math.max(0, used)) + '%; background: ' + color + ';"></div></div>';
      const usedTokens = typeof contextWindow.used_tokens === 'number' ? tokens(contextWindow.used_tokens) + ' / ' : '';
      html += '<div class="usage-item reset-info"><span class="usage-label">↳ Tokens</span><span class="usage-value">' + usedTokens + tokens(contextWindow.total_tokens) + '</span></div>';
    } else {
      html += '<div class="usage-item" title="' + title + '"><span class="usage-label">Context window</span>' +
        '<span class="usage-value">' + tokens(contextWindow.total_tokens) + ' tokens</span></div>';
    }
    html += '</div>';
  }
  if (credits && typeof credits.remaining === 'number') {
    html += '<div class="model-container credits-row"><div class="usage-item"><span class="usage-label">Credits</span>' +
      '<span class="usage-value">' + esc(credits.remaining.toLocaleString('en-US')) + ' ' + esc(credits.unit || 'credits') + '</span></div></div>';
  }
  return html;
}

/**
 * Container for a card's context-window and credits rows. Always rendered
 * (hidden when empty) so an XHR refresh can fill it in later.
 * @param {string} agentId - Configured agent id
 * @param {Object|null} contextWindow - Canonical `context_window`
 * @param {Object|null} credits - Canonical `credits`
 * @returns {string}
 */
function formatUsageExtras(agentId, contextWindow, credits) {
  const inner = renderUsageExtras(contextWindow, credits);
  const hidden = inner ? '' : ' style="display:none"';
  const id = String(agentId).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
  return `<div class="usage-extras" data-agent-id="${id}"${hidden}>${inner}</div>`;
}

function formatUsage(agentName, usage, options = {}) {
  if (!usage) {
    return '<p class="usage-item">No data available</p>';
  }

  const formatters = { claude: formatClaudeUsage, agy: formatAgyUsage, codex: formatCodexUsage, grok: formatGrokUsage };
  const formatter = formatters[agentName];
  const html = formatter ? formatter(usage, options.agentId || agentName) : '';

  return html || '<p class="usage-item">No usage data</p>';
}

module.exports = {
  formatUsage,
  formatClaudeUsage,
  grokMetricId,
  formatGrokUsage,
  getColorClass,
  getStatusDotClass,
  formatAgyUsage,
  formatCodexUsage,
  formatUsageExtras,
  renderUsageExtras,
  usageItem,
  resetInfoItem,
  parseResetsInToSeconds,
  CYCLE_DURATIONS
};
