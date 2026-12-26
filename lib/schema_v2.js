'use strict';
/* 潮汐 v2 自包含 Schema + 迁移 + 数据健康自检（零 npm 依赖，纯 Node 22 node:sqlite） */

const SCHEMA_VERSION = 2;

const TABLES = ['task', 'subtask', 'time', 'inbox', 'review', 'week', 'milestone'];
const LABELS = {
  task: '任务表',
  subtask: '子任务表',
  time: '时间表',
  inbox: '收集箱',
  review: '复盘表',
  week: '周计划表',
  milestone: '阶段表'
};

const META_COLS = new Set([
  'record_id', '_created_at', '_updated_at', '_origin',
  '_sync_status', '_content_hash', '_placeholder'
]);

const SCHEMA_DEFS = {
  task: [
    { name: '任务名称', type: 'text', sql: 'TEXT NOT NULL CHECK(length(trim("任务名称")) > 0)' },
    { name: '状态', type: 'select', sql: "TEXT NOT NULL DEFAULT '待办' CHECK(\"状态\" IN ('待办','进行中','已完成'))",
      options: [
        { id: 'st_todo', text: '待办', style: 18 },
        { id: 'st_doing', text: '进行中', style: 20 },
        { id: 'st_done', text: '已完成', style: 26 }
      ]
    },
    { name: '优先级', type: 'select', sql: "TEXT NOT NULL DEFAULT '' CHECK(\"优先级\" IN ('','P0','P1','P2'))",
      options: [
        { id: 'st_p0', text: 'P0', style: 14 },
        { id: 'st_p1', text: 'P1', style: 2 },
        { id: 'st_p2', text: 'P2', style: 16 }
      ]
    },
    { name: '计划日', type: 'date', sql: "TEXT NOT NULL DEFAULT ''" },
    { name: '到期日', type: 'date', sql: "TEXT NOT NULL DEFAULT ''" },
    { name: '开始时间', type: 'text', sql: "TEXT NOT NULL DEFAULT ''" },
    { name: '结束时间', type: 'text', sql: "TEXT NOT NULL DEFAULT ''" },
    { name: '完成时间', type: 'text', sql: "TEXT NOT NULL DEFAULT ''" },
    { name: '事项类型', type: 'text', sql: "TEXT NOT NULL DEFAULT ''" },
    { name: '来源', type: 'text', sql: "TEXT NOT NULL DEFAULT '手动'" },
    { name: '负责人', type: 'text', sql: "TEXT NOT NULL DEFAULT ''" },
    { name: '备注', type: 'text', sql: "TEXT NOT NULL DEFAULT ''" }
  ],
  subtask: [
    { name: '父任务ID', type: 'text', sql: 'TEXT NOT NULL REFERENCES "task"(record_id) ON DELETE CASCADE' },
    { name: '子项名称', type: 'text', sql: 'TEXT NOT NULL CHECK(length(trim("子项名称")) > 0)' },
    { name: '状态', type: 'select', sql: "TEXT NOT NULL DEFAULT '待办' CHECK(\"状态\" IN ('待办','进行中','已完成'))",
      options: [
        { id: 'st_todo', text: '待办', style: 18 },
        { id: 'st_doing', text: '进行中', style: 20 },
        { id: 'st_done', text: '已完成', style: 26 }
      ]
    },
    { name: '优先级', type: 'select', sql: "TEXT NOT NULL DEFAULT '' CHECK(\"优先级\" IN ('','P0','P1','P2'))",
      options: [
        { id: 'st_p0', text: 'P0', style: 14 },
        { id: 'st_p1', text: 'P1', style: 2 },
        { id: 'st_p2', text: 'P2', style: 16 }
      ]
    },
    { name: '计划日', type: 'date', sql: "TEXT NOT NULL DEFAULT ''" },
    { name: '到期日', type: 'date', sql: "TEXT NOT NULL DEFAULT ''" },
    { name: '负责人', type: 'text', sql: "TEXT NOT NULL DEFAULT ''" },
    { name: '排序', type: 'number', sql: 'REAL NOT NULL DEFAULT 0' },
    { name: '备注', type: 'text', sql: "TEXT NOT NULL DEFAULT ''" }
  ],
  time: [
    { name: '任务ID', type: 'text', sql: 'TEXT DEFAULT NULL REFERENCES "task"(record_id) ON DELETE SET NULL' },
    { name: '日期', type: 'date', sql: 'TEXT NOT NULL CHECK(length(trim("日期")) = 10)' },
    { name: '事项', type: 'text', sql: 'TEXT NOT NULL CHECK(length(trim("事项")) > 0)' },
    { name: '开始时间', type: 'text', sql: "TEXT NOT NULL DEFAULT ''" },
    { name: '结束时间', type: 'text', sql: "TEXT NOT NULL DEFAULT ''" },
    { name: '时长', type: 'number', sql: 'REAL DEFAULT NULL' },
    { name: '分类', type: 'text', sql: "TEXT NOT NULL DEFAULT ''" },
    { name: '备注', type: 'text', sql: "TEXT NOT NULL DEFAULT ''" }
  ],
  inbox: [
    { name: '内容', type: 'text', sql: 'TEXT NOT NULL CHECK(length(trim("内容")) > 0)' },
    { name: '类型', type: 'select', sql: "TEXT NOT NULL DEFAULT '收集' CHECK(\"类型\" IN ('收集','问题','思考'))",
      options: [
        { id: 'in_col', text: '收集', style: 18 },
        { id: 'in_q', text: '问题', style: 14 },
        { id: 'in_th', text: '思考', style: 20 }
      ]
    },
    { name: '状态', type: 'select', sql: "TEXT NOT NULL DEFAULT '待处理' CHECK(\"状态\" IN ('待处理','已转任务','已归档'))",
      options: [
        { id: 'in_todo', text: '待处理', style: 18 },
        { id: 'in_task', text: '已转任务', style: 26 },
        { id: 'in_arch', text: '已归档', style: 16 }
      ]
    },
    { name: '标签', type: 'text', sql: "TEXT NOT NULL DEFAULT ''" },
    { name: '来源', type: 'text', sql: "TEXT NOT NULL DEFAULT '手动'" },
    { name: '记录日期', type: 'date', sql: 'TEXT NOT NULL CHECK(length(trim("记录日期")) = 10)' },
    { name: '转任务ID', type: 'text', sql: 'TEXT DEFAULT NULL REFERENCES "task"(record_id) ON DELETE SET NULL' }
  ],
  review: [
    { name: '日期', type: 'date', sql: 'TEXT NOT NULL UNIQUE CHECK(length(trim("日期")) = 10)' },
    { name: '今日完成', type: 'text', sql: "TEXT NOT NULL DEFAULT ''" },
    { name: '卡点困难', type: 'text', sql: "TEXT NOT NULL DEFAULT ''" },
    { name: '明日计划', type: 'text', sql: "TEXT NOT NULL DEFAULT ''" },
    { name: '一句话总结', type: 'text', sql: "TEXT NOT NULL DEFAULT ''" }
  ],
  week: [
    { name: '周次', type: 'text', sql: 'TEXT NOT NULL UNIQUE CHECK(length(trim("周次")) > 0)' },
    { name: '本周目标', type: 'text', sql: "TEXT NOT NULL DEFAULT ''" },
    { name: '关键结果', type: 'text', sql: "TEXT NOT NULL DEFAULT ''" },
    { name: '下周计划', type: 'text', sql: "TEXT NOT NULL DEFAULT ''" },
    { name: '周总结', type: 'text', sql: "TEXT NOT NULL DEFAULT ''" },
    { name: '体验打分', type: 'number', sql: 'REAL DEFAULT NULL' }
  ],
  milestone: [
    { name: '阶段名称', type: 'text', sql: 'TEXT NOT NULL CHECK(length(trim("阶段名称")) > 0)' },
    { name: '状态', type: 'select', sql: "TEXT NOT NULL DEFAULT '待办' CHECK(\"状态\" IN ('待办','进行中','已完成'))",
      options: [
        { id: 'ms_todo', text: '待办', style: 18 },
        { id: 'ms_doing', text: '进行中', style: 20 },
        { id: 'ms_done', text: '已完成', style: 26 }
      ]
    },
    { name: '开始日期', type: 'date', sql: "TEXT NOT NULL DEFAULT ''" },
    { name: '截止日期', type: 'date', sql: "TEXT NOT NULL DEFAULT ''" },
    { name: '目标说明', type: 'text', sql: "TEXT NOT NULL DEFAULT ''" }
  ]
};

const META_DDL = [
  ['_created_at', "TEXT NOT NULL DEFAULT ''"],
  ['_updated_at', "TEXT NOT NULL DEFAULT ''"],
  ['_origin', "TEXT NOT NULL DEFAULT 'local'"],
  ['_sync_status', "TEXT NOT NULL DEFAULT 'synced'"],
  ['_content_hash', "TEXT NOT NULL DEFAULT ''"]
];

const DEFAULT_CATEGORIES = ['主线工作', '沟通协作', '系统建设', '日常运营', '学习沉淀', '个人事务'];

function q(n) {
  return '"' + String(n).replace(/"/g, '""') + '"';
}

function initSchemaV2(db) {
  db.exec('PRAGMA journal_mode=WAL');
  db.exec('PRAGMA foreign_keys=ON');

  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS field_meta (
      table_name TEXT NOT NULL,
      field_name TEXT NOT NULL,
      field_type TEXT NOT NULL,
      options_json TEXT,
      PRIMARY KEY(table_name, field_name)
    );
    CREATE TABLE IF NOT EXISTS audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts TEXT NOT NULL,
      actor TEXT NOT NULL,
      action TEXT NOT NULL,
      table_name TEXT NOT NULL,
      record_id TEXT NOT NULL DEFAULT '',
      detail TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS idx_audit_ts ON audit_log(ts DESC);
    CREATE TABLE IF NOT EXISTS undo_snapshots (
      audit_id INTEGER PRIMARY KEY,
      action TEXT NOT NULL,
      snapshot_json TEXT NOT NULL,
      undone INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS idempotency_keys (
      idem_key TEXT PRIMARY KEY,
      channel TEXT NOT NULL DEFAULT 'web',
      status TEXT NOT NULL DEFAULT 'done',
      code INTEGER NOT NULL DEFAULT 200,
      response_json TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_idem_created ON idempotency_keys(created_at);
    CREATE TABLE IF NOT EXISTS api_key (
      id TEXT PRIMARY KEY,
      key_hash TEXT NOT NULL UNIQUE,
      scope TEXT NOT NULL DEFAULT 'read',
      note TEXT DEFAULT '',
      revoked INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS ai_config (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      base_url TEXT DEFAULT '',
      api_key TEXT DEFAULT '',
      model TEXT DEFAULT '',
      context_max INTEGER DEFAULT 300000,
      updated_at TEXT DEFAULT ''
    );
    CREATE TABLE IF NOT EXISTS prompts (
      key TEXT PRIMARY KEY,
      content TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS skills (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      description TEXT DEFAULT '',
      content TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      source_sha TEXT DEFAULT '',
      origin TEXT DEFAULT 'manual',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS skill_refs (
      skill_name TEXT NOT NULL,
      ref_key TEXT NOT NULL,
      content TEXT NOT NULL,
      PRIMARY KEY(skill_name, ref_key)
    );
    CREATE TABLE IF NOT EXISTS app_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sync_queue (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts TEXT,
      table_name TEXT,
      record_id TEXT,
      op TEXT,
      payload TEXT,
      status TEXT DEFAULT 'cancelled',
      attempts INTEGER DEFAULT 0,
      last_error TEXT
    );
  `);

  for (const table of TABLES) {
    const defs = SCHEMA_DEFS[table];
    const colDefs = ['record_id TEXT PRIMARY KEY']
      .concat(defs.map(f => `${q(f.name)} ${f.sql}`))
      .concat(META_DDL.map(([k, sql]) => `${q(k)} ${sql}`));
    db.exec(`CREATE TABLE IF NOT EXISTS ${q(table)} (${colDefs.join(', ')})`);

    // 若打开的是旧版库，补齐缺失列以防查询报错
    const existingCols = new Set(db.prepare(`PRAGMA table_info(${q(table)})`).all().map(r => r.name));
    for (const f of defs) {
      if (!existingCols.has(f.name)) {
        const alterType = f.type === 'number' ? 'REAL' : 'TEXT';
        db.exec(`ALTER TABLE ${q(table)} ADD COLUMN ${q(f.name)} ${alterType}`);
      }
    }
    for (const [k] of META_DDL) {
      if (!existingCols.has(k)) {
        db.exec(`ALTER TABLE ${q(table)} ADD COLUMN ${q(k)} TEXT`);
      }
    }
  }

  // 索引加速常见查询
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_task_plan ON "task"("计划日");
    CREATE INDEX IF NOT EXISTS idx_task_due ON "task"("到期日");
    CREATE INDEX IF NOT EXISTS idx_task_status ON "task"("状态");
    CREATE INDEX IF NOT EXISTS idx_subtask_parent ON "subtask"("父任务ID");
    CREATE INDEX IF NOT EXISTS idx_time_date ON "time"("日期");
    CREATE INDEX IF NOT EXISTS idx_time_task ON "time"("任务ID");
    CREATE INDEX IF NOT EXISTS idx_inbox_status ON "inbox"("状态");
  `);

  // 刷新 field_meta（以 SCHEMA_DEFS 为唯一真源）
  const delMeta = db.prepare('DELETE FROM field_meta WHERE table_name=?');
  const insMeta = db.prepare('INSERT INTO field_meta (table_name,field_name,field_type,options_json) VALUES (?,?,?,?)');
  for (const table of TABLES) {
    delMeta.run(table);
    for (const f of SCHEMA_DEFS[table]) {
      insMeta.run(table, f.name, f.type, f.options ? JSON.stringify(f.options) : null);
    }
  }

  // 写入 schema_version 与默认业务板块词表
  db.prepare('INSERT OR REPLACE INTO schema_meta (key, value) VALUES (?, ?)').run('schema_version', String(SCHEMA_VERSION));
  db.prepare('INSERT OR IGNORE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)')
    .run('categories', JSON.stringify(DEFAULT_CATEGORIES), new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'));
}

function getSchemaVersion(db) {
  try {
    const r = db.prepare("SELECT value FROM schema_meta WHERE key='schema_version'").get();
    return r ? parseInt(r.value, 10) : 1;
  } catch (_) {
    return 1;
  }
}

function computeDataHealth(db, todayYmd) {
  const safeCount = (sql, ...args) => {
    try { return db.prepare(sql).get(...args).n || 0; } catch (_) { return 0; }
  };
  const taskTotal = safeCount('SELECT count(*) n FROM "task"');
  const nullStatus = safeCount(`SELECT count(*) n FROM "task" WHERE "状态" IS NULL OR trim("状态")='' OR "状态" NOT IN ('待办','进行中','已完成')`);
  const nullName = safeCount(`SELECT count(*) n FROM "task" WHERE "任务名称" IS NULL OR trim("任务名称")=''`);
  const overdueTasks = safeCount(`SELECT count(*) n FROM "task" WHERE "状态" != '已完成' AND "到期日" != '' AND substr("到期日",1,10) < ?`, todayYmd);
  const dupGroups = safeCount(`
    SELECT count(*) n FROM (
      SELECT lower(trim("任务名称")) nm, substr("计划日",1,10) pd
      FROM "task" WHERE "状态" != '已完成'
      GROUP BY nm, pd HAVING count(*) > 1
    )
  `);
  const timeTotal = safeCount('SELECT count(*) n FROM "time"');
  const timeLinked = safeCount(`SELECT count(*) n FROM "time" WHERE "任务ID" IS NOT NULL AND trim("任务ID") != ''`);
  const timeZeroDur = safeCount(`SELECT count(*) n FROM "time" WHERE "时长" IS NULL OR "时长" <= 0`);
  const inboxPending = safeCount(`SELECT count(*) n FROM "inbox" WHERE "状态" = '待处理'`);
  const invalidDates = safeCount(`
    SELECT count(*) n FROM "task"
    WHERE ("计划日" != '' AND substr("计划日",1,10) NOT GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]')
       OR ("到期日" != '' AND substr("到期日",1,10) NOT GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]')
  `);

  const issues = nullStatus + nullName + dupGroups + invalidDates;
  return {
    schema_version: getSchemaVersion(db),
    healthy: issues === 0,
    task_total: taskTotal,
    null_status_tasks: nullStatus,
    null_name_tasks: nullName,
    overdue_tasks: overdueTasks,
    duplicate_task_groups: dupGroups,
    invalid_date_tasks: invalidDates,
    time_total: timeTotal,
    time_linked: timeLinked,
    time_link_rate: timeTotal ? Math.round((timeLinked / timeTotal) * 100) : 100,
    time_zero_duration: timeZeroDur,
    inbox_pending: inboxPending
  };
}

module.exports = {
  SCHEMA_VERSION,
  TABLES,
  LABELS,
  META_COLS,
  SCHEMA_DEFS,
  DEFAULT_CATEGORIES,
  initSchemaV2,
  getSchemaVersion,
  computeDataHealth
};
