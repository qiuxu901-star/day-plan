#!/usr/bin/env node
/**
 * 潮汐（WorkBoard）全量隔离回归测试（P0 7 项 + P1 9 项 + 关键 P2）
 * - 自动在 mktemp -d 隔离目录建库（含模拟线上 5 列空壳 subtask 表自动迁移测试）
 * - 启动本地隔离 server.js + Mock AI HTTP 服务 + JSDOM 前端回放
 * - 结束时自动清理子进程和临时目录，绝不触碰线上/仓库数据
 *
 * 运行方式：/Users/qiuxu/.workbuddy/binaries/node/versions/22.23.4-6/bin/node scripts/test_regression.js
 */
'use strict';
const assert = require('assert');
const { spawn } = require('child_process');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');

const nodeMajor = parseInt(process.versions.node.split('.')[0], 10);
if (nodeMajor < 22) {
  console.error(`错误: test_regression.js 需要 Node >= 22（当前 ${process.version}）`);
  process.exit(2);
}
const { DatabaseSync } = require('node:sqlite');

function loadJsdom() {
  const candidates = [
    process.env.JSDOM_PATH,
    'jsdom',
    path.join(__dirname, '..', 'node_modules', 'jsdom'),
    path.join(os.homedir(), '.workbuddy', 'binaries', 'node', 'workspace', 'node_modules', 'jsdom'),
  ].filter(Boolean);
  for (const c of candidates) {
    try { return require(c); } catch (_) {}
  }
  throw new Error('未找到 jsdom');
}
const { JSDOM, VirtualConsole } = loadJsdom();

const REPO = path.resolve(__dirname, '..');
const SERVER_JS = path.join(REPO, 'server.js');
const H5_HTML = path.join(REPO, 'web', 'workboard.html');

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
    srv.on('error', reject);
  });
}

function localToday() {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit'
  });
  const m = {};
  fmt.formatToParts(new Date()).forEach(p => { if (p.type !== 'literal') m[p.type] = p.value; });
  return `${m.year}-${m.month}-${m.day}`;
}
function addDays(ymd, delta) {
  const [y, m, d] = ymd.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + delta)).toISOString().slice(0, 10);
}

// 构造隔离测试数据库（特别包含「线上 5 列空壳 subtask 表」用于测试自动迁移！）
function createSeedDb(dbPath) {
  const db = new DatabaseSync(dbPath);
  const today = localToday();
  const d7Ago = addDays(today, -7);
  const d15Ago = addDays(today, -15);
  const d17Later = addDays(today, 17);
  const d7Later = addDays(today, 7);

  db.exec(`
    CREATE TABLE task (
      record_id TEXT PRIMARY KEY,
      "任务名称" TEXT, "状态" TEXT, "优先级" TEXT, "计划日" TEXT, "到期日" TEXT,
      "备注" TEXT, "来源" TEXT, "时段" TEXT, "事项类型" TEXT, "周次" TEXT,
      "主线执行" TEXT, "负责人" TEXT, "事项二" TEXT, "计划时段" TEXT,
      "实际时段" TEXT, "开始时间" TEXT, "计划时间" TEXT, "完成时间" TEXT,
      "_created_at" TEXT, "_updated_at" TEXT, "_origin" TEXT DEFAULT 'workbuddy',
      "_sync_status" TEXT DEFAULT 'synced', "_content_hash" TEXT
    );
    CREATE TABLE time (
      record_id TEXT PRIMARY KEY,
      "日期" TEXT, "事项" TEXT, "时长" REAL, "分类" TEXT,
      "开始时间" TEXT, "结束时间" TEXT, "使用类型" TEXT,
      "_created_at" TEXT, "_updated_at" TEXT, "_origin" TEXT DEFAULT 'workbuddy',
      "_sync_status" TEXT DEFAULT 'synced', "_content_hash" TEXT
    );
    CREATE TABLE inbox (
      record_id TEXT PRIMARY KEY,
      "内容" TEXT, "类型" TEXT, "标签" TEXT, "来源" TEXT, "记录日期" TEXT, "状态" TEXT,
      "_created_at" TEXT, "_updated_at" TEXT, "_origin" TEXT DEFAULT 'workbuddy',
      "_sync_status" TEXT DEFAULT 'synced', "_content_hash" TEXT
    );
    CREATE TABLE review (
      record_id TEXT PRIMARY KEY,
      "日期" TEXT, "今日完成" TEXT, "卡点困难" TEXT, "明日计划" TEXT, "一句话总结" TEXT, "周次" TEXT,
      "_created_at" TEXT, "_updated_at" TEXT, "_origin" TEXT DEFAULT 'workbuddy',
      "_sync_status" TEXT DEFAULT 'synced', "_content_hash" TEXT
    );
    CREATE TABLE milestone (
      record_id TEXT PRIMARY KEY,
      "阶段名称" TEXT, "目标说明" TEXT, "状态" TEXT, "进度" REAL, "截止日期" TEXT,
      "_created_at" TEXT, "_updated_at" TEXT, "_origin" TEXT DEFAULT 'workbuddy',
      "_sync_status" TEXT DEFAULT 'synced', "_content_hash" TEXT
    );
    CREATE TABLE week (
      record_id TEXT PRIMARY KEY,
      "周次" TEXT, "本周目标" TEXT, "关键结果" TEXT, "下周计划" TEXT, "周总结" TEXT, "体验打分" REAL,
      "_created_at" TEXT, "_updated_at" TEXT, "_origin" TEXT DEFAULT 'workbuddy',
      "_sync_status" TEXT DEFAULT 'synced', "_content_hash" TEXT
    );
    CREATE TABLE log (
      record_id TEXT PRIMARY KEY,
      "日期" TEXT, "时间" TEXT, "模块" TEXT, "动作" TEXT, "对象" TEXT, "详情" TEXT,
      "_created_at" TEXT, "_updated_at" TEXT, "_origin" TEXT DEFAULT 'workbuddy',
      "_sync_status" TEXT DEFAULT 'synced', "_content_hash" TEXT
    );
    -- 故意建立线上旧版 5 列空壳 subtask 表（验证启动安全 ALTER TABLE 自动迁移且不丢已有行）
    CREATE TABLE subtask (
      record_id TEXT PRIMARY KEY,
      "_placeholder" TEXT,
      "_origin" TEXT DEFAULT 'workbuddy',
      "_sync_status" TEXT DEFAULT 'synced',
      "_content_hash" TEXT
    );
    INSERT INTO subtask (record_id, "_placeholder") VALUES ('legacy_sub_keep', 'keep_me');

    CREATE TABLE field_meta (
      table_name TEXT, field_name TEXT, field_type TEXT, options_json TEXT,
      PRIMARY KEY(table_name, field_name)
    );
    CREATE TABLE api_key (
      id TEXT PRIMARY KEY, key_hash TEXT UNIQUE NOT NULL,
      scope TEXT NOT NULL CHECK(scope IN ('read','write')),
      created_at TEXT, revoked INTEGER DEFAULT 0, note TEXT
    );
    CREATE TABLE audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT, actor TEXT,
      action TEXT, table_name TEXT, record_id TEXT, detail TEXT
    );
    CREATE TABLE sync_queue (
      id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT, table_name TEXT,
      record_id TEXT, op TEXT, payload TEXT, status TEXT DEFAULT 'pending',
      attempts INTEGER DEFAULT 0, last_error TEXT
    );
    CREATE TABLE sync_state (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE sync_conflicts (
      id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT, table_name TEXT,
      record_id TEXT, local_hash TEXT, platform_hash TEXT, note TEXT, resolved INTEGER DEFAULT 0
    );
    CREATE TABLE skills (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT, content TEXT,
      status TEXT DEFAULT 'active', created_at TEXT, updated_at TEXT,
      scripts_json TEXT, related_json TEXT, source_sha TEXT, origin TEXT
    );
    CREATE TABLE skill_refs (
      skill_name TEXT, ref_key TEXT, content TEXT, PRIMARY KEY(skill_name, ref_key)
    );
    CREATE TABLE prompts (key TEXT PRIMARY KEY, content TEXT, updated_at TEXT);
    CREATE TABLE ai_config (
      id INTEGER PRIMARY KEY CHECK (id=1), base_url TEXT, api_key TEXT,
      model TEXT, context_max INTEGER, updated_at TEXT
    );
  `);

  // 插入种子任务：覆盖同名已完成+未完成、空状态任务、逾期/顺延任务、今日已完成计划任务
  const insTask = db.prepare(`INSERT INTO task (record_id,"任务名称","状态","优先级","计划日","到期日","完成时间","_created_at","_updated_at") VALUES (?,?,?,?,?,?,?,?,?)`);
  insTask.run('t_dup_1', '写周报', '已完成', 'P1', d7Ago + 'T00:00:00Z', d7Ago + 'T00:00:00Z', '18:00', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z');
  insTask.run('t_dup_2', '写周报', '待办', 'P2', today + 'T00:00:00Z', today + 'T00:00:00Z', null, '2026-12-08T00:00:00Z', '2026-12-08T00:00:00Z');
  insTask.run('t_null_status', '空状态历史任务', null, 'P1', today + 'T00:00:00Z', today + 'T00:00:00Z', null, '2026-12-08T00:00:00Z', '2026-12-08T00:00:00Z');
  insTask.run('t_done_today', '今日已完成架构评审', '已完成', 'P0', today + 'T00:00:00Z', today + 'T00:00:00Z', '11:30', '2026-12-08T00:00:00Z', '2026-12-08T00:00:00Z');
  insTask.run('t_early_plan', '计划日提前到期未到', '待办', 'P0', d7Ago + 'T00:00:00Z', d17Later + 'T00:00:00Z', null, '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z');
  insTask.run('t_overdue_due', '到期已逾期改了计划日', '待办', 'P0', d7Later + 'T00:00:00Z', d15Ago + 'T00:00:00Z', null, '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z');
  insTask.run('t_legacy_high', '旧版中文高优先级', '待办', '高', today + 'T00:00:00Z', today + 'T00:00:00Z', null, '2026-12-08T00:00:00Z', '2026-12-08T00:00:00Z');

  // 插入今日时间记录：含 NULL 时长有起止、中文 "2小时"、中文 "半小时"
  const insTime = db.prepare(`INSERT INTO time (record_id,"日期","事项","时长","开始时间","结束时间","_created_at","_updated_at") VALUES (?,?,?,?,?,?,?,?)`);
  insTime.run('tm_1', today + 'T00:00:00Z', '今日已完成架构评审', null, '10:00', '11:30', '2026-12-08T00:00:00Z', '2026-12-08T00:00:00Z');
  insTime.run('tm_2', today + 'T00:00:00Z', '写文档', '2小时', '14:00', '16:00', '2026-12-08T00:00:00Z', '2026-12-08T00:00:00Z');
  insTime.run('tm_3', today + 'T00:00:00Z', '联调测试', '半小时', '', '', '2026-12-08T00:00:00Z', '2026-12-08T00:00:00Z');

  // 插入系统主提示词和 day-kickoff 技能（验证 P1-09 renderWithSkill 加载 skill）
  db.prepare(`INSERT INTO prompts (key,content,updated_at) VALUES ('system',?,?)`).run('你是潮汐主系统提示词。', '2026-12-08T00:00:00Z');
  db.prepare(`INSERT INTO skills (id,name,description,content,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?)`)
    .run('s_kickoff', 'day-kickoff', '开工技能', '【DAY-KICKOFF-SKILL-MARKER】请用开工清单结构回答。', 'active', '2026-12-08T00:00:00Z', '2026-12-08T00:00:00Z');
  db.prepare(`INSERT INTO skill_refs (skill_name,ref_key,content) VALUES (?,?,?)`)
    .run('day-kickoff', 'runtime', '参考运行规则');

  db.close();
}

// 启动本地 Mock AI 服务器
function startMockAI(port) {
  const recordedRequests = [];
  let mode = 'normal'; // normal | qa502 | multistep_fail | upstream500
  let stepCounter = 0;

  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => raw += c);
    req.on('end', () => {
      let body = {};
      try { body = JSON.parse(raw || '{}'); } catch (_) {}
      recordedRequests.push({ url: req.url, body });
      const msgs = body.messages || [];
      const sysText = String((msgs[0] && msgs[0].content) || '');
      const userText = String((msgs[msgs.length - 1] && msgs[msgs.length - 1].content) || '');

      if (mode === 'upstream500') {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'SECRET_UPSTREAM_INTERNAL_TOKEN_LEAK' } }));
        return;
      }
      if (mode === 'qa502' && (!sysText.includes('意图分类器') || (Array.isArray(body.tools) && body.tools.length > 0))) {
        res.writeHead(502, { 'Content-Type': 'text/html' });
        res.end('<html><body>502 Bad Gateway</body></html>');
        return;
      }

      // 原生 Tool-Use 统一引擎模式（当请求带 body.tools 时）
      const hasTools = Array.isArray(body.tools) && body.tools.length > 0;
      const lastMsg = msgs[msgs.length - 1] || {};
      const lastRole = lastMsg.role;
      const lastUserMsg = [...msgs].reverse().find(m => m.role === 'user');
      const curUserText = String((lastUserMsg && lastUserMsg.content) || '');

      const sendNativeMsg = (msgObj) => {
        if (body.stream) {
          res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
          if (msgObj.reasoning_content) {
            res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant', content: null, reasoning_content: msgObj.reasoning_content } }] }) + '\n\n');
          }
          if (msgObj.tool_calls && msgObj.tool_calls.length) {
            msgObj.tool_calls.forEach((tc, idx) => {
              res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: idx, id: tc.id, type: 'function', function: { name: tc.function.name, arguments: tc.function.arguments } }] } }] }) + '\n\n');
            });
          }
          if (msgObj.content) {
            const half = Math.max(1, Math.floor(msgObj.content.length / 2));
            res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content: msgObj.content.slice(0, half) } }] }) + '\n\n');
            res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content: msgObj.content.slice(half) } }] }) + '\n\n');
          }
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: msgObj }] }));
      };

      if (hasTools) {
        if (curUserText.includes('统一引擎-查未完成任务')) {
          if (lastRole !== 'tool') {
            return sendNativeMsg({
              role: 'assistant', content: '', reasoning_content: '调用 list_records 查询未完成任务',
              tool_calls: [{ id: 'call_list_1', type: 'function', function: { name: 'list_records', arguments: JSON.stringify({ table: 'tasks', filters: { '状态': '未完成' }, sort: '日期', limit: 10 }) } }]
            });
          }
          const toolData = JSON.parse(String(lastMsg.content || '{}'));
          return sendNativeMsg({
            role: 'assistant',
            content: '当前共查到 ' + (toolData.returned || 0) + ' 条未完成任务，已为你列出。'
          });
        }
        if (curUserText.includes('把上面第1条和第2条改到明天并把负责人改成徐雅')) {
          if (lastRole !== 'tool') {
            // 从历史 assistant 消息中解析注入的 [上文涉及记录: ...] 的真实 record_id
            const histAll = msgs.map(m => String(m.content || '')).join('\n');
            const ids = [...histAll.matchAll(/task:([A-Za-z0-9_-]+)/g)].map(m => m[1]).slice(0, 2);
            return sendNativeMsg({
              role: 'assistant', content: '', reasoning_content: '直接复用上文 recent 里的 record_id 批量更新',
              tool_calls: [{ id: 'call_batch_1', type: 'function', function: { name: 'batch_update_records', arguments: JSON.stringify({
                table: 'task',
                updates: ids.map(id => ({ record_id: id, fields: { '计划日': '明天', '负责人': '徐雅' } }))
              }) } }]
            });
          }
          const toolData = JSON.parse(String(lastMsg.content || '{}'));
          return sendNativeMsg({ role: 'assistant', content: '已批量更新 ' + (toolData.count || 0) + ' 条任务到明天，负责人已设为徐雅。' });
        }
        if (curUserText.includes('统一引擎-删除确认测试')) {
          return sendNativeMsg({
            role: 'assistant', content: '', reasoning_content: '调用 delete_record 触发确认卡片',
            tool_calls: [{ id: 'call_del_1', type: 'function', function: { name: 'delete_record', arguments: JSON.stringify({ table: 'task', record_id: 't_dup_2' }) } }]
          });
        }
        if (curUserText.includes('无损时间记录测试')) {
          if (lastRole !== 'tool') {
            return sendNativeMsg({
              role: 'assistant', content: '', reasoning_content: '调用 add_records 写入时间表',
              tool_calls: [{ id: 'call_add_1', type: 'function', function: { name: 'add_records', arguments: JSON.stringify({
                table: 'time',
                items: [{ title: '轻舟项目调试', '备注': '同步定位定级漂移根因', '参与者': '小王', date: '2026-12-10', '开始时间': '13:30', '结束时间': '16:00' }]
              }) } }]
            });
          }
          return sendNativeMsg({ role: 'assistant', content: '已完整记下这条时间记录。' });
        }
        if (curUserText.includes('明天要把方案完成')) {
          if (lastRole !== 'tool') {
            return sendNativeMsg({
              role: 'assistant', content: '', reasoning_content: '调用 add_records 写入未来任务',
              tool_calls: [{ id: 'call_add_fut', type: 'function', function: { name: 'add_records', arguments: JSON.stringify({
                table: 'task', items: [{ '任务名称': '完成方案', '计划日': '明天' }]
              }) } }]
            });
          }
          return sendNativeMsg({ role: 'assistant', content: '已记下明天的任务。' });
        }
        if (curUserText.includes('多步半途失败测试')) {
          // 返回旧式 JSON 以同时覆盖统一引擎→legacy 兼容回退与半途失败保护
          stepCounter = 0;
          return sendNativeMsg({
            role: 'assistant',
            content: JSON.stringify({
              intent: 'tool', confidence: 0.99,
              slots: { tool_call: { tool: 'add_record', args: { table: 'task', fields: { '任务名称': '多步半途提交的任务' } } } },
              reason: 'test'
            })
          });
        }
        if (curUserText.includes('长历史无损验证')) {
          return sendNativeMsg({ role: 'assistant', content: '已收到完整长历史上下文，未截断。' });
        }
        if (curUserText.includes('我今天把周报完成了吗')) {
          return sendNativeMsg({ role: 'assistant', content: '今天关于周报的任务尚未标记完成。' });
        }
        return sendNativeMsg({ role: 'assistant', content: 'Mock统一回复：' + curUserText.slice(0, 30) });
      }

      let content = '正常';
      if (userText.includes('只回复两个字')) {
        content = '正常';
      } else if (sysText.includes('意图分类器')) {
        if (userText.includes('多步半途失败测试')) {
          stepCounter = 0;
          content = JSON.stringify({
            intent: 'tool', confidence: 0.99,
            slots: { tool_call: { tool: 'add_record', args: { table: 'task', fields: { '任务名称': '多步半途提交的任务' } } } },
            reason: 'test'
          });
        } else if (userText.includes('我今天把周报完成了吗') || userText.includes('QA异常降级测试')) {
          content = JSON.stringify({ intent: 'qa', confidence: 0.95, slots: { question: userText }, reason: 'qa' });
        } else if (userText.includes('长历史无损验证')) {
          content = JSON.stringify({ intent: 'qa', confidence: 0.95, slots: { question: userText }, reason: 'long history check' });
        } else if (userText.includes('无损时间记录测试')) {
          content = JSON.stringify({
            intent: 'record', confidence: 0.96,
            slots: { target: 'time', items: [{ title: '轻舟项目调试', '备注': '同步定位定级漂移根因', '参与者': '小王', date: '2026-12-10', '开始时间': '13:30', '结束时间': '16:00' }] },
            reason: 'lossless time test'
          });
        } else if (userText.includes('明天要把方案完成')) {
          content = JSON.stringify({
            intent: 'record', confidence: 0.95,
            slots: { target: 'task', items: [{ '任务名称': '完成方案', '计划日': '明天' }] },
            reason: 'future task'
          });
        } else {
          content = JSON.stringify({ intent: 'chitchat', confidence: 0.8, slots: {}, reason: 'mock' });
        }
      } else if (sysText.includes('已执行的步骤结果在下面')) {
        if (mode === 'multistep_fail' && stepCounter === 0) {
          stepCounter++;
          content = JSON.stringify({ tool: 'update_record', args: { table: 'task', record_id: 'nonexistent_id_xyz', fields: { '优先级': 'P0' } } });
        } else {
          content = JSON.stringify({ tool: '' });
        }
      } else if (sysText.includes('DAY-KICKOFF-SKILL-MARKER')) {
        content = '已按开工技能渲染回复';
      } else {
        content = 'MockAI回复：' + userText.slice(0, 30);
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content } }] }));
    });
  });

  return new Promise((resolve, reject) => {
    srv.listen(port, '127.0.0.1', () => resolve({
      server: srv,
      recordedRequests,
      setMode: m => { mode = m; },
      resetCounter: () => { stepCounter = 0; }
    }));
    srv.on('error', reject);
  });
}

function startServer(port, dbPath, extraEnv) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SERVER_JS], {
      env: Object.assign({}, process.env, {
        WB_DB_PATH: dbPath,
        WB_PORT: String(port),
        WB_HOST: '127.0.0.1',
        WB_ADMIN_PASSWORD: 'test-pass-123',
        WB_JWT_SECRET: 'test-jwt-secret-xyz',
        WB_RATE_LIMIT: '500',
        WB_LOGIN_RATE_LIMIT: '50',
        WB_DISABLE_BG: '1',
        TZ: 'UTC', // 故意设宿主机 TZ=UTC 验证代码不依赖系统时区，仍按 Asia/Shanghai 工作！
      }, extraEnv || {}),
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stderr = '';
    child.stderr.on('data', d => stderr += d.toString());
    child.stdout.on('data', d => {
      if (d.toString().includes('listening')) resolve(child);
    });
    child.on('exit', code => reject(new Error(`server exited early (${code}): ${stderr}`)));
    setTimeout(() => reject(new Error('server start timeout: ' + stderr)), 8000);
  });
}

async function reqJson(base, p, opts = {}) {
  const headers = Object.assign({ 'Content-Type': 'application/json' }, opts.headers || {});
  const body = opts.rawBody !== undefined ? opts.rawBody : (opts.body !== undefined ? JSON.stringify(opts.body) : undefined);
  const r = await fetch(base + p, { method: opts.method || 'GET', headers, body });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch (_) {}
  return { status: r.status, json, text };
}

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`PASS  ${name}`);
  } catch (e) {
    results.push({ name, ok: false, error: e.message });
    console.error(`FAIL  ${name}\n      -> ${e.stack || e.message}`);
  }
}

async function main() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-reg-'));
  const dbPath = path.join(tmpDir, 'workboard.db');
  const rlDbPath = path.join(tmpDir, 'workboard_rl.db');
  let mainSrv = null, rlSrv = null, mockAi = null;

  try {
    createSeedDb(dbPath);
    createSeedDb(rlDbPath);
    const aiPort = await getFreePort();
    const apiPort = await getFreePort();
    const rlPort = await getFreePort();
    const aiUrl = `http://127.0.0.1:${aiPort}`;
    const apiBase = `http://127.0.0.1:${apiPort}`;
    const rlBase = `http://127.0.0.1:${rlPort}`;

    mockAi = await startMockAI(aiPort);
    mainSrv = await startServer(apiPort, dbPath, {
      WB_AI_URL_ALLOWLIST: aiUrl,
      AI_BASE_URL: aiUrl,
      AI_API_KEY: 'sk-test-secret-key-9999',
      AI_MODEL: 'mock-model',
    });
    // 独立的低限流实例测试 BUG-P0-05
    rlSrv = await startServer(rlPort, rlDbPath, {
      WB_RATE_LIMIT: '100',
      WB_LOGIN_RATE_LIMIT: '3',
    });

    // 登录获取 JWT
    const login = await reqJson(apiBase, '/api/auth/login', { method: 'POST', body: { password: 'test-pass-123' } });
    assert.strictEqual(login.status, 200);
    const authHdr = { Authorization: 'Bearer ' + login.json.token };

    // ==================== P0 回归测试 ====================

    await test('BUG-P0-01: Agent 改优先级与改期至今天不崩且可真实撤销', async () => {
      const r1 = await reqJson(apiBase, '/api/agent/chat', {
        method: 'POST', headers: authHdr,
        body: { message: '把写周报改成P0' }
      });
      assert.strictEqual(r1.status, 200);
      assert.strictEqual(r1.json.ok, true);
      assert(r1.json.audit_ids && r1.json.audit_ids.length === 1);
      const tCheck = await reqJson(apiBase, '/api/v1/task/t_dup_2', { headers: authHdr });
      assert.strictEqual(tCheck.json['优先级'], 'P0');

      // 撤销优先级修改
      const u1 = await reqJson(apiBase, '/api/agent/undo', {
        method: 'POST', headers: authHdr, body: { audit_id: r1.json.audit_ids[0] }
      });
      assert.strictEqual(u1.json.undone, 1);
      const tAfterUndo = await reqJson(apiBase, '/api/v1/task/t_dup_2', { headers: authHdr });
      assert.strictEqual(tAfterUndo.json['优先级'], 'P2');

      // 改期至今天（指代刚才那条）
      const r2 = await reqJson(apiBase, '/api/agent/chat', {
        method: 'POST', headers: authHdr,
        body: {
          message: '把刚才那条改到今天的计划日',
          history: [{ role: 'ai', text: '已记下', recent: [{ record_id: 't_early_plan', table: 'task', 名称: '计划日提前到期未到' }] }]
        }
      });
      assert.strictEqual(r2.status, 200);
      assert.strictEqual(r2.json.ok, true);
      assert(r2.json.audit_ids.length === 1);
      const t2 = await reqJson(apiBase, '/api/v1/task/t_early_plan', { headers: authHdr });
      assert.strictEqual(String(t2.json['计划日']).slice(0, 10), localToday());
      // 撤销改期
      const u2 = await reqJson(apiBase, '/api/agent/undo', {
        method: 'POST', headers: authHdr, body: { audit_id: r2.json.audit_ids[0] }
      });
      assert.strictEqual(u2.json.undone, 1);
      const t2Back = await reqJson(apiBase, '/api/v1/task/t_early_plan', { headers: authHdr });
      assert.strictEqual(String(t2Back.json['计划日']).slice(0, 10), addDays(localToday(), -7));
    });

    await test('BUG-P0-02(后端): 线上 5 列空壳 subtask 表自动迁移不丢旧数据且可正常读写', async () => {
      const meta = await reqJson(apiBase, '/api/v1/meta/tables', { headers: authHdr });
      assert.strictEqual(meta.status, 200);
      const subFields = meta.json.subtask.properties.map(p => p.name);
      for (const f of ['子项名称', '状态', '优先级', '计划日', '到期日', '负责人', '排序', '备注', '父任务ID', '父任务名称']) {
        assert(subFields.includes(f), '缺少 subtask 字段: ' + f);
      }
      // 旧占位行仍存在（未删表）
      const oldRow = await reqJson(apiBase, '/api/v1/subtask/legacy_sub_keep', { headers: authHdr });
      assert.strictEqual(oldRow.status, 200);
      // 写入新子任务成功
      const add = await reqJson(apiBase, '/api/v1/subtask', {
        method: 'POST', headers: authHdr,
        body: { '子项名称': '测试子项1', '状态': '待办', '优先级': '高', '父任务ID': 't_dup_2', '父任务名称': '写周报', '排序': 1 }
      });
      assert.strictEqual(add.status, 200);
      assert(add.json.record_id);
      const got = await reqJson(apiBase, '/api/v1/subtask/' + add.json.record_id, { headers: authHdr });
      assert.strictEqual(got.json['子项名称'], '测试子项1');
      assert.strictEqual(got.json['优先级'], 'P0');
      assert.strictEqual(got.json['父任务ID'], 't_dup_2');
    });

    await test('BUG-P0-03: /api/sync/remap 事务重映射 + /api/sync/ack 更新 _sync_status + /api/sync/fail 失败计数', async () => {
      // 新建父任务 + 关联子任务
      const tAdd = await reqJson(apiBase, '/api/v1/task', {
        method: 'POST', headers: authHdr, body: { '任务名称': '待重映射任务' }
      });
      const localId = tAdd.json.record_id;
      const sAdd = await reqJson(apiBase, '/api/v1/subtask', {
        method: 'POST', headers: authHdr, body: { '子项名称': '关联子项', '父任务ID': localId }
      });
      // 追加一条同 localId 的 update，测试队列里的挂起项也会被 remap
      await reqJson(apiBase, '/api/v1/task/' + localId, {
        method: 'PATCH', headers: authHdr, body: { '备注': '二次修改' }
      });
      const platId = 'plat_rec_99887766';
      const remap = await reqJson(apiBase, '/api/sync/remap', {
        method: 'POST', headers: authHdr,
        body: { table: 'task', old_id: localId, new_id: platId }
      });
      assert.strictEqual(remap.status, 200);
      assert.strictEqual(remap.json.remapped, 1);

      // 原 ID 消失，新 ID 存在且子任务外键已联动更新
      const oldGet = await reqJson(apiBase, '/api/v1/task/' + localId, { headers: authHdr });
      assert.strictEqual(oldGet.status, 404);
      const newGet = await reqJson(apiBase, '/api/v1/task/' + platId, { headers: authHdr });
      assert.strictEqual(newGet.status, 200);
      assert.strictEqual(newGet.json['备注'], '二次修改');
      const subGet = await reqJson(apiBase, '/api/v1/subtask/' + sAdd.json.record_id, { headers: authHdr });
      assert.strictEqual(subGet.json['父任务ID'], platId);

      // sync_queue 中挂起项已全部变为 platId
      const pend = await reqJson(apiBase, '/api/sync/pending', { headers: authHdr });
      const taskPend = pend.json.filter(x => x.table_name === 'task' && x.record_id === platId);
      assert(taskPend.length >= 2);
      assert.strictEqual(pend.json.filter(x => x.record_id === localId).length, 0);

      // ack 全部挂起项后，记录 _sync_status 应变为 'synced'
      const ack = await reqJson(apiBase, '/api/sync/ack', {
        method: 'POST', headers: authHdr, body: { ids: taskPend.map(x => x.id) }
      });
      assert.strictEqual(ack.status, 200);
      const afterAck = await reqJson(apiBase, '/api/v1/task/' + platId, { headers: authHdr });
      assert.strictEqual(afterAck.json._sync_status, 'synced');

      // 测试 /api/sync/fail 失败计数与自动置 failed
      const subPend = pend.json.find(x => x.record_id === sAdd.json.record_id);
      const f1 = await reqJson(apiBase, '/api/sync/fail', {
        method: 'POST', headers: authHdr, body: { id: subPend.id, error: 'network err', max_attempts: 2 }
      });
      assert.strictEqual(f1.json.attempts, 1);
      assert.strictEqual(f1.json.status, 'pending');
      const f2 = await reqJson(apiBase, '/api/sync/fail', {
        method: 'POST', headers: authHdr, body: { id: subPend.id, error: 'still err', max_attempts: 2 }
      });
      assert.strictEqual(f2.json.attempts, 2);
      assert.strictEqual(f2.json.status, 'failed');
    });

    await test('BUG-P0-04: listRecords order SQL 注入防御 & page/size 上下界强制钳制', async () => {
      // 两种不同盲注条件必须产生完全一致的排序（无法注入 CASE WHEN）
      const q1 = await reqJson(apiBase, '/api/v1/task?sort=' + encodeURIComponent('状态') + '&order=' + encodeURIComponent('ASC, CASE WHEN (SELECT unicode(substr(api_key,1,1)) FROM ai_config WHERE id=1)=115 THEN rowid ELSE -rowid END'), { headers: authHdr });
      const q2 = await reqJson(apiBase, '/api/v1/task?sort=' + encodeURIComponent('状态') + '&order=' + encodeURIComponent('ASC, CASE WHEN (SELECT unicode(substr(api_key,1,1)) FROM ai_config WHERE id=1)=120 THEN rowid ELSE -rowid END'), { headers: authHdr });
      assert.strictEqual(q1.status, 200);
      assert.deepStrictEqual(q1.json.items.map(x => x.record_id), q2.json.items.map(x => x.record_id));

      // page/size 边界校验（/api/v1 & /api/external/v1）
      const negSize = await reqJson(apiBase, '/api/v1/task?size=-1&page=abc', { headers: authHdr });
      assert.strictEqual(negSize.status, 200);
      assert.strictEqual(negSize.json.size, 1);
      assert.strictEqual(negSize.json.page, 1);
      assert.strictEqual(negSize.json.items.length, 1);

      const bigSize = await reqJson(apiBase, '/api/v1/task?size=9999&page=-5', { headers: authHdr });
      assert.strictEqual(bigSize.json.size, 500);
      assert.strictEqual(bigSize.json.page, 1);

      // external API 同样校验
      const kCreate = await reqJson(apiBase, '/api/keys', { method: 'POST', headers: authHdr, body: { scope: 'read', note: 'ext-test' } });
      const extNeg = await reqJson(apiBase, '/api/external/v1/task?size=-1&page=bad', { headers: { 'X-API-Key': kCreate.json.key } });
      assert.strictEqual(extNeg.status, 200);
      assert.strictEqual(extNeg.json.size, 1);
      assert.strictEqual(extNeg.json.page, 1);
    });

    await test('BUG-P0-05: /api/auth/login 独立限流不可凭伪造 X-API-Key 绕过，按真实 X-Real-IP 分桶', async () => {
      const codes = [];
      for (let i = 0; i < 5; i++) {
        const r = await reqJson(rlBase, '/api/auth/login', {
          method: 'POST',
          headers: { 'X-API-Key': 'fake-bypass-' + i, 'X-Real-IP': '203.0.113.10' },
          body: { password: 'wrong' }
        });
        codes.push(r.status);
      }
      assert.deepStrictEqual(codes, [401, 401, 401, 429, 429]);
      // 不同 X-Real-IP（经本机反代）拥有独立桶
      const otherIp = await reqJson(rlBase, '/api/auth/login', {
        method: 'POST',
        headers: { 'X-Real-IP': '203.0.113.20' },
        body: { password: 'test-pass-123' }
      });
      assert.strictEqual(otherIp.status, 200);
    });

    await test('BUG-P0-06(后端): /api/agent/chat client_msg_id 幂等去重防双写', async () => {
      const beforeCnt = (await reqJson(apiBase, '/api/v1/stats', { headers: authHdr })).json.task;
      const idemId = 'idem-uuid-test-001';
      const payload = {
        message: '幂等测试任务',
        preset_intent: 'record',
        slots: { target: 'task', items: [{ '任务名称': '幂等唯一任务' }] },
        client_msg_id: idemId
      };
      const [r1, r2] = await Promise.all([
        reqJson(apiBase, '/api/agent/chat', { method: 'POST', headers: authHdr, body: payload }),
        reqJson(apiBase, '/api/agent/chat', { method: 'POST', headers: authHdr, body: payload })
      ]);
      const r3 = await reqJson(apiBase, '/api/agent/chat', { method: 'POST', headers: authHdr, body: payload });
      assert.strictEqual(r1.status, 200);
      assert.strictEqual(r2.status, 200);
      assert.strictEqual(r3.status, 200);
      assert.strictEqual(r1.json.data.created[0].record_id, r2.json.data.created[0].record_id);
      assert.strictEqual(r1.json.data.created[0].record_id, r3.json.data.created[0].record_id);
      const afterCnt = (await reqJson(apiBase, '/api/v1/stats', { headers: authHdr })).json.task;
      assert.strictEqual(afterCnt - beforeCnt, 1);
    });

    await test('BUG-P0-07: 新建任务后回复「好的」不再误标完成；显式 pending_action 或「标完成」才触发', async () => {
      const rec = await reqJson(apiBase, '/api/agent/chat', {
        method: 'POST', headers: authHdr,
        body: {
          message: '记两个新任务',
          preset_intent: 'record',
          slots: { target: 'task', items: [{ '任务名称': '防误标任务A' }, { '任务名称': '防误标任务B' }] }
        }
      });
      const recRecent = rec.json.data.recent;
      assert.strictEqual(recRecent.length, 2);

      // 回复「好的」（上一轮无 pending_action: 'mark_done'）-> 绝不标完成
      const okMsg = await reqJson(apiBase, '/api/agent/chat', {
        method: 'POST', headers: authHdr,
        body: {
          message: '好的',
          history: [{ role: 'ai', text: '已记下 2 条任务，需要排优先级吗？', recent: recRecent }]
        }
      });
      assert.strictEqual(okMsg.status, 200);
      assert.notStrictEqual(okMsg.json.data && okMsg.json.data.tool, 'batch_mark_done');
      const chkA = await reqJson(apiBase, '/api/v1/task/' + recRecent[0].record_id, { headers: authHdr });
      assert.strictEqual(chkA.json['状态'], '待办');

      // 上一轮显式带 pending_action: 'mark_done' 时回复「好的」-> 正常标完成且补完成时间
      const confDone = await reqJson(apiBase, '/api/agent/chat', {
        method: 'POST', headers: authHdr,
        body: {
          message: '好的',
          history: [{ role: 'ai', text: '要把这两条标完成吗？', recent: recRecent, pending_action: 'mark_done' }]
        }
      });
      assert.strictEqual(confDone.json.data.tool, 'batch_mark_done');
      const chkADone = await reqJson(apiBase, '/api/v1/task/' + recRecent[0].record_id, { headers: authHdr });
      assert.strictEqual(chkADone.json['状态'], '已完成');
      assert(/^\d{2}:\d{2}$/.test(chkADone.json['完成时间'] || ''), '自动补齐完成时间失败');
    });

    // ==================== P1 回归测试 ====================

    await test('BUG-P1-01: historySearch 单日查询命中当日记录 & 12 月跨年边界正确', async () => {
      const r1 = await reqJson(apiBase, '/api/agent/chat', {
        method: 'POST', headers: authHdr,
        body: {
          message: '查今天记录',
          preset_intent: 'tool',
          slots: { tool_call: { tool: 'search_history', args: { question: '我今天做了什么' } } }
        }
      });
      const res1 = r1.json.data.result;
      assert.strictEqual(res1.条件.dateFrom, localToday());
      assert.strictEqual(res1.条件.dateTo, addDays(localToday(), 1));
      assert(res1.命中.time >= 3, '单日查询未命中今日时间记录: ' + JSON.stringify(res1));

      const rDec = await reqJson(apiBase, '/api/agent/chat', {
        method: 'POST', headers: authHdr,
        body: {
          message: '查12月',
          preset_intent: 'tool',
          slots: { tool_call: { tool: 'search_history', args: { question: '2026年12月做了什么' } } }
        }
      });
      assert.strictEqual(rDec.json.data.result.条件.dateFrom, '2026-12-01');
      assert.strictEqual(rDec.json.data.result.条件.dateTo, '2027-01-01');
    });

    await test('BUG-P1-02: computeReview 包含今日已完成计划任务且正确解析文本/空时长', async () => {
      const r = await reqJson(apiBase, '/api/agent/chat', {
        method: 'POST', headers: authHdr,
        body: { message: '收工', preset_intent: 'wrap' }
      });
      const s = r.json.data.summary;
      assert(s.对账.some(x => x.任务.includes('今日已完成架构评审') && x.已完成 === true), '遗漏今日已完成计划任务');
      const arch = s.对账.find(x => x.任务.includes('今日已完成架构评审'));
      assert.strictEqual(arch.投入分钟, 90, '10:00-11:30 NULL 时长应推导为 90 分钟');
      const doc = s.时间记录.find(x => x.名称 === '写文档');
      assert.strictEqual(doc.分钟, 120, '2小时应解析为 120 分钟');
      const testT = s.时间记录.find(x => x.名称 === '联调测试');
      assert.strictEqual(testT.分钟, 30, '半小时应解析为 30 分钟');
      assert(s.总时长分钟 >= 240, '总时长应 >= 240，实际 ' + s.总时长分钟);
    });

    await test('BUG-P1-03: 写入归一化（默认待办 / 优先级归一 / 完成时间自动补 / 复合中文与起止时长算术）', async () => {
      const rTask = await reqJson(apiBase, '/api/agent/chat', {
        method: 'POST', headers: authHdr,
        body: {
          message: '记任务',
          preset_intent: 'record',
          slots: { target: 'task', items: [
            { '任务名称': '归一测试高', '优先级': '高' },
            { '任务名称': '归一测试中', '优先级': '中' },
            { '任务名称': '归一测试低', '优先级': '低' }
          ]}
        }
      });
      const created = rTask.json.data.created;
      assert.strictEqual(created[0]['状态'], '待办');
      assert.strictEqual(created[0]['优先级'], 'P0');
      assert.strictEqual(created[1]['优先级'], 'P1');
      assert.strictEqual(created[2]['优先级'], 'P2');

      const rTime = await reqJson(apiBase, '/api/agent/chat', {
        method: 'POST', headers: authHdr,
        body: {
          message: '记时间',
          preset_intent: 'record',
          slots: { target: 'time', items: [
            { '事项': '起止算时长', '开始时间': '14:00', '结束时间': '15:30' },
            { '事项': '复合时长A', '时长': '1小时30分' },
            { '事项': '中文时长B', '时长': '一个半小时' },
            { '事项': '中文时长C', '时长': '三十分钟' },
            { '事项': '小数时长D', '时长': '2.5小时' },
            { '事项': '不可解析文本', '时长': '随便写点中文' }
          ]}
        }
      });
      const times = rTime.json.data.created;
      const getDur = async rid => (await reqJson(apiBase, '/api/v1/time/' + rid, { headers: authHdr })).json['时长'];
      assert.strictEqual(await getDur(times[0].record_id), 90);
      assert.strictEqual(await getDur(times[1].record_id), 90);
      assert.strictEqual(await getDur(times[2].record_id), 90);
      assert.strictEqual(await getDur(times[3].record_id), 30);
      assert.strictEqual(await getDur(times[4].record_id), 150);
      assert.strictEqual(await getDur(times[5].record_id), null, '不可解析中文文本不得写入时长列');
    });

    await test('BUG-P1-04: 开工逾期口径区分到期逾期与顺延未完 & 近期窗口精确 +14 天（宿主机 UTC 下仍按 Asia/Shanghai）', async () => {
      const r = await reqJson(apiBase, '/api/agent/chat', {
        method: 'POST', headers: authHdr,
        body: { message: '开工', preset_intent: 'start' }
      });
      const k = r.json.data.kickoff;
      const top3 = r.json.data.top3;
      assert.strictEqual(k.近期窗口, '至 ' + addDays(localToday(), 14));
      assert.strictEqual(k.逾期未完成, 1, '到期逾期任务应精确为 1 条');
      assert.strictEqual(k.顺延未完, 1, '计划日过期但到期未到应精确为 1 条');
      assert(top3.some(x => x.任务 === '到期已逾期改了计划日'), '到期逾期任务应进入 TOP3');
      assert(top3.some(x => x.任务 === '旧版中文高优先级' && x.优先级 === 'P0'), '旧版中文高优先级应按 P0 计分进入 TOP3');
      assert(!top3.some(x => x.任务 === '计划日提前到期未到'), '未到期的顺延任务不应挤占到期逾期 TOP3');
    });

    await test('BUG-P1-05: /api/agent/undo 全类型真实回滚 + 撤销新增取消同步队列防复活', async () => {
      // 1) 撤销空状态任务的 mark_done
      const md = await reqJson(apiBase, '/api/agent/chat', {
        method: 'POST', headers: authHdr, body: { message: '把空状态历史任务标记为完成' }
      });
      assert(md.json.audit_ids.length === 1);
      const uMd = await reqJson(apiBase, '/api/agent/undo', {
        method: 'POST', headers: authHdr, body: { audit_id: md.json.audit_ids[0] }
      });
      assert.strictEqual(uMd.json.undone, 1);
      const tNull = await reqJson(apiBase, '/api/v1/task/t_null_status', { headers: authHdr });
      assert.strictEqual(tNull.json['状态'], null);
      assert.strictEqual(tNull.json['完成时间'], null);

      // 2) 撤销 confirm_duration
      const cd = await reqJson(apiBase, '/api/agent/chat', {
        method: 'POST', headers: authHdr,
        body: {
          message: '改成80',
          history: [{ role: 'ai', text: '时长按多少？', recent: [{ record_id: 'tm_2', table: 'time', 名称: '写文档' }] }]
        }
      });
      assert.strictEqual(cd.json.audit_ids.length, 1);
      assert.strictEqual((await reqJson(apiBase, '/api/v1/time/tm_2', { headers: authHdr })).json['时长'], 80);
      const uCd = await reqJson(apiBase, '/api/agent/undo', {
        method: 'POST', headers: authHdr, body: { audit_id: cd.json.audit_ids[0] }
      });
      assert.strictEqual(uCd.json.undone, 1);
      assert.strictEqual((await reqJson(apiBase, '/api/v1/time/tm_2', { headers: authHdr })).json['时长'], '2小时');

      // 3) 撤销 update_record
      const ur = await reqJson(apiBase, '/api/agent/chat', {
        method: 'POST', headers: authHdr,
        body: {
          message: '改任务', preset_intent: 'tool',
          slots: { tool_call: { tool: 'update_record', args: { table: 'task', record_id: 't_dup_2', fields: { '优先级': 'P0' } } } }
        }
      });
      assert.strictEqual((await reqJson(apiBase, '/api/v1/task/t_dup_2', { headers: authHdr })).json['优先级'], 'P0');
      const uUr = await reqJson(apiBase, '/api/agent/undo', {
        method: 'POST', headers: authHdr, body: { audit_id: ur.json.audit_ids[0] }
      });
      assert.strictEqual(uUr.json.undone, 1);
      assert.strictEqual((await reqJson(apiBase, '/api/v1/task/t_dup_2', { headers: authHdr })).json['优先级'], 'P2');

      // 4) 撤销刚新增且尚未同步的记录 -> sync_queue pending 归零（cancelled），不复活
      const addRec = await reqJson(apiBase, '/api/agent/chat', {
        method: 'POST', headers: authHdr,
        body: { message: '临时新建', preset_intent: 'record', slots: { target: 'task', items: [{ '任务名称': '立刻撤销防复活' }] } }
      });
      const newRid = addRec.json.data.created[0].record_id;
      const pendBefore = (await reqJson(apiBase, '/api/sync/pending', { headers: authHdr })).json.filter(x => x.record_id === newRid);
      assert.strictEqual(pendBefore.length, 1);
      const uAdd = await reqJson(apiBase, '/api/agent/undo', {
        method: 'POST', headers: authHdr, body: { audit_id: addRec.json.audit_ids[0] }
      });
      assert.strictEqual(uAdd.json.undone, 1);
      assert.strictEqual((await reqJson(apiBase, '/api/v1/task/' + newRid, { headers: authHdr })).status, 404);
      const pendAfter = (await reqJson(apiBase, '/api/sync/pending', { headers: authHdr })).json.filter(x => x.record_id === newRid);
      assert.strictEqual(pendAfter.length, 0, '撤销未同步新增后 sync_queue 仍残留 pending！');
    });

    await test('BUG-P1-06(后端): 多步工具半途失败返回已产生 audit_ids + 高危删除需确认 + 批量 audit_ids 撤销', async () => {
      // 1) 多步链半途失败保留 audit_ids 并可撤销
      mockAi.setMode('multistep_fail');
      mockAi.resetCounter();
      const ms = await reqJson(apiBase, '/api/agent/chat', {
        method: 'POST', headers: authHdr, body: { message: '多步半途失败测试' }
      });
      mockAi.setMode('normal');
      assert.strictEqual(ms.json.ok, false);
      assert(ms.json.undoable === true && ms.json.audit_ids.length === 1, '半途失败丢弃了 step 0 的 audit_ids');
      const leakedId = ms.json.data.chain[0].result.record_id;
      assert.strictEqual((await reqJson(apiBase, '/api/v1/task/' + leakedId, { headers: authHdr })).status, 200);
      await reqJson(apiBase, '/api/agent/undo', { method: 'POST', headers: authHdr, body: { audit_ids: ms.json.audit_ids } });
      assert.strictEqual((await reqJson(apiBase, '/api/v1/task/' + leakedId, { headers: authHdr })).status, 404);

      // 2) 高危删除无 confirm 拦截，带 confirm 执行且可撤销
      const delNoConf = await reqJson(apiBase, '/api/agent/chat', {
        method: 'POST', headers: authHdr,
        body: { message: '删掉t_dup_1', preset_intent: 'tool', slots: { tool_call: { tool: 'delete_record', args: { table: 'task', record_id: 't_dup_1' } } } }
      });
      assert.strictEqual(delNoConf.json.need_confirm, true);
      assert.strictEqual((await reqJson(apiBase, '/api/v1/task/t_dup_1', { headers: authHdr })).status, 200);

      const delConf = await reqJson(apiBase, '/api/agent/chat', {
        method: 'POST', headers: authHdr,
        body: { message: '确认删除', preset_intent: 'tool', slots: { tool_call: { tool: 'delete_record', args: { table: 'task', record_id: 't_dup_1', confirm: true } } } }
      });
      assert.strictEqual(delConf.json.ok, true);
      assert.strictEqual((await reqJson(apiBase, '/api/v1/task/t_dup_1', { headers: authHdr })).status, 404);
      // 撤销删除恢复记录
      await reqJson(apiBase, '/api/agent/undo', { method: 'POST', headers: authHdr, body: { audit_id: delConf.json.audit_ids[0] } });
      assert.strictEqual((await reqJson(apiBase, '/api/v1/task/t_dup_1', { headers: authHdr })).status, 200);

      // 3) 批量 audit_ids 撤销两条新增
      const two = await reqJson(apiBase, '/api/agent/chat', {
        method: 'POST', headers: authHdr,
        body: { message: '批量新建', preset_intent: 'record', slots: { target: 'task', items: [{ '任务名称': '批撤1' }, { '任务名称': '批撤2' }] } }
      });
      assert.strictEqual(two.json.audit_ids.length, 2);
      const uTwo = await reqJson(apiBase, '/api/agent/undo', {
        method: 'POST', headers: authHdr, body: { audit_ids: two.json.audit_ids }
      });
      assert.strictEqual(uTwo.json.undone, 2);
      assert.strictEqual((await reqJson(apiBase, '/api/v1/task/' + two.json.data.created[0].record_id, { headers: authHdr })).status, 404);
      assert.strictEqual((await reqJson(apiBase, '/api/v1/task/' + two.json.data.created[1].record_id, { headers: authHdr })).status, 404);
    });

    await test('BUG-P1-08: /api/ai/config/test SSRF 防护 & 不透传上游敏感响应体', async () => {
      for (const badUrl of [
        'http://169.254.169.254/latest/meta-data',
        'https://127.0.0.1:8080/v1',
        'https://10.0.0.1/v1',
        'https://192.168.1.1/v1',
        'https://localhost/v1',
        'http://api.openai.com/v1'
      ]) {
        const r = await reqJson(apiBase, '/api/ai/config/test', {
          method: 'POST', headers: authHdr,
          body: { base_url: badUrl, api_key: 'sk-test', model: 'm1' }
        });
        assert.strictEqual(r.status, 400, `SSRF 未拦截 ${badUrl}, got ${r.status}`);
      }
      // 白名单内的 Mock AI 返回 500 时不得透传上游内部敏感文本
      mockAi.setMode('upstream500');
      const r500 = await reqJson(apiBase, '/api/ai/config/test', {
        method: 'POST', headers: authHdr,
        body: { base_url: aiUrl, api_key: 'sk-test', model: 'mock-model' }
      });
      mockAi.setMode('normal');
      assert.strictEqual(r500.json.ok, false);
      assert(!String(r500.json.error || '').includes('SECRET_UPSTREAM_INTERNAL_TOKEN_LEAK'), '透传了上游敏感响应体');
    });

    await test('BUG-P1-09: renderWithSkill 加载技能 + /api/ai/chat 不拼 undefined + QA 502 安全降级', async () => {
      mockAi.recordedRequests.length = 0;
      const startRes = await reqJson(apiBase, '/api/agent/chat', {
        method: 'POST', headers: authHdr, body: { message: '开工', preset_intent: 'start' }
      });
      assert.strictEqual(startRes.json.reply, '已按开工技能渲染回复');
      const lastSys = mockAi.recordedRequests[mockAi.recordedRequests.length - 1].body.messages[0].content;
      assert(lastSys.includes('DAY-KICKOFF-SKILL-MARKER'), 'renderWithSkill 未加载 day-kickoff 技能');
      assert(lastSys.includes('潮汐主系统提示词'), 'renderWithSkill 未包含主系统提示词');

      // /api/ai/chat 不得拼 "undefined"
      mockAi.recordedRequests.length = 0;
      const chatRes = await reqJson(apiBase, '/api/ai/chat', {
        method: 'POST', headers: authHdr, body: { question: '今天有哪些任务？' }
      });
      assert.strictEqual(chatRes.status, 200);
      const chatSys = mockAi.recordedRequests[mockAi.recordedRequests.length - 1].body.messages[0].content;
      assert(!chatSys.includes('undefined'), '/api/ai/chat prompt 包含 undefined');

      // getIntentSystem 无 intent-router 时回落 DEFAULT_INTENT
      mockAi.recordedRequests.length = 0;
      await reqJson(apiBase, '/api/agent/chat', {
        method: 'POST', headers: authHdr, body: { message: '你好呀' }
      });
      const intentSys = mockAi.recordedRequests[0].body.messages[0].content;
      assert(intentSys.includes('拆条规则'), 'getIntentSystem 未回落完整 DEFAULT_INTENT');

      // QA 分支遇上游 502 HTML 时安全降级不 500 崩溃
      mockAi.setMode('qa502');
      const qa502 = await reqJson(apiBase, '/api/agent/chat', {
        method: 'POST', headers: authHdr, body: { message: 'QA异常降级测试' }
      });
      mockAi.setMode('normal');
      assert.strictEqual(qa502.status, 200);
      assert.strictEqual(qa502.json.data.degraded, true);
    });

    // ==================== 关键 P2 后端回归测试 ====================

    await test('BUG-P2-06: mark_done 优先未完成任务 & 排除问句/未来计划 & confirm_duration 多条不误改', async () => {
      // 同名任务 t_dup_1(已完成) + t_dup_2(待办) -> 直接标记 t_dup_2 完成
      const md = await reqJson(apiBase, '/api/agent/chat', {
        method: 'POST', headers: authHdr, body: { message: '把写周报标记为完成' }
      });
      assert.strictEqual(md.json.data.result.ok, true);
      assert.strictEqual(md.json.data.result.record_id, 't_dup_2');

      // 问句不被 mark_done 劫持
      const qAsk = await reqJson(apiBase, '/api/agent/chat', {
        method: 'POST', headers: authHdr, body: { message: '我今天把周报完成了吗？' }
      });
      assert.strictEqual(qAsk.json.intent, 'qa');

      // 未来计划不被 mark_done 劫持
      const qFut = await reqJson(apiBase, '/api/agent/chat', {
        method: 'POST', headers: authHdr, body: { message: '明天要把方案完成' }
      });
      assert.strictEqual(qFut.json.intent, 'record');

      // confirm_duration 多条 recent 时要求指定而非批量覆盖
      const cdMulti = await reqJson(apiBase, '/api/agent/chat', {
        method: 'POST', headers: authHdr,
        body: {
          message: '改成75',
          history: [{ role: 'ai', text: '记了两条', recent: [
            { record_id: 'tm_1', table: 'time', 名称: '评审' },
            { record_id: 'tm_2', table: 'time', 名称: '写文档' }
          ]}]
        }
      });
      assert.strictEqual(cdMulti.json.data.tool, 'need_target');
    });

    await test('BUG-P2-07: 畸形 JSON 400 / sync ack 校验数组 / 技能改名校验 / 空更新不入队 / decodeURIComponent', async () => {
      const badJson = await reqJson(apiBase, '/api/v1/task', { method: 'POST', headers: authHdr, rawBody: '{bad json' });
      assert.strictEqual(badJson.status, 400);

      const badAck = await reqJson(apiBase, '/api/sync/ack', { method: 'POST', headers: authHdr, body: { ids: '123' } });
      assert.strictEqual(badAck.status, 400);

      // 技能改名正则与重名校验
      const sk1 = await reqJson(apiBase, '/api/skills', { method: 'POST', headers: authHdr, body: { name: 'valid-skill-a', content: 'body a' } });
      assert.strictEqual(sk1.status, 200);
      const badRename = await reqJson(apiBase, '/api/skills/' + sk1.json.id, { method: 'PATCH', headers: authHdr, body: { name: 'INVALID ../ NAME!' } });
      assert.strictEqual(badRename.status, 400);
      const dupRename = await reqJson(apiBase, '/api/skills/' + sk1.json.id, { method: 'PATCH', headers: authHdr, body: { name: 'day-kickoff' } });
      assert.strictEqual(dupRename.status, 409);

      // updateRecord 无有效字段变更时不入同步队列
      const pendBefore = (await reqJson(apiBase, '/api/sync/pending', { headers: authHdr })).json.length;
      const noopUpd = await reqJson(apiBase, '/api/v1/task/t_dup_2', { method: 'PATCH', headers: authHdr, body: { nonexistent_col: 'abc' } });
      assert.strictEqual(noopUpd.json.updated, 0);
      const pendAfter = (await reqJson(apiBase, '/api/sync/pending', { headers: authHdr })).json.length;
      assert.strictEqual(pendAfter, pendBefore);

      // URL 编码路径参数 decodeURIComponent
      const encGet = await reqJson(apiBase, '/api/v1/task/' + encodeURIComponent('t_dup_2'), { headers: authHdr });
      assert.strictEqual(encGet.status, 200);
    });

    await test('无损输入保护(后端): 跨表字段不静默丢弃 + 保留 user_message + 长历史不被 500 字截断', async () => {
      // 1) time 表传入 title/备注/参与者/date，全部无损落入 事项 与 日期，不丢任何文字
      const rawTimeMsg = '1330-1600 无损时间记录测试：轻舟项目调试，同步定位定级漂移根因，和小王一起';
      const rTime = await reqJson(apiBase, '/api/agent/chat', {
        method: 'POST', headers: authHdr,
        body: { message: rawTimeMsg, history: [] }
      });
      assert.strictEqual(rTime.status, 200);
      assert(rTime.json.data && rTime.json.data.created && rTime.json.data.created.length === 1);
      const tSaved = rTime.json.data.created[0];
      const tRow = await reqJson(apiBase, '/api/v1/time/' + tSaved.record_id, { headers: authHdr });
      assert.strictEqual(tRow.status, 200);
      assert(String(tRow.json['事项']).includes('轻舟项目调试'), 'time 丢了 title 主内容: ' + tRow.json['事项']);
      assert(String(tRow.json['事项']).includes('同步定位定级漂移根因'), 'time 丢了备注细节: ' + tRow.json['事项']);
      assert(String(tRow.json['事项']).includes('参与者：小王'), 'time 丢了额外字段: ' + tRow.json['事项']);
      assert.strictEqual(tRow.json['日期'], '2026-12-10T00:00:00Z', 'time 丢了 date 别名');
      assert.strictEqual(tRow.json['时长'], 150);

      // 2) task 表传入非表列额外字段（详情/背景），无损并入 备注
      const rTask = await reqJson(apiBase, '/api/agent/chat', {
        method: 'POST', headers: authHdr,
        body: {
          message: '整理方案细节',
          preset_intent: 'record',
          slots: { target: 'task', items: [{ '内容': '定级漂移解决方案', '详情': '需覆盖历史数据与新规则边界', '背景': '周会重点跟进' }] }
        }
      });
      assert.strictEqual(rTask.status, 200);
      const tkRow = await reqJson(apiBase, '/api/v1/task/' + rTask.json.data.created[0].record_id, { headers: authHdr });
      assert.strictEqual(tkRow.json['任务名称'], '定级漂移解决方案');
      assert(String(tkRow.json['备注'] || '').includes('需覆盖历史数据与新规则边界'), 'task 丢了详情: ' + tkRow.json['备注']);
      assert(String(tkRow.json['备注'] || '').includes('背景：周会重点跟进'), 'task 丢了背景: ' + tkRow.json['备注']);

      // 3) inbox 表传入 任务名称/备注，无损并入 内容
      const rInbox = await reqJson(apiBase, '/api/agent/chat', {
        method: 'POST', headers: authHdr,
        body: {
          message: '一个思考',
          preset_intent: 'record',
          slots: { target: 'inbox', items: [{ '任务名称': '关于提示词边界的思考', '备注': '不要把业务规则硬编码进前端' }] }
        }
      });
      assert.strictEqual(rInbox.status, 200);
      const ibRow = await reqJson(apiBase, '/api/v1/inbox/' + rInbox.json.data.created[0].record_id, { headers: authHdr });
      assert(String(ibRow.json['内容'] || '').includes('关于提示词边界的思考'), 'inbox 丢了主内容: ' + ibRow.json['内容']);
      assert(String(ibRow.json['内容'] || '').includes('不要把业务规则硬编码进前端'), 'inbox 丢了备注: ' + ibRow.json['内容']);

      // 4) 审计日志留存真实 user_message（不再为空串）
      const auditDb = new DatabaseSync(dbPath, { readOnly: true });
      const aud = auditDb.prepare("SELECT detail FROM audit_log WHERE action='agent_record' AND record_id=? ORDER BY id DESC LIMIT 1").get(tSaved.record_id);
      auditDb.close();
      assert(aud && JSON.parse(aud.detail).user_message === rawTimeMsg, 'audit_log 未保留原始 user_message');

      // 5) 多轮长历史（>1500字）不被 500 字硬截断（统一引擎直接把完整历史送入 LLM）
      const tailMarker = 'TAIL_MARKER_1500_MUST_SURVIVE';
      const longMsg = '前面是一段很长的项目背景描述：' + 'A'.repeat(1400) + tailMarker;
      const beforeReqCount = mockAi.recordedRequests.length;
      const rLong = await reqJson(apiBase, '/api/agent/chat', {
        method: 'POST', headers: authHdr,
        body: { message: '请基于上文做长历史无损验证', history: [{ role: 'me', text: longMsg }] }
      });
      assert.strictEqual(rLong.status, 200);
      const newReqs = mockAi.recordedRequests.slice(beforeReqCount);
      assert(newReqs.length >= 1, '应触发统一引擎 AI 请求');
      const reqText = ((newReqs[0].body && newReqs[0].body.messages) || []).map(m => m.content).join('\n');
      assert(reqText.includes(tailMarker), '统一引擎历史消息仍截断了长历史尾部');
    });

    await test('统一多轮 Agent 引擎: 原生 tools + 跨轮 recent 承接 + 批量更新可撤 + 活跃技能加载 + SSE 流式', async () => {
      // 先在 skills 表新增一个自定义活跃技能，验证运行时自动注入
      const skRes = await reqJson(apiBase, '/api/skills', {
        method: 'POST', headers: authHdr,
        body: { name: 'keyword-task-match', description: '关键词匹配任务', content: 'CUSTOM-ACTIVE-SKILL-MARKER: 按关键词模糊匹配任务' }
      });
      assert.strictEqual(skRes.status, 200);

      // 第 1 轮：流式 SSE 查未完成任务（同时验证 table:"tasks"、filters:{"状态":"未完成"}、sort:"日期"、活跃技能注入与 reasoning_content 保留）
      mockAi.recordedRequests.length = 0;
      const sseResp = await fetch(apiBase + '/api/agent/chat/stream', {
        method: 'POST',
        headers: Object.assign({ 'Content-Type': 'application/json' }, authHdr),
        body: JSON.stringify({ message: '统一引擎-查未完成任务', history: [], client_msg_id: 'sse_idem_001' })
      });
      assert.strictEqual(sseResp.status, 200);
      assert(String(sseResp.headers.get('content-type') || '').includes('text/event-stream'), '流式端点未返回 SSE');
      const sseText = await sseResp.text();
      assert(sseText.includes('event: status'), 'SSE 缺少 status 进度事件');
      assert(sseText.includes('event: delta'), 'SSE 缺少 delta 逐字事件');
      assert(sseText.includes('event: done'), 'SSE 缺少 done 结束事件');
      const doneMatch = sseText.match(/event: done\ndata: (.+)\n/);
      assert(doneMatch, 'SSE done 数据缺失');
      const turn1 = JSON.parse(doneMatch[1]);
      assert.strictEqual(turn1.ok, true);
      assert(Array.isArray(turn1.data.recent) && turn1.data.recent.length >= 2, '第 1 轮查询未回传 recent 列表');
      // 确认只调了 2 次 LLM（非旧版 5 跳），且第 1 次就注入了自定义 active 技能，第 2 次保留了 reasoning_content
      assert.strictEqual(mockAi.recordedRequests.length, 2, '原生工具查询应仅 2 跳 LLM，实际: ' + mockAi.recordedRequests.length);
      assert(mockAi.recordedRequests[0].body.messages[0].content.includes('CUSTOM-ACTIVE-SKILL-MARKER'), '自定义活跃技能未注入系统提示词');
      const turn2AssistantMsg = mockAi.recordedRequests[1].body.messages.find(m => m.role === 'assistant' && m.tool_calls);
      assert(turn2AssistantMsg && turn2AssistantMsg.reasoning_content, '第 2 跳未保留思考模型 reasoning_content');
      // 验证 list_records 正确过滤了「未完成」（不含已完成任务 t_dup_1）
      const listedIds = turn1.data.recent.map(x => x.record_id);
      assert(!listedIds.includes('t_dup_1'), 'filters 状态:未完成 仍返回了已完成记录');

      // 第 2 轮：多轮衔接，直接指代“上面第1条和第2条改到明天并把负责人改成徐雅”，走 batch_update_records
      const historyTurn2 = [
        { role: 'me', text: '统一引擎-查未完成任务' },
        { role: 'ai', text: turn1.reply, recent: turn1.data.recent }
      ];
      mockAi.recordedRequests.length = 0;
      const turn2Res = await reqJson(apiBase, '/api/agent/chat', {
        method: 'POST', headers: authHdr,
        body: { message: '把上面第1条和第2条改到明天并把负责人改成徐雅', history: historyTurn2 }
      });
      assert.strictEqual(turn2Res.status, 200);
      assert.strictEqual(turn2Res.json.ok, true);
      assert.strictEqual(turn2Res.json.undoable, true);
      assert.strictEqual(turn2Res.json.audit_ids.length, 1);
      // 验证第 2 轮发给 LLM 的历史消息中确实携带了 [上文涉及记录: ...]
      const sentMsgs = mockAi.recordedRequests[0].body.messages;
      assert(sentMsgs.some(m => m.role === 'assistant' && String(m.content).includes('上文涉及记录')), '多轮历史未注入 recent 锚点');
      // 校验两条记录均已真实写入明天日期与负责人=徐雅
      const targetIds = turn1.data.recent.slice(0, 2).map(x => x.record_id);
      for (const rid of targetIds) {
        const row = await reqJson(apiBase, '/api/v1/task/' + rid, { headers: authHdr });
        assert.strictEqual(row.json['负责人'], '徐雅', '批量更新负责人未落库: ' + rid);
      }
      // 一键撤销批量更新，验证 2 条均回滚
      const undoBatch = await reqJson(apiBase, '/api/agent/undo', {
        method: 'POST', headers: authHdr, body: { audit_ids: turn2Res.json.audit_ids }
      });
      assert.strictEqual(undoBatch.json.undone, 2, '批量更新撤销未全部回滚');
      for (const rid of targetIds) {
        const row = await reqJson(apiBase, '/api/v1/task/' + rid, { headers: authHdr });
        assert.notStrictEqual(row.json['负责人'], '徐雅', '撤销后负责人未恢复: ' + rid);
      }

      // 第 3 轮：统一引擎触发 delete_record 安全确认卡片（不被意图层当闲聊拒掉）
      const delAsk = await reqJson(apiBase, '/api/agent/chat', {
        method: 'POST', headers: authHdr, body: { message: '统一引擎-删除确认测试', history: [] }
      });
      assert.strictEqual(delAsk.json.need_confirm, true);
      assert(delAsk.json.data && delAsk.json.data.confirm_call && delAsk.json.data.confirm_call.tool === 'delete_record');
      // 清理测试技能
      await reqJson(apiBase, '/api/skills/' + skRes.json.id, { method: 'DELETE', headers: authHdr });
    });

    await test('下行删除对账 & retry-failed: 平台删记录自动清理并留审计 + pending/failed/空快照受保护', async () => {
      // 1) 在 inbox 推 2 条已同步记录（ib_keep, ib_del_on_plat），再建 1 条本地未同步 pending 记录（ib_local_pend）
      const p1 = await reqJson(apiBase, '/api/sync/push', {
        method: 'POST', headers: authHdr,
        body: {
          table: 'inbox',
          records: [
            { record_id: 'ib_keep', '内容': '保留记录', '类型': '思考' },
            { record_id: 'ib_del_on_plat', '内容': '平台即将删除的记录', '类型': '收集' }
          ]
        }
      });
      assert.strictEqual(p1.status, 200);
      assert.strictEqual(p1.json.pushed, 2);
      const localAdd = await reqJson(apiBase, '/api/v1/inbox', {
        method: 'POST', headers: authHdr, body: { '内容': '本地新建待同步', '类型': '思考' }
      });
      const localPendId = localAdd.json.record_id;

      // 2) full_snapshot=true 时仅含 ib_keep -> 应删除 ib_del_on_plat，保留 ib_keep 与 localPendId
      const p2 = await reqJson(apiBase, '/api/sync/push', {
        method: 'POST', headers: authHdr,
        body: {
          table: 'inbox',
          full_snapshot: true,
          records: [{ record_id: 'ib_keep', '内容': '保留记录', '类型': '思考' }]
        }
      });
      assert.strictEqual(p2.status, 200);
      assert.strictEqual(p2.json.pruned, 1, '未删除平台已删的 synced 记录');
      assert.strictEqual((await reqJson(apiBase, '/api/v1/inbox/ib_del_on_plat', { headers: authHdr })).status, 404);
      assert.strictEqual((await reqJson(apiBase, '/api/v1/inbox/ib_keep', { headers: authHdr })).status, 200);
      assert.strictEqual((await reqJson(apiBase, '/api/v1/inbox/' + localPendId, { headers: authHdr })).status, 200, '误删了本地 pending 记录');

      // 校验 audit_log 留存了 sync_prune 完整 before 快照，且不入 sync_queue 防循环
      const adb = new DatabaseSync(dbPath, { readOnly: true });
      const prAud = adb.prepare("SELECT detail FROM audit_log WHERE action='sync_prune' AND record_id='ib_del_on_plat'").get();
      const prQ = adb.prepare("SELECT count(*) n FROM sync_queue WHERE record_id='ib_del_on_plat'").get().n;
      adb.close();
      assert(prAud && JSON.parse(prAud.detail).before['内容'] === '平台即将删除的记录', 'sync_prune 未保留 before 快照');
      assert.strictEqual(prQ, 0, 'sync_prune 不应再入 sync_queue');

      // 3) 空快照护栏：task 表已有 >5 条已同步记录，传入 full_snapshot=true + records=[] 必须拒绝清空
      const emptyPush = await reqJson(apiBase, '/api/sync/push', {
        method: 'POST', headers: authHdr,
        body: { table: 'task', full_snapshot: true, records: [] }
      });
      assert.strictEqual(emptyPush.status, 200);
      assert.strictEqual(emptyPush.json.pruned, 0);
      assert.strictEqual(emptyPush.json.prune_skipped_reason, 'empty_snapshot_guard');

      // 4) /api/sync/retry-failed 将 failed 队列项重置回 pending
      const pendList = (await reqJson(apiBase, '/api/sync/pending', { headers: authHdr })).json;
      const targetQ = pendList.find(x => x.record_id === localPendId);
      assert(targetQ, '找不到 localPendId 队列项');
      await reqJson(apiBase, '/api/sync/fail', {
        method: 'POST', headers: authHdr, body: { id: targetQ.id, error: 'sim path err', max_attempts: 1 }
      });
      const retryRes = await reqJson(apiBase, '/api/sync/retry-failed', {
        method: 'POST', headers: authHdr, body: { ids: [targetQ.id] }
      });
      assert.strictEqual(retryRes.status, 200);
      assert.strictEqual(retryRes.json.requeued, 1);
      const pendAfterRetry = (await reqJson(apiBase, '/api/sync/pending', { headers: authHdr })).json;
      assert(pendAfterRetry.some(x => x.id === targetQ.id), 'retry-failed 后队列项未回到 pending');
    });

    await test('云端标准 MCP Server (Streamable HTTP) + 计划追踪 + 主动推送规则 + 外部API PATCH/DELETE', async () => {
      // 1) 生成只读 & 可写两把 APP Key
      const kRead = (await reqJson(apiBase, '/api/keys', { method: 'POST', headers: authHdr, body: { scope: 'read', note: 'mcp-read' } })).json.key;
      const kWrite = (await reqJson(apiBase, '/api/keys', { method: 'POST', headers: authHdr, body: { scope: 'write', note: 'mcp-arthur' } })).json.key;
      assert(kRead && kWrite);

      // 2) MCP initialize + tools/list 权限隔离（read 仅见只读工具，write 见全部 15 个）
      const initRes = await reqJson(apiBase, '/api/mcp?key=' + encodeURIComponent(kWrite), {
        method: 'POST', body: { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'arthur-test', version: '1.0' } } }
      });
      assert.strictEqual(initRes.status, 200);
      assert.strictEqual(initRes.json.result.protocolVersion, '2025-03-26');

      const listRead = await reqJson(apiBase, '/api/mcp', {
        method: 'POST', headers: { 'X-API-Key': kRead }, body: { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }
      });
      const readToolNames = listRead.json.result.tools.map(t => t.name);
      assert(readToolNames.includes('tide_plan_tracking') && !readToolNames.includes('tide_add_records'), 'read Key 暴露了写工具');

      const listWrite = await reqJson(apiBase, '/api/mcp', {
        method: 'POST', headers: { 'X-API-Key': kWrite }, body: { jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} }
      });
      assert(listWrite.json.result.tools.length >= 14, 'write Key 工具数量不足');

      // 3) read Key 调写工具返回 isError=true 权限拒绝
      const denyCall = await reqJson(apiBase, '/api/mcp', {
        method: 'POST', headers: { 'X-API-Key': kRead },
        body: { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'tide_add_records', arguments: { table: 'task', items: [{ '任务名称': '不应写入' }] } } }
      });
      assert.strictEqual(denyCall.json.result.isError, true);

      // 4) write Key 通过 MCP 新增今日计划 + 记时间并验证返回 plan_progress + 调 tide_plan_tracking + 外部API PATCH/DELETE
      const addTaskMcp = await reqJson(apiBase, '/api/mcp?key=' + encodeURIComponent(kWrite), {
        method: 'POST',
        body: { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'tide_add_records', arguments: { table: 'task', items: [{ '任务名称': 'MCP闭环测试任务', '优先级': 'P0' }] } } }
      });
      assert.strictEqual(addTaskMcp.json.result.isError, false);
      const addTaskPayload = JSON.parse(addTaskMcp.json.result.content[0].text);
      const mcpRid = addTaskPayload.created[0].record_id;
      assert(addTaskPayload.plan_progress && addTaskPayload.plan_progress.今日计划总数 >= 1, 'add_records 未附带 plan_progress');

      const trackMcp = await reqJson(apiBase, '/api/mcp?key=' + encodeURIComponent(kWrite), {
        method: 'POST',
        body: { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'tide_plan_tracking', arguments: {} } }
      });
      const trData = JSON.parse(trackMcp.json.result.content[0].text);
      assert(trData.今日计划总数 >= 1 && typeof trData.摘要 === 'string', 'tide_plan_tracking 数据异常');

      // 外部 REST API PATCH & DELETE
      const extPatch = await reqJson(apiBase, '/api/external/v1/task/' + mcpRid, {
        method: 'PATCH', headers: { 'X-API-Key': kWrite }, body: { '状态': '进行中' }
      });
      assert.strictEqual(extPatch.status, 200);
      const extDel = await reqJson(apiBase, '/api/external/v1/task/' + mcpRid, {
        method: 'DELETE', headers: { 'X-API-Key': kWrite }
      });
      assert.strictEqual(extDel.status, 200);

      // 5) 主动推送默认规则验证（10:00 开工 / 14:30 计划追踪 / 18:30 收工）+ CRUD + QR SVG 验证
      const jobs = (await reqJson(apiBase, '/api/proactive/jobs', { headers: authHdr })).json;
      assert(jobs.some(j => j.run_time === '10:00' && j.job_type === 'kickoff'), '缺少 10:00 开工规则');
      assert(jobs.some(j => j.run_time === '14:30' && j.job_type === 'plan_tracking'), '缺少 14:30 计划追踪规则');
      assert(jobs.some(j => j.run_time === '18:30' && j.job_type === 'wrap'), '缺少 18:30 收工规则');

      const customJob = (await reqJson(apiBase, '/api/proactive/jobs', {
        method: 'POST', headers: authHdr,
        body: { name: '测试自定义追踪', job_type: 'plan_tracking', schedule_type: 'daily', run_time: '16:00', prompt_md: '追踪测试' }
      })).json;
      assert(customJob.id);
      const delJob = await reqJson(apiBase, '/api/proactive/jobs/' + customJob.id, { method: 'DELETE', headers: authHdr });
      assert.strictEqual(delJob.status, 200);

      const { qrToSvg } = require(path.join(REPO, 'lib', 'qrcode'));
      const svg = qrToSvg('https://liteapp.weixin.qq.com/q/7GiQu1?qrcode=test123&bot_type=3', 220);
      assert(svg.startsWith('<svg') && svg.includes('viewBox'), 'QR SVG 格式异常');
    });

    // ==================== 前端 JSDOM 交互回归测试 ====================

    await test('前端 JSDOM: P0-02(subtask路由+父ID) / P0-06(不双发+client_msg_id) / P1-06(单撤销按钮全撤) / P2-01..05', async () => {
      const html = fs.readFileSync(H5_HTML, 'utf8');
      const swallowed = [];
      const calls = [];
      let failNextChat = false;
      let chatBodyLast = null;
      let undoBodyLast = null;
      let subPostBody = null;

      const vc = new VirtualConsole();
      const dom = new JSDOM(html, {
        runScripts: 'dangerously',
        pretendToBeVisual: true,
        url: 'http://localhost/workboard/',
        virtualConsole: vc,
        beforeParse(window) {
          const origCatch = window.Promise.prototype.catch;
          window.Promise.prototype.catch = function(onRejected) {
            return origCatch.call(this, function(err) {
              if (err && /ReferenceError|TypeError|SyntaxError/.test(String(err.name || err))) {
                swallowed.push(String(err));
              }
              return typeof onRejected === 'function' ? onRejected(err) : undefined;
            });
          };
          window.localStorage.setItem('wb_token', 'tok-123');
          window.alert = () => {};
          window.confirm = () => true;
          window.scrollTo = () => {};
          window.fetch = function(url, opts) {
            opts = opts || {};
            const u = String(url);
            const method = opts.method || 'GET';
            calls.push({ url: u, method, body: opts.body });
            if (u.includes('/api/agent/chat')) {
              chatBodyLast = JSON.parse(opts.body || '{}');
              if (failNextChat) {
                failNextChat = false;
                return Promise.reject(new Error('Failed to fetch'));
              }
              return Promise.resolve({
                ok: true, status: 200,
                json: () => Promise.resolve({
                  ok: true, intent: 'record', reply: 'A'.repeat(1200),
                  data: { created: [{ record_id: 'r1' }, { record_id: 'r2' }] },
                  audit_ids: [101, 102], undoable: true
                })
              });
            }
            if (u.includes('/api/agent/undo')) {
              undoBodyLast = JSON.parse(opts.body || '{}');
              return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, undone: 2 }) });
            }
            if (u.includes('/api/prompts/reset')) {
              return Promise.resolve({
                ok: false, status: 400,
                json: () => Promise.resolve({ detail: '自定义精准报错文案' })
              });
            }
            if (u.includes('/api/prompts')) {
              return Promise.resolve({
                ok: true, status: 200,
                json: () => Promise.resolve({ system: { content: '系统词', custom: true, updated_at: '2026-12-08T10:00:00Z' } })
              });
            }
            if (u.includes('/v1/subtask') && method === 'POST') {
              subPostBody = JSON.parse(opts.body || '{}');
              return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ record_id: 'sub-new-1' }) });
            }
            if (u.includes('/v1/task') && method === 'POST') {
              return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ record_id: 'parent-rec-999' }) });
            }
            if (u.includes('/v1/stats')) {
              return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ task: 1 }) });
            }
            if (u.includes('/meta/tables')) {
              return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ task: { properties: [] }, milestone: { properties: [] }, time: { properties: [] }, inbox: { properties: [] }, subtask: { properties: [] } }) });
            }
            if (u.includes('/v1/task?')) {
              return Promise.resolve({
                ok: true, status: 200,
                json: () => Promise.resolve({
                  items: [{ record_id: 'nodate1', _id: 'nodate1', '任务名称': '无日期任务', '状态': '待办' }],
                  total: 1, page: 1, size: 200, has_more: false
                })
              });
            }
            return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ items: [], total: 0, page: 1, size: 200, has_more: false }) });
          };
        }
      });

      await new Promise(r => setTimeout(r, 400));
      const d = dom.window.document;

      // P2-01: 无吞没异常
      assert.strictEqual(swallowed.length, 0, '存在被吞没的运行时异常: ' + swallowed.join('; '));
      // P0-02: subtask 正确路由
      assert.strictEqual(calls.filter(c => c.url.includes('/v1/subtask?')).length, 1);
      assert.strictEqual(calls.filter(c => c.url.includes('/v1/log?')).length, 1);
      // P2-02: wbBoot 走 /v1/stats
      assert(calls.some(c => c.url.includes('/v1/stats')));

      // P2-03: 日历周视图隐藏月视图且标题到周日
      d.querySelector('#calModeSwitch [data-cal-mode="week"]').click();
      assert.strictEqual(d.getElementById('calWrap').style.display, 'none');
      assert.strictEqual(d.getElementById('calWeekView').style.display, '');
      const calTitle = d.getElementById('calTitle').textContent;
      assert(!/第07日–11日/.test(calTitle), '周视图标题仍截断到周五: ' + calTitle);

      // P3-01: 历史页无日期任务不显示 星期undefined
      assert(!d.getElementById('historyTimeline').textContent.includes('星期undefined'), '历史页渲染了 星期undefined');

      // P2-04: IME Enter 不误发
      const inp = d.getElementById('agentInput');
      inp.value = 'P0 2026年规划评审';
      const imeEv = new dom.window.KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true });
      inp.dispatchEvent(imeEv);
      assert.strictEqual(calls.filter(c => c.url.includes('/api/agent/chat')).length, 0, 'IME 组词回车误触发发送');

      // P0-06: Failed to fetch 时不盲目自动重发（chatCalls 仅增加 1 次）
      failNextChat = true;
      d.getElementById('agentForm').dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
      await new Promise(r => setTimeout(r, 150));
      assert.strictEqual(calls.filter(c => c.url.includes('/api/agent/chat')).length, 1, 'agentSend 仍盲目自动重发');
      assert(chatBodyLast && typeof chatBodyLast.client_msg_id === 'string' && chatBodyLast.client_msg_id.length >= 8, '缺少 client_msg_id');
      // 无损原文渲染：用户输入原样完整展示，不转化、不删词、不误判 2026 为时间
      const userCardText = d.querySelector('.user-struct-card').textContent;
      assert.strictEqual(userCardText, 'P0 2026年规划评审', '用户气泡未原样保留输入: ' + userCardText);
      assert(!userCardText.includes('时间 2026'), '年份 2026 被误判为时间: ' + userCardText);
      assert.strictEqual(d.querySelectorAll('.user-struct-card .usc-field').length, 0, '不应擅自附加猜测字段标签');

      // 正常发送（超 100 字多时段多行输入）：验证 100% 原样完整展示不截断、不重复 history、单撤销按钮、撤销传 audit_ids 数组
      const longUserMsg = '1200-1330 休息\n1330-1600 三件事并行：调试轻舟的项目、提示词lab的方案、梳理对定级漂移问题的解决放哪，还要保留结尾完整标记END_LOSSLESS_CHECK';
      inp.value = longUserMsg;
      const prevTaskLoads = calls.filter(c => c.url.includes('/v1/task?')).length;
      d.getElementById('agentForm').dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
      await new Promise(r => setTimeout(r, 200));
      const meCards = d.querySelectorAll('.agent-bubble.me .user-struct-card');
      const lastMeCard = meCards[meCards.length - 1];
      assert.strictEqual(lastMeCard.textContent, longUserMsg, '长多时段输入被截断或改写: ' + lastMeCard.textContent);
      assert(chatBodyLast.history.every(h => h.text !== longUserMsg), '发送时 history 重复包含了当前消息');
      const savedHist = JSON.parse(dom.window.localStorage.getItem('wb_agent_history_v1') || '[]');
      const lastAiHist = savedHist[savedHist.length - 1];
      assert(lastAiHist.text.length === 1200, '历史回复仍被 400 字截断: ' + lastAiHist.text.length);
      assert(calls.filter(c => c.url.includes('/v1/task?')).length > prevTaskLoads, 'Agent 写入后未 reloadAndRefresh');

      // P1-06: 仅 1 个撤销按钮，点击传 audit_ids 数组
      const aiBubbles = d.querySelectorAll('.agent-bubble.ai');
      const lastBubble = aiBubbles[aiBubbles.length - 1];
      const undoBtns = lastBubble.querySelectorAll('button.tt-undo, button.undo');
      assert.strictEqual(undoBtns.length, 1, '撤销按钮数量不为 1: ' + undoBtns.length);
      undoBtns[0].click();
      await new Promise(r => setTimeout(r, 150));
      assert.deepStrictEqual(undoBodyLast, { audit_ids: [101, 102] });

      // P2-05: Agent 管理页对 system 隐藏 pmResetCur
      d.querySelector('[data-view="agentadmin"]').click();
      await new Promise(r => setTimeout(r, 150));
      assert.strictEqual(d.getElementById('pmResetCur').style.display, 'none', 'system 的恢复默认按钮未隐藏');

      // P0-02(前端): 表单级联创建读取 created.record_id 作为父任务ID
      d.getElementById('fTaskName').value = '含子项的父任务';
      const subInput = d.querySelector('#fSubRows .sub-row input[type="text"]');
      subInput.value = '第一个子项';
      d.getElementById('formTask').dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
      await new Promise(r => setTimeout(r, 200));
      assert(subPostBody && subPostBody['父任务ID'] === 'parent-rec-999', '表单级联创建丢了父任务ID: ' + JSON.stringify(subPostBody));

      dom.window.close();
    });

    await test('前端 JSDOM (P2-02): 无 Token 时弹出登录框且不启动后台轮询报错', async () => {
      const html = fs.readFileSync(H5_HTML, 'utf8');
      const calls = [];
      const dom = new JSDOM(html, {
        runScripts: 'dangerously',
        pretendToBeVisual: true,
        url: 'http://localhost/workboard/',
        beforeParse(window) {
          window.fetch = function(url) {
            calls.push(String(url));
            return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({}) });
          };
        }
      });
      await new Promise(r => setTimeout(r, 400));
      assert(!!dom.window.document.getElementById('wbLogin'), '无 Token 时未显示登录浮层');
      assert.strictEqual(calls.length, 0, '无 Token 时不应发任何 API 请求，实际: ' + calls.join(','));
      dom.window.close();
    });

  } finally {
    if (mainSrv) { try { mainSrv.kill('SIGTERM'); } catch (_) {} }
    if (rlSrv) { try { rlSrv.kill('SIGTERM'); } catch (_) {} }
    if (mockAi) { try { mockAi.server.close(); } catch (_) {} }
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
  }

  const passed = results.filter(r => r.ok).length;
  console.log(`\n=== 回归测试汇总: ${passed}/${results.length} PASS ===`);
  process.exit(passed === results.length ? 0 : 1);
}

main().catch(e => {
  console.error(e);
  process.exit(1);
});
