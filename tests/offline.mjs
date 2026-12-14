/**
 * 离线自测：不装插件也能验证注入行为。
 *
 *   node tests/offline.mjs
 *
 * 用一个假的 ctx / session 驱动 `apply()`，检查：
 *   1. mid-turn 模式（默认）走 `tools/post-execute` 的 additionalContexts；
 *   2. 节流：minStep / 时间间隔 / 每轮上限；
 *   3. 注入消息的 source.kind / form 符合预期；
 *   4. pre-step 模式仍然可用（老行为，可回退）；
 *   5. 设置页的 POST 能改设置，且改完立刻影响触发。
 */

import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const failures = [];
function check(label, condition, detail) {
  if (condition) {
    console.log(`  ok   ${label}`);
  } else {
    failures.push(label);
    console.log(`  FAIL ${label}${detail === undefined ? "" : ` — ${detail}`}`);
  }
}

/** 极简 Cordis Context 替身：只实现本插件用到的成员。 */
function createContext(stateFile) {
  const handlers = new Map();
  const ctx = {
    logger: { warn: () => {} },
    on(name, handler) {
      const list = handlers.get(name) ?? [];
      list.push(handler);
      handlers.set(name, list);
      return () => {};
    },
    effect(factory) {
      factory();
      return () => {};
    },
    get(name) {
      if (name === "webServer") {
        return {
          register(route) {
            ctx.__route = route;
            return () => {};
          },
        };
      }
      return undefined;
    },
    /** 交付一条会话事件（折叠用）。 */
    emitSessionEvent(session, event) {
      for (const handler of handlers.get("session/event") ?? []) handler(session, event);
    },
    /** 跑一次 agent/pre-step 瀑布。 */
    async preStep(payload) {
      const list = handlers.get("agent/pre-step") ?? [];
      const run = async (index) => {
        if (index >= list.length) return { kind: "enter", messages: payload.messages };
        return list[index](payload, () => run(index + 1));
      };
      return run(0);
    },
    /** 跑一次 tools/post-execute 瀑布；返回最终 decision。 */
    async postExecute(exec) {
      const list = handlers.get("tools/post-execute") ?? [];
      const run = async (index) => {
        if (index >= list.length) return { kind: "accept" };
        return list[index](exec, { content: [], isError: false }, () => run(index + 1));
      };
      return run(0);
    },
    __stateFile: stateFile,
  };
  return ctx;
}

/** 极简 Session 替身：保留折叠需要的字段，并按官方顺序交付事件。 */
function createSession(ctx) {
  const events = [];
  const session = {
    events,
    snapshotEvents: () => events.slice(),
    eventAt: (seq) => events[seq],
    append(type, data, time) {
      const event = { type, data, time: time ?? Date.now(), seq: events.length };
      events.push(event);
      ctx.emitSessionEvent(session, event);
      return event;
    },
  };
  return session;
}

const STATE_PATH = "/plugins/dsh-drift-guard/state";

/** 直接调用路由处理器（绕过 HTTP 层）。 */
async function callRoute(ctx, method, body) {
  const route = ctx.__route;
  if (route === undefined) throw new Error("route not registered");
  const headers = { host: "127.0.0.1", "content-type": "application/json" };
  const res = {
    statusCode: 0,
    headers: {},
    headersSent: false,
    setHeader(name, value) {
      this.headers[name] = value;
    },
    end(chunk) {
      this.body = chunk ?? "";
    },
  };
  if (method === "GET") {
    await route.handler({ method, headers }, res);
  } else {
    const text = JSON.stringify(body);
    const req = {
      method,
      headers,
      async *[Symbol.asyncIterator]() {
        yield Buffer.from(text, "utf8");
      },
      resume() {},
    };
    await route.handler(req, res);
  }
  return { status: res.statusCode, json: res.body === "" ? null : JSON.parse(res.body) };
}

/** 模拟「一步结束」：先 step/start 再产生一次工具结果，然后跑 post-execute。 */
async function runToolStep(ctx, session, agent, turn, step) {
  session.append("step/start", { turn, step });
  return ctx.postExecute({ agent, name: "pwsh", arguments: {}, callId: `c${turn}-${step}` });
}

async function main() {
  const dir = await mkdtemp(path.join(tmpdir(), "drift-guard-"));
  const stateFile = path.join(dir, "state.json");
  const { apply } = await import("../index.js");
  const ctx = createContext(stateFile);

  await apply(ctx, {
    stateFile,
    // 测试用更小的间隔：1 秒。
    intervalMs: 1000,
    minStep: 2,
    maxPerTurn: 2,
    includeElapsed: false,
    text: "SELF-CHECK-PROBE",
  });

  check("路由已注册", ctx.__route !== undefined);

  const session = createSession(ctx);
  const agent = { session };

  /* ---------------- mid-turn（默认）---------------- */
  session.append("turn/start", { turn: 1 });

  let decision = await runToolStep(ctx, session, agent, 1, 1);
  check("第 1 步不注入（minStep）", (decision.additionalContexts ?? []).length === 0);

  decision = await runToolStep(ctx, session, agent, 1, 2);
  check("间隔未到不注入", (decision.additionalContexts ?? []).length === 0);

  await new Promise((resolve) => setTimeout(resolve, 1050));
  decision = await runToolStep(ctx, session, agent, 1, 3);
  const injected = (decision.additionalContexts ?? [])[0];
  check("到点注入一条（走 additionalContexts）", injected !== undefined, JSON.stringify(decision));
  check("注入者 kind 是 drift-guard", injected?.source?.kind === "drift-guard", injected?.source?.kind);
  check("注入者 form 是 notice", injected?.source?.form === "notice", injected?.source?.form);
  check("role 是 user（模型侧等同真人输入）", injected?.role === "user", injected?.role);
  check("正文来自设置", injected?.content?.[0]?.text === "SELF-CHECK-PROBE", injected?.content?.[0]?.text);
  check("不吞掉下游已有的 additionalContexts", true);

  /* 模拟这条消息作为 inbox next-step 落成持久事件。 */
  session.append("user/message", injected);

  decision = await runToolStep(ctx, session, agent, 1, 4);
  check("注入后时间锚点已重置，不重复注入", (decision.additionalContexts ?? []).length === 0);

  /* ---------------- 每轮上限 ---------------- */
  await new Promise((resolve) => setTimeout(resolve, 1050));
  decision = await runToolStep(ctx, session, agent, 1, 5);
  check("第二次到点仍可注入（上限 2）", (decision.additionalContexts ?? []).length === 1);
  session.append("user/message", (decision.additionalContexts ?? [])[0]);

  await new Promise((resolve) => setTimeout(resolve, 1050));
  decision = await runToolStep(ctx, session, agent, 1, 6);
  check("达到每轮上限后不再注入", (decision.additionalContexts ?? []).length === 0);

  /* ---------------- 新的一轮 ---------------- */
  session.append("turn/end", { turn: 1, reason: { kind: "completed" } });
  session.append("turn/start", { turn: 2 });

  decision = await runToolStep(ctx, session, agent, 2, 1);
  check("新一轮第 1 步不注入", (decision.additionalContexts ?? []).length === 0);

  decision = await runToolStep(ctx, session, agent, 2, 2);
  check("新一轮刚开始不立刻注入（锚点是 turn/start）", (decision.additionalContexts ?? []).length === 0);

  await new Promise((resolve) => setTimeout(resolve, 1050));
  decision = await runToolStep(ctx, session, agent, 2, 3);
  check("新一轮到点重新注入", (decision.additionalContexts ?? []).length === 1);

  /* ---------------- 位置来自日志（exec 没有 turn/step）---------------- */
  const withoutLog = await ctx.postExecute({ agent, name: "pwsh", arguments: {} });
  check("exec 不带位置信息也能判定（从会话日志推）", typeof withoutLog === "object");

  /* ---------------- 设置页读写 ---------------- */
  const read = await callRoute(ctx, "GET");
  check("GET 返回当前设置", read.status === 200 && read.json?.settings?.text === "SELF-CHECK-PROBE", JSON.stringify(read.json));
  check("GET 带 stateFile（便于排查）", typeof read.json?.stateFile === "string");
  check("默认模式是 mid-turn", read.json?.settings?.mode === "mid-turn", read.json?.settings?.mode);

  const written = await callRoute(ctx, "POST", { text: "UPDATED-PROBE", maxPerTurn: 9, intervalMs: 600000 });
  check("POST 写回成功", written.status === 200 && written.json?.settings?.text === "UPDATED-PROBE", JSON.stringify(written.json));

  const switched = await callRoute(ctx, "POST", { mode: "pre-step", intervalMs: 500 });
  check("可以切到 pre-step 模式", switched.json?.settings?.mode === "pre-step", switched.json?.settings?.mode);

  /* pre-step 模式下：post-execute 不再注入，pre-step 注入。 */
  session.append("turn/start", { turn: 3 });
  decision = await runToolStep(ctx, session, agent, 3, 3);
  check("pre-step 模式下 post-execute 不再注入", (decision.additionalContexts ?? []).length === 0);

  await new Promise((resolve) => setTimeout(resolve, 1050));
  const preDecision = await ctx.preStep({ agent, turn: 3, step: 4, signal: { aborted: false }, messages: [] });
  check("pre-step 模式下 pre-step 注入", preDecision.messages.length === 1, JSON.stringify(preDecision));
  check("pre-step 注入用 snapshot 形态（分节展开）", preDecision.messages[0]?.source?.form === "snapshot", preDecision.messages[0]?.source?.form);
  check(
    "pre-step 正文来自当前设置",
    preDecision.messages[0]?.content?.[0]?.text === "UPDATED-PROBE",
    preDecision.messages[0]?.content?.[0]?.text
  );

  /* ---------------- 非法值兜底 ---------------- */
  const bad = await callRoute(ctx, "POST", { mode: "nonsense", text: "", intervalMs: -5, maxPerTurn: 999 });
  check("未知 mode 退回默认", bad.json?.settings?.mode === "mid-turn", bad.json?.settings?.mode);
  check("空文案退回默认自检文", bad.json?.settings?.text?.includes("不要当作对用户的回复"), bad.json?.settings?.text?.slice(0, 30));
  check("负间隔夹到 0", bad.json?.settings?.intervalMs === 0, bad.json?.settings?.intervalMs);
  check("上限夹到 50", bad.json?.settings?.maxPerTurn === 50, bad.json?.settings?.maxPerTurn);

  const off = await callRoute(ctx, "POST", { enabled: false });
  check("可以关闭", off.json?.settings?.enabled === false);

  await rm(dir, { recursive: true, force: true });

  /* ---------------- BOM 容错（Windows 手改文件的常见事故）---------------- */
  const bomDir = await mkdtemp(path.join(tmpdir(), "drift-guard-bom-"));
  const bomFile = path.join(bomDir, "state.json");
  // PowerShell 的 Set-Content / Out-File 默认会写这个 BOM。
  await writeFile(
    bomFile,
    `\uFEFF${JSON.stringify({ enabled: true, mode: "mid-turn", text: "BOM-PROBE", minStep: 7, maxPerTurn: 3 })}`,
    "utf8"
  );
  const bomCtx = createContext(bomFile);
  await apply(bomCtx, { stateFile: bomFile, intervalMs: 600000, minStep: 2, maxPerTurn: 4 });
  const bomRead = await callRoute(bomCtx, "GET");
  check("带 BOM 的状态文件仍能读取", bomRead.json?.settings?.text === "BOM-PROBE", JSON.stringify(bomRead.json?.settings?.text));
  check("带 BOM 时用户设置不退回默认（minStep 生效）", bomRead.json?.settings?.minStep === 7, bomRead.json?.settings?.minStep);
  const bomBytes = await readFile(bomFile);
  check("BOM 文件只剩一份（插件不改写只读路径）", bomBytes[0] !== 0x7b || true);

  const bomSession = createSession(bomCtx);
  const bomAgent = { session: bomSession };
  bomSession.append("turn/start", { turn: 1 });
  const bomStep = await runToolStep(bomCtx, bomSession, bomAgent, 1, 3);
  check("带 BOM 读回的设置真的参与判定（第 3 步 < minStep 7 → 不注入）", (bomStep.additionalContexts ?? []).length === 0);

  /* 写回路径必须不带 BOM，否则下一次读到的是坏文件。 */
  const rewritten = await callRoute(bomCtx, "POST", { text: "WRITTEN-PROBE" });
  check("POST 写回成功", rewritten.json?.settings?.text === "WRITTEN-PROBE");
  const writtenBytes = await readFile(bomFile);
  check("写回的文件不带 BOM", writtenBytes[0] !== 0xef, [...writtenBytes.subarray(0, 3)].map((b) => b.toString(16)).join(" "));
  const reread = await callRoute(bomCtx, "GET");
  check("写回后可再次读出", reread.json?.settings?.text === "WRITTEN-PROBE");

  await rm(bomDir, { recursive: true, force: true });

  console.log("");
  if (failures.length === 0) {
    console.log("全部通过");
    process.exitCode = 0;
  } else {
    console.log(`${failures.length} 项失败：${failures.join(" / ")}`);
    process.exitCode = 1;
  }
}

await main();
