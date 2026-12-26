# 潮汐 v2 · 个人时间与任务工作台

自托管个人时间管理、任务排期、收集箱与多终端 Agent 平台。**服务器为唯一真源**，零 npm 依赖，纯 Node 22 + 内置 `node:sqlite`。

- **在线地址**：`https://2566.online/workboard/`
- **Remote MCP 端点**：`https://2566.online/workboard/api/mcp`（详见 [MULTI_BOT_MCP.md](file:///Users/qiuxu/orca/day-plan/docs/MULTI_BOT_MCP.md)）

---

## 核心架构（v2）

```
多终端入口（Web H5 / 个人微信 iLink / Arthur·Clara·Codex 等 Remote MCP / External API）
  │
  ├─ 通道 A（自然语言委托整理）→ 统一 Native Tool-Use Agent（可编辑 system + skills，无 L1 硬编码正则劫持）
  └─ 通道 B（结构化直写）      → 单一写入管道 lib/pipeline.js::commitWrite()
                                   ├─ 事实级相对日期解析（今天/明天/周五/下周一/本月底）
                                   ├─ 跨午夜时长计算 & 精确同名自动关联 time.任务ID 外键
                                   ├─ 强校验枚举与外键（非法状态/优先级/日期直接拒写）
                                   ├─ SQLite 持久化幂等（idempotency_keys，重启不双写）
                                   └─ 独立撤销快照表（undo_snapshots，完整 JSON 永不截断）
                                   ↓
                         SQLite (Schema v2, 7 张业务表, PRAGMA foreign_keys=ON)
```

---

## 目录结构

| 路径 | 用途 |
|---|---|
| `server.js` | Node 22 后端主服务（路由 / 统一 Agent 循环 / 撤销 / 限流 / 健康自检） |
| `lib/schema_v2.js` | 自包含 Schema v2（7 张业务表 + 外键/CHECK 约束 + 数据健康自检） |
| `lib/pipeline.js` | 单一写入管道 `commitWrite()` 与日期/时间/枚举解析器 |
| `lib/prompts_v2.js` | 单源默认提示词、核心可编辑技能与规则冲突 Lint |
| `lib/mcp.js` | 标准 Remote MCP Server（18 个工具，支持双通道写入、幂等、来源标注与撤销） |
| `lib/wechat_proactive.js` | 个人微信 iLink 24x7 网关、通道历史持久化与定时主动推送 |
| `web/workboard.html` | 单文件零依赖前端（今日确定性盘面首页 + 6 项导航 + SSE 流式对话 + 1 击完成） |
| `scripts/test_v2_regression.js` | 35 项端到端回归测试（含 Mock Tool-Use、大快照撤销、幂等、MCP、Lint） |
| `scripts/verify_h5.js` | 前端 jsdom 回放验证（18 项交互与防回归检查） |
| `scripts/lint_prompts.js` | 提示词与技能冲突 Lint（已接入部署预检） |
| `scripts/reset_to_v2.js` | 封存旧库 + 建干净 v2 库 + 无损保留配置脚本 |
| `deploy/deploy.sh` | 一键部署脚本（拉代码 → 语法与 Lint 预检 → 备份 → 同步 → 重启 → 健康检查） |

---

## 开发、验证与部署

```bash
# 1. 运行全量验证（需 Node 22+）
node scripts/test_v2_regression.js
node scripts/lint_prompts.js
python3 scripts/make_h5.py
node scripts/verify_h5.js

# 2. 提交并推送
git add -A && git commit -m "feat: ..." && git push origin main

# 3. 服务器一键部署
ssh admin@47.103.25.159 "cd /home/admin/workboard && bash deploy/deploy.sh"
```
