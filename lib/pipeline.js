'use strict';
/* 潮汐 v2 单一写入管道 commitWrite() + 事实级日期/时间/枚举解析校验
 * 所有写入入口（REST / External API / Agent Tools / MCP / 微信）全部收敛至此，杜绝脏数据与入口分裂。
 */

const crypto = require('crypto');
const { TABLES, META_COLS, SCHEMA_DEFS } = require('./schema_v2');

function q(n) {
  return '"' + String(n).replace(/"/g, '""') + '"';
}

const VALID_ENUMS = {
  task: {
    状态: new Set(['待办', '进行中', '已完成']),
    优先级: new Set(['', 'P0', 'P1', 'P2'])
  },
  subtask: {
    状态: new Set(['待办', '进行中', '已完成']),
    优先级: new Set(['', 'P0', 'P1', 'P2'])
  },
  inbox: {
    类型: new Set(['收集', '问题', '思考']),
    状态: new Set(['待处理', '已转任务', '已归档'])
  },
  milestone: {
    状态: new Set(['待办', '进行中', '已完成'])
  }
};

const DATE_FIELDS = new Set(['日期', '计划日', '到期日', '记录日期', '开始日期', '截止日期']);
const CLOCK_FIELDS = new Set(['开始时间', '结束时间', '完成时间']);

const MAIN_FIELD_BY_TABLE = {
  task: '任务名称',
  subtask: '子项名称',
  time: '事项',
  inbox: '内容',
  review: '日期',
  week: '周次',
  milestone: '阶段名称'
};

// 常见英文/口语别名 → 规范中文字段名
const FIELD_ALIAS = {
  title: '任务名称', name: '任务名称', task: '任务名称', 事项名: '任务名称', 任务: '任务名称',
  subtask_name: '子项名称', parent_id: '父任务ID', task_id: '任务ID',
  due: '到期日', deadline: '到期日', due_date: '到期日',
  plan_date: '计划日', plan: '计划日',
  start: '开始时间', start_time: '开始时间', time: '开始时间',
  end: '结束时间', end_time: '结束时间',
  person: '负责人', owner: '负责人', who: '负责人',
  desc: '备注', description: '备注', note: '备注', remarks: '备注',
  priority: '优先级', status: '状态',
  duration: '时长', minutes: '时长',
  content: '内容', category: '分类', type: '事项类型', tag: '标签', source: '来源',
  week: '周次', score: '体验打分'
};

const TEXT_SYNONYMS = new Set([
  'title', 'name', 'task', 'content', 'text', 'summary', 'subject',
  '任务', '任务名称', '事项', '事项名', '内容', '标题', '主题', '摘要', '子项名称', '阶段名称'
]);

function unwrapOneof(v) {
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    if (v.text !== undefined) return v.text;
    if (v.select !== undefined) return v.select;
    if (v.date !== undefined) return v.date;
    if (v.number !== undefined) return v.number;
  }
  return v;
}

function addDaysYmd(ymd, delta) {
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + delta));
  return dt.toISOString().slice(0, 10);
}

function daysInMonth(year, month) {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function isValidYmd(y, m, d) {
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) return false;
  if (y < 2000 || y > 2100 || m < 1 || m > 12 || d < 1) return false;
  return d <= daysInMonth(y, m);
}

// 事实级日期解析：支持 YYYY-MM-DD / 今天明天后天大后天昨天前天 / 周一~周日 / 下周X / 本月底 / 下月底 / N天后 / M月D日
function parseDateFact(raw, todayYmd) {
  if (raw === null || raw === undefined) return { ok: true, ymd: '' };
  const s = String(raw).trim();
  if (!s) return { ok: true, ymd: '' };

  // 1) ISO 或 YYYY-MM-DD / YYYY/M/D
  let m = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[T\s].*)?$/);
  if (m) {
    const y = +m[1], mo = +m[2], d = +m[3];
    if (!isValidYmd(y, mo, d)) return { ok: false, error: `日期不存在：${s}` };
    return { ok: true, ymd: `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}` };
  }

  // 2) 相对日词
  const relMap = {
    '前天': -2, '昨天': -1, '昨日': -1,
    '今天': 0, '今日': 0, '当天': 0, 'today': 0,
    '明天': 1, '明日': 1, '次日': 1, 'tomorrow': 1,
    '后天': 2, '大后天': 3
  };
  const low = s.toLowerCase();
  if (relMap[s] !== undefined) return { ok: true, ymd: addDaysYmd(todayYmd, relMap[s]) };
  if (relMap[low] !== undefined) return { ok: true, ymd: addDaysYmd(todayYmd, relMap[low]) };

  // 3) N天后 / N天前
  m = s.match(/^(\d+)\s*天(后|後|内)$/);
  if (m) return { ok: true, ymd: addDaysYmd(todayYmd, parseInt(m[1], 10)) };
  m = s.match(/^(\d+)\s*天前$/);
  if (m) return { ok: true, ymd: addDaysYmd(todayYmd, -parseInt(m[1], 10)) };

  // 4) 月底 / 本月底 / 下月底
  const [ty, tm] = todayYmd.split('-').map(Number);
  if (/^(?:本)?月底$/.test(s)) {
    const lastD = daysInMonth(ty, tm);
    return { ok: true, ymd: `${ty}-${String(tm).padStart(2, '0')}-${String(lastD).padStart(2, '0')}` };
  }
  if (/^下个?月底$/.test(s)) {
    const ny = tm === 12 ? ty + 1 : ty;
    const nm = tm === 12 ? 1 : tm + 1;
    const lastD = daysInMonth(ny, nm);
    return { ok: true, ymd: `${ny}-${String(nm).padStart(2, '0')}-${String(lastD).padStart(2, '0')}` };
  }

  // 5) 星期 / 周X（含 本周/这周/下周/上周）
  m = s.match(/^(上|本|这|這|下)?(?:周|星期|礼拜|禮拜)([一二三四五六日天末1-7])$/);
  if (m) {
    const scope = m[1] || '';
    const wChar = m[2];
    const wMap = { '一': 1, '1': 1, '二': 2, '2': 2, '三': 3, '3': 3, '四': 4, '4': 4, '五': 5, '5': 5, '六': 6, '6': 6, '日': 7, '天': 7, '末': 6, '7': 7 };
    const targetDow = wMap[wChar]; // 1=Mon .. 7=Sun
    const [y, mo, d] = todayYmd.split('-').map(Number);
    const curJs = new Date(Date.UTC(y, mo - 1, d)).getUTCDay(); // 0=Sun..6=Sat
    const curDow = curJs === 0 ? 7 : curJs;
    const mondayYmd = addDaysYmd(todayYmd, -(curDow - 1));
    if (scope === '下') {
      return { ok: true, ymd: addDaysYmd(mondayYmd, 7 + (targetDow - 1)) };
    }
    if (scope === '上') {
      return { ok: true, ymd: addDaysYmd(mondayYmd, -7 + (targetDow - 1)) };
    }
    if (scope === '本' || scope === '这' || scope === '這') {
      return { ok: true, ymd: addDaysYmd(mondayYmd, targetDow - 1) };
    }
    // 无前缀（如「周五」）：若本周该日 >= 今天则取本周，否则取下周
    let delta = targetDow - curDow;
    if (delta < 0) delta += 7;
    return { ok: true, ymd: addDaysYmd(todayYmd, delta) };
  }

  // 6) M月D日 / M月D号 / M.D
  m = s.match(/^(\d{1,2})\s*[月.]\s*(\d{1,2})\s*[日号號]?$/);
  if (m) {
    const mo = +m[1], d = +m[2];
    if (!isValidYmd(ty, mo, d)) return { ok: false, error: `日期不存在：${s}` };
    return { ok: true, ymd: `${ty}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}` };
  }

  return { ok: false, error: `无法解析日期：${s}（请使用 YYYY-MM-DD 或今天/明天/周五/下周一等）` };
}

function normClock(v) {
  const s = String(v == null ? '' : v).trim();
  if (!s) return '';
  let m = s.match(/(上午|早上|早晨|中午|下午|晚上|傍晚|凌晨)?\s*(\d{1,2})\s*[:：点]\s*(\d{1,2})?\s*(半|分)?/);
  if (m) {
    let h = parseInt(m[2], 10);
    const mi = m[3] ? parseInt(m[3], 10) : (m[4] === '半' ? 30 : 0);
    const ap = m[1] || '';
    if ((ap === '下午' || ap === '晚上' || ap === '傍晚') && h < 12) h += 12;
    if (ap === '凌晨' && h === 12) h = 0;
    if (ap === '中午' && h < 11) h += 12;
    if (h >= 0 && h < 24 && mi >= 0 && mi < 60) {
      return String(h).padStart(2, '0') + ':' + String(mi).padStart(2, '0');
    }
  }
  m = s.match(/^(\d{3,4})$/);
  if (m) {
    const n = m[1].padStart(4, '0');
    const h = parseInt(n.slice(0, 2), 10);
    const mi = parseInt(n.slice(2), 10);
    if (h >= 0 && h < 24 && mi >= 0 && mi < 60) return n.slice(0, 2) + ':' + n.slice(2);
  }
  return s;
}

function clockToMinutes(v) {
  const s = normClock(v);
  const m = String(s || '').match(/^(\d{2}):(\d{2})$/);
  if (!m) return null;
  const h = parseInt(m[1], 10), mi = parseInt(m[2], 10);
  if (h < 0 || h > 23 || mi < 0 || mi > 59) return null;
  return h * 60 + mi;
}

// 统一时长计算：支持跨午夜（如 23:00 → 01:00 = 120 分钟）
function calcDurationFromRange(startVal, endVal) {
  const a = clockToMinutes(startVal);
  const b = clockToMinutes(endVal);
  if (a === null || b === null) return null;
  if (b === a) return null;
  return b > a ? (b - a) : ((24 * 60 - a) + b);
}

function parseCnNumber(str) {
  if (str == null) return NaN;
  const s = String(str).trim();
  if (!s) return NaN;
  if (/^\d+(?:\.\d+)?$/.test(s)) return parseFloat(s);
  if (s === '半') return 0.5;
  const map = { '零': 0, '〇': 0, '一': 1, '二': 2, '两': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9 };
  if (s.includes('十')) {
    const parts = s.split('十');
    if (parts.length === 2) {
      const tens = parts[0] === '' ? 1 : (map[parts[0]] !== undefined ? map[parts[0]] : NaN);
      const ones = parts[1] === '' ? 0 : (map[parts[1]] !== undefined ? map[parts[1]] : NaN);
      if (!isNaN(tens) && !isNaN(ones)) return tens * 10 + ones;
    }
  }
  return map[s] !== undefined ? map[s] : NaN;
}

function normDuration(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'number') return Number.isFinite(v) && v >= 0 ? Math.round(v) : null;
  const s = String(v).trim();
  if (!s) return null;
  if (/^\d+(?:\.\d+)?$/.test(s)) return Math.round(parseFloat(s));
  let m = s.match(/([一二两三四\d]+)\s*刻钟?/);
  if (m) { const k = parseCnNumber(m[1]); if (!isNaN(k)) return Math.round(k * 15); }
  const numTok = '(?:\\d+(?:\\.\\d+)?|[一二两三四五六七八九十]+|半)';
  m = s.match(new RegExp(`(${numTok})\\s*个?半\\s*(?:小?时|h)`, 'i'));
  if (m) { const h = parseCnNumber(m[1]); if (!isNaN(h)) return Math.round((h + 0.5) * 60); }
  m = s.match(new RegExp(`(${numTok})\\s*(?:个?小时|时|h)\\s*半`, 'i'));
  if (m) { const h = parseCnNumber(m[1]); if (!isNaN(h)) return Math.round((h + 0.5) * 60); }
  m = s.match(new RegExp(`(${numTok})\\s*(?:个?小时|时|h)\\s*(?:零|又)?\\s*(${numTok})\\s*(?:分钟?|mins?|m)?`, 'i'));
  if (m) { const h = parseCnNumber(m[1]), mi = parseCnNumber(m[2]); if (!isNaN(h) && !isNaN(mi)) return Math.round(h * 60 + mi); }
  m = s.match(new RegExp(`(${numTok})\\s*(?:个?小时|时|hrs?|h)`, 'i'));
  if (m) { const h = parseCnNumber(m[1]); if (!isNaN(h)) return Math.round(h * 60); }
  m = s.match(new RegExp(`(${numTok})\\s*(?:分钟?|mins?|m)`, 'i'));
  if (m) { const mi = parseCnNumber(m[1]); if (!isNaN(mi)) return Math.round(mi); }
  return null;
}

function normPriorityStrict(v) {
  if (v === null || v === undefined) return { ok: true, value: '' };
  const s = String(v).trim();
  if (!s) return { ok: true, value: '' };
  if (/^(p\s*0|p0级|高|紧急|非常紧急|重要且紧急|最高|urgent|high)$/i.test(s)) return { ok: true, value: 'P0' };
  if (/^(p\s*1|p1级|中|普通|中等|一般|重要|medium|normal)$/i.test(s)) return { ok: true, value: 'P1' };
  if (/^(p\s*2|p2级|低|次要|较低|low)$/i.test(s)) return { ok: true, value: 'P2' };
  return { ok: false, error: `优先级非法：${s}（仅支持 P0 / P1 / P2）` };
}

function normWeekCode(v, todayYmd) {
  const s = String(v == null ? '' : v).trim().toUpperCase();
  if (!s) return '';
  let m = s.match(/^(\d{4})-?W(\d{1,2})$/);
  if (m) return `${m[1]}-W${m[2].padStart(2, '0')}`;
  m = s.match(/^WK?(\d{1,2})$/);
  if (m) return `${todayYmd.slice(0, 4)}-W${m[1].padStart(2, '0')}`;
  return s;
}

// 事实级时间基准检测（只产出事实标记，不替提示词做归表裁决）
function detectTimeBaselineFact(ymd, startHM, endHM, todayYmd, nowHM) {
  const d = ymd || todayYmd;
  if (d < todayYmd) return { is_past: true, reference_now: `${todayYmd} ${nowHM}` };
  if (d > todayYmd) return { is_past: false, reference_now: `${todayYmd} ${nowHM}` };
  const refMin = clockToMinutes(endHM || startHM);
  const nowMin = clockToMinutes(nowHM);
  if (refMin === null || nowMin === null) return { is_past: null, reference_now: `${todayYmd} ${nowHM}` };
  return { is_past: refMin <= nowMin, reference_now: `${todayYmd} ${nowHM}` };
}

function sha(s) {
  return crypto.createHash('sha256').update(s).digest('hex');
}

function bizHash(biz) {
  return sha(JSON.stringify(Object.fromEntries(Object.entries(biz).sort())));
}

function createWritePipeline(deps) {
  const { db, now, dateToday, localTimeHM } = deps;

  function tableCols(table) {
    return SCHEMA_DEFS[table] ? SCHEMA_DEFS[table].map(f => f.name) : [];
  }

  function allBizOf(row, colList) {
    const out = {};
    for (const k of colList) {
      if (!META_COLS.has(k) && row[k] !== undefined) out[k] = row[k];
    }
    return out;
  }

  function insertAuditAndUndo(actor, action, table, rid, detailObj, undoSnapshotObj) {
    const ts = now();
    const detailStr = typeof detailObj === 'string' ? detailObj : JSON.stringify(detailObj || {});
    db.prepare('INSERT INTO audit_log (ts,actor,action,table_name,record_id,detail) VALUES (?,?,?,?,?,?)')
      .run(ts, actor || 'system', action, table || '', rid || '', detailStr);
    const aid = db.prepare('SELECT last_insert_rowid() id').get().id;
    if (undoSnapshotObj) {
      db.prepare('INSERT INTO undo_snapshots (audit_id,action,snapshot_json,undone,created_at) VALUES (?,?,?,0,?)')
        .run(aid, action, JSON.stringify(undoSnapshotObj), ts);
    }
    return aid;
  }

  // 把任意输入对象归一+校验为规范字段对象（add 与 update 共用）
  function normalizeAndValidate(table, rawFields, isAdd, existing) {
    if (!TABLES.includes(table)) {
      return { ok: false, error: `未知业务表：${table}` };
    }
    const allowed = new Set(tableCols(table));
    const mainKey = MAIN_FIELD_BY_TABLE[table];
    const dateKey = allowed.has('日期') ? '日期' : (allowed.has('记录日期') ? '记录日期' : (allowed.has('计划日') ? '计划日' : ''));
    const today = dateToday();

    const mapped = {};
    const ignored = [];
    const errors = [];

    // 字符串/数字 item 归一为主字段
    let src = rawFields;
    if (isAdd && (typeof src === 'string' || typeof src === 'number')) {
      src = { [mainKey]: String(src) };
    }
    if (!src || typeof src !== 'object' || Array.isArray(src)) {
      return { ok: false, error: '记录字段格式必须为对象' };
    }

    for (const [k0, rawVal] of Object.entries(src)) {
      if (META_COLS.has(k0)) continue;
      if (rawVal === undefined) continue;
      const v = unwrapOneof(rawVal);

      let k = null;
      if (allowed.has(k0)) k = k0;
      else if ((k0 === 'date' || k0 === '日期' || k0 === '记录日期' || k0 === '计划日') && dateKey && mapped[dateKey] === undefined) k = dateKey;
      else if (FIELD_ALIAS[k0] && allowed.has(FIELD_ALIAS[k0]) && mapped[FIELD_ALIAS[k0]] === undefined) k = FIELD_ALIAS[k0];
      else if (TEXT_SYNONYMS.has(k0) && allowed.has(mainKey) && mapped[mainKey] === undefined) k = mainKey;
      else {
        if (v !== null && String(v).trim() !== '') ignored.push(k0);
        continue;
      }

      if (v === null) {
        // 允许清空可空外键或数字字段，文本字段清空为空串
        const colDef = SCHEMA_DEFS[table].find(f => f.name === k);
        if (k === '任务ID' || k === '转任务ID' || (colDef && colDef.type === 'number')) {
          mapped[k] = null;
        } else {
          mapped[k] = '';
        }
        continue;
      }

      if (DATE_FIELDS.has(k)) {
        const parsed = parseDateFact(v, today);
        if (!parsed.ok) { errors.push(`${k}：${parsed.error}`); continue; }
        mapped[k] = parsed.ymd;
        continue;
      }

      if (CLOCK_FIELDS.has(k)) {
        const ck = normClock(v);
        if (ck && !/^\d{2}:\d{2}$/.test(ck)) {
          errors.push(`${k}格式非法：${v}（需 HH:MM）`);
          continue;
        }
        mapped[k] = ck;
        continue;
      }

      if (k === '优先级') {
        const pr = normPriorityStrict(v);
        if (!pr.ok) { errors.push(pr.error); continue; }
        mapped[k] = pr.value;
        continue;
      }

      if (k === '时长') {
        const dur = normDuration(v);
        if (String(v).trim() !== '' && dur === null) {
          errors.push(`时长无法解析：${v}`);
          continue;
        }
        mapped[k] = dur;
        continue;
      }

      if (k === '排序' || k === '体验打分') {
        const num = Number(v);
        if (String(v).trim() !== '' && !Number.isFinite(num)) {
          errors.push(`${k}必须为数字：${v}`);
          continue;
        }
        mapped[k] = String(v).trim() === '' ? (k === '排序' ? 0 : null) : num;
        continue;
      }

      if (k === '周次') {
        mapped[k] = normWeekCode(v, today);
        continue;
      }

      if (k === '任务ID' || k === '转任务ID') {
        const idStr = String(v).trim();
        mapped[k] = idStr || null;
        continue;
      }

      mapped[k] = String(v).trim();
    }

    // 枚举强校验
    const enumSpec = VALID_ENUMS[table] || {};
    for (const [ek, validSet] of Object.entries(enumSpec)) {
      if (mapped[ek] !== undefined) {
        if (!validSet.has(mapped[ek])) {
          errors.push(`${ek}取值非法：「${mapped[ek]}」（允许：${[...validSet].filter(Boolean).join(' / ')}）`);
        }
      }
    }

    // 默认值（唯一来源）
    if (isAdd) {
      if (table === 'task') {
        if (!mapped['状态']) mapped['状态'] = '待办';
        if (!mapped['来源']) mapped['来源'] = '手动';
        if (!mapped['计划日'] && !mapped['到期日']) {
          mapped['计划日'] = today;
          mapped['到期日'] = today;
        }
      } else if (table === 'subtask') {
        if (!mapped['状态']) mapped['状态'] = '待办';
      } else if (table === 'time') {
        if (!mapped['日期']) mapped['日期'] = today;
      } else if (table === 'inbox') {
        if (!mapped['类型']) mapped['类型'] = '收集';
        if (!mapped['状态']) mapped['状态'] = '待处理';
        if (!mapped['来源']) mapped['来源'] = '手动';
        if (!mapped['记录日期']) mapped['记录日期'] = today;
      } else if (table === 'review') {
        if (!mapped['日期']) mapped['日期'] = today;
      } else if (table === 'milestone') {
        if (!mapped['状态']) mapped['状态'] = '待办';
      }

      // 必填主字段校验
      if (mainKey && (!mapped[mainKey] || !String(mapped[mainKey]).trim())) {
        errors.push(`缺少必填字段：${mainKey}`);
      }
      if (table === 'subtask' && (!mapped['父任务ID'] || !String(mapped['父任务ID']).trim())) {
        errors.push('缺少必填字段：父任务ID');
      }
    } else {
      // update 时不允许把必填主字段清空
      if (mainKey && mapped[mainKey] !== undefined && !String(mapped[mainKey]).trim()) {
        errors.push(`${mainKey}不能为空`);
      }
    }

    // 自动派生字段：完成时间 & 时长（支持跨午夜）
    if (table === 'task' && mapped['状态'] === '已完成') {
      const hasNew = mapped['完成时间'] && String(mapped['完成时间']).trim() !== '';
      const hasOld = existing && existing['完成时间'] && String(existing['完成时间']).trim() !== '';
      if (!hasNew && !hasOld) mapped['完成时间'] = localTimeHM();
    }
    if (table === 'time') {
      const effStart = mapped['开始时间'] !== undefined ? mapped['开始时间'] : (existing ? existing['开始时间'] : '');
      const effEnd = mapped['结束时间'] !== undefined ? mapped['结束时间'] : (existing ? existing['结束时间'] : '');
      if (mapped['时长'] === undefined || mapped['时长'] === null) {
        const calc = calcDurationFromRange(effStart, effEnd);
        if (calc !== null && (isAdd || mapped['开始时间'] !== undefined || mapped['结束时间'] !== undefined || mapped['时长'] === null)) {
          mapped['时长'] = calc;
        }
      }
    }

    // 外键存在性校验（友好报错，比 SQLite FK 异常更清晰）
    if (table === 'subtask' && mapped['父任务ID']) {
      const parent = db.prepare('SELECT 1 FROM "task" WHERE record_id=?').get(mapped['父任务ID']);
      if (!parent) errors.push(`父任务不存在：${mapped['父任务ID']}`);
    }
    if (table === 'time' && mapped['任务ID']) {
      const parent = db.prepare('SELECT 1 FROM "task" WHERE record_id=?').get(mapped['任务ID']);
      if (!parent) errors.push(`关联任务不存在：${mapped['任务ID']}`);
    }
    if (table === 'inbox' && mapped['转任务ID']) {
      const parent = db.prepare('SELECT 1 FROM "task" WHERE record_id=?').get(mapped['转任务ID']);
      if (!parent) errors.push(`关联任务不存在：${mapped['转任务ID']}`);
    }

    if (errors.length) {
      return { ok: false, error: errors.join('；'), errors };
    }
    return { ok: true, fields: mapped, ignored };
  }

  function commitWrite({ op, table, record_id, fields, actor = 'web', rawMessage = '', saveUndo = false }) {
    if (!TABLES.includes(table)) {
      return { ok: false, error: `未知业务表：${table}` };
    }
    const c = tableCols(table);

    if (op === 'add') {
      const norm = normalizeAndValidate(table, fields, true, null);
      if (!norm.ok) return norm;
      const biz = norm.fields;

      // 自动尝试精确同名关联 time -> task（仅当未显式指定任务ID且存在唯一匹配未完成任务）
      if (table === 'time' && !biz['任务ID'] && biz['事项']) {
        const matches = db.prepare(`SELECT record_id FROM "task" WHERE lower(trim("任务名称")) = lower(trim(?)) ORDER BY CASE WHEN "状态"!='已完成' THEN 0 ELSE 1 END, rowid DESC LIMIT 2`)
          .all(biz['事项']);
        if (matches.length === 1) biz['任务ID'] = matches[0].record_id;
      }

      // 同名查重事实提示（不阻断写入）
      let duplicate_warning = null;
      if (table === 'task' && biz['任务名称']) {
        const dup = db.prepare(`SELECT record_id, "任务名称", "计划日", "状态" FROM "task" WHERE lower(trim("任务名称")) = lower(trim(?)) AND substr("计划日",1,10) = ? AND "状态" != '已完成' LIMIT 1`)
          .get(biz['任务名称'], (biz['计划日'] || '').slice(0, 10));
        if (dup) {
          duplicate_warning = { existing_id: dup.record_id, 任务名称: dup['任务名称'], 计划日: dup['计划日'], 状态: dup['状态'] };
        }
      }

      const rid = (fields && fields.record_id && String(fields.record_id).trim()) ||
        crypto.createHash('sha1').update(JSON.stringify(biz) + now() + crypto.randomBytes(4).toString('hex')).digest('hex');
      const ts = now();
      const keys = [...Object.keys(biz), 'record_id', '_created_at', '_updated_at', '_origin', '_sync_status', '_content_hash'];
      const vals = [...Object.values(biz), rid, ts, ts, 'local', 'synced', bizHash(biz)];
      try {
        db.prepare(`INSERT INTO ${q(table)} (${keys.map(q).join(',')}) VALUES (${keys.map(() => '?').join(',')})`).run(...vals);
      } catch (e) {
        return { ok: false, error: `写入失败：${e.message}` };
      }

      const savedRow = db.prepare(`SELECT * FROM ${q(table)} WHERE record_id=?`).get(rid);
      const savedBiz = savedRow ? allBizOf(savedRow, c) : biz;
      const undoSnap = saveUndo ? { type: 'add', created: [{ table, record_id: rid }], user_message: rawMessage } : null;
      const audit_id = insertAuditAndUndo(actor, saveUndo ? 'agent_record' : 'add', table, rid, { fields: savedBiz }, undoSnap);

      const out = {
        ok: true,
        table,
        record_id: rid,
        _id: rid,
        saved: Object.assign({}, savedBiz, { record_id: rid, _id: rid }),
        audit_id
      };
      if (duplicate_warning) out.duplicate_warning = duplicate_warning;
      if (norm.ignored && norm.ignored.length) out.ignored_fields = norm.ignored;
      if (table === 'time' || table === 'task') {
        const baseYmd = table === 'time' ? savedBiz['日期'] : savedBiz['计划日'];
        out.time_baseline = detectTimeBaselineFact(baseYmd, savedBiz['开始时间'], savedBiz['结束时间'], dateToday(), localTimeHM());
      }
      return out;
    }

    if (op === 'update') {
      if (!record_id) return { ok: false, error: '缺少 record_id' };
      const existing = db.prepare(`SELECT * FROM ${q(table)} WHERE record_id=?`).get(record_id);
      if (!existing) return { ok: false, error: '记录不存在', notFound: true };

      const norm = normalizeAndValidate(table, fields, false, existing);
      if (!norm.ok) return norm;
      const biz = norm.fields;
      if (!Object.keys(biz).length) {
        return { ok: false, error: '没有有效的可更新字段', updated: 0 };
      }

      const beforeFields = {};
      for (const k of Object.keys(biz)) {
        beforeFields[k] = existing[k] !== undefined ? existing[k] : null;
      }

      const sets = Object.keys(biz).map(k => `${q(k)}=?`).join(',');
      const merged = Object.assign({}, existing, biz);
      const fullBiz = allBizOf(merged, c);
      try {
        db.prepare(`UPDATE ${q(table)} SET ${sets}, _updated_at=?, _origin='local', _sync_status='synced', _content_hash=? WHERE record_id=?`)
          .run(...Object.values(biz), now(), bizHash(fullBiz), record_id);
      } catch (e) {
        return { ok: false, error: `更新失败：${e.message}` };
      }

      const undoSnap = saveUndo ? { type: 'update', table, record_id, before_fields: beforeFields } : null;
      const audit_id = insertAuditAndUndo(actor, 'update', table, record_id, { fields: biz, before_fields: beforeFields }, undoSnap);
      return {
        ok: true,
        table,
        record_id,
        _id: record_id,
        updated: Object.keys(biz).length,
        fields: biz,
        before_fields: beforeFields,
        saved: Object.assign({}, fullBiz, { record_id, _id: record_id }),
        audit_id
      };
    }

    if (op === 'delete') {
      if (!record_id) return { ok: false, error: '缺少 record_id' };
      const before = db.prepare(`SELECT * FROM ${q(table)} WHERE record_id=?`).get(record_id);
      if (!before) return { ok: false, error: '记录不存在', notFound: true };

      // 若删 task，同步快照其子任务以便完整撤销
      let subtasksBefore = [];
      if (table === 'task') {
        subtasksBefore = db.prepare('SELECT * FROM "subtask" WHERE "父任务ID"=?').all(record_id);
      }

      db.prepare(`DELETE FROM ${q(table)} WHERE record_id=?`).run(record_id);
      const undoSnap = saveUndo ? { type: 'delete', table, record_id, before, subtasks_before: subtasksBefore } : null;
      const audit_id = insertAuditAndUndo(actor, 'delete', table, record_id, { deleted: true }, undoSnap);
      return { ok: true, table, record_id, deleted: true, audit_id };
    }

    if (op === 'restore_fields') {
      if (!record_id) return { ok: false, error: '缺少 record_id' };
      const existing = db.prepare(`SELECT * FROM ${q(table)} WHERE record_id=?`).get(record_id);
      if (!existing) return { ok: false, error: '记录不存在', notFound: true };
      const allowed = new Set(c);
      const biz = {};
      for (const [k, v] of Object.entries(fields || {})) {
        if (allowed.has(k) && !META_COLS.has(k) && v !== undefined) biz[k] = v;
      }
      if (!Object.keys(biz).length) return { ok: true, record_id, updated: 0 };
      const sets = Object.keys(biz).map(k => `${q(k)}=?`).join(',');
      const merged = Object.assign({}, existing, biz);
      const fullBiz = allBizOf(merged, c);
      db.prepare(`UPDATE ${q(table)} SET ${sets}, _updated_at=?, _content_hash=? WHERE record_id=?`)
        .run(...Object.values(biz), now(), bizHash(fullBiz), record_id);
      insertAuditAndUndo(actor, 'undo_update', table, record_id, { restored: biz }, null);
      return { ok: true, record_id, updated: Object.keys(biz).length };
    }

    if (op === 'restore_row') {
      const bef = fields;
      if (!bef || !bef.record_id) return { ok: false, error: '快照缺少 record_id' };
      const allCols = [...c, 'record_id', '_created_at', '_updated_at', '_origin', '_sync_status', '_content_hash'];
      const ks = allCols.filter(k => bef[k] !== undefined);
      const vals = ks.map(k => (k === '_updated_at' ? now() : bef[k]));
      db.prepare(`INSERT OR REPLACE INTO ${q(table)} (${ks.map(q).join(',')}) VALUES (${ks.map(() => '?').join(',')})`).run(...vals);
      insertAuditAndUndo(actor, 'undo_delete', table, bef.record_id, { restored: true }, null);
      return { ok: true, record_id: bef.record_id, restored: true };
    }

    return { ok: false, error: `不支持的写操作：${op}` };
  }

  return {
    commitWrite,
    normalizeAndValidate,
    insertAuditAndUndo,
    tableCols,
    allBizOf
  };
}

module.exports = {
  VALID_ENUMS,
  FIELD_ALIAS,
  DATE_FIELDS,
  MAIN_FIELD_BY_TABLE,
  unwrapOneof,
  parseDateFact,
  normClock,
  clockToMinutes,
  calcDurationFromRange,
  normDuration,
  normPriorityStrict,
  normWeekCode,
  detectTimeBaselineFact,
  createWritePipeline
};
