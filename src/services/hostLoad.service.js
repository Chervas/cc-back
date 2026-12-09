'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const directory = '/var/lib/clinicaclick-host-load';

async function readHour(dir, hour) {
  try {
    return JSON.parse(await fs.readFile(path.join(dir, hour + '.json'), 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

function sumRoutes(samples) {
  const sums = new Map();
  for (const sample of samples) {
    for (const route of sample.routes) {
      const key = route.service + '/' + route.route;
      if (!sums.has(key)) sums.set(key, { ...route });
      else {
        const sum = sums.get(key);
        for (const col of ['count', 'rejected', 'errors', 'timeouts', 'ms', 'upMs', 'upCount']) sum[col] += route[col];
        sum.maxMs = Math.max(sum.maxMs, route.maxMs);
      }
    }
  }
  return [...sums.values()].sort((a, b) => b.timeouts-a.timeouts || b.errors-a.errors || b.maxMs-a.maxMs || b.count-a.count);
}

async function read({ hours = 1, minute = null, now = Math.floor(Date.now()/1000), dir = directory }) {
  const after = now - hours * 3600;
  if (![1, 6, 24].includes(hours) || (minute !== null &&
      (!Number.isSafeInteger(minute) || minute % 60 !== 0 || minute <= after || minute > now))) {
    throw Object.assign(new Error('invalid range'), { status: 400 });
  }
  const first = Math.floor((minute ?? after)/3600);
  const last = Math.floor((minute ?? now)/3600);
  const chunks = await Promise.all(Array.from({ length: last-first+1 }, (_, index) => readHour(dir, first+index)));
  const samples = chunks.flat().filter(s => s.at > after && s.at <= now && (minute === null || minute === s.at));
  const latest = samples[samples.length-1];
  if (minute !== null) {
    return { at: latest?.at ?? null, processes: latest?.processes || [], routes: sumRoutes(samples) };
  }
  let previous;
  const points = [];
  const restarts = [];
  for (const sample of samples) {
    const { at, cpu, ioWait, ramGiB, swapGiB, memoryPressure, ioPressure, swapMiBps, readMiBps, writeMiBps, diskFreeGiB } = sample;
    if (previous && (at - previous.at > 60 || sample.boot !== previous.boot)) {
      points.push({ at: previous.at + Math.min(30, (at-previous.at)/2) });
      if (sample.boot !== previous.boot) restarts.push(at);
    }
    const routeCount = sample.routes.reduce((sum, r) => sum + r.count, 0);
    const ms = sample.routes.reduce((sum, r) => sum + r.ms, 0);
    const errors = sample.routes.reduce((sum, r) => sum + r.errors, 0);
    const timeouts = sample.routes.reduce((sum, r) => sum + r.timeouts, 0);
    points.push({ at, cpu, ioWait, ramGiB, swapGiB, memoryPressure, ioPressure, swapMiBps, readMiBps, writeMiBps, diskFreeGiB,
      requests: sample.partial ? null : routeCount, latencyMs: routeCount ? Math.round(ms/routeCount) : null,
      errors: sample.partial ? null : errors, timeouts: sample.partial ? null : timeouts });
    previous = sample;
  }
  return { now, hours, count: samples.length, restarts, points, routes: sumRoutes(samples),
    latest: latest ? { at: latest.at, totalGiB: latest.totalGiB, processes: latest.processes } : null };
}

module.exports = { read };
