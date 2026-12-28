## Add plugin: dsh-autonomy-core

**Repo:** https://github.com/zhangyukum/dsh-autonomy-core
**Release:** https://github.com/zhangyukum/dsh-autonomy-core/releases/tag/v1.0.0
**Category:** workflow

### 简介
**dsh-autonomy-core 是 DeepSeek Harness 的量化交易程序智能化自动化运行的自治核心——用您自己的稳定数据源，把「定时调度 → 产物级验收 → 失败自愈 → 告警/台账/心跳」的自动化闭环做成一键可复用的插件。**
**它解决什么：**定时任务“命令 rc=0、看起来跑完”，但产物没出来/是旧的/内容不对；失败了没人管、反复重试烧资源；数据不齐时不知道该补哪一源。

### 功能
- **数据源接口（BYO data）**：`directory`（目录/文件数/新鲜度）或 `command`（rc=0/输出关键字）适配器，`autonomy_datasource` 配置并实测
- **多源完备度降级**：`sources[]` 可配多个数据源，每源可带 `hint`；**完备度=源总数−缺失数，缺一源降一级**；`autonomy_datasource check` / `autonomy_status` / `autonomy_gate` 显示等级与缺源补数建议；`minLevel` 可设达标等级
- **任务调度**：`schedule.json` 支持 `every Nmin` / `HH:MM` / `manual`；字段含命令、`fallback_command`、验收声明、超时、重试间隔、失败阈值、权限
- **产物级验收**：verify 产物存在、大小、新鲜度、关键读数，`rc=0` 不等于完成
- **失败自愈与止损**：`fallback_command` 回退，通过记 `OK (healed)`；连续失败达 `max_fails`（默认3）→ `ESCALATE` 停用 + `alerts.md`
- **心跳/台账/门禁**：`runner_heartbeat.json`、`ledger.jsonl`、`autonomy_gate`；8 个工具：`autonomy_status`、`autonomy_datasource`、`autonomy_schedule`、`autonomy_verify`、`autonomy_run`、`autonomy_ledger`、`autonomy_gate`、`autonomy_alerts`

### 适用边界
- 假设客户已有稳定数据源，只需通过接口接入；**不含录屏/OCR/数据采集实现**——需要“录像保存→AI修补增强高清→扫描导出”的用户，另装配套插件 `dsh-capture-export` 导出数据，再接入本插件共同使用
- 不提供选股/交易/回测模型，不构成投资建议

### 安全与隐私
- 纯本地：无网络请求、无遥测、无账号、无密钥
- 数据目录默认 `~/.dsh/autonomy-core`，首次自动生成空模板
- 执行器 `dispatchEnabled` 默认 false，仅 `permission=auto` 任务可执行（任务默认 `permission=approval`）；不自动下单、不删除数据
- 代码 MIT；不含个人路径/个人数据

### 测试
- `node runner.mjs --selftest` → 15 PASS / 0 FAIL
- `node smoke_test.mjs` → 32 PASS / 0 FAIL（8 工具、多源 1/2+2/2+minLevel、数据源 directory/command、执行器默认拒绝、fallback 自愈、3 次失败 ESCALATE+alerts、gate/ledger）
- 历史日五源自用闭环 13/13 PASS（20261228 5/5 级；缺指南针模拟 4/5 降级提示；恢复 5/5）

### 兼容
- DSH `>=0.4.0-rc.1 <0.5.0-0`，Node.js ≥18
