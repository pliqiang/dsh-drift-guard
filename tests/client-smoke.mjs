/**
 * 客户端半边的离线冒烟测试：不需要浏览器，用极简替身跑一遍 factory/apply。
 *
 *   node tests/client-smoke.mjs
 *
 * 两个场景，覆盖「页面显示原始 key」这个真实事故：
 *   A. locale 服务正常（bind 能翻译）——走宿主路径；
 *   B. locale 服务翻译不出本插件命名空间（返回 key）——必须靠自带字典兜底，
 *      页面不能出现 `settings.text.title` 这种原始 key。
 */

import { readFileSync } from "node:fs";
import vm from "node:vm";

const FAILS = [];
function check(label, cond, detail) {
  if (cond) console.log(`  ok   ${label}`);
  else {
    FAILS.push(label);
    console.log(`  FAIL ${label}${detail === undefined ? "" : ` — ${detail}`}`);
  }
}

const SOURCE = readFileSync(new URL("../client.js", import.meta.url), "utf8");

const FakeReact = {
  createElement(type, props, ...children) {
    return { type, props: props ?? {}, children };
  },
  Fragment: Symbol("Fragment"),
  useState(initial) {
    return [typeof initial === "function" ? initial() : initial, () => {}];
  },
  useEffect() {},
  useSyncExternalStore(_subscribe, getSnapshot) {
    return getSnapshot();
  },
};

/**
 * 在独立 sandbox 里加载客户端模块并跑一次 apply。
 * @param options.localeStub - 传入 ctx.get('locale') 的替身；null 表示宿主没有 locale 服务。
 * @param options.lang - document.documentElement.lang。
 */
function runClient({ localeStub, lang }) {
  const slotCalls = [];
  const registrations = [];
  const effects = [];
  const styles = [];
  let loaded = null;

  const sandbox = {
    console, setTimeout, clearTimeout, URL, JSON, Object, Array, String, Number, Math, Promise, Symbol, Date, Error,
    document: {
      documentElement: { lang },
      head: { appendChild: (tag) => styles.push(tag) },
      createElement: (tag) => ({ tag, dataset: {}, textContent: "", remove() {} }),
      querySelector: () => null,
    },
    fetch: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        settings: {
          enabled: true,
          mode: "mid-turn",
          text: "PROBE TEXT",
          intervalMs: 180000,
          stepsBetween: 0,
          minStep: 2,
          maxPerTurn: 4,
          includeElapsed: true,
        },
      }),
    }),
  };
  sandbox.window = { __ModuleLoader__: { load: (def) => (loaded = def) } };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(SOURCE, sandbox, { filename: "client.js" });

  const plugin = loaded.factory((name) => {
    if (name === "react") return FakeReact;
    throw new Error(`unexpected require: ${name}`);
  });

  const ctx = {
    slots: {
      inject(key, callback) {
        slotCalls.push(key);
        registrations.push(callback());
      },
      register(options, component) {
        registrations.push({ options, component });
        return () => {};
      },
    },
    effect(factory, label) {
      const disposer = factory();
      effects.push({ label, disposed: typeof disposer === "function" });
      return () => {};
    },
    get(name) {
      if (name === "locale") return localeStub ?? undefined;
      return undefined;
    },
  };

  plugin.apply(ctx);
  return { plugin, loaded, slotCalls, registrations, effects, styles };
}

/** 递归展开函数组件，得到纯元素树。 */
function renderTree(node, depth = 0) {
  if (node === null || node === undefined || depth > 60) return node;
  if (typeof node === "string" || typeof node === "number") return node;
  if (Array.isArray(node)) return node.map((child) => renderTree(child, depth + 1));
  if (typeof node !== "object") return node;
  const { type, props, children } = node;
  if (typeof type === "function") return renderTree(type({ ...props, children }), depth + 1);
  return {
    type: typeof type === "symbol" ? "Fragment" : type,
    props,
    children: (children ?? []).map((child) => renderTree(child, depth + 1)),
  };
}

/* ==================== 场景 A：locale 服务正常 ==================== */
console.log("场景 A：locale 服务可用");
const happyLocale = {
  bind: () => (key) => `t:${key}`,
  register: () => () => {},
  subscribe: () => () => {},
  getSnapshot: () => ({ active: "zh", locales: [], revision: 1 }),
};
const A = runClient({ localeStub: happyLocale, lang: "zh-CN" });

check("模块已注册到 ModuleLoader", A.loaded !== null && A.loaded.id === "dsh-drift-guard", A.loaded?.id);
check("声明 slots 注入", A.plugin.inject.includes("slots"));
check("导出 apply", typeof A.plugin.apply === "function");
check("注入到 settings.section 槽位", A.slotCalls.includes("settings.section"));
const regA = A.registrations.find((entry) => entry && entry.options);
check("注册项 id 为 drift-guard", regA?.options?.id === "drift-guard");
check("注册项 order 是数字", typeof regA?.options?.order === "number");
check("label 是 thunk（跟随语言切换）", typeof regA?.options?.label === "function");
check("label 走宿主 locale", regA?.options?.label() === "t:settings.nav", regA?.options?.label());
check("样式已注入并登记清理", A.styles.length === 1 && A.effects.some((e) => e.label.includes("styles")));
check("字典已登记", A.effects.some((e) => e.label.includes("dictionaries")));

const treeA = renderTree(regA.component({}));
const jsonA = JSON.stringify(treeA, (k, v) => (typeof v === "function" ? "[fn]" : v));
check("组件渲染成 div", treeA?.type === "div", String(treeA?.type));
check("标题使用宿主翻译", jsonA.includes("t:settings.title"));
check("包含正文文本框", jsonA.includes("dg-textarea"));
check("包含保存按钮", jsonA.includes("t:settings.save"));
check("包含注入时机选择器", jsonA.includes("dg-seg") && jsonA.includes("dg-segItem"));
check("正文默认值要求可见输出（不要只写在思考里）", jsonA.includes("先输出一行可见汇总结论") && jsonA.includes("不要只写在思考里"));
check("正文默认值要求计划步骤级核对", jsonA.includes("计划文档") && jsonA.includes("违反步骤要求"));
check("正文默认值要求答完继续执行", jsonA.includes("不要结束本轮"));
check("正文默认值不再出现「先暂时停止」", !jsonA.includes("先暂时停止"));
check("正文默认值不再要求「每问一行」", !jsonA.includes("每问一行"));

/* ==================== 场景 B：locale 翻译不出本命名空间 ==================== */
console.log("\n场景 B：locale 服务把 key 原样返回（截图里的真实事故）");
const brokenLocale = {
  // 关键：命名空间不对 → 查不到词条 → 返回 key 本身
  bind: () => (key) => key,
  register: () => () => {},
  subscribe: () => () => {},
  getSnapshot: () => ({ active: "zh", locales: [], revision: 1 }),
};
const B = runClient({ localeStub: brokenLocale, lang: "zh-CN" });
const regB = B.registrations.find((entry) => entry && entry.options);
const treeB = renderTree(regB.component({}));
const jsonB = JSON.stringify(treeB, (k, v) => (typeof v === "function" ? "[fn]" : v));

check("页面不出现原始 key（settings.text.title）", !jsonB.includes("settings.text.title"), "仍显示原始 key");
check("页面不出现 settings.note 原始 key", !jsonB.includes("settings.note"));
check("label 仍有可读文字", regB.options.label() === "跑偏自检", regB.options.label());
check("自带 zh 字典生效", jsonB.includes("自检正文") && jsonB.includes("注入时机"), "字典未兜底");

/* ==================== 场景 C：完全没有 locale 服务 ==================== */
console.log("\n场景 C：宿主没有 locale 服务");
const C = runClient({ localeStub: null, lang: "en-US" });
const regC = C.registrations.find((entry) => entry && entry.options);
const jsonC = JSON.stringify(renderTree(regC.component({})), (k, v) => (typeof v === "function" ? "[fn]" : v));
check("英文环境回退到 en 字典", jsonC.includes("Self-check text"), "未回退到英文");
check("英文环境不出现原始 key", !jsonC.includes("settings.text.title"));

console.log("");
if (FAILS.length === 0) {
  console.log("全部通过");
} else {
  console.log(`${FAILS.length} 项失败：${FAILS.join(" / ")}`);
  process.exitCode = 1;
}
