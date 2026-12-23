#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""离线验收：reconcile_pending 的性能结构与语义（不联网、不碰真实服务/状态）。"""
import importlib.util
import json
import os
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location('draw_jobs', ROOT / 'tools' / 'draw_jobs.py')
dj = importlib.util.module_from_spec(spec)
spec.loader.exec_module(dj)


def line(rec):
    return json.dumps(rec, ensure_ascii=False, separators=(',', ':')) + '\n'


def img(name):
    return {'filename': name, 'subfolder': '', 'type': 'output'}


def entry(images, status='success', completed=True):
    outputs = {'k': {'images': list(images)}}
    return {'outputs': outputs, 'status': {'status_str': status, 'completed': completed}}


def append_raw(path, text):
    with path.open('a', encoding='utf-8', newline='\n') as f:
        f.write(text)


def make_download(out_dir, calls, fail=()):
    def dl(url, im, out, timeout):
        calls.append(im['filename'])
        if im['filename'] in fail:
            return None
        out = Path(out)
        out.mkdir(parents=True, exist_ok=True)
        target = out / im['filename']
        target.write_bytes(b'png:' + im['filename'].encode('utf-8'))
        return str(target)
    return dl


env_mode = os.environ.pop('QQB_DRAW_SQLITE', None)
try:
    # ---------- 1. 大台账下的语义 + 性能结构 ----------
    with tempfile.TemporaryDirectory() as td:
        tmp = Path(td)
        p = tmp / 'jobs.jsonl'
        out_dir = tmp / 'out'
        rows = []
        for i in range(3000):
            rows.append(line({'id': 'done%d' % i, 'prompt_id': 'dp%d' % i, 'status': 'done',
                              'files': ['/x/%d.png' % i], 'reconcile_files': {'k': '/x/y'}}))
        rows.append('not-json-at-all\n')
        rows.append(line({'id': 'p1', 'prompt_id': 'pa', 'status': 'submitted',
                          'save_ids': ['k1', 'k2'], 'out_dir': str(out_dir)}))
        rows.append(line({'id': 'p2', 'prompt_id': 'pb', 'status': 'timeout', 'out_dir': str(out_dir)}))
        rows.append(line({'id': 'p3', 'prompt_id': 'pc', 'status': 'submitted', 'out_dir': str(out_dir)}))
        rows.append(line({'id': 'p4', 'prompt_id': 'pd', 'status': 'submitted', 'out_dir': str(out_dir)}))
        p.write_text(''.join(rows), encoding='utf-8')

        dl_calls = []
        fetch_calls = []
        appended = {'pe': False}

        def fetch(pid):
            fetch_calls.append(pid)
            if pid == 'pa':
                if not appended['pe']:
                    appended['pe'] = True
                    # 模拟并发进程在本次快照之后追加一条新任务
                    append_raw(p, line({'id': 'pe', 'prompt_id': 'pe2', 'status': 'submitted',
                                        'out_dir': str(out_dir)}))
                return {'pa': {'outputs': {'k1': {'images': [img('a1.png')]},
                                           'k2': {'images': [img('a2.png')]}},
                                'status': {'status_str': 'success', 'completed': True}}}
            if pid == 'pb':
                return {'pb': {'status': {'status_str': 'error', 'completed': True}, 'outputs': {}}}
            if pid == 'pc':
                return {'pc': entry([])}
            if pid == 'pd':
                # 模拟另一个写者在我们拿锁前把该任务改成已对账（JSONL 权威）
                append_raw(p, line({'id': 'p4', 'status': 'reconciled', 'files': ['ext.png']}))
                return {'pd': entry([img('d.png')])}
            if pid == 'pe2':
                return {'pe2': entry([img('e.png')])}
            raise AssertionError('unexpected fetch ' + pid)

        dl = make_download(out_dir, dl_calls)
        # 预热缓存，再统计 reconcile 期间的深拷贝与重扫描
        dj.load_jobs(p)

        sizes = []
        orig_deepcopy = dj.copy.deepcopy
        def deep(obj, *a, **k):
            sizes.append(len(obj) if isinstance(obj, (list, dict)) else 1)
            return orig_deepcopy(obj, *a, **k)
        state_calls = [0]
        folds = [0]
        orig_state = dj._index_state
        orig_fold = dj._fold_line
        orig_load = dj.load_jobs
        def state(path):
            state_calls[0] += 1
            return orig_state(path)
        def fold(merged, order, raw):
            folds[0] += 1
            return orig_fold(merged, order, raw)
        def no_load(*a, **k):
            raise AssertionError('reconcile_pending 不应再调用全量 load_jobs')
        dj.copy.deepcopy = deep
        dj._index_state = state
        dj._fold_line = fold
        dj.load_jobs = no_load
        try:
            res = dj.reconcile_pending(file=p, fetch=fetch, download=dl, stamp=False,
                                       budget_ms=60000, max_jobs=20)
        finally:
            dj.copy.deepcopy = orig_deepcopy
            dj._index_state = orig_state
            dj._fold_line = orig_fold
            dj.load_jobs = orig_load

        assert [r['job_id'] for r in res] == ['p1'], res
        assert res[0]['status'] == 'reconciled' and len(res[0]['files']) == 2
        assert sorted(res[0]['files']) == sorted([str(out_dir / 'a1.png'), str(out_dir / 'a2.png')])
        assert res[0]['path'] == str(out_dir / 'a2.png')
        assert dl_calls == ['a1.png', 'a2.png'], dl_calls
        assert fetch_calls == ['pa', 'pb', 'pc', 'pd'], fetch_calls
        job1 = dj.get_job('p1', p)
        assert job1['status'] == 'reconciled' and job1['reconcile_tries'] == 1
        assert set(job1['reconcile_files'].values()) == set(res[0]['files'])
        job2 = dj.get_job('p2', p)
        assert job2['status'] == 'failed' and 'ComfyUI 执行失败' in job2['error']
        job3 = dj.get_job('p3', p)
        assert job3['status'] == 'failed' and '没有图片输出' in job3['error']
        job4 = dj.get_job('p4', p)
        assert job4['status'] == 'reconciled' and job4['files'] == ['ext.png'], job4
        assert b'd.png' not in p.read_bytes()
        # 并发追加的新任务本次不可见、已持久化，下一轮可对账
        assert dj.get_job('pe', p)['status'] == 'submitted'

        # 性能结构断言：不深拷贝整本台账、不重扫全量行
        assert max(sizes) <= 16, ('单次深拷贝集合过大', max(sizes))
        assert sum(sizes) <= 12 * 4 + 20, ('深拷贝总量过大', sum(sizes))
        assert state_calls[0] <= 4 * 4 + 6, ('索引校验次数过多', state_calls[0])
        assert folds[0] <= 4 * 4 + 20, ('重复解析行数过多', folds[0])

        fetch_calls.clear()
        res2 = dj.reconcile_pending(file=p, fetch=fetch, download=dl, stamp=False,
                                    budget_ms=60000)
        assert [r['job_id'] for r in res2] == ['pe'], res2
        assert fetch_calls == ['pe2']
        assert dj.get_job('pe', p)['status'] == 'reconciled'

    # ---------- 2. 部分下载、进度持久化与续传 ----------
    with tempfile.TemporaryDirectory() as td:
        tmp = Path(td)
        p = tmp / 'jobs.jsonl'
        out_dir = tmp / 'out'
        p.write_text(line({'id': 'q1', 'prompt_id': 'qa', 'status': 'submitted', 'out_dir': str(out_dir)}),
                     encoding='utf-8')
        images = [img('i1.png'), img('i2.png')]
        def fetch(pid):
            return {'qa': entry(images)}
        calls = []
        dl = make_download(out_dir, calls, fail=('i2.png',))
        assert dj.reconcile_pending(file=p, fetch=fetch, download=dl, stamp=False, budget_ms=60000) == []
        mid = dj.get_job('q1', p)
        assert mid['status'] == 'submitted' and mid['reconcile_tries'] == 1
        assert list(mid['reconcile_files'].values()) == [str(out_dir / 'i1.png')]
        calls.clear()
        dl2 = make_download(out_dir, calls)
        res = dj.reconcile_pending(file=p, fetch=fetch, download=dl2, stamp=False, budget_ms=60000)
        assert [r['job_id'] for r in res] == ['q1']
        assert calls == ['i2.png'], ('已落盘图片不应重复下载', calls)
        done = dj.get_job('q1', p)
        assert done['status'] == 'reconciled' and done['reconcile_tries'] == 2
        assert done['files'] == [str(out_dir / 'i1.png'), str(out_dir / 'i2.png')]

    # ---------- 3. 预算/超时语义 ----------
    with tempfile.TemporaryDirectory() as td:
        tmp = Path(td)
        p = tmp / 'jobs.jsonl'
        p.write_text(''.join(line({'id': 'r%d' % i, 'prompt_id': 'rp%d' % i, 'status': 'submitted'})
                             for i in range(3)), encoding='utf-8')
        fetched = []
        def fetch(pid):
            fetched.append(pid)
            return {'rp0': entry([img('r0.png')]), 'rp1': entry([img('r1.png')])}.get(pid, {})
        tick = [0.0]
        def mono():
            tick[0] += 1.0
            return tick[0]
        res = dj.reconcile_pending(file=p, fetch=fetch, download=lambda *a: '/none', stamp=False,
                                   budget_ms=0)
        assert res == [] and fetched == []
        res = dj.reconcile_pending(file=p, fetch=fetch, download=lambda *a: '/none', stamp=False,
                                   budget_ms=2500, monotonic=mono)
        # 假时钟每次 +1s：started=1, deadline=3.5 -> 第 3 个候选前已超预算
        assert fetched == ['rp0', 'rp1'], fetched
        assert res == []

    # ---------- 4. 对账锁争用 / pid 存活跳过 / 任务优先级 ----------
    with tempfile.TemporaryDirectory() as td:
        tmp = Path(td)
        p = tmp / 'jobs.jsonl'
        out_dir = tmp / 'out'
        p.write_text(line({'id': 's1', 'prompt_id': 'sa', 'status': 'submitted', 'out_dir': str(out_dir)}),
                     encoding='utf-8')
        dl_calls = []
        dl = make_download(out_dir, dl_calls)
        def fetch(pid):
            return {'sa': entry([img('s1.png')])}
        lock = dj._acquire_reconcile_lock(p, 's1')
        assert lock
        try:
            assert dj.reconcile_pending(file=p, fetch=fetch, download=dl, stamp=False,
                                        budget_ms=60000) == []
            assert dl_calls == [] and dj.get_job('s1', p)['status'] == 'submitted'
        finally:
            dj._release_reconcile_lock(lock)
        res = dj.reconcile_pending(file=p, fetch=fetch, download=dl, stamp=False, budget_ms=60000)
        assert [r['job_id'] for r in res] == ['s1'] and dl_calls == ['s1.png']

        p2 = tmp / 'jobs2.jsonl'
        p2.write_text(line({'id': 't1', 'prompt_id': 'ta', 'status': 'submitted', 'pid': 4321}),
                      encoding='utf-8')
        seen = []
        assert dj.reconcile_pending(file=p2, fetch=lambda pid: (seen.append(pid), {}),
                                    download=lambda *a: '/n', stamp=False, budget_ms=60000,
                                    is_pid_alive=lambda pid: True) == []
        assert seen == []
        seen.clear()
        dj.reconcile_pending(file=p2, fetch=lambda pid: (seen.append(pid), {}),
                             download=lambda *a: '/n', stamp=False, budget_ms=60000,
                             is_pid_alive=lambda pid: False)
        assert seen == ['ta']

        p3 = tmp / 'jobs3.jsonl'
        p3.write_text(''.join([
            line({'id': 'j1', 'prompt_id': 'tz1', 'status': 'submitted', 'reconcile_at': 300}),
            line({'id': 'j2', 'prompt_id': 'tz2', 'status': 'submitted', 'reconcile_at': 100}),
            line({'id': 'j3', 'prompt_id': 'tz3', 'status': 'submitted', 'reconcile_at': 200}),
        ]), encoding='utf-8')
        order = []
        def fetch3(pid):
            order.append(pid)
            return {}
        dj.reconcile_pending(file=p3, fetch=fetch3, download=lambda *a: '/n', stamp=False,
                             budget_ms=60000, max_jobs=2)
        assert order == ['tz2', 'tz3'], ('应优先最久未尝试的任务', order)
        order.clear()
        dj.reconcile_pending(file=p3, fetch=fetch3, download=lambda *a: '/n', stamp=False,
                             budget_ms=60000, max_jobs=2)
        assert order == ['tz1', 'tz2'], ('尝试过的任务应轮转到后面', order)

    # ---------- 5. 损坏行/半行恢复 ----------
    with tempfile.TemporaryDirectory() as td:
        tmp = Path(td)
        p = tmp / 'jobs.jsonl'
        out_dir = tmp / 'out'
        raw = (line({'id': 'u1', 'prompt_id': 'ua', 'status': 'submitted', 'out_dir': str(out_dir)}) +
               'broken\n{"id":\n' +
               '{"id":"u2","prompt_id":"ub","status":"sub')
        p.write_text(raw, encoding='utf-8')
        snap = [j['id'] for j in dj._pending_jobs(p)]
        assert snap == ['u1'], snap
        append_raw(p, 'mitted","out_dir":' + json.dumps(str(out_dir)) + '}\n')
        snap = [j['id'] for j in dj._pending_jobs(p)]
        assert snap == ['u1', 'u2'], snap
        dl_calls = []
        dl = make_download(out_dir, dl_calls)
        images = {'ua': [img('u1.png')], 'ub': [img('u2.png')]}
        def fetch5(pid):
            return {pid: entry(images[pid])}
        res = dj.reconcile_pending(file=p, fetch=fetch5, download=dl, stamp=False, budget_ms=60000)
        assert [r['job_id'] for r in res] == ['u1', 'u2'], res
        assert [r['status'] for r in res] == ['reconciled', 'reconciled']
        assert dj.get_job('u2', p)['files'] == [str(out_dir / 'u2.png')]

    # ---------- 6. 坏 history/异常输入不炸且保持 pending ----------
    with tempfile.TemporaryDirectory() as td:
        tmp = Path(td)
        p = tmp / 'jobs.jsonl'
        p.write_text(line({'id': 'v1', 'prompt_id': 'va', 'status': 'submitted'}), encoding='utf-8')
        def boom(pid):
            raise RuntimeError('history down')
        assert dj.reconcile_pending(file=p, fetch=boom, download=lambda *a: '/n', stamp=False,
                                    budget_ms=60000) == []
        assert dj.reconcile_pending(file=p, fetch=lambda pid: 'nope', download=lambda *a: '/n',
                                    stamp=False, budget_ms=60000) == []
        # 未完成（completed=False）且暂无输出：保持 pending，不算无图终态失败
        assert dj.reconcile_pending(file=p,
                                    fetch=lambda pid: {'va': entry([], status='running', completed=False)},
                                    download=lambda *a: '/n', stamp=False, budget_ms=60000) == []
        v = dj.get_job('v1', p)
        assert v['status'] == 'submitted' and v['reconcile_tries'] == 3
        assert 'files' not in v

    # ---------- 7. 部分批次（seeds 数量不匹配）保持 pending，不错配 --------
    with tempfile.TemporaryDirectory() as td:
        tmp = Path(td)
        p = tmp / 'jobs.jsonl'
        out_dir = tmp / 'out'
        p.write_text(line({'id': 'w1', 'prompt_id': 'wa', 'status': 'submitted', 'draft': True,
                           'seeds': [11, 22], 'save_ids': ['k1', 'k2'], 'out_dir': str(out_dir)}),
                     encoding='utf-8')
        dl_calls = []
        dl = make_download(out_dir, dl_calls)
        res = dj.reconcile_pending(file=p, fetch=lambda pid: {'wa': {'outputs': {'k1': {'images': [img('w1.png')]}},
                                                                   'status': {'status_str': 'success', 'completed': True}}},
                                  download=dl, stamp=False, budget_ms=60000)
        assert res == [] and dl_calls == []
        assert dj.get_job('w1', p)['status'] == 'submitted'
        # 完整批次才收尾
        full = {'wa': {'outputs': {'k1': {'images': [img('w1.png')]},
                                   'k2': {'images': [img('w2.png')]}},
                       'status': {'status_str': 'success', 'completed': True}}}
        res = dj.reconcile_pending(file=p, fetch=lambda pid: full, download=dl, stamp=False, budget_ms=60000)
        assert [r['job_id'] for r in res] == ['w1'] and len(res[0]['files']) == 2

    print('test_draw_reconcile_perf ok')
finally:
    if env_mode is not None:
        os.environ['QQB_DRAW_SQLITE'] = env_mode
