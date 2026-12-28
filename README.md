# dsh-autonomy-core — 量化交易程序智能化自动化运行的自治核心（DeepSeek Harness 插件）

**dsh-autonomy-core 是 DeepSeek Harness 的量化交易程序智能化自动化运行的自治核心——用您自己的稳定数据源，把「定时调度 → 产物级验收 → 失败自愈 → 告警/台账/心跳」的自动化闭环做成一键可复用的插件。**
**它解决什么：**定时任务“命令 rc=0、看起来跑完”，但产物没出来/是旧的/内容不对；失败了没人管、反复重试烧资源；数据不齐时不知道该补哪一源。

> **边界（重要）**：本插件假设用户已有稳定的数据源，只提供数据源接口（适配器）。本插件**不含**录屏/OCR/数据采集实现；需要“录屏后 AI 修补增强并导出数据”的用户，请另装配套的数据获取插件导出数据，再接入本插件共同使用。

## 特性

- **数据源接口（BYO data）**：`directory`（目录/文件数/新鲜度）或 `command`（命令 rc=0 + 输出关键字）两种适配器，`autonomy_datasource` 可配置并实测就绪。
- **多源完备度降级**：`dataSource.sources[]` 可配多个数据源，每源可带 `hint`（缺数时提示怎么补：如调用录屏插件/下载导出）。`完备度 = 源总数 − 缺失数`（每缺一源降一级），`autonomy_datasource check` / `autonomy_status` 显示等级与缺源建议；`minLevel` 可设达标阈值（默认=源总数，全齐才达标）。
- **任务表 schedule.json**：`every Nmin` / `HH:MM`（每日）/ `manual`；字段含 `command`、`fallback_command`、`verify`、`verify_min_bytes`、`verify_max_age_min`、`verify_contains`、`timeout`、`retry_after_min`、`max_fails`、`permission`。
- **产物级验收**：`rc=0` 不算完成——必须 verify 产物存在、大小、龄、关键读数；无 verify 声明的任务需 `rc=0` 且 stdout 非空。
- **失败自愈**：失败自动跑 `fallback_command`，fallback 产物验收通过记 `OK (healed)`；连续失败达 `max_fails`（默认 3）→ `ESCALATE` 停用并写 `alerts.md`。
- **到点执行守则**：当日排班时点前被手动/验收强跑成功，不会吞掉当日正常时点的排班运行。
- **心跳/台账/门禁**：`runner_heartbeat.json`、`ledger.jsonl`、`alerts.md`、`autonomy_gate` 就绪判定。
- **纯本地零依赖**：Node.js ≥18 即可运行 Runner；无网络请求、无遥测、无付费 API。
- **安全默认**：执行器 `dispatchEnabled` 默认 `false`；只有 `permission=auto` 且有 `command` 的任务会被执行；不删除数据、不自动下单。

## 安装

在 DSH 插件市场搜索 `dsh-autonomy-core` 安装，或本地安装本包（`npm pack` 后安装 tgz / 在 DSH profile 中加入依赖）。安装后自动注册 8 个工具并注入一段系统提示。

## 快速开始

1) **配数据源**（用户自己的数据，插件只认接口）：

```text
autonomy_datasource(action="set", kind="directory", path="D:\\my_data\\exports", minFiles=1, maxAgeMin=1440)
autonomy_datasource(action="check")   # → 数据源体检：OK｜目录 OK files=...
```

命令型数据源示例：

```text
autonomy_datasource(action="set", kind="command", command="python|fetch.py|--check", expectContains="READY")
```

2) **加一条自动任务**（含产物级验收，permission 必须显式 auto 才会跑）：

```text
autonomy_schedule(action="add", id="daily_report", trigger="15:30",
  command="python|report.py|--out|{DATA_DIR}\\report.md",
  verify="{DATA_DIR}\\report.md", contains="判定：PASS", maxAgeMin=180,
  permission="auto", timeout=300, retryAfterMin=5, maxFails=3)
```

3) **开启执行器**：在 `<dataDir>/config.json` 设 `"dispatchEnabled": true`（或在插件配置中设 `dispatchEnabled: true`）。默认只读安全。

**多源数据源示例**（五源齐备=5级，缺一源降一级；缺源带补数建议）：

```json
{
  "dataSource": {
    "sources": [
      { "name": "指南针", "kind": "directory", "path": "D:\\data\\compass", "minFiles": 1, "hint": "调用 dsh-capture-export 的 capture_record 录屏导出" },
      { "name": "益盟", "kind": "directory", "path": "D:\\data\\ym", "minFiles": 1, "hint": "下载导出益盟数据" },
      { "name": "通达信", "kind": "command", "command": "python|check_tdx.py", "hint": "下载通达信数据" }
    ],
    "minLevel": 3
  }
}
```

也可用工具一次写入：`autonomy_datasource(action="set", sourcesJson="[...]", minLevel=5)`。

4) **挂定时 runner**（每 5 分钟跑一次到期任务）：把下面的命令加入系统计划任务/cron（Windows 任务计划程序 / Linux cron）：

```bash
node "<插件目录>/runner.mjs" --once
```

可用环境变量 `AUTONOMY_DATA_DIR` 指定数据目录（默认 `~/.dsh/autonomy-core`），或加 `--data-dir <dir>`。

5) **日常查看**：

```text
autonomy_status()      # 总览：任务/心跳/失败红项/最近告警
autonomy_gate()        # 门禁：数据源就绪+auto任务+心跳新鲜+无ESCALATE
autonomy_ledger(action="list")
autonomy_verify(id="daily_report")   # 只读验收产物
autonomy_run(action="task", id="daily_report")  # 手动立即跑（需执行器开启）
```

## 数据源接口契约

| kind | 字段 | 判定 |
|---|---|---|
| `directory` | `path`（支持 `~`）、`minFiles`（默认1）、`maxAgeMin`（0=不校验新鲜度） | 目录存在、文件数≥minFiles、最新文件龄≤maxAgeMin |
| `command` | `command`（字符串可用 `\|` 分隔 argv）、`expectContains`（可选，支持 `\|` 分隔多个）、`timeoutSec`（默认30）、`path`（可选附加环境目录） | 命令 rc=0；若声明 expectContains 则 stdout 必须包含 |

任务命令/verify 路径支持占位符：`{YYYYMMDD}`、`{YYYY-MM-DD}`、`{DATA_DIR}`、`{WORKSPACE}`、`{AUTONOMY_DATA_DIR}`。Runner 自动注入环境变量 `AUTONOMY_DATA_DIR`、`AUTONOMY_WORKSPACE`、`AUTONOMY_DATA_SOURCE_DIR`（目录型数据源）。

## 任务字段（schedule.json）

| 字段 | 说明 |
|---|---|
| `id` / `name` | 唯一标识 / 展示名 |
| `trigger` | `every Nmin`（每 N 分钟）/ `HH:MM`（每日到点）/ `manual`（仅手动） |
| `command` | 主命令；数组或字符串（`\|` 分隔 argv，否则走 shell） |
| `fallback_command` | 可选：主命令/验收失败后的自愈回退命令 |
| `verify` | 产物路径；支持占位符（推荐必填） |
| `verify_min_bytes` | 产物最小字节，默认 1 |
| `verify_max_age_min` | 产物最大龄（分钟），默认 180 |
| `verify_contains` | 产物必须包含的文本（数组或字符串） |
| `timeout` | 单次执行超时秒，默认 300 |
| `retry_after_min` | 失败后重试间隔（分钟），默认 5 |
| `max_fails` | 连续失败停用阈值，默认 3 |
| `permission` | `auto`（允许 runner 执行）或 `approval`（默认，不自动跑） |
| `enabled` | 默认 true；ESCALATE 后自动置 false |

## 工具（8 个）

| 工具 | 作用 |
|---|---|
| `autonomy_status` | 自治总览（只读） |
| `autonomy_datasource` | 数据源配置 / 体检 / 查看 |
| `autonomy_schedule` | 任务表 list / add / toggle |
| `autonomy_verify` | 产物级验收（只读） |
| `autonomy_run` | 执行器：once / task（默认关闭） |
| `autonomy_ledger` | 台账 list / append（只追加） |
| `autonomy_gate` | 自治门禁 PASS/FAIL |
| `autonomy_alerts` | 最近告警 |

## 目录与数据

- 默认数据目录：`~/.dsh/autonomy-core`（可用插件配置 `dataDir` 或环境变量 `AUTONOMY_DATA_DIR` 覆盖）。
- 首次运行自动生成空模板：`schedule.json`、`config.json`；运行后生成 `runner_heartbeat.json`、`ledger.jsonl`、`alerts.md`、`_plugin_heartbeat.log`。
- 示例配置 `config.json`：

```json
{
  "dataSource": { "kind": "directory", "path": "D:\\my_data\\exports", "minFiles": 1, "maxAgeMin": 1440 },
  "workspaceDir": "D:\\my_project",
  "dispatchEnabled": false
}
```

## 测试

- `node runner.mjs --selftest` → 15 PASS / 0 FAIL（触发与验收规则）
- `node smoke_test.mjs` → 27 PASS / 0 FAIL（mock ctx 8 工具注册 + 数据源 directory/command 适配器 + 调度/验收/执行器拦截 + 临时目录真跑 runner：通过 / fallback 自愈 / 3 次失败 ESCALATE+alerts / 门禁）

## 安全与隐私

- 纯本地：无网络请求、无遥测、无账号、无密钥。
- 数据目录默认 `~/.dsh/autonomy-core`，首次自动生成模板；不含个人路径、个人数据或交易逻辑。
- 执行器默认关闭；仅执行 `permission=auto` 的任务；不自动下单、不删除文件（告警/台账只追加）。

## 不适用范围

- 不提供录屏/OCR/数据采集（请用用户自有数据源或配套数据导出插件）。
- 不提供选股/交易/回测模型，不构成投资建议。
- 依赖系统本地时间做调度；跨时区部署请自行确认服务器时区。

## 许可

MIT © 2026 煜坤仁兄
