/**
 * dsh-drift-guard — 宿主半边。
 *
 * 作用：长任务跑到一定时间后，在模型请求末尾追加一条「四问自检」上下文，
 * 把跑偏的模型拉回目标。注入点用 DSH 官方的 `agent/pre-step` 瀑布事件，
 * 与内置 `@deepseek-ai/dsh-time-context` 同一个钩子、同一套追加方式。
 *
 * 为什么用 `agent/pre-step` 而不是定时器：
 *   - 定时器注入必须 `agent.followup()` 唤醒 agent，会在模型正常收尾时硬起一轮；
 *   - `agent/pre-step` 只在「本来就要发请求」的时刻插入，不额外开轮次。
 *
 * 为什么注入消息不用 `source.kind: 'user'`：
 *   客户端 `dsh-client-ui-chat` 只按 `source.kind === 'user'` 区分真人输入，
 *   其它 kind 一律渲染成「上下文注入」折叠行。模型侧看不出差别（role 仍是
 *   user），但日志、界面、活动统计能区分「这句话是插件插的」。
 *
 * 设置由本插件自己的状态文件持有（设置页写入），patch 的 config 只提供默认值：
 * 这样改文案不需要重装插件、更不需要编辑 profile 的 cordis.patch.yml。
 *
 * @module dsh-drift-guard
 */

import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

/**
 * Cordis 插件名（loader 诊断用，与 patch 行 id 一致）。
 * 它同时是注入消息的 `source.kind`：客户端据此把这条消息渲染成
 * 「上下文注入」而不是你自己的输入。
 */
export const name = "drift-guard";

/** 设置页读写的状态路由（精确匹配，不遮蔽官方 `/plugins/**` 前缀路由）。 */
const STATE_PATH = "/plugins/dsh-drift-guard/state";

/** 状态文件格式版本。 */
const STATE_VERSION = 1;

/** 状态文件默认子目录（相对 DSH 主目录）。 */
const STATE_DIR = ["storages", "dsh-drift-guard"];

/** POST 体上限：一段自检文案，64 KiB 绰绰有余。 */
const MAX_BODY_BYTES = 64 * 1024;

/** 自检正文上限，防手滑把整个文档粘进来撑爆上下文。 */
const MAX_TEXT_CHARS = 4000;

/**
 * 注入时机。
 *
 * - `mid-turn`（默认）：只在「工具返回之后、模型继续干活之前」插入，
 *   跟着 `tools/post-execute` 走 `additionalContexts` → inbox `next-step`。
 *   模型收到的是一条待处理的上下文，本轮继续跑，**不会**把正在做的事收尾成
 *   一次普通答复。
 * - `pre-step`：在每个 step 的模型请求前插入（time-context 的写法）。
 *   它能覆盖「模型连续打字不调用工具」的场景，但代价是：模型看到问题后往往
 *   直接开始作答、把这一轮结束掉，等于替用户点了「发送」。
 */
const MODES = new Set(["mid-turn", "pre-step"]);

/**
 * 默认自检文案。
 *
 * 措辞经过五轮实测收敛，四个条件缺一不可：
 *
 *   1. 声明「不是新指令、也不要当作对用户的回复」——否则模型答完就
 *      `turn/end completed`，把正在做的任务收尾成一次普通答复
 *      （session-80f8a8a0 seq 1174→1215→1218）；
 *   2. 要求**先输出可见文本再调用工具**——只说「每问一行」不够：模型会把
 *      五个问题降级成推理块里的内心独白，界面上零文本
 *      （session-e918f61e seq 186/236，两条注入后都是 `reasoning` +
 *      `tool-call`、`text` 为空）；
 *   3. 要求「不要只写在思考里」「不要结束本轮」——把可见输出和继续执行
 *      同时钉死，模型才不会二选一；
 *   4. 强制**回到需求/plan 对照**，并检查**步骤级合规**——不是笼统问「符合
 *      要求吗」，而是「有计划文档时先读对应步骤，检查是否违反步骤要求」。
 *      session-f7721b36 有 `docs/ai-locator-plan.md`，仍出现「第二个查看原
 *      需求是什么要求的？」；session-e918f61e 的推理里则自认
 *      「No formal plan doc, but the task list in my head」——两句都需要
 *      一个能落到步骤上的检查项。
 */
export const DEFAULT_TEXT = [
  "【自动自检 · 不是新指令，也不要当作对用户的回复】",
  "先输出一行可见汇总结论，再继续调用工具（不要只写在思考里）：",
  "目标/plan → 进度对应哪部分 → 是否符合要求（有计划文档时先读对应步骤，检查是否违反步骤要求）→ 还差什么 → 是否完成。",
  "不符合要求时先纠正，不要结束本轮。",
].join("\n");

/** 首次运行时的默认值；patch 的 config 可以覆盖其中任意字段。 */
export const DEFAULTS = Object.freeze({
  enabled: true,
  mode: "mid-turn",
  intervalMs: 180000,
  stepsBetween: 0,
  minStep: 2,
  maxPerTurn: 4,
  includeElapsed: true,
  text: DEFAULT_TEXT,
});

/**
 * 解析 DSH 主目录：`$DSH_HOME` > `~/.dsh`（空白环境变量视为未设置）。
 * @returns {string} 主目录绝对路径。
 */
function resolveDshHome() {
  const configured = (process.env.DSH_HOME ?? "").trim();
  if (configured !== "") return configured;
  return path.join(homedir(), ".dsh");
}

/**
 * 状态文件位置：patch config 的 `stateFile` 优先，否则落在 DSH 主目录下。
 * @param {{ stateFile?: string } | undefined} config - 条目配置。
 * @returns {string} 绝对路径。
 */
export function resolveStateFile(config) {
  const configured = typeof config?.stateFile === "string" ? config.stateFile.trim() : "";
  if (configured !== "") return path.resolve(configured);
  return path.join(resolveDshHome(), ...STATE_DIR, "state.json");
}

/**
 * 把任意输入规范化成一份合法设置：类型不对的字段退回默认值，
 * 数值字段夹到安全区间，文案长度截断。
 * @param {unknown} value - 任意输入（状态文件内容或 POST 体）。
 * @param {object} defaults - 生效中的默认值。
 * @returns {object} 规范化后的设置。
 */
export function normalizeSettings(value, defaults = DEFAULTS) {
  const record = typeof value === "object" && value !== null ? value : {};
  const pickBool = (key) => (typeof record[key] === "boolean" ? record[key] : defaults[key] === true);
  const pickInt = (key, min, max) => {
    const raw = record[key];
    const fallback = typeof defaults[key] === "number" ? defaults[key] : min;
    const candidate = typeof raw === "number" && Number.isFinite(raw) ? Math.trunc(raw) : fallback;
    return Math.min(max, Math.max(min, candidate));
  };
  const rawText = typeof record.text === "string" ? record.text : defaults.text;
  const text = String(rawText ?? "").slice(0, MAX_TEXT_CHARS);
  return {
    enabled: pickBool("enabled"),
    mode: MODES.has(record.mode) ? record.mode : defaults.mode === "pre-step" ? "pre-step" : "mid-turn",
    // 0 表示关闭按时间触发；上限一天。
    intervalMs: pickInt("intervalMs", 0, 86_400_000),
    // 0 表示关闭按步数触发。
    stepsBetween: pickInt("stepsBetween", 0, 500),
    minStep: pickInt("minStep", 1, 500),
    maxPerTurn: pickInt("maxPerTurn", 1, 50),
    includeElapsed: pickBool("includeElapsed"),
    /*
     * 文案为空时：若输入里**显式**带了空 text（用户在设置页清空了文本框），
     * 退回内置四问——那才是「这里应当有一份文案」的直觉；只有在字段缺失时
     * 才用调用方给的默认值（patch config 配置的自定义文案）。
     */
    text: text.trim() === "" ? (typeof record.text === "string" ? DEFAULT_TEXT : defaults.text) : text,
  };
}

/**
 * 去掉 UTF-8 BOM。
 *
 * Windows 上 `Set-Content` / `Out-File` 默认写 BOM，编辑器也可能加。
 * JSON.parse 见到 BOM 会抛 `Unexpected token`，整份设置被丢弃退回默认值——
 * 用户会以为「我明明改了设置却不生效」。这里在解析前统一剥掉。
 *
 * @param {string} raw - 文件原文。
 * @returns {string} 去掉 BOM 的文本。
 */
function stripBom(raw) {
  return raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
}

/**
 * 读取状态文件；不存在或损坏时退回默认值（各记一条 warn，除 ENOENT 外）。
 * @param {string} file - 状态文件路径。
 * @param {object} defaults - 生效中的默认值。
 * @param {{ warn: (message: string) => void }} logger - 宿主日志。
 * @returns {Promise<object>} 规范化后的设置。
 */
async function readState(file, defaults, logger) {
  let raw;
  try {
    raw = await readFile(file, "utf8");
  } catch (error) {
    if (error?.code !== "ENOENT") {
      logger.warn(`drift-guard: 读取 ${file} 失败，使用默认设置：${String(error)}`);
    }
    return normalizeSettings(undefined, defaults);
  }
  try {
    return normalizeSettings(JSON.parse(stripBom(raw)), defaults);
  } catch (error) {
    logger.warn(`drift-guard: ${file} 不是合法 JSON，使用默认设置：${String(error)}`);
    return normalizeSettings(undefined, defaults);
  }
}

/**
 * 原子写状态文件：同目录临时文件 + rename，避免读方看到半个文件。
 *
 * 显式写不带 BOM 的 UTF-8：`writeFile(..., 'utf8')` 本身不加 BOM，
 * 这里把「不加」写进注释，避免后人改成带 BOM 的写法。
 *
 * @param {string} file - 状态文件路径。
 * @param {object} settings - 要落盘的设置。
 * @returns {Promise<void>} 落盘完成。
 */
async function writeState(file, settings) {
  await mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
  const payload = { version: STATE_VERSION, ...settings };
  await writeFile(temp, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  await rename(temp, file);
}

/**
 * 把毫秒数写成「1m 20s」形式的紧凑时长。
 * @param {number} elapsedMs - 毫秒。
 * @returns {string} 人类可读时长。
 */
function formatDuration(elapsedMs) {
  const total = Math.max(0, Math.floor(elapsedMs / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  if (minutes >= 60) {
    const hours = Math.floor(minutes / 60);
    return `${hours}h ${minutes % 60}m`;
  }
  return minutes > 0 ? `${minutes}m ${seconds}s` : `${seconds}s`;
}

/**
 * 渲染注入正文：正文 + 可选的一行「本轮已进行多久 / 第几步」。
 * @param {object} settings - 当前设置。
 * @param {{ turn: number, step: number, elapsedMs: number }} facts - 本次触发的事实。
 * @returns {string} 模型可见文本。
 */
function renderText(settings, facts) {
  if (!settings.includeElapsed) return settings.text;
  const elapsed = facts.elapsedMs > 0 ? formatDuration(facts.elapsedMs) : "unknown";
  return `${settings.text}\n\n（本轮 turn ${facts.turn} 第 ${facts.step} 步，已进行 ${elapsed}）`;
}

/** 发送 JSON 响应（no-store：设置是实时事实）。 */
function sendJson(res, status, payload) {
  res.statusCode = status;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("cache-control", "no-store");
  res.end(JSON.stringify(payload));
}

/** 405 + Allow。 */
function sendMethodNotAllowed(res, allow) {
  res.statusCode = 405;
  res.setHeader("allow", allow);
  res.end();
}

/**
 * 读取有上限的请求体；超限时排空并返回 null。
 * @param {import("node:http").IncomingMessage} req - 请求。
 * @returns {Promise<string | null>} UTF-8 文本，或超限的 null。
 */
async function readBoundedBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.byteLength;
    if (size > MAX_BODY_BYTES) {
      req.resume();
      return null;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size).toString("utf8");
}

/**
 * 从会话日志折叠出「本插件在这个会话里的注入事实」。
 *
 * 只读已提交的持久事件：一条 `source.kind === 'drift-guard'` 的 `user/message`
 * 就是一次注入。冷启动、fork、resume 之后的第一次读取靠这一次扫描重建，
 * 之后随 `session/event` 增量更新——与官方 session projection 同一套推导方式，
 * 但不需要 zod schema，插件因此没有运行期依赖。
 *
 * @param {import("@deepseek-ai/cordis").Context} ctx - 宿主 Cordis Context。
 * @returns {{ of: (session: object) => object }} 按会话取事实的读取器。
 */
function createInjectionFacts(ctx) {
  /** @type {WeakMap<object, object>} */
  const states = new WeakMap();

  const empty = () => ({
    /** 上一次注入的墙钟时间（跨轮保留，用于「距上次注入」判断）。 */
    lastInjectionTime: null,
    /** 本轮是否已经注入过。 */
    lastTurnInjectionTime: null,
    lastTurn: null,
    /** 最近一次注入发生在第几步；只在进程内可知，冷启动后为 null。 */
    lastInjectionStep: null,
    injectionsInTurn: 0,
    /** 本轮开始的墙钟时间：没有注入过时以它为节流锚点，避免新的一轮一上来就插。 */
    turnStartTime: null,
    lastMessageTime: null,
    /**
     * 日志里最新的 turn / step 位置。
     *
     * `tools/post-execute` 拿到的 `exec` **没有** turn/step（pipeline 的
     * `createExecution` 只复制 token/callId/name/signal/agent/toolSet/parent/
     * schema），因此注入点必须自己从日志位置推出「现在是第几轮第几步」。
     */
    currentTurn: null,
    currentStep: null,
  });

  const foldEvent = (state, event) => {
    switch (event.type) {
      case "turn/start":
        return {
          ...state,
          lastTurn: event.data.turn,
          lastTurnInjectionTime: null,
          lastInjectionStep: null,
          injectionsInTurn: 0,
          turnStartTime: event.time,
          currentTurn: event.data.turn,
          currentStep: 0,
        };
      case "step/start":
        return state.currentTurn === event.data.turn && state.currentStep === event.data.step
          ? state
          : { ...state, currentTurn: event.data.turn, currentStep: event.data.step };
      case "turn/end":
        return state.lastTurnInjectionTime === null ? state : { ...state, lastTurnInjectionTime: null };
      case "user/message": {
        if (event.data.source?.kind === name) {
          /*
           * 本插件自己的注入。`lastInjectionStep` 故意保留：注入消息本身不带 step
           * 信息（`session.append` 只写 message），步数锚点只能在进程内记住。
           */
          return {
            ...state,
            lastInjectionTime: event.time,
            lastTurnInjectionTime: event.time,
            injectionsInTurn: state.injectionsInTurn + 1,
          };
        }
        return state.lastMessageTime === event.time ? state : { ...state, lastMessageTime: event.time };
      }
      case "assistant/message":
      case "tool/result":
        return state.lastMessageTime === event.time ? state : { ...state, lastMessageTime: event.time };
      default:
        return state;
    }
  };

  const restore = (session) => {
    let state = empty();
    const events = typeof session.snapshotEvents === "function" ? session.snapshotEvents() : [];
    for (const event of events) state = foldEvent(state, event);
    states.set(session, state);
    return state;
  };

  ctx.on("session/event", (session, event) => {
    const state = states.get(session);
    if (state === undefined) return;
    const next = foldEvent(state, event);
    if (next !== state) states.set(session, next);
  });

  return {
    of(session) {
      const state = states.get(session);
      return state === undefined ? restore(session) : state;
    },
    /**
     * 直接问日志「现在是第几轮第几步」。
     *
     * 注射点（`tools/post-execute`）的 `exec` 不带位置信息，只能用日志位置；
     * 插件自己的折叠状态可能落后（会话冷启动后第一次调用时还没有 step/start
     * 事件），所以优先用官方 Agent 注册表的 turn 边界投影，退回自己的折叠值。
     *
     * @param {object} agent - 当前 agent。
     * @returns {{ turn: number, step: number } | null} 位置，或无法确定。
     */
    positionOf(agent) {
      const session = agent?.session;
      if (session === undefined) return null;
      try {
        const boundary = ctx.agents?.turnBoundaryOf?.(session);
        if (boundary !== undefined && typeof boundary.lastStepStartSeq === "number") {
          const start = session.eventAt?.(boundary.lastStepStartSeq);
          if (start?.type === "step/start") {
            return { turn: start.data.turn, step: start.data.step };
          }
        }
        if (boundary !== undefined && typeof boundary.lastTurn === "number" && boundary.lastTurn > 0) {
          return { turn: boundary.lastTurn, step: 0 };
        }
      } catch {
        // 宿主没有该服务 / 投影未就绪：退回自己的折叠值
      }
      const state = states.get(session);
      if (state !== undefined && typeof state.currentTurn === "number") {
        return { turn: state.currentTurn, step: state.currentStep ?? 0 };
      }
      const restored = restore(session);
      return typeof restored.currentTurn === "number"
        ? { turn: restored.currentTurn, step: restored.currentStep ?? 0 }
        : null;
    },
    /**
     * 记录一次注入。只推进「节流锚点」，**不**增加每轮计数：注入消息会在本步
     * 提交时落成一条 `user/message`，那一次由 `session/event` 折叠进来计数。
     * 在这里也加一，会让上限按两倍速消耗。
     */
    record(session, { time, step, turn }) {
      const state = states.get(session) ?? empty();
      states.set(session, {
        ...state,
        lastInjectionTime: time,
        lastTurnInjectionTime: time,
        lastTurn: turn,
        lastInjectionStep: step,
      });
    },
  };
}

/**
 * 宿主半边入口：加载设置、注册状态路由、挂 `agent/pre-step` 注入。
 * @param {import("@deepseek-ai/cordis").Context} ctx - 宿主 Cordis Context。
 * @param {object} config - 条目 config（提供默认值，可被设置页覆盖）。
 */
export async function apply(ctx, config) {
  const defaults = normalizeSettings(config, DEFAULTS);
  const file = resolveStateFile(config);
  const logger = {
    warn(message) {
      try {
        if (typeof ctx.logger?.warn === "function") {
          ctx.logger.warn(message);
          return;
        }
      } catch {
        // 宿主 logger 不可用时退回 console
      }
      console.warn(`[drift-guard] ${message}`);
    },
  };

  /** 生效中的设置：状态文件优先，patch config 兜底。设置页写入后立即更新。 */
  let settings = await readState(file, defaults, logger);
  const facts = createInjectionFacts(ctx);

  /**
   * 判断这一次是否该注入，并在该注入时返回渲染好的正文。
   *
   * 两个注入点共用一个判定：节流锚点、每轮上限、最小步数必须**完全一致**，
   * 否则同一条会话里两套规则会互相打架（pre-step 刚插过、post-execute 又插一次）。
   *
   * @param {{ session: object }} agent - 当前 agent。
   * @param {{ turn: number, step: number }} position - 本步位置。
   * @returns {string | null} 正文，或不注入。
   */
  const due = (agent, { turn, step }) => {
    const current = settings;
    if (!current.enabled) return null;
    if (step < current.minStep) return null;

    const state = facts.of(agent.session);
    if (state.injectionsInTurn >= current.maxPerTurn) return null;

    const now = Date.now();
    /*
     * 时间锚点取「上一次注入」与「本轮开始」的较大者：
     *   - 同轮内：距上次注入够久就再插一条；
     *   - 新一轮：至少从本轮开始算起，不能因为上一轮很久以前注入过，就在用户
     *     刚说完话、模型还没开始干活时立刻插一条。
     * 二者都没有时（极早期日志）不触发——宁可晚一条，也不打断刚提出的问题。
     */
    const anchors = [state.lastInjectionTime, state.turnStartTime].filter((value) => typeof value === "number");
    const timeAnchor = anchors.length === 0 ? null : Math.max(...anchors);
    const byInterval =
      current.intervalMs > 0 && timeAnchor !== null && (now < timeAnchor || now - timeAnchor >= current.intervalMs);
    /*
     * 步数锚点只信「本进程内记下过的那一次」：冷启动 / resume 后从日志恢复时
     * 拿不到注入发生在第几步，此时不按步数触发，避免一上来就插一条。
     */
    const stepAnchor = state.lastTurn === turn ? state.lastInjectionStep : null;
    const bySteps =
      current.stepsBetween > 0 && stepAnchor !== null && step - stepAnchor >= current.stepsBetween;
    if (!byInterval && !bySteps) return null;

    /* 「本轮已进行」从 turn/start 算，与本轮是否注入过无关。 */
    const elapsedMs = state.turnStartTime !== null ? now - state.turnStartTime : 0;
    facts.record(agent.session, { time: now, step, turn });
    return renderText(current, { turn, step, elapsedMs });
  };

  /**
   * 构造一条 `user/message`。
   *
   * 模型侧它就是一条 role=user 的消息（和你发的话没有区别）；界面侧因为
   * `source.kind !== 'user'`，会渲染成可展开的「上下文注入」行。
   *
   * @param {string} text - 正文。
   * @param {{ turn: number, step: number }} position - 本步位置。
   * @param {string} form - `notice`（折叠行带一行摘要）或 `snapshot`（分节展开）。
   * @returns {object} 待追加的消息。
   */
  const buildMessage = (text, { turn, step }, form) => ({
    id: randomUUID(),
    role: "user",
    content: [{ type: "text", text }],
    source:
      form === "snapshot"
        ? {
            kind: name,
            form: "snapshot",
            sections: [{ name: "drift-guard", text }],
          }
        : {
            kind: name,
            form: "notice",
            summary: `自检 · turn ${turn} step ${step}`,
          },
  });

  /*
   * 注入点 ①（默认，`mode: mid-turn`）：工具刚返回、模型还要继续干活的那一刻。
   *
   * 为什么不是 pre-step：pre-step 的上下文会进入**下一次模型请求的输入**，模型
   * 看到一句「先停下来回答这几个问题」时，最常见的反应是直接输出文字并结束
   * 这一轮——用户看到的是「话题被强行收尾成一次普通答复」，而不是「一边执行
   * 一边被拉回正轨」。而 post-execute 的 `additionalContexts` 会被 agent-loop
   * 塞进 inbox 的 `next-step`，模型在同一条 turn 里继续跑工具，只是多了一段
   * 待处理上下文——正是「执行中插入、继续执行」。
   */
  ctx.on("tools/post-execute", async (exec, _result, next) => {
    const downstream = await next();
    if (settings.mode !== "mid-turn") return downstream;

    const agent = exec?.agent;
    if (agent === undefined || agent === null) return downstream;

    /*
     * `exec` 没有 turn/step：从日志位置推。
     * 位置拿不到（会话刚开、还没有 step/start）时**不注入**——宁晚一条，
     * 也不要靠猜的轮次号去累计上限。
     */
    const position = facts.positionOf(agent);
    if (position === null) return downstream;
    const { turn, step } = position;

    const text = due(agent, { turn, step });
    if (text === null) return downstream;

    const message = buildMessage(text, { turn, step }, "notice");
    if (downstream.kind === "block") {
      return {
        kind: "block",
        feedback: downstream.feedback,
        additionalContexts: [message, ...(downstream.additionalContexts ?? [])],
      };
    }
    return { ...downstream, additionalContexts: [message, ...(downstream.additionalContexts ?? [])] };
  });

  /*
   * 注入点 ②（可选，`mode: pre-step`）：与 time-context 同款。
   * 能覆盖「模型只打字、不调用工具」的场景；代价是容易让模型把这一轮结掉。
   */
  ctx.on("agent/pre-step", async ({ agent, turn, step, signal }, next) => {
    const decision = await next();
    if (settings.mode !== "pre-step") return decision;
    if (decision.kind === "reject" || signal.aborted) return decision;

    const text = due(agent, { turn, step });
    if (text === null) return decision;

    return {
      ...decision,
      messages: [...decision.messages, buildMessage(text, { turn, step }, "snapshot")],
    };
  });

  const webServer = typeof ctx.get === "function" ? ctx.get("webServer") : undefined;
  if (webServer === undefined || typeof webServer.register !== "function") {
    logger.warn("drift-guard: 没有 webServer 服务，设置页将无法读写设置（注入本身不受影响）");
    return;
  }

  /**
   * 官方准入：Host/Origin 围栏 + 浏览器会话鉴权；拿不到 connection 服务时
   * 退回同源校验（本机 loopback 部署）。
   * @returns {boolean} 是否已拒绝（已写响应）。
   */
  const rejected = (req, res) => {
    let connection;
    try {
      connection = typeof ctx.get === "function" ? ctx.get("connection") : undefined;
    } catch {
      connection = undefined;
    }
    if (typeof connection?.requestRejection === "function") {
      const rejection = connection.requestRejection(req);
      if (rejection === undefined) return false;
      res.statusCode = rejection;
      res.end();
      return true;
    }
    const origin = req.headers.origin;
    const host = req.headers.host;
    if (typeof origin === "string" && origin !== "" && host !== undefined) {
      try {
        if (new URL(origin).host !== host) {
          res.statusCode = 403;
          res.end();
          return true;
        }
      } catch {
        res.statusCode = 403;
        res.end();
        return true;
      }
    }
    return false;
  };

  const handler = async (req, res) => {
    try {
      if (rejected(req, res)) return;
      if (req.method === "GET") {
        sendJson(res, 200, { version: STATE_VERSION, stateFile: file, settings });
        return;
      }
      if (req.method !== "POST") {
        sendMethodNotAllowed(res, "GET, POST");
        return;
      }
      const contentType = String(req.headers["content-type"] ?? "").split(";", 1)[0].trim().toLowerCase();
      if (contentType !== "application/json") {
        sendJson(res, 415, { error: "content-type must be application/json" });
        return;
      }
      const body = await readBoundedBody(req);
      if (body === null) {
        sendJson(res, 413, { error: "request body too large" });
        return;
      }
      let parsed;
      try {
        parsed = JSON.parse(body);
      } catch {
        sendJson(res, 400, { error: "invalid JSON" });
        return;
      }
      const next = normalizeSettings({ ...settings, ...(parsed ?? {}) }, defaults);
      await writeState(file, next);
      settings = next;
      sendJson(res, 200, { version: STATE_VERSION, stateFile: file, settings });
    } catch (error) {
      logger.warn(`drift-guard: 处理 ${STATE_PATH} 失败：${String(error)}`);
      if (!res.headersSent) sendJson(res, 500, { error: "internal error" });
      else res.end();
    }
  };

  ctx.effect(() => webServer.register({ kind: "exact", path: STATE_PATH, handler }), `drift-guard: ${STATE_PATH}`);
}
