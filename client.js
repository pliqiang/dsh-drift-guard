/**
 * dsh-drift-guard — 浏览器半边。
 *
 * 只做一件事：在「设置」里加一页「跑偏自检」，让文案与节流参数随时可改，
 * 改完点保存即刻生效（宿主把设置写进自己的状态文件，不需要重装插件、
 * 也不需要编辑 profile 的 cordis.patch.yml）。
 *
 * 为什么设置不放进 patch 的 config：
 *   - config 是 profile patch 层的东西，改一次要么装一次、要么手改 YAML；
 *   - 这里走插件自己的宿主状态文件（GET/POST /plugins/dsh-drift-guard/state），
 *     设置页和宿主半边读写同一份，跨浏览器、跨设备一致。
 *
 * 草稿为什么放在模块级：
 *   设置分区由宿主 `renderSlot('settings.section')` 渲染，对话流式输出会持续
 *   触发整页重渲染，分区被重挂载时组件状态全部丢失——正在写的提示词会凭空
 *   消失。草稿因此提升到模块级 store，重挂载后原样读回。
 *
 * @module dsh-drift-guard
 */

window.__ModuleLoader__.load({
  id: "dsh-drift-guard",
  factory: function factory(require) {
    "use strict";

    var React = require("react");
    var h = React.createElement;

    var PLUGIN_ID = "dsh-drift-guard";
    var NS = "drift-guard";
    var STATE_URL = "/plugins/dsh-drift-guard/state";
    var STYLE_ID = PLUGIN_ID + "/settings.css";

    var MAX_TEXT_CHARS = 4000;

    /* ------------------------------------------------------------------ */
    /* 文案                                                                */
    /* ------------------------------------------------------------------ */

    var zh = {
      "meta.title": "跑偏自检",
      "meta.description": "长任务跑到一定时间后，在模型请求末尾追一条自检提问，把跑偏的模型拉回目标。",
      "settings.nav": "跑偏自检",
      "settings.title": "跑偏自检",
      "settings.description": "到达间隔后，在下一步模型请求的末尾追加一条上下文、要求模型回答这几个问题。改动点保存后立即生效，下一轮开始按新设置执行。",
      "settings.enabled.title": "启用自检",
      "settings.enabled.description": "关闭后完全不注入，对模型请求零影响。",
      "settings.mode.title": "注入时机",
      "settings.mode.description": "「执行中」在工具返回后插入，模型在同一轮继续干活，不会把话题收尾成一次答复——这是默认值。「请求前」在每一步模型请求前插入，能覆盖只打字不调用工具的场景，但模型更容易答完就结束这一轮。",
      "settings.mode.midTurn": "执行中（推荐）",
      "settings.mode.preStep": "请求前",
      "settings.text.title": "自检正文",
      "settings.text.description": "到达触发条件时，这段文字会作为一条 user 消息追加到本次模型请求末尾。可以改成任何你想要的追问。",
      "settings.text.placeholder": "到达触发条件时注入的正文",
      "settings.text.reset": "恢复默认四问",
      "settings.text.counter": "{count} / {max} 字",
      "settings.interval.title": "按时间间隔",
      "settings.interval.description": "距上一次注入满这么多秒，就再注入一次。0 = 关闭时间触发。",
      "settings.interval.unit": "秒",
      "settings.steps.title": "按步数间隔",
      "settings.steps.description": "距上一次注入满这么多步，就再注入一次。0 = 关闭步数触发。",
      "settings.steps.unit": "步",
      "settings.minStep.title": "最小步数",
      "settings.minStep.description": "本轮第一步不打断——刚发出的问题还没开始干活时不自检。",
      "settings.maxPerTurn.title": "每轮上限",
      "settings.maxPerTurn.description": "同一轮对话里最多注入几次，防止把上下文撑大、也防止模型一直在自检。",
      "settings.maxPerTurn.unit": "次",
      "settings.elapsed.title": "附带耗时",
      "settings.elapsed.description": "在正文后面追一行「本轮第几步、已进行多久」，让模型知道自己跑了多久。",
      "settings.save": "保存",
      "settings.saving": "保存中…",
      "settings.saved": "已保存",
      "settings.failed": "保存失败：{reason}",
      "settings.reload": "重新载入",
      "settings.unsaved": "有未保存的改动",
      "settings.loading": "正在读取设置…",
      "settings.loadFailed": "读取设置失败：{reason}。下面的值是默认值，保存会覆盖宿主上的设置。",
      "settings.note": "注入的是一条 source.kind = drift-guard 的上下文消息：模型侧和你自己发的消息没有区别，但会话里显示为一条可展开的「上下文注入」行，日志和活动统计能区分开。",
      "settings.invalid": "请输入 {min}–{max} 之间的整数。"
    };

    var en = {
      "meta.title": "Drift guard",
      "meta.description": "Appends a self-check prompt to the model request once a long task runs for a while, pulling a drifting model back to its goal.",
      "settings.nav": "Drift guard",
      "settings.title": "Drift guard",
      "settings.description": "When the interval elapses, one context message is appended to the next model request asking the model to answer these questions. Changes apply immediately after saving, starting with the next turn.",
      "settings.enabled.title": "Enable self-check",
      "settings.enabled.description": "When off, nothing is ever injected and model requests are untouched.",
      "settings.mode.title": "Injection point",
      "settings.mode.description": "\"Mid-turn\" inserts after a tool returns, so the model keeps working inside the same turn instead of wrapping the topic up as an answer — this is the default. \"Before request\" inserts ahead of each model request; it also covers typing-only steps, but the model is more likely to answer and end the turn.",
      "settings.mode.midTurn": "Mid-turn (recommended)",
      "settings.mode.preStep": "Before request",
      "settings.text.title": "Self-check text",
      "settings.text.description": "Once the trigger fires, this text is appended to the current model request as a user message. Replace it with any wording you want.",
      "settings.text.placeholder": "Text injected when the trigger fires",
      "settings.text.reset": "Restore default questions",
      "settings.text.counter": "{count} / {max} characters",
      "settings.interval.title": "Time interval",
      "settings.interval.description": "Inject again once this many seconds have passed since the last injection. 0 disables the timer trigger.",
      "settings.interval.unit": "s",
      "settings.steps.title": "Step interval",
      "settings.steps.description": "Inject again once this many steps have passed since the last injection. 0 disables the step trigger.",
      "settings.steps.unit": "steps",
      "settings.minStep.title": "Minimum step",
      "settings.minStep.description": "Never interrupt the first steps — a freshly asked question has not started working yet.",
      "settings.maxPerTurn.title": "Per-turn cap",
      "settings.maxPerTurn.description": "Maximum injections in one turn, so the context does not balloon and the model does not keep self-checking.",
      "settings.maxPerTurn.unit": "times",
      "settings.elapsed.title": "Include elapsed time",
      "settings.elapsed.description": "Append a line naming the current step and how long the turn has been running.",
      "settings.save": "Save",
      "settings.saving": "Saving…",
      "settings.saved": "Saved",
      "settings.failed": "Save failed: {reason}",
      "settings.reload": "Reload",
      "settings.unsaved": "Unsaved changes",
      "settings.loading": "Loading settings…",
      "settings.loadFailed": "Could not read settings: {reason}. The values below are defaults; saving overwrites the host copy.",
      "settings.note": "The injected message carries source.kind = drift-guard: the model cannot tell it apart from your own message, but the session renders it as an expandable context-injection row and the log keeps it distinguishable.",
      "settings.invalid": "Enter an integer between {min} and {max}."
    };

    /** 默认自检文案：与宿主半边 DEFAULT_TEXT 同值副本（客户端不能 import 主机模块）。 */
    var DEFAULT_TEXT = [
      "【自动自检 · 不是新指令，也不要当作对用户的回复】",
      "先输出一行可见汇总结论，再继续调用工具（不要只写在思考里）：",
      "目标/plan → 进度对应哪部分 → 是否符合要求（有计划文档时先读对应步骤，检查是否违反步骤要求）→ 还差什么 → 是否完成。",
      "不符合要求时先纠正，不要结束本轮。"
    ].join("\n");

    /**
     * 注入时机：与宿主半边 MODES 同值副本。
     *
     * `mid-turn` 走 tools/post-execute 的 additionalContexts（inbox next-step），
     * 模型在同一轮继续干活；`pre-step` 走 agent/pre-step，容易让模型把这一轮
     * 收尾成一次普通答复。
     */
    var MODES = ["mid-turn", "pre-step"];

    var DEFAULT_FIELDS = {
      enabled: true,
      mode: "mid-turn",
      intervalMs: 180000,
      stepsBetween: 0,
      minStep: 2,
      maxPerTurn: 4,
      includeElapsed: true
    };

    /* ------------------------------------------------------------------ */
    /* 模块级 store：跨重挂载存活                                          */
    /* ------------------------------------------------------------------ */

    var initial = freeze({
      settings: null,
      loaded: false,
      error: null,
      draft: null,
      saving: false,
      savedAt: 0,
      saveError: null
    });

    var snapshot = initial;
    var listeners = [];

    function freeze(value) {
      return Object.freeze(value);
    }

    function publish(patch) {
      snapshot = freeze(Object.assign({}, snapshot, patch));
      var current = listeners.slice();
      for (var i = 0; i < current.length; i += 1) current[i]();
    }

    function subscribe(listener) {
      listeners.push(listener);
      return function () {
        var at = listeners.indexOf(listener);
        if (at !== -1) listeners.splice(at, 1);
      };
    }

    function getSnapshot() {
      return snapshot;
    }

    /** 把宿主返回值整理成 {enabled, text, intervalSeconds, ...} 的界面形状。 */
    function toDraft(settings) {
      var source = settings || {};
      return {
        enabled: source.enabled === true,
        mode: MODES.indexOf(source.mode) !== -1 ? source.mode : DEFAULT_FIELDS.mode,
        text: typeof source.text === "string" ? source.text : DEFAULT_TEXT,
        intervalSeconds: Math.round((typeof source.intervalMs === "number" ? source.intervalMs : DEFAULT_FIELDS.intervalMs) / 1000),
        stepsBetween: typeof source.stepsBetween === "number" ? source.stepsBetween : DEFAULT_FIELDS.stepsBetween,
        minStep: typeof source.minStep === "number" ? source.minStep : DEFAULT_FIELDS.minStep,
        maxPerTurn: typeof source.maxPerTurn === "number" ? source.maxPerTurn : DEFAULT_FIELDS.maxPerTurn,
        includeElapsed: source.includeElapsed === true
      };
    }

    /** 界面草稿 → 宿主设置。 */
    function toSettings(draft) {
      return {
        enabled: draft.enabled === true,
        mode: MODES.indexOf(draft.mode) !== -1 ? draft.mode : DEFAULT_FIELDS.mode,
        text: String(draft.text || "").slice(0, MAX_TEXT_CHARS),
        intervalMs: Math.round(Math.max(0, Number(draft.intervalSeconds) || 0) * 1000),
        stepsBetween: Math.max(0, Math.trunc(Number(draft.stepsBetween) || 0)),
        minStep: Math.max(1, Math.trunc(Number(draft.minStep) || 1)),
        maxPerTurn: Math.max(1, Math.trunc(Number(draft.maxPerTurn) || 1)),
        includeElapsed: draft.includeElapsed === true
      };
    }

    /** 当前要显示的草稿：有未保存改动用草稿，否则用宿主值。 */
    function effectiveDraft() {
      return snapshot.draft !== null ? snapshot.draft : toDraft(snapshot.settings);
    }

    function patchDraft(patch) {
      var next = Object.assign({}, effectiveDraft(), patch);
      publish({ draft: next });
    }

    function sameDraft(a, b) {
      return (
        a.enabled === b.enabled &&
        a.mode === b.mode &&
        a.text === b.text &&
        a.intervalSeconds === b.intervalSeconds &&
        a.stepsBetween === b.stepsBetween &&
        a.minStep === b.minStep &&
        a.maxPerTurn === b.maxPerTurn &&
        a.includeElapsed === b.includeElapsed
      );
    }

    function isDirty() {
      if (snapshot.draft === null) return false;
      return !sameDraft(snapshot.draft, toDraft(snapshot.settings));
    }

    /* ------------------------------------------------------------------ */
    /* 宿主读写                                                            */
    /* ------------------------------------------------------------------ */

    function readError(payload, fallback) {
      if (payload && typeof payload.error === "string" && payload.error !== "") return payload.error;
      return fallback;
    }

    async function loadSettings() {
      try {
        var response = await fetch(STATE_URL, { method: "GET", credentials: "same-origin", cache: "no-store" });
        if (!response.ok) throw new Error("HTTP " + String(response.status));
        var payload = await response.json();
        var settings = payload && payload.settings ? payload.settings : payload;
        publish({ settings: settings, loaded: true, error: null, draft: null });
      } catch (error) {
        publish({
          loaded: true,
          error: String((error && error.message) || error),
          settings: Object.assign({}, DEFAULT_FIELDS, { text: DEFAULT_TEXT }),
          draft: null
        });
      }
    }

    async function saveDraft() {
      if (snapshot.saving) return;
      var candidate = toSettings(effectiveDraft());
      publish({ saving: true, saveError: null });
      try {
        var response = await fetch(STATE_URL, {
          method: "POST",
          credentials: "same-origin",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(candidate)
        });
        var payload = await response.json().catch(function () {
          return null;
        });
        if (!response.ok) throw new Error(readError(payload, "HTTP " + String(response.status)));
        var saved = payload && payload.settings ? payload.settings : candidate;
        publish({ settings: saved, draft: null, saving: false, savedAt: Date.now(), saveError: null });
      } catch (error) {
        publish({ saving: false, saveError: String((error && error.message) || error) });
      }
    }

    /* ------------------------------------------------------------------ */
    /* 样式                                                                */
    /* ------------------------------------------------------------------ */

    var CSS = [
      ".dg-page{display:flex;flex-direction:column;width:100%;max-width:720px;padding:4px 0 24px}",
      ".dg-title{font-size:16px;line-height:24px;font-weight:600;color:var(--dsw-alias-label-primary);margin:0 0 4px}",
      ".dg-description{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary);margin:0 0 16px}",
      ".dg-row{display:flex;align-items:flex-start;justify-content:space-between;gap:24px;padding:14px 0;border-top:1px solid var(--dsw-alias-border-l2)}",
      ".dg-row:last-of-type{border-bottom:1px solid var(--dsw-alias-border-l2)}",
      ".dg-row-body{min-width:0;flex:1}",
      ".dg-row-title{font-size:13px;line-height:20px;font-weight:500;color:var(--dsw-alias-label-primary)}",
      ".dg-row-description{margin-top:4px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}",
      ".dg-row-value{display:flex;align-items:center;gap:6px;flex:none;flex-wrap:wrap;justify-content:flex-end}",
      ".dg-block{display:flex;flex-direction:column;gap:8px;padding:14px 0;border-top:1px solid var(--dsw-alias-border-l2)}",
      ".dg-textarea{box-sizing:border-box;width:100%;min-height:132px;padding:10px 12px;border-radius:var(--dsw-radius-md);border:.5px solid var(--dsw-alias-border-l4);background:0 0;color:var(--dsw-alias-label-primary);font:400 13px/20px var(--ds-font-family-code,ui-monospace,monospace);resize:vertical}",
      ".dg-textarea:focus-visible{outline:var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:-2px}",
      ".dg-textarea:disabled{opacity:.55}",
      ".dg-counter{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums}",
      ".dg-textActions{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}",
      ".dg-number{box-sizing:border-box;width:88px;height:28px;padding:0 8px;border-radius:var(--dsw-radius-sm);border:.5px solid var(--dsw-alias-border-l4);background:0 0;color:var(--dsw-alias-label-primary);font-size:13px;line-height:18px}",
      ".dg-number:focus-visible{outline:var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:-2px}",
      ".dg-unit{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}",
      ".dg-invalid{flex-basis:100%;text-align:right;font-size:12px;line-height:18px;color:var(--dsw-alias-state-error-primary)}",
      ".dg-note{margin-top:14px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}",
      ".dg-switch{position:relative;display:inline-flex;flex:none;align-items:center;width:36px;height:20px;padding:0;border:none;border-radius:999px;cursor:pointer;background:var(--dsw-alias-bg-l3);transition:background .15s ease}",
      '.dg-switch[aria-checked="true"]{background:var(--dsw-alias-state-business-primary)}',
      '.dg-switch::after{content:"";position:absolute;left:2px;top:2px;width:16px;height:16px;border-radius:50%;background:var(--dsw-alias-bg-l1,#fff);transition:transform .15s ease}',
      '.dg-switch[aria-checked="true"]::after{transform:translateX(16px)}',
      ".dg-switch:focus-visible{outline:var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px}",
      /* 分段选择器：与官方 SegmentedTabs 同观感（圆角底 + 选中项浮起）。 */
      ".dg-seg{display:inline-flex;flex:none;padding:2px;gap:2px;border-radius:var(--dsw-radius-sm);box-shadow:inset 0 0 0 .5px var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1)}",
      ".dg-segItem{box-sizing:border-box;height:24px;padding:0 10px;border:.5px solid transparent;border-radius:var(--dsw-radius-xs);background:0 0;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px;cursor:pointer;white-space:nowrap}",
      '.dg-segItem[data-selected="true"]{border-color:var(--dsw-alias-border-l3);background:var(--dsw-alias-bg-layer-3);color:var(--dsw-alias-label-primary);font-weight:600}',
      ".dg-segItem:hover:not(:disabled):not([data-selected=\"true\"]){color:var(--dsw-alias-label-primary)}",
      ".dg-segItem:disabled{cursor:default;opacity:.45}",
      ".dg-segItem:focus-visible{outline:var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:0}",
      ".dg-footer{display:flex;align-items:center;gap:12px;margin-top:18px;flex-wrap:wrap}",
      ".dg-button{box-sizing:border-box;height:28px;padding:0 14px;border-radius:var(--dsw-radius-sm);border:.5px solid var(--dsw-alias-border-l4);background:0 0;color:var(--dsw-alias-label-primary);font-size:13px;line-height:18px;cursor:pointer}",
      ".dg-button:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}",
      ".dg-button:disabled{cursor:default;opacity:.45}",
      ".dg-button[data-primary]{border-color:transparent;background:var(--dsw-alias-state-business-primary);color:var(--dsw-alias-label-primary-foreground,#fff)}",
      ".dg-button[data-primary]:disabled{opacity:.45}",
      ".dg-button:focus-visible{outline:var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px}",
      ".dg-status{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}",
      ".dg-status[data-tone=error]{color:var(--dsw-alias-state-error-primary)}",
      ".dg-status[data-tone=success]{color:var(--dsw-alias-state-success-primary,var(--dsw-alias-label-secondary))}"
    ].join("\n");

    /* ------------------------------------------------------------------ */
    /* 组件                                                                */
    /* ------------------------------------------------------------------ */

    function useStore() {
      return React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
    }

    function Switch(props) {
      return h("button", {
        type: "button",
        role: "switch",
        className: "dg-switch",
        "aria-checked": props.checked === true,
        "aria-label": props.label,
        disabled: props.disabled === true,
        onClick: function () {
          if (props.disabled === true) return;
          props.onChange(props.checked !== true);
        }
      });
    }

    function Row(props) {
      return h(
        "div",
        { className: "dg-row" },
        h(
          "div",
          { className: "dg-row-body" },
          h("div", { className: "dg-row-title" }, props.title),
          props.description ? h("div", { className: "dg-row-description" }, props.description) : null
        ),
        h("div", { className: "dg-row-value" }, props.children)
      );
    }

    /**
     * 数字输入：本地草稿，失焦/回车才提交，避免每敲一位就写一次宿主。
     * @param props - value / min / max / unit / label / invalidText / onCommit。
     */
    function NumberInput(props) {
      var state = React.useState(String(props.value));
      var draft = state[0];
      var setDraft = state[1];
      var bad = React.useState(false);
      var invalid = bad[0];
      var setInvalid = bad[1];

      React.useEffect(
        function () {
          setDraft(String(props.value));
          setInvalid(false);
        },
        [props.value]
      );

      var commit = function () {
        var parsed = Number(String(draft).trim());
        if (!Number.isFinite(parsed) || Math.round(parsed) !== parsed || parsed < props.min || parsed > props.max) {
          setInvalid(true);
          return;
        }
        setInvalid(false);
        if (parsed !== props.value) props.onCommit(parsed);
        else setDraft(String(props.value));
      };

      return h(
        React.Fragment,
        null,
        h("input", {
          className: "dg-number",
          type: "number",
          min: props.min,
          max: props.max,
          step: 1,
          value: draft,
          disabled: props.disabled === true,
          "aria-label": props.label,
          "aria-invalid": invalid ? "true" : undefined,
          onChange: function (event) {
            setDraft(event.target.value);
            setInvalid(false);
          },
          onBlur: commit,
          onKeyDown: function (event) {
            if (event.key !== "Enter") return;
            event.preventDefault();
            commit();
          }
        }),
        h("span", { className: "dg-unit" }, props.unit),
        invalid ? h("span", { className: "dg-invalid" }, props.invalidText) : null
      );
    }

    /**
     * 分段选择器：两个选项，样式对齐宿主的分段控件（.dg-seg）。
     * @param props - value / options（[{value,label}]）/ label / onChange / disabled。
     */
    function Segmented(props) {
      return h(
        "div",
        { className: "dg-seg", role: "radiogroup", "aria-label": props.label },
        props.options.map(function (option) {
          var selected = option.value === props.value;
          return h(
            "button",
            {
              key: option.value,
              type: "button",
              role: "radio",
              "aria-checked": selected ? "true" : "false",
              className: "dg-segItem",
              "data-selected": selected ? "true" : "false",
              disabled: props.disabled === true,
              onClick: function () {
                if (props.disabled === true || selected) return;
                props.onChange(option.value);
              }
            },
            option.label
          );
        })
      );
    }

    function format(template, vars) {
      var out = String(template);
      if (!vars) return out;
      Object.keys(vars).forEach(function (key) {
        out = out.split("{" + key + "}").join(String(vars[key]));
      });
      return out;
    }

    /**
     * 设置页。所有改动先落模块级草稿，点「保存」才提交给宿主，
     * 避免每敲一个字都写一次宿主设置文档。
     */
    function DriftGuardSettings(props) {
      var t = typeof props.t === "function" ? props.t : function (key) {
        return (zh[key] || en[key] || key);
      };
      var state = useStore();
      var loading = !state.loaded;
      var draft = effectiveDraft();
      var dirty = isDirty();
      var busy = state.saving;

      var status = null;
      var tone = "muted";
      if (state.saveError !== null) {
        status = format(t("settings.failed"), { reason: state.saveError });
        tone = "error";
      } else if (state.error !== null) {
        status = format(t("settings.loadFailed"), { reason: state.error });
        tone = "error";
      } else if (state.saving) {
        status = t("settings.saving");
      } else if (state.savedAt > 0 && !dirty) {
        status = t("settings.saved");
        tone = "success";
      } else if (dirty) {
        status = t("settings.unsaved");
      } else if (loading) {
        status = t("settings.loading");
      }

      return h(
        "div",
        { className: "dg-page" },
        h("div", { className: "dg-title" }, t("settings.title")),
        h("div", { className: "dg-description" }, t("settings.description")),

        h(
          Row,
          { title: t("settings.enabled.title"), description: t("settings.enabled.description") },
          h(Switch, {
            checked: draft.enabled,
            disabled: loading,
            label: t("settings.enabled.title"),
            onChange: function (next) {
              patchDraft({ enabled: next });
            }
          })
        ),

        h(
          Row,
          { title: t("settings.mode.title"), description: t("settings.mode.description") },
          h(Segmented, {
            value: draft.mode,
            label: t("settings.mode.title"),
            disabled: loading,
            options: [
              { value: "mid-turn", label: t("settings.mode.midTurn") },
              { value: "pre-step", label: t("settings.mode.preStep") }
            ],
            onChange: function (next) {
              patchDraft({ mode: next });
            }
          })
        ),

        h(
          "div",
          { className: "dg-block" },
          h("div", { className: "dg-row-title" }, t("settings.text.title")),
          h("div", { className: "dg-row-description" }, t("settings.text.description")),
          h("textarea", {
            className: "dg-textarea",
            value: draft.text,
            rows: 6,
            maxLength: MAX_TEXT_CHARS,
            placeholder: t("settings.text.placeholder"),
            "aria-label": t("settings.text.title"),
            disabled: loading,
            onChange: function (event) {
              patchDraft({ text: event.target.value });
            }
          }),
          h(
            "div",
            { className: "dg-textActions" },
            h("span", { className: "dg-counter" }, format(t("settings.text.counter"), { count: draft.text.length, max: MAX_TEXT_CHARS })),
            h(
              "button",
              {
                type: "button",
                className: "dg-button",
                disabled: loading,
                onClick: function () {
                  patchDraft({ text: DEFAULT_TEXT });
                }
              },
              t("settings.text.reset")
            )
          )
        ),

        h(
          Row,
          { title: t("settings.interval.title"), description: t("settings.interval.description") },
          h(NumberInput, {
            value: draft.intervalSeconds,
            min: 0,
            max: 86400,
            unit: t("settings.interval.unit"),
            label: t("settings.interval.title"),
            invalidText: format(t("settings.invalid"), { min: 0, max: 86400 }),
            disabled: loading,
            onCommit: function (next) {
              patchDraft({ intervalSeconds: next });
            }
          })
        ),

        h(
          Row,
          { title: t("settings.steps.title"), description: t("settings.steps.description") },
          h(NumberInput, {
            value: draft.stepsBetween,
            min: 0,
            max: 500,
            unit: t("settings.steps.unit"),
            label: t("settings.steps.title"),
            invalidText: format(t("settings.invalid"), { min: 0, max: 500 }),
            disabled: loading,
            onCommit: function (next) {
              patchDraft({ stepsBetween: next });
            }
          })
        ),

        h(
          Row,
          { title: t("settings.minStep.title"), description: t("settings.minStep.description") },
          h(NumberInput, {
            value: draft.minStep,
            min: 1,
            max: 500,
            unit: t("settings.steps.unit"),
            label: t("settings.minStep.title"),
            invalidText: format(t("settings.invalid"), { min: 1, max: 500 }),
            disabled: loading,
            onCommit: function (next) {
              patchDraft({ minStep: next });
            }
          })
        ),

        h(
          Row,
          { title: t("settings.maxPerTurn.title"), description: t("settings.maxPerTurn.description") },
          h(NumberInput, {
            value: draft.maxPerTurn,
            min: 1,
            max: 50,
            unit: t("settings.maxPerTurn.unit"),
            label: t("settings.maxPerTurn.title"),
            invalidText: format(t("settings.invalid"), { min: 1, max: 50 }),
            disabled: loading,
            onCommit: function (next) {
              patchDraft({ maxPerTurn: next });
            }
          })
        ),

        h(
          Row,
          { title: t("settings.elapsed.title"), description: t("settings.elapsed.description") },
          h(Switch, {
            checked: draft.includeElapsed,
            disabled: loading,
            label: t("settings.elapsed.title"),
            onChange: function (next) {
              patchDraft({ includeElapsed: next });
            }
          })
        ),

        h(
          "div",
          { className: "dg-footer" },
          h(
            "button",
            {
              type: "button",
              className: "dg-button",
              "data-primary": "true",
              disabled: loading || busy || !dirty,
              onClick: function () {
                void saveDraft();
              }
            },
            busy ? t("settings.saving") : t("settings.save")
          ),
          h(
            "button",
            {
              type: "button",
              className: "dg-button",
              disabled: loading || busy,
              onClick: function () {
                publish({ draft: null, saveError: null });
                void loadSettings();
              }
            },
            t("settings.reload")
          ),
          status !== null ? h("span", { className: "dg-status", "data-tone": tone }, status) : null
        ),

        h("div", { className: "dg-note" }, t("settings.note"))
      );
    }

    /* ------------------------------------------------------------------ */
    /* 入口                                                                */
    /* ------------------------------------------------------------------ */

    /** 当前语言是否中文（locale 服务不可用时的兜底判断）。 */
    function prefersChinese(locale) {
      try {
        if (locale !== undefined && typeof locale.getSnapshot === "function") {
          var snapshot = locale.getSnapshot();
          var active = snapshot && snapshot.active;
          if (typeof active === "string" && active !== "") return active.toLowerCase().indexOf("zh") === 0;
        }
      } catch {
        /* 落到 document.lang */
      }
      return (
        typeof document !== "undefined" &&
        String(document.documentElement && document.documentElement.lang ? document.documentElement.lang : "")
          .toLowerCase()
          .indexOf("zh") === 0
      );
    }

    /** 参数插值：替换 {name} 占位符。 */
    function interpolate(template, params) {
      if (!params) return template;
      return String(template).replace(/\{(\w+)\}/g, function (match, name) {
        return Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match;
      });
    }

    /**
     * 造一个翻译函数，三级兜底：
     *
     *   1. 宿主 locale 服务（`locale.bind(NS)`）—— 正常路径，跟随语言切换；
     *   2. 本插件自带的 zh / en 字典 —— locale 服务缺失、命名空间没注册上、
     *      或宿主传下来的是**另一个命名空间**的 `t` 时用这一级；
     *   3. 原样返回 key —— 只为让界面不至于空白。
     *
     * 为什么必须自带兜底：`settings.section` 只向宿主投影 `id` / `order` /
     * `label`，组件拿到的 `t` 由宿主决定归属，未必是本插件的命名空间。实测
     * 会出现整页显示 `settings.text.title` 这类原始 key 的情况——模型侧功能
     * 正常，但页面不可读。字典兜底让「显示不出来」变成不可能。
     *
     * @param ctx - 客户端 Cordis Context。
     * @returns {function(string, object=): string} 翻译函数。
     */
    function createTranslator(ctx) {
      var locale = typeof ctx.get === "function" ? ctx.get("locale") : undefined;
      var bound = null;
      if (locale !== undefined && typeof locale.bind === "function") {
        try {
          bound = locale.bind(NS);
        } catch {
          bound = null;
        }
      }
      return function t(key, params) {
        if (typeof bound === "function") {
          try {
            var value = bound(key);
            if (typeof value === "string" && value !== "" && value !== key) return interpolate(value, params);
          } catch {
            /* 落到自带字典 */
          }
        }
        var zhLike = prefersChinese(locale);
        var primary = zhLike ? zh : en;
        var secondary = zhLike ? en : zh;
        var text = primary[key] !== undefined ? primary[key] : secondary[key];
        if (text === undefined) return key;
        return interpolate(text, params);
      };
    }

    /**
     * 注册进 `settings.section` 的页面入口。
     *
     * 宿主不会给 section 组件传 `t`（`settings.section` 的 props 只有会话/工作区
     * 那些 hook），所以这里自己把翻译函数塞进去，并订阅语言切换让页面跟着刷新。
     */
    function createPage(t, locale) {
      return function DriftGuardPage() {
        var state = React.useState(0);
        var bump = state[1];
        React.useEffect(
          function () {
            if (locale === undefined || typeof locale.subscribe !== "function") return function () {};
            return locale.subscribe(function () {
              bump(function (value) {
                return value + 1;
              });
            });
          },
          []
        );
        return h(DriftGuardSettings, { t: t });
      };
    }

    function apply(ctx) {
      if (ctx === undefined || ctx.slots === undefined) return;

      var locale = typeof ctx.get === "function" ? ctx.get("locale") : undefined;
      var tr = createTranslator(ctx);

      if (locale !== undefined && typeof locale.register === "function") {
        ctx.effect(function () {
          try {
            return locale.register(NS, { zh: zh, en: en });
          } catch (error) {
            /*
             * 重复注册（HMR 重新执行本模块时旧 fiber 还没释放）会抛
             * `locale namespace ... already has locale ...`。这不是致命错误：
             * 翻译函数自带字典兜底，页面照常可读。
             */
            if (typeof console !== "undefined" && typeof console.warn === "function") {
              console.warn("[drift-guard] 注册字典失败，改用自带兜底：", error);
            }
            return function () {};
          }
        }, "drift-guard: dictionaries");
      }

      ctx.effect(function () {
        if (typeof document === "undefined") return function () {};
        if (document.querySelector("style[data-plugin-css=" + JSON.stringify(STYLE_ID) + "]") !== null) {
          return function () {};
        }
        var tag = document.createElement("style");
        tag.dataset.plugin = PLUGIN_ID;
        tag.dataset.pluginCss = STYLE_ID;
        tag.textContent = CSS;
        document.head.appendChild(tag);
        return function () {
          tag.remove();
        };
      }, "drift-guard: styles");

      /* 激活时读一次设置；失败时页面显示原因，并退回默认值。 */
      void loadSettings();

      ctx.slots.inject("settings.section", function () {
        return ctx.slots.register(
          {
            name: "settings.section",
            id: "drift-guard",
            order: 32,
            label: function () {
              return tr("settings.nav");
            }
          },
          createPage(tr, locale)
        );
      });
    }

    return {
      inject: ["slots"],
      apply: apply
    };
  }
});
