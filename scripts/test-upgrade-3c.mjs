import test from "node:test";
import assert from "node:assert/strict";
import { registerSessionActionRoutes } from "../src/console/session-actions.js";

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

async function waitFor(predicate, message = "等待条件超时") {
  for (let i = 0; i < 200; i += 1) {
    if (predicate()) return;
    await tick();
  }
  throw new Error(message);
}

function createHarness(overrides = {}) {
  const routes = new Map();
  const state = overrides.state ?? {
    sessions: {
      "owner:convA": "sess-a-owner",
      "guest:convA": "sess-a-guest",
      "owner:convB": "sess-b-owner",
    },
  };
  const titleCache = new Map();
  const groupState = overrides.groupState ?? { writable: true };
  const calls = {
    resets: [],
    renames: [],
    workspaces: 0,
    logs: [],
    saves: 0,
  };

  const baseKeyOfConv = (key) => {
    const text = String(key);
    return text.includes(":") ? text.slice(text.indexOf(":") + 1) : text;
  };
  const convScopeOf = (key) => (String(key).startsWith("guest:") ? "guest" : "owner");
  const slotKeyForScope = (base, scope) => `${scope}:${base}`;

  const anySessionIdFor = (key) => {
    if (state.sessions[key]) return state.sessions[key];
    const base = baseKeyOfConv(key);
    return state.sessions[`owner:${base}`] ?? state.sessions[`guest:${base}`] ?? null;
  };

  const renameImpl = overrides.rename ?? (async () => undefined);
  const resetImpl = overrides.resetConversation ?? (async () => undefined);
  const workspaceImpl = overrides.resetChatWorkspace ?? (async () => ({
    ok: true,
    archivedCount: 2,
    stoppedCount: 3,
  }));

  const deps = {
    state,
    baseKeyOfConv,
    convScopeOf,
    slotKeyForScope,
    slotTitleOf: (key) => `title:${key}`,
    sessionTitleCache: titleCache,
    withTimeout: async (promise) => promise,
    api: {
      sessions: {
        rename: async (args) => {
          calls.renames.push(args);
          return renameImpl(args);
        },
      },
    },
    DSH_CONTROL_TIMEOUT_MS: 1000,
    saveState: () => { calls.saves += 1; },
    log: (message) => { calls.logs.push(message); },
    anySessionIdFor,
    resetConversation: async (key, oldSessionId) => {
      calls.resets.push({ key, oldSessionId });
      return resetImpl(key, oldSessionId);
    },
    groupState,
    resetChatWorkspace: async () => {
      calls.workspaces += 1;
      return workspaceImpl();
    },
  };

  registerSessionActionRoutes((method, path, handler) => {
    routes.set(`${method} ${path}`, handler);
  }, deps);

  async function call(path, body = {}) {
    const handler = routes.get(`POST ${path}`);
    assert.ok(handler, `缺少路由 POST ${path}`);
    let response = null;
    await handler({
      readBody: async () => body,
      sendJson: (data, status = 200) => { response = { status, data }; },
    });
    assert.ok(response, `路由 POST ${path} 未返回 JSON`);
    return response;
  }

  return { call, state, titleCache, groupState, calls };
}

test("会话重置同一 baseKey 互斥，owner/guest 共享锁，完成后释放", async () => {
  const gate = deferred();
  const h = createHarness({
    resetConversation: async (key) => {
      if (key === "owner:convA") await gate.promise;
    },
  });

  const first = h.call("/api/session/reset", { key: "owner:convA" });
  await waitFor(() => h.calls.resets.length === 1);

  const ownerDup = await h.call("/api/session/reset", { key: "owner:convA" });
  assert.deepEqual(ownerDup, {
    status: 409,
    data: { ok: false, busy: true, code: "busy", error: "该会话正在重置，等它完成再试" },
  });

  const guestDup = await h.call("/api/session/reset", { key: "guest:convA" });
  assert.equal(guestDup.status, 409);
  assert.equal(guestDup.data.busy, true);
  assert.equal(guestDup.data.code, "busy");
  assert.equal(h.calls.resets.length, 1);

  gate.resolve();
  assert.deepEqual(await first, {
    status: 200,
    data: { ok: true, key: "owner:convA", archived: "sess-a-owner" },
  });

  const guestDone = await h.call("/api/session/reset", { key: "guest:convA" });
  assert.deepEqual(guestDone, {
    status: 200,
    data: { ok: true, key: "guest:convA", archived: "sess-a-guest" },
  });
  assert.equal(h.calls.resets.length, 2);
});

test("不同会话的重置保持并发", async () => {
  const gate = deferred();
  const h = createHarness({
    resetConversation: async (key) => {
      if (key === "owner:convA") await gate.promise;
    },
  });

  const pendingA = h.call("/api/session/reset", { key: "owner:convA" });
  await waitFor(() => h.calls.resets.length === 1);

  const doneB = await h.call("/api/session/reset", { key: "owner:convB" });
  assert.deepEqual(doneB, {
    status: 200,
    data: { ok: true, key: "owner:convB", archived: "sess-b-owner" },
  });
  assert.equal(h.calls.resets.length, 2);

  gate.resolve();
  assert.equal((await pendingA).status, 200);
});

test("单会话重置与全工作区清空双向互斥并返回 409", async () => {
  const resetGate = deferred();
  const h1 = createHarness({
    resetConversation: async (key) => {
      if (key === "owner:convA") await resetGate.promise;
    },
  });
  const pendingReset = h1.call("/api/session/reset", { key: "owner:convA" });
  await waitFor(() => h1.calls.resets.length === 1);

  const blockedWorkspace = await h1.call("/api/workspace/reset");
  assert.equal(blockedWorkspace.status, 409);
  assert.equal(blockedWorkspace.data.busy, true);
  assert.equal(blockedWorkspace.data.code, "busy");
  assert.equal(h1.calls.workspaces, 0);

  resetGate.resolve();
  assert.equal((await pendingReset).status, 200);
  assert.deepEqual(await h1.call("/api/workspace/reset"), {
    status: 200,
    data: { ok: true, archivedCount: 2, stoppedCount: 3 },
  });
  assert.equal(h1.calls.workspaces, 1);

  const workspaceGate = deferred();
  const h2 = createHarness({
    resetChatWorkspace: async () => {
      await workspaceGate.promise;
      return { ok: true, archivedCount: 4, stoppedCount: 5 };
    },
  });
  const pendingWorkspace = h2.call("/api/workspace/reset");
  await waitFor(() => h2.calls.workspaces === 1);

  const blockedReset = await h2.call("/api/session/reset", { key: "owner:convA" });
  assert.equal(blockedReset.status, 409);
  assert.equal(blockedReset.data.busy, true);
  assert.equal(blockedReset.data.code, "busy");
  assert.equal(h2.calls.resets.length, 0);

  workspaceGate.resolve();
  assert.deepEqual(await pendingWorkspace, {
    status: 200,
    data: { ok: true, archivedCount: 4, stoppedCount: 5 },
  });
  assert.equal((await h2.call("/api/session/reset", { key: "owner:convA" })).status, 200);
});

test("工作区清空防重入并保留原有 409 响应", async () => {
  const gate = deferred();
  const h = createHarness({
    resetChatWorkspace: async () => {
      await gate.promise;
      return { ok: true, archivedCount: 1, stoppedCount: 1 };
    },
  });
  const first = h.call("/api/workspace/reset");
  await waitFor(() => h.calls.workspaces === 1);

  const duplicate = await h.call("/api/workspace/reset");
  assert.deepEqual(duplicate, {
    status: 409,
    data: {
      ok: false,
      busy: true,
      code: "busy",
      error: "上一次清空工作区还没结束，等它完成再试",
    },
  });
  assert.equal(h.calls.workspaces, 1);

  gate.resolve();
  assert.equal((await first).status, 200);
});

test("重置失败与工作区失败都会释放占用并保留错误状态", async () => {
  let resetShouldFail = true;
  let workspaceShouldFail = true;
  const h = createHarness({
    resetConversation: async () => {
      if (resetShouldFail) {
        resetShouldFail = false;
        throw new Error("reset boom");
      }
    },
    resetChatWorkspace: async () => {
      if (workspaceShouldFail) {
        workspaceShouldFail = false;
        return {
          ok: false,
          code: "list_failed",
          error: "list broken",
          archivedCount: 1,
          stoppedCount: 2,
          failures: [{ id: "x" }],
        };
      }
      return { ok: true, archivedCount: 0, stoppedCount: 0 };
    },
  });

  await assert.rejects(
    () => h.call("/api/session/reset", { key: "owner:convA" }),
    /reset boom/,
  );
  assert.equal((await h.call("/api/session/reset", { key: "owner:convA" })).status, 200);

  const failedWorkspace = await h.call("/api/workspace/reset");
  assert.equal(failedWorkspace.status, 502);
  assert.deepEqual(failedWorkspace.data, {
    ok: false,
    code: "list_failed",
    error: "list broken",
    archivedCount: 1,
    stoppedCount: 2,
    failures: [{ id: "x" }],
  });
  assert.equal((await h.call("/api/workspace/reset")).status, 200);
});

test("原有参数、状态与只读检查保持不变", async () => {
  const h = createHarness({ groupState: { writable: false } });

  assert.deepEqual(await h.call("/api/session/reset", {}), {
    status: 404,
    data: { ok: false, error: "会话不存在" },
  });
  assert.deepEqual(await h.call("/api/session/reset", { key: "owner:missing" }), {
    status: 404,
    data: { ok: false, error: "会话不存在" },
  });
  assert.deepEqual(await h.call("/api/session/retitle", {}), {
    status: 400,
    data: { ok: false, error: "缺少 key" },
  });
  assert.deepEqual(await h.call("/api/session/retitle", { key: "owner:missing" }), {
    status: 404,
    data: { ok: false, error: "该槽没有会话", key: "owner:missing", scope: "owner" },
  });
  assert.deepEqual(await h.call("/api/workspace/reset"), {
    status: 409,
    data: { ok: false, error: "二代状态文件无法读取，请先备份并修复" },
  });

  assert.equal(h.calls.resets.length, 0);
  assert.equal(h.calls.renames.length, 0);
  assert.equal(h.calls.workspaces, 0);
});

test("改名成功写入当前槽缓存并保留原响应", async () => {
  const h = createHarness();
  h.titleCache.set("sess-a-owner", "old");

  const result = await h.call("/api/session/retitle", { key: "owner:convA", scope: "owner" });
  assert.deepEqual(result, {
    status: 200,
    data: {
      ok: true,
      key: "owner:convA",
      scope: "owner",
      sessionId: "sess-a-owner",
      title: "title:owner:convA",
    },
  });
  assert.deepEqual(h.calls.renames, [{ sessionId: "sess-a-owner", title: "title:owner:convA" }]);
  assert.equal(h.titleCache.get("sess-a-owner"), "title:owner:convA");
  assert.equal(h.calls.saves, 1);
  assert.match(h.calls.logs[0], /手动改名 owner:convA/);
});

test("改名完成前槽位变化不写旧缓存", async () => {
  const gate = deferred();
  const h = createHarness({
    rename: async () => { await gate.promise; },
  });
  h.titleCache.set("sess-a-owner", "old");

  const pending = h.call("/api/session/retitle", { key: "owner:convA", scope: "owner" });
  await waitFor(() => h.calls.renames.length === 1);
  h.state.sessions["owner:convA"] = "sess-a-new";
  gate.resolve();

  const result = await pending;
  assert.equal(result.status, 200);
  assert.equal(result.data.ok, true);
  assert.equal(result.data.sessionId, "sess-a-owner");
  assert.equal(h.titleCache.has("sess-a-owner"), false);
  assert.equal(h.titleCache.has("sess-a-new"), false);

  const next = await h.call("/api/session/retitle", { key: "owner:convA", scope: "owner" });
  assert.equal(next.status, 200);
  assert.equal(next.data.sessionId, "sess-a-new");
  assert.equal(h.titleCache.get("sess-a-new"), "title:owner:convA");
});

test("改名失败清理旧缓存并允许重试", async () => {
  let shouldFail = true;
  const h = createHarness({
    rename: async () => {
      if (shouldFail) {
        shouldFail = false;
        throw new Error("rename boom");
      }
    },
  });
  h.titleCache.set("sess-a-owner", "old");

  const failed = await h.call("/api/session/retitle", { key: "owner:convA", scope: "owner" });
  assert.equal(failed.status, 500);
  assert.deepEqual(failed.data, {
    ok: false,
    error: "rename boom",
    key: "owner:convA",
    scope: "owner",
    sessionId: "sess-a-owner",
    title: "title:owner:convA",
  });
  assert.equal(h.titleCache.has("sess-a-owner"), false);
  assert.equal(h.calls.saves, 0);

  const retried = await h.call("/api/session/retitle", { key: "owner:convA", scope: "owner" });
  assert.equal(retried.status, 200);
  assert.equal(h.titleCache.get("sess-a-owner"), "title:owner:convA");
  assert.equal(h.calls.saves, 1);
});
