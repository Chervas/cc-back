#!/usr/bin/python3
"""Minute-level host and HTTP measurements. Input is an allowlisted local syslog stream."""
import json
import os
import re
import select
import socket
import time
from pathlib import Path

STATE = Path('/var/lib/clinicaclick-host-load')
PROC = Path('/proc')
GIB = 1024 ** 3
HISTORY = 24 * 3600
ROUTES = {'conversations', 'messages', 'whatsapp', 'agenda', 'availability', 'intake',
          'permissions', 'notifications', 'marketing', 'other'}
PROCESS_NAMES = {'mysqld': 'MySQL', 'node': 'Node.js', 'nginx': 'Nginx', 'ng': 'Angular', 'mainthread': 'MainThread', 'npm': 'npm',
                 'pnpm': 'pnpm', 'esbuild': 'esbuild', 'chrom': 'Chromium',
                 'redis': 'Redis', 'codex': 'Codex', 'python': 'Python', 'systemd': 'systemd',
                 'kworker': 'Kernel', 'kswapd': 'Swap', 'rg': 'ripgrep', 'git': 'Git'}
EVENT = re.compile(rb'ccload: (crm|gateway) ([a-z]+) ([1-5]\d\d) ([\d.]{1,14}) ([\d.]{1,14}|-)$')


def read_counters():
    cpu = [int(x) for x in (PROC / 'stat').read_text().splitlines()[0].split()[1:9]]
    mem = {p[0].rstrip(':'): int(p[1]) for p in (l.split() for l in (PROC / 'meminfo').read_text().splitlines())}
    vm = dict(l.split() for l in (PROC / 'vmstat').read_text().splitlines())
    pressure = {}
    for kind in ('memory', 'io'):
        try:
            values = (PROC / 'pressure' / kind).read_text().splitlines()[0].split()[1:]
            pressure[kind] = int(dict(v.split('=') for v in values)['total'])
        except (OSError, KeyError, IndexError):
            pressure[kind] = None
    processes = {}
    page = os.sysconf('SC_PAGE_SIZE')
    for pid in os.listdir(PROC):
        if not pid.isdigit():
            continue
        try:
            head, tail = (PROC / pid / 'stat').read_text().rsplit(') ', 1)
            fields = tail.split()
            comm = head.split(' (', 1)[1].lower()
            label = next((name for prefix, name in PROCESS_NAMES.items() if comm.startswith(prefix)), 'Otro proceso')
            processes[(int(pid), fields[19])] = (label, int(fields[11]) + int(fields[12]), int(fields[21]) * page)
        except (OSError, ValueError, IndexError, UnicodeError):
            continue
    root = os.stat('/').st_dev
    disk = Path('/sys/dev/block/%d:%d/stat' % (os.major(root), os.minor(root)))
    try:
        counters = disk.read_text().split()
        sectors = (int(counters[2]), int(counters[6]))
    except (OSError, ValueError, IndexError):
        sectors = None
    fs = os.statvfs('/')
    return dict(diskFreeGiB=round(fs.f_bavail*fs.f_frsize/GIB, 2), sectors=sectors, cpu=cpu, mem=mem, pressure=pressure, processes=processes, monotonic=time.monotonic(),
                swap_pages=int(vm['pswpin']) + int(vm['pswpout']))


def snapshot(current, previous):
    mem = current['mem']
    data = dict(ramGiB=round(mem['MemAvailable'] / 1048576, 3), totalGiB=round(mem['MemTotal'] / 1048576, 3),
                swapGiB=round((mem['SwapTotal'] - mem['SwapFree']) / 1048576, 3),
                diskFreeGiB=current['diskFreeGiB'], readMiBps=None, writeMiBps=None,
                cpu=None, ioWait=None, memoryPressure=None, ioPressure=None, swapMiBps=None)
    elapsed = current['monotonic'] - previous['monotonic'] if previous else 0
    valid = previous and 0 < elapsed <= 100
    if valid:
        diff = [a-b for a, b in zip(current['cpu'], previous['cpu'])]
        total = sum(diff)
        if total > 0:
            data['cpu'] = round(100 * (total-diff[3]-diff[4]) / total, 2)
            data['ioWait'] = round(100 * max(0, diff[4]) / total, 2)
        for key, name in (('memory', 'memoryPressure'), ('io', 'ioPressure')):
            now, old = current['pressure'][key], previous['pressure'][key]
            if now is not None and old is not None:
                data[name] = round(min(100, max(0, now-old) / (elapsed*10000)), 2)
        if current['sectors'] is not None and previous['sectors'] is not None:
            for index, key in enumerate(('readMiBps', 'writeMiBps')):
                delta = current['sectors'][index] - previous['sectors'][index]
                data[key] = round(max(0, delta) / 2048 / elapsed, 3)
        pages = max(0, current['swap_pages'] - previous['swap_pages'])
        data['swapMiBps'] = round(pages * os.sysconf('SC_PAGE_SIZE') / elapsed / 1048576, 3)
    ranked = []
    ticks = os.sysconf('SC_CLK_TCK')
    for identity, (name, tick, rss) in current['processes'].items():
        old = previous['processes'].get(identity) if valid else None
        pc = round(100 * max(0, tick-old[1]) / (ticks * elapsed), 1) if old else None
        ranked.append(dict(pid=identity[0], name=name, cpu=pc, rss=round(rss/1048576, 1)))
    top = sorted(ranked, key=lambda x: x['rss'], reverse=True)[:5]
    by_pid = {r['pid']: r for r in top}
    for r in sorted(ranked, key=lambda x: x['cpu'] or 0, reverse=True)[:5]:
        if r['cpu']:
            by_pid[r['pid']] = r
    data['processes'] = list(by_pid.values())
    return data


def aggregate(payload, routes):
    match = EVENT.search(payload.rstrip())
    if not match:
        return
    service, route, status, duration, upstream = (v.decode() for v in match.groups())
    if route not in ROUTES:
        return
    try:
        ms = round(float(duration) * 1000)
        up = None if upstream == '-' else round(float(upstream) * 1000)
    except ValueError:
        return
    row = routes.setdefault((service, route), dict(service=service, route=route, count=0, rejected=0,
                            errors=0, timeouts=0, ms=0, maxMs=0, upCount=0, upMs=0))
    row['count'] += 1
    row['rejected'] += status.startswith('4')
    row['errors'] += status.startswith('5')
    row['timeouts'] += status == '504'
    row['ms'] += ms
    row['maxMs'] = max(row['maxMs'], ms)
    if up is not None:
        row['upCount'] += 1
        row['upMs'] += up


def load_file(path):
    if not path.exists():
        return []
    return json.loads(path.read_text())


def replace_file(path, rows):
    tmp = path.with_suffix('.tmp')
    with tmp.open('w') as stream:
        json.dump(rows, stream, separators=(',', ':'), allow_nan=False)
        stream.flush()
        os.fsync(stream.fileno())
    os.replace(tmp, path)


def persist(directory, now, row=None):
    """Atomic hour files. Trim the partially expired hour as well as complete hours."""
    cutoff = now - HISTORY
    for path in directory.glob('*.json'):
        if not path.stem.isdigit():
            continue
        hour = int(path.stem) * 3600
        if hour + 3600 <= cutoff:
            path.unlink()
        elif hour <= cutoff or hour > now:
            rows = load_file(path)
            kept = [v for v in rows if cutoff < v['at'] <= now]
            if not kept:
                path.unlink()
            elif len(rows) != len(kept):
                replace_file(path, kept)
    if row:
        path = directory / ('%d.json' % (row['at'] // 3600))
        rows = [v for v in load_file(path) if cutoff < v['at'] < row['at']]
        replace_file(path, rows + [row])


def main():
    sock = socket.socket(fileno=3)  # supplied by systemd
    sock.setblocking(False)
    boot = (PROC / 'sys/kernel/random/boot_id').read_text().strip()
    previous = read_counters()
    minute = int(time.time()) // 60
    routes = {}
    for leftover in STATE.glob('*.tmp'):
        if leftover.stem.isdigit():
            leftover.unlink()
    persist(STATE, int(time.time()))
    while True:
        now = time.time()
        current_minute = int(now) // 60
        if current_minute != minute:
            current = read_counters()
            sample = snapshot(current, previous)
            sample.update(at=current_minute * 60, boot=boot, routes=list(routes.values()) if current_minute == minute+1 else [],
                          partial=(current_minute != minute+1 or not 54 <= current['monotonic']-previous['monotonic'] <= 75))
            persist(STATE, int(now), sample)
            minute, previous, routes = current_minute, current, {}
        ready, _, _ = select.select([sock], [], [], max(0, min(60, (minute+1)*60-time.time())))
        if ready:
            for _ in range(128):
                try:
                    aggregate(sock.recv(512), routes)
                except BlockingIOError:
                    break


if __name__ == '__main__':
    main()
