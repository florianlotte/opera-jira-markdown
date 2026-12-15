// Automatic sync: runs the selection when due, never while locked or busy.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadDashboard } from './helpers.js';

/** Dashboard with downloads enabled, the sync on, and run() replaced by a recorder. */
async function syncing(result = { success: 2, skipped: 5, failed: 0, stopReason: '', error: '' }) {
  const d = await loadDashboard();
  d.window.runs = [];
  d.window.fakeResult = result;
  d.run(`downloadsEnabled = true;
    $('autoSync').disabled = false;
    $('autoSync').checked = true;
    run = async (mode, options) => { runs.push([mode, options.auto]); return globalThis.fakeResult; };`);
  return d;
}

test('runs the selection at once, then waits for the interval', async () => {
  const { window, run } = await syncing();
  run("$('syncMinutes').value = '10'");
  await run('syncTick()');
  assert.equal(JSON.stringify(window.runs), '[["query",true]]');
  const wait = run('nextSyncAt') - Date.now();
  assert.ok(wait > 9.9 * 60 * 1000 && wait <= 10 * 60 * 1000);
  await run('syncTick()');
  assert.equal(window.runs.length, 1);
  assert.equal(run('autoExported'), 2);
  assert.match(run("$('syncState').textContent"), /2 written, 5 unchanged, 0 failed/);
});

test('does nothing while downloads are locked or another export runs', async () => {
  const { window, run } = await syncing();
  run('active = true');
  await run('syncTick()');
  run('active = false; downloadsEnabled = false');
  await run('syncTick()');
  assert.equal(window.runs.length, 0);
});

test('stops and notifies when the session expired during a sync', async () => {
  const { window, run } = await syncing({
    success: 0,
    skipped: 0,
    failed: 0,
    stopReason: '',
    error: 'Redirected to the sign-in page',
  });
  // The real run() locks downloads on a session error.
  run(`const recorded = run;
    run = async (...a) => { const r = await recorded(...a); downloadsEnabled = false; return r; };`);
  await run('syncTick()');
  assert.equal(window.notified.length, 1);
  assert.match(window.notified[0].message, /sign-in page/);
  assert.equal(run('toolbarStatus().state'), 'error');
});
