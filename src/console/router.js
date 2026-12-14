// 注册表只负责匹配。请求必须先经过桥接的鉴权、工具开关和只读保护。
export function createConsoleRouter() {
  const exact = new Map();
  const patterns = [];

  function on(method, path, handle) {
    if (path instanceof RegExp) {
      patterns.push({ method, path, handle });
      return;
    }
    const key = method + ' ' + path;
    if (exact.has(key)) throw new Error('重复的控制台路由 ' + key);
    exact.set(key, handle);
  }

  async function dispatch(context) {
    const { req: { method }, url: { pathname } } = context;
    const handle = exact.get(method + ' ' + pathname);
    if (handle) {
      await handle(context);
      return true;
    }
    for (const route of patterns) {
      if (route.method !== '*' && route.method !== method) continue;
      const match = route.path.exec(pathname);
      if (!match) continue;
      await route.handle({ ...context, match });
      return true;
    }
    return false;
  }

  return { on, dispatch };
}
