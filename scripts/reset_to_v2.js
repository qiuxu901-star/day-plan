#!/usr/bin/env node
/* 潮汐 v2 线上数据重置与平滑建库脚本（Phase 5 专用）
 * 严格遵循 D1/D2：
 * - 旧 DB 文件改名封存，不物理删除
 * - 清空全部 7 张业务表 + sync_queue + channel_history + audit_log + proactive_logs
 * - 完整保留：api_key（Arthur MCP Key）、ai_config、wechat_config、proactive_jobs
 * - 灌入 v2 单源修正版 system 提示词 + intent-router / keyword-task-match 技能
 * 用法：node scripts/reset_to_v2.js --db /home/admin/workboard/data/workboard.db --confirm-reset
 */
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');
const { TABLES, initSchemaV2 } = require('../lib/schema_v2');
const {
  DEFAULT_SYSTEM_PROMPT,
  DEFAULT_INTENT_ROUTER_SKILL,
  DEFAULT_KEYWORD_MATCH_SKILL,
  lintPromptsAndSkills
} = require('../lib/prompts_v2');

if (!process.argv.includes('--confirm-reset')) {
  console.error('拒绝执行：必须显式传入 --confirm-reset 参数。');
  process.exit(2);
}

const dbIdx = process.argv.indexOf('--db');
const dbPath = (dbIdx >= 0 && process.argv[dbIdx + 1])
  ? process.argv[dbIdx + 1]
  : path.join(__dirname, '..', 'data', 'workboard.db');

const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const nowIso = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
const sha = s => crypto.createHash('sha256').update(s).digest('hex');

// 1. 读取旧库保留配置
let preserved = { api_key: [], ai_config: [], wechat_config: [], proactive_jobs: [] };
if (fs.existsSync(dbPath)) {
  const oldDb = new DatabaseSync(dbPath, { readOnly: true });
  for (const tbl of Object.keys(preserved)) {
    try {
      preserved[tbl] = oldDb.prepare(`SELECT * FROM "${tbl}"`).all();
    } catch (_) {}
  }
  oldDb.close();

  const archivePath = `${dbPath}.pre-reset-${ts}`;
  fs.renameSync(dbPath, archivePath);
  for (const ext of ['-wal', '-shm']) {
    if (fs.existsSync(dbPath + ext)) fs.renameSync(dbPath + ext, archivePath + ext);
  }
  console.log('Archived old DB to:', archivePath);
}

// 2. 初始化全新 v2 数据库
const db = new DatabaseSync(dbPath);
initSchemaV2(db);

// 确保 wechat_config / proactive_jobs / proactive_logs / channel_history 表存在
db.exec(`
  CREATE TABLE IF NOT EXISTS wechat_config (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    enabled INTEGER DEFAULT 0, base_url TEXT DEFAULT 'https://ilinkai.weixin.qq.com',
    bot_token TEXT DEFAULT '', ilink_bot_id TEXT DEFAULT '', ilink_user_id TEXT DEFAULT '',
    get_updates_buf TEXT DEFAULT '', context_token TEXT DEFAULT '',
    last_inbound_at TEXT DEFAULT '', last_outbound_at TEXT DEFAULT '',
    status TEXT DEFAULT 'unbound', last_error TEXT DEFAULT '', updated_at TEXT DEFAULT ''
  );
  CREATE TABLE IF NOT EXISTS channel_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT, channel TEXT NOT NULL, session_key TEXT NOT NULL,
    role TEXT NOT NULL, text TEXT NOT NULL, recent_json TEXT DEFAULT '',
    pending_action TEXT DEFAULT '', meta_json TEXT DEFAULT '', ts INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS sync_state (key TEXT PRIMARY KEY, value TEXT DEFAULT '');
  CREATE TABLE IF NOT EXISTS proactive_jobs (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, enabled INTEGER DEFAULT 1,
    schedule_type TEXT NOT NULL DEFAULT 'daily', run_time TEXT DEFAULT '10:00',
    weekday INTEGER, interval_min INTEGER, job_type TEXT NOT NULL DEFAULT 'kickoff',
    prompt_md TEXT DEFAULT '', last_run_key TEXT DEFAULT '', last_run_at TEXT DEFAULT '',
    last_status TEXT DEFAULT '', last_error TEXT DEFAULT '', created_at TEXT DEFAULT '', updated_at TEXT DEFAULT ''
  );
  CREATE TABLE IF NOT EXISTS proactive_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT, job_id TEXT DEFAULT '', job_name TEXT DEFAULT '',
    channel TEXT DEFAULT 'wechat', status TEXT DEFAULT '', preview TEXT DEFAULT '',
    error TEXT DEFAULT '', ts TEXT DEFAULT ''
  );
`);

// 3. 恢复保留配置
for (const k of preserved.api_key) {
  db.prepare('INSERT OR REPLACE INTO api_key (id,key_hash,scope,note,revoked,created_at) VALUES (?,?,?,?,?,?)')
    .run(k.id, k.key_hash, k.scope || 'read', k.note || '', k.revoked ? 1 : 0, k.created_at || nowIso);
}
for (const c of preserved.ai_config) {
  db.prepare('INSERT OR REPLACE INTO ai_config (id,base_url,api_key,model,context_max,updated_at) VALUES (1,?,?,?,?,?)')
    .run(c.base_url || '', c.api_key || '', c.model || 'deepseek-chat', c.context_max || 300000, c.updated_at || nowIso);
}
for (const w of preserved.wechat_config) {
  db.prepare(`INSERT OR REPLACE INTO wechat_config
    (id,enabled,base_url,bot_token,ilink_bot_id,ilink_user_id,get_updates_buf,context_token,last_inbound_at,last_outbound_at,status,last_error,updated_at)
    VALUES (1,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(w.enabled ? 1 : 0, w.base_url || 'https://ilinkai.weixin.qq.com', w.bot_token || '', w.ilink_bot_id || '',
      w.ilink_user_id || '', w.get_updates_buf || '', w.context_token || '', w.last_inbound_at || '',
      w.last_outbound_at || '', w.status || 'unbound', w.last_error || '', w.updated_at || nowIso);
}
for (const j of preserved.proactive_jobs) {
  db.prepare(`INSERT OR REPLACE INTO proactive_jobs
    (id,name,enabled,schedule_type,run_time,weekday,interval_min,job_type,prompt_md,last_run_key,last_run_at,last_status,last_error,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(j.id, j.name, j.enabled ? 1 : 0, j.schedule_type || 'daily', j.run_time || '10:00',
      j.weekday ?? null, j.interval_min ?? null, j.job_type || 'kickoff', j.prompt_md || '',
      '', '', '', '', j.created_at || nowIso, nowIso);
}
if (preserved.proactive_jobs.length) {
  db.prepare("INSERT OR REPLACE INTO sync_state (key,value) VALUES ('proactive_seeded_v1','1')").run();
}

// 4. 灌入 v2 单源提示词与 2 个核心技能
db.prepare('INSERT OR REPLACE INTO prompts (key,content,updated_at) VALUES (?,?,?)')
  .run('system', DEFAULT_SYSTEM_PROMPT, nowIso);

const seedSkills = [
  { id: 's_intent_router_v2', name: 'intent-router', description: '潮汐时间基准优先、口语归口、拆条保真与多轮承接规则', content: DEFAULT_INTENT_ROUTER_SKILL },
  { id: 's_keyword_match_v2', name: 'keyword-task-match', description: '按关键词模糊匹配任务并确认多条候选', content: DEFAULT_KEYWORD_MATCH_SKILL }
];
for (const sk of seedSkills) {
  db.prepare('INSERT OR REPLACE INTO skills (id,name,description,content,status,source_sha,origin,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)')
    .run(sk.id, sk.name, sk.description, sk.content, 'active', sha(sk.content), 'v2-seed', nowIso, nowIso);
}

// 5. 对账与 Lint 校验
const bizCounts = {};
for (const t of TABLES) bizCounts[t] = db.prepare(`SELECT count(*) n FROM "${t}"`).get().n;
const lint = lintPromptsAndSkills({
  system: DEFAULT_SYSTEM_PROMPT,
  skills: db.prepare("SELECT name,status,content FROM skills WHERE status='active'").all()
});
db.close();

console.log('=== Reset v2 Summary ===');
console.log('Business tables (expect all 0):', JSON.stringify(bizCounts));
console.log('Preserved configs:', JSON.stringify({
  api_key: preserved.api_key.length,
  ai_config: preserved.ai_config.length,
  wechat_config: preserved.wechat_config.length,
  proactive_jobs: preserved.proactive_jobs.length
}));
console.log('Prompt Lint:', lint.ok ? 'PASS (0 conflicts)' : JSON.stringify(lint.issues));
if (!lint.ok) process.exit(1);
