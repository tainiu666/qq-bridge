#!/usr/bin/env python3
import contextlib, io, importlib.util, json, os, tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location('draw_jobs', ROOT / 'tools' / 'draw_jobs.py')
dj = importlib.util.module_from_spec(spec); spec.loader.exec_module(dj)

def line(rec):
    return json.dumps(rec, ensure_ascii=False, separators=(',', ':')) + '\n'

with tempfile.TemporaryDirectory() as td:
    p = Path(td) / 'jobs.jsonl'
    a = {'id': 'a', 'prompt_id': 'pa', 'status': 'submitted', 'at': 1}
    p.write_text(line(a) + line({'id': 'a', 'status': 'completed', 'files': ['x.png']}) + '\n\n bad\n', encoding='utf-8')
    jobs = dj.load_jobs(p)
    assert [j['id'] for j in jobs] == ['a'] and jobs[0]['status'] == 'completed'
    off = dj._INDEX_CACHE[str(p.resolve())]['offset']
    with p.open('a', encoding='utf-8') as f:
        f.write(line({'id': 'b', 'status': 'submitted', 'prompt_id': 'pb', 'at': 2}))
    assert [j['id'] for j in dj.load_jobs(p)] == ['a', 'b']
    assert dj._INDEX_CACHE[str(p.resolve())]['offset'] > off
    raw = line({'id': 'c', 'status': 'submitted', 'prompt_id': 'pc', 'at': 3})
    with p.open('a', encoding='utf-8') as f:
        f.write(raw[:len(raw) // 2])
    assert [j['id'] for j in dj.load_jobs(p)] == ['a', 'b']
    with p.open('a', encoding='utf-8') as f:
        f.write(raw[len(raw) // 2:])
    assert dj.load_jobs(p)[-1]['id'] == 'c'

    p2 = Path(td) / 'tail.jsonl'
    d = {'id': 'd', 'status': 'submitted', 'at': 4}
    p2.write_text(line(a) + json.dumps(d, separators=(',', ':')), encoding='utf-8')
    assert [j['id'] for j in dj.load_jobs(p2)] == ['a', 'd']
    assert dj._INDEX_CACHE[str(p2.resolve())]['offset'] == p2.read_bytes().index(b'\n') + 1
    with p2.open('a', encoding='utf-8') as f:
        f.write('\n')
    assert [j['id'] for j in dj.load_jobs(p2)] == ['a', 'd']
    assert dj._INDEX_CACHE[str(p2.resolve())]['offset'] == p2.stat().st_size

    p.write_text(line({'id': 'e', 'status': 'submitted', 'at': 5}), encoding='utf-8')
    assert [j['id'] for j in dj.load_jobs(p)] == ['e']
    tmp = Path(td) / 'new.tmp'
    tmp.write_text(line({'id': 'f', 'status': 'submitted', 'at': 6}), encoding='utf-8')
    os.replace(tmp, p)
    assert [j['id'] for j in dj.load_jobs(p)] == ['f']
    p.write_text(line({'id': 'g', 'status': 'submitted', 'at': 7}), encoding='utf-8')
    assert [j['id'] for j in dj.load_jobs(p)] == ['g']
    got = dj.get_job('g', p); got['status'] = 'mutated'
    assert dj.get_job('g', p)['status'] == 'submitted' and dj.get_job('nope', p) is None
    with p.open('a', encoding='utf-8') as f:
        f.write('{"id":"h","status":"sub')
    with p.open('a', encoding='utf-8') as f:
        f.write('mitted"}\n')
    assert dj.get_job('h', p)['status'] == 'submitted'
    p3 = Path(td) / 'batch.jsonl'
    p3.write_text(line({'id': 'r1', 'status': 'submitted', 'at': 8}) +
                  line({'id': 'r2', 'prompt_id': 'pr2', 'status': 'submitted', 'at': 9}), encoding='utf-8')
    assert [j['id'] for j in dj.get_jobs(['r2', 'r1', 'r2', 'missing', ''], p3)] == ['r2', 'r1']
    got = dj.get_jobs(['r1'], p3)[0]
    got['status'] = 'mutated'
    assert dj.get_jobs(['r1'], p3)[0]['status'] == 'submitted'
    assert dj.get_job('r2', p3)['prompt_id'] == 'pr2'
    raw = p3.read_bytes()
    assert len(b'submitted') == len(b'completed')
    p3.write_bytes(raw.replace(b'submitted', b'completed', 1))
    assert len(p3.read_bytes()) == len(raw)
    assert [j['status'] for j in dj.get_jobs(['r1', 'r2'], p3)] == ['completed', 'submitted']
    with p3.open('a', encoding='utf-8') as f:
        f.write('{"id":"r3","status":"sub')
    assert [j['id'] for j in dj.get_jobs(['r3', 'r2'], p3)] == ['r2']
    with p3.open('a', encoding='utf-8') as f:
        f.write('mitted"}\n')
    assert [j['id'] for j in dj.get_jobs(['r3', 'r2'], p3)] == ['r3', 'r2']
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        assert dj.main(['--file', str(p3), 'status', '--id', 'r2', '--id', 'r1', '--json']) == 0
    assert [j['id'] for j in json.loads(buf.getvalue())['jobs']] == ['r2', 'r1']

    p4 = Path(td) / 'one-pass.jsonl'
    p4.write_text(line({'id': 'x', 'status': 'submitted'}) +
                  line({'id': 'y', 'status': 'submitted'}), encoding='utf-8')
    calls = []
    orig = dj._index_state
    dj._index_state = lambda path: (calls.append(path) or orig(path))
    try:
        assert [j['id'] for j in dj.get_jobs(['x', 'y'], p4)] == ['x', 'y']
    finally:
        dj._index_state = orig
    assert calls == [p4.resolve()]
print('test_draw_jobs_index ok')

with tempfile.TemporaryDirectory() as td:
    from unittest.mock import patch
    import warnings
    with patch.dict(os.environ, QQB_DRAW_SQLITE='1'), warnings.catch_warnings():
        warnings.simplefilter('error', RuntimeWarning)
        p = Path(td) / 'index.jsonl'
        data = line({'id': 'a', 'status': 'old', 'prompt_id': 'first'}).encode()
        p.write_bytes(data)
        assert dj.get_job('a', p)['status'] == 'old'
        stamp = p.stat().st_mtime_ns
        p.write_bytes(data.replace(b'old', b'new'))
        os.utime(p, ns=(stamp, stamp))
        assert dj.get_job('a', p)['status'] == 'new'
        with p.open('ab') as stream:
            stream.write(b'{"id":"a","status":"done"}\n{"id":"b"')
        assert dj.get_jobs(['a', 'b'], p) == [{'id': 'a', 'status': 'done', 'prompt_id': 'first'}]
        with p.open('ab') as stream:
            stream.write(b'}')
        assert [j['id'] for j in dj.get_jobs(['b', 'a', 'b'], p)] == ['b', 'a']
        p.write_bytes(b'')
        assert dj.get_jobs(['a', 'b'], p) == []
        p.write_bytes(data)
        Path(str(p) + '.index.sqlite').unlink()
        with patch.object(dj, '_sqlite_jobs', side_effect=OSError('fixture')), warnings.catch_warnings(record=True) as caught:
            warnings.simplefilter('always')
            assert dj.get_job('a', p)['status'] == 'old'
        assert len(caught) == 1 and 'draw index fallback' in str(caught[0].message)
