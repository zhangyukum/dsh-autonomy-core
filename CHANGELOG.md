# Changelog

## [1.0.1] - 2026-12-29

### Changed
- 功能同 1.0.0；补丁版本用于避开 npm 新包 0.0.0-stage 幻影暂存（E409 phantom staged），正式发布到 npm。

## [1.0.0] - 2026-12-29

### Added
- 多源数据源完备度：`dataSource.sources[]`（每源 directory/command + 可选 hint），完备度=源总数−缺失数（每缺一源降一级），缺源显示补数建议；`minLevel` 可设达标等级；`autonomy_datasource set` 支持 `sourcesJson`。
- 通用版 dsh-autonomy-core 核心插件（数据源接口 + 调度 + 产物级验收 + 失败自愈 + 心跳/台账/告警）。
- 数据源适配器接口：`directory`（目录/文件数/新鲜度）与 `command`（命令 rc=0/输出关键字），工具 `autonomy_datasource` 可配置与实测。
- 纯 Node.js 零依赖自治 Runner `runner.mjs`：到点触发、产物级 verify、`fallback_command` 自愈、`retry_after_min` 重试、连续失败 `max_fails`(默认3) 停用 + `alerts.md`、`runner_heartbeat.json`、`ledger.jsonl`。
- 8 个 DSH 工具：`autonomy_status`、`autonomy_datasource`、`autonomy_schedule`、`autonomy_verify`、`autonomy_run`、`autonomy_ledger`、`autonomy_gate`、`autonomy_alerts`。
- 安全默认：执行器 `dispatchEnabled` 默认 false、仅 `permission=auto` 任务可执行、任务默认 `permission=approval`；纯本地零网络零遥测；不含个人路径与数据采集实现。
- 调度口径：当日排班时点前被强跑成功不会吞掉当日正常时点运行；失败后按 `retry_after_min` 重试。
- 测试：`runner.mjs --selftest` 15 PASS / 0 FAIL；`smoke_test.mjs` 27 PASS / 0 FAIL。
