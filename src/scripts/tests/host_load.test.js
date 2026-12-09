'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { read } = require('../../services/hostLoad.service');

test('bounds, gaps, reboots, per-minute detail, weighted routes and empty state', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'host-load-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const now = 3600*100 + 180;
  const args = { now, dir, hours: 1 };
  assert.equal((await read(args)).latest, null);
  const sample = (at, boot, count) => ({ at, boot, processes: [], routes: [{
    service: 'crm', route: 'agenda', count, errors: 0, rejected: 0, timeouts: 0, ms: 500,
    maxMs: 480, upMs: 350, upCount: count,
  }] });
  await fs.writeFile(path.join(dir,'99.json'), JSON.stringify([sample(now-3600, 'old', 100)]));
  await fs.writeFile(path.join(dir,'100.json'), JSON.stringify([sample(now-180, 'a', 2), sample(now, 'b', 8)]));
  const data = await read(args);
  assert.deepEqual(data.restarts, [now]);
  assert.equal(data.count, 2);
  assert.equal(data.points.length, 3);
  assert.equal(data.routes[0].count, 10);
  assert.equal(data.routes[0].ms, 1000);
  assert.equal((await read({ ...args, minute: now })).routes[0].count, 8);
  assert.equal((await read({ ...args, minute: now-60 })).at, null);
  await assert.rejects(read({ ...args, minute: now-3600 }), {status:400});
  await assert.rejects(read({ ...args, hours: 48 }), {status:400});
});
