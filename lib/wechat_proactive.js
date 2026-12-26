'use strict';
/* 潮汐个人微信 iLink 官方协议云端网关 + 24x7 主动推送与计划追踪引擎
 * 零 npm 依赖，纯 Node 22 原生 fetch + node:sqlite。
 * - 个人微信 iLink 协议（ilinkai.weixin.qq.com）：扫码绑定 → 持久化 bot_token & context_token → 24x7 长轮询双向对话 + 主动推送
 * - 主动推送调度器（proactive_jobs）：规则全部存库且可在网页编辑（默认每天 10:00 开工、14:30 计划进度追踪、18:30 收工对账）
 */

const crypto = require('crypto');
const { qrToSvg } = require('./qrcode');

const DEFAULT_ILINK_BASE = 'https://ilinkai.weixin.qq.com';
const CHANNEL_VERSION = '1.0.3';

const DEFAULT_JOBS = [
  {
    id: 'job_kickoff_1000',
    name: '每日开工提醒（10:00）',
    enabled: 1,
    schedule_type: 'daily',
    run_time: '10:00',
    weekday: null,
    interval_min: null,
    job_type: 'kickoff',
    prompt_md: '你是用户的潮汐个人管家。请基于提供的今日开工数据，用适合微信手机阅读的简洁格式输出：① 今天最关键的 3 件事（标优先级与计划日）；② 今日待办数量与逾期/顺延压力；③ 如有优先级未设或到期逾期风险，用一句话客观提醒。不要给方法论说教。'
  },
  {
    id: 'job_track_1430',
    name: '午后计划进度追踪（14:30）',
    enabled: 1,
    schedule_type: 'daily',
    run_time: '14:30',
    weekday: null,
    interval_min: null,
    job_type: 'plan_tracking',
    prompt_md: '你是用户的潮汐个人管家。请基于今日计划完成情况追踪数据，给出极简进展播报：① 今日计划完成率（已完成/已投入时间/尚未启动）；② 重点点出尚未启动的 P0 或今日到期项；③ 如有已投入时间但状态未改的任务，提示是否标记完成。若今日无计划且无未闭环项，只输出 [SKIP]。'
  },
  {
    id: 'job_wrap_1830',
    name: '每日收工对账（18:30）',
    enabled: 1,
    schedule_type: 'daily',
    run_time: '18:30',
    weekday: null,
    interval_min: null,
    job_type: 'wrap',
    prompt_md: '你是用户的潮汐个人管家。请基于今日收工对账数据，用适合微信阅读的简洁清单输出：① 今日计划完成与投入统计（总时长、已匹配/未匹配项）；② 时间去向 Top 列表；③ 客观指出今日计划未闭环项与遗漏记录，提示可直接在微信回复补录或顺延。不要做业务方法论建议。'
  }
];

function createWechatProactiveManager(deps) {
  const {
    db,
    now,
    tzParts,
    dateToday,
    computeKickoff,
    computeWrap,
    computePlanTracking,
    processAgentChat,
    renderWithSkill,
    audit,
    autoStart = true
  } = deps;

  // ---------- 自动建表（幂等） ----------
  db.exec(`
    CREATE TABLE IF NOT EXISTS wechat_config (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      enabled INTEGER DEFAULT 0,
      base_url TEXT DEFAULT '${DEFAULT_ILINK_BASE}',
      bot_token TEXT DEFAULT '',
      ilink_bot_id TEXT DEFAULT '',
      ilink_user_id TEXT DEFAULT '',
      get_updates_buf TEXT DEFAULT '',
      context_token TEXT DEFAULT '',
      last_inbound_at TEXT DEFAULT '',
      last_outbound_at TEXT DEFAULT '',
      status TEXT DEFAULT 'unbound',
      last_error TEXT DEFAULT '',
      updated_at TEXT DEFAULT ''
    );
    CREATE TABLE IF NOT EXISTS channel_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      channel TEXT NOT NULL,
      session_key TEXT NOT NULL,
      role TEXT NOT NULL,
      text TEXT NOT NULL,
      recent_json TEXT DEFAULT '',
      pending_action TEXT DEFAULT '',
      meta_json TEXT DEFAULT '',
      ts INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sync_state (
      key TEXT PRIMARY KEY,
      value TEXT DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS idx_ch_hist_key ON channel_history(channel, session_key, id);
    CREATE TABLE IF NOT EXISTS proactive_jobs (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      enabled INTEGER DEFAULT 1,
      schedule_type TEXT NOT NULL DEFAULT 'daily',
      run_time TEXT DEFAULT '10:00',
      weekday INTEGER,
      interval_min INTEGER,
      job_type TEXT NOT NULL DEFAULT 'kickoff',
      prompt_md TEXT DEFAULT '',
      last_run_key TEXT DEFAULT '',
      last_run_at TEXT DEFAULT '',
      last_status TEXT DEFAULT '',
      last_error TEXT DEFAULT '',
      created_at TEXT DEFAULT '',
      updated_at TEXT DEFAULT ''
    );
    CREATE TABLE IF NOT EXISTS proactive_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      job_id TEXT DEFAULT '',
      job_name TEXT DEFAULT '',
      channel TEXT DEFAULT 'wechat',
      status TEXT DEFAULT '',
      preview TEXT DEFAULT '',
      error TEXT DEFAULT '',
      ts TEXT DEFAULT ''
    );
  `);

  // 预置默认主动推送规则（仅在表为空时写入，绝不覆盖用户已编辑或删除后的配置）
  try {
    const cnt = db.prepare('SELECT count(*) n FROM proactive_jobs').get().n;
    const seeded = db.prepare("SELECT value FROM sync_state WHERE key='proactive_seeded_v1'").get();
    if (cnt === 0 && !seeded) {
      const ins = db.prepare(`INSERT OR IGNORE INTO proactive_jobs
        (id,name,enabled,schedule_type,run_time,weekday,interval_min,job_type,prompt_md,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)`);
      const ts = now();
      DEFAULT_JOBS.forEach(j => {
        ins.run(j.id, j.name, j.enabled, j.schedule_type, j.run_time, j.weekday, j.interval_min, j.job_type, j.prompt_md, ts, ts);
      });
      try { db.prepare("INSERT OR REPLACE INTO sync_state (key,value) VALUES ('proactive_seeded_v1','1')").run(); } catch (_) {}
    }
  } catch (e) {
    console.error('[proactive] seed failed:', e.message);
  }

  try {
    const histCols = new Set(db.prepare('PRAGMA table_info(channel_history)').all().map(r => r.name));
    if (!histCols.has('meta_json')) db.exec("ALTER TABLE channel_history ADD COLUMN meta_json TEXT DEFAULT ''");
  } catch (_) {}

  // ---------- 通道多轮会话持久化（网页 + 微信 + MCP 共用，服务重启/换设备不丢上下文与撤销元数据） ----------
  function loadHistory(channel, sessionKey, limit = 20) {
    const rows = db.prepare(
      'SELECT id, role, text, recent_json, pending_action, meta_json, ts FROM channel_history WHERE channel=? AND session_key=? ORDER BY id DESC LIMIT ?'
    ).all(channel, sessionKey, limit);
    return rows.reverse().map(r => {
      const entry = { id: r.id, role: r.role, text: r.text, ts: r.ts };
      if (r.recent_json) {
        try {
          const parsed = JSON.parse(r.recent_json);
          if (Array.isArray(parsed) && parsed.length) entry.recent = parsed;
        } catch (_) {}
      }
      if (r.pending_action) entry.pending_action = r.pending_action;
      if (r.meta_json) {
        try { entry.meta = JSON.parse(r.meta_json); } catch (_) {}
      }
      return entry;
    });
  }

  function appendHistory(channel, sessionKey, role, text, recent, pendingAction, meta) {
    const rj = (Array.isArray(recent) && recent.length) ? JSON.stringify(recent.slice(0, 30)) : '';
    const mj = (meta && typeof meta === 'object') ? JSON.stringify(meta) : '';
    db.prepare(
      'INSERT INTO channel_history (channel, session_key, role, text, recent_json, pending_action, meta_json, ts) VALUES (?,?,?,?,?,?,?,?)'
    ).run(channel, sessionKey, role, String(text || '').slice(0, 20000), rj, String(pendingAction || ''), mj, Date.now());
    // 保留最近 120 条防止表无限增长
    try {
      db.prepare(`DELETE FROM channel_history WHERE channel=? AND session_key=? AND id NOT IN (
        SELECT id FROM channel_history WHERE channel=? AND session_key=? ORDER BY id DESC LIMIT 120
      )`).run(channel, sessionKey, channel, sessionKey);
    } catch (_) {}
  }

  function clearHistory(channel, sessionKey) {
    db.prepare('DELETE FROM channel_history WHERE channel=? AND session_key=?').run(channel, sessionKey);
  }

  // ---------- 微信 iLink 配置与协议封装 ----------
  function getRawConfig() {
    const r = db.prepare('SELECT * FROM wechat_config WHERE id=1').get();
    if (r) return r;
    return {
      id: 1, enabled: 0, base_url: DEFAULT_ILINK_BASE, bot_token: '', ilink_bot_id: '',
      ilink_user_id: '', get_updates_buf: '', context_token: '', last_inbound_at: '',
      last_outbound_at: '', status: 'unbound', last_error: '', updated_at: ''
    };
  }

  function saveConfig(patch) {
    const cur = getRawConfig();
    const next = Object.assign({}, cur, patch, { id: 1, updated_at: now() });
    db.prepare(`INSERT OR REPLACE INTO wechat_config
      (id,enabled,base_url,bot_token,ilink_bot_id,ilink_user_id,get_updates_buf,context_token,last_inbound_at,last_outbound_at,status,last_error,updated_at)
      VALUES (1,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      next.enabled ? 1 : 0,
      next.base_url || DEFAULT_ILINK_BASE,
      next.bot_token || '',
      next.ilink_bot_id || '',
      next.ilink_user_id || '',
      next.get_updates_buf || '',
      next.context_token || '',
      next.last_inbound_at || '',
      next.last_outbound_at || '',
      next.status || 'unbound',
      next.last_error || '',
      next.updated_at
    );
    return next;
  }

  function getStatus() {
    const c = getRawConfig();
    return {
      enabled: !!c.enabled,
      bound: !!(c.bot_token && c.ilink_user_id),
      polling: pollingActive,
      status: c.status || (c.bot_token ? 'online' : 'unbound'),
      base_url: c.base_url || DEFAULT_ILINK_BASE,
      ilink_bot_id: c.ilink_bot_id || '',
      ilink_user_id_masked: c.ilink_user_id ? (c.ilink_user_id.slice(0, 6) + '…' + c.ilink_user_id.slice(-6)) : '',
      has_context_token: !!c.context_token,
      last_inbound_at: c.last_inbound_at || '',
      last_outbound_at: c.last_outbound_at || '',
      last_error: c.last_error || '',
      updated_at: c.updated_at || ''
    };
  }

  function makeWechatUin() {
    const num = crypto.randomBytes(4).readUInt32BE(0);
    return Buffer.from(String(num)).toString('base64');
  }

  function ilinkHeaders(token) {
    const h = {
      'Content-Type': 'application/json',
      'iLink-App-ClientVersion': '1',
      'X-WECHAT-UIN': makeWechatUin()
    };
    if (token) {
      h['AuthorizationType'] = 'ilink_bot_token';
      h['Authorization'] = 'Bearer ' + token;
    }
    return h;
  }

  async function startQrLogin() {
    const base = (getRawConfig().base_url || DEFAULT_ILINK_BASE).replace(/\/+$/, '');
    const r = await fetch(base + '/ilink/bot/get_bot_qrcode?bot_type=3', {
      headers: { 'iLink-App-ClientVersion': '1' },
      signal: AbortSignal.timeout(15000)
    });
    if (!r.ok) throw new Error('申请微信二维码失败 HTTP ' + r.status);
    const d = await r.json();
    if (!d || !d.qrcode || !d.qrcode_img_content) {
      throw new Error('微信接口返回异常: ' + JSON.stringify(d).slice(0, 200));
    }
    const svg = qrToSvg(d.qrcode_img_content, 220);
    return {
      ok: true,
      qrcode: d.qrcode,
      qrcode_url: d.qrcode_img_content,
      qrcode_svg: svg
    };
  }

  async function pollQrStatus(qrcode) {
    const q = String(qrcode || '').trim();
    if (!q) throw new Error('缺少 qrcode 参数');
    const base = (getRawConfig().base_url || DEFAULT_ILINK_BASE).replace(/\/+$/, '');
    const r = await fetch(base + '/ilink/bot/get_qrcode_status?qrcode=' + encodeURIComponent(q), {
      headers: { 'iLink-App-ClientVersion': '1' },
      signal: AbortSignal.timeout(15000)
    });
    if (!r.ok) throw new Error('查询扫码状态失败 HTTP ' + r.status);
    const d = await r.json();
    const status = d && d.status ? String(d.status) : 'wait';
    if (status === 'confirmed' && d.bot_token) {
      saveConfig({
        enabled: 1,
        base_url: (d.baseurl && String(d.baseurl).trim()) || base,
        bot_token: String(d.bot_token),
        ilink_bot_id: String(d.ilink_bot_id || ''),
        ilink_user_id: String(d.ilink_user_id || ''),
        status: 'online',
        last_error: ''
      });
      audit('wechat', 'wechat_bind', 'wechat_config', '1', JSON.stringify({ bot_id: d.ilink_bot_id || '' }));
      startPollLoop();
    }
    return {
      ok: true,
      status,
      bound: status === 'confirmed' && !!d.bot_token,
      ilink_bot_id: d.ilink_bot_id || ''
    };
  }

  // 把超长文本按段落拆分为 <= 1800 字的分片，保证微信完整送达不截断
  function splitWechatText(text, maxLen = 1800) {
    const s = String(text || '').trim();
    if (!s) return [];
    if (s.length <= maxLen) return [s];
    const parts = [];
    let rest = s;
    while (rest.length > maxLen) {
      let cut = rest.lastIndexOf('\n', maxLen);
      if (cut < Math.floor(maxLen * 0.4)) cut = maxLen;
      parts.push(rest.slice(0, cut).trim());
      rest = rest.slice(cut).trim();
    }
    if (rest) parts.push(rest);
    return parts;
  }

  async function wechatSendText(toUserId, text, contextToken) {
    const cfg = getRawConfig();
    if (!cfg.bot_token) throw new Error('微信尚未扫码绑定');
    const targetUser = String(toUserId || cfg.ilink_user_id || '').trim();
    if (!targetUser) throw new Error('缺少目标微信用户 ID');
    const ctxTok = String(contextToken || cfg.context_token || '').trim();
    const base = (cfg.base_url || DEFAULT_ILINK_BASE).replace(/\/+$/, '');
    const chunks = splitWechatText(text, 1800);
    if (!chunks.length) return { ok: true, sent: 0 };

    for (const chunk of chunks) {
      const msgObj = {
        from_user_id: cfg.ilink_bot_id || '',
        to_user_id: targetUser,
        client_id: 'tide_' + Date.now() + '_' + crypto.randomBytes(4).toString('hex'),
        message_type: 2,
        message_state: 2,
        item_list: [{ type: 1, text_item: { text: chunk } }]
      };
      if (ctxTok) msgObj.context_token = ctxTok;
      const r = await fetch(base + '/ilink/bot/sendmessage', {
        method: 'POST',
        headers: ilinkHeaders(cfg.bot_token),
        body: JSON.stringify({
          msg: msgObj,
          base_info: { channel_version: CHANNEL_VERSION }
        }),
        signal: AbortSignal.timeout(20000)
      });
      const rawTxt = await r.text();
      let d = {};
      try { d = JSON.parse(rawTxt); } catch (_) {}
      if (!r.ok || (d && d.ret !== undefined && d.ret !== 0)) {
        const errMsg = (d && (d.errmsg || d.msg)) || ('HTTP ' + r.status + ' ' + rawTxt.slice(0, 120));
        saveConfig({ last_error: '发送失败: ' + errMsg });
        throw new Error('微信发送失败: ' + errMsg);
      }
    }
    saveConfig({ last_outbound_at: now(), last_error: '' });
    return { ok: true, sent: chunks.length };
  }

  async function pushProactiveText(text, source = 'proactive', jobId = '', jobName = '') {
    const cfg = getRawConfig();
    if (!cfg.enabled || !cfg.bot_token || !cfg.ilink_user_id) {
      const err = '微信大管家未绑定或未启用';
      logProactive(jobId, jobName || source, 'wechat', 'skipped', String(text || '').slice(0, 160), err);
      return { ok: false, skipped: true, error: err };
    }
    try {
      const res = await wechatSendText(cfg.ilink_user_id, text, cfg.context_token);
      logProactive(jobId, jobName || source, 'wechat', 'sent', String(text || '').slice(0, 240), '');
      return { ok: true, sent: res.sent };
    } catch (e) {
      const err = String(e.message || e);
      logProactive(jobId, jobName || source, 'wechat', 'failed', String(text || '').slice(0, 160), err);
      return { ok: false, error: err };
    }
  }

  // ---------- 微信端高危操作确认缓存（按 session_key） ----------
  const pendingConfirms = new Map();
  const seenClientIds = new Map();

  function pruneSeenIds() {
    const cutoff = Date.now() - 10 * 60 * 1000;
    for (const [k, ts] of seenClientIds.entries()) {
      if (ts < cutoff) seenClientIds.delete(k);
    }
  }

  async function handleInboundMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    // 仅处理用户发来的消息（message_type === 1）
    if (msg.message_type !== undefined && msg.message_type !== 1) return;
    const fromUser = String(msg.from_user_id || '').trim();
    if (!fromUser) return;
    const clientId = String(msg.client_id || msg.msg_id || '');
    if (clientId) {
      if (seenClientIds.has(clientId)) return;
      seenClientIds.set(clientId, Date.now());
      if (seenClientIds.size > 500) pruneSeenIds();
    }
    const items = Array.isArray(msg.item_list) ? msg.item_list : [];
    const textParts = [];
    items.forEach(it => {
      if (it && it.type === 1 && it.text_item && it.text_item.text) {
        textParts.push(String(it.text_item.text));
      }
    });
    const text = textParts.join('\n').trim();
    if (!text) return;

    const ctxToken = String(msg.context_token || '').trim();
    const cfg = getRawConfig();
    // 仅允许绑定本人微信对话（未设 ilink_user_id 时自动锁定首条发信人）
    if (cfg.ilink_user_id && cfg.ilink_user_id !== fromUser) return;
    const patch = { last_inbound_at: now(), status: 'online', last_error: '' };
    if (ctxToken) patch.context_token = ctxToken;
    if (!cfg.ilink_user_id) patch.ilink_user_id = fromUser;
    saveConfig(patch);

    const sessionKey = fromUser;
    // 处理微信端待确认的高危删除/吊销（支持「好的/好/是/对/可以/确认/确认删除/删吧」等自然确认）
    const pend = pendingConfirms.get(sessionKey);
    if (pend && Date.now() - pend.ts < 5 * 60 * 1000) {
      if (/^(确认删除|确认执行|确认吊销|确认|好|好的|是|对|可以|行|嗯|删吧|执行)[。！!~\s]*$/.test(text)) {
        pendingConfirms.delete(sessionKey);
        const out = await processAgentChat({
          message: '确认执行',
          preset_intent: 'tool',
          slots: { tool_call: pend.confirm_call },
          history: loadHistory('wechat', sessionKey, 20)
        }, '确认执行', null);
        const reply = (out && out.body && out.body.reply) || '已执行完成。';
        appendHistory('wechat', sessionKey, 'me', text, null, null);
        appendHistory('wechat', sessionKey, 'ai', reply, out && out.body && out.body.data && out.body.data.recent, null);
        await wechatSendText(fromUser, reply, ctxToken);
        return;
      }
      if (/^(取消|算了|不删了|不要|不用了|否)[。！!~\s]*$/.test(text)) {
        pendingConfirms.delete(sessionKey);
        await wechatSendText(fromUser, '已取消该操作。', ctxToken);
        return;
      }
      // 收到全新的非确认指令时再清理旧的待确认，避免阻塞正常对话
      pendingConfirms.delete(sessionKey);
    }

    const hist = loadHistory('wechat', sessionKey, 20);
    let reply = '';
    let recent = null;
    let pendingAction = null;
    try {
      const out = await processAgentChat({
        message: text,
        history: hist,
        client_msg_id: clientId ? ('wx_' + clientId) : ''
      }, text, null);
      const body = (out && out.body) || {};
      if (body.need_confirm && body.data && body.data.confirm_call) {
        pendingConfirms.set(sessionKey, { confirm_call: body.data.confirm_call, ts: Date.now() });
        const nm = (body.preview && (body.preview['名称'] || body.preview.name || body.preview.id)) || '';
        reply = (body.reply || '该操作需要确认') + (nm ? ('\n对象：' + nm) : '') + '\n\n请回复「确认删除」继续，或回复「取消」放弃。';
      } else {
        reply = body.reply || '已处理完成。';
      }
      recent = body.data && body.data.recent;
      pendingAction = body.data && body.data.pending_action;
    } catch (e) {
      reply = '处理失败：' + String(e.message || e).slice(0, 120);
    }

    appendHistory('wechat', sessionKey, 'me', text, null, null);
    appendHistory('wechat', sessionKey, 'ai', reply, recent, pendingAction);
    await wechatSendText(fromUser, reply, ctxToken);
  }

  // ---------- 24x7 常驻长轮询 Loop ----------
  let pollingActive = false;
  let pollAbort = null;
  let pollBackoffMs = 2000;

  function stopPollLoop() {
    pollingActive = false;
    if (pollAbort) {
      try { pollAbort.abort(); } catch (_) {}
      pollAbort = null;
    }
  }

  function startPollLoop() {
    if (pollingActive) return;
    const cfg = getRawConfig();
    if (!cfg.enabled || !cfg.bot_token) return;
    pollingActive = true;
    pollBackoffMs = 2000;
    (async function loop() {
      while (pollingActive) {
        const cur = getRawConfig();
        if (!cur.enabled || !cur.bot_token) {
          pollingActive = false;
          break;
        }
        const base = (cur.base_url || DEFAULT_ILINK_BASE).replace(/\/+$/, '');
        pollAbort = new AbortController();
        const timer = setTimeout(() => { try { pollAbort.abort(); } catch (_) {} }, 45000);
        try {
          const r = await fetch(base + '/ilink/bot/getupdates', {
            method: 'POST',
            headers: ilinkHeaders(cur.bot_token),
            body: JSON.stringify({
              get_updates_buf: cur.get_updates_buf || '',
              base_info: { channel_version: CHANNEL_VERSION }
            }),
            signal: pollAbort.signal
          });
          clearTimeout(timer);
          if (!r.ok) {
            if (r.status === 401 || r.status === 403) {
              saveConfig({ status: 'expired', last_error: '登录态失效(HTTP ' + r.status + ')，请重新扫码绑定' });
              pollingActive = false;
              break;
            }
            throw new Error('HTTP ' + r.status);
          }
          const d = await r.json();
          if (d && d.ret !== undefined && d.ret !== 0 && d.ret !== -1) {
            // 部分错误码代表会话失效
            if (d.errcode === -14 || d.ret === 401) {
              saveConfig({ status: 'expired', last_error: '微信会话已过期，请重新扫码绑定' });
              pollingActive = false;
              break;
            }
          }
          pollBackoffMs = 2000;
          if (d && typeof d.get_updates_buf === 'string' && d.get_updates_buf !== cur.get_updates_buf) {
            saveConfig({ get_updates_buf: d.get_updates_buf, status: 'online', last_error: '' });
          } else if (cur.status !== 'online') {
            saveConfig({ status: 'online', last_error: '' });
          }
          const msgs = (d && Array.isArray(d.msgs)) ? d.msgs : [];
          for (const m of msgs) {
            try { await handleInboundMessage(m); } catch (err) {
              console.error('[wechat] handleInbound error:', err.message);
            }
          }
        } catch (e) {
          clearTimeout(timer);
          if (!pollingActive) break;
          // 正常长轮询超时直接继续下一轮
          const isAbort = e && (e.name === 'AbortError' || /abort|timeout/i.test(String(e.message || '')));
          if (!isAbort) {
            saveConfig({ last_error: '长轮询重试中: ' + String(e.message || e).slice(0, 120) });
            await new Promise(res => setTimeout(res, pollBackoffMs));
            pollBackoffMs = Math.min(pollBackoffMs * 2, 30000);
          }
        }
      }
    })();
  }

  // ---------- 主动推送调度器（Proactive Jobs） ----------
  function logProactive(jobId, jobName, channel, status, preview, error) {
    try {
      db.prepare(
        'INSERT INTO proactive_logs (job_id, job_name, channel, status, preview, error, ts) VALUES (?,?,?,?,?,?,?)'
      ).run(String(jobId || ''), String(jobName || ''), String(channel || 'wechat'), String(status || ''), String(preview || '').slice(0, 500), String(error || '').slice(0, 300), now());
    } catch (_) {}
  }

  function listJobs() {
    return db.prepare('SELECT * FROM proactive_jobs ORDER BY run_time ASC, created_at ASC').all();
  }

  function listLogs(limit = 30) {
    return db.prepare('SELECT * FROM proactive_logs ORDER BY id DESC LIMIT ?').all(Math.min(Math.max(parseInt(limit, 10) || 30, 1), 200));
  }

  function upsertJob(payload, idOverride) {
    const id = idOverride || (payload.id && String(payload.id).trim()) || ('job_' + crypto.randomBytes(5).toString('hex'));
    const cur = db.prepare('SELECT * FROM proactive_jobs WHERE id=?').get(id);
    const name = String(payload.name !== undefined ? payload.name : (cur ? cur.name : '')).trim();
    if (!name) throw new Error('任务名称不能为空');
    const scheduleType = String(payload.schedule_type || (cur ? cur.schedule_type : 'daily')).trim();
    if (!['daily', 'workdays', 'weekly', 'interval'].includes(scheduleType)) throw new Error('schedule_type 非法');
    const runTime = String(payload.run_time !== undefined ? payload.run_time : (cur ? cur.run_time : '10:00')).trim();
    if (scheduleType !== 'interval' && !/^\d{2}:\d{2}$/.test(runTime)) throw new Error('run_time 格式须为 HH:MM');
    const jobType = String(payload.job_type || (cur ? cur.job_type : 'kickoff')).trim();
    if (!['kickoff', 'wrap', 'plan_tracking', 'custom_prompt'].includes(jobType)) throw new Error('job_type 非法');
    const enabled = payload.enabled !== undefined ? (payload.enabled ? 1 : 0) : (cur ? cur.enabled : 1);
    const weekday = payload.weekday !== undefined && payload.weekday !== '' && payload.weekday !== null
      ? parseInt(payload.weekday, 10) : (cur ? cur.weekday : null);
    const intervalMin = payload.interval_min !== undefined && payload.interval_min !== '' && payload.interval_min !== null
      ? Math.max(5, parseInt(payload.interval_min, 10) || 60) : (cur ? cur.interval_min : null);
    const promptMd = String(payload.prompt_md !== undefined ? payload.prompt_md : (cur ? cur.prompt_md : ''));
    const ts = now();
    if (cur) {
      db.prepare(`UPDATE proactive_jobs SET name=?, enabled=?, schedule_type=?, run_time=?, weekday=?, interval_min=?, job_type=?, prompt_md=?, updated_at=? WHERE id=?`)
        .run(name, enabled, scheduleType, runTime, weekday, intervalMin, jobType, promptMd, ts, id);
    } else {
      db.prepare(`INSERT INTO proactive_jobs (id,name,enabled,schedule_type,run_time,weekday,interval_min,job_type,prompt_md,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
        .run(id, name, enabled, scheduleType, runTime, weekday, intervalMin, jobType, promptMd, ts, ts);
    }
    return db.prepare('SELECT * FROM proactive_jobs WHERE id=?').get(id);
  }

  function deleteJob(id) {
    const r = db.prepare('DELETE FROM proactive_jobs WHERE id=?').run(id);
    return r.changes > 0;
  }

  async function renderProactiveContent(job) {
    const promptHint = String(job.prompt_md || '').trim();
    if (job.job_type === 'kickoff') {
      const k = computeKickoff();
      const facts = {
        类型: '每日开工推送',
        规则要求: promptHint,
        日期: k.日期, 星期: k.星期, 总表: k.总表,
        最关键3件: k.最关键3件,
        今日事项: k.今日事项.slice(0, 12),
        延期事项: k.延期事项.slice(0, 10),
        顺延事项: k.顺延事项.slice(0, 10)
      };
      const rendered = await renderWithSkill('start', { __raw: promptHint || '每日开工提醒' }, facts, '', []);
      const fallback = `【潮汐开工 · ${k.日期} ${k.星期}】\n今日最关键：\n` +
        (k.最关键3件.map((x, i) => `${i + 1}. [${x.优先级}] ${x.任务}（${x.逾期 || x.状态}）`).join('\n') || '暂无重点任务') +
        `\n待办总压力：${k.总表.待办总压力} 条（逾期 ${k.总表.逾期未完成} / 顺延 ${k.总表.顺延未完} / 今日 ${k.总表.今日到期未完成}）`;
      return { text: (rendered || fallback).trim(), recent: (k.最关键3件 || []).concat(k.今日事项 || []).slice(0, 20).map(x => ({ record_id: x.record_id, table: 'task', 名称: x.任务 })) };
    }
    if (job.job_type === 'wrap') {
      const rv = computeWrap();
      const facts = { 类型: '每日收工对账', 规则要求: promptHint, 对账结果: rv };
      const rendered = await renderWithSkill('wrap', { __raw: promptHint || '每日收工复盘' }, facts, '', []);
      const fallback = `【潮汐收工 · ${dateToday()}】\n${rv.一句话}`;
      return { text: (rendered || fallback).trim(), recent: (rv.对账 || []).slice(0, 20).map(x => ({ record_id: x.record_id, table: 'task', 名称: x.任务 })) };
    }
    if (job.job_type === 'plan_tracking') {
      const tr = computePlanTracking();
      if (tr.今日计划总数 === 0 && tr.到期逾期未完数 === 0) {
        return { text: '', skip: true, reason: '今日无待追踪计划且无逾期项' };
      }
      const facts = { 类型: '计划完成情况追踪', 规则要求: promptHint, 追踪数据: tr };
      const rendered = await renderWithSkill('qa', { __raw: promptHint || '今日计划完成情况追踪' }, facts, '', []);
      if (rendered && rendered.trim() === '[SKIP]') return { text: '', skip: true, reason: '模型判定无需打扰' };
      const fallback = `【潮汐计划追踪 · ${tr.日期}】\n${tr.摘要}`;
      return { text: (rendered || fallback).trim(), recent: (tr.未启动 || []).concat(tr.进行中或已投入 || []).slice(0, 20).map(x => ({ record_id: x.record_id, table: 'task', 名称: x.任务 })) };
    }
    // custom_prompt：走统一多轮 Agent（可直接调用工具查最新数据后输出）
    const out = await processAgentChat({ message: promptHint || job.name, history: [] }, promptHint || job.name, null);
    const body = (out && out.body) || {};
    const txt = String(body.reply || '').trim();
    if (!txt || txt === '[SKIP]') return { text: '', skip: true, reason: '无推送内容' };
    return { text: txt, recent: body.data && body.data.recent };
  }

  async function runJobNow(jobOrId, opts = {}) {
    const job = typeof jobOrId === 'string'
      ? db.prepare('SELECT * FROM proactive_jobs WHERE id=?').get(jobOrId)
      : jobOrId;
    if (!job) throw new Error('推送任务不存在');
    const runKey = opts.runKey || (dateToday() + '_' + (job.run_time || 'manual'));
    const generated = await renderProactiveContent(job);
    if (generated.skip || !generated.text) {
      db.prepare('UPDATE proactive_jobs SET last_run_key=?, last_run_at=?, last_status=?, last_error=? WHERE id=?')
        .run(runKey, now(), 'skipped', generated.reason || '', job.id);
      logProactive(job.id, job.name, 'wechat', 'skipped', generated.reason || '无内容', '');
      return { ok: true, skipped: true, reason: generated.reason || '无需推送' };
    }
    const pushRes = await pushProactiveText(generated.text, job.job_type, job.id, job.name);
    // 把推送出去的盘面和 recent 也写进微信多轮历史，这样用户在微信里直接回复“把第1条标完成”立刻无缝承接！
    const cfg = getRawConfig();
    if (pushRes.ok && cfg.ilink_user_id) {
      appendHistory('wechat', cfg.ilink_user_id, 'ai', generated.text, generated.recent, null);
    }
    db.prepare('UPDATE proactive_jobs SET last_run_key=?, last_run_at=?, last_status=?, last_error=? WHERE id=?')
      .run(runKey, now(), pushRes.ok ? 'sent' : (pushRes.skipped ? 'skipped' : 'failed'), pushRes.error || '', job.id);
    return Object.assign({ preview: generated.text }, pushRes);
  }

  let schedulerTimer = null;
  let schedulerBusy = false;

  async function tickScheduler(customDate) {
    if (schedulerBusy) return;
    schedulerBusy = true;
    try {
      const dt = customDate || new Date();
      const p = tzParts(dt);
      const ymd = `${p.year}-${p.month}-${p.day}`;
      const hm = `${p.hour}:${p.minute}`;
      const dow = new Date(Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day))).getUTCDay(); // 0=周日..6=周六
      const jobs = db.prepare('SELECT * FROM proactive_jobs WHERE enabled=1').all();
      for (const job of jobs) {
        let due = false;
        let runKey = '';
        if (job.schedule_type === 'daily') {
          due = job.run_time === hm && job.last_run_key !== ymd;
          runKey = ymd;
        } else if (job.schedule_type === 'workdays') {
          due = dow >= 1 && dow <= 5 && job.run_time === hm && job.last_run_key !== ymd;
          runKey = ymd;
        } else if (job.schedule_type === 'weekly') {
          const targetDow = Number.isFinite(Number(job.weekday)) ? Number(job.weekday) : 5;
          due = dow === targetDow && job.run_time === hm && job.last_run_key !== ymd;
          runKey = ymd;
        } else if (job.schedule_type === 'interval') {
          const mins = Math.max(5, parseInt(job.interval_min, 10) || 60);
          const lastTs = job.last_run_at ? Date.parse(job.last_run_at) : 0;
          due = !lastTs || (dt.getTime() - lastTs >= mins * 60000);
          runKey = `${ymd}_${hm}`;
        }
        if (due) {
          try {
            await runJobNow(job, { runKey });
          } catch (err) {
            console.error('[proactive] runJob error:', job.id, err.message);
          }
        }
      }
    } finally {
      schedulerBusy = false;
    }
  }

  function startScheduler() {
    if (schedulerTimer) return;
    schedulerTimer = setInterval(() => {
      tickScheduler().catch(e => console.error('[proactive] tick error:', e.message));
    }, 30000);
    if (typeof schedulerTimer.unref === 'function') schedulerTimer.unref();
  }

  function stopAll() {
    stopPollLoop();
    if (schedulerTimer) { clearInterval(schedulerTimer); schedulerTimer = null; }
  }

  if (autoStart) {
    startScheduler();
    const cfg = getRawConfig();
    if (cfg.enabled && cfg.bot_token) startPollLoop();
  }

  return {
    getStatus,
    saveConfig,
    startQrLogin,
    pollQrStatus,
    wechatSendText,
    pushProactiveText,
    handleInboundMessage,
    startPollLoop,
    stopPollLoop,
    stopAll,
    loadHistory,
    appendHistory,
    clearHistory,
    listJobs,
    listLogs,
    upsertJob,
    deleteJob,
    runJobNow,
    tickScheduler
  };
}

module.exports = { createWechatProactiveManager, DEFAULT_JOBS };
