from pathlib import Path
import tempfile
import unittest

from collector import aggregate, persist, load_file, HISTORY, read_counters, snapshot


class CollectorTests(unittest.TestCase):
    def test_age_boundary_partial_hour_and_restart(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp)
            start = 3600 * 100 + 1800
            for offset in (-3600, 0, 60, 120, HISTORY):
                t = start + offset
                persist(path, t, {'at': t})
            rows = sorted(r['at'] for p in path.glob('*.json') for r in load_file(p))
            self.assertEqual(rows, [start+60, start+120, start+HISTORY])
            persist(path, start+HISTORY*3)
            self.assertFalse(list(path.glob('*.json')))

    def test_allowlisted_route_statistics(self):
        rows = {}
        for msg in (b'crm conversations 200 0.020 0.010', b'crm conversations 504 15.000 14.900',
                    b'crm conversations 403 0.005 -', b'crm /patient/123?name=x 200 0.020 -'):
            aggregate(b'<190>Dec 09 20:00:00 ccload: '+msg, rows)
        row, = rows.values()
        self.assertEqual((row['count'], row['timeouts'], row['rejected'], row['errors'], row['upMs']), (3,1,1,1,14910))

    def test_baseline_and_discontinuity(self):
        current = read_counters()
        first = snapshot(current, None)
        self.assertIsNone(first['cpu'])
        self.assertGreater(first['ramGiB'], 0)
        self.assertTrue(first['processes'])
        old = {**current, 'monotonic': current['monotonic']-150}
        self.assertIsNone(snapshot(current, old)['memoryPressure'])


if __name__ == '__main__':
    unittest.main()
