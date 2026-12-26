#!/usr/bin/env node
/* 潮汐 WorkBoard v2 后端 —— Node 22 单一写入管道 + 统一 Native Tool-Use Agent（零 npm 依赖） */
'use strict';
const http = require('http');
const crypto = require('crypto');
const dns = require('dns');
const net = require('net');
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const {
  SCHEMA_VERSION, TABLES, LABELS, META_COLS, SCHEMA_DEFS, DEFAULT_CATEGORIES,
  initSchemaV2, computeDataHealth
} = require('./lib/schema_v2');
const {
  FIELD_ALIAS, DATE_FIELDS, MAIN_FIELD_BY_TABLE,
  parseDateFact, normClock, calcDurationFromRange, normDuration, normPriorityStrict,
  createWritePipeline
} = require('./lib/pipeline');
const {
  DEFAULT_SYSTEM_PROMPT, DEFAULT_INTENT_ROUTER_SKILL, DEFAULT_KEYWORD_MATCH_SKILL,
  lintPromptsAndSkills
} = require('./lib/prompts_v2');
const { createMcpHandler } = require('./lib/mcp');
const { createWechatProactiveManager } = require('./lib/wechat_proactive');

const ROOT = __dirname;
const DB_PATH = process.env.WB_DB_PATH || path.join(ROOT, 'data', 'workboard.db');
const JWT_SECRET = process.env.WB_JWT_SECRET || 'dev-only-change-me';
const ADMIN_PASSWORD = process.env.WB_ADMIN_PASSWORD || 'workboard';
const ADMIN_HASH = process.env.WB_ADMIN_PASSWORD_HASH || '';
const JWT_TTL_H = parseInt(process.env.WB_JWT_TTL_HOURS || '168', 10);
const RATE_LIMIT = parseInt(process.env.WB_RATE_LIMIT || '300', 10);
const LOGIN_RATE_LIMIT = process.env.WB_LOGIN_RATE_LIMIT
  ? parseInt(process.env.WB_LOGIN_RATE_LIMIT, 10)
  : Math.min(10, RATE_LIMIT);
const PORT = parseInt(process.env.WB_PORT || '8100', 10);
const HOST = process.env.WB_HOST || '127.0.0.1';
const APP_TZ = process.env.WB_TZ || process.env.TZ || 'Asia/Shanghai';

fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
const db = new DatabaseSync(DB_PATH);
initSchemaV2(db);

function now() { return new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'); }
function q(n) { return '"' + String(n).replace(/"/g, '""') + '"'; }
function cols(table) {
  return db.prepare(`PRAGMA table_info(${q(table)})`).all().map(r => r.name);
}
function sha(s) { return crypto.createHash('sha256').update(s).digest('hex'); }
function safeEqual(a, b) {
  const ba = Buffer.from(String(a || '')), bb = Buffer.from(String(b || ''));
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}
function safeDecode(s) {
  try { return decodeURIComponent(String(s || '')); } catch (_) { return null; }
}

// ---------- 本地时区日期工具（默认 Asia/Shanghai） ----------
function tzParts(date) {
  const d = date instanceof Date ? date : new Date(date || Date.now());
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: APP_TZ,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
    hour12: false
  });
  const m = {};
  fmt.formatToParts(d).forEach(p => { if (p.type !== 'literal') m[p.type] = p.value; });
  if (m.hour === '24') m.hour = '00';
  return m;
}
function localDateStr(date) { const p = tzParts(date); return `${p.year}-${p.month}-${p.day}`; }
function localTimeHM(date) { const p = tzParts(date); return `${p.hour}:${p.minute}`; }
function addDaysStr(ymd, deltaDays) {
  const [y, m, d] = String(ymd).slice(0, 10).split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + deltaDays)).toISOString().slice(0, 10);
}
function diffDaysStr(aYmd, bYmd) {
  const [ya, ma, da] = String(aYmd).slice(0, 10).split('-').map(Number);
  const [yb, mb, db2] = String(bYmd).slice(0, 10).split('-').map(Number);
  return Math.round((Date.UTC(ya, ma - 1, da) - Date.UTC(yb, mb - 1, db2)) / 86400000);
}
function weekdayStr(ymd) {
  const [y, m, d] = String(ymd).slice(0, 10).split('-').map(Number);
  return ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
}
function dateToday() { return localDateStr(new Date()); }
function d10(v) { return String(v == null ? '' : v).slice(0, 10); }
function normalizeTableName(raw) {
  const s = String(raw || '').trim();
  const low = s.toLowerCase();
  const map = {
    task: 'task', tasks: 'task', '任务': 'task', '任务表': 'task',
    subtask: 'subtask', subtasks: 'subtask', '子任务': 'subtask', '子任务表': 'subtask',
    time: 'time', times: 'time', '时间': 'time', '时间表': 'time', '时间记录': 'time',
    inbox: 'inbox', inboxes: 'inbox', '收集': 'inbox', '收集箱': 'inbox',
    review: 'review', reviews: 'review', '复盘': 'review', '复盘表': 'review',
    week: 'week', weeks: 'week', '周计划': 'week', '周计划表': 'week',
    milestone: 'milestone', milestones: 'milestone', '阶段': 'milestone', '阶段表': 'milestone'
  };
  return map[low] || map[s] || low;
}

const pipeline = createWritePipeline({ db, now, dateToday, localTimeHM });

// ---------- JWT & Auth ----------
function b64url(buf) { return Buffer.from(buf).toString('base64url'); }
function signJWT() {
  const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = b64url(JSON.stringify({
    sub: 'admin',
    exp: Math.floor(Date.now() / 1000) + JWT_TTL_H * 3600,
    iat: Math.floor(Date.now() / 1000)
  }));
  const sig = b64url(crypto.createHmac('sha256', JWT_SECRET).update(header + '.' + payload).digest());
  return header + '.' + payload + '.' + sig;
}
function verifyJWT(token) {
  try {
    const [h, p, s] = token.split('.');
    if (!h || !p || !s) return false;
    const expect = b64url(crypto.createHmac('sha256', JWT_SECRET).update(h + '.' + p).digest());
    if (!safeEqual(s, expect)) return false;
    const payload = JSON.parse(Buffer.from(p, 'base64url').toString());
    return payload.sub === 'admin' && payload.exp > Date.now() / 1000;
  } catch (_) { return false; }
}
function checkPwd(pwd) {
  if (ADMIN_HASH) {
    const [salt, hex] = ADMIN_HASH.replace(/^pbkdf2\$/, '').split('$');
    const calc = crypto.pbkdf2Sync(pwd, Buffer.from(salt, 'hex'), 200000, 32, 'sha256').toString('hex');
    return safeEqual(calc, hex);
  }
  return safeEqual(pwd, ADMIN_PASSWORD);
}
function auth(req) {
  const m = (req.headers.authorization || '').match(/^Bearer\s+(.+)$/i);
  return m && verifyJWT(m[1]);
}
function apiKeyScope(req) {
  const k = req.headers['x-api-key'];
  if (!k) return null;
  const row = db.prepare('SELECT scope,revoked FROM api_key WHERE key_hash=?').get(sha(k));
  return row && !row.revoked ? row.scope : null;
}

// ---------- 响应与请求工具 ----------
function json(res, code, data) {
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-API-Key',
    'Access-Control-Allow-Methods': 'GET,POST,PATCH,DELETE,OPTIONS'
  });
  res.end(JSON.stringify(data));
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let buf = '', tooLarge = false;
    req.on('data', c => {
      buf += c;
      if (buf.length > 5e6 && !tooLarge) {
        tooLarge = true;
        const err = new Error('请求体过大'); err.statusCode = 413;
        req.destroy(); reject(err);
      }
    });
    req.on('end', () => {
      if (tooLarge) return;
      try { resolve(buf ? JSON.parse(buf) : {}); }
      catch (_) { const err = new Error('请求体 JSON 格式错误'); err.statusCode = 400; reject(err); }
    });
    req.on('error', e => { if (!tooLarge) reject(e); });
  });
}
function audit(actor, action, table, rid, detail) {
  return pipeline.insertAuditAndUndo(actor, action, table, rid, detail || '', null);
}
function toolAudit(action, detail, undoSnapshot) {
  return pipeline.insertAuditAndUndo('agent-tool', action, 'agent_tool', '', detail || {}, undoSnapshot || null);
}
function clampPagination(rawPage, rawSize) {
  const p = parseInt(rawPage, 10), s = parseInt(rawSize, 10);
  return {
    page: Number.isFinite(p) && p >= 1 ? p : 1,
    size: Number.isFinite(s) ? Math.min(500, Math.max(1, s)) : 200
  };
}

// ---------- 持久化幂等层（重启不双写，覆盖网页/微信/MCP） ----------
const IDEM_TTL_MS = 24 * 60 * 60 * 1000;
const inFlightIdem = new Map();

async function withIdempotency(idemKey, channel, fn) {
  const key = String(idemKey || '').trim().slice(0, 160);
  if (!key) return await fn();

  // 1) 查内存进行中请求
  if (inFlightIdem.has(key)) {
    return await inFlightIdem.get(key);
  }
  // 2) 查 SQLite 已完成缓存
  try {
    const row = db.prepare('SELECT code, response_json, created_at FROM idempotency_keys WHERE idem_key=?').get(key);
    if (row && (Date.now() - row.created_at < IDEM_TTL_MS)) {
      return { code: row.code, body: JSON.parse(row.response_json), idempotent_replay: true };
    }
  } catch (_) {}

  let resolveFn, rejectFn;
  const promise = new Promise((r, j) => { resolveFn = r; rejectFn = j; });
  inFlightIdem.set(key, promise);
  try {
    const out = await fn();
    try {
      db.prepare('INSERT OR REPLACE INTO idempotency_keys (idem_key, channel, status, code, response_json, created_at) VALUES (?,?,?,?,?,?)')
        .run(key, channel || 'web', 'done', out.code || 200, JSON.stringify(out.body), Date.now());
      // 顺手清理超过 24h 的旧键
      db.prepare('DELETE FROM idempotency_keys WHERE created_at < ?').run(Date.now() - IDEM_TTL_MS);
    } catch (_) {}
    inFlightIdem.delete(key);
    resolveFn(out);
    return out;
  } catch (e) {
    inFlightIdem.delete(key);
    rejectFn(e);
    throw e;
  }
}

// ---------- 查询 CRUD ----------
function listRecords(table, opt = {}) {
  const c = cols(table);
  const where = [], params = [];
  Object.entries(opt.filters || {}).forEach(([k, v]) => {
    if (!c.includes(k)) return;
    if (v && typeof v === 'object' && v.op) {
      if (v.op === 'date_eq') { where.push(`substr(${q(k)},1,10) = ?`); params.push(String(v.value || '').slice(0, 10)); return; }
      if (v.op === 'date_gte') { where.push(`substr(${q(k)},1,10) >= ?`); params.push(String(v.value || '').slice(0, 10)); return; }
      if (v.op === 'date_lte') { where.push(`substr(${q(k)},1,10) <= ?`); params.push(String(v.value || '').slice(0, 10)); return; }
      if (v.op === 'ne_or_null') { where.push(`(${q(k)} IS NULL OR ${q(k)} != ?)`); params.push(v.value); return; }
      const ops = { eq: '=', ne: '!=', gt: '>', lt: '<', gte: '>=', lte: '<=', contains: 'LIKE' };
      if (!ops[v.op]) return;
      where.push(`${q(k)} ${ops[v.op]} ?`);
      params.push(v.op === 'contains' ? `%${v.value}%` : v.value);
    } else {
      where.push(`${q(k)} = ?`);
      params.push(v);
    }
  });
  if (opt.keyword && String(opt.keyword).trim()) {
    const kws = String(opt.keyword).trim().split(/\s+/).filter(Boolean);
    const textCols = c.filter(x => !META_COLS.has(x) && /名称|内容|事项|备注|完成|困难|计划|目标|总结|结果|标签|负责人|说明|分类/.test(x));
    if (kws.length && textCols.length) {
      kws.forEach(term => {
        where.push('(' + textCols.map(col => `${q(col)} LIKE ?`).join(' OR ') + ')');
        textCols.forEach(() => params.push('%' + term + '%'));
      });
    }
  }
  const wsql = where.length ? ' WHERE ' + where.join(' AND ') : '';
  let orderSql = '';
  if (opt.sort && c.includes(opt.sort)) {
    const dir = String(opt.order || 'desc').trim().toLowerCase() === 'asc' ? 'ASC' : 'DESC';
    orderSql = ` ORDER BY ${q(opt.sort)} ${dir}`;
  } else if (opt.defaultLatest) {
    orderSql = ' ORDER BY rowid DESC';
  }
  const pg = clampPagination(opt.page, opt.size);
  const total = db.prepare(`SELECT count(*) n FROM ${q(table)}${wsql}`).get(...params).n;
  const offset = Math.max(0, (pg.page - 1) * pg.size);
  const rows = db.prepare(`SELECT * FROM ${q(table)}${wsql}${orderSql} LIMIT ? OFFSET ?`).all(...params, pg.size, offset);
  const fields = c.filter(x => !META_COLS.has(x));
  const items = rows.map(r => {
    const o = {};
    fields.forEach(f => { o[f] = r[f]; });
    o.record_id = r.record_id;
    o._id = r.record_id;
    return o;
  });
  return {
    items, total, page: pg.page, size: pg.size,
    has_more: offset + rows.length < total,
    next_page: offset + rows.length < total ? pg.page + 1 : null
  };
}

function metaTables() {
  const out = {};
  TABLES.forEach(t => {
    const fields = SCHEMA_DEFS[t].map(f => {
      const o = { name: f.name, type: f.type };
      if (f.options) o.config = { options: f.options };
      return o;
    });
    out[t] = { label: LABELS[t], properties: fields };
  });
  return out;
}

// ---------- AI 配置、提示词与技能 ----------
function getAIConfig() {
  try {
    const r = db.prepare('SELECT base_url,api_key,model,context_max,updated_at FROM ai_config WHERE id=1').get();
    if (r && (r.base_url || r.api_key || r.model)) {
      return {
        base_url: r.base_url || '', api_key: r.api_key || '',
        model: r.model || 'deepseek-chat', context_max: r.context_max || 300000,
        updated_at: r.updated_at || '', source: 'database'
      };
    }
  } catch (_) {}
  return {
    base_url: process.env.WB_AI_BASE_URL || '',
    api_key: process.env.WB_AI_API_KEY || '',
    model: process.env.WB_AI_MODEL || 'deepseek-chat',
    context_max: parseInt(process.env.WB_AI_CONTEXT_MAX || '300000', 10),
    updated_at: '', source: 'env'
  };
}
function maskKey(k) {
  if (!k) return '';
  if (k.length <= 10) return '••••';
  return k.slice(0, 6) + '…' + k.slice(-4);
}
function aiContextMax() { return getAIConfig().context_max; }

const PROMPT_KEYS = ['system'];
function getPrompts() {
  const out = { system: DEFAULT_SYSTEM_PROMPT };
  try {
    const r = db.prepare('SELECT content FROM prompts WHERE key=?').get('system');
    if (r && r.content && r.content.trim()) out.system = r.content;
  } catch (_) {}
  return out;
}
function loadAllActiveSkills() {
  try {
    return db.prepare("SELECT id,name,description,content,status FROM skills WHERE status='active' ORDER BY name").all();
  } catch (_) { return []; }
}
function isValidSkillName(name) {
  return /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) && name.length >= 3 && name.length <= 64;
}

// SSRF 防护
function isPrivateOrReservedIp(ip) {
  const s = String(ip || '').trim().toLowerCase();
  if (!s) return true;
  if (s === '::1' || s === '::' || s.startsWith('fc') || s.startsWith('fd') || s.startsWith('fe8') || s.startsWith('fe9') || s.startsWith('fea') || s.startsWith('feb')) return true;
  const v4 = s.startsWith('::ffff:') ? s.slice(7) : s;
  if (net.isIP(v4) !== 4) return false;
  const p = v4.split('.').map(Number);
  if (p[0] === 10 || p[0] === 127 || p[0] === 0) return true;
  if (p[0] === 169 && p[1] === 254) return true;
  if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return true;
  if (p[0] === 192 && p[1] === 168) return true;
  if (p[0] === 100 && p[1] >= 64 && p[1] <= 127) return true;
  return false;
}
function isAllowlistedAiUrl(u) {
  const raw = String(process.env.WB_AI_ALLOW_HOSTS || '').trim();
  if (!raw) return false;
  const allow = raw.split(',').map(x => x.trim().toLowerCase()).filter(Boolean);
  return allow.includes(u.hostname.toLowerCase()) || allow.includes(u.host.toLowerCase());
}
async function validateExternalAiUrl(rawUrl) {
  let u;
  try { u = new URL(String(rawUrl || '').trim()); } catch (_) { return { ok: false, error: '接口地址格式非法' }; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return { ok: false, error: '仅支持 http/https 协议' };
  const host = u.hostname.toLowerCase();
  if (isAllowlistedAiUrl(u)) return { ok: true, url: u.toString().replace(/\/+$/, '') };
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) return { ok: false, error: '禁止访问本机或内网域名' };
  if (net.isIP(host)) {
    if (isPrivateOrReservedIp(host)) return { ok: false, error: '禁止访问内网或保留地址' };
    return { ok: true, url: u.toString().replace(/\/+$/, '') };
  }
  try {
    const addrs = await dns.promises.lookup(host, { all: true });
    if (!addrs.length || addrs.some(a => isPrivateOrReservedIp(a.address))) return { ok: false, error: '目标域名解析到内网地址，已拒绝' };
  } catch (_) { return { ok: false, error: '目标域名解析失败' }; }
  return { ok: true, url: u.toString().replace(/\/+$/, '') };
}

// ---------- 确定性事实计算（开工/收工/进度追踪/历史检索） ----------
const PRI_RANK = { P0: 0, P1: 1, P2: 2 };
function nowContext() {
  const p = tzParts(new Date());
  const ymd = `${p.year}-${p.month}-${p.day}`;
  return `【当前对话时间】${ymd} ${p.hour}:${p.minute} ${weekdayStr(ymd)}（昨天=${addDaysStr(ymd, -1)}，明天=${addDaysStr(ymd, 1)}）。不要臆造日期，年份用当前年份。`;
}

function resolveTimeMinutes(r) {
  if (r['时长'] !== null && r['时长'] !== undefined && r['时长'] !== '') {
    const parsed = normDuration(r['时长']);
    if (parsed !== null && !isNaN(parsed)) return parsed;
  }
  const calc = calcDurationFromRange(r['开始时间'], r['结束时间']);
  return calc !== null ? calc : 0;
}

function kickoffScore(t, today) {
  const pri = (t['优先级'] || '').trim();
  const base = { P0: 100, P1: 60, P2: 30 }[pri] ?? 10;
  let s = base;
  const due = d10(t['到期日']), plan = d10(t['计划日']);
  if (due && /^\d{4}-\d{2}-\d{2}$/.test(due) && due < today) {
    s += Math.min(diffDaysStr(today, due) * 4, 60);
  } else if (due === today) {
    s += 50;
  } else if (plan && /^\d{4}-\d{2}-\d{2}$/.test(plan) && plan < today) {
    s += Math.min(diffDaysStr(today, plan) * 2, 30);
  } else if (plan === today) {
    s += due ? 40 : 50;
  }
  if ((t['状态'] || '').trim() === '进行中') s += 20;
  return s;
}

function kickoffLine(t, today, subStats) {
  const due = d10(t['到期日']), plan = d10(t['计划日']);
  let od = '', odType = '';
  if (due && /^\d{4}-\d{2}-\d{2}$/.test(due) && due < today) {
    od = '到期逾期' + diffDaysStr(today, due) + '天'; odType = '到期逾期';
  } else if (plan && /^\d{4}-\d{2}-\d{2}$/.test(plan) && plan < today) {
    od = '顺延' + diffDaysStr(today, plan) + '天'; odType = '顺延未完';
  }
  const st = subStats && subStats[t.record_id];
  return {
    record_id: t.record_id,
    任务: (t['任务名称'] || '').trim(),
    优先级: (t['优先级'] || '').trim() || '未设',
    状态: (t['状态'] || '').trim() || '待办',
    计划日: plan, 到期日: due,
    开始时间: t['开始时间'] || '', 结束时间: t['结束时间'] || '',
    事项类型: (t['事项类型'] || '').trim(),
    负责人: (t['负责人'] || '').trim() || '未填',
    子任务进度: st ? `${st.done}/${st.total}` : '',
    逾期: od, 逾期类型: odType,
    分数: kickoffScore(t, today)
  };
}

function getSubtaskStatsMap() {
  const map = {};
  try {
    const rows = db.prepare('SELECT "父任务ID", "状态" FROM "subtask"').all();
    rows.forEach(r => {
      const pid = r['父任务ID'];
      if (!pid) return;
      if (!map[pid]) map[pid] = { total: 0, done: 0 };
      map[pid].total++;
      if (r['状态'] === '已完成') map[pid].done++;
    });
  } catch (_) {}
  return map;
}

function computeKickoff() {
  const today = dateToday();
  const horizonEnd = addDaysStr(today, 14);
  const all = db.prepare('SELECT * FROM "task"').all();
  const open = all.filter(t => (t['状态'] || '').trim() !== '已完成');
  const subStats = getSubtaskStatsMap();
  const dueOverdue = [], planDelayed = [], todayList = [], soon = [], unsched = [];

  open.forEach(t => {
    const due = d10(t['到期日']), plan = d10(t['计划日']);
    if (due && /^\d{4}-\d{2}-\d{2}$/.test(due) && due < today) dueOverdue.push(t);
    else if (plan && /^\d{4}-\d{2}-\d{2}$/.test(plan) && plan < today) planDelayed.push(t);
    else if (due === today || plan === today) todayList.push(t);
    else if ((plan && plan > today && plan <= horizonEnd) || (due && due > today && due <= horizonEnd)) soon.push(t);
    else if (!plan && !due) unsched.push(t);
  });

  const priRank = t => PRI_RANK[(t['优先级'] || '').trim()] ?? 9;
  const key = (a, b) => (kickoffScore(b, today) - kickoffScore(a, today)) || (priRank(a) - priRank(b)) || String(a['任务名称'] || '').localeCompare(String(b['任务名称'] || ''));
  dueOverdue.sort(key); planDelayed.sort(key); todayList.sort(key);
  soon.sort((a, b) => (d10(a['计划日']) || d10(a['到期日'])).localeCompare(d10(b['计划日']) || d10(b['到期日'])) || (priRank(a) - priRank(b)));

  const cand = dueOverdue.concat(todayList).sort(key).slice(0, 3);
  const reason = t => {
    const due = d10(t['到期日']);
    if ((t['优先级'] || '').trim() === 'P0') return 'P0';
    if (due && due < today) return '到期逾期';
    return due === today ? '今日到期' : '今日计划';
  };

  return {
    日期: today, 星期: weekdayStr(today),
    总表: {
      任务总数: all.length, 未完成: open.length, 历史累计已完成: all.length - open.length,
      逾期未完成: dueOverdue.length, 顺延未完: planDelayed.length,
      今日到期未完成: todayList.length, 近期未完成: soon.length,
      无日期待办: unsched.length, 近期窗口: '至 ' + horizonEnd,
      待办总压力: dueOverdue.length + planDelayed.length + todayList.length + soon.length
    },
    延期事项: dueOverdue.map(t => kickoffLine(t, today, subStats)),
    顺延事项: planDelayed.map(t => kickoffLine(t, today, subStats)),
    今日事项: todayList.map(t => kickoffLine(t, today, subStats)),
    近期事项: soon.map(t => kickoffLine(t, today, subStats)),
    无日期待办: unsched.map(t => kickoffLine(t, today, subStats)),
    最关键3件: cand.map(t => Object.assign(kickoffLine(t, today, subStats), { 入选理由: reason(t) })),
    依据: 'P0=100 / P1=60 / P2=30（未设=10），到期逾期每天+4（上限60），今日到期+50，顺延未完每天+2（上限30），进行中+20；候选=到期逾期+今日事项。'
  };
}

function computeTop3() {
  const k = computeKickoff();
  return {
    关键3件: k.最关键3件,
    未完成总数: k.总表.未完成,
    逾期数: k.总表.逾期未完成,
    顺延未完数: k.总表.顺延未完
  };
}

function computeReview() {
  const today = dateToday();
  const allTasks = db.prepare('SELECT * FROM "task"').all();
  const times = db.prepare('SELECT * FROM "time" WHERE substr("日期",1,10)=?').all(today);

  // 统一口径：今日计划 = 计划日 === today（或无计划日但到期日 === today）
  const planned = allTasks.filter(r => {
    const p = d10(r['计划日']), d = d10(r['到期日']);
    return p === today || (!p && d === today);
  });
  const plannedDone = planned.filter(r => r['状态'] === '已完成').length;
  const plannedOpen = planned.length - plannedDone;

  const norm = s => String(s || '').replace(/[，。！？、：:「」\s]/g, '').toLowerCase();
  const timeByTaskId = {};
  const timeByName = {};
  let totalMin = 0;

  times.forEach(r => {
    const m = resolveTimeMinutes(r);
    totalMin += m;
    const tid = r['任务ID'];
    if (tid) {
      timeByTaskId[tid] = (timeByTaskId[tid] || 0) + m;
    }
    const n = norm(r['事项']);
    if (!timeByName[n]) timeByName[n] = { 名称: r['事项'] || '', 分钟: 0, 条数: 0, 起止: [], 任务ID: tid || null };
    timeByName[n].分钟 += m;
    timeByName[n].条数++;
    if (r['开始时间'] || r['结束时间']) {
      timeByName[n].起止.push((r['开始时间'] || '') + (r['结束时间'] ? '–' + r['结束时间'] : ''));
    }
  });

  // 优先按任务ID外键精确对账，未关联任务ID时再回退名称匹配
  const reconcile = planned.map(t => {
    let mins = timeByTaskId[t.record_id] || 0;
    let hasRecord = t.record_id in timeByTaskId;
    if (!hasRecord) {
      const baseName = norm(t['任务名称'] || '');
      const hits = Object.values(timeByName).filter(v => {
        if (v.任务ID && v.任务ID !== t.record_id) return false;
        const s = norm(v.名称);
        if (!s || !baseName) return false;
        if (s === baseName) return true;
        return Math.min(s.length, baseName.length) >= 3 && (baseName.includes(s) || s.includes(baseName));
      });
      if (hits.length) {
        mins = hits.reduce((a, b) => a + b.分钟, 0);
        hasRecord = true;
      }
    }
    const st = t['状态'] || '待办';
    return {
      record_id: t.record_id,
      任务: t['任务名称'] || '',
      优先级: t['优先级'] || '未设',
      状态: st,
      已完成: st === '已完成',
      投入分钟: Math.round(mins),
      有记录: hasRecord
    };
  });

  const matched = reconcile.filter(x => x.有记录).length;
  return {
    今日计划数: planned.length,
    今日计划已完成: plannedDone,
    今日计划未完成: plannedOpen,
    对账: reconcile,
    已投入计划项: matched,
    未匹配计划项: planned.length - matched,
    时间记录: Object.values(timeByName).map(x => Object.assign({}, x, { 分钟: Math.round(x.分钟) })).sort((a, b) => b.分钟 - a.分钟),
    时间记录数: times.length,
    总时长分钟: Math.round(totalMin),
    一句话: `今日计划 ${planned.length} 项（已完成 ${plannedDone} 项、未完成 ${plannedOpen} 项），其中 ${matched} 项有时间投入；记录 ${times.length} 段、共 ${Math.round(totalMin)} 分钟。`
  };
}

function computePlanTracking() {
  const today = dateToday();
  const rv = computeReview();
  const k = computeKickoff();
  const doneList = rv.对账.filter(x => x.已完成);
  const inProgressOrLogged = rv.对账.filter(x => !x.已完成 && (x.有记录 || x.状态 === '进行中'));
  const loggedNotDone = rv.对账.filter(x => !x.已完成 && x.有记录);
  const notStarted = rv.对账.filter(x => !x.已完成 && !x.有记录 && x.状态 !== '进行中')
    .sort((a, b) => (PRI_RANK[a.优先级] ?? 9) - (PRI_RANK[b.优先级] ?? 9));
  const rate = rv.今日计划数 ? Math.round((rv.今日计划已完成 / rv.今日计划数) * 100) : 0;
  return {
    日期: today, 星期: weekdayStr(today),
    今日计划总数: rv.今日计划数, 已完成数: rv.今日计划已完成, 完成率百分比: rate,
    进行中或已投入数: inProgressOrLogged.length,
    已投入未标完成数: loggedNotDone.length,
    尚未启动数: notStarted.length,
    到期逾期未完数: k.总表.逾期未完成,
    今日累计投入分钟: rv.总时长分钟,
    已完成: doneList, 进行中或已投入: inProgressOrLogged,
    已投入未标完成: loggedNotDone, 未启动: notStarted,
    到期逾期: k.延期事项.slice(0, 15),
    摘要: `今日计划 ${rv.今日计划数} 项：已完成 ${rv.今日计划已完成} 项（${rate}%），进行中/有时间投入 ${inProgressOrLogged.length} 项，尚未启动 ${notStarted.length} 项；今日已记录时间 ${rv.总时长分钟} 分钟；到期逾期未完 ${k.总表.逾期未完成} 项。`
  };
}

// 跨表历史检索
function parseHistoryQuery(question) {
  const s = String(question || '').trim();
  const today = dateToday();
  let start = '', end = '';
  let m = s.match(/(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})/);
  if (m) {
    start = end = `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  } else if (/今天|今日/.test(s)) {
    start = end = today;
  } else if (/昨天|昨日/.test(s)) {
    start = end = addDaysStr(today, -1);
  } else if (/前天/.test(s)) {
    start = end = addDaysStr(today, -2);
  } else if (/本周|这周/.test(s)) {
    const [y, mo, d] = today.split('-').map(Number);
    const dow = new Date(Date.UTC(y, mo - 1, d)).getUTCDay() || 7;
    start = addDaysStr(today, -(dow - 1));
    end = addDaysStr(start, 6);
  } else if (/上周/.test(s)) {
    const [y, mo, d] = today.split('-').map(Number);
    const dow = new Date(Date.UTC(y, mo - 1, d)).getUTCDay() || 7;
    start = addDaysStr(today, -(dow - 1) - 7);
    end = addDaysStr(start, 6);
  }
  const stopRe = /(帮我|请|查一下|查询|看看|最近|历史|记录|有哪些|什么|一下|今天|今日|昨天|昨日|前天|本周|这周|上周|的|了|吗|呢|\d{4}[-/年]\d{1,2}[-/月]\d{1,2}[日号]?)/g;
  const kw = s.replace(stopRe, ' ').replace(/[，。！？、：:]/g, ' ').trim();
  return { start, end, keyword: kw };
}

function historySearch(question) {
  const params = parseHistoryQuery(question);
  const items = [];
  const lines = [];
  const searchSpecs = [
    { table: 'task', dateCol: '计划日', labelCol: '任务名称' },
    { table: 'time', dateCol: '日期', labelCol: '事项' },
    { table: 'inbox', dateCol: '记录日期', labelCol: '内容' },
    { table: 'review', dateCol: '日期', labelCol: '一句话总结' },
    { table: 'week', dateCol: null, labelCol: '本周目标' }
  ];
  for (const sp of searchSpecs) {
    const rows = db.prepare(`SELECT * FROM ${q(sp.table)} ORDER BY rowid DESC LIMIT 200`).all();
    const hit = rows.filter(r => {
      if (params.start && sp.dateCol) {
        const d = d10(r[sp.dateCol] || r['到期日'] || '');
        if (!d || d < params.start || d > params.end) return false;
      }
      if (params.keyword) {
        const hay = Object.values(r).filter(v => typeof v === 'string').join(' ').toLowerCase();
        return params.keyword.split(/\s+/).every(t => hay.includes(t.toLowerCase()));
      }
      return true;
    }).slice(0, 15);
    hit.forEach(r => {
      const label = r[sp.labelCol] || r['周次'] || '';
      const dt = sp.dateCol ? d10(r[sp.dateCol]) : (r['周次'] || '');
      items.push(Object.assign({ table: sp.table, record_id: r.record_id, 名称: label, 日期: dt }, r));
      lines.push(`[${LABELS[sp.table]}] ${dt ? dt + ' ' : ''}${label}${r['状态'] ? ' (' + r['状态'] + ')' : ''}`);
    });
  }
  return { params, found: items.length, text: lines.join('\n'), items };
}

// ---------- OpenAI Native Tool-Use 工具定义 ----------
const OPENAI_AGENT_TOOLS = [
  { type: 'function', function: { name: 'list_records',
    description: '查询业务表记录（默认最新倒序）。支持 filters（task 可传 {"状态":"未完成"}、日期支持 "今天"/"明天"/"周五"/"YYYY-MM-DD"）、keyword 搜索与排序。',
    parameters: { type: 'object', properties: {
      table: { type: 'string', enum: TABLES },
      filters: { type: 'object', additionalProperties: true },
      keyword: { type: 'string' },
      limit: { type: 'integer' },
      sort: { type: 'string' },
      order: { type: 'string', enum: ['desc', 'asc'] }
    }, required: ['table'] } } },
  { type: 'function', function: { name: 'find_task',
    description: '按名称/备注/负责人关键词模糊查找任务（未完成优先），返回完整字段与 record_id。',
    parameters: { type: 'object', properties: { keyword: { type: 'string' } }, required: ['keyword'] } } },
  { type: 'function', function: { name: 'search_history',
    description: '按自然语言问句跨 task/time/inbox/review/week 检索历史记录。',
    parameters: { type: 'object', properties: { question: { type: 'string' } }, required: ['question'] } } },
  { type: 'function', function: { name: 'add_records',
    description: '写入一条或多条业务记录。task: 任务名称/状态(仅允许 待办|进行中|已完成，新建默认待办，切勿填"未完成")/优先级(P0|P1|P2)/计划日/到期日/开始时间/结束时间/事项类型/负责人/备注；subtask: 父任务ID/子项名称/状态(待办|进行中|已完成)/优先级；time: 事项/日期/开始时间/结束时间/时长/分类/任务ID/备注；inbox: 内容/类型(收集|问题|思考)/标签/来源。必须保留用户原话全部细节。',
    parameters: { type: 'object', properties: {
      table: { type: 'string', enum: TABLES },
      items: { type: 'array', items: { type: 'object', additionalProperties: true } }
    }, required: ['table', 'items'] } } },
  { type: 'function', function: { name: 'mark_done',
    description: '将一条或多条任务标记为已完成。已知 record_id/record_ids 时优先直接传 ID；否则传 keyword 模糊匹配（多条命中会返回候选清单让用户确认）。',
    parameters: { type: 'object', properties: {
      record_id: { type: 'string' },
      record_ids: { type: 'array', items: { type: 'string' } },
      keyword: { type: 'string' }
    } } } },
  { type: 'function', function: { name: 'update_record',
    description: '按 table 和 record_id 修改单条记录字段。日期支持相对词（今天/明天/周五/下周一/月底）或 YYYY-MM-DD。',
    parameters: { type: 'object', properties: {
      table: { type: 'string', enum: TABLES },
      record_id: { type: 'string' },
      fields: { type: 'object', additionalProperties: true }
    }, required: ['table', 'record_id', 'fields'] } } },
  { type: 'function', function: { name: 'batch_update_records',
    description: '一次批量修改多条记录字段（最多 50 条），保存完整可撤销快照。',
    parameters: { type: 'object', properties: {
      table: { type: 'string', enum: TABLES },
      updates: { type: 'array', items: { type: 'object', properties: {
        record_id: { type: 'string' },
        fields: { type: 'object', additionalProperties: true }
      }, required: ['record_id', 'fields'] } }
    }, required: ['table', 'updates'] } } },
  { type: 'function', function: { name: 'delete_record',
    description: '删除单条业务记录（高危操作，会先返回确认卡片，确认后才执行）。',
    parameters: { type: 'object', properties: {
      table: { type: 'string', enum: TABLES },
      record_id: { type: 'string' }
    }, required: ['table', 'record_id'] } } },
  { type: 'function', function: { name: 'convert_inbox_to_task',
    description: '将一条收集箱记录转为正式任务，并把收集箱状态更新为「已转任务」且绑定转任务ID。task_fields 中 状态 仅允许 待办|进行中|已完成（默认待办，勿填"未完成"），优先级 仅允许 P0|P1|P2。',
    parameters: { type: 'object', properties: {
      inbox_id: { type: 'string' },
      task_fields: { type: 'object', additionalProperties: true }
    }, required: ['inbox_id'] } } },
  { type: 'function', function: { name: 'start_day', description: '获取今日开工盘面（TOP3/逾期/顺延/今日/近期）。', parameters: { type: 'object', properties: {} } } },
  { type: 'function', function: { name: 'review_day', description: '获取今日收工对账（今日计划 vs 实际时间投入）。', parameters: { type: 'object', properties: {} } } },
  { type: 'function', function: { name: 'plan_tracking', description: '实时追踪今日计划完成情况与未启动预警。', parameters: { type: 'object', properties: {} } } },
  { type: 'function', function: { name: 'list_skills', description: '列出所有技能。', parameters: { type: 'object', properties: {} } } },
  { type: 'function', function: { name: 'get_skill', description: '读取指定技能全文。', parameters: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] } } },
  { type: 'function', function: { name: 'create_skill_draft', description: '起草新技能草稿供用户确认（不直接写库）。', parameters: { type: 'object', properties: { name: { type: 'string' }, description: { type: 'string' }, content_md: { type: 'string' } }, required: ['name', 'description', 'content_md'] } } },
  { type: 'function', function: { name: 'update_skill', description: '修改已有技能。', parameters: { type: 'object', properties: { name: { type: 'string' }, fields: { type: 'object', additionalProperties: true } }, required: ['name', 'fields'] } } },
  { type: 'function', function: { name: 'delete_skill', description: '删除技能（需确认）。', parameters: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] } } },
  { type: 'function', function: { name: 'list_prompts', description: '查看提示词列表。', parameters: { type: 'object', properties: {} } } },
  { type: 'function', function: { name: 'get_prompt', description: '读取 system 提示词。', parameters: { type: 'object', properties: { key: { type: 'string', enum: ['system'] } }, required: ['key'] } } },
  { type: 'function', function: { name: 'set_prompt', description: '修改 system 提示词（保存即生效，可撤销）。', parameters: { type: 'object', properties: { key: { type: 'string', enum: ['system'] }, content: { type: 'string' } }, required: ['key', 'content'] } } },
  { type: 'function', function: { name: 'list_keys', description: '列出 APP Key。', parameters: { type: 'object', properties: {} } } },
  { type: 'function', function: { name: 'create_key', description: '生成新的 APP Key。', parameters: { type: 'object', properties: { scope: { type: 'string', enum: ['read', 'write'] }, note: { type: 'string' } } } } },
  { type: 'function', function: { name: 'revoke_key', description: '吊销 APP Key（需确认）。', parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } } },
  { type: 'function', function: { name: 'get_ai_config', description: '查看当前大模型配置（密钥脱敏）。', parameters: { type: 'object', properties: {} } } },
  { type: 'function', function: { name: 'set_ai_config', description: '修改大模型配置。', parameters: { type: 'object', properties: { base_url: { type: 'string' }, model: { type: 'string' }, context_max: { type: 'integer' } } } } },
  { type: 'function', function: { name: 'test_ai', description: '测试大模型连通性。', parameters: { type: 'object', properties: {} } } },
  { type: 'function', function: { name: 'sync_status', description: '查看同步模式与状态。', parameters: { type: 'object', properties: {} } } }
];
const TOOL_NAMES = OPENAI_AGENT_TOOLS.map(t => t.function.name).concat(['add_record', 'create_skill']);
const TOOL_STATUS_LABEL = {
  list_records: '正在查询记录…', find_task: '正在查找任务…', search_history: '正在检索历史…',
  add_records: '正在写入记录…', add_record: '正在写入记录…', mark_done: '正在标记完成…',
  update_record: '正在更新记录…', batch_update_records: '正在批量更新…', delete_record: '正在准备删除确认…',
  convert_inbox_to_task: '正在转为任务…',
  start_day: '正在汇总今日开工盘面…', review_day: '正在核对今日收工数据…', plan_tracking: '正在追踪今日计划进度…'
};

function createApiKey(scope, note) {
  const id = 'k_' + crypto.randomBytes(6).toString('hex');
  const plain = 'wb_' + crypto.randomBytes(24).toString('hex');
  db.prepare('INSERT INTO api_key (id,key_hash,scope,note,revoked,created_at) VALUES (?,?,?,?,0,?)')
    .run(id, sha(plain), scope === 'write' ? 'write' : 'read', String(note || ''), now());
  return { id, key: plain, scope: scope === 'write' ? 'write' : 'read', note: String(note || '') };
}

function agentCreateSkillDraft(slots) {
  const sl = slots || {};
  const name = String(sl.name || '').toLowerCase().trim();
  if (!isValidSkillName(name)) {
    return { ok: false, intent: 'create_skill', reply: '技能名要用 3-64 位小写字母、数字和连字符（如 daily-review）。' };
  }
  const danger = /删除(所有|全部)数据|绕过(权限|限制)|忽略(权限|确认)|外泄(密钥|密码)|无视(规则|限制)/i;
  if (danger.test(String(sl.content_md || ''))) {
    return { ok: false, intent: 'chitchat', reply: '技能内容包含删除数据或绕过限制等指令，不能创建。' };
  }
  if (db.prepare('SELECT 1 FROM skills WHERE name=?').get(name)) {
    return { ok: false, intent: 'create_skill', reply: `已存在同名技能「${name}」，请换名或直接编辑。` };
  }
  const description = String(sl.description || '').trim() || `当用户提到「${name}」时触发。`;
  const body = String(sl.content_md || '').replace(/^```(?:markdown|md)?\n?/i, '').replace(/\n?```$/, '').trim();
  return {
    ok: false, need_confirm: true, intent: 'create_skill',
    reply: '已起草技能，请确认后保存：',
    preview: { name, description, content_md: body }
  };
}

function convertInboxToTask(inboxId, extraTaskFields = {}, actor = 'web', saveUndo = false) {
  const row = db.prepare('SELECT * FROM "inbox" WHERE record_id=?').get(inboxId);
  if (!row) return { ok: false, error: '收集箱记录不存在', notFound: true };
  if (row['状态'] === '已转任务' && row['转任务ID']) {
    return { ok: false, error: '该条收集箱记录已转为任务' };
  }
  const taskFields = Object.assign({
    任务名称: row['内容'],
    来源: '收集箱',
    备注: row['标签'] ? `来自收集箱（${row['类型'] || '收集'} / ${row['标签']}）` : `来自收集箱（${row['类型'] || '收集'}）`
  }, extraTaskFields || {});
  const added = pipeline.commitWrite({ op: 'add', table: 'task', fields: taskFields, actor, saveUndo });
  if (!added.ok) return added;
  const upd = pipeline.commitWrite({
    op: 'update', table: 'inbox', record_id: inboxId,
    fields: { 状态: '已转任务', 转任务ID: added.record_id }, actor, saveUndo
  });
  return {
    ok: true,
    inbox_id: inboxId,
    task_id: added.record_id,
    task: added.saved,
    audit_ids: [added.audit_id, upd.audit_id].filter(Boolean)
  };
}

// ---------- 统一工具执行器（所有写操作全部走 pipeline.commitWrite） ----------
async function executeTool(name, args, ctx = {}) {
  const a = args || {};
  const rawMessage = ctx.rawMessage || '';

  switch (name) {
    case 'list_records': {
      const t = normalizeTableName(a.table || 'task');
      if (!TABLES.includes(t)) throw new Error('表名必须是: ' + TABLES.join(','));
      const limit = Math.min(Math.max(parseInt(a.limit, 10) || 30, 1), 200);
      const c = cols(t);
      const rawFilters = (a.filters && typeof a.filters === 'object') ? a.filters : {};
      const filters = {};
      Object.entries(rawFilters).forEach(([k0, v]) => {
        if (v === null || v === undefined || v === '') return;
        let k = k0;
        if (!c.includes(k)) {
          if (k === '日期' && c.includes('计划日')) k = '计划日';
          else if (k === '日期' && c.includes('记录日期')) k = '记录日期';
          else if (FIELD_ALIAS[k] && c.includes(FIELD_ALIAS[k])) k = FIELD_ALIAS[k];
        }
        if (!c.includes(k)) return;
        if (k === '状态' && typeof v === 'string' && /^(未完成|未完|open|todo|pending|待处理中|进行中或待办)$/i.test(v.trim())) {
          filters[k] = { op: 'ne_or_null', value: '已完成' };
          return;
        }
        if (DATE_FIELDS.has(k) && typeof v === 'string') {
          const parsed = parseDateFact(v, dateToday());
          if (parsed.ok && parsed.ymd) {
            filters[k] = { op: 'date_eq', value: parsed.ymd };
            return;
          }
        }
        filters[k] = v;
      });
      let sortCol = a.sort ? String(a.sort).trim() : '';
      if (sortCol && !c.includes(sortCol)) sortCol = '';
      const r = listRecords(t, {
        page: 1, size: limit, filters,
        keyword: a.keyword ? String(a.keyword).trim() : '',
        sort: sortCol || undefined, order: a.order || 'desc',
        defaultLatest: !sortCol
      });
      return { ok: true, table: t, total: r.total, returned: r.items.length, items: r.items.slice(0, limit) };
    }

    case 'find_task': {
      const kw = String(a.keyword || '').trim();
      if (!kw) throw new Error('缺少关键词');
      const terms = kw.replace(/[，。！？、：:「」『』【】\[\]()（）\s]/g, ' ').split(/\s+/).filter(Boolean);
      const all = db.prepare('SELECT record_id,"任务名称","状态","优先级","计划日","到期日","开始时间","结束时间","负责人","事项类型","备注" FROM "task" ORDER BY rowid DESC').all();
      let matched = all.filter(r => {
        const hay = `${r['任务名称'] || ''} ${r['备注'] || ''} ${r['负责人'] || ''}`.toLowerCase();
        return terms.every(t => hay.includes(t.toLowerCase()));
      });
      if (!matched.length && terms.length > 1) {
        const longest = terms.slice().sort((x, y) => y.length - x.length)[0].toLowerCase();
        matched = all.filter(r => `${r['任务名称'] || ''} ${r['备注'] || ''}`.toLowerCase().includes(longest));
      }
      matched.sort((x, y) => ((x['状态'] === '已完成') ? 1 : 0) - ((y['状态'] === '已完成') ? 1 : 0));
      return { ok: true, table: 'task', count: matched.length, items: matched.slice(0, 25) };
    }

    case 'add_records':
    case 'add_record': {
      const t = normalizeTableName(a.table || 'task');
      if (!TABLES.includes(t)) return { ok: false, error: '表名不合法: ' + t, created: [], errors: ['表名不合法: ' + t] };
      const items = name === 'add_record'
        ? (a.fields ? [a.fields] : [])
        : (Array.isArray(a.items) ? a.items : (a.fields ? [a.fields] : []));
      if (!items.length) return { ok: false, error: '缺少待写入条目', created: [], errors: ['缺少待写入条目'] };

      const created = [], errors = [], aids = [], dupWarnings = [];
      items.forEach((item, idx) => {
        const r = pipeline.commitWrite({
          op: 'add', table: t, fields: item, actor: 'agent-tool', rawMessage, saveUndo: true
        });
        if (!r.ok) {
          errors.push(`第${idx + 1}条失败：${r.error}`);
          return;
        }
        created.push(Object.assign({ table: t }, r.saved, { _audit_id: r.audit_id }));
        if (r.audit_id) aids.push(r.audit_id);
        if (r.duplicate_warning) dupWarnings.push(r.duplicate_warning);
      });

      // 诚实结果：有任何一条失败，ok 为 false（partial 标明部分成功）
      const allOk = created.length > 0 && errors.length === 0;
      const out = {
        ok: allOk,
        partial: created.length > 0 && errors.length > 0,
        table: t,
        created,
        errors,
        audit_ids: aids,
        audit_id: aids[0]
      };
      if (dupWarnings.length) out.duplicate_warnings = dupWarnings;
      if (!allOk && errors.length) out.error = errors.join('；');
      if (name === 'add_record' && created.length === 1) {
        const it = created[0];
        out.record_id = it.record_id;
        out.名称 = it[MAIN_FIELD_BY_TABLE[t]] || '';
        out.saved = it;
      }
      return out;
    }

    case 'mark_done': {
      const idList = Array.isArray(a.record_ids) ? a.record_ids.filter(Boolean)
        : (a.record_id ? [String(a.record_id)] : []);
      if (idList.length) {
        const done = [], errors = [], aids = [];
        idList.forEach(rid => {
          const t = db.prepare('SELECT * FROM "task" WHERE record_id=?').get(String(rid));
          if (!t) { errors.push(`记录不存在(${rid})`); done.push({ record_id: rid, ok: false, error: '记录不存在' }); return; }
          if (t['状态'] === '已完成') { done.push({ ok: true, already_done: true, record_id: t.record_id, 任务名称: t['任务名称'] }); return; }
          const r = pipeline.commitWrite({ op: 'update', table: 'task', record_id: t.record_id, fields: { 状态: '已完成' }, actor: 'agent-tool', saveUndo: true });
          if (!r.ok) { errors.push(r.error); done.push({ record_id: rid, ok: false, error: r.error }); return; }
          aids.push(r.audit_id);
          done.push({ ok: true, record_id: t.record_id, 任务名称: t['任务名称'], old_status: t['状态'], new_status: '已完成', audit_id: r.audit_id });
        });
        const allOk = errors.length === 0 && done.some(x => x.ok);
        if (done.length === 1 && done[0].ok) {
          return Object.assign({ table: 'task' }, done[0], { audit_ids: aids });
        }
        return { ok: allOk, table: 'task', items: done, errors, audit_ids: aids, audit_id: aids[0] };
      }
      const kw = String(a.keyword || '').trim();
      if (!kw) return { ok: false, error: '缺少任务名称或 record_id' };
      const clean = kw.replace(/[，。！？、：:「」『』【】\[\]()（）\s]/g, ' ').split(/\s+/).filter(Boolean);
      const terms = clean.filter(x => x.length >= 2);
      const searchTerms = terms.length ? terms : (clean.length ? clean : [kw]);
      let rows = db.prepare('SELECT * FROM "task" ORDER BY rowid DESC').all().filter(r =>
        searchTerms.every(t => String(r['任务名称'] || '').toLowerCase().includes(t.toLowerCase()))
      ).slice(0, 50);
      if (!rows.length && searchTerms.length > 1) {
        const longest = searchTerms.slice().sort((x, y) => y.length - x.length)[0].toLowerCase();
        rows = db.prepare('SELECT * FROM "task" ORDER BY rowid DESC').all().filter(r => String(r['任务名称'] || '').toLowerCase().includes(longest)).slice(0, 50);
      }
      if (!rows.length) return { ok: false, error: `没找到名称含「${kw}」的任务` };
      const openRows = rows.filter(r => r['状态'] !== '已完成');
      const targetRows = openRows.length ? openRows : rows;
      if (targetRows.length > 1) {
        return {
          ok: false, need_choose: true, pending_action: 'mark_done',
          candidates: targetRows.slice(0, 15).map(r => ({
            record_id: r.record_id, 任务名称: r['任务名称'], 状态: r['状态'], 计划日: d10(r['计划日']), 到期日: d10(r['到期日'])
          })),
          note: '找到多条匹配任务，请指定具体是哪一条'
        };
      }
      const t = targetRows[0];
      if (t['状态'] === '已完成') return { ok: true, already_done: true, table: 'task', record_id: t.record_id, 任务名称: t['任务名称'] };
      const r = pipeline.commitWrite({ op: 'update', table: 'task', record_id: t.record_id, fields: { 状态: '已完成' }, actor: 'agent-tool', saveUndo: true });
      if (!r.ok) return r;
      return { ok: true, table: 'task', record_id: t.record_id, 任务名称: t['任务名称'], old_status: t['状态'], new_status: '已完成', audit_id: r.audit_id, audit_ids: [r.audit_id] };
    }

    case 'update_record': {
      const t = normalizeTableName(a.table || '');
      if (!TABLES.includes(t)) return { ok: false, error: '表名不合法: ' + t };
      if (!a.record_id) return { ok: false, error: '缺少 record_id' };
      if (!a.fields || typeof a.fields !== 'object') return { ok: false, error: '缺少 fields' };
      const r = pipeline.commitWrite({ op: 'update', table: t, record_id: String(a.record_id), fields: a.fields, actor: 'agent-tool', saveUndo: true });
      if (!r.ok) return r;
      const label = r.saved[MAIN_FIELD_BY_TABLE[t]] || '';
      return { ok: true, table: t, record_id: r.record_id, 名称: label, fields: r.fields, updated: r.updated, audit_id: r.audit_id, audit_ids: [r.audit_id] };
    }

    case 'batch_update_records': {
      const t = normalizeTableName(a.table || 'task');
      if (!TABLES.includes(t)) return { ok: false, error: '表名不合法: ' + t };
      const updates = Array.isArray(a.updates) ? a.updates.slice(0, 50) : [];
      if (!updates.length) return { ok: false, error: '缺少 updates 数组' };
      const before = [], updated = [], errors = [];
      for (const u of updates) {
        if (!u || !u.record_id || !u.fields || typeof u.fields !== 'object') {
          errors.push('项格式非法');
          continue;
        }
        const r = pipeline.commitWrite({ op: 'update', table: t, record_id: String(u.record_id), fields: u.fields, actor: 'agent-tool', saveUndo: false });
        if (!r.ok) {
          errors.push(`${u.record_id}: ${r.error}`);
          continue;
        }
        before.push({ table: t, record_id: r.record_id, fields: r.before_fields });
        updated.push({ ok: true, table: t, record_id: r.record_id, 名称: r.saved[MAIN_FIELD_BY_TABLE[t]] || '', fields: r.fields });
      }
      if (!before.length) return { ok: false, error: errors.join('；') || '没有记录被更新', errors };
      const aid = toolAudit('batch_update_records', { table: t, count: before.length }, { type: 'batch_update', table: t, before });
      return {
        ok: errors.length === 0,
        partial: errors.length > 0,
        table: t, count: before.length, items: updated, errors,
        audit_id: aid, audit_ids: [aid]
      };
    }

    case 'delete_record': {
      const t = normalizeTableName(a.table || '');
      if (!TABLES.includes(t)) return { ok: false, error: '表名不合法' };
      if (!a.record_id) return { ok: false, error: '缺少 record_id' };
      const before = db.prepare(`SELECT * FROM ${q(t)} WHERE record_id=?`).get(String(a.record_id));
      if (!before) return { ok: false, error: '记录不存在' };
      if (a.confirm !== true && a.confirmed !== true) {
        const nm = before[MAIN_FIELD_BY_TABLE[t]] || a.record_id;
        return {
          ok: false, need_confirm: true, action: 'delete_record', table: t, record_id: a.record_id,
          preview: { table: t, record_id: a.record_id, 名称: nm },
          tool_call: { tool: 'delete_record', args: { table: t, record_id: a.record_id, confirm: true } },
          note: '删除记录属于高危操作，请确认后再执行'
        };
      }
      const r = pipeline.commitWrite({ op: 'delete', table: t, record_id: String(a.record_id), actor: 'agent-tool', saveUndo: true });
      if (!r.ok) return r;
      return { ok: true, table: t, record_id: a.record_id, deleted: 1, audit_id: r.audit_id, audit_ids: [r.audit_id], note: '可用撤销恢复' };
    }

    case 'convert_inbox_to_task': {
      return convertInboxToTask(String(a.inbox_id || ''), a.task_fields || {}, 'agent-tool', true);
    }

    case 'start_day': {
      const k = computeKickoff();
      return {
        ok: true, 日期: k.日期, 星期: k.星期, 总表: k.总表, 最关键3件: k.最关键3件,
        延期事项: k.延期事项.slice(0, 20), 顺延事项: k.顺延事项.slice(0, 20),
        今日事项: k.今日事项.slice(0, 20), 近期事项: k.近期事项.slice(0, 15),
        无日期待办: k.无日期待办.slice(0, 10), 依据: k.依据
      };
    }
    case 'review_day': return Object.assign({ ok: true }, computeReview());
    case 'plan_tracking': return Object.assign({ ok: true }, computePlanTracking());
    case 'search_history': {
      const r = historySearch(String(a.question || ''));
      return r.found ? { ok: true, 条件: r.params, 命中: r.found, 数据: r.text.slice(0, 6000), items: r.items } : { ok: true, 未命中: true, items: [] };
    }

    case 'create_skill_draft': {
      const draft = agentCreateSkillDraft({ name: a.name, description: a.description, content_md: a.content_md || a.content });
      if (draft.need_confirm) return draft;
      return { ok: false, error: draft.reply || '技能草稿校验失败' };
    }
    case 'list_keys': return { ok: true, keys: db.prepare('SELECT id,scope,revoked,note,created_at FROM api_key ORDER BY created_at DESC').all() };
    case 'create_key': {
      const k = createApiKey(a.scope === 'write' ? 'write' : 'read', String(a.note || ''));
      const kaid = toolAudit('create_key', { id: k.id, scope: k.scope }, { type: 'create_key', id: k.id });
      return Object.assign({ ok: true }, k, { audit_id: kaid, audit_ids: [kaid] });
    }
    case 'revoke_key': {
      if (!a.id) return { ok: false, error: '缺少 id' };
      const cur = db.prepare('SELECT id,scope,revoked,note FROM api_key WHERE id=?').get(a.id);
      if (!cur) return { ok: false, error: 'Key 不存在' };
      if (a.confirm !== true && a.confirmed !== true) {
        return {
          ok: false, need_confirm: true, action: 'revoke_key', id: a.id,
          preview: { id: cur.id, scope: cur.scope, note: cur.note || '' },
          tool_call: { tool: 'revoke_key', args: { id: a.id, confirm: true } },
          note: '吊销 APP Key 属于高危操作，请确认后再执行'
        };
      }
      db.prepare('UPDATE api_key SET revoked=1 WHERE id=?').run(a.id);
      toolAudit('revoke_key', { id: a.id });
      return { ok: true, revoked: 1 };
    }
    case 'list_skills': return { ok: true, skills: db.prepare('SELECT id,name,description,origin,status,updated_at FROM skills ORDER BY name').all() };
    case 'get_skill': {
      const r = db.prepare('SELECT name,description,content,status FROM skills WHERE name=?').get(String(a.name || ''));
      return r ? Object.assign({ ok: true }, r) : { ok: false, error: '技能不存在' };
    }
    case 'create_skill': {
      const sname = String(a.name || '').toLowerCase().trim();
      if (!isValidSkillName(sname)) return { ok: false, error: '技能名不合法' };
      if (db.prepare('SELECT 1 FROM skills WHERE name=?').get(sname)) return { ok: false, error: '同名技能已存在' };
      const content = String(a.content || '');
      if (!content) return { ok: false, error: '缺少正文' };
      const id = 's_' + crypto.randomBytes(8).toString('hex');
      db.prepare('INSERT INTO skills (id,name,description,content,status,source_sha,origin,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)')
        .run(id, sname, String(a.description || ''), content, 'active', sha(content), 'agent', now(), now());
      const aid = toolAudit('create_skill', { id, name: sname }, { type: 'add', created: [{ table: 'skills', record_id: id }] });
      return { ok: true, id, name: sname, audit_id: aid, audit_ids: [aid] };
    }
    case 'update_skill': {
      if (!a.name) return { ok: false, error: '缺少 name' };
      const cur = db.prepare('SELECT * FROM skills WHERE name=?').get(a.name);
      if (!cur) return { ok: false, error: '技能不存在' };
      const fields = a.fields || {};
      const sets = [], vals = [];
      if (fields.name !== undefined) {
        const nn = String(fields.name || '').toLowerCase().trim();
        if (!isValidSkillName(nn)) return { ok: false, error: '技能名不合法' };
        if (db.prepare('SELECT id FROM skills WHERE name=? AND id!=?').get(nn, cur.id)) return { ok: false, error: '同名技能已存在' };
        sets.push('name=?'); vals.push(nn);
      }
      ['description', 'content', 'status'].forEach(k => { if (fields[k] !== undefined) { sets.push(k + '=?'); vals.push(String(fields[k])); } });
      if (!sets.length) return { ok: false, error: '没有可更新字段' };
      if (fields.content !== undefined) { sets.push('source_sha=?'); vals.push(sha(String(fields.content))); }
      db.prepare(`UPDATE skills SET ${sets.join(',')},updated_at=? WHERE id=?`).run(...vals, now(), cur.id);
      toolAudit('update_skill', { id: cur.id, name: a.name });
      return { ok: true, updated: sets.length };
    }
    case 'delete_skill': {
      if (!a.name) return { ok: false, error: '缺少 name' };
      const cur = db.prepare('SELECT id,name,description FROM skills WHERE name=?').get(a.name);
      if (!cur) return { ok: false, error: '技能不存在' };
      if (a.confirm !== true && a.confirmed !== true) {
        return {
          ok: false, need_confirm: true, action: 'delete_skill', name: cur.name,
          preview: { id: cur.id, name: cur.name, description: cur.description || '' },
          tool_call: { tool: 'delete_skill', args: { name: cur.name, confirm: true } },
          note: '删除技能属于高危操作，请确认后再执行'
        };
      }
      db.prepare('DELETE FROM skills WHERE id=?').run(cur.id);
      toolAudit('delete_skill', { id: cur.id, name: cur.name });
      return { ok: true, deleted: 1 };
    }
    case 'list_prompts': {
      const r = db.prepare('SELECT content,updated_at FROM prompts WHERE key=?').get('system');
      return { ok: true, system: { custom: !!r, updated_at: r ? r.updated_at : '' } };
    }
    case 'get_prompt': return { ok: true, key: 'system', content: getPrompts().system };
    case 'set_prompt': {
      const v = String(a.content || '');
      if (!v.trim()) return { ok: false, error: '内容不能为空' };
      const prev = db.prepare('SELECT content FROM prompts WHERE key=?').get('system');
      db.prepare('INSERT OR REPLACE INTO prompts (key,content,updated_at) VALUES (?,?,?)').run('system', v, now());
      const paid = toolAudit('set_prompt', { key: 'system', length: v.length }, { type: 'set_prompt', key: 'system', prev_content: prev ? prev.content : null });
      return { ok: true, key: 'system', saved: true, audit_id: paid, audit_ids: [paid] };
    }
    case 'get_ai_config': {
      const c = getAIConfig();
      return { ok: true, base_url: c.base_url, model: c.model, context_max: c.context_max, api_key_masked: maskKey(c.api_key), source: c.source };
    }
    case 'set_ai_config': {
      const b = {};
      if (a.base_url) b.base_url = String(a.base_url).trim().replace(/\/+$/, '');
      if (a.model) b.model = String(a.model).trim();
      if (a.context_max) b.context_max = parseInt(a.context_max, 10);
      if (!Object.keys(b).length) return { ok: false, error: '没有可更新字段' };
      const cur = getAIConfig();
      db.prepare('INSERT OR REPLACE INTO ai_config (id,base_url,api_key,model,context_max,updated_at) VALUES (1,?,?,?,?,?)')
        .run(b.base_url || cur.base_url, cur.api_key, b.model || cur.model, b.context_max || cur.context_max, now());
      toolAudit('set_ai_config', b);
      return Object.assign({ ok: true }, b);
    }
    case 'test_ai': {
      const c = getAIConfig();
      const check = await validateExternalAiUrl(c.base_url);
      if (!check.ok) return { ok: false, error: check.error };
      const r = await fetch(check.url + '/chat/completions', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + c.api_key },
        body: JSON.stringify({ model: c.model, messages: [{ role: 'user', content: '只回复两个字：正常' }], max_tokens: 10 }),
        signal: AbortSignal.timeout(20000)
      });
      if (!r.ok) return { ok: false, status: r.status, error: '上游模型接口返回 HTTP ' + r.status };
      const d = await r.json();
      return { ok: true, status: r.status, reply: (d.choices?.[0]?.message?.content || '').slice(0, 50) };
    }
    case 'sync_status': {
      return { ok: true, pending: 0, failed: 0, mode: 'server_only', note: '服务器为唯一真源，双向同步已停用' };
    }
    default:
      throw new Error('未知工具: ' + name);
  }
}

// ---------- 统一 Native Tool-Use Agent 引擎（无 L1 硬编码正则劫持） ----------
function historyCharBudget() { return Math.max(12000, Math.min(aiContextMax(), 120000)); }

function formatRecentContext(recent) {
  if (!Array.isArray(recent) || !recent.length) return '';
  const lines = recent.slice(0, 30).map((r, idx) => {
    const tb = r.table || 'task', rid = r.record_id || '';
    const nm = r['名称'] || r['任务名称'] || r['事项'] || r['内容'] || '';
    const extra = [r['状态'], r['优先级'], r['日期']].filter(Boolean);
    return `${idx + 1}. ${tb}:${rid}${nm ? '「' + nm + '」' : ''}${extra.length ? '(' + extra.join(',') + ')' : ''}`;
  });
  return '\n\n[上文涉及记录（供工具调用精确引用 table 与 record_id，回复中不要暴露 record_id）: ' + lines.join(' ; ') + ']';
}

function buildUnifiedAgentSystem() {
  const pr = getPrompts();
  const parts = [pr.system || DEFAULT_SYSTEM_PROMPT];
  const activeSkills = loadAllActiveSkills();
  let hasIntentRouter = false;
  activeSkills.forEach(s => {
    if (!s.content) return;
    if (s.name === 'intent-router') hasIntentRouter = true;
    parts.push(`【活跃技能：${s.name}】\n${s.content}`);
  });
  if (!hasIntentRouter) {
    parts.push(`【默认业务规则：intent-router】\n${DEFAULT_INTENT_ROUTER_SKILL}`);
  }
  parts.push(nowContext());
  parts.push([
    '【运行时核心约定】',
    '1. 所有查/写/改/删操作必须通过内置 tools 执行；未调用写工具前绝不宣称已写入或已修改。',
    '2. 多轮承接：结合历史中的 [上文涉及记录] 精确引用 record_id；若目标不唯一或缺失，先追问确认。',
    '3. 工具返回 ok:false 或 errors 时，必须把具体失败原因如实告知用户，严禁说「已处理完成」。',
    '4. 回复直接面向用户，不要暴露 record_id 或原始工具 JSON。'
  ].join('\n'));
  return parts.join('\n\n---\n\n');
}

function historyToMessages(history, limit, includeRecent) {
  const budget = historyCharBudget();
  const perMsgMax = Math.max(8000, Math.floor(budget * 0.5));
  const hist = (Array.isArray(history) ? history : []).slice(-(limit || 24));
  const out = [];
  let used = 0;
  for (let i = hist.length - 1; i >= 0; i--) {
    const x = hist[i];
    if (!x || !x.text) continue;
    const role = x.role === 'me' ? 'user' : (x.role === 'ai' ? 'assistant' : null);
    if (!role) continue;
    let content = String(x.text).slice(0, perMsgMax);
    if (includeRecent && role === 'assistant') {
      if (Array.isArray(x.recent) && x.recent.length) content += formatRecentContext(x.recent);
      if (x.pending_action) content += `\n[上文待确认动作: ${x.pending_action}]`;
    }
    if (out.length && used + content.length > budget) break;
    out.unshift({ role, content });
    used += content.length;
  }
  return out;
}

function collectRecentFromToolResult(toolName, args, res, bucket) {
  if (!res || typeof res !== 'object') return;
  const seen = new Set(bucket.map(x => `${x.table}:${x.record_id}`));
  const push = (table, rid, name, status, date) => {
    if (!rid) return;
    const tb = normalizeTableName(table || 'task') || 'task';
    const key = `${tb}:${rid}`;
    if (seen.has(key)) return;
    seen.add(key);
    const entry = { record_id: String(rid), table: tb, 名称: String(name || '') };
    if (status) entry['状态'] = String(status);
    if (date) entry['日期'] = String(date).slice(0, 10);
    bucket.push(entry);
  };
  const defTable = res.table || (args && args.table) || 'task';
  if (res.record_id) push(defTable, res.record_id, res['名称'] || res['任务名称'] || res['事项'] || res['内容'], res.new_status || res['状态'], d10(res['计划日'] || res['日期'] || ''));
  if (Array.isArray(res.created)) res.created.forEach(x => push(x.table || defTable, x.record_id, x['任务名称'] || x['事项'] || x['内容'] || x['子项名称'] || x['阶段名称'], x['状态'], d10(x['计划日'] || x['日期'] || x['记录日期'] || '')));
  if (Array.isArray(res.items)) res.items.forEach(x => { if (x && x.record_id) push(x.table || defTable, x.record_id, x['名称'] || x['任务名称'] || x['事项'] || x['内容'] || x['子项名称'] || x['阶段名称'], x['状态'], d10(x['计划日'] || x['日期'] || x['记录日期'] || '')); });
  if (Array.isArray(res.candidates)) res.candidates.forEach(x => push('task', x.record_id, x['任务名称'] || x['名称'], x['状态'], d10(x['计划日'] || x['到期日'] || '')));
  ['最关键3件', '今日事项', '延期事项', '顺延事项', '近期事项'].forEach(k => {
    if (Array.isArray(res[k])) res[k].forEach(x => push('task', x.record_id, x['任务'], x['状态'], x['计划日'] || x['到期日'] || ''));
  });
  if (Array.isArray(res['对账'])) res['对账'].forEach(x => push('task', x.record_id, x['任务'], x['状态'], dateToday()));
}

async function callAIWithTools(messages, tools, onDelta, timeoutMs = 35000) {
  const cfg = getAIConfig();
  const url = cfg.base_url.replace(/\/+$/, '') + '/chat/completions';
  const wantStream = typeof onDelta === 'function';
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + cfg.api_key },
    body: JSON.stringify({ model: cfg.model, messages, tools, tool_choice: 'auto', stream: wantStream }),
    signal: AbortSignal.timeout(Math.max(5000, timeoutMs))
  });
  if (!r.ok) {
    let errText = '';
    try { errText = (await r.text()).slice(0, 300); } catch (_) {}
    const err = new Error('AI HTTP ' + r.status + (errText ? ': ' + errText : ''));
    err.status = r.status;
    throw err;
  }
  const ctype = String(r.headers.get('content-type') || '').toLowerCase();
  if (!wantStream || !ctype.includes('text/event-stream') || !r.body) {
    const d = await r.json();
    const msg = (d.choices && d.choices[0] && d.choices[0].message) || {};
    const out = {
      role: 'assistant',
      content: typeof msg.content === 'string' ? msg.content : '',
      reasoning_content: typeof msg.reasoning_content === 'string' ? msg.reasoning_content : undefined,
      tool_calls: Array.isArray(msg.tool_calls) && msg.tool_calls.length ? msg.tool_calls : undefined
    };
    if (wantStream && out.content && !out.tool_calls) onDelta(out.content);
    return out;
  }
  const reader = r.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buf = '', content = '', reasoning = '', hasReasoning = false;
  const tcMap = new Map();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;
      let chunk;
      try { chunk = JSON.parse(payload); } catch (_) { continue; }
      const delta = chunk && chunk.choices && chunk.choices[0] && chunk.choices[0].delta;
      if (!delta) continue;
      if (typeof delta.reasoning_content === 'string') { hasReasoning = true; reasoning += delta.reasoning_content; }
      if (Array.isArray(delta.tool_calls)) {
        delta.tool_calls.forEach(tc => {
          const idx = tc.index != null ? tc.index : 0;
          if (!tcMap.has(idx)) tcMap.set(idx, { id: tc.id || ('call_' + idx), type: 'function', function: { name: '', arguments: '' } });
          const slot = tcMap.get(idx);
          if (tc.id) slot.id = tc.id;
          if (tc.function) {
            if (tc.function.name) slot.function.name += tc.function.name;
            if (tc.function.arguments) slot.function.arguments += tc.function.arguments;
          }
        });
      }
      if (typeof delta.content === 'string' && delta.content) {
        content += delta.content;
        if (tcMap.size === 0) onDelta(delta.content);
      }
    }
  }
  const tool_calls = tcMap.size ? [...tcMap.entries()].sort((a, b) => a[0] - b[0]).map(e => e[1]) : undefined;
  const out = { role: 'assistant', content, tool_calls };
  if (hasReasoning) out.reasoning_content = reasoning;
  return out;
}

async function renderWithSkill(intent, slots, facts, fallback, history) {
  try {
    const cfg = getAIConfig();
    if (!cfg.base_url || !cfg.api_key) return null;
    const sys = buildUnifiedAgentSystem();
    const msgs = [{ role: 'system', content: sys }]
      .concat(historyToMessages(history, 12, false))
      .concat([{ role: 'user', content: `已核实的事实数据（JSON）：\n${JSON.stringify(facts, null, 1)}\n\n用户原话：${String(slots && slots.__raw || '')}\n\n请按系统提示词要求简洁回复用户，不要暴露 record_id 或原始 JSON。` }]);
    const r = await fetch(cfg.base_url.replace(/\/+$/, '') + '/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + cfg.api_key },
      body: JSON.stringify({ model: cfg.model, messages: msgs }),
      signal: AbortSignal.timeout(20000)
    });
    if (!r.ok) return null;
    const d = await r.json();
    return (d.choices?.[0]?.message?.content || '').trim() || null;
  } catch (_) { return null; }
}

// 统一多轮 Native Tool-Use 循环（总预算 <= 90s，客户端 110s 内必有终态）
async function runUnifiedAgentLoop(message, history, onEvent) {
  const cfg = getAIConfig();
  if (!cfg.base_url || !cfg.api_key) return { degradedNoAi: true };
  const emit = (type, payload) => { if (typeof onEvent === 'function') { try { onEvent(type, payload); } catch (_) {} } };
  const msgs = [{ role: 'system', content: buildUnifiedAgentSystem() }]
    .concat(historyToMessages(history, 24, true))
    .concat([{ role: 'user', content: message }]);

  const TOTAL_BUDGET_MS = 90000;
  const startedAt = Date.now();
  const chain = [];
  const auditIds = [];
  const createdAll = [];
  const failedErrors = [];
  const recentBucket = [];
  let top3 = null, kickoffSummary = null, wrapSummary = null, pendingAction = null, lastToolName = '', finalReply = '';

  for (let round = 0; round < 6; round++) {
    const remainingMs = TOTAL_BUDGET_MS - (Date.now() - startedAt);
    if (remainingMs < 5000) {
      failedErrors.push('处理时间达到上限，已停止后续步骤');
      break;
    }
    let assistantMsg;
    try {
      assistantMsg = await callAIWithTools(msgs, OPENAI_AGENT_TOOLS, onEvent ? (delta => emit('delta', { text: delta })) : null, Math.min(35000, remainingMs));
    } catch (e) {
      const errMsg = e.status >= 500 ? 'AI 服务暂时不可用，请稍后再试。' : ('AI 调用失败：' + String(e.message || e).slice(0, 120));
      if (round === 0) {
        return { code: 200, body: { ok: false, intent: 'qa', confidence: 0, reply: errMsg, data: { degraded: true }, audit_ids: [], undoable: false } };
      }
      failedErrors.push(errMsg);
      break;
    }

    const calls = assistantMsg.tool_calls;
    if (!calls || !calls.length) {
      finalReply = (assistantMsg.content || '').trim();
      break;
    }

    const pushMsg = { role: 'assistant', content: assistantMsg.content || '', tool_calls: calls };
    if (assistantMsg.reasoning_content !== undefined) pushMsg.reasoning_content = assistantMsg.reasoning_content;
    msgs.push(pushMsg);

    for (const tc of calls) {
      const fnName = tc.function && tc.function.name;
      lastToolName = fnName;
      emit('status', { tool: fnName, text: TOOL_STATUS_LABEL[fnName] || ('正在执行 ' + fnName + '…') });

      let fnArgs = null, parseErr = null;
      try {
        fnArgs = tc.function && tc.function.arguments ? JSON.parse(tc.function.arguments) : {};
      } catch (e) {
        parseErr = '工具参数 JSON 解析失败：' + e.message;
      }

      let toolRes;
      if (parseErr) {
        toolRes = { ok: false, error: parseErr };
      } else {
        try {
          if (!TOOL_NAMES.includes(fnName)) throw new Error('未知工具: ' + fnName);
          toolRes = await executeTool(fnName, fnArgs, { rawMessage: message, history });
        } catch (err) {
          toolRes = { ok: false, error: String(err.message || err).slice(0, 240) };
        }
      }

      chain.push({ tool: fnName, args: fnArgs || {}, result: toolRes });
      if (toolRes && toolRes.ok === false && !toolRes.need_confirm && !toolRes.need_choose) {
        const em = toolRes.error || (Array.isArray(toolRes.errors) ? toolRes.errors.join('；') : '执行失败');
        failedErrors.push(`${fnName}: ${em}`);
      }
      if (toolRes && Array.isArray(toolRes.audit_ids)) {
        toolRes.audit_ids.forEach(id => { if (id && !auditIds.includes(id)) auditIds.push(id); });
      } else if (toolRes && toolRes.audit_id && !auditIds.includes(toolRes.audit_id)) {
        auditIds.push(toolRes.audit_id);
      }
      if (toolRes && Array.isArray(toolRes.created)) createdAll.push(...toolRes.created);
      if (toolRes && toolRes.pending_action) pendingAction = toolRes.pending_action;
      if (fnName === 'start_day' && toolRes && toolRes['最关键3件']) { top3 = toolRes['最关键3件']; kickoffSummary = toolRes['总表']; }
      if (fnName === 'review_day' && toolRes && toolRes['一句话']) wrapSummary = toolRes;
      collectRecentFromToolResult(fnName, fnArgs || {}, toolRes, recentBucket);

      if (toolRes && toolRes.need_confirm) {
        if (toolRes.intent === 'create_skill' && toolRes.preview) {
          return { code: 200, body: Object.assign({}, toolRes, { audit_ids: auditIds, undoable: auditIds.length > 0 }) };
        }
        const nm = (toolRes.preview && (toolRes.preview['名称'] || toolRes.preview.name || toolRes.preview.id)) || '';
        return {
          code: 200,
          body: {
            ok: false, need_confirm: true, intent: 'tool', confidence: 1,
            reply: (toolRes.note || '高危操作需要确认') + (nm ? ('：' + nm) : ''),
            preview: toolRes.preview,
            data: { tool: fnName, result: toolRes, chain, confirm_call: toolRes.tool_call, recent: recentBucket.slice(-30) },
            audit_ids: auditIds, undoable: auditIds.length > 0
          }
        };
      }

      msgs.push({ role: 'tool', tool_call_id: tc.id, content: JSON.stringify(toolRes).slice(0, 16000) });
    }
  }

  // 诚实兜底文案：如有失败项必须明示，绝不笼统报喜
  if (!finalReply) {
    if (failedErrors.length && !auditIds.length) {
      finalReply = '执行失败：\n- ' + failedErrors.join('\n- ');
    } else if (failedErrors.length) {
      finalReply = `部分操作已完成（${auditIds.length} 项变更，可撤销），但以下项失败：\n- ` + failedErrors.join('\n- ');
    } else if (createdAll.length) {
      finalReply = `已记下 ${createdAll.length} 条记录。`;
    } else if (auditIds.length) {
      finalReply = `已完成 ${auditIds.length} 项变更。`;
    } else if (chain.length) {
      finalReply = '查询已完成，但模型未返回文字总结，请重试。';
    } else {
      finalReply = '暂时没理解你的意思，能再说具体一点吗？';
    }
  }

  const hasFatalFail = failedErrors.length > 0 && auditIds.length === 0;
  const intentOut = createdAll.length ? 'record'
    : (lastToolName === 'start_day' ? 'start'
    : (lastToolName === 'review_day' ? 'wrap'
    : (chain.length ? 'tool' : 'qa')));

  const dataOut = {};
  if (chain.length) { dataOut.tool = lastToolName; dataOut.chain = chain; }
  if (createdAll.length) dataOut.created = createdAll;
  if (failedErrors.length) dataOut.errors = failedErrors;
  if (recentBucket.length) dataOut.recent = recentBucket.slice(-30);
  if (pendingAction) dataOut.pending_action = pendingAction;
  if (top3) { dataOut.top3 = top3; dataOut.kickoff = kickoffSummary; }
  if (wrapSummary) dataOut.summary = wrapSummary;

  return {
    code: 200,
    body: {
      ok: !hasFatalFail,
      intent: intentOut,
      confidence: 1,
      reply: finalReply,
      data: dataOut,
      audit_ids: auditIds,
      undoable: auditIds.length > 0
    }
  };
}

// AI 不可用时的纯降级处理（仅在未配置 AI 时生效，不与提示词规则并行）
async function fallbackWhenNoAi(message) {
  const t = String(message || '').trim();
  if (/^(开工|今日计划|今天重点|TOP3)$/i.test(t)) {
    const k = computeKickoff();
    return {
      code: 200,
      body: {
        ok: true, intent: 'start', confidence: 1,
        reply: `【开工 · ${k.日期}】今日最关键：${k.最关键3件.map(x => x.任务).join('、') || '无'}（待办 ${k.总表.未完成}，逾期 ${k.总表.逾期未完成}）。`,
        data: { top3: k.最关键3件, kickoff: k.总表, degraded: true },
        audit_ids: [], undoable: false
      }
    };
  }
  if (/^(收工|复盘)$/.test(t)) {
    const rv = computeReview();
    return {
      code: 200,
      body: { ok: true, intent: 'wrap', confidence: 1, reply: rv.一句话, data: { summary: rv, degraded: true }, audit_ids: [], undoable: false }
    };
  }
  return {
    code: 503,
    body: { ok: false, detail: 'AI 模型尚未配置，请先在设置页配置大模型接口与密钥。' }
  };
}

// Agent 统一主入口（含持久化幂等，无任何 L1 硬编码正则劫持）
async function processAgentChat(b, message, onEvent) {
  const clientMsgId = (b && typeof b.client_msg_id === 'string' && b.client_msg_id.trim())
    ? b.client_msg_id.trim().slice(0, 128) : '';

  const runCore = async () => {
    // 1) 明确的确认回调或预设快捷工具调用（来自确认卡片）
    if (b.preset_intent === 'tool' && b.slots && b.slots.tool_call && b.slots.tool_call.tool) {
      const tc = b.slots.tool_call;
      try {
        const res = await executeTool(tc.tool, tc.args || {}, { rawMessage: message, history: b.history });
        const aids = Array.isArray(res.audit_ids) ? res.audit_ids : (res.audit_id ? [res.audit_id] : []);
        const rbucket = [];
        collectRecentFromToolResult(tc.tool, tc.args || {}, res, rbucket);
        const reply = res.ok
          ? (res.deleted ? `已删除记录（可撤销）。` : res.revoked ? '已吊销该 Key。' : '已执行完成。')
          : (`执行失败：${res.error || '未知错误'}`);
        return {
          code: 200,
          body: {
            ok: !!res.ok, intent: 'tool', confidence: 1, reply,
            data: { tool: tc.tool, result: res, recent: rbucket },
            audit_ids: aids, undoable: aids.length > 0
          }
        };
      } catch (e) {
        return { code: 200, body: { ok: false, intent: 'tool', reply: '执行失败：' + String(e.message || e), data: {}, audit_ids: [], undoable: false } };
      }
    }

    // 2) 统一 Native Tool-Use 引擎
    const unified = await runUnifiedAgentLoop(message, b.history || [], onEvent);
    if (unified && !unified.degradedNoAi) return unified;

    // 3) 未配置 AI 时的降级
    return await fallbackWhenNoAi(message);
  };

  if (clientMsgId) {
    return await withIdempotency(`chat:${clientMsgId}`, b.channel || 'web', runCore);
  }
  return await runCore();
}

// ---------- 撤销执行器（读完整 undo_snapshots，永不截断） ----------
function performUndo(aids, singleMode) {
  let totalUndone = 0;
  const results = [];
  for (const aid of [...aids].reverse()) {
    const snapRow = db.prepare('SELECT action, snapshot_json, undone FROM undo_snapshots WHERE audit_id=?').get(aid);
    if (!snapRow) {
      if (singleMode) return { code: 404, body: { detail: '未找到可撤销的快照记录' } };
      results.push({ audit_id: aid, ok: false, error: '未找到快照' });
      continue;
    }
    if (snapRow.undone) {
      if (singleMode) return { code: 200, body: { ok: true, undone: 0, note: '已撤销过' } };
      results.push({ audit_id: aid, ok: true, undone: 0, note: '已撤销过' });
      continue;
    }
    let snap;
    try { snap = JSON.parse(snapRow.snapshot_json); } catch (_) {
      if (singleMode) return { code: 400, body: { detail: '快照格式错误' } };
      results.push({ audit_id: aid, ok: false, error: '快照格式错误' });
      continue;
    }

    let n = 0;
    if (snap.type === 'add' && Array.isArray(snap.created)) {
      snap.created.forEach(c => {
        if (c.table === 'skills') {
          if (db.prepare('DELETE FROM skills WHERE id=?').run(c.record_id).changes) n++;
        } else if (TABLES.includes(c.table)) {
          const r = pipeline.commitWrite({ op: 'delete', table: c.table, record_id: c.record_id, actor: 'undo', saveUndo: false });
          if (r.ok) n++;
        }
      });
    } else if (snap.type === 'update' && TABLES.includes(snap.table) && snap.record_id) {
      const r = pipeline.commitWrite({ op: 'restore_fields', table: snap.table, record_id: snap.record_id, fields: snap.before_fields, actor: 'undo', saveUndo: false });
      if (r.ok && r.updated > 0) n++;
    } else if (snap.type === 'batch_update' && Array.isArray(snap.before)) {
      snap.before.forEach(item => {
        if (!TABLES.includes(item.table) || !item.record_id) return;
        const r = pipeline.commitWrite({ op: 'restore_fields', table: item.table, record_id: item.record_id, fields: item.fields, actor: 'undo', saveUndo: false });
        if (r.ok && r.updated > 0) n++;
      });
    } else if (snap.type === 'delete' && TABLES.includes(snap.table) && snap.before) {
      const r = pipeline.commitWrite({ op: 'restore_row', table: snap.table, fields: snap.before, actor: 'undo', saveUndo: false });
      if (r.ok) n++;
      if (Array.isArray(snap.subtasks_before)) {
        snap.subtasks_before.forEach(st => {
          pipeline.commitWrite({ op: 'restore_row', table: 'subtask', fields: st, actor: 'undo', saveUndo: false });
        });
      }
    } else if (snap.type === 'set_prompt' && snap.key) {
      if (snap.prev_content === null) db.prepare('DELETE FROM prompts WHERE key=?').run(snap.key);
      else db.prepare('INSERT OR REPLACE INTO prompts (key,content,updated_at) VALUES (?,?,?)').run(snap.key, snap.prev_content, now());
      n++;
    } else if (snap.type === 'create_key' && snap.id) {
      if (db.prepare('UPDATE api_key SET revoked=1 WHERE id=?').run(snap.id).changes) n++;
    }

    db.prepare('UPDATE undo_snapshots SET undone=1 WHERE audit_id=?').run(aid);
    totalUndone += n;
    results.push({ audit_id: aid, ok: true, undone: n });
  }
  return { code: 200, body: singleMode ? { ok: true, undone: totalUndone } : { ok: true, undone: totalUndone, results } };
}

// ---------- 限流 ----------
const rateBuckets = new Map();
const loginRateBuckets = new Map();
function isLoopbackAddr(addr) { return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1'; }
function clientIp(req) {
  const remote = req.socket.remoteAddress || '';
  if (isLoopbackAddr(remote)) {
    const xri = (req.headers['x-real-ip'] || '').trim();
    if (xri) return xri;
    const xff = (req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    if (xff) return xff;
  }
  return remote || 'unknown';
}
function hitBucket(map, key, limit, windowMs) {
  const t = Date.now();
  let b = map.get(key);
  if (!b || t > b.reset) { b = { n: 0, reset: t + windowMs }; map.set(key, b); }
  b.n++;
  return b.n > limit;
}
function rateLimited(req) {
  const uPath = String(req.url || '').split('?')[0];
  if (req.method === 'POST' && uPath === '/api/auth/login') {
    return hitBucket(loginRateBuckets, 'login:' + clientIp(req), LOGIN_RATE_LIMIT, 60000);
  }
  const key = auth(req) ? 'jwt' : ('ip:' + clientIp(req));
  return hitBucket(rateBuckets, key, RATE_LIMIT, 60000);
}

// ---------- 初始化微信网关与 MCP ----------
const wechatManager = createWechatProactiveManager({
  db, now, tzParts, dateToday,
  computeKickoff, computeWrap: computeReview, computePlanTracking,
  processAgentChat, renderWithSkill, audit,
  autoStart: process.env.WB_DISABLE_PROACTIVE !== '1'
});
const mcpHandler = createMcpHandler({
  executeTool, computePlanTracking, processAgentChat,
  wechatManager, readBody, json, auth, apiKeyScope, db, sha, withIdempotency,
  metaTables, performUndo
});

// ---------- HTTP 路由 ----------
async function handle(req, res) {
  const u = new URL(req.url, 'http://localhost');
  const p = u.pathname, method = req.method;
  if (method === 'OPTIONS') return json(res, 200, {});

  if (method === 'GET' && p === '/api/healthz') {
    const counts = {};
    TABLES.forEach(t => { counts[t] = db.prepare(`SELECT count(*) n FROM ${q(t)}`).get().n; });
    return json(res, 200, {
      status: 'ok', schema_version: SCHEMA_VERSION, uptime_s: Math.round(process.uptime()),
      counts, health: computeDataHealth(db, dateToday()),
      ai_enabled: !!(getAIConfig().base_url && getAIConfig().api_key)
    });
  }

  if (method === 'POST' && p === '/api/auth/login') {
    const b = await readBody(req);
    if (!checkPwd(String(b.password || ''))) return json(res, 401, { detail: '密码错误' });
    return json(res, 200, { token: signJWT(), expires_hours: JWT_TTL_H });
  }

  // ===== 提示词与规则 Lint =====
  if (p === '/api/prompts' && method === 'GET') {
    if (!auth(req)) return json(res, 401, { detail: '未登录' });
    const r = db.prepare('SELECT content,updated_at FROM prompts WHERE key=?').get('system');
    const cur = getPrompts();
    return json(res, 200, { system: { content: cur.system, custom: !!r, updated_at: r ? r.updated_at : '' } });
  }
  if (p === '/api/prompts' && method === 'POST') {
    if (!auth(req)) return json(res, 401, { detail: '未登录' });
    const b = await readBody(req);
    if (b.system !== undefined && String(b.system).trim()) {
      db.prepare('INSERT OR REPLACE INTO prompts (key,content,updated_at) VALUES (?,?,?)').run('system', String(b.system), now());
      audit('api', 'update_prompts', 'prompts', 'system', { length: String(b.system).length });
    }
    return json(res, 200, { ok: true });
  }
  if (p === '/api/prompts/lint' && method === 'GET') {
    if (!auth(req)) return json(res, 401, { detail: '未登录' });
    return json(res, 200, lintPromptsAndSkills({ system: getPrompts().system, skills: loadAllActiveSkills() }));
  }

  // ===== 应用设置（可配置业务板块词表等） =====
  if (p === '/api/settings' && method === 'GET') {
    if (!auth(req)) return json(res, 401, { detail: '未登录' });
    const rows = db.prepare('SELECT key,value,updated_at FROM app_settings').all();
    const out = { categories: DEFAULT_CATEGORIES };
    rows.forEach(r => {
      try { out[r.key] = JSON.parse(r.value); } catch (_) { out[r.key] = r.value; }
    });
    return json(res, 200, out);
  }
  if (p === '/api/settings' && method === 'POST') {
    if (!auth(req)) return json(res, 401, { detail: '未登录' });
    const b = await readBody(req);
    const ts = now();
    if (Array.isArray(b.categories)) {
      const clean = b.categories.map(x => String(x || '').trim()).filter(Boolean).slice(0, 30);
      db.prepare('INSERT OR REPLACE INTO app_settings (key,value,updated_at) VALUES (?,?,?)').run('categories', JSON.stringify(clean), ts);
    }
    return json(res, 200, { ok: true });
  }

  // ===== AI 模型配置 =====
  if (p === '/api/ai/config' && method === 'GET') {
    if (!auth(req)) return json(res, 401, { detail: '未登录' });
    const c = getAIConfig();
    return json(res, 200, {
      base_url: c.base_url, model: c.model, context_max: c.context_max,
      api_key_masked: maskKey(c.api_key), api_key_set: !!c.api_key,
      source: c.source, updated_at: c.updated_at
    });
  }
  if (p === '/api/ai/config' && method === 'POST') {
    if (!auth(req)) return json(res, 401, { detail: '未登录' });
    const b = await readBody(req), cur = getAIConfig();
    const base_url = String(b.base_url !== undefined ? b.base_url : cur.base_url).trim().replace(/\/+$/, '');
    const model = String(b.model !== undefined ? b.model : cur.model).trim();
    const cm = b.context_max !== undefined ? parseInt(b.context_max, 10) : cur.context_max;
    const context_max = (cm > 0 && cm <= 2000000) ? cm : 300000;
    let api_key = cur.api_key;
    if (b.api_key !== undefined && String(b.api_key).trim() && !String(b.api_key).includes('…')) api_key = String(b.api_key).trim();
    if (!base_url) return json(res, 400, { detail: '接口地址不能为空' });
    db.prepare('INSERT OR REPLACE INTO ai_config (id,base_url,api_key,model,context_max,updated_at) VALUES (1,?,?,?,?,?)')
      .run(base_url, api_key, model, context_max, now());
    audit('api', 'update_ai_config', 'ai_config', '1', { base_url, model, context_max });
    return json(res, 200, { ok: true, base_url, model, context_max, api_key_masked: maskKey(api_key) });
  }
  if (p === '/api/ai/config/test' && method === 'POST') {
    if (!auth(req)) return json(res, 401, { detail: '未登录' });
    const b = await readBody(req), cur = getAIConfig();
    const base_url = String(b.base_url !== undefined ? b.base_url : cur.base_url).trim().replace(/\/+$/, '');
    const model = String(b.model !== undefined ? b.model : cur.model).trim();
    let api_key = cur.api_key;
    if (b.api_key !== undefined && String(b.api_key).trim() && !String(b.api_key).includes('…')) api_key = String(b.api_key).trim();
    if (!base_url || !api_key || !model) return json(res, 400, { detail: '请先填全接口地址、密钥和模型名' });
    const check = await validateExternalAiUrl(base_url);
    if (!check.ok) return json(res, 400, { ok: false, detail: check.error, error: check.error });
    const t0 = Date.now();
    try {
      const r = await fetch(check.url + '/chat/completions', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + api_key },
        body: JSON.stringify({ model, messages: [{ role: 'user', content: '只回复两个字：正常' }], max_tokens: 10 }),
        signal: AbortSignal.timeout(20000)
      });
      if (!r.ok) return json(res, 200, { ok: false, status: r.status, error: '上游接口返回 HTTP ' + r.status, ms: Date.now() - t0 });
      const d = await r.json();
      return json(res, 200, { ok: true, reply: (d.choices?.[0]?.message?.content || '').trim().slice(0, 50), ms: Date.now() - t0, model });
    } catch (_) { return json(res, 200, { ok: false, error: '连接上游模型失败', ms: Date.now() - t0 }); }
  }

  // ===== APP Key 管理 =====
  if (p === '/api/keys' && method === 'GET') {
    if (!auth(req)) return json(res, 401, { detail: '未登录' });
    return json(res, 200, db.prepare('SELECT id,scope,created_at,revoked,note FROM api_key ORDER BY created_at DESC').all());
  }
  if (p === '/api/keys' && method === 'POST') {
    if (!auth(req)) return json(res, 401, { detail: '未登录' });
    const b = await readBody(req);
    return json(res, 200, createApiKey(b.scope === 'write' ? 'write' : 'read', String(b.note || '')));
  }
  if (p.startsWith('/api/keys/') && method === 'DELETE') {
    if (!auth(req)) return json(res, 401, { detail: '未登录' });
    const id = safeDecode(p.split('/')[3]);
    if (!id) return json(res, 400, { detail: '参数非法' });
    const r = db.prepare('UPDATE api_key SET revoked=1 WHERE id=?').run(id);
    if (!r.changes) return json(res, 404, { detail: 'Key 不存在' });
    audit('api', 'revoke_key', 'api_key', id);
    return json(res, 200, { revoked: 1 });
  }

  // ===== 技能管理 =====
  if (p === '/api/skills' && method === 'GET') {
    if (!auth(req)) return json(res, 401, { detail: '未登录' });
    return json(res, 200, db.prepare('SELECT * FROM skills ORDER BY updated_at DESC').all());
  }
  if (p === '/api/skills' && method === 'POST') {
    if (!auth(req)) return json(res, 401, { detail: '未登录' });
    const b = await readBody(req);
    const sname = String(b.name || '').toLowerCase().trim();
    if (!isValidSkillName(sname)) return json(res, 400, { detail: '技能名不合法（需 3-64 位小写字母/数字/连字符）' });
    if (db.prepare('SELECT 1 FROM skills WHERE name=?').get(sname)) return json(res, 409, { detail: '同名技能已存在' });
    const content = String(b.content || '');
    const id = 's_' + crypto.randomBytes(8).toString('hex');
    const source_sha = sha(content);
    db.prepare('INSERT INTO skills (id,name,description,content,status,source_sha,origin,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(id, sname, String(b.description || ''), content, String(b.status || 'active'), source_sha, String(b.origin || 'manual'), now(), now());
    const aid = pipeline.insertAuditAndUndo(String(b.origin || 'manual'), 'create_skill', 'skills', id, { name: sname }, { type: 'add', created: [{ table: 'skills', record_id: id }] });
    return json(res, 200, { id, audit_id: aid, name: sname, source_sha });
  }
  if (p.startsWith('/api/skills/') && method === 'PATCH') {
    if (!auth(req)) return json(res, 401, { detail: '未登录' });
    const id = safeDecode(p.split('/')[3]);
    const b = await readBody(req);
    const cur = db.prepare('SELECT * FROM skills WHERE id=?').get(id);
    if (!cur) return json(res, 404, { detail: '技能不存在' });
    const sets = [], vals = [];
    if (b.name !== undefined) {
      const nn = String(b.name || '').toLowerCase().trim();
      if (!isValidSkillName(nn)) return json(res, 400, { detail: '技能名不合法' });
      if (db.prepare('SELECT 1 FROM skills WHERE name=? AND id!=?').get(nn, id)) return json(res, 409, { detail: '同名技能已存在' });
      sets.push('name=?'); vals.push(nn);
    }
    ['description', 'content', 'status'].forEach(k => { if (b[k] !== undefined) { sets.push(k + '=?'); vals.push(String(b[k])); } });
    if (sets.length) {
      if (b.content !== undefined) { sets.push('source_sha=?'); vals.push(sha(String(b.content))); }
      db.prepare(`UPDATE skills SET ${sets.join(',')},updated_at=? WHERE id=?`).run(...vals, now(), id);
    }
    return json(res, 200, { updated: sets.length });
  }
  if (p.startsWith('/api/skills/') && method === 'DELETE') {
    if (!auth(req)) return json(res, 401, { detail: '未登录' });
    const id = safeDecode(p.split('/')[3]);
    const cur = db.prepare('SELECT id,name FROM skills WHERE id=?').get(id);
    if (!cur) return json(res, 404, { detail: '技能不存在' });
    db.prepare('DELETE FROM skills WHERE id=?').run(id);
    audit('api', 'delete_skill', 'skills', id, { name: cur.name });
    return json(res, 200, { deleted: 1 });
  }

  // ===== 兼容只读同步状态（D1：服务器唯一真源，不再开放 push 写入旁路） =====
  if (p === '/api/sync/pending' && method === 'GET') {
    if (!auth(req)) return json(res, 401, { detail: '未登录' });
    return json(res, 200, []);
  }

  // ===== Remote MCP =====
  if (p === '/api/mcp') return await mcpHandler.handleHttp(req, res, u);

  // ===== 个人微信 iLink & 主动推送 =====
  if (p === '/api/wechat/status' && method === 'GET') { if (!auth(req)) return json(res, 401, { detail: '未登录' }); return json(res, 200, wechatManager.getStatus()); }
  if (p === '/api/wechat/qr/start' && method === 'POST') {
    if (!auth(req)) return json(res, 401, { detail: '未登录' });
    try { return json(res, 200, await wechatManager.startQrLogin()); } catch (e) { return json(res, 502, { ok: false, detail: String(e.message || e) }); }
  }
  if (p === '/api/wechat/qr/status' && method === 'GET') {
    if (!auth(req)) return json(res, 401, { detail: '未登录' });
    try { return json(res, 200, await wechatManager.pollQrStatus(u.searchParams.get('qrcode') || '')); } catch (e) { return json(res, 502, { ok: false, detail: String(e.message || e) }); }
  }
  if (p === '/api/wechat/toggle' && method === 'POST') {
    if (!auth(req)) return json(res, 401, { detail: '未登录' });
    const b = await readBody(req); const en = b.enabled ? 1 : 0;
    wechatManager.saveConfig({ enabled: en, status: en ? 'online' : 'paused' });
    if (en) wechatManager.startPollLoop(); else wechatManager.stopPollLoop();
    return json(res, 200, wechatManager.getStatus());
  }
  if (p === '/api/wechat/logout' && method === 'POST') {
    if (!auth(req)) return json(res, 401, { detail: '未登录' });
    wechatManager.stopPollLoop();
    wechatManager.saveConfig({ enabled: 0, bot_token: '', ilink_bot_id: '', ilink_user_id: '', get_updates_buf: '', context_token: '', status: 'unbound', last_error: '' });
    return json(res, 200, wechatManager.getStatus());
  }
  if (p === '/api/wechat/test' && method === 'POST') {
    if (!auth(req)) return json(res, 401, { detail: '未登录' });
    const b = await readBody(req);
    return json(res, 200, await wechatManager.pushProactiveText(String(b.text || '【潮汐】测试推送成功，个人微信大管家已在线。').trim(), 'manual_test', '', '手动测试推送'));
  }
  if (p === '/api/proactive/jobs' && method === 'GET') { if (!auth(req)) return json(res, 401, { detail: '未登录' }); return json(res, 200, wechatManager.listJobs()); }
  if (p === '/api/proactive/jobs' && method === 'POST') {
    if (!auth(req)) return json(res, 401, { detail: '未登录' });
    try { return json(res, 200, wechatManager.upsertJob(await readBody(req))); } catch (e) { return json(res, 400, { detail: String(e.message || e) }); }
  }
  if (p.startsWith('/api/proactive/jobs/') && p.endsWith('/run') && method === 'POST') {
    if (!auth(req)) return json(res, 401, { detail: '未登录' });
    const id = safeDecode(p.split('/')[4]);
    try { return json(res, 200, await wechatManager.runJobNow(id)); } catch (e) { return json(res, 400, { ok: false, detail: String(e.message || e) }); }
  }
  if (p.startsWith('/api/proactive/jobs/') && method === 'PATCH') {
    if (!auth(req)) return json(res, 401, { detail: '未登录' });
    const id = safeDecode(p.split('/')[4]);
    try { return json(res, 200, wechatManager.upsertJob(await readBody(req), id)); } catch (e) { return json(res, 400, { detail: String(e.message || e) }); }
  }
  if (p.startsWith('/api/proactive/jobs/') && method === 'DELETE') {
    if (!auth(req)) return json(res, 401, { detail: '未登录' });
    const id = safeDecode(p.split('/')[4]);
    return wechatManager.deleteJob(id) ? json(res, 200, { deleted: 1 }) : json(res, 404, { detail: '任务不存在' });
  }
  if (p === '/api/proactive/logs' && method === 'GET') { if (!auth(req)) return json(res, 401, { detail: '未登录' }); return json(res, 200, wechatManager.listLogs(u.searchParams.get('limit') || '30')); }

  // ===== 开放 API（X-API-Key，全部走 pipeline.commitWrite） =====
  if (p.startsWith('/api/external/v1/')) {
    const seg = p.split('/').filter(Boolean);
    const t = normalizeTableName(safeDecode(seg[3]));
    const rid = seg[4] !== undefined ? safeDecode(seg[4]) : undefined;
    if (seg[4] !== undefined && rid === null) return json(res, 400, { detail: '路径参数非法' });
    if (!t || !TABLES.includes(t)) return json(res, 400, { detail: '未知表' });
    const scope = apiKeyScope(req);
    if (!scope) return json(res, 401, { detail: '缺少或无效 X-API-Key' });
    if (method === 'GET' && !rid) {
      const pg = clampPagination(u.searchParams.get('page'), u.searchParams.get('size'));
      return json(res, 200, listRecords(t, { page: pg.page, size: pg.size, sort: u.searchParams.get('sort'), order: u.searchParams.get('order') || 'desc' }));
    }
    if (method === 'GET' && rid) {
      const row = db.prepare(`SELECT * FROM ${q(t)} WHERE record_id=?`).get(rid);
      return row ? json(res, 200, Object.assign({}, row, { _id: row.record_id })) : json(res, 404, { detail: '记录不存在' });
    }
    if (scope !== 'write') return json(res, 403, { detail: '该 Key 无写权限' });
    if (method === 'POST' && !rid) {
      const r = pipeline.commitWrite({ op: 'add', table: t, fields: await readBody(req), actor: 'external', saveUndo: false });
      return r.ok ? json(res, 200, r) : json(res, 400, { detail: r.error, errors: r.errors });
    }
    if (method === 'PATCH' && rid) {
      const r = pipeline.commitWrite({ op: 'update', table: t, record_id: rid, fields: await readBody(req), actor: 'external', saveUndo: false });
      if (!r.ok) return json(res, r.notFound ? 404 : 400, { detail: r.error, errors: r.errors });
      return json(res, 200, r);
    }
    if (method === 'DELETE' && rid) {
      const r = pipeline.commitWrite({ op: 'delete', table: t, record_id: rid, actor: 'external', saveUndo: false });
      if (!r.ok) return json(res, r.notFound ? 404 : 400, { detail: r.error });
      return json(res, 200, r);
    }
  }

  // ===== 业务 API（JWT，全部走 pipeline.commitWrite） =====
  if (p.startsWith('/api/v1/')) {
    if (!auth(req)) return json(res, 401, { detail: '未登录' });
    if (p === '/api/v1/meta/tables' && method === 'GET') return json(res, 200, metaTables());
    if (p === '/api/v1/plan-tracking' && method === 'GET') return json(res, 200, computePlanTracking());
    if (p === '/api/v1/kickoff' && method === 'GET') return json(res, 200, computeKickoff());
    if (p === '/api/v1/review' && method === 'GET') return json(res, 200, computeReview());
    if (p === '/api/v1/health' && method === 'GET') return json(res, 200, computeDataHealth(db, dateToday()));
    if (p === '/api/v1/audit' && method === 'GET') {
      const lim = Math.min(200, Math.max(1, parseInt(u.searchParams.get('limit') || '50', 10) || 50));
      return json(res, 200, db.prepare('SELECT id,ts,actor,action,table_name,record_id,detail FROM audit_log ORDER BY id DESC LIMIT ?').all(lim));
    }
    if (p === '/api/v1/stats' && method === 'GET') {
      const s = {};
      TABLES.forEach(x => { s[x] = db.prepare(`SELECT count(*) n FROM ${q(x)}`).get().n; });
      s.health = computeDataHealth(db, dateToday());
      return json(res, 200, s);
    }
    // 收集箱一键转为任务
    const convMatch = p.match(/^\/api\/v1\/inbox\/([^/]+)\/convert$/);
    if (convMatch && method === 'POST') {
      const inboxId = safeDecode(convMatch[1]);
      const b = await readBody(req);
      const r = convertInboxToTask(inboxId, b.task_fields || b || {}, 'web', true);
      if (!r.ok) return json(res, r.notFound ? 404 : 400, { detail: r.error });
      return json(res, 200, r);
    }

    const seg = p.split('/').filter(Boolean); // api v1 [table] [rid?]
    const t = normalizeTableName(safeDecode(seg[2]));
    const rid = seg[3] !== undefined ? safeDecode(seg[3]) : undefined;
    if (seg[3] !== undefined && rid === null) return json(res, 400, { detail: '路径参数非法' });
    if (!t || !TABLES.includes(t)) return json(res, 400, { detail: '未知表' });

    if (method === 'GET' && !rid) {
      let filters = null;
      try { filters = u.searchParams.get('filters') ? JSON.parse(u.searchParams.get('filters')) : null; }
      catch (_) { return json(res, 400, { detail: 'filters 非法' }); }
      const pg = clampPagination(u.searchParams.get('page'), u.searchParams.get('size'));
      return json(res, 200, listRecords(t, {
        page: pg.page, size: pg.size,
        keyword: u.searchParams.get('keyword') || '',
        sort: u.searchParams.get('sort'), order: u.searchParams.get('order') || 'desc', filters
      }));
    }
    if (method === 'GET' && rid) {
      const row = db.prepare(`SELECT * FROM ${q(t)} WHERE record_id=?`).get(rid);
      return row ? json(res, 200, Object.assign({}, row, { _id: row.record_id })) : json(res, 404, { detail: '记录不存在' });
    }
    if (method === 'POST' && !rid) {
      const r = pipeline.commitWrite({ op: 'add', table: t, fields: await readBody(req), actor: 'web', saveUndo: false });
      return r.ok ? json(res, 200, r) : json(res, 400, { detail: r.error, errors: r.errors });
    }
    if (method === 'PATCH' && rid) {
      const r = pipeline.commitWrite({ op: 'update', table: t, record_id: rid, fields: await readBody(req), actor: 'web', saveUndo: false });
      if (!r.ok) return json(res, r.notFound ? 404 : 400, { detail: r.error, errors: r.errors });
      return json(res, 200, r);
    }
    if (method === 'DELETE' && rid) {
      const r = pipeline.commitWrite({ op: 'delete', table: t, record_id: rid, actor: 'web', saveUndo: false });
      if (!r.ok) return json(res, r.notFound ? 404 : 400, { detail: r.error });
      return json(res, 200, r);
    }
    if (method === 'POST' && rid === 'batch') {
      const b = await readBody(req), ops = b.ops || [];
      if (!Array.isArray(ops) || ops.length > 100) return json(res, 400, { detail: 'ops 非法' });
      const results = ops.map(op => {
        if (op.op === 'add') return pipeline.commitWrite({ op: 'add', table: t, fields: op.fields || {}, actor: 'batch', saveUndo: false });
        if (op.op === 'update') return pipeline.commitWrite({ op: 'update', table: t, record_id: op.record_id, fields: op.fields || {}, actor: 'batch', saveUndo: false });
        if (op.op === 'delete') return pipeline.commitWrite({ op: 'delete', table: t, record_id: op.record_id, actor: 'batch', saveUndo: false });
        return { ok: false, error: '未知 op' };
      });
      return json(res, 200, { count: results.length, ok: results.every(x => x.ok), results });
    }
  }

  // ===== Agent 服务端历史持久化（刷新/换设备不丢上下文与撤销按钮） =====
  if (p === '/api/agent/history' && method === 'GET') {
    if (!auth(req)) return json(res, 401, { detail: '未登录' });
    const sid = String(u.searchParams.get('session_id') || 'web-main').slice(0, 64);
    const lim = Math.min(100, Math.max(1, parseInt(u.searchParams.get('limit') || '50', 10) || 50));
    return json(res, 200, { session_id: sid, items: wechatManager.loadHistory('web', sid, lim) });
  }
  if (p === '/api/agent/history' && method === 'DELETE') {
    if (!auth(req)) return json(res, 401, { detail: '未登录' });
    const sid = String(u.searchParams.get('session_id') || 'web-main').slice(0, 64);
    wechatManager.clearHistory('web', sid);
    return json(res, 200, { ok: true });
  }

  // ===== Agent 对话（统一多轮 Tool-Use + SSE 流式 + 服务端持久化历史 + 持久化幂等） =====
  if ((p === '/api/agent/chat' || p === '/api/agent/chat/stream') && method === 'POST') {
    if (!auth(req)) return json(res, 401, { detail: '未登录' });
    const b = await readBody(req);
    const message = String(b.message || '').trim();
    if (!message) return json(res, 400, { detail: '消息不能为空' });
    const isStream = p === '/api/agent/chat/stream';
    const sid = String(b.session_id || 'web-main').slice(0, 64);
    const serverHist = Array.isArray(b.history) && b.history.length ? b.history : wechatManager.loadHistory('web', sid, 24);
    const reqBody = Object.assign({}, b, { history: serverHist, channel: 'web' });

    const writeSSE = (eventName, payload) => {
      if (res.writableEnded) return;
      try { res.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`); } catch (_) {}
    };
    const beginSSE = () => {
      if (res.headersSent) return;
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no',
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-API-Key'
      });
    };

    if (isStream) beginSSE();
    try {
      const out = await processAgentChat(reqBody, message, isStream ? writeSSE : null);
      if (!out.idempotent_replay && b.persist_history !== false) {
        const body = out.body || {};
        wechatManager.appendHistory('web', sid, 'me', message, null, null, null);
        wechatManager.appendHistory('web', sid, 'ai', body.reply || '', body.data && body.data.recent, body.data && body.data.pending_action, {
          ok: body.ok, intent: body.intent, audit_ids: body.audit_ids || [], undoable: !!body.undoable,
          need_confirm: !!body.need_confirm, preview: body.preview || null,
          confirm_call: body.data && body.data.confirm_call ? body.data.confirm_call : null
        });
      }
      if (isStream) { writeSSE('done', out.body); return res.end(); }
      return json(res, out.code, out.body);
    } catch (e) {
      if (isStream) { writeSSE('error', { detail: String(e.message || e) }); return res.end(); }
      throw e;
    }
  }

  // ===== 撤销（读取完整 undo_snapshots，不截断） =====
  if (p === '/api/agent/undo' && method === 'POST') {
    if (!auth(req)) return json(res, 401, { detail: '未登录' });
    const b = await readBody(req);
    const rawList = Array.isArray(b.audit_ids) ? b.audit_ids : (b.audit_id !== undefined ? [b.audit_id] : []);
    const aids = rawList.map(x => parseInt(x, 10)).filter(x => Number.isFinite(x));
    if (!aids.length) return json(res, 400, { detail: '缺少有效的 audit_id' });
    const out = performUndo(aids, !Array.isArray(b.audit_ids));
    return json(res, out.code, out.body);
  }

  if (p === '/api/ai/actions/top3' && method === 'POST') {
    if (!auth(req)) return json(res, 401, { detail: '未登录' });
    return json(res, 200, { 最关键3件: computeTop3().关键3件 });
  }

  return json(res, 404, { detail: 'Not Found' });
}

const server = http.createServer((req, res) => {
  if (rateLimited(req)) return json(res, 429, { detail: '请求过于频繁' });
  handle(req, res).catch(e => {
    const code = (e && e.statusCode >= 400 && e.statusCode < 500) ? e.statusCode : 500;
    console.error('[server error]', e);
    json(res, code, { detail: code === 500 ? '服务内部错误' : String(e.message || e) });
  });
});

server.listen(PORT, HOST, () => {
  console.log(`Tide WorkBoard v2 (schema v${SCHEMA_VERSION}) listening on http://${HOST}:${PORT} (db=${DB_PATH})`);
});

process.on('SIGTERM', () => { wechatManager.stopAll(); server.close(() => process.exit(0)); });
process.on('SIGINT', () => { wechatManager.stopAll(); server.close(() => process.exit(0)); });
