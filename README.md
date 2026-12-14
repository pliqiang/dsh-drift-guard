# dsh-drift-guard

长任务跑到一定时间后，在**模型继续干活之前**插入一条「四问自检」上下文，把跑偏的模型拉回目标。文案、注入时机与全部节流参数在**设置 → 跑偏自检**里随时可改，保存后立即生效。

![设置 → 跑偏自检](docs/images/preview-settings.png)

## 它解决什么

模型长时间连续调用工具时容易忘记目标：反复跑同一条命令、越走越远、或者在已经完成时继续折腾。这个插件在用户设定的节律上插入一段追问，要求模型核对：目标、进度、剩余事项、是否完成。

**关键在措辞**。文案经历过五轮实测迭代，四个条件缺一不可：

1. 明说「不是新指令、不要当作对用户的回复」——否则模型答完就 `turn/end completed`，把正在做的任务收尾成一次普通答复；
2. 明说「**先输出一行可见汇总结论，不要只写在思考里**」——只说「每问一行」不够，模型会把问题降级成推理块里的内心独白，界面上零文本（`session-e918f61e` seq 186/236 两次注入后都是 `reasoning` + `tool-call`、`text` 为空）；
3. 明说「不要结束本轮」——否则那行结论就变成答复本身；
4. 强制**回到需求 / plan 对照，并检查步骤级合规**——不是笼统问「符合要求吗」，而是「有计划文档时先读对应步骤，检查是否违反步骤要求」。`session-f7721b36` 有 `docs/ai-locator-plan.md` 仍出现「第二个查看原需求是什么要求的？」，`session-e918f61e` 的推理里则自认「No formal plan doc, but the task list in my head」。

默认文案是这四条的组合：

```text
【自动自检 · 不是新指令，也不要当作对用户的回复】
先输出一行可见汇总结论，再继续调用工具（不要只写在思考里）：
目标/plan → 进度对应哪部分 → 是否符合要求（有计划文档时先读对应步骤，检查是否违反步骤要求）→ 还差什么 → 是否完成。
不符合要求时先纠正，不要结束本轮。
```

## 两种注入时机

| 模式 | 注入点 | 效果 |
|---|---|---|
| `mid-turn`（默认，推荐） | `tools/post-execute` 的 `additionalContexts` | 工具刚返回时插入，agent-loop 把它塞进 inbox 的 `next-step`；模型在**同一轮**继续跑工具，只是多了一段待处理上下文 |
| `pre-step` | `agent/pre-step`（与内置 `time-context` 同款） | 每步模型请求前插入；能覆盖「只打字、不调用工具」的场景，但模型更容易答完就结束这一轮 |

`pre-step` 模式保留为可选项：它就是原始实现，适合只想「停下来问一句」的场景。设置页可以一键切换。

## 触发规则

到点条件（任一满足即注入，且都要同时满足上限与最小步数）：

| 条件 | 默认 | 说明 |
|---|---|---|
| 距上次注入的时间 | 180 秒 | 按墙钟计时；0 = 关闭。本轮另以 `turn/start` 为下限，新一轮不会一上来就插 |
| 距上次注入的步数 | 0（关闭） | 按 step 计数；0 = 关闭。冷启动后拿不到历史步数，因此不触发 |
| 最小步数 | 2 | 一轮对话的前几步不自检 |
| 每轮上限 | 4 次 | 防止上下文膨胀、防止模型一直在自检 |

## 注入消息长什么样

`source.kind` 是 `drift-guard`：

- **模型侧**：role 是 `user`，和你发的话没有区别；
- **界面侧**：因为 `kind !== 'user'`，渲染成一条可展开的「上下文注入」行（`mid-turn` 用 `form: notice` 带一行摘要；`pre-step` 用 `form: snapshot` 分节展开）；
- **日志与统计侧**：和真人输入可区分，不刷新侧栏活动、不打断其它插件对「真人输入」的判定。

## 设置存放位置

- 设置页：**设置 → 跑偏自检**（`settings.section` 槽位，id `drift-guard`，order 32）。
- 持久化：`<DSH_HOME>/storages/dsh-drift-guard/state.json`，由宿主半边通过精确路由 `/plugins/dsh-drift-guard/state` 读写（GET 读取 / POST 合并写入）。
- `cordis.patch.yml` 的 `config` 只提供**默认值**：没保存过设置时用它，保存过以后以状态文件为准。

### 两个已知坑（都已写进代码）

**BOM**：Windows 上 `Set-Content` / `Out-File` 默认写 UTF-8 BOM，`JSON.parse` 见到 BOM 会抛错，整份设置被丢弃、静默退回默认值——界面上看起来「我明明改了却不生效」。`readState()` 在解析前统一 `stripBom()`，`tests/offline.mjs` 有对应回归断言。

**页面显示原始 key**：`settings.section` 向宿主只投影 `id` / `order` / `label`，组件拿到的 `t` 未必归属本插件命名空间。曾出现整页显示 `settings.text.title` 的情况。现在翻译函数三级兜底（宿主 locale → 自带 zh/en 字典 → key），并用 `tests/client-smoke.mjs` 的场景 B/C 锁住。

## 测试

```powershell
node tests/offline.mjs      # 30 项：节流、上限、两种注入点、设置页读写
node tests/client-smoke.mjs # 18 项：客户端模块加载、槽位注册、渲染结构
```

## 安装

```powershell
# 开发机：链接安装，改代码即时可见（重启后生效）
plugin_manager action=install_bundle target=D:\PyProject\tools\dsh-plugins\dsh-drift-guard
```

**注意**：安装的是链接（`<- D:\PyProject\...`），但运行的是**已加载的 ESM 模块**——改了磁盘文件必须重装或重启 DSH 才会生效，改设置页里的文案不需要。

## 打包与迁移

本插件是纯 JS 的 Host + Client bundle，**没有运行期依赖**（`index.js` 只用 `node:` 内置模块，`client.js` 从宿主的模块表取 React），因此打包成一个 `.tgz` 就能搬到另一台机器。

```powershell
cd D:\PyProject\tools\dsh-plugins\dsh-drift-guard
npm pack                      # 产出 dsh-drift-guard-<version>.tgz
```

`package.json` 的 `files` 决定内容（8 个文件）：`index.js`、`client.js`、`cordis.patch.yml`、`locale/*.json`、`icon.svg`、`README.md`、`package.json`。`tests/` 不进包。

在目标机器上：

```powershell
plugin_manager action=install_bundle target=D:\some\path\dsh-drift-guard-0.1.0.tgz
```

或在目标 profile 的 `package.json` 里写成依赖再启用 bundle：

```json
{ "dependencies": { "dsh-drift-guard": "file:./dsh-drift-guard-0.1.0.tgz" } }
```

### 设置文件不在包里，需要单独搬

注入文案与节流参数存在**宿主持久化目录**，不随包走：

```
<DSH_HOME>\storages\dsh-drift-guard\state.json
```

想在目标机器上保留同样的文案，把这份文件一起拷过去。没有它也没关系：插件会用内置默认文案（就是上文那段），设置页里随时能改。

**写这个文件时不要带 BOM**（PowerShell 的 `Set-Content` / `Out-File` 默认会加）。插件已能容忍 BOM，但干净的文件更好排查。仓库里的 `state.example.json` 是一份可直接改用的样例。

### 迁移后怎么确认生效

1. 宿主日志里没有 `drift-guard: … 不是合法 JSON` 这类 warn；
2. `cordis_inspect_query` 查 `Config.listConfigs`，`include:drift-guard` 的 `status` 不是 `absent`；
3. 找一个跑超过 `intervalMs` 的长会话，看有没有 `source.kind = drift-guard` 的 `user/message`。

## 不做的事

- 不改写既有会话历史，不修改别人的消息；
- 不使用 `source.kind: 'user'`；
- 不在没有 `webServer` 服务的 profile 里失败：设置页只是不可用，注入照常工作。

