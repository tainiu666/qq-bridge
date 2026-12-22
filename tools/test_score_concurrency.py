import sys, threading, time
from unittest.mock import patch

import os
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import draw_score as ds


def test():
    ds.clear_cache()
    calls, gate, entered = [], threading.Event(), threading.Event()

    def worker(path, style=None):
        calls.append('w')
        entered.set()
        gate.wait(2)
        return None

    def legacy(path, style=None):
        calls.append('l')
        return .6, {'score': .6}

    out = []

    def run():
        out.append(ds.fish_score('x.png', 'anime'))

    with patch.multiple(ds, _worker_fish_score=worker,
                        _legacy_fish_score=legacy,
                        _file_sha256=lambda p: 'h'):
        threads = [threading.Thread(target=run) for _ in range(8)]
        for thread in threads:
            thread.start()
        assert entered.wait(2)
        time.sleep(.1)
        gate.set()
        for thread in threads:
            thread.join(2)
        assert calls == ['w', 'l'], calls
        assert len(out) == 8 and all(v and v[0] == .6 for v in out)
        assert len({id(v[1]) for v in out}) == 8
        out[0][1]['score'] = -1
        assert ds.fish_score('x.png', 'anime')[0] == .6
        assert calls == ['w', 'l'], calls


test()
