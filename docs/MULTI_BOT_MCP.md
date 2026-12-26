# 潮汐 v2 · 多终端 / 多 Bot 接入 Remote MCP 指南

潮汐 v2 以自托管服务器（`https://2566.online/workboard/`）作为唯一真源，内置标准 **Remote MCP（Streamable HTTP, MCP 2025-03-26 JSON-RPC 2.0）**，支持多个主机、多个 AI 客户端、多个 Bot（Arthur、Clara、Claude Code、Codex、Cursor、个人微信等）并发读写同一份时间与任务数据。

---

## 1. 接入地址与鉴权

- **MCP 端点**：`https://2566.online/workboard/api/mcp`
- **鉴权方式**（三选一，推荐 Header）：
  - `X-API-Key: wb_xxxx`（在网页「设置 → APP Key & MCP」中为每个终端/Bot 单独创建一把 Key，可独立设 `read` / `write` 权限、独立吊销）
  - `Authorization: Bearer wb_xxxx`
  - URL 参数 `?key=wb_xxxx`（仅用于不支持自定义 Header 的极简客户端）

### 通用 MCP 客户端配置示例（JSON）

```json
{
  "mcpServers": {
    "tide-workboard": {
      "url": "https://2566.online/workboard/api/mcp",
      "headers": {
        "X-API-Key": "wb_替换为该终端专属Key"
      }
    }
  }
}
```

---

## 2. 双通道写入架构（彻底解决多 Bot 整理口径分裂）

多个外部 Bot 接入潮汐时，根据各自能力选择对应通道，**底层全部汇聚到潮汐唯一写入管道 `commitWrite()`**：

| 通道 | 调用工具 | 适用场景 | 谁负责整理与拆条 |
|---|---|---|---|
| **通道 A：委托整理写入（推荐）** | `tide_chat(message, session_id, idempotency_key)` | 外部 Bot 收到用户语音/微信/碎片原话，不想在每个 Bot 里重复维护归表规则 | **潮汐统一 Agent + 可编辑 `intent-router` 技能**（时间基准优先、自动归表 task/time/inbox、多时段拆条、多轮指代） |
| **通道 B：结构化直写** | `tide_get_schema` → `tide_add_records` / `tide_update_record` / `tide_mark_done` / `tide_convert_inbox` | 强模型主 Bot 已整理好明确字段，追求极速 1 次调用落库 | **外部 Bot 填字段，潮汐管道硬兜底**（相对日期换算、跨午夜时长计算、枚举强校验拒写脏值、同名外键自动关联、重复预警） |

### 为什么这套架构不会乱？
1. **规则单一来源**：通过通道 A 委托给 `tide_chat` 时，你在潮汐网页改一次 `system` 提示词或 `intent-router` 技能，所有接入的 Bot 立刻同步生效。
2. **硬约束防脏写**：无论哪个 Bot 通过通道 B 直写，都会经过 `commitWrite()` 严格校验——空标题、非法状态（如 `doing`）、非法优先级（如 `P3`）、不存在的日期（如 `2026-02-30`）、悬空外键全部**直接拒写并报错**，绝不污染数据库。
3. **来源可追溯**：`tide_add_records` 传入 `source: "arthur"` / `"clara"` 后，潮汐自动写入 `来源: "mcp:arthur"`，网页任务卡上直接显示 `via mcp:arthur`。
4. **防重试双写**：所有写工具支持 `idempotency_key`，结果持久化在 SQLite `idempotency_keys` 表中，即使网络超时重试或服务重启也不会写重。
5. **随时可撤销**：所有写入返回 `audit_ids`，外部 Bot 若发现写错可直接调用 `tide_undo(audit_ids)` 完整回滚（独立快照表，无 800 字截断）。

---

## 3. MCP 完整工具清单（18 个）

| 分类 | 工具名 | 用途 |
|---|---|---|
| **规范探测** | `tide_get_schema` | 读取最新 7 表字段、枚举、业务板块词表与双通道写入规范 |
| **盘面与查询** | `tide_start_day` / `tide_review_day` / `tide_plan_tracking` | 获取今日开工 TOP3、收工对账、实时进度追踪 |
| **检索** | `tide_list_records` / `tide_find_task` / `tide_search_history` | 按表筛选、任务模糊查、跨表历史检索 |
| **结构化写入** | `tide_add_records` / `tide_update_record` / `tide_batch_update_records` / `tide_mark_done` / `tide_delete_record` / `tide_convert_inbox` | 经统一管道直写/改期/批量更新/标完成/删记录/收集箱转任务 |
| **委托整理** | `tide_chat` | 交由潮汐统一 Agent 做自然语言整理、归表拆条与多轮承接 |
| **回滚** | `tide_undo` | 按 `audit_ids` 完整撤销操作 |
| **主动推送** | `tide_push_wechat` / `tide_list_proactive_jobs` / `tide_sync_status` | 主动微信推送、查看定时任务与系统状态 |
