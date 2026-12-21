#!/usr/bin/env node
/* WorkBoard API —— Node 22 单文件后端（零 npm 依赖，内置 node:sqlite）
 * 适配服务器 Python 3.6 无法跑 FastAPI 的现实；功能与 Python 版一致。
 */
'use strict';
const http = require('http');
const crypto = require('crypto');
const dns = require('dns');
const net = require('net');
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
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

const TABLES = ['task','review','milestone','time','week','log','inbox','subtask'];
const LABELS = {task:'任务表',review:'复盘表',milestone:'阶段表',time:'时间表',
  week:'周计划表',log:'留痕表',inbox:'收集箱',subtask:'子任务表'};
const META_COLS = new Set(['record_id','_created_at','_updated_at','_origin',
  '_sync_status','_content_hash','_placeholder']);

const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode=WAL');

function now(){ return new Date().toISOString().replace(/\.\d{3}Z$/,'Z'); }
function q(n){ return '"' + String(n).replace(/"/g,'""') + '"'; }
function cols(table){
  return db.prepare(`PRAGMA table_info(${q(table)})`).all().map(r=>r.name);
}
function sha(s){ return crypto.createHash('sha256').update(s).digest('hex'); }
function safeEqual(a, b){
  const ba = Buffer.from(String(a||'')), bb = Buffer.from(String(b||''));
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}
function safeDecode(s){
  try { return decodeURIComponent(String(s||'')); } catch(e) { return null; }
}

// ---------- 本地时区日期工具（默认 Asia/Shanghai，不受宿主机 UTC 影响） ----------
function tzParts(date){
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
function localDateStr(date){
  const p = tzParts(date);
  return `${p.year}-${p.month}-${p.day}`;
}
function localTimeHM(date){
  const p = tzParts(date);
  return `${p.hour}:${p.minute}`;
}
function addDaysStr(ymd, deltaDays){
  const [y, m, d] = String(ymd).slice(0,10).split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  return dt.toISOString().slice(0, 10);
}
function diffDaysStr(aYmd, bYmd){
  const [ya, ma, da] = String(aYmd).slice(0,10).split('-').map(Number);
  const [yb, mb, db] = String(bYmd).slice(0,10).split('-').map(Number);
  return Math.round((Date.UTC(ya, ma - 1, da) - Date.UTC(yb, mb - 1, db)) / 86400000);
}
function weekdayStr(ymd){
  const [y, m, d] = String(ymd).slice(0,10).split('-').map(Number);
  return ['周日','周一','周二','周三','周四','周五','周六'][new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
}
function nextMonthFirst(year, month){
  const y = month >= 12 ? year + 1 : year;
  const m = month >= 12 ? 1 : month + 1;
  return `${y}-${String(m).padStart(2,'0')}-01`;
}
function dateToday(){ return localDateStr(new Date()); }
function dateTomorrow(){ return addDaysStr(dateToday(), 1); }
function normalizeRelDate(v){
  const s = String(v==null?'':v).trim();
  if (!s) return s;
  if (s === '今天' || s === '今日') return dateToday()+'T00:00:00Z';
  if (s === '明天' || s === '明日') return dateTomorrow()+'T00:00:00Z';
  if (s === '后天') return addDaysStr(dateToday(), 2)+'T00:00:00Z';
  if (s === '昨天' || s === '昨日') return addDaysStr(dateToday(), -1)+'T00:00:00Z';
  if (s === '前天') return addDaysStr(dateToday(), -2)+'T00:00:00Z';
  if (!/T/.test(s) && /^\d{4}-\d{1,2}-\d{1,2}/.test(s)) {
    const m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
    return `${m[1]}-${m[2].padStart(2,'0')}-${m[3].padStart(2,'0')}T00:00:00Z`;
  }
  return s;
}
function normalizeTableName(raw){
  const s = String(raw||'').trim();
  const low = s.toLowerCase();
  const map = {
    task:'task', tasks:'task', '任务':'task', '任务表':'task',
    time:'time', times:'time', '时间':'time', '时间表':'time', '时间记录':'time',
    inbox:'inbox', inboxes:'inbox', '收集':'inbox', '收集箱':'inbox',
    review:'review', reviews:'review', '复盘':'review', '复盘表':'review',
    week:'week', weeks:'week', '周计划':'week', '周计划表':'week',
    milestone:'milestone', milestones:'milestone', '阶段':'milestone', '阶段表':'milestone',
    log:'log', logs:'log', '日志':'log', '留痕':'log', '留痕表':'log',
    subtask:'subtask', subtasks:'subtask', '子任务':'subtask', '子任务表':'subtask'
  };
  return map[low] || map[s] || low;
}

// ---------- 启动自动迁移：兼容线上 5 列空壳 subtask 表及补齐 field_meta ----------
const SUBTASK_SCHEMA = [
  { name: '子项名称', type: 'text', sqlType: 'TEXT' },
  { name: '状态', type: 'select', sqlType: 'TEXT', options: [
    { id:'st_todo', text:'待办', style:18 },
    { id:'st_doing', text:'进行中', style:20 },
    { id:'st_done', text:'已完成', style:26 }
  ]},
  { name: '优先级', type: 'select', sqlType: 'TEXT', options: [
    { id:'st_p0', text:'P0', style:14 },
    { id:'st_p1', text:'P1', style:2 },
    { id:'st_p2', text:'P2', style:16 }
  ]},
  { name: '计划日', type: 'date', sqlType: 'TEXT' },
  { name: '到期日', type: 'date', sqlType: 'TEXT' },
  { name: '负责人', type: 'text', sqlType: 'TEXT' },
  { name: '排序', type: 'number', sqlType: 'REAL' },
  { name: '备注', type: 'text', sqlType: 'TEXT' },
  { name: '父任务ID', type: 'text', sqlType: 'TEXT' },
  { name: '父任务名称', type: 'text', sqlType: 'TEXT' },
];
const SUBTASK_META_DDL = [
  ['_created_at', 'TEXT'],
  ['_updated_at', 'TEXT'],
  ['_origin', "TEXT DEFAULT 'local'"],
  ['_sync_status', "TEXT DEFAULT 'synced'"],
  ['_content_hash', 'TEXT'],
];
function ensureSubtaskMigration(){
  try {
    const colDefs = SUBTASK_SCHEMA.map(f => `${q(f.name)} ${f.sqlType}`).concat(
      SUBTASK_META_DDL.map(([k, t]) => `${q(k)} ${t}`)
    );
    db.exec(`CREATE TABLE IF NOT EXISTS "subtask" (record_id TEXT PRIMARY KEY, ${colDefs.join(', ')})`);
    const existing = new Set(cols('subtask'));
    SUBTASK_SCHEMA.forEach(f => {
      if (!existing.has(f.name)) db.exec(`ALTER TABLE "subtask" ADD COLUMN ${q(f.name)} ${f.sqlType}`);
    });
    SUBTASK_META_DDL.forEach(([k, t]) => {
      if (!existing.has(k)) db.exec(`ALTER TABLE "subtask" ADD COLUMN ${q(k)} ${t}`);
    });
    db.exec(`CREATE TABLE IF NOT EXISTS field_meta (table_name TEXT, field_name TEXT, field_type TEXT, options_json TEXT, PRIMARY KEY(table_name, field_name))`);
    const ins = db.prepare('INSERT OR IGNORE INTO field_meta (table_name,field_name,field_type,options_json) VALUES (?,?,?,?)');
    SUBTASK_SCHEMA.forEach(f => {
      ins.run('subtask', f.name, f.type, f.options ? JSON.stringify(f.options) : null);
    });
  } catch(e) {
    console.error('subtask 启动迁移失败:', e.message);
  }
}
function ensureSyncQueueColumns(){
  try {
    const existing = new Set(cols('sync_queue'));
    if (existing.size) {
      if (!existing.has('attempts')) db.exec('ALTER TABLE sync_queue ADD COLUMN attempts INTEGER DEFAULT 0');
      if (!existing.has('last_error')) db.exec('ALTER TABLE sync_queue ADD COLUMN last_error TEXT');
    }
  } catch(e) {}
}
ensureSubtaskMigration();
ensureSyncQueueColumns();

// ---------- 统一字段归一化（时间/时长/优先级/状态/完成时间） ----------
function normClock(v){
  let s=String(v==null?'':v).trim();
  if(!s) return '';
  let m=s.match(/(上午|早上|早晨|中午|下午|晚上|傍晚|凌晨)?\s*(\d{1,2})\s*[:：点]\s*(\d{1,2})?\s*(半|分)?/);
  if(m){
    let h=parseInt(m[2],10), mi=m[3]?parseInt(m[3],10):(m[4]==='半'?30:0);
    const ap=m[1]||'';
    if((ap==='下午'||ap==='晚上'||ap==='傍晚') && h<12) h+=12;
    if(ap==='凌晨' && h===12) h=0;
    if(ap==='中午' && h<11) h+=12;
    if(h>=0&&h<24&&mi<60) return String(h).padStart(2,'0')+':'+String(mi).padStart(2,'0');
  }
  m=s.match(/^(\d{3,4})$/);
  if(m){
    const n=m[1].padStart(4,'0');
    const h=parseInt(n.slice(0,2),10), mi=parseInt(n.slice(2),10);
    if(h<24&&mi<60) return n.slice(0,2)+':'+n.slice(2);
  }
  return s;
}
function parseCnNumber(str){
  if (str == null) return NaN;
  const s = String(str).trim();
  if (!s) return NaN;
  if (/^\d+(?:\.\d+)?$/.test(s)) return parseFloat(s);
  if (s === '半') return 0.5;
  const map = {'零':0,'〇':0,'一':1,'二':2,'两':2,'三':3,'四':4,'五':5,'六':6,'七':7,'八':8,'九':9};
  if (s.includes('十')) {
    const parts = s.split('十');
    if (parts.length === 2) {
      const tens = parts[0] === '' ? 1 : (map[parts[0]] !== undefined ? map[parts[0]] : NaN);
      const ones = parts[1] === '' ? 0 : (map[parts[1]] !== undefined ? map[parts[1]] : NaN);
      if (!isNaN(tens) && !isNaN(ones)) return tens * 10 + ones;
    }
  }
  if (map[s] !== undefined) return map[s];
  return NaN;
}
function normDuration(v){
  if (v === null || v === undefined) return null;
  if (typeof v === 'number') return Number.isFinite(v) ? Math.round(v) : null;
  const s = String(v).trim();
  if (!s) return null;
  if (/^\d+(?:\.\d+)?$/.test(s)) return Math.round(parseFloat(s));
  let m = s.match(/([一二两三四\d]+)\s*刻钟?/);
  if (m) {
    const k = parseCnNumber(m[1]);
    if (!isNaN(k)) return Math.round(k * 15);
  }
  const numTok = '(?:\\d+(?:\\.\\d+)?|[一二两三四五六七八九十]+|半)';
  m = s.match(new RegExp(`(${numTok})\\s*个?半\\s*(?:小?时|h)`, 'i'));
  if (m) {
    const h = parseCnNumber(m[1]);
    if (!isNaN(h)) return Math.round((h + 0.5) * 60);
  }
  m = s.match(new RegExp(`(${numTok})\\s*(?:个?小时|时|h)\\s*半`, 'i'));
  if (m) {
    const h = parseCnNumber(m[1]);
    if (!isNaN(h)) return Math.round((h + 0.5) * 60);
  }
  m = s.match(new RegExp(`(${numTok})\\s*(?:个?小时|时|h)\\s*(?:零|又)?\\s*(${numTok})\\s*(?:分钟?|mins?|m)?`, 'i'));
  if (m) {
    const h = parseCnNumber(m[1]), mi = parseCnNumber(m[2]);
    if (!isNaN(h) && !isNaN(mi)) return Math.round(h * 60 + mi);
  }
  m = s.match(new RegExp(`(${numTok})\\s*(?:个?小时|时|hrs?|h)`, 'i'));
  if (m) {
    const h = parseCnNumber(m[1]);
    if (!isNaN(h)) return Math.round(h * 60);
  }
  m = s.match(new RegExp(`(${numTok})\\s*(?:分钟?|mins?|m)`, 'i'));
  if (m) {
    const mi = parseCnNumber(m[1]);
    if (!isNaN(mi)) return Math.round(mi);
  }
  return null;
}
function clockToMinutes(v){
  const s = normClock(v);
  const m = String(s||'').match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  const h = parseInt(m[1], 10), mi = parseInt(m[2], 10);
  if (h < 0 || h > 23 || mi < 0 || mi > 59) return null;
  return h * 60 + mi;
}
function calcDurationFromRange(startVal, endVal){
  const a = clockToMinutes(startVal), b = clockToMinutes(endVal);
  if (a === null || b === null) return null;
  return b > a ? (b - a) : null;
}
function normPriority(v){
  if (v === null || v === undefined) return v;
  const s = String(v).trim();
  if (!s) return s;
  if (/^(p\s*0|p0级|高|紧急|非常紧急|重要且紧急|最高|urgent|high)$/i.test(s)) return 'P0';
  if (/^(p\s*1|p1级|中|普通|中等|一般|重要|medium|normal)$/i.test(s)) return 'P1';
  if (/^(p\s*2|p2级|低|次要|较低|low)$/i.test(s)) return 'P2';
  return s;
}
function normalizeRecord(table, biz, c, isAdd, existing){
  if (biz['优先级'] !== undefined && biz['优先级'] !== '') {
    biz['优先级'] = normPriority(biz['优先级']);
  }
  if (table === 'task') {
    if (isAdd && (biz['状态'] === undefined || String(biz['状态']).trim() === '')) {
      biz['状态'] = '待办';
    }
    if (biz['状态'] === '已完成' && c.includes('完成时间')) {
      const hasNew = biz['完成时间'] !== undefined && String(biz['完成时间']).trim() !== '';
      const hasOld = existing && existing['完成时间'] !== undefined && existing['完成时间'] !== null && String(existing['完成时间']).trim() !== '';
      if (!hasNew && !hasOld) biz['完成时间'] = localTimeHM();
    }
    ['开始时间','计划时间','计划时段','实际时段'].forEach(k => {
      if (biz[k] !== undefined && biz[k] !== '') biz[k] = normClock(biz[k]);
    });
  }
  if (table === 'time') {
    ['开始时间','结束时间'].forEach(k => {
      if (biz[k] !== undefined && biz[k] !== '') biz[k] = normClock(biz[k]);
    });
    const effStart = biz['开始时间'] !== undefined ? biz['开始时间'] : (existing ? existing['开始时间'] : '');
    const effEnd = biz['结束时间'] !== undefined ? biz['结束时间'] : (existing ? existing['结束时间'] : '');
    if (biz['时长'] !== undefined) {
      if (biz['时长'] === '') {
        const calc = calcDurationFromRange(effStart, effEnd);
        if (calc !== null) biz['时长'] = calc;
        else delete biz['时长'];
      } else {
        const parsed = normDuration(biz['时长']);
        if (parsed !== null) biz['时长'] = parsed;
        else {
          const calc = calcDurationFromRange(effStart, effEnd);
          if (calc !== null) biz['时长'] = calc;
          else delete biz['时长'];
        }
      }
    } else if (isAdd || biz['开始时间'] !== undefined || biz['结束时间'] !== undefined) {
      const existingDur = existing && existing['时长'] !== null && existing['时长'] !== undefined && existing['时长'] !== '' ? normDuration(existing['时长']) : null;
      if (isAdd || existingDur === null) {
        const calc = calcDurationFromRange(effStart, effEnd);
        if (calc !== null) biz['时长'] = calc;
      }
    }
  }
  return biz;
}

// ---------- JWT (HS256, 内置 crypto) ----------
function b64url(buf){ return Buffer.from(buf).toString('base64url'); }
function signJWT(){
  const header = b64url(JSON.stringify({alg:'HS256',typ:'JWT'}));
  const payload = b64url(JSON.stringify({sub:'admin',
    exp: Math.floor(Date.now()/1000)+JWT_TTL_H*3600,
    iat: Math.floor(Date.now()/1000)}));
  const sig = b64url(crypto.createHmac('sha256',JWT_SECRET)
    .update(header+'.'+payload).digest());
  return header+'.'+payload+'.'+sig;
}
function verifyJWT(token){
  try{
    const [h,p,s] = token.split('.');
    if (!h || !p || !s) return false;
    const expect = b64url(crypto.createHmac('sha256',JWT_SECRET).update(h+'.'+p).digest());
    if (!safeEqual(s, expect)) return false;
    const payload = JSON.parse(Buffer.from(p,'base64url').toString());
    return payload.sub === 'admin' && payload.exp > Date.now()/1000;
  }catch(e){ return false; }
}
function checkPwd(pwd){
  if (ADMIN_HASH){
    const [salt, hex] = ADMIN_HASH.replace(/^pbkdf2\$/,'').split('$');
    const calc = crypto.pbkdf2Sync(pwd, Buffer.from(salt,'hex'), 200000, 32, 'sha256').toString('hex');
    return safeEqual(calc, hex);
  }
  return safeEqual(pwd, ADMIN_PASSWORD);
}

// ---------- 响应工具 ----------
function json(res, code, data){
  res.writeHead(code, {'Content-Type':'application/json; charset=utf-8',
    'Access-Control-Allow-Origin':'*',
    'Access-Control-Allow-Headers':'Content-Type, Authorization, X-API-Key',
    'Access-Control-Allow-Methods':'GET,POST,PATCH,DELETE,OPTIONS'});
  res.end(JSON.stringify(data));
}
function readBody(req){
  return new Promise((resolve,reject)=>{
    let buf='';
    let tooLarge=false;
    req.on('data',c=>{
      buf+=c;
      if(buf.length>5e6 && !tooLarge){
        tooLarge=true;
        const err=new Error('请求体过大'); err.statusCode=413;
        req.destroy(); reject(err);
      }
    });
    req.on('end',()=>{
      if(tooLarge) return;
      try{ resolve(buf?JSON.parse(buf):{}); }
      catch(e){ const err=new Error('请求体 JSON 格式错误'); err.statusCode=400; reject(err); }
    });
    req.on('error',e=>{ if(!tooLarge) reject(e); });
  });
}
function auth(req){
  const m = (req.headers.authorization||'').match(/^Bearer\s+(.+)$/i);
  return m && verifyJWT(m[1]);
}
function apiKeyScope(req){
  const k = req.headers['x-api-key'];
  if (!k) return null;
  const row = db.prepare('SELECT scope,revoked FROM api_key WHERE key_hash=?').get(sha(k));
  return row && !row.revoked ? row.scope : null;
}
function audit(actor, action, table, rid, detail){
  db.prepare('INSERT INTO audit_log (ts,actor,action,table_name,record_id,detail) VALUES (?,?,?,?,?,?)')
    .run(now(), actor, action, table, rid, detail||'');
}
function enqueue(table, rid, op, payload){
  db.prepare('INSERT INTO sync_queue (ts,table_name,record_id,op,payload,status) VALUES (?,?,?,?,?,\'pending\')')
    .run(now(), table, rid, op, JSON.stringify(payload));
}
function bizHash(biz){
  return sha(JSON.stringify(Object.fromEntries(Object.entries(biz).sort())));
}
function clampPagination(rawPage, rawSize){
  const p = parseInt(rawPage, 10);
  const s = parseInt(rawSize, 10);
  return {
    page: Number.isFinite(p) && p >= 1 ? p : 1,
    size: Number.isFinite(s) ? Math.min(500, Math.max(1, s)) : 200
  };
}

// ---------- CRUD ----------
function listRecords(table, opt){
  const c = cols(table);
  const where = [], params = [];
  Object.entries(opt.filters||{}).forEach(([k,v])=>{
    if (!c.includes(k)) return;
    if (v && typeof v==='object' && v.op){
      if (v.op === 'date_eq') {
        where.push(`substr(${q(k)},1,10) = ?`);
        params.push(String(v.value||'').slice(0,10));
        return;
      }
      if (v.op === 'date_gte') {
        where.push(`substr(${q(k)},1,10) >= ?`);
        params.push(String(v.value||'').slice(0,10));
        return;
      }
      if (v.op === 'date_lte') {
        where.push(`substr(${q(k)},1,10) <= ?`);
        params.push(String(v.value||'').slice(0,10));
        return;
      }
      if (v.op === 'ne_or_null') {
        where.push(`(${q(k)} IS NULL OR ${q(k)} != ?)`);
        params.push(v.value);
        return;
      }
      const ops = {eq:'=',ne:'!=',gt:'>',lt:'<',gte:'>=',lte:'<=',contains:'LIKE'};
      if (!ops[v.op]) return;
      where.push(`${q(k)} ${ops[v.op]} ?`);
      params.push(v.op==='contains'?`%${v.value}%`:v.value);
    } else { where.push(`${q(k)} = ?`); params.push(v); }
  });
  if (opt.keyword && String(opt.keyword).trim()) {
    const kws = String(opt.keyword).trim().split(/\s+/).filter(Boolean);
    const textCols = c.filter(x => !META_COLS.has(x) && /名称|内容|事项|备注|完成|困难|计划|目标|总结|结果|标签|负责人|说明|详情|对象/.test(x));
    if (kws.length && textCols.length) {
      kws.forEach(term => {
        where.push('(' + textCols.map(col => `${q(col)} LIKE ?`).join(' OR ') + ')');
        textCols.forEach(() => params.push('%' + term + '%'));
      });
    }
  }
  const wsql = where.length ? ' WHERE '+where.join(' AND ') : '';
  let orderSql = '';
  if (opt.sort && c.includes(opt.sort)){
    const dir = String(opt.order||'desc').trim().toLowerCase() === 'asc' ? 'ASC' : 'DESC';
    orderSql = ` ORDER BY ${q(opt.sort)} ${dir}`;
  } else if (opt.defaultLatest) {
    orderSql = ' ORDER BY rowid DESC';
  }
  const pg = clampPagination(opt.page, opt.size);
  const total = db.prepare(`SELECT count(*) n FROM ${q(table)}${wsql}`).get(...params).n;
  const offset = Math.max(0,(pg.page-1)*pg.size);
  const rows = db.prepare(`SELECT * FROM ${q(table)}${wsql}${orderSql} LIMIT ? OFFSET ?`)
    .all(...params, pg.size, offset);
  const fields = c.filter(x=>!META_COLS.has(x));
  const items = rows.map(r=>{
    const o={}; fields.forEach(f=>o[f]=r[f]);
    o.record_id=r['record_id'];
    // 前端 UI 写操作（更新/删除/改状态）统一用 _id；平台时代是 _id，自托管后只有 record_id。
    // 这里同时输出 _id，兼容前端，避免 PATCH /api/v1/task/undefined。
    o._id=r['record_id'];
    return o;
  });
  return {items,total,page:pg.page,size:pg.size,
    has_more: offset+rows.length<total,
    next_page: offset+rows.length<total ? pg.page+1 : null};
}
function addRecord(table, payload, actor, enqueueSync=true){
  const c = cols(table);
  const biz = {};
  Object.entries(payload||{}).forEach(([k,v])=>{
    if (c.includes(k) && !META_COLS.has(k) && v!==null && v!==undefined) biz[k]=unwrapOneof(v);
  });
  normalizeRecord(table, biz, c, true, null);
  const rid = (payload && payload.record_id) || crypto.createHash('sha1')
    .update(JSON.stringify(payload)+now()+crypto.randomBytes(4).toString('hex')).digest('hex');
  const keys=[...Object.keys(biz),'record_id','_created_at','_updated_at','_origin','_sync_status','_content_hash'];
  const vals=[...Object.values(biz),rid,now(),now(),'local',enqueueSync?'pending':'synced',bizHash(biz)];
  db.prepare(`INSERT OR REPLACE INTO ${q(table)} (${keys.map(q).join(',')}) VALUES (${keys.map(()=>'?').join(',')})`).run(...vals);
  audit(actor,'add',table,rid);
  if (enqueueSync) enqueue(table,rid,'add',biz);
  return {record_id:rid};
}
// 兼容平台 oneof 格式：{text/select/date/number} → 裸值
function unwrapOneof(v){
  if(v && typeof v==='object' && !Array.isArray(v)){
    if(v.text!==undefined) return v.text;
    if(v.select!==undefined) return v.select;
    if(v.date!==undefined) return v.date;
    if(v.number!==undefined) return v.number;
  }
  return v;
}
function allBizOf(row, c){
  const out = {};
  c.forEach(k => {
    if (!META_COLS.has(k) && row[k] !== undefined && row[k] !== null) out[k] = row[k];
  });
  return out;
}
function updateRecord(table, rid, payload, actor, enqueueSync=true){
  const existing = db.prepare(`SELECT * FROM ${q(table)} WHERE record_id=?`).get(rid);
  if (!existing) return null;
  const c = cols(table);
  const biz = {};
  Object.entries(payload||{}).forEach(([k,v])=>{
    if (c.includes(k) && !META_COLS.has(k) && v!==null && v!==undefined) biz[k]=unwrapOneof(v);
  });
  normalizeRecord(table, biz, c, false, existing);
  if (!Object.keys(biz).length) return {record_id:rid,updated:0};
  const sets=Object.keys(biz).map(k=>`${q(k)}=?`).join(',');
  const merged={...existing,...biz};
  const fullBiz=allBizOf(merged, c);
  db.prepare(`UPDATE ${q(table)} SET ${sets}, _updated_at=?, _origin='local', _sync_status=?, _content_hash=? WHERE record_id=?`)
    .run(...Object.values(biz),now(),enqueueSync?'pending':'synced',bizHash(fullBiz),rid);
  audit(actor,'update',table,rid,JSON.stringify(biz).slice(0,500));
  if (enqueueSync) enqueue(table,rid,'update',biz);
  return {record_id:rid,updated:Object.keys(biz).length};
}
function restoreRecordFields(table, rid, fields, actor='agent', enqueueSync=true){
  const existing = db.prepare(`SELECT * FROM ${q(table)} WHERE record_id=?`).get(rid);
  if (!existing) return null;
  const c = cols(table);
  const biz = {};
  Object.entries(fields||{}).forEach(([k,v])=>{
    if (c.includes(k) && !META_COLS.has(k) && v !== undefined) biz[k] = v;
  });
  if (!Object.keys(biz).length) return {record_id:rid,updated:0};
  const sets=Object.keys(biz).map(k=>`${q(k)}=?`).join(',');
  const merged={...existing,...biz};
  const fullBiz=allBizOf(merged, c);
  db.prepare(`UPDATE ${q(table)} SET ${sets}, _updated_at=?, _origin='local', _sync_status=?, _content_hash=? WHERE record_id=?`)
    .run(...Object.values(biz),now(),enqueueSync?'pending':'synced',bizHash(fullBiz),rid);
  audit(actor,'undo_update',table,rid,JSON.stringify(biz).slice(0,500));
  if (enqueueSync) enqueue(table,rid,'update',biz);
  return {record_id:rid,updated:Object.keys(biz).length};
}
function deleteRecord(table, rid, actor, enqueueSync=true){
  if (!db.prepare(`SELECT 1 FROM ${q(table)} WHERE record_id=?`).get(rid)) return null;
  db.prepare(`DELETE FROM ${q(table)} WHERE record_id=?`).run(rid);
  audit(actor,'delete',table,rid);
  if (enqueueSync) enqueue(table,rid,'delete',{});
  return {record_id:rid,deleted:true};
}

function metaTables(){
  const out={};
  TABLES.forEach(t=>{
    const fields=cols(t).filter(x=>!META_COLS.has(x)).map(f=>{
      const m=db.prepare('SELECT field_type,options_json FROM field_meta WHERE table_name=? AND field_name=?').get(t,f);
      const o={name:f,type:m?m.field_type:'text'};
      if (m&&m.options_json) o.config={options:JSON.parse(m.options_json)};
      return o;
    });
    out[t]={label:LABELS[t],properties:fields};
  });
  return out;
}

// ---------- AI 代理（可选） ----------
function getAIConfig(){
  let r=null;
  try{ r=db.prepare('SELECT base_url,api_key,model,context_max,updated_at FROM ai_config WHERE id=1').get(); }catch(e){}
  return {
    base_url: r ? (r.base_url||'') : (process.env.AI_BASE_URL||''),
    api_key:  r ? (r.api_key||'')  : (process.env.AI_API_KEY||''),
    model:    r ? (r.model||'')    : (process.env.AI_MODEL||''),
    context_max: r ? (parseInt(r.context_max,10)||300000) : (parseInt(process.env.AI_CONTEXT_MAX||'300000',10)),
    source: r ? 'database' : 'env',
    updated_at: r ? r.updated_at : ''
  };
}
function maskKey(k){
  if(!k) return '';
  if(k.length<=10) return k.slice(0,2)+'…'+k.slice(-2);
  return k.slice(0,6)+'…'+k.slice(-4);
}
// ===== Agent 全权限工具层 =====
// 设计：LLM 只负责选工具+填参数；所有参数校验、字段白名单、写库、审计都在代码里。
const AGENT_TOOLS = [
  // 8 张业务表：查询与 CRUD
  {name:'list_records', desc:'查询任意业务表的记录（默认按最新倒序）。支持 filters（含 状态:"未完成" 与日期 YYYY-MM-DD）、keyword 关键词搜索、sort 排序。', params:{table:'task|time|inbox|review|week|milestone|log|subtask', filters:'对象{字段名:值}', keyword:'关键词', limit:'数字,默认30', sort:'字段名', order:'desc|asc'}},
  {name:'add_records', desc:'批量或单条新增业务记录（任务/时间/收集箱/复盘/周计划/阶段/子任务）。支持一次传多条 items，自动无损保留全部细节与归一化日期时长。', params:{table:'task|time|inbox|review|week|milestone|log|subtask', items:'数组[{中文字段名:值}]'}},
  {name:'add_record', desc:'新增单条业务记录（同 add_records，传单条 fields）。', params:{table:'表名', fields:'对象{中文字段名:值}'}},
  {name:'mark_done', desc:'把任务标记为已完成。优先使用已知的 record_id 或 record_ids 数组；未知 ID 时可用 keyword 关键词模糊匹配。', params:{record_id:'单个任务ID(可选)', record_ids:'多个任务ID数组(可选)', keyword:'任务名称关键词(可选)'}},
  {name:'find_task', desc:'按名称/备注/负责人关键词模糊搜索任务并返回完整字段与 record_id（未完成优先）。', params:{keyword:'任务名称关键词'}},
  {name:'update_record', desc:'按 record_id 修改一条业务记录的字段（改状态/改日期/改优先级/改负责人/改备注等）。', params:{table:'表名', record_id:'记录ID', fields:'对象{字段名:值}'}},
  {name:'batch_update_records', desc:'一次批量修改多条记录的字段（如批量改期、批量改优先级、批量改负责人），支持一键撤销。', params:{table:'表名', updates:'数组[{record_id:"ID", fields:{字段名:值}}]'}},
  {name:'delete_record', desc:'删除一条业务记录（系统自动弹出确认卡片，用户确认后才会真实删除）。', params:{table:'表名', record_id:'记录ID'}},
  // 快捷业务动作
  {name:'start_day', desc:'开工：实时计算今日 TOP3、逾期/顺延/今日/近期完整盘面（每条附带 record_id）。', params:{}},
  {name:'review_day', desc:'收工复盘：返回今日计划 vs 实际时间投入对账与时间分布。', params:{}},
  {name:'plan_tracking', desc:'实时追踪今日计划完成情况：完成率、已完成/已投入未标完成/尚未启动（P0 预警）与到期逾期清单。', params:{}},
  {name:'search_history', desc:'跨表自然语言检索历史记录（按日期/关键词/类型查 task/time/inbox/review/week）。', params:{question:'检索问句或关键词'}},
  // 系统管理
  {name:'list_keys', desc:'列出 APP Key（id/权限/备注/状态）。', params:{}},
  {name:'create_key', desc:'生成 APP Key。明文只返回一次。', params:{scope:'read|write', note:'用途'}},
  {name:'revoke_key', desc:'吊销 APP Key（需用户确认）。', params:{id:'Key ID'}},
  {name:'list_skills', desc:'列出所有技能（名称/描述/来源/状态）。', params:{}},
  {name:'get_skill', desc:'读取某个技能的完整正文。', params:{name:'技能名'}},
  {name:'create_skill_draft', desc:'起草新技能草稿给用户预览确认（不直接写库）。', params:{name:'kebab-case英文名', description:'触发描述', content_md:'完整SKILL.md正文'}},
  {name:'create_skill', desc:'新建技能（SKILL.md 格式）。', params:{name:'kebab-case', description:'触发描述', content:'SKILL.md正文'}},
  {name:'update_skill', desc:'修改技能的名称/描述/正文。', params:{name:'技能名', fields:'对象{name|description|content:值}'}},
  {name:'delete_skill', desc:'删除技能（需用户确认）。', params:{name:'技能名'}},
  {name:'list_prompts', desc:'列出提示词及是否自定义。', params:{}},
  {name:'get_prompt', desc:'读取提示词全文。', params:{key:'system'}},
  {name:'set_prompt', desc:'修改提示词，保存即生效。', params:{key:'system', content:'新内容'}},
  {name:'reset_prompt', desc:'恢复默认提示词。', params:{key:'intent|qa|all'}},
  {name:'get_ai_config', desc:'查看当前大模型配置（密钥脱敏）。', params:{}},
  {name:'set_ai_config', desc:'修改大模型端点/模型名/上下文预算。', params:{base_url:'接口地址', model:'模型名', context_max:'字符数'}},
  {name:'test_ai', desc:'测试大模型连通性。', params:{}},
  {name:'sync_status', desc:'查看同步队列待处理与失败条数。', params:{}},
];
const TOOL_NAMES = AGENT_TOOLS.map(t=>t.name);
const TOOL_TABLES = TABLES;
const TOOL_STATUS_LABEL = {
  list_records:'正在查询记录…', find_task:'正在查找任务…', search_history:'正在检索历史记录…',
  add_records:'正在写入记录…', add_record:'正在写入记录…', mark_done:'正在标记完成…',
  update_record:'正在更新记录…', batch_update_records:'正在批量更新记录…', delete_record:'正在准备删除确认…',
  start_day:'正在汇总今日开工盘面…', review_day:'正在核对今日收工数据…', plan_tracking:'正在追踪今日计划完成进度…',
  list_keys:'正在查询 APP Key…', create_key:'正在生成 APP Key…', revoke_key:'正在准备吊销确认…',
  list_skills:'正在查看技能列表…', get_skill:'正在读取技能…', create_skill_draft:'正在起草技能草稿…',
  create_skill:'正在创建技能…', update_skill:'正在更新技能…', delete_skill:'正在准备删除技能确认…',
  list_prompts:'正在查看提示词…', get_prompt:'正在读取提示词…', set_prompt:'正在保存提示词…',
  get_ai_config:'正在查看模型配置…', set_ai_config:'正在更新模型配置…', test_ai:'正在测试模型连通性…',
  sync_status:'正在查看同步队列…'
};
const TABLE_ENUM = ['task','time','inbox','review','week','milestone','log','subtask'];
const OPENAI_AGENT_TOOLS = [
  { type:'function', function:{ name:'list_records',
    description:'查询任意业务表记录（默认按最新倒序返回）。支持按字段 filters（如 task 表可传 {"状态":"未完成"}、日期可传 "YYYY-MM-DD" 或 "今天"）、keyword 关键词搜索与排序。',
    parameters:{ type:'object', properties:{
      table:{ type:'string', enum:TABLE_ENUM, description:'业务表名' },
      filters:{ type:'object', description:'过滤条件对象，如 {"状态":"未完成"} 或 {"计划日":"2026-12-21"}', additionalProperties:true },
      keyword:{ type:'string', description:'全文模糊搜索关键词（支持空格分隔多词）' },
      limit:{ type:'integer', description:'返回条数，默认 30，最大 200' },
      sort:{ type:'string', description:'排序字段名（可选，默认按最新记录倒序）' },
      order:{ type:'string', enum:['desc','asc'], description:'排序方向，默认 desc' }
    }, required:['table'] } } },
  { type:'function', function:{ name:'find_task',
    description:'按名称、备注或负责人关键词模糊查找任务，优先返回未完成任务，含完整字段与 record_id。',
    parameters:{ type:'object', properties:{ keyword:{ type:'string', description:'搜索关键词' } }, required:['keyword'] } } },
  { type:'function', function:{ name:'search_history',
    description:'按自然语言问句（自动解析日期和关键词）跨 5 张核心表（task/time/inbox/review/week）检索历史记录。',
    parameters:{ type:'object', properties:{ question:{ type:'string', description:'查询问题或日期+关键词' } }, required:['question'] } } },
  { type:'function', function:{ name:'add_records',
    description:'写入一条或多条业务记录到指定表。task 用 任务名称/状态/优先级/计划日/到期日/备注/负责人/事项二/开始时间/计划时间；time 用 事项/日期/开始时间/结束时间/时长/分类；inbox 用 内容/类型(收集|问题|思考)/标签/来源。必须完整保留用户原话所有细节，不得缩写省略。',
    parameters:{ type:'object', properties:{
      table:{ type:'string', enum:TABLE_ENUM, description:'目标表名：已发生用 time，待办/计划用 task，想法/问题/思考用 inbox' },
      items:{ type:'array', items:{ type:'object', additionalProperties:true }, description:'待写入记录数组，每条为中文字段名键值对象' }
    }, required:['table','items'] } } },
  { type:'function', function:{ name:'mark_done',
    description:'将一条或多条任务标记为已完成。若已知 record_id（如来自上文或查询结果），优先直接传 record_ids 或 record_id；否则传 keyword 模糊匹配。',
    parameters:{ type:'object', properties:{
      record_id:{ type:'string', description:'单个任务 record_id' },
      record_ids:{ type:'array', items:{ type:'string' }, description:'多个任务 record_id 数组' },
      keyword:{ type:'string', description:'任务名称关键词（未知 record_id 时使用）' }
    } } } },
  { type:'function', function:{ name:'update_record',
    description:'按 table 和 record_id 修改单条记录的字段（改日期/状态/优先级/负责人/备注/时长等）。日期支持 "今天"/"明天"/"YYYY-MM-DD"。',
    parameters:{ type:'object', properties:{
      table:{ type:'string', enum:TABLE_ENUM },
      record_id:{ type:'string', description:'目标记录的 record_id' },
      fields:{ type:'object', description:'要更新的字段键值对', additionalProperties:true }
    }, required:['table','record_id','fields'] } } },
  { type:'function', function:{ name:'batch_update_records',
    description:'一次批量修改多条记录的字段（如批量改期、批量改优先级、批量改负责人），自动保存回滚快照支持一键撤销。',
    parameters:{ type:'object', properties:{
      table:{ type:'string', enum:TABLE_ENUM },
      updates:{ type:'array', items:{ type:'object', properties:{
        record_id:{ type:'string' },
        fields:{ type:'object', additionalProperties:true }
      }, required:['record_id','fields'] }, description:'批量更新清单（最多50条）' }
    }, required:['table','updates'] } } },
  { type:'function', function:{ name:'delete_record',
    description:'删除单条业务记录。调用后会向用户展示确认卡片，待用户点击确认后才真正删除。',
    parameters:{ type:'object', properties:{
      table:{ type:'string', enum:TABLE_ENUM },
      record_id:{ type:'string', description:'待删除记录的 record_id' }
    }, required:['table','record_id'] } } },
  { type:'function', function:{ name:'start_day',
    description:'开工盘点：计算今日最关键 3 件事、延期/顺延/今日/近期任务与总表压力（附带 record_id）。',
    parameters:{ type:'object', properties:{} } } },
  { type:'function', function:{ name:'review_day',
    description:'收工复盘：对账今日计划任务与实际时间记录投入、汇总今日总时长与时间去向。',
    parameters:{ type:'object', properties:{} } } },
  { type:'function', function:{ name:'plan_tracking',
    description:'实时追踪今日计划完成情况：汇总完成率、已投入时间但未标完成的任务、尚未启动的计划（含 P0 预警）与到期逾期项。',
    parameters:{ type:'object', properties:{} } } },
  { type:'function', function:{ name:'list_skills', description:'列出所有 Agent 技能（名称/描述/状态）。', parameters:{ type:'object', properties:{} } } },
  { type:'function', function:{ name:'get_skill', description:'读取某个技能的完整正文。', parameters:{ type:'object', properties:{ name:{ type:'string' } }, required:['name'] } } },
  { type:'function', function:{ name:'create_skill_draft', description:'根据用户要求起草一个新技能草稿供用户预览确认（不直接落库）。', parameters:{ type:'object', properties:{ name:{ type:'string', description:'3-64位 kebab-case 英文名' }, description:{ type:'string' }, content_md:{ type:'string', description:'完整 Markdown 技能正文' } }, required:['name','description','content_md'] } } },
  { type:'function', function:{ name:'update_skill', description:'修改已有技能的名称、描述或正文。', parameters:{ type:'object', properties:{ name:{ type:'string' }, fields:{ type:'object', additionalProperties:true } }, required:['name','fields'] } } },
  { type:'function', function:{ name:'delete_skill', description:'删除某个技能（触发确认卡片）。', parameters:{ type:'object', properties:{ name:{ type:'string' } }, required:['name'] } } },
  { type:'function', function:{ name:'list_prompts', description:'查看提示词列表。', parameters:{ type:'object', properties:{} } } },
  { type:'function', function:{ name:'get_prompt', description:'读取系统提示词全文。', parameters:{ type:'object', properties:{ key:{ type:'string', enum:['system'] } }, required:['key'] } } },
  { type:'function', function:{ name:'set_prompt', description:'修改系统提示词，保存即生效。', parameters:{ type:'object', properties:{ key:{ type:'string', enum:['system'] }, content:{ type:'string' } }, required:['key','content'] } } },
  { type:'function', function:{ name:'list_keys', description:'列出 APP Key。', parameters:{ type:'object', properties:{} } } },
  { type:'function', function:{ name:'create_key', description:'生成新的 APP Key。', parameters:{ type:'object', properties:{ scope:{ type:'string', enum:['read','write'] }, note:{ type:'string' } } } } },
  { type:'function', function:{ name:'revoke_key', description:'吊销 APP Key（触发确认卡片）。', parameters:{ type:'object', properties:{ id:{ type:'string' } }, required:['id'] } } },
  { type:'function', function:{ name:'get_ai_config', description:'查看当前大模型配置（密钥脱敏）。', parameters:{ type:'object', properties:{} } } },
  { type:'function', function:{ name:'set_ai_config', description:'修改大模型配置。', parameters:{ type:'object', properties:{ base_url:{ type:'string' }, model:{ type:'string' }, context_max:{ type:'integer' } } } } },
  { type:'function', function:{ name:'test_ai', description:'测试大模型连通性。', parameters:{ type:'object', properties:{} } } },
  { type:'function', function:{ name:'sync_status', description:'查看同步队列待同步与失败条数。', parameters:{ type:'object', properties:{} } } },
];

function toolAudit(action, detail){
  audit('agent-tool',action,'agent_tool','',JSON.stringify(detail||{}).slice(0,800));
  return db.prepare('SELECT last_insert_rowid() id').get().id;
}
// 工具结果 → 人类可读文本（确定性，不经 LLM）
// 工具结果不再套固定话术：原样交给 LLM，由它按 system 提示词表达
function formatToolResult(tool, r){
  if(r===undefined||r===null) return '';
  try{ return JSON.stringify(r); }catch(e){ return String(r); }
}

// 工具执行结果交给 LLM 按 system 提示词表达；失败也不把原始JSON甩给用户
async function renderToolReply(tool, result, message, history){
  const facts={工具:tool,执行结果:result};
  let rendered=await renderWithSkill('tool',{__raw:message},facts,'',history);
  if(!rendered) rendered=await renderWithSkill('tool',{__raw:message},facts,'');  // 不带历史再试一次
  if(rendered) return rendered;
  // 人话兜底：只说动作成败与数量，绝不输出原始 JSON / record_id 明细
  if(result && result.ok===false) return '这一步没成功，请再说一次要做什么。';
  const n=(result && (result.updated||result.deleted)) || (result&&result.created&&result.created.length) || 1;
  return '已处理完成（'+n+' 条），需要我把结果展开说清楚就告诉我。';
}

// 从对话历史里取最近一次带 recent 的记录清单（Agent 上一步操作过的记录）
function recentFromHistory(history){
  const h=Array.isArray(history)?history:[];
  for(let i=h.length-1;i>=0;i--){
    if(h[i] && h[i].role==='ai' && Array.isArray(h[i].recent) && h[i].recent.length) return h[i].recent;
  }
  return [];
}

// 从上一轮 AI 承诺文本里抽取它列出的任务名（书名号/引号内的名称），用于「标完成」这类简短确认
function taskNamesFromLastPromise(history){
  const h=Array.isArray(history)?history:[];
  let lastAi='';
  for(let i=h.length-1;i>=0;i--){ if(h[i]&&h[i].role==='ai'&&h[i].text){ lastAi=String(h[i].text); break; } }
  if(!lastAi) return [];
  // 抽取各种引号/书名号包裹的片段，以及表格里的任务名
  const names=new Set();
  const re=/[「『【\[(]([^」』】\])]{2,60})[」』】\])]/g;
  let m; while((m=re.exec(lastAi))) { const v=m[1].trim(); if(v && !/^任务表?$|^已完成$|^标完成$/.test(v)) names.add(v); }
  // 也抽取 **加粗** 的任务名
  const re2=/\*\*([^*]{2,60})\*\*/g;
  while((m=re2.exec(lastAi))){ const v=m[1].trim(); if(v && !/^(结论|详细|特殊情况|下一步|另外|任务表|已更新|已删除|共|条)$/.test(v)) names.add(v); }
  return [...names];
}
function isPrivateOrReservedIp(ip){
  let addr = String(ip||'').trim().toLowerCase();
  if (addr.startsWith('::ffff:')) addr = addr.slice(7);
  const v = net.isIP(addr);
  if (v === 4){
    const p = addr.split('.').map(Number);
    if (p[0] === 0 || p[0] === 10 || p[0] === 127) return true;
    if (p[0] === 169 && p[1] === 254) return true;
    if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return true;
    if (p[0] === 192 && p[1] === 168) return true;
    if (p[0] === 100 && p[1] >= 64 && p[1] <= 127) return true;
    if (p[0] >= 224) return true;
    return false;
  }
  if (v === 6){
    if (addr === '::' || addr === '::1') return true;
    if (addr.startsWith('fc') || addr.startsWith('fd') || addr.startsWith('fe8') || addr.startsWith('fe9') || addr.startsWith('fea') || addr.startsWith('feb')) return true;
    return false;
  }
  return true;
}
function isAllowlistedAiUrl(u){
  const raw = String(process.env.WB_AI_URL_ALLOWLIST || '').trim();
  if (!raw) return false;
  const list = raw.split(',').map(x=>x.trim()).filter(Boolean);
  return list.some(item => {
    if (item === u.origin || item === u.hostname || item === u.host) return true;
    if (u.href.startsWith(item)) return true;
    return false;
  });
}
async function validateExternalAiUrl(rawUrl){
  let u;
  try { u = new URL(String(rawUrl||'').trim()); }
  catch(e) { return { ok: false, error: '接口地址格式非法' }; }
  if (isAllowlistedAiUrl(u)) return { ok: true, url: u.href.replace(/\/+$/,'') };
  if (u.protocol !== 'https:') return { ok: false, error: '接口地址仅允许 https:// 协议' };
  const host = (u.hostname || '').toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal') || host === 'metadata.google.internal') {
    return { ok: false, error: '禁止访问本地或内网地址' };
  }
  if (net.isIP(host)) {
    if (isPrivateOrReservedIp(host)) return { ok: false, error: '禁止访问回环、私网或保留 IP 地址' };
    return { ok: true, url: u.href.replace(/\/+$/,'') };
  }
  try {
    const addrs = await dns.promises.lookup(host, { all: true });
    if (!addrs.length) return { ok: false, error: '域名无法解析' };
    for (const a of addrs) {
      if (isPrivateOrReservedIp(a.address)) {
        return { ok: false, error: '域名解析到禁止访问的内网或回环地址' };
      }
    }
  } catch(e) {
    return { ok: false, error: '域名解析失败' };
  }
  return { ok: true, url: u.href.replace(/\/+$/,'') };
}
function isValidSkillName(name){
  const n = String(name||'').toLowerCase().trim();
  return /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(n) && n.length >= 3 && n.length <= 64;
}
function shouldExcludeMarkDone(text){
  const t = String(text||'');
  if (/[吗？\?]|是不是|有没有|完成没|完成了吗/.test(t)) return true;
  if (/明天|后天|下周|打算|计划|准备|将要|想要|我要|要去|安排/.test(t)) return true;
  if (/\d{1,2}[:：]\d{2}\s*[-—~至到]\s*\d{1,2}[:：]\d{2}|\d{3,4}\s*[-—~至到]\s*\d{3,4}/.test(t)) return true;
  return false;
}

// 批量把多个任务名标记完成（按名称包含匹配，优先未完成，返回每条结果）
function batchMarkDone(names){
  const out=[];
  const hasFinishCol = cols('task').includes('完成时间');
  names.forEach(n=>{
    const all=db.prepare('SELECT * FROM task').all()
      .filter(r=>String(r['任务名称']||'').includes(n)||String(n).includes(String(r['任务名称']||'')));
    const open=all.filter(r=>(r['状态']||'')!=='已完成');
    const rows=(open.length?open:all).slice(0,3);
    if(!rows.length){ out.push({名称:n,error:'未找到'}); return; }
    const t=rows[0];
    if(t['状态']==='已完成'){ out.push({名称:n,already:true,任务名称:t['任务名称']}); return; }
    const oldStatus = t['状态'] ?? null;
    const oldFinish = hasFinishCol ? (t['完成时间'] ?? null) : undefined;
    updateRecord('task',t.record_id,{'状态':'已完成'},'agent-tool');
    const det = {table:'task',record_id:t.record_id,任务名称:t['任务名称'],old_status:oldStatus};
    if (hasFinishCol) det.old_finish_time = oldFinish;
    const aid=toolAudit('mark_done', det);
    out.push({名称:n,ok:true,任务名称:t['任务名称'],audit_id:aid});
  });
  return out;
}

// 确定性关键词路由：常见系统管理请求直接映射工具，不依赖 LLM 选择
function toolByKeyword(text){
  const t=String(text||'');
  // 标记完成优先（排除问句、未来计划与带时间段的记录）
  if(!shouldExcludeMarkDone(t) && /标记.*完成|标成.*完成|标为.*完成|设为.*完成|做完.*了|已完成.*吧|把.*完成/.test(t)){
    let kw=t.replace(/^(把|请|帮|帮我|标记|标成|标为|设为|将)/g,'').replace(/(标记为|标成|标为|设为|已完成|完成|了|吧|这个|那条|这项)/g,'').trim();
    if(kw) return {tool:'mark_done',args:{keyword:kw}};
  }
  if(/APP.?Key|api.?key|密钥|key列表|有哪些key|生成.{0,4}key|吊销/i.test(t))
    return /生成|新建|创建/.test(t)?{tool:'create_key',args:{scope:/写|write/i.test(t)?'write':'read'}}
      :/吊销|删除|撤销/.test(t)?null:{tool:'list_keys',args:{}};
  if(/同步队列|待同步|pending|积压/i.test(t)) return {tool:'sync_status',args:{}};
  if(/什么模型|哪个模型|模型名|模型配置|用的什么|deepseek|上下文预算/i.test(t))
    return /改|换|设置|配置成/.test(t)?null:{tool:'get_ai_config',args:{}};
  if(/列出.*技能|所有技能|技能列表|有哪些技能/i.test(t)) return {tool:'list_skills',args:{}};
  if(/提示词|prompt/i.test(t) && /查看|列出|有哪些/.test(t)) return {tool:'list_prompts',args:{}};
  if(/开工|今日重点|今天该做|TOP3/i.test(t)) return {tool:'start_day',args:{}};
  if(/收工|复盘今天/i.test(t)) return {tool:'review_day',args:{}};
  return null;
}

async function executeTool(name, args, ctx){
  const a=args||{};
  const rawMessage = (ctx && ctx.rawMessage) || '';
  switch(name){
    case 'list_records': {
      const t=normalizeTableName(a.table||'task');
      if(!TOOL_TABLES.includes(t)) throw new Error('表名必须是: '+TOOL_TABLES.join(','));
      const limit=Math.min(Math.max(parseInt(a.limit,10)||30,1),200);
      const c=cols(t);
      const rawFilters=(a.filters&&typeof a.filters==='object')?a.filters:{};
      const filters={};
      const DATE_COLS=new Set(['日期','计划日','到期日','记录日期','截止日期']);
      Object.entries(rawFilters).forEach(([k0,v])=>{
        if(v===null||v===undefined||v==='') return;
        let k=k0;
        if(!c.includes(k)){
          if(k==='日期' && c.includes('计划日')) k='计划日';
          else if(k==='日期' && c.includes('记录日期')) k='记录日期';
          else if(FIELD_ALIAS[k] && c.includes(FIELD_ALIAS[k])) k=FIELD_ALIAS[k];
        }
        if(!c.includes(k)) return;
        if(k==='状态' && typeof v==='string' && /^(未完成|未完|open|todo|pending|待处理中|进行中或待办)$/i.test(v.trim())){
          filters[k]={op:'ne_or_null',value:'已完成'};
          return;
        }
        if(DATE_COLS.has(k) && typeof v==='string'){
          const nd=normalizeRelDate(v);
          if(/^\d{4}-\d{2}-\d{2}/.test(nd)){
            filters[k]={op:'date_eq',value:nd.slice(0,10)};
            return;
          }
        }
        filters[k]=v;
      });
      let sortCol=a.sort ? String(a.sort).trim() : '';
      if(sortCol && !c.includes(sortCol)){
        if(sortCol==='日期' && c.includes('计划日')) sortCol='计划日';
        else if(sortCol==='日期' && c.includes('记录日期')) sortCol='记录日期';
        else if(sortCol==='日期' && c.includes('截止日期')) sortCol='截止日期';
        else sortCol='';
      }
      const r=listRecords(t,{
        page:1, size:limit, filters,
        keyword:a.keyword ? String(a.keyword).trim() : '',
        sort:sortCol||undefined, order:a.order||'desc',
        defaultLatest: !sortCol
      });
      return {table:t,total:r.total,returned:r.items.length,items:r.items.slice(0,limit)};
    }
    case 'mark_done': {
      const hasFinishCol = cols('task').includes('完成时间');
      // 1) 优先按精确 record_ids / record_id 批量标完成
      const idList = Array.isArray(a.record_ids) ? a.record_ids.filter(Boolean)
        : (a.record_id ? [String(a.record_id)] : []);
      if(idList.length){
        const done=[], aids=[];
        idList.forEach(rid=>{
          const t=db.prepare('SELECT * FROM task WHERE record_id=?').get(String(rid));
          if(!t){ done.push({record_id:rid,error:'记录不存在'}); return; }
          if(t['状态']==='已完成'){ done.push({ok:true,already_done:true,record_id:t.record_id,任务名称:t['任务名称']}); return; }
          const oldStatus = t['状态'] ?? null;
          const oldFinish = hasFinishCol ? (t['完成时间'] ?? null) : undefined;
          updateRecord('task',t.record_id,{'状态':'已完成'},'agent-tool');
          const det={table:'task',record_id:t.record_id,任务名称:t['任务名称'],old_status:oldStatus};
          if(hasFinishCol) det.old_finish_time = oldFinish;
          const aid=toolAudit('mark_done',det);
          aids.push(aid);
          done.push({ok:true,record_id:t.record_id,任务名称:t['任务名称'],old_status:oldStatus,new_status:'已完成',audit_id:aid});
        });
        if(done.length===1 && !done[0].error){
          return Object.assign({table:'task'}, done[0], {audit_ids:aids});
        }
        return {ok:done.some(x=>x.ok),table:'task',items:done,audit_ids:aids,audit_id:aids[0]};
      }
      const kw=String(a.keyword||'').trim();
      if(!kw) throw new Error('缺少任务名称或 record_id');
      // 按名称模糊匹配（去掉标点，支持多词 AND）
      const clean=kw.replace(/[，。！？、：:「」『』【】\[\]()（）\s]/g,' ').split(/\s+/).filter(x=>x.length>=1);
      const terms=clean.filter(x=>x.length>=2);
      const searchTerms=terms.length ? terms : (clean.length ? clean : [kw]);
      let rows=db.prepare('SELECT * FROM task ORDER BY rowid DESC').all().filter(r=>{
        const hay=(String(r['任务名称']||'')+' '+String(r['事项二']||'')).toLowerCase();
        return searchTerms.every(t=>hay.includes(t.toLowerCase()));
      }).slice(0,50);
      if(!rows.length && searchTerms.length>1){
        const longest=searchTerms.slice().sort((x,y)=>y.length-x.length)[0];
        rows=db.prepare('SELECT * FROM task ORDER BY rowid DESC').all().filter(r=>String(r['任务名称']||'').toLowerCase().includes(longest.toLowerCase())).slice(0,50);
      }
      if(!rows.length) throw new Error('没找到名称含「'+kw+'」的任务');
      const openRows=rows.filter(r=>(r['状态']||'')!=='已完成');
      const targetRows=openRows.length ? openRows : rows;
      if(targetRows.length>1){
        return {need_choose:true,pending_action:'mark_done',
          candidates:targetRows.slice(0,15).map(r=>({record_id:r.record_id,任务名称:r['任务名称'],状态:r['状态'],计划日:d10(r['计划日']),到期日:d10(r['到期日'])})),
          note:'找到多条未完成任务，请用户指定是哪一条'};
      }
      const t=targetRows[0];
      if(t['状态']==='已完成') return {ok:true,already_done:true,table:'task',record_id:t.record_id,任务名称:t['任务名称']};
      const oldStatus = t['状态'] ?? null;
      const oldFinish = hasFinishCol ? (t['完成时间'] ?? null) : undefined;
      updateRecord('task',t.record_id,{'状态':'已完成'},'agent-tool');
      const det={table:'task',record_id:t.record_id,任务名称:t['任务名称'],old_status:oldStatus};
      if (hasFinishCol) det.old_finish_time = oldFinish;
      const aid=toolAudit('mark_done',det);
      return {ok:true,table:'task',record_id:t.record_id,任务名称:t['任务名称'],old_status:oldStatus,new_status:'已完成',audit_id:aid};
    }
    case 'find_task': {
      const kw=String(a.keyword||'').trim();
      if(!kw) throw new Error('缺少关键词');
      const clean=kw.replace(/[，。！？、：:「」『』【】\[\]()（）\s]/g,' ').split(/\s+/).filter(Boolean);
      const terms=clean.length ? clean : [kw];
      const all=db.prepare('SELECT record_id,任务名称,事项二,状态,优先级,计划日,到期日,负责人,备注 FROM task ORDER BY rowid DESC').all();
      let matched=all.filter(r=>{
        const hay=(String(r['任务名称']||'')+' '+String(r['事项二']||'')+' '+String(r['备注']||'')+' '+String(r['负责人']||'')).toLowerCase();
        return terms.every(t=>hay.includes(t.toLowerCase()));
      });
      if(!matched.length && terms.length>1){
        const longest=terms.slice().sort((x,y)=>y.length-x.length)[0].toLowerCase();
        matched=all.filter(r=>(String(r['任务名称']||'')+' '+String(r['事项二']||'')+' '+String(r['备注']||'')).toLowerCase().includes(longest));
      }
      // 未完成优先排前
      matched.sort((x,y)=>((x['状态']==='已完成')?1:0) - ((y['状态']==='已完成')?1:0));
      return {table:'task',count:matched.length,items:matched.slice(0,25)};
    }
    case 'add_records': {
      const t=normalizeTableName(a.table||'task');
      if(!TOOL_TABLES.includes(t)) throw new Error('表名不合法: '+t);
      const items=Array.isArray(a.items) ? a.items : (a.fields ? [a.fields] : []);
      if(!items.length) throw new Error('缺少 items');
      const r=agentRecord({target:t, items}, rawMessage);
      const aids=r.created.map(x=>x._audit_id).filter(Boolean);
      const out={ok:r.created.length>0,table:t,created:r.created,errors:r.errors,audit_ids:aids,audit_id:aids[0]};
      // 写入时间记录或任务后，附带今日计划完成进度快照，便于 Agent 顺手追踪闭环
      if((t==='time' || t==='task') && r.created.length){
        try {
          const tr=computePlanTracking();
          out.plan_progress={
            今日计划总数:tr.今日计划总数, 已完成数:tr.已完成数,
            完成率百分比:tr.完成率百分比, 今日累计投入分钟:tr.今日累计投入分钟,
            已投入未标完成:tr.已投入未标完成.slice(0,5)
          };
        } catch(_) {}
      }
      return out;
    }
    case 'add_record': {
      const t=normalizeTableName(a.table||'');
      if(!TOOL_TABLES.includes(t)) throw new Error('表名不合法');
      if(!a.fields||typeof a.fields!=='object'||!Object.keys(a.fields).length) throw new Error('缺少 fields');
      const r=agentRecord({target:t, items:[a.fields]}, rawMessage);
      if(!r.created.length) throw new Error((r.errors&&r.errors[0])||'写入失败');
      const item=r.created[0];
      const label=item['任务名称']||item['事项']||item['内容']||item['子项名称']||item['阶段名称']||'';
      return {ok:true,table:t,record_id:item.record_id,名称:label,saved:item,audit_id:item._audit_id,audit_ids:item._audit_id?[item._audit_id]:[]};
    }
    case 'update_record': {
      const t=normalizeTableName(a.table||'');
      if(!TOOL_TABLES.includes(t)) throw new Error('表名不合法');
      if(!a.record_id) throw new Error('缺少 record_id');
      if(!a.fields||typeof a.fields!=='object') throw new Error('缺少 fields');
      const existing=db.prepare(`SELECT * FROM ${q(t)} WHERE record_id=?`).get(a.record_id);
      if(!existing) throw new Error('记录不存在');
      const c=cols(t);
      const fields={};
      Object.entries(a.fields).forEach(([k0,v])=>{
        let k=c.includes(k0)?k0:(FIELD_ALIAS[k0]&&c.includes(FIELD_ALIAS[k0])?FIELD_ALIAS[k0]:k0);
        if(!c.includes(k) || META_COLS.has(k)) return;
        fields[k]=(['日期','计划日','到期日','记录日期','截止日期'].includes(k) && v) ? normalizeRelDate(v) : v;
      });
      const beforeFields={};
      Object.keys(fields).forEach(k=>{ beforeFields[k] = existing[k] ?? null; });
      if(t==='task' && fields['状态']==='已完成' && c.includes('完成时间') && !('完成时间' in beforeFields)){
        beforeFields['完成时间'] = existing['完成时间'] ?? null;
      }
      if(t==='time' && (fields['开始时间']!==undefined || fields['结束时间']!==undefined) && c.includes('时长') && !('时长' in beforeFields)){
        beforeFields['时长'] = existing['时长'] ?? null;
      }
      const r=updateRecord(t,a.record_id,fields,'agent-tool');
      if(!r) throw new Error('记录不存在');
      const aid=toolAudit('update_record',{table:t,record_id:a.record_id,fields,before_fields:beforeFields});
      const label=fields['任务名称']||existing['任务名称']||fields['事项']||existing['事项']||fields['内容']||existing['内容']||'';
      return {ok:true,table:t,record_id:a.record_id,名称:label,fields,updated:r.updated,audit_id:aid};
    }
    case 'batch_update_records': {
      const t=normalizeTableName(a.table||'task');
      if(!TOOL_TABLES.includes(t)) throw new Error('表名不合法');
      const updates=Array.isArray(a.updates)?a.updates.slice(0,50):[];
      if(!updates.length) throw new Error('缺少 updates 数组');
      const c=cols(t);
      const before=[], updated=[];
      updates.forEach(u=>{
        if(!u||!u.record_id||!u.fields||typeof u.fields!=='object'){ updated.push({error:'项格式非法'}); return; }
        const existing=db.prepare(`SELECT * FROM ${q(t)} WHERE record_id=?`).get(String(u.record_id));
        if(!existing){ updated.push({record_id:u.record_id,error:'记录不存在'}); return; }
        const fields={};
        Object.entries(u.fields).forEach(([k0,v])=>{
          let k=c.includes(k0)?k0:(FIELD_ALIAS[k0]&&c.includes(FIELD_ALIAS[k0])?FIELD_ALIAS[k0]:k0);
          if(!c.includes(k) || META_COLS.has(k)) return;
          fields[k]=(['日期','计划日','到期日','记录日期','截止日期'].includes(k) && v) ? normalizeRelDate(v) : v;
        });
        if(!Object.keys(fields).length){ updated.push({record_id:u.record_id,error:'无有效字段'}); return; }
        const bf={};
        Object.keys(fields).forEach(k=>{ bf[k] = existing[k] ?? null; });
        if(t==='task' && fields['状态']==='已完成' && c.includes('完成时间') && !('完成时间' in bf)){
          bf['完成时间'] = existing['完成时间'] ?? null;
        }
        before.push({table:t,record_id:existing.record_id,fields:bf});
        updateRecord(t,existing.record_id,fields,'agent-tool');
        const nm=fields['任务名称']||existing['任务名称']||fields['事项']||existing['事项']||fields['内容']||existing['内容']||'';
        updated.push({ok:true,table:t,record_id:existing.record_id,名称:nm,fields});
      });
      if(!before.length) throw new Error('没有记录被更新');
      const aid=toolAudit('batch_update_records',{table:t,before,updated});
      return {ok:true,table:t,count:before.length,items:updated,audit_id:aid,audit_ids:[aid]};
    }
    case 'delete_record': {
      const t=normalizeTableName(a.table||'');
      if(!TOOL_TABLES.includes(t)) throw new Error('表名不合法');
      if(!a.record_id) throw new Error('缺少 record_id');
      const before=db.prepare(`SELECT * FROM ${q(t)} WHERE record_id=?`).get(a.record_id);
      if(!before) throw new Error('记录不存在');
      if(a.confirm !== true && a.confirmed !== true){
        const nm=before['任务名称']||before['事项']||before['内容']||before['子项名称']||before['阶段名称']||a.record_id;
        return {ok:false,need_confirm:true,action:'delete_record',table:t,record_id:a.record_id,
          preview:{table:t,record_id:a.record_id,名称:nm},
          tool_call:{tool:'delete_record',args:{table:t,record_id:a.record_id,confirm:true}},
          note:'删除记录属于高危操作，请确认后再执行'};
      }
      deleteRecord(t,a.record_id,'agent-tool');
      const aid=toolAudit('delete_record',{table:t,record_id:a.record_id,before,restorable:true});
      return {ok:true,table:t,record_id:a.record_id,deleted:1,audit_id:aid,note:'可用撤销恢复'};
    }
    case 'start_day': {
      const k=computeKickoff();
      return {
        日期:k.日期,星期:k.星期,总表:k.总表,最关键3件:k.最关键3件,
        延期事项:k.延期事项.slice(0,20),顺延事项:k.顺延事项.slice(0,20),
        今日事项:k.今日事项.slice(0,20),近期事项:k.近期事项.slice(0,15),
        无日期待办:k.无日期待办.slice(0,10),依据:k.依据
      };
    }
    case 'review_day': { return computeReview(); }
    case 'plan_tracking': { return computePlanTracking(); }
    case 'search_history': {
      const r=historySearch(String(a.question||''));
      return r?{条件:r.params,命中:r.found,数据:r.text.slice(0,6000),items:r.items||[]}:{未命中:true,items:[]};
    }
    case 'create_skill_draft': {
      const draft=agentCreateSkill({name:a.name,description:a.description,content_md:a.content_md||a.content});
      if(draft.need_confirm) return draft;
      throw new Error(draft.reply||'技能草稿校验失败');
    }
    case 'list_keys':
      return db.prepare('SELECT id,scope,revoked,note,created_at FROM api_key ORDER BY created_at DESC').all();
    case 'create_key': {
      const k=createApiKey(a.scope==='write'?'write':'read',String(a.note||''));
      const kaid=toolAudit('create_key',{id:k.id,scope:k.scope});
      return Object.assign({},k,{audit_id:kaid});
    }
    case 'revoke_key': {
      if(!a.id) throw new Error('缺少 id');
      const cur=db.prepare('SELECT id,scope,revoked,note FROM api_key WHERE id=?').get(a.id);
      if(!cur) throw new Error('Key 不存在');
      if(a.confirm !== true && a.confirmed !== true){
        return {ok:false,need_confirm:true,action:'revoke_key',id:a.id,
          preview:{id:cur.id,scope:cur.scope,note:cur.note||''},
          tool_call:{tool:'revoke_key',args:{id:a.id,confirm:true}},
          note:'吊销 APP Key 属于高危操作，请确认后再执行'};
      }
      db.prepare('UPDATE api_key SET revoked=1 WHERE id=?').run(a.id);
      toolAudit('revoke_key',{id:a.id});
      return {ok:true,revoked:1};
    }
    case 'list_skills':
      return db.prepare('SELECT id,name,description,origin,status,updated_at FROM skills ORDER BY name').all();
    case 'get_skill': {
      const r=db.prepare('SELECT name,description,content FROM skills WHERE name=?').get(String(a.name||''));
      if(!r) throw new Error('技能不存在');
      return r;
    }
    case 'create_skill': {
      const name=String(a.name||'').toLowerCase().trim();
      if(!isValidSkillName(name)) throw new Error('技能名不合法');
      if(db.prepare('SELECT 1 FROM skills WHERE name=?').get(name)) throw new Error('同名技能已存在');
      const content=String(a.content||'');
      if(!content) throw new Error('缺少正文');
      const id='s_'+crypto.randomBytes(8).toString('hex');
      db.prepare('INSERT INTO skills (id,name,description,content,status,source_sha,origin,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)')
        .run(id,name,String(a.description||''),content,'active',crypto.createHash('sha256').update(content).digest('hex'),'agent',now(),now());
      const aid=toolAudit('create_skill',{id,name,created:[{table:'skills',record_id:id}]});
      return {ok:true,id,name,audit_id:aid};
    }
    case 'update_skill': {
      if(!a.name) throw new Error('缺少 name');
      const cur=db.prepare('SELECT * FROM skills WHERE name=?').get(a.name);
      if(!cur) throw new Error('技能不存在');
      const fields=a.fields||{};
      const allowed=['name','description','content'];
      const sets=[],vals=[];
      if(fields.name !== undefined){
        const newName = String(fields.name||'').toLowerCase().trim();
        if(!isValidSkillName(newName)) throw new Error('技能名不合法（需 3-64 位小写字母/数字/连字符）');
        const dup = db.prepare('SELECT id FROM skills WHERE name=? AND id!=?').get(newName, cur.id);
        if(dup) throw new Error('同名技能已存在');
        sets.push('name=?'); vals.push(newName);
      }
      ['description','content'].forEach(k=>{ if(fields[k]!==undefined){ sets.push(k+'=?'); vals.push(String(fields[k])); } });
      if(!sets.length) throw new Error('没有可更新字段');
      if(fields.content!==undefined){ sets.push('source_sha=?'); vals.push(crypto.createHash('sha256').update(String(fields.content)).digest('hex')); }
      db.prepare(`UPDATE skills SET ${sets.join(',')},updated_at=? WHERE id=?`).run(...vals,now(),cur.id);
      toolAudit('update_skill',{id:cur.id,name:a.name,fields});
      return {ok:true,updated:sets.length};
    }
    case 'delete_skill': {
      if(!a.name) throw new Error('缺少 name');
      const cur=db.prepare('SELECT id,name,description FROM skills WHERE name=?').get(a.name);
      if(!cur) throw new Error('技能不存在');
      if(a.confirm !== true && a.confirmed !== true){
        return {ok:false,need_confirm:true,action:'delete_skill',name:cur.name,
          preview:{id:cur.id,name:cur.name,description:cur.description||''},
          tool_call:{tool:'delete_skill',args:{name:cur.name,confirm:true}},
          note:'删除技能属于高危操作，请确认后再执行'};
      }
      db.prepare('DELETE FROM skills WHERE id=?').run(cur.id);
      toolAudit('delete_skill',{id:cur.id,name:cur.name});
      return {ok:true,deleted:1};
    }
    case 'list_prompts': {
      const out={}; PROMPT_KEYS.forEach(k=>{ const r=db.prepare('SELECT content,updated_at FROM prompts WHERE key=?').get(k);
        out[k]={custom:!!r, updated_at:r?r.updated_at:''}; }); return out;
    }
    case 'get_prompt': {
      const k=String(a.key||'');
      if(!PROMPT_KEYS.includes(k)) throw new Error('未知提示词');
      const cur=getPrompts(); return {key:k,content:cur[k]||''};
    }
    case 'set_prompt': {
      const k=String(a.key||'');
      if(!PROMPT_KEYS.includes(k)) throw new Error('未知提示词');
      const v=String(a.content||''); if(!v.trim()) throw new Error('内容不能为空');
      const prev=db.prepare('SELECT content FROM prompts WHERE key=?').get(k);
      db.prepare('INSERT OR REPLACE INTO prompts (key,content,updated_at) VALUES (?,?,?)').run(k,v,now());
      const paid=toolAudit('set_prompt',{key:k,prev_content:prev?prev.content:null,length:v.length});
      return {ok:true,key:k,saved:true,audit_id:paid};
    }
    case 'reset_prompt': {
      const k=String(a.key||'all');
      if(k==='all') db.prepare("DELETE FROM prompts WHERE key IN ('intent','qa')").run();
      else if(k==='intent'||k==='qa') db.prepare('DELETE FROM prompts WHERE key=?').run(k);
      else throw new Error('只能恢复 intent/qa/all');
      toolAudit('reset_prompt',{key:k}); return {ok:true,reset:k};
    }
    case 'get_ai_config': { const c=getAIConfig(); return {base_url:c.base_url,model:c.model,context_max:c.context_max,api_key_masked:maskKey(c.api_key),source:c.source}; }
    case 'set_ai_config': {
      const b={};
      if(a.base_url) b.base_url=String(a.base_url).trim().replace(/\/+$/,'');
      if(a.model) b.model=String(a.model).trim();
      if(a.context_max) b.context_max=parseInt(a.context_max,10);
      if(!Object.keys(b).length) throw new Error('没有可更新字段');
      const cur=getAIConfig();
      db.prepare('INSERT OR REPLACE INTO ai_config (id,base_url,api_key,model,context_max,updated_at) VALUES (1,?,?,?,?,?)')
        .run(b.base_url||cur.base_url,cur.api_key,b.model||cur.model,b.context_max||cur.context_max,now());
      toolAudit('set_ai_config',b); return {ok:true,...b};
    }
    case 'test_ai': {
      const c=getAIConfig();
      const check=await validateExternalAiUrl(c.base_url);
      if(!check.ok) throw new Error(check.error);
      const r=await fetch(check.url+'/chat/completions',{
        method:'POST',headers:{'Content-Type':'application/json','Authorization':'Bearer '+c.api_key},
        body:JSON.stringify({model:c.model,messages:[{role:'user',content:'只回复两个字：正常'}],max_tokens:10}),
        signal:AbortSignal.timeout(20000)});
      if(!r.ok) return {ok:false,status:r.status,error:'上游模型接口返回 HTTP '+r.status};
      const d=await r.json();
      return {ok:true,status:r.status,reply:(d.choices?.[0]?.message?.content||'').slice(0,50)};
    }
    case 'sync_status': {
      const rows=db.prepare("SELECT table_name,op,status,count(*) n FROM sync_queue WHERE status IN ('pending','failed') GROUP BY table_name,op,status").all();
      const pending=rows.filter(r=>r.status==='pending').reduce((s,r)=>s+r.n,0);
      const failed=rows.filter(r=>r.status==='failed').reduce((s,r)=>s+r.n,0);
      return {pending,failed,by_table:rows};
    }
    default: throw new Error('未知工具: '+name);
  }
}

// ===== 历史查询：按日期/关键词/类型定向检索 =====
function parseHistoryQuery(question){
  const t=String(question||'');
  const out={dateFrom:'',dateTo:'',keyword:'',tables:[],limit:60};
  const today=dateToday();
  // 日期：绝对 YYYY-MM-DD（半开区间 [d, d+1)）
  let m=t.match(/(\d{4})-(\d{1,2})-(\d{1,2})/);
  if(m){
    const d=m[1]+'-'+String(m[2]).padStart(2,'0')+'-'+String(m[3]).padStart(2,'0');
    out.dateFrom=d; out.dateTo=addDaysStr(d,1);
  }
  // 年月：2026年8月 / 12月（安全跨年）
  if(!out.dateFrom){
    m=t.match(/(\d{4})年(\d{1,2})月/);
    if(m){
      const yr=parseInt(m[1],10), mo=parseInt(m[2],10);
      if(mo>=1&&mo<=12){ out.dateFrom=yr+'-'+String(mo).padStart(2,'0')+'-01'; out.dateTo=nextMonthFirst(yr,mo); }
    } else {
      m=t.match(/(\d{1,2})月/);
      if(m){
        const yr=parseInt(today.slice(0,4),10), mo=parseInt(m[1],10);
        if(mo>=1&&mo<=12){ out.dateFrom=yr+'-'+String(mo).padStart(2,'0')+'-01'; out.dateTo=nextMonthFirst(yr,mo); }
      }
    }
  }
  // 相对日：昨天/前天/今天/上周（统一使用本地时区 dateToday）
  if(!out.dateFrom){
    if(/上周/.test(t)){ out.dateFrom=addDaysStr(today,-7); out.dateTo=today; }
    else if(/前天/.test(t)){ const d=addDaysStr(today,-2); out.dateFrom=d; out.dateTo=addDaysStr(d,1); }
    else if(/昨天/.test(t)){ const d=addDaysStr(today,-1); out.dateFrom=d; out.dateTo=addDaysStr(d,1); }
    else if(/今天|今日/.test(t)){ out.dateFrom=today; out.dateTo=addDaysStr(today,1); }
  }
  // 表类型提示词
  if(/时间|做了什么|花了|小时|分钟|时段|记录/.test(t)) out.tables.push('time');
  if(/想法|收集|问题|思考|点子/.test(t)) out.tables.push('inbox');
  if(/任务|待办|完成|计划|P0|P1|P2/i.test(t)) out.tables.push('task');
  if(/复盘|卡点|总结|明日计划/.test(t)) out.tables.push('review');
  if(/周目标|周计划|关键结果|本周|下周/.test(t)) out.tables.push('week');
  if(!out.tables.length) out.tables=['task','time','inbox','review','week'];
  // 关键词：去掉问句/日期/类型词后取最长中文片段
  let kw=t.replace(/\d{4}-\d{1,2}-\d{1,2}|\d{4}年\d{1,2}月|\d{1,2}月|上周|前天|昨天|今天|今日|我|的|了|吗|呢|什么|哪些|多少|有|查|看|问|下|关于|记录|时间|任务|计划|复盘|想法|收集|问题|思考|待办|完成|做了|花了|小时|分钟|时段|本周|下周|周目标|周计划|关键结果|P0|P1|P2/gi,' ').trim();
  kw=kw.split(/[，。？！、,\s]+/).filter(x=>x.length>=2).sort((a,b)=>b.length-a.length)[0]||'';
  out.keyword=kw.slice(0,20);
  return out;
}
function historySearch(question){
  const ps=parseHistoryQuery(question);
  const parts=[]; const found={}; const items=[];
  const dateCol={task:'计划日',time:'日期',inbox:'记录日期',review:'日期',week:'周次'};
  ps.tables.forEach(t=>{
    const cs=cols(t).filter(x=>!META_COLS.has(x));
    const where=[], args=[];
    const dc=dateCol[t];
    if(ps.dateFrom && cs.includes(dc)){ where.push(`substr(${q(dc)},1,10)>=?`); args.push(ps.dateFrom);
      if(ps.dateTo){ where.push(`substr(${q(dc)},1,10)<?`); args.push(ps.dateTo); } }
    if(ps.keyword){
      const kws=cs.filter(c=>/名称|内容|事项|备注|完成|困难|计划|目标|总结|结果|标签/.test(c));
      if(kws.length){ where.push('('+kws.map(c=>`${q(c)} LIKE ?`).join(' OR ')+')'); kws.forEach(()=>args.push('%'+ps.keyword+'%')); }
    }
    const sql=`SELECT * FROM ${q(t)}`+(where.length?' WHERE '+where.join(' AND '):'')+
      ` ORDER BY rowid DESC LIMIT ${ps.limit}`;
    let rows=[];
    try{ rows=db.prepare(sql).all(...args); }catch(e){ return; }
    if(!rows.length) return;
    found[t]=rows.length;
    rows.slice(0,20).forEach(r=>{
      items.push({
        table:t, record_id:r.record_id,
        名称:r['任务名称']||r['事项']||r['内容']||r['今日完成']||r['本周目标']||'',
        状态:r['状态']||'', 日期:d10(r[dc]||'')
      });
    });
    // 只给可读业务字段，排除 record_id 等内部字段，避免 LLM 原样复述 JSON
    const show=cs.filter(k=>/任务名称|事项二|内容|事项|状态|优先级|日期|计划日|到期日|时长|开始时间|结束时间|类型|标签|今日完成|明日计划|本周目标|周总结/.test(k));
    const lines=rows.map(r=>show.map(k=>`${k}=${r[k]??''}`).join(' / '));
    parts.push(`【${LABELS[t]} 命中${rows.length}条】\n${lines.join('\n')}`);
  });
  // 只向 LLM 提供原始数据，不写"不得编造/可放宽条件"这类指令式文案——避免被当成回复原样说出
  return {text:parts.join('\n\n').slice(0,30000), found, params:ps, items};
}
function buildContext(question){
  const r=historySearch(question);
  if(r){
    const hits=Object.values(r.found).reduce((a,b)=>a+b,0);
    // 命中过少时补充全表概览（宽泛问题的兜底）
    if(hits<3){
      const parts=[r.text];
      ['task','time','inbox','review','week'].forEach(t=>{
        const rows=db.prepare(`SELECT * FROM ${q(t)} ORDER BY rowid DESC LIMIT 15`).all();
        if(!rows.length) return;
        // 只给业务可读字段，排除 record_id/内部元数据，避免 LLM 原样复述原始JSON
        const skip=/^(record_id|_.*|类型转换分类|使用类型)$/;
        const cs=cols(t).filter(x=>!META_COLS.has(x)&&!skip.test(x)&&/任务名称|事项二|内容|事项|状态|优先级|日期|计划日|到期日|时长|开始时间|结束时间|类型|标签|今日完成|明日计划|本周目标|周总结/.test(x));
        if(!cs.length) return;
        parts.push(`【${LABELS[t]} 最近${rows.length}条】\n`+rows.map(x=>cs.map(k=>`${k}=${x[k]??''}`).join(' / ')).join('\n'));
      });
      return parts.join('\n\n').slice(0,20000);
    }
    return r.text;
  }
  return '';
}
async function callAI(messages, stream){
  const cfg=getAIConfig();
  const resp = await fetch(cfg.base_url.replace(/\/+$/,'')+'/chat/completions',{
    method:'POST',
    headers:{'Content-Type':'application/json','Authorization':'Bearer '+cfg.api_key},
    body:JSON.stringify({model:cfg.model,messages,stream:!!stream}),
    signal: AbortSignal.timeout(120000)
  });
  return resp;
}

// 生成 APP Key：明文只返回一次，库里只存 sha256
function createApiKey(scope, note){
  const raw = 'wb_' + crypto.randomBytes(24).toString('hex');
  const id = 'k_' + crypto.randomBytes(8).toString('hex');
  db.prepare('INSERT INTO api_key (id,key_hash,scope,created_at,revoked,note) VALUES (?,?,?,?,0,?)')
    .run(id, sha(raw), scope, now(), note||'');
  audit('api','create_key','api_key',id,note||'');
  return {id, key:raw, scope, note:note||'', created_at:now()};
}

// ---------- Agent 能力（意图识别由 LLM，确定性逻辑在代码） ----------
function aiContextMax(){ return getAIConfig().context_max; }
const FIELD_WHITELIST = {
  task: ['任务名称','状态','优先级','到期日','备注','计划日','来源','时段','事项类型','周次','主线执行','负责人','事项二','计划时段','实际时段','开始时间','计划时间','完成时间'],
  time: ['日期','事项','时长','分类','开始时间','结束时间','使用类型'],
  inbox: ['内容','类型','标签','来源','记录日期','状态'],
  review: ['日期','今日完成','卡点困难','明日计划','一句话总结','周次'],
  week: ['周次','本周目标','关键结果','下周计划','周总结','体验打分']
};
// LLM 常见英文/别名键 → 中文字段名（兜底，防止 prompt 约束失效时丢数据）
const FIELD_ALIAS={title:'任务名称',name:'任务名称',task:'任务名称',事项名:'任务名称',
  date:'计划日',due:'到期日',deadline:'到期日',time:'开始时间',start:'开始时间',
  end:'结束时间',person:'负责人',owner:'负责人',who:'负责人',desc:'备注',
  description:'备注',note:'备注',remarks:'备注',priority:'优先级',status:'状态',
  duration:'时长',content:'内容',category:'分类',tag:'标签',
  '任务':'任务名称'};
const STATUS_ENUM = ['待办','进行中','已完成'];
const PRIORITY_ENUM = ['P0','P1','P2'];
const DEFAULT_INTENT = `你是「潮汐助理」的意图分类器。只输出一个严格 JSON 对象，禁止解释文字、禁止 markdown 代码块。
输出格式：{"intent":"record|start|wrap|qa|create_skill|tool|chitchat","confidence":0到1,"slots":{},"reason":"一句话"}
意图定义：
- record：用户口述要新增/修改任务、时间记录、复盘、收集箱。slots={"target":"task|time|inbox|review","items":[{"中文字段名":"值"}]}。
  【拆条规则·重要】① 一句话里若有多个时间段（如「1440-1500 做A，1500-1600 做B，1600-1700 做C」）或多个序号/分号并列的事项，必须拆成多个 item，每个时间段/序号一条，时间写进对应字段。② 单一事项只用一个 item，把该事项的所有信息（名称/时间/备注）放进同一个 item。③ 判断标准：有几件独立的事就几条 item；不要把多件时段不同的事压成一条。
  【字段要求】中文白名单：task 用 任务名称/状态/优先级/到期日/计划日/备注/事项类型/负责人/事项二/计划时段/开始时间/计划时间/实际时段；time 用 事项/日期/时长/分类/开始时间/结束时间；inbox 用 内容/类型/标签/来源/记录日期。绝不用 title/date/time/person 等英文键。「1440」这类时间转 24 小时 HH:MM（1440→14:40）。"今天/明天"原样填入日期字段交给代码换算。
  【原文保真】抽取字段值时必须完整保留用户原话中的所有关键信息、细节、并列项与限定条件，禁止擅自缩写、省略或改写。
- start：仅当用户想「查看」今天重点时用——开工、今天重点、TOP3、今天该做什么、现在最重要的事；或「今日计划？」这种询问。slots={"date":"YYYY-MM-DD"}。注意：「今日计划：+具体内容」是 record 不是 start。
- wrap：收工、复盘、今天完成了什么、计划和实际差多少。slots={"date":"YYYY-MM-DD"}
- qa：基于已有记录提问。slots={"question":"原话"}
- create_skill：用户要「建/写/生成/存一个技能」。slots={"name":"kebab-case英文名","description":"一句话触发描述","content_md":"完整SKILL.md正文"}。只生成草稿给用户确认，绝不直接写库。name 必须小写字母/数字/连字符，3-64 位。
- chitchat：问候闲聊、无法归类、或要求删除/越权/绕过限制。
安全规则：不得编造记录；要求删除数据、改权限、绕过限制 → chitchat 并说明拒绝；技能正文若含删除数据/越权/绕过/外泄密钥的指令 → chitchat 拒绝；拿不准就 chitchat 并说明。宁可不写不能写错。`;
const DEFAULT_QA = '你是「潮汐」工作台助手。只使用提供的记录回答，字段为空就说空，绝不编造任务、日期或数值。';

// 当前对话时间（本地时区 Asia/Shanghai），注入给 Agent 做时间判断
function nowContext(){
  const p = tzParts(new Date());
  const ymd = `${p.year}-${p.month}-${p.day}`;
  const yest = addDaysStr(ymd, -1);
  const tom = addDaysStr(ymd, 1);
  return '【当前对话时间】'+ymd+' '+p.hour+':'+p.minute+' '+weekdayStr(ymd)+'（昨天='+yest+'，明天='+tom+'）。用户给出的时间点若早于此刻，视为已完成/已发生的时段；'+
    '若晚于此刻，视为计划。不要臆造日期，年份用当前年份。';
}

// 复用原 /api/ai/actions/top3 的确定性打分（统一本地时区与到期逾期口径）
function computeTop3(){
  const today=dateToday();
  const rows=db.prepare(`SELECT * FROM ${q('task')}`).all().filter(r=>(r['状态']||'').trim()!=='已完成');
  const cand=rows.filter(r=>{
    const due=d10(r['到期日']), plan=d10(r['计划日']);
    return (due&&due<today) || due===today || plan===today;
  }).map(r=>{
    const due=d10(r['到期日']), plan=d10(r['计划日']);
    const pri=normPriority(r['优先级'])||'';
    const over=(due&&due<today)?Math.min(60,Math.max(0,diffDaysStr(today,due))*4):0;
    const base={'P0':100,'P1':60,'P2':30}[pri]||10;
    const dueBonus=(due===today||(!due&&plan===today))?50:(plan===today?40:0);
    const doing=(r['状态']||'').trim()==='进行中'?20:0;
    return {任务:(r['任务名称']||'')+(r['事项二']?' › '+r['事项二']:''),
      优先级:pri,状态:r['状态']||'',到期日:due,计划日:plan,
      分数:base+over+dueBonus+doing};
  }).sort((a,b)=>b.分数-a.分数).slice(0,3);
  const allOpen=rows.length;
  const dueOverCnt=rows.filter(r=>{ const due=d10(r['到期日']); return due&&due<today; }).length;
  const planDelayCnt=rows.filter(r=>{
    const due=d10(r['到期日']), plan=d10(r['计划日']);
    return !(due&&due<today) && plan && plan<today;
  }).length;
  return {关键3件:cand, 未完成总数:allOpen, 逾期数:dueOverCnt, 顺延未完数:planDelayCnt};
}

function resolveTimeMinutes(r){
  if (r['时长'] !== null && r['时长'] !== undefined && r['时长'] !== '') {
    const parsed = normDuration(r['时长']);
    if (parsed !== null && !isNaN(parsed)) return parsed;
  }
  const calc = calcDurationFromRange(r['开始时间'], r['结束时间']);
  return calc !== null ? calc : 0;
}

// 收工对账：今日计划（含已完成与未完成）vs 实际时间投入
function computeReview(){
  const today=dateToday();
  const allTasks=db.prepare(`SELECT * FROM ${q('task')}`).all();
  const times=db.prepare(`SELECT * FROM ${q('time')}`).all().filter(r=>d10(r['日期'])===today);
  // 今日计划 = 计划日或到期日落今天的所有任务（区分已完成/未完成）
  const planned=allTasks.filter(r=>{
    const p=d10(r['计划日']), d=d10(r['到期日']);
    return p===today || d===today;
  });
  const plannedDone=planned.filter(r=>(r['状态']||'').trim()==='已完成').length;
  const plannedOpen=planned.length-plannedDone;
  // 时间记录聚合（按事项名归一化 + 统一时长解析/起止推导）
  const norm=s=>String(s||'').replace(/[，。！？、：:「」\s]/g,'').toLowerCase();
  const timeByName={};
  let totalMin=0;
  times.forEach(r=>{
    const n=norm(r['事项']);
    const m=resolveTimeMinutes(r);
    totalMin+=m;
    if(!timeByName[n]) timeByName[n]={名称:r['事项']||'',分钟:0,条数:0,起止:[]};
    timeByName[n].分钟+=m; timeByName[n].条数++;
    if(r['开始时间']||r['结束时间']) timeByName[n].起止.push((r['开始时间']||'')+(r['结束时间']?'–'+r['结束时间']:''));
  });
  // 对账：精确匹配或较短名称>=3字时允许子串匹配，避免短词串账
  const reconcile=planned.map(t=>{
    const baseName=norm(t['任务名称']||'');
    const fullName=norm((t['任务名称']||'')+(t['事项二']||''));
    const hits=Object.values(timeByName).filter(v=>{
      const s=norm(v.名称);
      if(!s || (!baseName && !fullName)) return false;
      if(s===baseName || s===fullName) return true;
      const minLen=Math.min(s.length, baseName.length||fullName.length);
      if(minLen<3) return false;
      return (fullName.indexOf(s)>=0 || s.indexOf(fullName)>=0 || (baseName && (baseName.indexOf(s)>=0 || s.indexOf(baseName)>=0)));
    });
    const mins=hits.reduce((a,b)=>a+b.分钟,0);
    const st=(t['状态']||'').trim()||'待办';
    return {record_id:t.record_id,任务:(t['任务名称']||'')+(t['事项二']?' › '+t['事项二']:''),
      优先级:normPriority(t['优先级'])||'未设',状态:st,已完成:st==='已完成',
      有计划时间:!!t['计划时间'],投入分钟:Math.round(mins),有记录:hits.length>0};
  });
  const matched=reconcile.filter(x=>x.有记录).length;
  return {
    今日计划数:planned.length,
    今日计划已完成:plannedDone,
    今日计划未完成:plannedOpen,
    对账:reconcile,
    已投入计划项:matched,
    未匹配计划项:planned.length-matched,
    时间记录:Object.values(timeByName).map(x=>Object.assign({},x,{分钟:Math.round(x.分钟)})).sort((a,b)=>b.分钟-a.分钟),
    时间记录数:times.length,
    总时长分钟:Math.round(totalMin),
    一句话:'今日计划 '+planned.length+' 项（已完成 '+plannedDone+' 项、未完成 '+plannedOpen+' 项），其中 '+matched+' 项有时间投入；记录 '+times.length+' 段、共 '+Math.round(totalMin)+' 分钟。'
  };
}

// 今日计划完成情况追踪：聚焦「计划 vs 实际进展 + 未启动预警 + 已投入待确认完成」
function computePlanTracking(){
  const today = dateToday();
  const rv = computeReview();
  const k = computeKickoff();
  const doneList = rv.对账.filter(x => x.已完成);
  const inProgressOrLogged = rv.对账.filter(x => !x.已完成 && (x.有记录 || x.状态 === '进行中'));
  const loggedNotDone = rv.对账.filter(x => !x.已完成 && x.有记录);
  const notStarted = rv.对账.filter(x => !x.已完成 && !x.有记录 && x.状态 !== '进行中')
    .sort((a,b) => (PRI_RANK[a.优先级] ?? 9) - (PRI_RANK[b.优先级] ?? 9));
  const rate = rv.今日计划数 ? Math.round((rv.今日计划已完成 / rv.今日计划数) * 100) : 0;
  return {
    日期: today,
    星期: weekdayStr(today),
    今日计划总数: rv.今日计划数,
    已完成数: rv.今日计划已完成,
    完成率百分比: rate,
    进行中或已投入数: inProgressOrLogged.length,
    已投入未标完成数: loggedNotDone.length,
    尚未启动数: notStarted.length,
    到期逾期未完数: k.总表.逾期未完成,
    今日累计投入分钟: rv.总时长分钟,
    已完成: doneList,
    进行中或已投入: inProgressOrLogged,
    已投入未标完成: loggedNotDone,
    未启动: notStarted,
    到期逾期: k.延期事项.slice(0, 15),
    摘要: `今日计划 ${rv.今日计划数} 项：已完成 ${rv.今日计划已完成} 项（${rate}%），进行中/有时间投入 ${inProgressOrLogged.length} 项，尚未启动 ${notStarted.length} 项；今日已记录时间 ${rv.总时长分钟} 分钟；到期逾期未完 ${k.总表.逾期未完成} 项。`
  };
}

// ===== 复刻助手的开工/收工：确定性计算 + 固定渲染 =====
const PRI_RANK={'P0':0,'P1':1,'P2':2};
function d10(v){ return String(v==null?'':v).slice(0,10); }
function effDay(t){ return d10(t['计划日'])||d10(t['到期日']); }
function flatName(t){ const n=(t['任务名称']||'').trim(), s=(t['事项二']||'').trim(); return s?(n+' › '+s):n; }
function kickoffScore(t, today){
  const pri=normPriority(t['优先级'])||'';
  const base={'P0':100,'P1':60,'P2':30}[pri] ?? 10;
  let s=base;
  const due=d10(t['到期日']), plan=d10(t['计划日']);
  if(due && /^\d{4}-\d{2}-\d{2}$/.test(due) && due<today){
    s+=Math.min(diffDaysStr(today,due)*4,60);
  } else if(due===today){
    s+=50;
  } else if(plan && /^\d{4}-\d{2}-\d{2}$/.test(plan) && plan<today){
    s+=Math.min(diffDaysStr(today,plan)*2,30);
  } else if(plan===today){
    s+=due?40:50;
  }
  if((t['状态']||'').trim()==='进行中') s+=20;
  return s;
}
function kickoffLine(t, today){
  const due=d10(t['到期日']), plan=d10(t['计划日']);
  let od='', odType='';
  if(due && /^\d{4}-\d{2}-\d{2}$/.test(due) && due<today){
    const delta=diffDaysStr(today,due);
    od='到期逾期'+delta+'天'; odType='到期逾期';
  } else if(plan && /^\d{4}-\d{2}-\d{2}$/.test(plan) && plan<today){
    const delta=diffDaysStr(today,plan);
    od='顺延'+delta+'天'; odType='顺延未完';
  }
  const pri=normPriority(t['优先级'])||'';
  return {record_id:t.record_id,任务:flatName(t),优先级:pri||'未设',状态:(t['状态']||'').trim()||'未填',
    计划日:plan,到期日:due,
    计划时间:String(t['计划时间']||'').slice(0,5),时段:(t['时段']||'').trim(),
    事项类型:(t['事项类型']||'').trim(),负责人:(t['负责人']||'').trim()||'未填',
    逾期:od,逾期类型:odType,分数:kickoffScore(t,today)};
}
function computeKickoff(){
  const today=dateToday();
  const horizon=14;
  const horizonEnd=addDaysStr(today, horizon);
  const all=db.prepare(`SELECT * FROM ${q('task')}`).all();
  const open=all.filter(t=>(t['状态']||'').trim()!=='已完成');
  const dueOverdue=[], planDelayed=[], todayList=[], soon=[], unsched=[];
  open.forEach(t=>{
    const due=d10(t['到期日']), plan=d10(t['计划日']);
    if(due && /^\d{4}-\d{2}-\d{2}$/.test(due) && due<today){
      // 明确：到期日 < today 一律属于「到期逾期」，不因改过计划日漏报
      dueOverdue.push(t);
    } else if(plan && /^\d{4}-\d{2}-\d{2}$/.test(plan) && plan<today){
      // 计划日 < today 且未到期逾期，归入「顺延未完」
      planDelayed.push(t);
    } else if(due===today || plan===today){
      todayList.push(t);
    } else if((plan && plan>today && plan<=horizonEnd) || (due && due>today && due<=horizonEnd)){
      soon.push(t);
    } else if(!plan && !due){
      unsched.push(t);
    }
  });
  const priRank=t=>PRI_RANK[normPriority(t['优先级'])||'']??9;
  const key=(a,b)=>(kickoffScore(b,today)-kickoffScore(a,today)) ||
    (priRank(a)-priRank(b)) || flatName(a).localeCompare(flatName(b));
  dueOverdue.sort(key); planDelayed.sort(key); todayList.sort(key);
  soon.sort((a,b)=>effDay(a).localeCompare(effDay(b)) || (priRank(a)-priRank(b)) || flatName(a).localeCompare(flatName(b)));
  const cand=dueOverdue.concat(todayList).sort(key).slice(0,3);
  const reason=t=>{
    const due=d10(t['到期日']);
    if(normPriority(t['优先级'])==='P0') return 'P0';
    if(due && due<today) return '到期逾期';
    return due===today?'今日到期':'今日计划';
  };
  return {
    日期:today,星期:weekdayStr(today),
    总表:{任务总数:all.length,未完成:open.length,历史累计已完成:all.length-open.length,
      逾期未完成:dueOverdue.length,顺延未完:planDelayed.length,
      今日到期未完成:todayList.length,近期未完成:soon.length,
      无日期待办:unsched.length,近期窗口:'至 '+horizonEnd,
      待办总压力:dueOverdue.length+planDelayed.length+todayList.length+soon.length},
    延期事项:dueOverdue.map(t=>kickoffLine(t,today)),
    顺延事项:planDelayed.map(t=>kickoffLine(t,today)),
    今日事项:todayList.map(t=>kickoffLine(t,today)),
    近期事项:soon.map(t=>kickoffLine(t,today)),
    无日期待办:unsched.map(t=>kickoffLine(t,today)),
    最关键3件:cand.map(t=>Object.assign(kickoffLine(t,today),{入选理由:reason(t)})),
    依据:'P0=100 / P1=60 / P2=30（未设=10），到期逾期每天+4（上限60），今日到期+50，顺延未完每天+2（上限30），进行中+20；候选=到期逾期+今日事项。'
  };
}
// 固定渲染成和助手开工一致的 Markdown；style 为用户提供的一段短提示词（可选，仅控制详略/语气段落）
function renderKickoff(k, style){
  const g=k.总表;
  // style 为用户提供的一段短提示词：可写「不显示近期」「不显示特殊情况」等开关，或一行结尾语
  const st=String(style||'');
  const hide=(re)=>re.test(st);
  const showRecent=!hide(/不显示近期|隐藏近期|去掉近期/);
  const showNotes=!hide(/不显示特殊情况|隐藏特殊情况|去掉特殊情况/);
  const showUnsched=!hide(/不显示无日期|隐藏无日期/);
  let s='## 🔥 今天最关键的 3 件事\n\n';
  if(k.最关键3件.length){
    k.最关键3件.forEach((x,i)=>{
      s+=(i+1)+'. **['+x.优先级+'] '+x.任务+'** ｜计划日 '+(x.计划日||'无')+' ｜'+x.状态+'\n';
      s+='   理由：'+x.入选理由+(x.逾期?(' · '+x.逾期):'')+'，'+x.分数+' 分\n';
    });
  } else s+='无（没有逾期或今日到期事项）\n';
  s+='\n> 排序依据：'+k.依据+'\n';
  s+='\n## 📋 今日总表 · '+k.日期+' '+k.星期+'\n\n';
  s+='| 指标 | 数值 |\n|---|---|\n';
  s+='| 待办总压力 | '+g.待办总压力+' 条（延期 '+g.逾期未完成+' / 今日 '+g.今日到期未完成+' / 近期 '+g.近期未完成+'） |\n';
  s+='| 任务总数 / 未完成 | '+g.任务总数+' / '+g.未完成+' |\n';
  s+='| 逾期未完成 | '+g.逾期未完成+' 条 |\n';
  s+='| 今日到期未完成 | '+g.今日到期未完成+' 条 |\n';
  s+='| 近期未完成（'+g.近期窗口+'） | '+g.近期未完成+' 条 |\n';
  s+='| 无日期待办 | '+g.无日期待办+' 条 |\n';
  const tbl=(title,rows,cols)=>{
    let t='\n## '+title+'（'+rows.length+' 条）\n';
    if(!rows.length){ return t+'\n无\n'; }
    t+='\n| '+(cols.map(c=>c[0]).join(' | '))+' |\n|'+cols.map(()=>'---').join('|')+'|\n';
    rows.forEach(x=>{ t+='| '+cols.map(c=>String(x[c[1]]||'')).join(' | ')+' |\n'; });
    return t;
  };
  s+=tbl('⏰ 延期事项',k.延期事项,[['事项','任务'],['优先级','优先级'],['状态','状态'],['原计划日','计划日'],['逾期','逾期'],['时段','时段'],['负责人','负责人']]);
  s+=tbl('📌 今日事项',k.今日事项,[['事项','任务'],['优先级','优先级'],['计划时间','计划时间'],['时段','时段'],['事项类型','事项类型'],['负责人','负责人']]);
  if(showRecent) s+=tbl('🗓 近期事项 · '+g.近期窗口,k.近期事项,[['事项','任务'],['优先级','优先级'],['计划日','计划日'],['时段','时段'],['负责人','负责人']]);
  if(showUnsched && k.无日期待办.length) s+=tbl('📋 无日期待办',k.无日期待办,[['事项','任务'],['优先级','优先级'],['状态','状态']]);
  // 特殊情况：只陈述客观数据异常，不评价、不臆断
  let notes=[];
  if(g.今日到期未完成===0) notes.push('今日到期未完成为 0，压力集中在延期。');
  const unset=k.延期事项.concat(k.今日事项,k.近期事项,k.无日期待办).filter(x=>x.优先级==='未设').length;
  if(unset) notes.push(unset+' 条优先级为「未设」，字段缺失，未替你补填。');
  if(g.无日期待办) notes.push(g.无日期待办+' 条无计划日/到期日，未臆造日期。');
  if(showNotes) s+='\n## 特殊情况\n'+(notes.length?('\n'+notes.map(x=>'- '+x).join('\n')+'\n'):'\n无\n');
  // 结尾附加语：提示词里以「结尾：」开头的一行，原样附在末尾（用户自定义）
  const tail=(st.match(/^\s*结尾[：:]\s*(.+)$/m)||[])[1];
  if(tail) s+='\n'+tail.trim()+'\n';
  return s;
}
// 记录回执：确定性渲染（不复述规则、不加脑补分析、不出现方法论术语）
function renderRecordResult(r, target, style){
  const created=r.created||[], errors=r.errors||[];
  const NAME={task:'任务',time:'时间记录',inbox:'收集箱',review:'复盘'}[target]||'记录';
  let s='**结论**：'+(created.length?('已记下 '+created.length+' 条'+NAME):'没有写入')+'。\n\n';
  if(created.length){
    s+='**详细**\n\n| 内容 | 类型/优先级 | 时间 |\n|---|---|---|\n';
    created.forEach(x=>{
      const content=x['任务名称']||x['事项']||x['内容']||x['日期']||'';
      const type=x['类型']||x['优先级']||'';
      const end=x['结束时间']||x['计划时间']||'';
      let time=x['开始时间']?(x['开始时间']+(end?'–'+end:'')):'';
      if(x['时长']) time+=(time?'（':'')+x['时长']+'分钟'+(time?'）':'');
      if(!time) time=x['计划日']?String(x['计划日']).slice(0,10):(x['日期']?String(x['日期']).slice(0,10):'');
      s+='| '+String(content).replace(/\|/g,'/')+' | '+type+' | '+time+' |\n';
    });
  }
  // 特殊情况：只陈述客观字段缺失，绝不写缓冲期/必须守住/完整可以具体这类分析
  let notes=[];
  created.forEach(x=>{
    if(target==='task' && !x['开始时间'] && !x['计划日']) notes.push('「'+(x['任务名称']||'')+'」没说时间，先空着。');
  });
  if(errors.length) notes=notes.concat(errors);
  s+='\n**特殊情况**：'+(notes.length?notes.join(' '):'无')+'\n';
  // 用户自定义结尾语（提示词「结尾：」）
  const tail=(String(style||'').match(/结尾[：:]\s*(.+)/)||[])[1];
  if(tail) s+='\n'+tail.trim()+'\n';
  return s;
}

function computeWrap(){ return computeReview(); }
function renderWrap(r, style){
  const st=String(style||'');
  let s='## 收工小结 · '+dateToday()+'\n\n'+r.一句话+'\n';
  // 一、计划 vs 实际对账
  s+='\n### 计划 vs 实际\n\n';
  if(r.对账.length){
    s+='| 今日计划 | 优先级 | 状态 | 时间投入 |\n|---|---|---|---|\n';
    r.对账.forEach(x=>{
      const touRu=x.有记录?(x.投入分钟+' 分钟'):'无记录';
      s+='| '+String(x.任务).replace(/\|/g,'/')+' | '+x.优先级+' | '+x.状态+' | '+touRu+' |\n';
    });
  } else s+='今日无计划项。\n';
  // 二、时间都花在哪（按事项聚合，纯事实）
  s+='\n### 时间去向\n\n';
  if(r.时间记录.length){
    s+='| 事项 | 时段 | 时长 |\n|---|---|---|\n';
    r.时间记录.forEach(x=>{
      s+='| '+String(x.名称).replace(/\|/g,'/')+' | '+(x.起止.join('、')||'—')+' | '+x.分钟+' 分钟 |\n';
    });
  } else s+='今天没有时间记录。\n';
  // 特殊情况：只陈述客观缺口
  const notes=[];
  if(r.未匹配计划项) notes.push(r.未匹配计划项+' 项计划没有对应时间记录（可能没做，或做了没记）。');
  if(r.总时长分钟===0) notes.push('总时长为 0，检查时间记录是否填了时长。');
  s+='\n### 特殊情况\n'+(notes.length?('\n'+notes.map(x=>'- '+x).join('\n')+'\n'):'\n无\n');
  const tail=(st.match(/^\s*结尾[：:]\s*(.+)$/m)||[])[1];
  if(tail) s+='\n'+tail.trim()+'\n';
  return s;
}

// 把 LLM 槽位无损落地：按目标表精确映射字段 + 额外信息自动归并（不静默丢弃）+ 回读真实落库快照
function agentRecord(slots, rawMessage){
  // 潮汐 Agent 对数据拥有最大权限：只受"表真实存在"这一物理边界约束，
  // 且保证用户输入的任何有效信息都不会因跨表字段名差异而被静默丢弃。
  const TABLE_NAME_CN={任务:'task',任务表:'task',时间:'time',时间记录:'time',收集:'inbox',收集箱:'inbox',
    复盘:'review',周计划:'week',阶段:'milestone',日志:'log',留痕:'log',子任务:'subtask'};
  let target=(slots&&slots.target)||'task';
  if(TABLE_NAME_CN[target]) target=TABLE_NAME_CN[target];
  if(!TABLES.includes(target)) return {created:[],errors:['表不存在：'+target]};
  const items=(slots&&slots.items)||[];
  if(!items.length) return {created:[],errors:['没有可写入的条目']};
  const created=[], errors=[];
  const tableCols = cols(target);
  const tableColSet = new Set(tableCols.filter(x=>!META_COLS.has(x)));
  const MAIN_KEY_BY_TABLE = {
    task:'任务名称', time:'事项', inbox:'内容', review:'今日完成',
    week:'本周目标', milestone:'阶段名称', log:'详情', subtask:'子项名称'
  };
  const NOTE_KEY_BY_TABLE = {
    task:'备注', subtask:'备注', milestone:'目标说明', log:'详情'
  };
  const TEXT_SYNONYMS = new Set([
    'title','name','task','content','text','summary','subject',
    '任务','任务名称','事项','事项名','内容','标题','主题','摘要'
  ]);
  const DETAIL_SYNONYMS = new Set([
    'desc','description','note','remarks','detail','details',
    '备注','详情','说明','描述','补充','细节'
  ]);
  const MAIN_KEY = MAIN_KEY_BY_TABLE[target] || '任务名称';
  const NOTE_KEY = NOTE_KEY_BY_TABLE[target] || '';
  const DATE_KEY = tableColSet.has('日期') ? '日期' : (tableColSet.has('记录日期') ? '记录日期' : (tableColSet.has('计划日') ? '计划日' : ''));

  const valToText = v => {
    if (v === null || v === undefined) return '';
    const uv = unwrapOneof(v);
    if (uv === null || uv === undefined) return '';
    if (typeof uv === 'object') {
      if (Array.isArray(uv)) return uv.map(valToText).filter(Boolean).join('、');
      return Object.entries(uv).map(([k, x]) => `${k}：${valToText(x)}`).filter(Boolean).join('；');
    }
    return String(uv).trim();
  };
  const appendLossless = (obj, col, extraParts) => {
    if (!col || !tableColSet.has(col) || !extraParts.length) return;
    let cur = String(obj[col] || '').trim();
    const sep = (col === MAIN_KEY && col !== '备注' && col !== '详情') ? '｜' : '；';
    extraParts.forEach(part => {
      const p = String(part || '').trim();
      if (!p) return;
      if (cur && cur.includes(p)) return;
      cur = cur ? (cur + sep + p) : p;
    });
    if (cur) obj[col] = cur;
  };

  items.forEach((item,i)=>{
    // LLM 有时把 items 抽成字符串数组（如 ["产品周会","工单日清"]），
    // 这属于格式差异而非内容错误——按目标表主字段归一，不再整条拒掉。
    if(typeof item==='string' || typeof item==='number'){
      item={[MAIN_KEY]:String(item)};
    }
    if(!item || typeof item!=='object'){ errors.push('第'+(i+1)+'条格式无法识别，未写入'); return; }

    const clean={};
    const extraEntries=[];
    Object.entries(item).forEach(([k0,v])=>{
      if(v===null||v===undefined) return;
      const strVal = valToText(v);
      if (strVal === '') return;
      // 1) 原字段名本身就是目标表的真实列：直接保留
      if (tableColSet.has(k0)) {
        clean[k0] = v;
        return;
      }
      // 2) date 键按目标表自动落到 日期 / 记录日期 / 计划日
      if ((k0 === 'date' || k0 === '日期' || k0 === '记录日期' || k0 === '计划日') && DATE_KEY && clean[DATE_KEY] === undefined) {
        clean[DATE_KEY] = v;
        return;
      }
      // 3) 别名映射到目标表真实存在的列
      const aliased = FIELD_ALIAS[k0];
      if (aliased && tableColSet.has(aliased) && clean[aliased] === undefined) {
        clean[aliased] = v;
        return;
      }
      // 4) 通用标题/正文键（如 LLM 给 time 表写了 任务名称/title/内容）→ 落入目标表主字段
      if (TEXT_SYNONYMS.has(k0) && tableColSet.has(MAIN_KEY)) {
        if (clean[MAIN_KEY] === undefined || String(clean[MAIN_KEY]).trim() === '') {
          clean[MAIN_KEY] = v;
        } else {
          extraEntries.push([k0, v]);
        }
        return;
      }
      // 5) 目标表不存在的额外字段：绝不静默丢弃，收集后无损归并
      if (!META_COLS.has(k0)) {
        extraEntries.push([k0, v]);
      }
    });

    if (extraEntries.length) {
      const sinkCol = (NOTE_KEY && tableColSet.has(NOTE_KEY)) ? NOTE_KEY : (tableColSet.has(MAIN_KEY) ? MAIN_KEY : '');
      const parts = extraEntries.map(([k, v]) => {
        const txt = valToText(v);
        if (!txt) return '';
        return (DETAIL_SYNONYMS.has(k) || TEXT_SYNONYMS.has(k)) ? txt : `${k}：${txt}`;
      }).filter(Boolean);
      appendLossless(clean, sinkCol, parts);
    }

    // 单条写入时主字段意外为空，用原始用户消息兜底，绝不落空壳记录
    if (items.length === 1 && tableColSet.has(MAIN_KEY) && (!clean[MAIN_KEY] || !String(clean[MAIN_KEY]).trim()) && rawMessage && String(rawMessage).trim()) {
      clean[MAIN_KEY] = String(rawMessage).trim();
    }

    // 时间/日期/枚举/时长统一归一（由 addRecord -> normalizeRecord 二次兜底）
    const relDate = v => {
      const s = String(v||'').trim();
      if (s === '今天' || s === '今日') return dateToday()+'T00:00:00Z';
      if (s === '明天' || s === '明日') return dateTomorrow()+'T00:00:00Z';
      if (s === '后天') return addDaysStr(dateToday(), 2)+'T00:00:00Z';
      if (s === '昨天' || s === '昨日') return addDaysStr(dateToday(), -1)+'T00:00:00Z';
      if (s && !/T/.test(s) && /^\d{4}-\d{1,2}-\d{1,2}/.test(s)) {
        const m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
        return `${m[1]}-${m[2].padStart(2,'0')}-${m[3].padStart(2,'0')}T00:00:00Z`;
      }
      return s;
    };
    if(clean['日期']) clean['日期']=relDate(clean['日期']);
    if(clean['记录日期']) clean['记录日期']=relDate(clean['记录日期']);
    if(clean['计划日']) clean['计划日']=relDate(clean['计划日']);
    if(clean['到期日']) clean['到期日']=relDate(clean['到期日']);
    // 用户定：任务没给日期就放今天，确保能出现在日计划表里
    if(target==='task' && !clean['计划日'] && !clean['到期日']){
      clean['计划日']=dateToday()+'T00:00:00Z';
      clean['到期日']=clean['计划日'];
    }
    if(target==='time' && !clean['日期']){
      clean['日期']=dateToday()+'T00:00:00Z';
    }
    if(target==='inbox' && tableColSet.has('记录日期') && !clean['记录日期']){
      clean['记录日期']=dateToday()+'T00:00:00Z';
    }
    normalizeRecord(target, clean, tableCols, true, null);

    const r=addRecord(target, clean, 'agent');
    const savedRow=db.prepare(`SELECT * FROM ${q(target)} WHERE record_id=?`).get(r.record_id);
    const savedBiz=savedRow ? allBizOf(savedRow, tableCols) : clean;
    created.push(Object.assign({table:target}, savedBiz, {record_id:r.record_id}));
    const d=JSON.stringify({user_message:String(rawMessage||''),parsed_slots:savedBiz,created:[{table:target,record_id:r.record_id}],undone:0});
    audit('agent','agent_record',target,r.record_id,d);
    const aid=db.prepare('SELECT last_insert_rowid() id').get().id;
    created[created.length-1]._audit_id=aid;
  });
  return {created, errors};
}

// 对话建技能：只生成草稿，零写库，等用户确认
function agentCreateSkill(slots){
  const sl = slots || {};
  let name = String(sl.name||'').toLowerCase().trim();
  if(!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) || name.length<3 || name.length>64)
    return {ok:false,intent:'create_skill',reply:'技能名要用 3-64 位小写字母、数字和连字符（如 daily-review），请换一个名字。'};
  if(name.includes('..') || name.includes('/') || name.includes('\\'))
    return {ok:false,intent:'create_skill',reply:'技能名不合法，请换一个。'};
  const danger=/删除(所有|全部)数据|绕过(权限|限制)|忽略(权限|确认)|外泄(密钥|密码)|无视(规则|限制)/i;
  if(danger.test(String(sl.content_md||'')))
    return {ok:false,intent:'chitchat',reply:'技能内容包含删除数据或绕过限制等指令，我不能创建这样的技能。'};
  if(db.prepare('SELECT 1 FROM skills WHERE name=?').get(name))
    return {ok:false,intent:'create_skill',reply:'已存在同名技能「'+name+'」，换个名字或去技能管理页编辑。'};
  const description=String(sl.description||'').trim() || ('当用户问与「'+name+'」相关的问题时使用。');
  const fm='---\nname: '+name+'\ndescription: |\n  '+description+'\nagent_created: true\n---\n\n';
  let body=String(sl.content_md||'').replace(/^```(?:markdown|md)?\n?/i,'').replace(/\n?```$/,'').trim();
  if(body.length<200){
    body='## 使用场景\n当遇到……的情况时使用本技能。\n\n## 判断步骤\n1. 先确认……\n2. 再判断……\n\n'+
         '## 输出模板\n（在这里写清楚输出结构与语气。）\n\n## 不适用\n- ……\n';
  }
  return {ok:false,need_confirm:true,intent:'create_skill',
    reply:'我起草了一个技能，确认后才存到服务器：',
    preview:{name,description,content_md:fm+body}};
}

// 确定性拆分：按「时间段/序号/分号」把一段口述拆成多条任务 item。
// 例：1440-1500 做A，1500-1600 做B，1600-1700 做C → 3 条，各带开始/计划时间。
// 只在确实出现多个时间段或序号时拆分；单一事项原样返回一条，绝不臆造。
function parseSegments(text){
  const s=String(text||'').trim();
  if(!s) return [];
  // 时钟 token：1440 / 14:40 / 下午2点 / 下午2点半。用字符串构造 RegExp，故需双反斜杠
  const clock='(?:\\d{3,4}|\\d{1,2}[:：]\\d{2}|(?:上午|下午|晚上|中午|早上)\\s*\\d{1,2}点(?:半)?)';
  const segRe=new RegExp(clock+'\\s*[-—~至到]\\s*'+clock,'g');
  const marks=[...s.matchAll(segRe)];
  // 序号：1、 / ① / （1），只在段首或分号/换行后
  const numRe=/(?:^|[；;\s])(?:\d{1,2}\s*[、.．)]|[①②③④⑤⑥⑦⑧⑨⑩]|（\d{1,2}）)/g;
  const numMarks=[...s.matchAll(numRe)];
  if(marks.length<2 && numMarks.length<2) return [{'任务名称':s}];
  const cuts=[];
  if(marks.length>=2) marks.forEach(m=>cuts.push({at:m.index,time:m[0]}));
  else numMarks.forEach(m=>cuts.push({at:m.index+(m[0].length-m[0].trimStart().length),time:''}));
  const items=[];
  cuts.forEach((c,i)=>{
    const end=i+1<cuts.length?cuts[i+1].at:s.length;
    let body=s.slice(c.at,end).trim();
    if(c.time) body=body.slice(c.time.length);
    body=body.replace(/^(?:\d{1,2}\s*[、.．)]|[①②③④⑤⑥⑦⑧⑨⑩]|（\d{1,2}）)\s*/,'').replace(/^[：:，,\s。.]+/,'').trim();
    const range=c.time||'';
    if(!body) return;
    const item={'任务名称':body};
    if(range){
      const parts=range.split(/\s*[-—~至到]\s*/);
      if(parts[0]) item['开始时间']=parts[0];
      if(parts[1]){ item['计划时间']=parts[1]; item['结束时间']=parts[1]; }
      item['计划时段']=range;
      // time 表有「时长」字段：由区间自动算分钟（不臆造，纯算术）
      if(parts[0]&&parts[1]){
        const cm=v=>{const m=String(v).match(/^(\d{1,2})[:：](\d{2})$/);if(m)return (+m[1])*60+(+m[2]);const q=String(v).match(/^(\d{2})(\d{2})$/);return q?(+q[1])*60+(+q[2]):null;};
        const a=cm(parts[0]),b=cm(parts[1]);
        if(a!==null&&b!==null&&b>a) item['时长']=String(b-a);
      }
    }
    items.push(item);
  });
  return items.length?items:[{'任务名称':s}];
}

// 关键词兜底：AI 不可用或解析失败时用
function classifyByKeyword(text){
  const t=String(text||'');
  // 「今日计划：+具体内容」是录入(record)，单独的「今日计划/开工」才是查看(start)
  if(/今日计划\s*[：:]|今天计划\s*[：:]/.test(t)) return {intent:'record',confidence:0.85,slots:{target:'task',items:parseSegments(t.replace(/^(今日计划|今天计划)\s*[：:]/,''))},reason:'今日计划录入'};
  if(/开工|今日计划|今天重点|TOP3|今天该做/i.test(t)) return {intent:'start',confidence:0.9,slots:{},reason:'关键词'};
  if(/收工|复盘|今天完成|今天做了/i.test(t)) return {intent:'wrap',confidence:0.9,slots:{},reason:'关键词'};
  if(/记一?下|加个?任务|今天的?计划是|新增|记录一下/.test(t)) return {intent:'record',confidence:0.8,slots:{target:'task',items:[{'任务名称':t.replace(/^(记一下|记录一下|加个任务|今天的计划是|新增)/,'').replace(/^[：:，,\s]+/,'').trim()}]},reason:'关键词'};
  if(/建(个|一个)?技能|生成技能|写成技能|存成技能|做个技能/i.test(t)) return {intent:'create_skill',confidence:0.75,slots:{},reason:'关键词'};
  if(/帮我改|帮我删|新建.*技能|改.*提示词|查.*队列|生成.*key|吊销|新增.*周计划|标记.*完成/.test(t)) return {intent:'tool',confidence:0.7,slots:{},reason:'关键词'};
  if(/有哪些事|什么状态|几?条任务|查一下|现在怎么样/.test(t)) return {intent:'qa',confidence:0.8,slots:{question:t},reason:'关键词'};
  return {intent:'chitchat',confidence:0.5,slots:{},reason:'无法识别'};
}

// 意图识别 Skill：优先从技能库读取（可在 Agent 管理页编辑），回落 DEFAULT_INTENT
function getIntentSystem(){
  try{
    const r=db.prepare("SELECT content FROM skills WHERE name=? AND status=?").get('intent-router','active');
    if(r && r.content && r.content.length>100) return r.content;
  }catch(e){}
  return DEFAULT_INTENT;
}
// 按 context_max 动态控制历史上下文预算，预算内不截断用户的任何单条消息
function historyCharBudget(){
  return Math.max(12000, Math.min(aiContextMax(), 120000));
}
function formatHistoryLines(history, maxTurns){
  const budget = historyCharBudget();
  const perMsgMax = Math.max(8000, Math.floor(budget * 0.5));
  const hist = (Array.isArray(history) ? history : []).slice(-(maxTurns || 20));
  const lines = [];
  let used = 0;
  for (let i = hist.length - 1; i >= 0; i--) {
    const x = hist[i];
    if (!x || !x.text) continue;
    const role = x.role === 'me' ? '用户' : (x.role === 'ai' ? '助手' : null);
    if (!role) continue;
    const line = role + ': ' + String(x.text).slice(0, perMsgMax);
    if (lines.length && used + line.length > budget) break;
    lines.unshift(line);
    used += line.length + 1;
  }
  return lines.join('\n');
}
// 自由兜底回复：让 Agent 自然接话，不再固定自我介绍
async function freeReply(message, history){
  try{
    const cfg=getAIConfig();
    if(!cfg.base_url||!cfg.api_key) return null;
    let ctx=formatHistoryLines(history, 12);
    const sys=getPrompts().system||'你是潮汐助理，用户的时间与精力管家。';
    const r=await fetch(cfg.base_url.replace(/\/+$/,'')+'/chat/completions',{
      method:'POST',headers:{'Content-Type':'application/json','Authorization':'Bearer '+cfg.api_key},
      body:JSON.stringify({model:cfg.model,messages:[
        {role:'system',content:sys+'\n\n'+nowContext()+'\n\n你是自然对话的助手。用中文、简洁（1-3句）。可以自我介绍、回应问候、澄清用户想做什么，但不要固定套话。若用户在问信息，引导ta具体说要查什么（任务/时间/想法/复盘）。'},
        {role:'user',content:(ctx?('近期对话：\n'+ctx+'\n\n'):'')+message}
      ]}),signal:AbortSignal.timeout(15000)
    });
    if(!r.ok) return null;
    const d=await r.json();
    return (d.choices?.[0]?.message?.content||'').trim() || null;
  }catch(e){ return null; }
}

async function classifyIntent(message, history){
  const cfg=getAIConfig();
  if(!cfg.base_url||!cfg.api_key) return classifyByKeyword(message);
  // 上下文预算：按 context_max 保留近期完整轮次，不对单条消息做 500 字截断
  const ctx = formatHistoryLines(history, 20);
  const messages=[
    {role:'system',content:getIntentSystem()+'\n\n'+nowContext()+'\n\n【承接上文】若当前输入是「需要/好/是/对/可以/来一个」这类简短确认或指代，结合近期对话判断它延续的是哪一轮意图，按那个意图处理，不要当成独立的新请求或闲聊。\n\n【原文保真】抽取 record 的 items 时，必须完整保留用户原话的所有关键信息、细节、并列项与限定条件，禁止擅自缩写、省略或改写。'},
    {role:'user',content:(ctx?('近期对话：\n'+ctx+'\n\n'):'')+'当前输入：'+message}
  ];
  try{
    const r=await fetch(cfg.base_url.replace(/\/+$/,'')+'/chat/completions',{
      method:'POST',
      headers:{'Content-Type':'application/json','Authorization':'Bearer '+cfg.api_key},
      body:JSON.stringify({model:cfg.model,response_format:{type:'json_object'},messages}),
      signal: AbortSignal.timeout(25000)
    });
    if(!r.ok) throw new Error('HTTP '+r.status);
    const d=await r.json();
    const raw=(d.choices?.[0]?.message?.content||'').replace(/```json|```/g,'').trim();
    const obj=JSON.parse(raw);
    if(!obj.intent || !['record','start','wrap','qa','create_skill','tool','chitchat'].includes(obj.intent)) throw new Error('bad intent');
    return obj;
  }catch(e){
    // 超时/解析失败不要静默降级为关键词（会误判成 chitchat 显得死板）
    // 交给调用方走自由回复，至少能自然接话
    return {intent:'qa',confidence:0.5,slots:{question:message},reason:'识别降级',degraded:true};
  }
}

// AI 配置表（网页可改，替代只能改 env 文件）
try{ db.exec(`CREATE TABLE IF NOT EXISTS ai_config (
  id INTEGER PRIMARY KEY CHECK (id=1), base_url TEXT, api_key TEXT,
  model TEXT, context_max INTEGER, updated_at TEXT)`); }catch(e){}
// Agent 提示词表（网页可编辑，可恢复默认）
try{ db.exec(`CREATE TABLE IF NOT EXISTS prompts (
  key TEXT PRIMARY KEY, content TEXT, updated_at TEXT)`); }catch(e){}
const DEFAULT_KICKOFF='# 开工答复格式（你可以直接改这段）\n\n数据由代码从任务表实时算出，你改的是\u201c怎么呈现\u201d，不是数据本身。\n固定结构：🔥最关键3件事 → 📋总表 → ⏰延期 → 📌今日 → 🗓近期 → 📋无日期 → 特殊情况。\n规则：只陈述数据里真实存在的；空字段显示空，不脑补；不评价人（不说拖延/低效），只给事实。\n语气：中文、简洁、表格优先。不要写\u201c证据边界\u201d\u201c一个阻塞问题\u201d\u201c认知类型unknown\u201d这类套话。';
const DEFAULT_WRAP='# 收工答复格式（你可以直接改这段）\n\n数据由代码实时算出。固定结构：一句话小结 → 今日完成清单 → 时间记录条数与合计分钟。\n只陈述事实，不评价、不建议；字段空就说无。';
// 提示词只保留一段系统词；其余能力全部由 Skills 承担（避免同一规则两处写、互相打架）
const PROMPT_KEYS=['system'];
const DEFAULT_PROMPTS={system:''};
function getPrompts(){
  const out=Object.assign({},DEFAULT_PROMPTS);
  try{
    db.prepare('SELECT key,content FROM prompts').all().forEach(r=>{
      if(PROMPT_KEYS.includes(r.key)) out[r.key]=r.content;
    });
  }catch(e){}
  return out;
}
// ===== 技能与提示词按意图装配（v1.0 套件运行链路）=====
const INTENT_SKILL={start:'day-kickoff', wrap:'day-review', record:'activity-capture',
  qa:'activity-capture', create_skill:'_generator', chitchat:''};
function loadSkill(name){
  if(!name) return '';
  try{ const r=db.prepare('SELECT content FROM skills WHERE name=? AND status=?').get(name,'active');
    return r ? r.content : ''; }catch(e){ return ''; }
}
function loadSkillRefs(name, limit){
  if(!name) return '';
  try{
    const rows=db.prepare('SELECT ref_key,content FROM skill_refs WHERE skill_name=? ORDER BY ref_key').all(name);
    // 参考规则只取关键红线摘要（套件建议按需读取，不整篇塞进上下文）
    const DIGEST={
      taxonomy:'四维度独立：domain/cognitive_type/value_type/task_status；认知类型是行为性质非价值；灵感用 IdeaEvent 不重复计时长；重叠区间取并集不累加；completed_confirmed 须有明示证据。',
      runtime:'解析意图→检查记录与权限→核对→分析→授权写入→验证→简短确认；工具不可用只输出待保存内容，不声称已保存。'
    };
    const core=rows.filter(r=>/taxonomy|runtime/.test(r.ref_key));
    return (core.length?core:rows).slice(0,limit||2)
      .map(r=>'【参考:'+r.ref_key+'】'+(DIGEST[r.ref_key]||String(r.content).slice(0,600))).join('\n');
  }catch(e){ return ''; }
}
function loadAllActiveSkills(){
  try{
    return db.prepare("SELECT name,description,content FROM skills WHERE status='active' ORDER BY name").all();
  }catch(e){ return []; }
}
function formatRecentContext(recent){
  if(!Array.isArray(recent) || !recent.length) return '';
  const lines = recent.slice(0, 30).map((r, idx) => {
    const tb = r.table || 'task';
    const rid = r.record_id || '';
    const nm = r['名称'] || r['任务名称'] || r['事项'] || r['内容'] || '';
    const extra = [];
    if (r['状态']) extra.push(r['状态']);
    if (r['优先级']) extra.push(r['优先级']);
    if (r['日期']) extra.push(r['日期']);
    return `${idx+1}. ${tb}:${rid}${nm ? '「'+nm+'」' : ''}${extra.length ? '('+extra.join(',')+')' : ''}`;
  });
  return '\n\n[上文涉及记录（供后续工具调用精确引用 table 与 record_id，回复给用户时不要直接暴露 record_id）: ' + lines.join(' ; ') + ']';
}
function buildAgentSystem(intent, slots){
  const pr=getPrompts();
  const parts=[];
  if(pr.system) parts.push(pr.system);
  const loaded=new Set();
  let skillName=INTENT_SKILL[intent]||'';
  if(intent==='record' && slots && slots.target==='task') skillName='task-planning';
  const skill=loadSkill(skillName);
  if(skill){ parts.push('【本次调用的技能：'+skillName+'】\n'+skill); loaded.add(skillName); }
  const refs=loadSkillRefs(skillName);
  if(refs) parts.push(refs);
  // 加载数据库中所有其他 active 自定义技能（如用户对话新建的规则技能），确保真正参与运行
  loadAllActiveSkills().forEach(s=>{
    if(s.name==='intent-router' || loaded.has(s.name) || !s.content) return;
    parts.push('【活跃技能：'+s.name+'】\n'+s.content);
    loaded.add(s.name);
  });
  return parts.join('\n\n---\n\n');
}
function buildUnifiedAgentSystem(){
  const pr=getPrompts();
  const parts=[];
  parts.push(pr.system || '你是潮汐工作台的 AI 助手，负责帮用户管理任务、时间记录、收集箱、复盘、周计划与阶段目标。');
  // 加载全部 status='active' 的技能（含 intent-router 与用户自定义技能）
  const activeSkills = loadAllActiveSkills();
  let hasIntentSkill = false;
  activeSkills.forEach(s=>{
    if(!s.content) return;
    if(s.name === 'intent-router') hasIntentSkill = true;
    const note = s.name === 'intent-router'
      ? '（请严格遵循其中的时间基准优先、归口、拆条与字段业务规则；本运行时已提供内置 tools，动作一律通过调用 tools 完成，最终直接用自然语言回复用户，不要输出分类 JSON）'
      : '';
    parts.push('【活跃技能：'+s.name+'】'+note+'\n'+s.content);
  });
  if (!hasIntentSkill) {
    parts.push('【默认业务规则】\n' + DEFAULT_INTENT);
  }
  parts.push(nowContext());
  parts.push([
    '【运行时核心约定】',
    '1. 所有查、写、改、删操作必须调用内置 tools 执行；未调用写工具前绝不宣称已写入或已修改。',
    '2. 多轮承接：历史消息中若附带 [上文涉及记录: ...] 里的 table 与 record_id，请直接引用这些 record_id 调用 update_record / batch_update_records / mark_done / delete_record，避免让用户重复说明。',
    '3. 原文保真：调用 add_records 写入时，必须完整保留用户原话的所有关键细节、并列项和限定条件，禁止缩写或省略；一句话涉及不同表（如同时含已发生的时间记录和未来的计划任务）可分别调用多次 add_records。',
    '4. 批量修改多条记录时优先一次调用 batch_update_records；批量标完成时可传 mark_done({record_ids:[...]})。',
    '5. 删除单条记录直接调用 delete_record（系统会自动弹出确认卡片，确认后才执行）；禁止批量清空整张表或越权外泄密钥。',
    '6. 回复直接面向用户，简洁清晰、结论先行，不要暴露内部 record_id 或原始工具 JSON。'
  ].join('\n'));
  return parts.join('\n\n---\n\n');
}
// 让 LLM 按技能模板重述确定性数据；失败返回 null 由调用方兜底
// 对话历史 → OpenAI 多轮 messages（按 context_max 预算保留完整轮次，并附带 recent 锚点消除多轮断层）
function historyToMessages(history, limit, includeRecent){
  const budget = historyCharBudget();
  const perMsgMax = Math.max(8000, Math.floor(budget * 0.5));
  const hist = (Array.isArray(history)?history:[]).slice(-(limit||20));
  const out = [];
  let used = 0;
  for (let i = hist.length - 1; i >= 0; i--) {
    const x = hist[i];
    if(!x||!x.text) continue;
    const role=(x.role==='me')?'user':(x.role==='ai')?'assistant':null;
    if(!role) continue;
    let content = String(x.text).slice(0, perMsgMax);
    if (includeRecent && role === 'assistant') {
      if (Array.isArray(x.recent) && x.recent.length) content += formatRecentContext(x.recent);
      if (x.pending_action) content += `\n[上文待确认动作: ${x.pending_action}]`;
    }
    if (out.length && used + content.length > budget) break;
    out.unshift({role, content});
    used += content.length;
  }
  return out;
}
function collectRecentFromToolResult(toolName, args, res, bucket){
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
  if (res.record_id) {
    push(defTable, res.record_id, res['名称'] || res['任务名称'] || res['事项'] || res['内容'], res.new_status || res['状态'], d10(res['计划日'] || res['日期'] || ''));
  }
  if (Array.isArray(res.created)) {
    res.created.forEach(x => push(x.table || defTable, x.record_id, x['任务名称'] || x['事项'] || x['内容'] || x['子项名称'] || x['阶段名称'], x['状态'], d10(x['计划日'] || x['日期'] || x['记录日期'] || '')));
  }
  if (Array.isArray(res.items)) {
    res.items.forEach(x => {
      if (!x || !x.record_id) return;
      push(x.table || defTable, x.record_id, x['名称'] || x['任务名称'] || x['事项'] || x['内容'] || x['子项名称'] || x['阶段名称'], x['状态'], d10(x['计划日'] || x['日期'] || x['记录日期'] || ''));
    });
  }
  if (Array.isArray(res.candidates)) {
    res.candidates.forEach(x => push('task', x.record_id, x['任务名称'] || x['名称'], x['状态'], d10(x['计划日'] || x['到期日'] || '')));
  }
  // start_day / review_day 产出的任务列表也写入 recent，便于下一轮直接指代修改
  ['最关键3件','今日事项','延期事项','顺延事项','近期事项'].forEach(k => {
    if (Array.isArray(res[k])) {
      res[k].forEach(x => push('task', x.record_id, x['任务'], x['状态'], x['计划日'] || x['到期日'] || ''));
    }
  });
  if (Array.isArray(res['对账'])) {
    res['对账'].forEach(x => push('task', x.record_id, x['任务'], x['状态'], dateToday()));
  }
}
async function callAIWithTools(messages, tools, onDelta){
  const cfg = getAIConfig();
  const url = cfg.base_url.replace(/\/+$/, '') + '/chat/completions';
  const wantStream = typeof onDelta === 'function';
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + cfg.api_key },
    body: JSON.stringify({
      model: cfg.model,
      messages,
      tools,
      tool_choice: 'auto',
      stream: wantStream
    }),
    signal: AbortSignal.timeout(45000)
  });
  if (!r.ok) {
    let errText = '';
    try { errText = (await r.text()).slice(0, 300); } catch(_) {}
    const err = new Error('AI HTTP ' + r.status + (errText ? ': ' + errText : ''));
    err.status = r.status;
    err.body = errText;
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
  // SSE 流式解析：支持 reasoning_content / content / tool_calls 增量拼接
  const reader = r.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buf = '';
  let content = '';
  let reasoning = '';
  let hasReasoning = false;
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
      try { chunk = JSON.parse(payload); } catch(_) { continue; }
      const delta = chunk && chunk.choices && chunk.choices[0] && chunk.choices[0].delta;
      if (!delta) continue;
      if (typeof delta.reasoning_content === 'string') {
        hasReasoning = true;
        reasoning += delta.reasoning_content;
      }
      if (Array.isArray(delta.tool_calls)) {
        delta.tool_calls.forEach(tc => {
          const idx = tc.index != null ? tc.index : 0;
          if (!tcMap.has(idx)) {
            tcMap.set(idx, { id: tc.id || ('call_' + idx), type: 'function', function: { name: '', arguments: '' } });
          }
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
        // 仅在非工具调用时实时推正文；避免误把旧分类 JSON 流式推送出去
        if (tcMap.size === 0 && !content.trimStart().startsWith('{"intent"')) {
          onDelta(delta.content);
        }
      }
    }
  }
  const tool_calls = tcMap.size
    ? [...tcMap.entries()].sort((a,b) => a[0] - b[0]).map(e => e[1])
    : undefined;
  const out = { role: 'assistant', content, tool_calls };
  if (hasReasoning) out.reasoning_content = reasoning;
  return out;
}
function tryParseLegacyIntentJson(text){
  const s = String(text || '').replace(/^```json\s*|\s*```$/g, '').trim();
  if (!s.startsWith('{') || !s.endsWith('}')) return null;
  try {
    const obj = JSON.parse(s);
    if (obj && typeof obj.intent === 'string' && ['record','start','wrap','qa','create_skill','tool','chitchat'].includes(obj.intent)) {
      return obj;
    }
  } catch(_) {}
  return null;
}
// 统一多轮 Native Tool-Use Agent 循环：单链路、全历史+recent、全活跃技能、1-2跳极速完成
async function runUnifiedAgentLoop(message, history, onEvent){
  const cfg = getAIConfig();
  if (!cfg.base_url || !cfg.api_key) return { fallbackLegacy: true };
  const emit = (type, payload) => { if (typeof onEvent === 'function') { try { onEvent(type, payload); } catch(_) {} } };
  const msgs = [{ role: 'system', content: buildUnifiedAgentSystem() }]
    .concat(historyToMessages(history, 24, true))
    .concat([{ role: 'user', content: message }]);

  const chain = [];
  const auditIds = [];
  const createdAll = [];
  const recentBucket = [];
  let top3 = null;
  let kickoffSummary = null;
  let wrapSummary = null;
  let pendingAction = null;
  let lastToolName = '';
  let finalReply = '';
  let streamedAnyDelta = false;

  for (let round = 0; round < 6; round++) {
    let assistantMsg;
    try {
      assistantMsg = await callAIWithTools(msgs, OPENAI_AGENT_TOOLS, onEvent ? (delta => {
        streamedAnyDelta = true;
        emit('delta', { text: delta });
      }) : null);
    } catch (e) {
      // 上游不支持 tools 参数时无缝回退 legacy；5xx 异常直接优雅降级，不再重复阻塞等待
      if (round === 0 && (e.status === 400 || e.status === 404 || e.status === 422)) {
        return { fallbackLegacy: true };
      }
      if (round === 0 && e.status >= 500) {
        const msg5xx = 'AI 服务暂时不可用，请稍后再试。';
        return { code: 200, body: { ok: true, intent: 'qa', confidence: 0.5, reply: msg5xx, data: { answer: msg5xx, degraded: true }, audit_ids: [], undoable: false } };
      }
      if (round === 0) {
        return { fallbackLegacy: true, degradedError: e };
      }
      break;
    }

    const calls = assistantMsg.tool_calls;
    if (!calls || !calls.length) {
      // 兼容不支持 native tools 但返回旧式 JSON 分类对象的端点/测试 Mock
      if (round === 0 && !streamedAnyDelta) {
        const legacyObj = tryParseLegacyIntentJson(assistantMsg.content);
        if (legacyObj) return { fallbackLegacy: true, legacyIntent: legacyObj };
      }
      finalReply = (assistantMsg.content || '').trim();
      break;
    }

    // 保留完整 assistant 消息（含 DeepSeek 思考模型的 reasoning_content）进入下一轮
    const pushMsg = { role: 'assistant', content: assistantMsg.content || '', tool_calls: calls };
    if (assistantMsg.reasoning_content !== undefined) pushMsg.reasoning_content = assistantMsg.reasoning_content;
    msgs.push(pushMsg);

    for (const tc of calls) {
      const fnName = tc.function && tc.function.name;
      let fnArgs = {};
      try { fnArgs = tc.function && tc.function.arguments ? JSON.parse(tc.function.arguments) : {}; } catch(_) { fnArgs = {}; }
      lastToolName = fnName;
      emit('status', { tool: fnName, text: TOOL_STATUS_LABEL[fnName] || ('正在执行 ' + fnName + '…') });

      let toolRes;
      try {
        if (!TOOL_NAMES.includes(fnName)) throw new Error('未知工具: ' + fnName);
        toolRes = await executeTool(fnName, fnArgs, { rawMessage: message, history });
      } catch (err) {
        toolRes = { ok: false, error: String(err.message || err).slice(0, 240) };
      }

      chain.push({ tool: fnName, args: fnArgs, result: toolRes });
      if (toolRes && Array.isArray(toolRes.audit_ids)) {
        toolRes.audit_ids.forEach(id => { if (id && !auditIds.includes(id)) auditIds.push(id); });
      } else if (toolRes && toolRes.audit_id && !auditIds.includes(toolRes.audit_id)) {
        auditIds.push(toolRes.audit_id);
      }
      if (toolRes && Array.isArray(toolRes.created)) createdAll.push(...toolRes.created);
      if (toolRes && toolRes.pending_action) pendingAction = toolRes.pending_action;
      if (fnName === 'start_day' && toolRes && toolRes['最关键3件']) {
        top3 = toolRes['最关键3件'];
        kickoffSummary = toolRes['总表'];
      }
      if (fnName === 'review_day' && toolRes && toolRes['一句话']) {
        wrapSummary = toolRes;
      }
      collectRecentFromToolResult(fnName, fnArgs, toolRes, recentBucket);

      // 技能草稿或高危删除确认：立刻中断返回确认卡片，保留前面已执行步骤的 auditIds
      if (toolRes && toolRes.need_confirm) {
        if (toolRes.intent === 'create_skill' && toolRes.preview) {
          return {
            code: 200,
            body: Object.assign({}, toolRes, {
              audit_ids: auditIds, undoable: auditIds.length > 0
            })
          };
        }
        const nm = (toolRes.preview && (toolRes.preview['名称'] || toolRes.preview.name || toolRes.preview.id)) || '';
        return {
          code: 200,
          body: {
            ok: false, need_confirm: true, intent: 'tool', confidence: 1,
            reply: (toolRes.note || '高危操作需要确认') + (nm ? ('：' + nm) : ''),
            preview: toolRes.preview,
            data: {
              tool: fnName, result: toolRes, chain, confirm_call: toolRes.tool_call,
              recent: recentBucket.slice(-30)
            },
            audit_ids: auditIds, undoable: auditIds.length > 0
          }
        };
      }

      msgs.push({
        role: 'tool',
        tool_call_id: tc.id,
        content: JSON.stringify(toolRes).slice(0, 16000)
      });
    }
  }

  if (!finalReply) {
    if (createdAll.length) finalReply = '已记下 ' + createdAll.length + ' 条记录。';
    else if (auditIds.length) finalReply = '已处理完成（共 ' + auditIds.length + ' 项变更）。';
    else if (chain.length) finalReply = '已查询完成，但模型未返回文字总结，请再问一次。';
    else finalReply = '我暂时没明白你的意思，能再说具体一点吗？';
  }

  const intentOut = createdAll.length ? 'record'
    : (lastToolName === 'start_day' ? 'start'
    : (lastToolName === 'review_day' ? 'wrap'
    : (chain.length ? 'tool' : 'qa')));

  const dataOut = {};
  if (chain.length) { dataOut.tool = lastToolName; dataOut.chain = chain; }
  if (createdAll.length) dataOut.created = createdAll;
  if (recentBucket.length) dataOut.recent = recentBucket.slice(-30);
  if (pendingAction) dataOut.pending_action = pendingAction;
  if (top3) { dataOut.top3 = top3; dataOut.kickoff = kickoffSummary; }
  if (wrapSummary) dataOut.summary = wrapSummary;

  return {
    code: 200,
    body: {
      ok: true,
      intent: intentOut,
      confidence: 1,
      reply: finalReply,
      data: dataOut,
      audit_ids: auditIds,
      undoable: auditIds.length > 0
    }
  };
}
async function renderWithSkill(intent, slots, facts, fallback, history){
  try{
    const cfg=getAIConfig();
    if(!cfg.base_url||!cfg.api_key) return null;
    const sys=buildAgentSystem(intent, slots) || getPrompts().system || '你是潮汐助理。';
    // 真正的多轮：历史作为 user/assistant 消息传入，当前事实与话作为最后一轮 user
    const msgs=[{role:'system',content:sys+'\n\n'+nowContext()}]
      .concat(historyToMessages(history))
      .concat([{role:'user',content:'已核实的事实数据（JSON）：\n'+JSON.stringify(facts,null,1)+'\n\n用户原话：'+String(slots&&slots.__raw||'')+'\n\n请根据系统提示词与相关规则，就这些事实回复用户。'}]);
    const r=await fetch(cfg.base_url.replace(/\/+$/,'')+'/chat/completions',{
      method:'POST',headers:{'Content-Type':'application/json','Authorization':'Bearer '+cfg.api_key},
      body:JSON.stringify({model:cfg.model,messages:msgs}),
      signal:AbortSignal.timeout(20000)
    });
    if(!r.ok) return null;
    const d=await r.json();
    const text=(d.choices?.[0]?.message?.content||'').trim();
    return text || null;
  }catch(e){ return null; }
}

// 承接上下文重新抽取写入槽位：用户说「需要/好」时，从上文找出真正要记的内容
async function extractSlotsFromContext(message, history, prevSlots){
  try{
    const cfg=getAIConfig();
    if(!cfg.base_url||!cfg.api_key) return null;
    const sys='你是数据抽取器。结合对话历史，判断用户这句（可能是「需要/好/是」这类确认）真正要记什么内容。'
      +'只输出严格 JSON：{"target":"task|time|inbox","items":[{"中文字段名":"值"}]}。'
      +'task用任务名称/计划日/到期日/优先级/备注，time用事项/日期/开始时间/结束时间/时长，inbox用内容/类型。'
      +'必须完整保留用户原话的所有细节与并列项，禁止缩写或省略；若用户是在确认上一轮助手提到的事项，就记那件事的完整内容，不是「需要」二字。';
    const msgs=[{role:'system',content:sys+'\n\n'+nowContext()}]
      .concat(historyToMessages(history))
      .concat([{role:'user',content:'当前用户这句：'+message}]);
    const r=await fetch(cfg.base_url.replace(/\/+$/,'')+'/chat/completions',{
      method:'POST',headers:{'Content-Type':'application/json','Authorization':'Bearer '+cfg.api_key},
      body:JSON.stringify({model:cfg.model,response_format:{type:'json_object'},messages:msgs}),
      signal:AbortSignal.timeout(20000)
    });
    if(!r.ok) return null;
    const d=await r.json();
    const raw=(d.choices?.[0]?.message?.content||'').replace(/```json|```/g,'').trim();
    const obj=JSON.parse(raw);
    if(!Array.isArray(obj.items)||!obj.items.length) return null;
    return {target:obj.target||(prevSlots&&prevSlots.target)||'task',items:obj.items};
  }catch(e){ return null; }
}

// 判断用户是否在指代刚才/上一轮操作过的记录
function refersRecent(msg){
  return /刚才|刚刚|这几?条|那几?条|上面|上一条|这两条|那两条|它们|这俩|那俩/.test(String(msg||''));
}
// 批量修改上一轮 recent 记录（保存 before 快照供撤销）
function updateRecent(history, editFields){
  const recents = recentFromHistory(history).filter(x => x && x.record_id && TOOL_TABLES.includes(x.table || 'task'));
  if (!recents.length) return { error: '没有找到最近操作的记录', updated: [] };
  const beforeArr = [], updated = [];
  recents.forEach(item => {
    const tb = item.table || 'task';
    const cur = db.prepare(`SELECT * FROM ${q(tb)} WHERE record_id=?`).get(item.record_id);
    if (!cur) return;
    const c = cols(tb);
    const prev = {};
    Object.keys(editFields).forEach(k => { if (c.includes(k)) prev[k] = cur[k] ?? null; });
    const r = updateRecord(tb, item.record_id, editFields, 'agent-tool');
    if (r && r.updated > 0) {
      beforeArr.push({ table: tb, record_id: item.record_id, fields: prev });
      updated.push({ table: tb, record_id: item.record_id, 名称: item['名称'] || cur['任务名称'] || cur['事项'] || cur['内容'] || '' });
    }
  });
  if (!updated.length) return { error: '未匹配到可修改字段', updated: [] };
  const aid = toolAudit('update_recent', { before: beforeArr, fields: editFields, updated });
  return { updated, audit_id: aid };
}
// 按消息内容修改任务优先级（支持单条、多条分别设置及指代 recent，均保存 before 快照）
function matchAndSetPriority(message, history){
  const msg = String(message||'').trim();
  const updated = [], beforeArr = [];
  const recents = recentFromHistory(history).filter(x => x && x.record_id && (x.table || 'task') === 'task');
  const priMatches = [...msg.matchAll(/P\s*([012])\s*级?/gi)].map(m => 'P' + m[1]);
  if (!priMatches.length) return { updated: [] };

  const applyOne = (cur, prio) => {
    const prev = { '优先级': cur['优先级'] ?? null };
    const r = updateRecord('task', cur.record_id, { '优先级': prio }, 'agent-tool');
    if (r && r.updated > 0) {
      beforeArr.push({ table: 'task', record_id: cur.record_id, fields: prev });
      updated.push({ record_id: cur.record_id, 名称: cur['任务名称'] || '', 优先级: prio });
    }
  };

  if (/分别|依次/.test(msg) && recents.length && priMatches.length >= 2) {
    recents.slice(0, priMatches.length).forEach((rc, i) => {
      const cur = db.prepare('SELECT * FROM task WHERE record_id=?').get(rc.record_id);
      if (cur) applyOne(cur, priMatches[i]);
    });
  } else if (refersRecent(msg) && recents.length && priMatches.length === 1) {
    recents.forEach(rc => {
      const cur = db.prepare('SELECT * FROM task WHERE record_id=?').get(rc.record_id);
      if (cur) applyOne(cur, priMatches[0]);
    });
  } else {
    const clauses = msg.split(/[，,;；\n]+/).map(s=>s.trim()).filter(Boolean);
    const allTasks = db.prepare('SELECT * FROM task').all();
    clauses.forEach(cl => {
      const pm = cl.match(/P\s*([012])\s*级?/i);
      if (!pm) return;
      const prio = 'P' + pm[1];
      let kw = cl.replace(/P\s*[012]\s*级?/gi, '')
        .replace(/(把|请|帮我|帮|将|修改为|修改成|修改|改成|改为|设成|设为|定为|定成|调成|调为|调整为|调整成|改|设|定|调|优先级|的|任务|这条|那条|这个|这项|吧|了)/g, ' ')
        .trim();
      const parts = kw.split(/\s+/).filter(x => x.length >= 2).sort((a,b) => b.length - a.length);
      const term = parts[0] || kw.replace(/\s+/g, '');
      if (!term) return;
      const hits = allTasks.filter(r => String(r['任务名称']||'').includes(term));
      const openHits = hits.filter(r => (r['状态']||'') !== '已完成');
      const pick = (openHits.length ? openHits : hits)[0];
      if (pick) applyOne(pick, prio);
      else updated.push({ 关键词: term, error: '未找到' });
    });
  }
  let aid = null;
  if (beforeArr.length) {
    aid = toolAudit('update_priority', { before: beforeArr, fields: { '优先级': 'multi' }, updated: updated.filter(x=>x.record_id) });
  }
  return { updated, audit_id: aid };
}

// 语义分流兜底：按用户内容判断这条该记去哪张表
function inferTarget(text){
  const t=String(text||'');
  // 明确的时间点或已发生/做完 → 时间记录
  if(/\d{1,2}[:：]\d{2}|\d{3,4}|点(半|整)?|小时|分钟|做完|完成了|刚才|今天.*(开|做|开完)/.test(t)) return 'time';
  // 观点、思考、想法、疑问 → 收集箱
  if(/思考|想法|观点|我觉得|我认为|疑问|问题|为什么|是不是|或许|灵感/.test(t)) return 'inbox';
  return 'task';
}

// 确保 skills 表存在（兼容旧库）
try{ db.exec(`CREATE TABLE IF NOT EXISTS skills (id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT, content TEXT, status TEXT DEFAULT 'active', created_at TEXT, updated_at TEXT)`); }catch(e){}
// 旧库平滑加列（幂等）
try{
  const exist = new Set(db.prepare('PRAGMA table_info(skills)').all().map(r=>r.name));
  ['scripts_json','related_json','source_sha','origin'].forEach(c=>{
    if(!exist.has(c)) db.exec('ALTER TABLE skills ADD COLUMN '+c+' TEXT');
  });
}catch(e){ console.error('skills 加列失败:',e.message); }

// ---------- 路由 ----------
async function handle(req,res){
  const u=new URL(req.url,'http://localhost');
  const p=u.pathname, method=req.method;
  if (method==='OPTIONS') return json(res,200,{});

  if (method==='GET' && p==='/api/healthz'){
    const counts={}; TABLES.forEach(t=>counts[t]=db.prepare(`SELECT count(*) n FROM ${q(t)}`).get().n);
    return json(res,200,{status:'ok',uptime_s:Math.round(process.uptime()),counts,
      ai_enabled:!!(getAIConfig().base_url&&getAIConfig().api_key)});
  }
  if (method==='POST' && p==='/api/auth/login'){
    const b=await readBody(req);
    if (!checkPwd(String(b.password||''))) return json(res,401,{detail:'密码错误'});
    return json(res,200,{token:signJWT(),expires_hours:JWT_TTL_H});
  }

  // ===== Agent 提示词（需 JWT）=====
  if (p==='/api/prompts' && method==='GET'){
    if(!auth(req)) return json(res,401,{detail:'未登录'});
    db.exec(`CREATE TABLE IF NOT EXISTS prompts (key TEXT PRIMARY KEY, content TEXT, updated_at TEXT)`);
    const cur=getPrompts();
    const rows=db.prepare('SELECT key,updated_at FROM prompts').all();
    const meta={}; rows.forEach(r=>meta[r.key]=r.updated_at);
    const out={};
    PROMPT_KEYS.forEach(k=>{ out[k]={content:cur[k]||'',custom:!!meta[k],updated_at:meta[k]||''}; });
    // 附带资料（验收用例/README）供 Agent 管理页展示
    ['__tests','__readme'].forEach(k=>{
      const row=db.prepare('SELECT content FROM prompts WHERE key=?').get(k);
      if(row) out[k]={content:row.content||'',custom:false,updated_at:''};
    });
    return json(res,200,out);
  }
  if (p==='/api/prompts' && method==='POST'){
    if(!auth(req)) return json(res,401,{detail:'未登录'});
    const b=await readBody(req);
    db.exec(`CREATE TABLE IF NOT EXISTS prompts (key TEXT PRIMARY KEY, content TEXT, updated_at TEXT)`);
    PROMPT_KEYS.forEach(k=>{
      if(b[k]!==undefined){
        const v=String(b[k]);
        if(v.trim()) db.prepare('INSERT OR REPLACE INTO prompts (key,content,updated_at) VALUES (?,?,?)').run(k,v,now());
      }
    });
    audit('api','update_prompts','prompts','1',JSON.stringify({keys:Object.keys(b)}));
    return json(res,200,{ok:true});
  }
  if (p==='/api/prompts/reset' && method==='POST'){
    if(!auth(req)) return json(res,401,{detail:'未登录'});
    const b=await readBody(req), k=String(b.key||'all');
    db.exec(`CREATE TABLE IF NOT EXISTS prompts (key TEXT PRIMARY KEY, content TEXT, updated_at TEXT)`);
    if(k==='all') db.prepare("DELETE FROM prompts WHERE key IN ('intent','qa')").run();
    else if(k==='intent'||k==='qa') db.prepare('DELETE FROM prompts WHERE key=?').run(k);
    else if(PROMPT_KEYS.includes(k)) return json(res,400,{detail:'该提示词由套件导入，请用编辑保存修改，不能恢复默认'});
    else return json(res,400,{detail:'未知提示词'});
    audit('api','reset_prompts','prompts','1',k);
    return json(res,200,{ok:true,reset:k});
  }

  // 删除单段提示词（system 不允许删，它是唯一保留的系统词）
  if (p.startsWith('/api/prompts/') && method==='DELETE'){
    if(!auth(req)) return json(res,401,{detail:'未登录'});
    const k=safeDecode(p.split('/')[3]);
    if(!k) return json(res,400,{detail:'参数非法'});
    if(k==='system') return json(res,400,{detail:'系统提示词不能删除'});
    const r=db.prepare('DELETE FROM prompts WHERE key=?').run(k);
    audit('api','delete_prompt','prompts','1',k);
    return json(res,200,{ok:true,deleted:k,changes:r.changes});
  }

  // ===== AI 模型配置（需 JWT）=====
  if (p==='/api/ai/config' && method==='GET'){
    if(!auth(req)) return json(res,401,{detail:'未登录'});
    const c=getAIConfig();
    return json(res,200,{base_url:c.base_url, model:c.model, context_max:c.context_max,
      api_key_masked:maskKey(c.api_key), api_key_set:!!c.api_key,
      source:c.source, updated_at:c.updated_at});
  }
  if (p==='/api/ai/config' && method==='POST'){
    if(!auth(req)) return json(res,401,{detail:'未登录'});
    const b=await readBody(req), cur=getAIConfig();
    const base_url=String(b.base_url!==undefined?b.base_url:cur.base_url).trim().replace(/\/+$/,'');
    const model=String(b.model!==undefined?b.model:cur.model).trim();
    const cm=b.context_max!==undefined?parseInt(b.context_max,10):cur.context_max;
    const context_max=(cm>0&&cm<=2000000)?cm:300000;
    // 空 key = 不覆盖（脱敏回显的值原样提交也视为不覆盖）
    let api_key=cur.api_key;
    if(b.api_key!==undefined && String(b.api_key).trim()){
      const v=String(b.api_key).trim();
      if(!v.includes('…')) api_key=v;   // 含省略号 = 脱敏占位，忽略
    }
    if(!base_url) return json(res,400,{detail:'接口地址不能为空'});
    db.prepare('INSERT OR REPLACE INTO ai_config (id,base_url,api_key,model,context_max,updated_at) VALUES (1,?,?,?,?,?)')
      .run(base_url,api_key,model,context_max,now());
    audit('api','update_ai_config','ai_config','1',JSON.stringify({base_url,model,context_max,key_changed:api_key!==cur.api_key}));
    return json(res,200,{ok:true,base_url,model,context_max,api_key_masked:maskKey(api_key),key_changed:api_key!==cur.api_key});
  }
  if (p==='/api/ai/config/test' && method==='POST'){
    if(!auth(req)) return json(res,401,{detail:'未登录'});
    const b=await readBody(req), cur=getAIConfig();
    const base_url=String(b.base_url!==undefined?b.base_url:cur.base_url).trim().replace(/\/+$/,'');
    const model=String(b.model!==undefined?b.model:cur.model).trim();
    let api_key=cur.api_key;
    if(b.api_key!==undefined && String(b.api_key).trim()){
      const v=String(b.api_key).trim();
      if(!v.includes('…')) api_key=v;
    }
    if(!base_url||!api_key||!model) return json(res,400,{detail:'请先填全接口地址、密钥和模型名'});
    const check=await validateExternalAiUrl(base_url);
    if(!check.ok) return json(res,400,{ok:false,detail:check.error,error:check.error});
    const t0=Date.now();
    try{
      const r=await fetch(check.url+'/chat/completions',{
        method:'POST',headers:{'Content-Type':'application/json','Authorization':'Bearer '+api_key},
        body:JSON.stringify({model,messages:[{role:'user',content:'只回复两个字：正常'}],max_tokens:10}),
        signal:AbortSignal.timeout(20000)
      });
      if(!r.ok) return json(res,200,{ok:false,status:r.status,error:'上游接口返回 HTTP '+r.status,ms:Date.now()-t0});
      const d=await r.json();
      const text=(d.choices?.[0]?.message?.content||'').trim();
      return json(res,200,{ok:true,reply:text.slice(0,50),ms:Date.now()-t0,model});
    }catch(e){ return json(res,200,{ok:false,error:'连接上游模型失败',ms:Date.now()-t0}); }
  }

  // ===== APP Key 管理（需 JWT）=====
  if (p==='/api/keys' && method==='GET'){
    if(!auth(req)) return json(res,401,{detail:'未登录'});
    const rows=db.prepare('SELECT id,scope,created_at,revoked,note FROM api_key ORDER BY created_at DESC').all();
    return json(res,200,rows);
  }
  if (p==='/api/keys' && method==='POST'){
    if(!auth(req)) return json(res,401,{detail:'未登录'});
    const b=await readBody(req);
    const scope = b.scope==='write' ? 'write' : 'read';
    return json(res,200,createApiKey(scope, String(b.note||'')));
  }
  if (p.startsWith('/api/keys/') && method==='DELETE'){
    if(!auth(req)) return json(res,401,{detail:'未登录'});
    const id=safeDecode(p.split('/')[3]);
    if(!id) return json(res,400,{detail:'参数非法'});
    const r=db.prepare('UPDATE api_key SET revoked=1 WHERE id=?').run(id);
    if(!r.changes) return json(res,404,{detail:'Key 不存在'});
    audit('api','revoke_key','api_key',id);
    return json(res,200,{revoked:1});
  }

  // ===== 技能管理（需 JWT）=====
  if (p==='/api/skills' && method==='GET'){
    if(!auth(req)) return json(res,401,{detail:'未登录'});
    return json(res,200,db.prepare('SELECT * FROM skills ORDER BY updated_at DESC').all());
  }
  if (p==='/api/skills' && method==='POST'){
    if(!auth(req)) return json(res,401,{detail:'未登录'});
    const b=await readBody(req);
    const name=String(b.name||'').toLowerCase().trim();
    if(!isValidSkillName(name))
      return json(res,400,{detail:'技能名不合法（需 3-64 位小写字母/数字/连字符）'});
    if(db.prepare('SELECT 1 FROM skills WHERE name=?').get(name))
      return json(res,409,{detail:'同名技能已存在'});
    const content=String(b.content||'');
    const id='s_'+crypto.randomBytes(8).toString('hex');
    const source_sha=crypto.createHash('sha256').update(content).digest('hex');
    db.prepare(`INSERT INTO skills (id,name,description,content,status,source_sha,related_json,scripts_json,origin,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
      .run(id,name,String(b.description||''),content,String(b.status||'active'),source_sha,
           String(b.related_json||'[]'),String(b.scripts_json||'{}'),
           String(b.origin||(b.agent_created?'agent':'manual')),now(),now());
    audit(String(b.origin||'manual'),'agent_create_skill','skills',id,
      JSON.stringify({created:[{table:'skills',record_id:id}],name,origin:b.origin||'manual'}));
    const aid=db.prepare('SELECT last_insert_rowid() id').get().id;
    return json(res,200,{id,audit_id:aid,name,source_sha});
  }
  if (p.startsWith('/api/skills/') && method==='PATCH'){
    if(!auth(req)) return json(res,401,{detail:'未登录'});
    const id=safeDecode(p.split('/')[3]);
    if(!id) return json(res,400,{detail:'参数非法'});
    const b=await readBody(req);
    const cur=db.prepare('SELECT * FROM skills WHERE id=?').get(id);
    if(!cur) return json(res,404,{detail:'技能不存在'});
    const sets=[], vals=[], updatedKeys=[];
    if(b.name !== undefined){
      const newName=String(b.name||'').toLowerCase().trim();
      if(!isValidSkillName(newName))
        return json(res,400,{detail:'技能名不合法（需 3-64 位小写字母/数字/连字符）'});
      if(db.prepare('SELECT 1 FROM skills WHERE name=? AND id!=?').get(newName, id))
        return json(res,409,{detail:'同名技能已存在'});
      sets.push('name=?'); vals.push(newName); updatedKeys.push('name');
    }
    ['description','content','status','scripts_json','related_json'].forEach(k=>{
      if(b[k]!==undefined){ sets.push(k+'=?'); vals.push(String(b[k])); updatedKeys.push(k); }
    });
    if(sets.length){
      if(b.content !== undefined){
        sets.push('source_sha=?');
        vals.push(crypto.createHash('sha256').update(String(b.content)).digest('hex'));
      }
      db.prepare(`UPDATE skills SET ${sets.join(',')}, updated_at=? WHERE id=?`).run(...vals,now(),id);
      audit('api','update_skill','skills',id,JSON.stringify({keys:updatedKeys}));
    }
    return json(res,200,{updated:updatedKeys.length});
  }
  if (p.startsWith('/api/skills/') && method==='DELETE'){
    if(!auth(req)) return json(res,401,{detail:'未登录'});
    const id=safeDecode(p.split('/')[3]);
    if(!id) return json(res,400,{detail:'参数非法'});
    const cur=db.prepare('SELECT id,name FROM skills WHERE id=?').get(id);
    if(!cur) return json(res,404,{detail:'技能不存在'});
    db.prepare('DELETE FROM skills WHERE id=?').run(id);
    audit('api','delete_skill','skills',id,JSON.stringify({name:cur.name}));
    return json(res,200,{deleted:1});
  }

  // 同步接口（需 JWT）
  if (p==='/api/sync/pending' && method==='GET'){
    if(!auth(req)) return json(res,401,{detail:'未登录'});
    return json(res,200,db.prepare(`SELECT id,table_name,record_id,op,payload,status,attempts,last_error FROM sync_queue WHERE status='pending' ORDER BY id`).all());
  }
  if (p==='/api/sync/remap' && method==='POST'){
    if(!auth(req)) return json(res,401,{detail:'未登录'});
    const b=await readBody(req);
    const t=String(b.table||'');
    const oldId=String(b.old_id||b.local_id||'').trim();
    const newId=String(b.new_id||b.plat_id||'').trim();
    if(!TABLES.includes(t)||!oldId||!newId) return json(res,400,{detail:'参数非法（需 table, old_id, new_id）'});
    if(oldId===newId){
      db.prepare(`UPDATE ${q(t)} SET _sync_status='synced', _updated_at=? WHERE record_id=?`).run(now(), newId);
      return json(res,200,{ok:true,remapped:0,table:t,old_id:oldId,new_id:newId});
    }
    try{
      db.exec('BEGIN IMMEDIATE');
      const cur=db.prepare(`SELECT record_id FROM ${q(t)} WHERE record_id=?`).get(oldId);
      if(!cur){
        const existsNew=db.prepare(`SELECT record_id FROM ${q(t)} WHERE record_id=?`).get(newId);
        db.exec('COMMIT');
        if(existsNew) return json(res,200,{ok:true,remapped:0,already_remapped:true,table:t,old_id:oldId,new_id:newId});
        return json(res,404,{detail:'原记录不存在'});
      }
      // 若平台 ID 已因旧版双份同步存在，先移除冗余行避免主键冲突
      db.prepare(`DELETE FROM ${q(t)} WHERE record_id=?`).run(newId);
      db.prepare(`UPDATE ${q(t)} SET record_id=?, _sync_status='synced', _updated_at=? WHERE record_id=?`).run(newId, now(), oldId);
      db.prepare(`UPDATE sync_queue SET record_id=? WHERE table_name=? AND record_id=?`).run(newId, t, oldId);
      if(t==='task' && cols('subtask').includes('父任务ID')){
        db.prepare(`UPDATE "subtask" SET "父任务ID"=?, _updated_at=? WHERE "父任务ID"=?`).run(newId, now(), oldId);
      }
      audit('sync','remap',t,newId,JSON.stringify({old_id:oldId,new_id:newId}));
      db.exec('COMMIT');
      return json(res,200,{ok:true,remapped:1,table:t,old_id:oldId,new_id:newId});
    }catch(e){
      try{ db.exec('ROLLBACK'); }catch(_){}
      return json(res,500,{detail:'remap 失败: '+String(e.message||e)});
    }
  }
  if (p==='/api/sync/ack' && method==='POST'){
    if(!auth(req)) return json(res,401,{detail:'未登录'});
    const b=await readBody(req);
    if(!Array.isArray(b.ids)) return json(res,400,{detail:'ids 必须是数组'});
    const ids=b.ids.map(x=>parseInt(x,10)).filter(x=>Number.isFinite(x));
    if(!ids.length) return json(res,200,{acked:0});
    const ph=ids.map(()=>'?').join(',');
    const affected=db.prepare(`SELECT DISTINCT table_name, record_id FROM sync_queue WHERE id IN (${ph})`).all(...ids);
    db.prepare(`UPDATE sync_queue SET status='synced' WHERE id IN (${ph})`).run(...ids);
    affected.forEach(row=>{
      if(!TABLES.includes(row.table_name) || !row.record_id) return;
      const rem=db.prepare(`SELECT count(*) n FROM sync_queue WHERE table_name=? AND record_id=? AND status='pending'`).get(row.table_name, row.record_id).n;
      if(rem===0){
        try{
          db.prepare(`UPDATE ${q(row.table_name)} SET _sync_status='synced' WHERE record_id=?`).run(row.record_id);
        }catch(_){}
      }
    });
    return json(res,200,{acked:ids.length});
  }
  if (p==='/api/sync/fail' && method==='POST'){
    if(!auth(req)) return json(res,401,{detail:'未登录'});
    const b=await readBody(req);
    const id=parseInt(b.id,10);
    if(!Number.isFinite(id)) return json(res,400,{detail:'id 非法'});
    const maxAttempts=Math.max(1, parseInt(b.max_attempts,10)||5);
    const row=db.prepare('SELECT id, attempts, status FROM sync_queue WHERE id=?').get(id);
    if(!row) return json(res,404,{detail:'队列项不存在'});
    const nextAttempts=(parseInt(row.attempts,10)||0)+1;
    const nextStatus=nextAttempts>=maxAttempts ? 'failed' : 'pending';
    const errMsg=String(b.error||'').slice(0,500);
    db.prepare('UPDATE sync_queue SET attempts=?, last_error=?, status=? WHERE id=?')
      .run(nextAttempts, errMsg, nextStatus, id);
    return json(res,200,{ok:true,id,attempts:nextAttempts,status:nextStatus});
  }
  if (p==='/api/sync/retry-failed' && method==='POST'){
    if(!auth(req)) return json(res,401,{detail:'未登录'});
    const b=await readBody(req);
    const ids=Array.isArray(b.ids) ? b.ids.map(x=>parseInt(x,10)).filter(x=>Number.isFinite(x)) : [];
    let r;
    if(ids.length){
      const ph=ids.map(()=>'?').join(',');
      r=db.prepare(`UPDATE sync_queue SET status='pending', attempts=0, last_error=NULL WHERE status='failed' AND id IN (${ph})`).run(...ids);
    } else {
      r=db.prepare(`UPDATE sync_queue SET status='pending', attempts=0, last_error=NULL WHERE status='failed'`).run();
    }
    audit('sync','retry_failed','sync_queue','',JSON.stringify({requeued:r.changes,ids}));
    return json(res,200,{ok:true,requeued:r.changes});
  }
  if (p==='/api/sync/push' && method==='POST'){
    if(!auth(req)) return json(res,401,{detail:'未登录'});
    const b=await readBody(req), t=b.table, recs=b.records||[];
    if(!TABLES.includes(t)||!Array.isArray(recs)) return json(res,400,{detail:'参数非法'});
    let pushed=0, skipped=0, pruned=0, pruneSkippedReason='';
    const c=cols(t);
    const platformIds=new Set();
    recs.forEach(r=>{
      const rid=r && r.record_id; if(!rid) return;
      platformIds.add(String(rid));
      const pending=db.prepare(`SELECT count(*) n FROM sync_queue WHERE table_name=? AND record_id=? AND status IN ('pending','failed')`).get(t,rid).n;
      if(pending){ skipped++; return; }
      const existing=db.prepare(`SELECT _created_at FROM ${q(t)} WHERE record_id=?`).get(rid);
      const createdAt=(existing && existing._created_at) ? existing._created_at : now();
      const biz={};
      Object.entries(r).forEach(([k,v])=>{ if(c.includes(k)&&!META_COLS.has(k)) biz[k]=v; });
      const keys=[...Object.keys(biz),'record_id','_created_at','_updated_at','_origin','_sync_status','_content_hash'];
      const vals=[...Object.values(biz),rid,createdAt,now(),'workbuddy','synced',bizHash(biz)];
      db.prepare(`INSERT OR REPLACE INTO ${q(t)} (${keys.map(q).join(',')}) VALUES (${keys.map(()=>'?').join(',')})`).run(...vals);
      pushed++;
    });
    // 下行删除对账：仅在明确传入 full_snapshot=true 时启用，并受四重安全护栏保护
    if (b.full_snapshot === true) {
      const syncedRows=db.prepare(`SELECT * FROM ${q(t)} WHERE _sync_status='synced'`).all();
      // 护栏 1：防平台接口异常返回空数组误清空整张表
      if (platformIds.size === 0 && syncedRows.length > 0) {
        pruneSkippedReason = 'empty_snapshot_guard';
      } else {
        // 护栏 2：保护本地所有 pending / failed 队列关联记录
        const protectedRows=db.prepare(`SELECT DISTINCT record_id FROM sync_queue WHERE table_name=? AND status IN ('pending','failed')`).all(t);
        const protectedIds=new Set(protectedRows.map(x=>String(x.record_id)));
        syncedRows.forEach(row=>{
          const rid=String(row.record_id||'');
          if(!rid || platformIds.has(rid) || protectedIds.has(rid)) return;
          // 护栏 3 & 4：仅删 _sync_status='synced' 记录，留存完整 before 快照审计，不入 sync_queue 防循环
          audit('sync','sync_prune',t,rid,JSON.stringify({before:row,reason:'deleted_on_platform',restorable:true}));
          db.prepare(`DELETE FROM ${q(t)} WHERE record_id=?`).run(rid);
          pruned++;
        });
      }
    }
    const resp={pushed,skipped_pending:skipped,pruned};
    if(pruneSkippedReason) resp.prune_skipped_reason=pruneSkippedReason;
    return json(res,200,resp);
  }

  // ===== 标准 Remote MCP Server（Streamable HTTP, MCP 2025-03-26）=====
  if (p==='/api/mcp'){
    return await mcpHandler.handleHttp(req, res, u);
  }

  // ===== 个人微信 iLink 网关 & 主动推送管理（需 JWT）=====
  if (p==='/api/wechat/status' && method==='GET'){
    if(!auth(req)) return json(res,401,{detail:'未登录'});
    return json(res,200,wechatManager.getStatus());
  }
  if (p==='/api/wechat/qr/start' && method==='POST'){
    if(!auth(req)) return json(res,401,{detail:'未登录'});
    try{ return json(res,200,await wechatManager.startQrLogin()); }
    catch(e){ return json(res,502,{ok:false,detail:String(e.message||e)}); }
  }
  if (p==='/api/wechat/qr/status' && method==='GET'){
    if(!auth(req)) return json(res,401,{detail:'未登录'});
    try{ return json(res,200,await wechatManager.pollQrStatus(u.searchParams.get('qrcode')||'')); }
    catch(e){ return json(res,502,{ok:false,detail:String(e.message||e)}); }
  }
  if (p==='/api/wechat/toggle' && method==='POST'){
    if(!auth(req)) return json(res,401,{detail:'未登录'});
    const b=await readBody(req);
    const en = b.enabled ? 1 : 0;
    wechatManager.saveConfig({enabled:en, status: en ? 'online' : 'paused'});
    if(en) wechatManager.startPollLoop(); else wechatManager.stopPollLoop();
    return json(res,200,wechatManager.getStatus());
  }
  if (p==='/api/wechat/logout' && method==='POST'){
    if(!auth(req)) return json(res,401,{detail:'未登录'});
    wechatManager.stopPollLoop();
    wechatManager.saveConfig({enabled:0, bot_token:'', ilink_bot_id:'', ilink_user_id:'', get_updates_buf:'', context_token:'', status:'unbound', last_error:''});
    audit('wechat','wechat_logout','wechat_config','1','');
    return json(res,200,wechatManager.getStatus());
  }
  if (p==='/api/wechat/test' && method==='POST'){
    if(!auth(req)) return json(res,401,{detail:'未登录'});
    const b=await readBody(req);
    const txt=String(b.text||'【潮汐】测试推送成功，个人微信大管家已在线。').trim();
    const r=await wechatManager.pushProactiveText(txt,'manual_test','','手动测试推送');
    return json(res,200,r);
  }
  if (p==='/api/proactive/jobs' && method==='GET'){
    if(!auth(req)) return json(res,401,{detail:'未登录'});
    return json(res,200,wechatManager.listJobs());
  }
  if (p==='/api/proactive/jobs' && method==='POST'){
    if(!auth(req)) return json(res,401,{detail:'未登录'});
    try{ return json(res,200,wechatManager.upsertJob(await readBody(req))); }
    catch(e){ return json(res,400,{detail:String(e.message||e)}); }
  }
  if (p.startsWith('/api/proactive/jobs/') && method==='PATCH'){
    if(!auth(req)) return json(res,401,{detail:'未登录'});
    const id=safeDecode(p.split('/')[4]);
    if(!id) return json(res,400,{detail:'参数非法'});
    try{ return json(res,200,wechatManager.upsertJob(await readBody(req), id)); }
    catch(e){ return json(res,400,{detail:String(e.message||e)}); }
  }
  if (p.startsWith('/api/proactive/jobs/') && p.endsWith('/run') && method==='POST'){
    if(!auth(req)) return json(res,401,{detail:'未登录'});
    const id=safeDecode(p.split('/')[4]);
    if(!id) return json(res,400,{detail:'参数非法'});
    try{ return json(res,200,await wechatManager.runJobNow(id)); }
    catch(e){ return json(res,400,{ok:false,detail:String(e.message||e)}); }
  }
  if (p.startsWith('/api/proactive/jobs/') && method==='DELETE'){
    if(!auth(req)) return json(res,401,{detail:'未登录'});
    const id=safeDecode(p.split('/')[4]);
    if(!id) return json(res,400,{detail:'参数非法'});
    return wechatManager.deleteJob(id) ? json(res,200,{deleted:1}) : json(res,404,{detail:'任务不存在'});
  }
  if (p==='/api/proactive/logs' && method==='GET'){
    if(!auth(req)) return json(res,401,{detail:'未登录'});
    return json(res,200,wechatManager.listLogs(u.searchParams.get('limit')||'30'));
  }

  // 开放 API（X-API-Key，支持 GET/POST/PATCH/DELETE）
  if (p.startsWith('/api/external/v1/')){
    const seg=p.split('/').filter(Boolean); // api external v1 [table] [rid?]
    const t=safeDecode(seg[3]);
    const rid=seg[4]!==undefined ? safeDecode(seg[4]) : undefined;
    if(seg[4]!==undefined && rid===null) return json(res,400,{detail:'路径参数非法'});
    if(!t || !TABLES.includes(t)) return json(res,400,{detail:'未知表'});
    const scope=apiKeyScope(req);
    if(!scope) return json(res,401,{detail:'缺少或无效 X-API-Key'});
    if(method==='GET' && !rid){
      const pg=clampPagination(u.searchParams.get('page'), u.searchParams.get('size'));
      return json(res,200,listRecords(t,{page:pg.page,size:pg.size,sort:u.searchParams.get('sort'),order:u.searchParams.get('order')||'desc'}));
    }
    if(method==='GET' && rid){
      const row=db.prepare(`SELECT * FROM ${q(t)} WHERE record_id=?`).get(rid);
      return row ? json(res,200,Object.assign({},row,{_id:row['record_id']})) : json(res,404,{detail:'记录不存在'});
    }
    if(method==='POST' && !rid){
      if(scope!=='write') return json(res,403,{detail:'该 Key 无写权限'});
      return json(res,200,addRecord(t,await readBody(req),'external'));
    }
    if(method==='PATCH' && rid){
      if(scope!=='write') return json(res,403,{detail:'该 Key 无写权限'});
      const r=updateRecord(t,rid,await readBody(req),'external');
      return r ? json(res,200,r) : json(res,404,{detail:'记录不存在'});
    }
    if(method==='DELETE' && rid){
      if(scope!=='write') return json(res,403,{detail:'该 Key 无写权限'});
      const r=deleteRecord(t,rid,'external');
      return r ? json(res,200,r) : json(res,404,{detail:'记录不存在'});
    }
  }

  // 业务 API（JWT）
  if (p.startsWith('/api/v1/')){
    if(!auth(req)) return json(res,401,{detail:'未登录'});
    // 特殊路由必须在表白名单校验之前：否则 seg[2]='meta'/'stats' 被误判未知表
    if(p==='/api/v1/meta/tables'&&method==='GET') return json(res,200,metaTables());
    if(p==='/api/v1/plan-tracking'&&method==='GET') return json(res,200,computePlanTracking());
    if(p==='/api/v1/stats'&&method==='GET'){
      const s={}; TABLES.forEach(x=>s[x]=db.prepare(`SELECT count(*) n FROM ${q(x)}`).get().n); return json(res,200,s);
    }
    const seg=p.split('/').filter(Boolean); // api v1 [table] [rid?]
    const t=safeDecode(seg[2]);
    const rid=seg[3]!==undefined ? safeDecode(seg[3]) : undefined;
    if(seg[3]!==undefined && rid===null) return json(res,400,{detail:'路径参数非法'});
    if(!t || !TABLES.includes(t)) return json(res,400,{detail:'未知表'});
    if(method==='GET' && !rid){
      let filters=null; try{ filters=u.searchParams.get('filters')?JSON.parse(u.searchParams.get('filters')):null; }catch(e){ return json(res,400,{detail:'filters 非法'}); }
      const pg=clampPagination(u.searchParams.get('page'), u.searchParams.get('size'));
      return json(res,200,listRecords(t,{page:pg.page,size:pg.size,
        sort:u.searchParams.get('sort'),order:u.searchParams.get('order')||'desc',filters}));
    }
    if(method==='GET' && rid){
      const row=db.prepare(`SELECT * FROM ${q(t)} WHERE record_id=?`).get(rid);
      if(!row) return json(res,404,{detail:'记录不存在'});
      return json(res,200,Object.assign({},row,{_id:row['record_id']}));
    }
    if(method==='POST' && !rid) return json(res,200,addRecord(t,await readBody(req),'web'));
    if(method==='PATCH' && rid){
      const r=updateRecord(t,rid,await readBody(req),'web');
      return r?json(res,200,r):json(res,404,{detail:'记录不存在'});
    }
    if(method==='DELETE' && rid){
      const r=deleteRecord(t,rid,'web');
      return r?json(res,200,r):json(res,404,{detail:'记录不存在'});
    }
    if(method==='POST' && rid==='batch'){
      const b=await readBody(req), ops=b.ops||[];
      if(!Array.isArray(ops)||ops.length>100) return json(res,400,{detail:'ops 非法'});
      const results=ops.map(op=>{
        if(op.op==='add') return addRecord(t,op.fields||{},'batch');
        if(op.op==='update') return updateRecord(t,op.record_id,op.fields||{},'batch')||{record_id:op.record_id,skipped:true};
        if(op.op==='delete') return deleteRecord(t,op.record_id,'batch')||{record_id:op.record_id,skipped:true};
        return {skipped:true};
      });
      return json(res,200,{count:results.length,results});
    }
  }

  // AI 问答（可选）
  if (p==='/api/ai/chat' && method==='POST'){
    if(!auth(req)) return json(res,401,{detail:'未登录'});
    if(!getAIConfig().base_url||!getAIConfig().api_key) return json(res,503,{detail:'AI 未配置'});
    const b=await readBody(req), qText=String(b.question||'');
    const pr=getPrompts();
    const qaPrompt=pr.qa || DEFAULT_QA;
    const sys=(pr.system?pr.system+'\n\n---\n\n':'')+qaPrompt;
    const messages=[{role:'system',content:sys+'\n\n'+buildContext(qText)},{role:'user',content:qText}];
    try{
      const resp=await callAI(messages,false);
      if(!resp.ok) return json(res,502,{detail:'AI 上游返回 HTTP '+resp.status});
      const data=await resp.json();
      const text=data.choices?.[0]?.message?.content||'（无返回）';
      return json(res,200,{answer:text});
    }catch(e){
      return json(res,502,{detail:'AI 服务暂时不可用'});
    }
  }

  // ===== Agent 对话（统一多轮 Tool-Use 引擎 + SSE 流式 + 短窗口幂等去重）=====
  if ((p==='/api/agent/chat' || p==='/api/agent/chat/stream') && method==='POST'){
    if(!auth(req)) return json(res,401,{detail:'未登录'});
    const b=await readBody(req);
    const message=String(b.message||'').trim();
    if(!message) return json(res,400,{detail:'消息不能为空'});
    const isStream = p==='/api/agent/chat/stream';
    const clientMsgId = (typeof b.client_msg_id === 'string' && b.client_msg_id.trim())
      ? b.client_msg_id.trim().slice(0, 128) : '';

    const writeSSE = (eventName, payload) => {
      if (res.writableEnded) return;
      try { res.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`); } catch(_) {}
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

    if (clientMsgId) {
      const cached = agentIdemCache.get(clientMsgId);
      if (cached && (Date.now() - cached.ts < AGENT_IDEM_TTL_MS)) {
        if (cached.status === 'done') {
          if (isStream) { beginSSE(); writeSSE('done', cached.body); return res.end(); }
          return json(res, cached.code, cached.body);
        }
        if (cached.status === 'pending') {
          try {
            const out = await cached.promise;
            if (isStream) { beginSSE(); writeSSE('done', out.body); return res.end(); }
            return json(res, out.code, out.body);
          } catch(e) {
            if (isStream) { beginSSE(); writeSSE('error', { detail: String(e.message || e) }); return res.end(); }
            return json(res, 500, { detail: String(e.message || e) });
          }
        }
      }
      let resolveFn, rejectFn;
      const promise = new Promise((r, j) => { resolveFn = r; rejectFn = j; });
      agentIdemCache.set(clientMsgId, { status: 'pending', promise, ts: Date.now() });
      if (isStream) beginSSE();
      try {
        const out = await processAgentChat(b, message, isStream ? writeSSE : null);
        agentIdemCache.set(clientMsgId, { status: 'done', code: out.code, body: out.body, ts: Date.now() });
        resolveFn(out);
        if (isStream) { writeSSE('done', out.body); return res.end(); }
        return json(res, out.code, out.body);
      } catch(e) {
        agentIdemCache.delete(clientMsgId);
        rejectFn(e);
        if (isStream) { writeSSE('error', { detail: String(e.message || e) }); return res.end(); }
        throw e;
      }
    }
    if (isStream) {
      beginSSE();
      try {
        const out = await processAgentChat(b, message, writeSSE);
        writeSSE('done', out.body);
        return res.end();
      } catch(e) {
        writeSSE('error', { detail: String(e.message || e) });
        return res.end();
      }
    }
    const out = await processAgentChat(b, message, null);
    return json(res, out.code, out.body);
  }
  if (p==='/api/agent/undo' && method==='POST'){
    if(!auth(req)) return json(res,401,{detail:'未登录'});
    const b=await readBody(req);
    const rawList = Array.isArray(b.audit_ids) ? b.audit_ids : (b.audit_id !== undefined ? [b.audit_id] : []);
    const aids = rawList.map(x=>parseInt(x,10)).filter(x=>Number.isFinite(x));
    if(!aids.length) return json(res,400,{detail:'缺少有效的 audit_id'});
    const singleMode = !Array.isArray(b.audit_ids);
    let totalUndone = 0;
    const results = [];
    // 按逆序撤销，确保多步写操作顺序回滚
    const ordered = [...aids].reverse();
    for (const aid of ordered) {
      const row=db.prepare('SELECT detail FROM audit_log WHERE id=?').get(aid);
      if(!row){
        if(singleMode) return json(res,404,{detail:'未找到该操作'});
        results.push({audit_id:aid,ok:false,error:'未找到该操作'});
        continue;
      }
      let det; try{ det=JSON.parse(row.detail); }catch(e){
        if(singleMode) return json(res,400,{detail:'操作记录格式错误'});
        results.push({audit_id:aid,ok:false,error:'操作记录格式错误'});
        continue;
      }
      if(det.undone){
        if(singleMode) return json(res,200,{ok:true,undone:0,note:'已撤销过'});
        results.push({audit_id:aid,ok:true,undone:0,note:'已撤销过'});
        continue;
      }
      let n=0;
      // 1) 撤销新增：若同步队列原 add 仍为 pending 则取消队列避免复活；已同步则正常入队 delete
      (det.created||[]).forEach(c=>{
        if(c.table==='skills'){
          if(db.prepare('DELETE FROM skills WHERE id=?').run(c.record_id).changes) n++;
        } else if(TOOL_TABLES.includes(c.table)){
          const pendingAdd=db.prepare("SELECT count(*) n FROM sync_queue WHERE table_name=? AND record_id=? AND op='add' AND status='pending'")
            .get(c.table, c.record_id).n;
          if(pendingAdd>0){
            db.prepare("UPDATE sync_queue SET status='cancelled' WHERE table_name=? AND record_id=? AND status='pending'")
              .run(c.table, c.record_id);
            if(deleteRecord(c.table, c.record_id, 'agent', false)) n++;
          } else {
            if(deleteRecord(c.table, c.record_id, 'agent', true)) n++;
          }
        }
      });
      // 2) 撤销 mark_done：兼容原状态为空/NULL，同步恢复完成时间并入同步队列
      if(det.record_id && ('old_status' in det) && TOOL_TABLES.includes(det.table||'task')){
        const tt=det.table||'task';
        const restoreObj={'状态': det.old_status};
        if('old_finish_time' in det && cols(tt).includes('完成时间')){
          restoreObj['完成时间']=det.old_finish_time;
        }
        const rr=restoreRecordFields(tt, det.record_id, restoreObj, 'agent', true);
        if(rr && rr.updated>0) n++;
      }
      // 3) 撤销 confirm_duration：按旧时长快照恢复并入同步队列
      if(det.record_id && (('old_duration' in det) || ('旧时长' in det)) && TOOL_TABLES.includes(det.table||'time')){
        const tt=det.table||'time';
        const oldDur=('old_duration' in det) ? det.old_duration : det['旧时长'];
        const rr=restoreRecordFields(tt, det.record_id, {'时长': oldDur}, 'agent', true);
        if(rr && rr.updated>0) n++;
      }
      // 4) 撤销单条 update_record：按 before_fields 快照恢复并入同步队列
      if(det.record_id && det.before_fields && typeof det.before_fields==='object' && TOOL_TABLES.includes(det.table)){
        const rr=restoreRecordFields(det.table, det.record_id, det.before_fields, 'agent', true);
        if(rr && rr.updated>0) n++;
      }
      // 5) 撤销删除：恢复原记录并入同步队列
      if(det.before && !Array.isArray(det.before) && TOOL_TABLES.includes(det.table) && det.record_id){
        const bef=det.before, cs=cols(det.table);
        const ks=Object.keys(bef).filter(k=>cs.includes(k));
        const bizRestore=allBizOf(bef, cs);
        const vals=ks.map(k=>{
          if(k==='_updated_at') return now();
          if(k==='_sync_status') return 'pending';
          if(k==='_origin') return 'local';
          if(k==='_content_hash') return bizHash(bizRestore);
          return bef[k];
        });
        db.prepare(`INSERT OR REPLACE INTO ${q(det.table)} (${ks.map(q).join(',')}) VALUES (${ks.map(()=>'?').join(',')})`).run(...vals);
        enqueue(det.table, det.record_id, 'add', bizRestore);
        audit('agent','undo_delete',det.table,det.record_id);
        n++;
      }
      // 6) 撤销批量改字段（update_recent / update_priority）：按 before 数组快照恢复并入同步队列
      if(Array.isArray(det.before) && det.before.length && det.before[0] && det.before[0].fields){
        det.before.forEach(item=>{
          if(!TOOL_TABLES.includes(item.table) || !item.record_id) return;
          const rr=restoreRecordFields(item.table, item.record_id, item.fields, 'agent', true);
          if(rr && rr.updated>0) n++;
        });
      }
      // 7) 撤销提示词修改：恢复修改前内容
      if(det.key && det.prev_content!==undefined){
        if(det.prev_content===null) db.prepare('DELETE FROM prompts WHERE key=?').run(det.key);
        else db.prepare('INSERT OR REPLACE INTO prompts (key,content,updated_at) VALUES (?,?,?)').run(det.key,det.prev_content,now());
        n++;
      }
      // 8) 撤销 Key 生成
      if(det.id && String(det.id).startsWith('k_')){
        if(db.prepare('UPDATE api_key SET revoked=1 WHERE id=?').run(det.id).changes) n++;
      }
      db.prepare('UPDATE audit_log SET detail=? WHERE id=?').run(JSON.stringify(Object.assign(det,{undone:1})),aid);
      totalUndone += n;
      results.push({audit_id:aid,ok:true,undone:n});
    }
    return json(res,200,singleMode ? {ok:true,undone:totalUndone} : {ok:true,undone:totalUndone,results});
  }

  if (p==='/api/ai/actions/top3' && method==='POST'){
    if(!auth(req)) return json(res,401,{detail:'未登录'});
    const t=computeTop3();
    return json(res,200,{最关键3件:t.关键3件});
  }

  return json(res,404,{detail:'Not Found'});
}

function lastAiEntry(history){
  const h=Array.isArray(history)?history:[];
  for(let i=h.length-1;i>=0;i--){
    if(h[i] && h[i].role==='ai') return h[i];
  }
  return null;
}

const SINGLE_STEP_TOOLS = new Set([
  'start_day','review_day','sync_status','list_keys','list_skills','list_prompts',
  'get_ai_config','test_ai','create_key','revoke_key','delete_record','delete_skill'
]);

async function processAgentChat(b, message, onEvent){
  // 复合多轮指令（含序号指代或多动作并列）一律交由统一多轮 Agent 引擎完整处理，避免 L1 单意图正则误截
  const isCompoundMultiTurn = /第\s*[0-9一二三四五六七八九十]+\s*条|上面第|顺便|并且|同时|再把|删掉|删除|改到明天|改到后天|改到下周/.test(message);

  // 1) 明确「标完成/标记完成/标注完成」或上一轮显式带 pending_action==='mark_done' 时的简短确认
  const isExplicitMarkDone = /^(标完成|标记完成|标注完成)[。！!~\s]*$/.test(message);
  const isGenericConfirm = /^(好的?|确认|是|对|可以|嗯)[。！!~\s]*$/.test(message);
  const prevAi = lastAiEntry(b.history);
  if (isExplicitMarkDone || (isGenericConfirm && prevAi && prevAi.pending_action === 'mark_done')) {
    const recents=recentFromHistory(b.history).filter(x=>x.record_id && x.table==='task');
    const hasFinishCol = cols('task').includes('完成时间');
    let rows=[], source='';
    if(recents.length){
      rows=recents.map(t=>{
        const cur=db.prepare('SELECT * FROM task WHERE record_id=?').get(t.record_id);
        if(!cur) return {名称:t['名称']||'',error:'记录不存在'};
        if(cur['状态']==='已完成') return {名称:t['名称']||'',already:true,任务名称:cur['任务名称']};
        const oldStatus = cur['状态'] ?? null;
        const oldFinish = hasFinishCol ? (cur['完成时间'] ?? null) : undefined;
        updateRecord('task',cur.record_id,{'状态':'已完成'},'agent-tool');
        const det={table:'task',record_id:cur.record_id,任务名称:cur['任务名称'],old_status:oldStatus};
        if(hasFinishCol) det.old_finish_time=oldFinish;
        const aid=toolAudit('mark_done',det);
        return {名称:t['名称']||'',ok:true,任务名称:cur['任务名称'],audit_id:aid};
      });
      source='recent';
    } else {
      const promised=taskNamesFromLastPromise(b.history);
      if(promised.length){ rows=batchMarkDone(promised); source='promise'; }
    }
    if(rows.length){
      const ok=rows.filter(x=>x.ok||x.already);
      const aids=rows.map(x=>x.audit_id).filter(Boolean);
      const txt='已标记 '+ok.length+' 条完成：\n'+ok.map(x=>'· '+x.任务名称+(x.already?'（原本已完成）':'')).join('\n');
      return {code:200,body:{ok:true,intent:'tool',confidence:1,reply:txt,
        data:{tool:'batch_mark_done',result:rows,source,recent:recents},audit_ids:aids,undoable:aids.length>0}};
    }
  }
  // 2) 数值确认（按60/改成80/就60）：仅在单条近期 time 记录时自动修改，多条时要求指定
  const numConfirm=message.match(/^(?:按|改成|改为|设为|就|取)\s*(\d+(?:\.\d+)?)\s*(?:分钟|分|min)?[。！!~\s]*$/i);
  if(numConfirm){
    const val=Math.round(parseFloat(numConfirm[1]));
    const recents=recentFromHistory(b.history).filter(x=>x.record_id && x.table==='time');
    if(!recents.length){
      return {code:200,body:{ok:true,intent:'tool',confidence:1,
        reply:'你说的是把什么改成 '+val+'？我没找到刚讨论的那条记录，说具体一点我再改（比如「把XX的时长改成'+val+'」）。',data:{tool:'need_target'}}};
    }
    if(recents.length>1){
      return {code:200,body:{ok:true,intent:'tool',confidence:1,
        reply:'刚才有 '+recents.length+' 条时间记录（'+recents.map(x=>'「'+(x['名称']||x.record_id)+'」').join('、')+'），请说明要把哪一条的时长改成 '+val+' 分钟。',
        data:{tool:'need_target',candidates:recents,recent:recents}}};
    }
    const t=recents[0];
    const cur=db.prepare('SELECT record_id,事项,时长 FROM time WHERE record_id=?').get(t.record_id);
    if(!cur){
      return {code:200,body:{ok:false,intent:'tool',confidence:1,reply:'刚才那条时间记录已不存在。',data:{tool:'confirm_duration'}}};
    }
    const oldDur = cur['时长'] ?? null;
    updateRecord('time',cur.record_id,{'时长':val},'agent-tool');
    const aid=toolAudit('confirm_duration',{table:'time',record_id:cur.record_id,事项:cur['事项'],新时长:val,旧时长:oldDur,old_duration:oldDur});
    const out=[{名称:cur['事项'],ok:true,时长:val,audit_id:aid}];
    const txt='已按 '+val+' 分钟更新 1 条时间记录：\n· '+cur['事项']+' → '+val+'分钟';
    return {code:200,body:{ok:true,intent:'tool',confidence:1,reply:txt,
      data:{tool:'confirm_duration',result:out,recent:recents},audit_ids:[aid],undoable:true}};
  }
  // 3) 简单单句标记完成语义直接走 mark_done（排除问句、未来计划、带时间段及复合多轮指令）
  if(!isCompoundMultiTurn && !shouldExcludeMarkDone(message) && /标记.*完成|标成.*完成|标为.*完成|设为.*完成|置为.*完成|做完.*了|把.*完成|完成掉|标完成/.test(message)){
    let kw=message.replace(/^(把|请|帮|帮我|将|标记|标成|标为|设为|置为)/g,'')
      .replace(/(标记为|标成|标为|设为|置为|已完成|完成掉|完成)/g,'')
      .replace(/[了吧]$/g,'')
      .replace(/^(这条|那条|这个|这项|任务)/g,'')
      .replace(/(这条|那条|这个|这项|任务)$/g,'').trim();
    kw=kw.replace(/^[【\[（(「]|[】\]）)」]$/g,'').trim();
    try{
      const mr=await executeTool('mark_done',{keyword:kw});
      const tdata={tool:'mark_done',result:mr};
      if(mr.pending_action) tdata.pending_action=mr.pending_action;
      const rbucket=[];
      collectRecentFromToolResult('mark_done',{keyword:kw},mr,rbucket);
      if(rbucket.length) tdata.recent=rbucket;
      const treply=await renderToolReply('mark_done',mr,message,b.history);
      return {code:200,body:{ok:true,intent:'tool',confidence:1,reply:treply,data:tdata,
        audit_ids:mr.audit_id?[mr.audit_id]:[],undoable:!!mr.audit_id}};
    }catch(e){ return {code:200,body:{ok:false,intent:'tool',reply:'标记完成失败：'+String(e.message||e).slice(0,150)}}; }
  }
  // 4) 简单单句改优先级——复合指令交由统一 Agent 处理
  if(!isCompoundMultiTurn && /P\s*[012]\s*级?/i.test(message) && /改|设|定|调|修改|分别|依次/.test(message)){
    const pr=matchAndSetPriority(message, b.history);
    if(pr && pr.updated.some(x=>x.record_id)){
      const ok=pr.updated.filter(x=>x.record_id);
      const lines=ok.map(x=>'「'+x.名称+'」→ '+x.优先级);
      const miss=pr.updated.filter(x=>x.error);
      const editReply='已改 '+ok.length+' 条优先级：\n'+lines.join('\n')+
        (miss.length?'\n未匹配：'+miss.map(x=>x.关键词).join('、'):'')+'\n可撤销。';
      return {code:200,body:{ok:true,intent:'tool',confidence:1,reply:editReply,
        data:{tool:'update_priority',result:pr,recent:ok.map(x=>({record_id:x.record_id,table:'task',名称:x.名称}))},
        audit_ids:pr.audit_id?[pr.audit_id]:[],undoable:!!pr.audit_id}};
    }
  }
  // 5) 简单指代「刚才那几条」改期到今天
  const editFields={};
  if(!isCompoundMultiTurn && /今天(的)?(计划日|到期日)?/.test(message) && /(改|设|定|调到|放到)/.test(message) && !/今日计划\s*[：:]|今天计划\s*[：:]/.test(message)){
    editFields['计划日']=dateToday()+'T00:00:00Z';
    if(/到期日/.test(message) || !/计划日/.test(message)) editFields['到期日']=dateToday()+'T00:00:00Z';
  }
  if(Object.keys(editFields).length && (refersRecent(message) || (message.length<=12 && recentFromHistory(b.history).length))){
    const ur=updateRecent(b.history, editFields);
    if(!ur.error){
      const rows=ur.updated.map(x=>(x.名称||x.record_id.slice(0,8))+' → '+Object.entries(editFields).map(([k,v])=>k+' '+String(v).slice(0,10)).join('、'));
      const editReply='已改 '+ur.updated.length+' 条：\n'+rows.join('\n')+'\n可撤销。';
      return {code:200,body:{ok:true,intent:'tool',confidence:1,reply:editReply,
        data:{tool:'update_recent',result:ur,recent:ur.updated.map(x=>({record_id:x.record_id,table:x.table||'task',名称:x.名称}))},
        audit_ids:ur.audit_id?[ur.audit_id]:[],undoable:!!ur.audit_id}};
    }
  }

  // ===== 主引擎：非 preset_intent 时优先走统一多轮 Native Tool-Use Agent 循环 =====
  let legacyIntentFromFallback = null;
  if (!b.preset_intent && getAIConfig().base_url && getAIConfig().api_key) {
    const unified = await runUnifiedAgentLoop(message, b.history, onEvent);
    if (unified && !unified.fallbackLegacy) {
      return unified;
    }
    if (unified && unified.legacyIntent) {
      legacyIntentFromFallback = unified.legacyIntent;
    }
  }

  let intent;
  if(b.preset_intent==='tool' && b.slots && b.slots.tool_call && b.slots.tool_call.tool){
    intent={intent:'tool',confidence:1,slots:b.slots,reason:'指定工具'};
  } else if(b.preset_intent && ['record','start','wrap','qa'].includes(b.preset_intent)){
    intent={intent:b.preset_intent,confidence:1,slots:b.slots||{},reason:'快捷指令'};
    if(b.preset_intent==='record' && !(b.slots && Array.isArray(b.slots.items) && b.slots.items.length)){
      const qm=message.replace(/^(今天的计划是|记一下|记录一下|加个任务|新增)/,'').replace(/^[：:，,\s]+/,'').trim();
      intent.slots={target:'task',items:[{'任务名称':qm||message}]};
    }
  } else if(b.preset_intent==='create_skill' && b.slots && Object.keys(b.slots).length){
    intent={intent:'create_skill',confidence:1,slots:b.slots,reason:'指定槽位'};
  } else if(legacyIntentFromFallback){
    intent=legacyIntentFromFallback;
  } else {
    intent=await classifyIntent(message,b.history);
    if(b.preset_intent==='create_skill') intent.intent='create_skill';
  }
  const conf=Number(intent.confidence)||0;
  let reply='', data={}, audit_ids=[];
  if(intent.intent==='record'){
    if(!intent.slots || !Array.isArray(intent.slots.items) || !intent.slots.items.length){
      const extracted=await extractSlotsFromContext(message,b.history,intent.slots);
      if(extracted && Array.isArray(extracted.items) && extracted.items.length){
        intent.slots=extracted;
      } else {
        const raw=message.replace(/^(记一下|记录一下|加个任务|今天的计划是|今日计划|今天计划|我的思考|我的想法|思考|想法)\s*[：:]?/,'').trim() || message;
        const tg=(intent.slots&&intent.slots.target)||inferTarget(raw);
        const item=tg==='inbox'?{'内容':raw}:tg==='time'?{'事项':raw}:{'任务名称':raw};
        intent.slots=Object.assign({},intent.slots||{},{target:tg,items:[item]});
      }
    }
    const r=agentRecord(intent.slots, message);
    data.created=r.created;
    audit_ids=r.created.map(x=>x._audit_id).filter(Boolean);
    data.recent=r.created.map(x=>({record_id:x.record_id,table:x.table||intent.slots.target,
      名称:x['任务名称']||x['事项']||x['内容']||''}));
    const fallback='已记下 '+r.created.length+' 条。';
    const rendered=await renderWithSkill('record',Object.assign({__raw:message},intent.slots||{}),
      {写入结果:r.created,未写入:r.errors},fallback,b.history);
    reply=rendered||fallback;
  } else if(intent.intent==='start'){
    const k=computeKickoff();
    data.top3=k.最关键3件; data.kickoff=k.总表; data.summary={未完成:k.总表.未完成,逾期:k.总表.逾期未完成,顺延未完:k.总表.顺延未完};
    const rbucket=[]; collectRecentFromToolResult('start_day',{},k,rbucket);
    if(rbucket.length) data.recent=rbucket.slice(0,30);
    const fallback='今天重点：'+(k.最关键3件.map(x=>x.任务).join('、')||'无');
    const rendered=await renderWithSkill('start',{__raw:message},
      {日期:k.日期,星期:k.星期,总表:k.总表,最关键3件:k.最关键3件,延期事项:k.延期事项,顺延事项:k.顺延事项,今日事项:k.今日事项,近期事项:k.近期事项,无日期待办:k.无日期待办,依据:k.依据},fallback,b.history);
    reply=rendered||fallback;
  } else if(intent.intent==='wrap'){
    const rv=computeWrap();
    data.summary=rv;
    const rbucket=[]; collectRecentFromToolResult('review_day',{},rv,rbucket);
    if(rbucket.length) data.recent=rbucket.slice(0,30);
    const fallback=rv.一句话;
    const rendered=await renderWithSkill('wrap',{__raw:message},rv,fallback,b.history);
    reply=rendered||fallback;
  } else if(intent.intent==='qa' && /APP.?Key|密钥|技能|提示词|模型配置|什么模型|哪个模型|模型名|同步队列|待同步|吊销|生成.{0,4}key/i.test(message)){
    intent=Object.assign({},intent,{intent:'tool',slots:{tool_call:{tool:'',args:{}}},reason:'qa转tool'});
    let tc=intent.slots.tool_call;
    if(!tc || !tc.tool) tc=toolByKeyword(message);
    const cfg=getAIConfig();
    const sys='从工具清单选一个最合适的工具完成请求，只输出严格JSON：{"tool":"工具名","args":{参数}}，不要解释。\n'+
      AGENT_TOOLS.map(t=>'- '+t.name+': '+t.desc+' | '+JSON.stringify(t.params)).join('\n')+'\n请求：'+message;
    if(!tc && cfg.base_url && cfg.api_key){ try{
      const r=await fetch(cfg.base_url.replace(/\/+$/,'')+'/chat/completions',{
        method:'POST',headers:{'Content-Type':'application/json','Authorization':'Bearer '+cfg.api_key},
        body:JSON.stringify({model:cfg.model,response_format:{type:'json_object'},messages:[{role:'system',content:sys},{role:'user',content:message}]}),
        signal:AbortSignal.timeout(25000)});
      if(r.ok){
        const d=await r.json();
        let raw=(d.choices?.[0]?.message?.content||'').replace(/```json|```/g,'').trim();
        const m=raw.match(/\{[\s\S]*\}/); tc=JSON.parse(m?m[0]:raw);
      }
    }catch(e){} }
    if(tc && TOOL_NAMES.includes(tc.tool)){
      try{
        const result=await executeTool(tc.tool,tc.args||{});
        if(result && result.need_confirm){
          return {code:200,body:{ok:false,need_confirm:true,intent:'tool',confidence:conf,
            reply:result.note||'该操作属于高危操作，请确认是否继续。',
            preview:result.preview,data:{tool:tc.tool,result,confirm_call:result.tool_call},audit_ids:[],undoable:false}};
        }
        data={tool:tc.tool,result};
        reply=await renderToolReply(tc.tool,result,message,b.history);
        return {code:200,body:{ok:true,intent:'tool',confidence:conf,reply,data,audit_ids:result.audit_id?[result.audit_id]:[],undoable:!!result.audit_id}};
      }catch(e){ reply='工具执行失败：'+String(e.message||e).slice(0,150); return {code:200,body:{ok:false,intent:'tool',reply,data:{}}}; }
    }
    reply='没找到合适的工具，能说具体点吗？'; return {code:200,body:{ok:false,intent:'tool',reply,data:{}}};
  } else if(intent.intent==='qa'){
    if(intent.degraded){
      reply=(await freeReply(message,b.history)) || '我刚才没太理解你的意思，能再说具体一点吗？';
      data.answer=reply; data.degraded=true;
    } else {
      if(!getAIConfig().base_url||!getAIConfig().api_key) return {code:503,body:{detail:'AI 未配置'}};
      const sys=(buildAgentSystem('qa',{__raw:message})||DEFAULT_QA)+'\n\n'+nowContext()+'\n\n'+buildContext(message);
      const qaMsgs=[{role:'system',content:sys}].concat(historyToMessages(b.history))
        .concat([{role:'user',content:message}]);
      try{
        const resp=await callAI(qaMsgs,false);
        if(!resp.ok) throw new Error('AI HTTP '+resp.status);
        const d=await resp.json();
        reply=(d.choices?.[0]?.message?.content||'').trim() || '（无返回）';
        data.answer=reply;
      }catch(e){
        reply=(await freeReply(message,b.history)) || 'AI 服务暂时不可用，请稍后再试。';
        data.answer=reply; data.degraded=true;
      }
    }
  } else if(intent.intent==='tool'){
    let tc=intent.slots&&intent.slots.tool_call;
    if(!tc || !tc.tool) tc=toolByKeyword(message);
    if(!tc){
      const cfg=getAIConfig();
      const sys='你是潮汐工作台的 Agent。从工具清单里选一个最合适的工具完成用户请求，只输出严格 JSON：{"tool":"工具名","args":{参数}}，不要解释文字。\n可用工具（名称:说明 参数）:\n'+
        AGENT_TOOLS.map(t=>'- '+t.name+': '+t.desc+' | 参数 '+JSON.stringify(t.params)).join('\n')+
        '\n'+nowContext();
      const selMsgs=[{role:'system',content:sys}]
        .concat(historyToMessages(b.history, 16, true))
        .concat([{role:'user',content:message}]);
      try{
        const r=await fetch(cfg.base_url.replace(/\/+$/,'')+'/chat/completions',{
          method:'POST',headers:{'Content-Type':'application/json','Authorization':'Bearer '+cfg.api_key},
          body:JSON.stringify({model:cfg.model,response_format:{type:'json_object'},messages:selMsgs}),
          signal:AbortSignal.timeout(25000)});
        if(!r.ok) throw new Error('HTTP '+r.status);
        const d=await r.json();
        let raw=(d.choices?.[0]?.message?.content||'').replace(/```json|```/g,'').trim();
        console.error('[tool-select] raw:',raw.slice(0,300));
        const m=raw.match(/\{[\s\S]*\}/);
        tc=JSON.parse(m?m[0]:raw);
      }catch(e){ console.error('[tool-select] fail:',e.message); return {code:200,body:{ok:false,intent:'tool',reply:'工具选择失败，请再说一次具体要做什么。'}}; }
    }
    if(!tc || !TOOL_NAMES.includes(tc.tool)) return {code:200,body:{ok:false,intent:'tool',reply:'没找到合适的工具，能说具体点吗？'}};
    const chain=[], auditChain=[];
    try{
      const cfg=getAIConfig();
      let last=tc, result=null;
      for(let step=0; step<5; step++){
        if(!last || !TOOL_NAMES.includes(last.tool)) break;
        const stepArgs = last.args || {};
        result=await executeTool(last.tool, stepArgs, { rawMessage: message, history: b.history });
        chain.push({tool:last.tool,args:stepArgs,result});
        if(result && Array.isArray(result.audit_ids)){
          result.audit_ids.forEach(id=>{ if(id && !auditChain.includes(id)) auditChain.push(id); });
        } else if(result && result.audit_id){
          auditChain.push(result.audit_id);
        }
        // 高危操作需要用户确认：立刻中断并返回预览及已产生的 audit_ids
        if(result && result.need_confirm){
          const nm=(result.preview && (result.preview.名称 || result.preview.name || result.preview.id)) || '';
          return {code:200,body:{ok:false,need_confirm:true,intent:'tool',confidence:conf,
            reply:(result.note||'高危操作需要确认')+(nm?('：'+nm):''),
            preview:result.preview,
            data:{tool:last.tool,result,chain,confirm_call:result.tool_call},
            audit_ids:auditChain,undoable:auditChain.length>0}};
        }
        if(SINGLE_STEP_TOOLS.has(last.tool)) break;
        if(!cfg.base_url || !cfg.api_key) break;
        const nextSys='你正在执行用户请求。已执行的步骤结果在下面 JSON 里。'
          +'若任务未完成，选下一个工具输出严格 JSON：{"tool":"工具名","args":{参数}}；'
          +'若已完成，只输出 {"tool":""}。不要输出其它文字。\n可用工具：\n'
          +AGENT_TOOLS.map(t=>'- '+t.name+': '+t.desc+' | '+JSON.stringify(t.params)).join('\n')
          +'\n原始请求：'+message+'\n已执行：'+JSON.stringify(chain).slice(0,6000);
        const nextMsgs=[{role:'system',content:nextSys}]
          .concat(historyToMessages(b.history, 12, true))
          .concat([{role:'user',content:'已执行结果：'+JSON.stringify(result).slice(0,3000)}]);
        let next=null;
        try{
          const rr=await fetch(cfg.base_url.replace(/\/+$/,'')+'/chat/completions',{
            method:'POST',headers:{'Content-Type':'application/json','Authorization':'Bearer '+cfg.api_key},
            body:JSON.stringify({model:cfg.model,response_format:{type:'json_object'},messages:nextMsgs}),signal:AbortSignal.timeout(20000)});
          if(!rr.ok) break;
          const dd=await rr.json(); const rw=(dd.choices?.[0]?.message?.content||'').replace(/```json|```/g,'').trim();
          const mm=rw.match(/\{[\s\S]*\}/); const obj=JSON.parse(mm?mm[0]:rw);
          if(obj && TOOL_NAMES.includes(obj.tool)) next=obj; else break;
        }catch(e){ break; }
        last=next;
      }
      data={tool:(chain[chain.length-1]&&chain[chain.length-1].tool)||tc.tool,result,chain};
      if(result && result.pending_action) data.pending_action=result.pending_action;
      const recent=[];
      chain.forEach(c=>{
        const r=c.result||{};
        const stepTable=r.table || (c.args&&c.args.table) || 'task';
        const rid=r.record_id;
        const nm=r.名称||r.任务名称||r.事项||r.内容||(c.args&&c.args.fields&&(c.args.fields['任务名称']||c.args.fields['事项']||c.args.fields['内容']))||'';
        if(rid && nm) recent.push({record_id:rid,table:stepTable,名称:nm});
        (r.items||[]).forEach(x=>{ if(x&&x.record_id) recent.push({record_id:x.record_id,table:r.table||stepTable,名称:x['任务名称']||x['事项']||x['内容']||''}); });
        (r.candidates||[]).forEach(x=>{ if(x&&x.record_id) recent.push({record_id:x.record_id,table:'task',名称:x['任务名称']||''}); });
      });
      if(recent.length) data.recent=recent;
      const renderPayload = chain.length > 1 ? { 步骤: chain.map(c=>({工具:c.tool,结果:c.result})), 最终结果: result } : result;
      reply=await renderToolReply(data.tool,renderPayload,message,b.history);
      return {code:200,body:{ok:true,intent:'tool',confidence:conf,reply,data,
        audit_ids:auditChain,undoable:auditChain.length>0}};
    }catch(e){
      // 半途失败时保留已产生的 auditChain，确保前面已落库的步骤可撤销
      return {code:200,body:{ok:false,intent:'tool',
        reply:'工具执行失败：'+String(e.message||e).slice(0,150)+(auditChain.length?'（前面已落库的步骤可撤销）':''),
        data:{chain},audit_ids:auditChain,undoable:auditChain.length>0}};
    }
  } else if(intent.intent==='create_skill'){
    return {code:200,body:agentCreateSkill(intent.slots)};
  } else {
    reply=(await freeReply(message,b.history)) ||
      '我是潮汐，你的时间与精力助手。可以说「开工」看今天重点，或直接告诉我今天的计划，我帮你记下来。';
  }
  return {code:200,body:{ok:true,intent:intent.intent,confidence:conf,reply,data,audit_ids,undoable:audit_ids.length>0}};
}

// ---------- 幂等缓存 & 限流（按真实客户端 IP，拒绝未验签 X-API-Key 绕过，定期清理防 OOM） ----------
const AGENT_IDEM_TTL_MS = 5 * 60 * 1000;
const agentIdemCache = new Map();
const buckets = new Map();
const loginBuckets = new Map();

function isLoopbackAddr(addr){
  const a = String(addr||'');
  return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
}
function clientIp(req){
  const remote = (req.socket && req.socket.remoteAddress) || 'unknown';
  if (isLoopbackAddr(remote)) {
    const realIp = req.headers['x-real-ip'];
    if (realIp && typeof realIp === 'string' && realIp.trim()) return realIp.trim();
    const xff = req.headers['x-forwarded-for'];
    if (xff && typeof xff === 'string' && xff.trim()) return xff.split(',')[0].trim();
  }
  return remote;
}
function hitBucket(map, key, limit, windowMs){
  const tNow = Date.now();
  const arr = (map.get(key) || []).filter(t => tNow - t < windowMs);
  if (arr.length >= limit) { map.set(key, arr); return true; }
  arr.push(tNow);
  map.set(key, arr);
  if (map.size > 10000) pruneBuckets(map, windowMs);
  return false;
}
function pruneBuckets(map, windowMs){
  const tNow = Date.now();
  for (const [k, arr] of map.entries()) {
    const keep = arr.filter(t => tNow - t < windowMs);
    if (!keep.length) map.delete(k);
    else map.set(k, keep);
  }
}
function rateLimited(req){
  const ip = clientIp(req);
  const pathOnly = String(req.url||'').split('?')[0];
  if (req.method === 'POST' && pathOnly === '/api/auth/login') {
    if (hitBucket(loginBuckets, ip, LOGIN_RATE_LIMIT, 60000)) return true;
  }
  return hitBucket(buckets, ip, RATE_LIMIT, 60000);
}
setInterval(() => {
  pruneBuckets(buckets, 60000);
  pruneBuckets(loginBuckets, 60000);
  const tNow = Date.now();
  for (const [k, v] of agentIdemCache.entries()) {
    if (tNow - v.ts > AGENT_IDEM_TTL_MS) agentIdemCache.delete(k);
  }
}, 60000).unref();

// ---------- 初始化云端微信 iLink 网关、主动推送调度器与标准 MCP 服务 ----------
const wechatManager = createWechatProactiveManager({
  db, now, tzParts, dateToday,
  computeKickoff, computeWrap, computePlanTracking,
  processAgentChat, renderWithSkill, audit,
  autoStart: process.env.WB_DISABLE_BG !== '1'
});
const mcpHandler = createMcpHandler({
  executeTool, computePlanTracking, processAgentChat,
  wechatManager, readBody, json, auth, apiKeyScope, db, sha
});

const server=http.createServer((req,res)=>{
  if(rateLimited(req)) return json(res,429,{detail:'请求过于频繁，请稍后再试'});
  handle(req,res).catch(e=>{
    const code = (e && e.statusCode) || 500;
    if(code >= 500) console.error(e);
    // 响应可能已发出（如流式中途失败），必须先检查，避免二次 writeHead
    if(!res.headersSent){ try{ json(res,code,{detail:String(e.message||e)}); }catch(_){} }
  });
});
server.listen(PORT,HOST,()=>console.log(`WorkBoard API listening ${HOST}:${PORT}`));
