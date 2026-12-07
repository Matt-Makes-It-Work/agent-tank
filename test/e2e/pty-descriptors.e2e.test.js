/**
 * End-to-End test for PTY descriptor cleanup on macOS (#107)
 *
 * node-pty 1.1.0 leaked a /dev/ptmx descriptor on every spawn on Darwin
 * (two on a failed spawn), so background polling eventually exhausted the
 * system PTY pool (kern.tty.ptmx_max). This spawns real PTYs and checks the
 * process's /dev/ptmx count returns to baseline.
 *
 * Requirements:
 * - macOS (the leak was in node-pty's Darwin spawn path)
 * - `lsof` available
 */

const { execSync } = require('child_process');

let lsofAvailable = false;
try {
  execSync('which lsof', { stdio: 'ignore' });
  lsofAvailable = true;
} catch {
  lsofAvailable = false;
}

const describeIfDarwin = process.platform === 'darwin' && lsofAvailable ? describe : describe.skip;

function countPtmx() {
  try {
    return parseInt(execSync(`lsof -p ${process.pid} 2>/dev/null | grep -c /dev/ptmx`, { encoding: 'utf-8' }).trim(), 10);
  } catch {
    // grep -c exits 1 when there are no matches
    return 0;
  }
}

describeIfDarwin('PTY descriptor cleanup E2E', () => {
  const SPAWNS = 20;
  let pty;

  beforeAll(() => {
    pty = require('node-pty');
  });

  it('releases /dev/ptmx after successful spawns', async () => {
    const baseline = countPtmx();

    for (let i = 0; i < SPAWNS; i++) {
      const shell = pty.spawn('/bin/echo', ['ok'], { cols: 80, rows: 24 });
      await new Promise((resolve) => shell.onExit(resolve));
    }

    expect(countPtmx()).toBe(baseline);
  }, 30000);

  it('releases /dev/ptmx after failed CLI launches', async () => {
    const baseline = countPtmx();

    for (let i = 0; i < SPAWNS; i++) {
      const shell = pty.spawn('/nonexistent/agent-tank-cli', [], { cols: 80, rows: 24 });
      const { exitCode } = await new Promise((resolve) => shell.onExit(resolve));
      expect(exitCode).not.toBe(0);
    }

    expect(countPtmx()).toBe(baseline);
  }, 30000);
});
