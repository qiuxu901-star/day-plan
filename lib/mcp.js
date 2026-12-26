'use strict';
/* 潮汐标准 Remote MCP Server（Streamable HTTP, MCP 2025-03-26 JSON-RPC 2.0）
 * 零 npm 依赖，供 Orca Arthur（大管家）及任意支持 MCP 的 Bot/客户端直接读写潮汐数据与触发主动推送。
 */

const MCP_PROTOCOL_VERSION = '2025-03-26';
const TABLE_ENUM = ['task', 'subtask', 'time', 'inbox', 'review', 'week', 'milestone'];

const READ_ONLY_TOOLS = new Set([
  'tide_list_records',
  'tide_find_task',
  'tide_search_history',
  'tide_start_day',
  'tide_review_day',
  'tide_plan_tracking',
  'tide_sync_status',
  'tide_list_proactive_jobs',
  'tide_get_schema'
]);

const MCP_TOOL_DEFS = [
  {
    name: 'tide_list_records',
    description: '查询潮汐任意业务表记录（默认最新倒序）。支持 filters（含 task 表 状态:"未完成"、日期 YYYY-MM-DD / "今天"）、keyword 全文搜索与排序。',
    inputSchema: {
      type: 'object',
      properties: {
        table: { type: 'string', enum: TABLE_ENUM, description: '表名：task/time/inbox/review/week/milestone/log/subtask' },
        filters: { type: 'object', description: '过滤对象，例如 {"状态":"未完成"} 或 {"计划日":"今天"}', additionalProperties: true },
        keyword: { type: 'string', description: '模糊关键词（支持空格多词）' },
        limit: { type: 'integer', description: '返回条数，默认 30，最大 200' },
        sort: { type: 'string', description: '排序字段名' },
        order: { type: 'string', enum: ['desc', 'asc'] }
      },
      required: ['table']
    }
  },
  {
    name: 'tide_find_task',
    description: '按名称/备注/负责人关键词模糊查找潮汐任务（未完成优先），返回含 record_id 的完整字段。',
    inputSchema: {
      type: 'object',
      properties: { keyword: { type: 'string', description: '任务关键词' } },
      required: ['keyword']
    }
  },
  {
    name: 'tide_search_history',
    description: '自然语言跨 5 张核心表（task/time/inbox/review/week）检索潮汐历史记录。',
    inputSchema: {
      type: 'object',
      properties: { question: { type: 'string', description: '检索问句或日期+关键词' } },
      required: ['question']
    }
  },
  {
    name: 'tide_start_day',
    description: '获取潮汐今日开工盘面：最关键 3 件事（TOP3）、到期逾期、顺延未完、今日事项与待办压力。',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'tide_review_day',
    description: '获取潮汐今日收工复盘对账：今日计划任务 vs 实际时间记录投入、总时长与时间去向。',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'tide_plan_tracking',
    description: '获取今日计划完成情况实时追踪报告：完成率、已完成/进行中/已投入时间未标完成/尚未启动（含 P0 预警）/到期逾期未闭环清单。',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'tide_add_records',
    description: '写入一条或多条记录到潮汐业务表（task/subtask/time/inbox/review/week/milestone）。自动解析相对日期（今天/明天/周五/下周一/本月底）、计算跨午夜时长、强校验枚举、自动关联外键，并支持 idempotency_key 防重试双写。',
    inputSchema: {
      type: 'object',
      properties: {
        table: { type: 'string', enum: TABLE_ENUM, description: '目标表：已发生用 time，待办/计划用 task，想法/问题/思考用 inbox' },
        items: { type: 'array', items: { type: 'object', additionalProperties: true }, description: '记录对象数组，使用中文字段名' },
        source: { type: 'string', description: '可选来源标识（如 arthur / clara / codex），自动写入 task/inbox 的「来源」字段便于多终端追溯' },
        idempotency_key: { type: 'string', description: '可选幂等键（防重试双写）' }
      },
      required: ['table', 'items']
    }
  },
  {
    name: 'tide_update_record',
    description: '按 table 与 record_id 修改单条潮汐记录（改状态/计划日/到期日/优先级/负责人/备注/时长等）。',
    inputSchema: {
      type: 'object',
      properties: {
        table: { type: 'string', enum: TABLE_ENUM },
        record_id: { type: 'string' },
        fields: { type: 'object', additionalProperties: true }
      },
      required: ['table', 'record_id', 'fields']
    }
  },
  {
    name: 'tide_batch_update_records',
    description: '一次批量修改多条潮汐记录（最多 50 条），保存完整回滚快照支持撤销。',
    inputSchema: {
      type: 'object',
      properties: {
        table: { type: 'string', enum: TABLE_ENUM },
        updates: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              record_id: { type: 'string' },
              fields: { type: 'object', additionalProperties: true }
            },
            required: ['record_id', 'fields']
          }
        }
      },
      required: ['table', 'updates']
    }
  },
  {
    name: 'tide_mark_done',
    description: '将一条或多条潮汐任务标记为已完成（支持传 record_ids / record_id 或 keyword 模糊匹配）。',
    inputSchema: {
      type: 'object',
      properties: {
        record_id: { type: 'string' },
        record_ids: { type: 'array', items: { type: 'string' } },
        keyword: { type: 'string' }
      }
    }
  },
  {
    name: 'tide_delete_record',
    description: '删除单条潮汐记录。为防误删，必须显式传 confirm=true 才会执行删除，且留存可恢复审计快照。',
    inputSchema: {
      type: 'object',
      properties: {
        table: { type: 'string', enum: TABLE_ENUM },
        record_id: { type: 'string' },
        confirm: { type: 'boolean', description: '显式确认删除（true 时真正删除）' }
      },
      required: ['table', 'record_id']
    }
  },
  {
    name: 'tide_chat',
    description: '直接与潮汐统一多轮 Agent 对话（支持带 session_id 持久化多轮上下文），适合用自然语言完成复杂复合操作。',
    inputSchema: {
      type: 'object',
      properties: {
        message: { type: 'string', description: '发给潮汐 Agent 的指令或问题' },
        session_id: { type: 'string', description: '会话 ID（默认 arthur-main，相同 session_id 自动延续多轮上下文）' },
        idempotency_key: { type: 'string', description: '可选幂等键（防重试双写）' }
      },
      required: ['message']
    }
  },
  {
    name: 'tide_push_wechat',
    description: '通过潮汐云端个人微信 iLink 通道，主动向用户微信推送一条消息（可用于任务提醒、进度汇报、大管家通知）。',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '要推送到用户微信的文本消息' },
        source: { type: 'string', description: '来源标识（如 arthur）' }
      },
      required: ['text']
    }
  },
  {
    name: 'tide_list_proactive_jobs',
    description: '查看潮汐所有主动定时推送与计划追踪任务的配置及最近执行状态。',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'tide_sync_status',
    description: '查看潮汐同步模式以及个人微信大管家在线状态。',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'tide_get_schema',
    description: '获取潮汐 v2 所有业务表的字段定义、合法枚举值、业务板块词表与推荐写入规范（多终端/外部 Bot 接入时建议先读取）。',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'tide_undo',
    description: '按 audit_ids 撤销之前的潮汐写入/修改/删除操作（完整快照，无截断）。',
    inputSchema: {
      type: 'object',
      properties: {
        audit_ids: { type: 'array', items: { type: 'integer' }, description: '要撤销的 audit_id 列表' }
      },
      required: ['audit_ids']
    }
  },
  {
    name: 'tide_convert_inbox',
    description: '将一条收集箱记录转为正式任务，并把收集箱状态更新为「已转任务」且绑定转任务ID。',
    inputSchema: {
      type: 'object',
      properties: {
        inbox_id: { type: 'string', description: '收集箱记录 record_id' },
        task_fields: { type: 'object', description: '可选附加任务字段（如 优先级/计划日/到期日）', additionalProperties: true }
      },
      required: ['inbox_id']
    }
  }
];

function createMcpHandler(deps) {
  const {
    executeTool,
    computePlanTracking,
    processAgentChat,
    wechatManager,
    readBody,
    json,
    auth,
    apiKeyScope,
    db,
    sha,
    withIdempotency,
    metaTables,
    performUndo
  } = deps;

  function resolveMcpAuth(req, urlObj) {
    if (auth(req)) return { ok: true, scope: 'write', actor: 'jwt' };
    const hdrScope = apiKeyScope(req);
    if (hdrScope) return { ok: true, scope: hdrScope, actor: 'api_key' };
    // 兼容 Bearer <api_key> 或 URL query ?key=<api_key>（便于不支持自定义 header 的极简 Streamable HTTP 客户端）
    const bearer = (req.headers.authorization || '').match(/^Bearer\s+(wb_[a-f0-9]+)$/i);
    const qKey = urlObj.searchParams.get('key') || urlObj.searchParams.get('api_key') || '';
    const candidate = (bearer && bearer[1]) || qKey;
    if (candidate) {
      const row = db.prepare('SELECT scope,revoked FROM api_key WHERE key_hash=?').get(sha(candidate));
      if (row && !row.revoked) return { ok: true, scope: row.scope, actor: 'api_key' };
    }
    return { ok: false, scope: null, actor: null };
  }

  function rpcOk(id, result) {
    return { jsonrpc: '2.0', id: id === undefined ? null : id, result };
  }
  function rpcErr(id, code, message) {
    return { jsonrpc: '2.0', id: id === undefined ? null : id, error: { code, message } };
  }

  async function callMcpTool(toolName, args, scope) {
    if (scope !== 'write' && !READ_ONLY_TOOLS.has(toolName)) {
      throw new Error('当前 API Key 仅具备只读权限（read），无法执行写操作 ' + toolName);
    }
    const a = args || {};
    const idemKey = String(a.idempotency_key || a.client_msg_id || '').trim();
    const runImpl = async () => {
      switch (toolName) {
      case 'tide_list_records':
        return await executeTool('list_records', a, { rawMessage: 'mcp:list_records' });
      case 'tide_find_task':
        return await executeTool('find_task', a, { rawMessage: 'mcp:find_task' });
      case 'tide_search_history':
        return await executeTool('search_history', a, { rawMessage: 'mcp:search_history' });
      case 'tide_start_day':
        return await executeTool('start_day', {}, { rawMessage: 'mcp:start_day' });
      case 'tide_review_day':
        return await executeTool('review_day', {}, { rawMessage: 'mcp:review_day' });
      case 'tide_plan_tracking':
        return computePlanTracking();
      case 'tide_add_records': {
        const srcTag = String(a.source || '').trim();
        const patchedItems = Array.isArray(a.items)
          ? a.items.map(it => {
              if (!srcTag || !it || typeof it !== 'object') return it;
              if ((a.table === 'task' || a.table === 'inbox') && !it['来源'] && !it.source) {
                return Object.assign({}, it, { 来源: 'mcp:' + srcTag });
              }
              return it;
            })
          : a.items;
        return await executeTool('add_records', Object.assign({}, a, { items: patchedItems }), { rawMessage: JSON.stringify(a.items || '').slice(0, 800) });
      }
      case 'tide_convert_inbox':
        return await executeTool('convert_inbox_to_task', a, { rawMessage: 'mcp:convert_inbox' });
      case 'tide_update_record':
        return await executeTool('update_record', a, { rawMessage: 'mcp:update_record' });
      case 'tide_batch_update_records':
        return await executeTool('batch_update_records', a, { rawMessage: 'mcp:batch_update_records' });
      case 'tide_mark_done':
        return await executeTool('mark_done', a, { rawMessage: 'mcp:mark_done' });
      case 'tide_delete_record':
        return await executeTool('delete_record', a, { rawMessage: 'mcp:delete_record' });
      case 'tide_chat': {
        const msg = String(a.message || '').trim();
        if (!msg) throw new Error('缺少 message');
        const sid = String(a.session_id || 'arthur-main').trim().slice(0, 64);
        const hist = wechatManager.loadHistory('mcp', sid, 20);
        const out = await processAgentChat({ message: msg, history: hist, client_msg_id: idemKey ? ('mcp_' + idemKey) : '' }, msg, null);
        const body = out && out.body ? out.body : { ok: false, reply: '无响应' };
        wechatManager.appendHistory('mcp', sid, 'me', msg, null, null);
        wechatManager.appendHistory('mcp', sid, 'ai', body.reply || '', body.data && body.data.recent, body.data && body.data.pending_action);
        return {
          ok: !!body.ok,
          intent: body.intent,
          reply: body.reply,
          data: body.data,
          audit_ids: body.audit_ids || [],
          undoable: !!body.undoable
        };
      }
      case 'tide_push_wechat': {
        const txt = String(a.text || '').trim();
        if (!txt) throw new Error('缺少推送内容 text');
        return await wechatManager.pushProactiveText(txt, String(a.source || 'mcp'));
      }
      case 'tide_list_proactive_jobs':
        return { jobs: wechatManager.listJobs(), wechat: wechatManager.getStatus() };
      case 'tide_sync_status': {
        const sync = await executeTool('sync_status', {}, {});
        return { sync, wechat: wechatManager.getStatus() };
      }
      case 'tide_get_schema': {
        const catsRow = db.prepare("SELECT value FROM app_settings WHERE key='categories'").get();
        let categories = [];
        try { categories = catsRow ? JSON.parse(catsRow.value) : []; } catch (_) {}
        return {
          schema_version: 2,
          tables: typeof metaTables === 'function' ? metaTables() : {},
          categories,
          write_modes: {
            structured: '外部 Bot 已整理好字段时直接调用 tide_add_records / tide_update_record / tide_mark_done（服务端自动校验枚举/解析相对日期/计算跨午夜时长/外键关联/幂等去重）',
            natural_language: '外部 Bot 仅转发用户原话/碎片信息时直接调用 tide_chat(message, session_id, idempotency_key)，由潮汐统一 Agent 按可编辑 intent-router 技能完成时间基准归表与拆条'
          }
        };
      }
      case 'tide_undo': {
        const aids = Array.isArray(a.audit_ids) ? a.audit_ids.map(x => parseInt(x, 10)).filter(Number.isFinite) : [];
        if (!aids.length) throw new Error('缺少有效的 audit_ids');
        if (typeof performUndo !== 'function') throw new Error('撤销能力未就绪');
        const out = performUndo(aids, false);
        return out.body;
      }
      default:
        throw new Error('未知 MCP 工具: ' + toolName);
      }
    };
    if (idemKey && !READ_ONLY_TOOLS.has(toolName) && typeof withIdempotency === 'function') {
      const wrapped = await withIdempotency(`mcp:${toolName}:${idemKey}`, 'mcp', async () => {
        const data = await runImpl();
        return { code: 200, body: data };
      });
      return wrapped.body;
    }
    return await runImpl();
  }

  async function handleRpcMessage(msg, scope) {
    if (!msg || typeof msg !== 'object') return rpcErr(null, -32600, 'Invalid Request');
    const { id, method, params } = msg;
    // Notification (no id)
    if (id === undefined && typeof method === 'string' && method.startsWith('notifications/')) {
      return null;
    }
    if (method === 'initialize') {
      return rpcOk(id, {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'tide-workboard', version: '2.0.0' },
        instructions: '潮汐（Tide WorkBoard v2）个人任务、时间记录、收集箱与复盘平台。多终端/Bot 写入支持两种模式：(1) 已整理好结构化字段时直接调 tide_add_records / tide_update_record / tide_mark_done（服务端统一管道会自动解析相对日期如「周五/下周一」、计算跨午夜时长、强校验枚举、自动关联任务外键并支持 idempotency_key 防重）；(2) 收到用户口语/碎片原话时直接调 tide_chat 委托潮汐统一 Agent 按可编辑技能自动归表拆条。调用前可用 tide_get_schema 查看最新字段与板块词表，写错可用 tide_undo 撤销。'
      });
    }
    if (method === 'ping') {
      return rpcOk(id, {});
    }
    if (method === 'tools/list') {
      const list = scope === 'write'
        ? MCP_TOOL_DEFS
        : MCP_TOOL_DEFS.filter(t => READ_ONLY_TOOLS.has(t.name));
      return rpcOk(id, { tools: list });
    }
    if (method === 'tools/call') {
      const toolName = params && params.name;
      const toolArgs = (params && params.arguments) || {};
      if (!toolName) return rpcErr(id, -32602, '缺少工具名 params.name');
      try {
        const result = await callMcpTool(toolName, toolArgs, scope);
        return rpcOk(id, {
          content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
          isError: false
        });
      } catch (e) {
        return rpcOk(id, {
          content: [{ type: 'text', text: '执行失败: ' + String(e.message || e) }],
          isError: true
        });
      }
    }
    if (method === 'resources/list') return rpcOk(id, { resources: [] });
    if (method === 'prompts/list') return rpcOk(id, { prompts: [] });
    return rpcErr(id, -32601, 'Method not found: ' + method);
  }

  async function handleHttp(req, res, urlObj) {
    if (req.method === 'OPTIONS') return json(res, 200, {});
    const authInfo = resolveMcpAuth(req, urlObj);
    if (!authInfo.ok) {
      return json(res, 401, { jsonrpc: '2.0', error: { code: -32001, message: '未授权：请提供 X-API-Key、Bearer Token 或 ?key=' }, id: null });
    }
    if (req.method === 'DELETE') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ ok: true }));
    }
    if (req.method === 'GET') {
      return json(res, 200, {
        name: 'tide-workboard-mcp',
        protocol: 'MCP Streamable HTTP',
        protocolVersion: MCP_PROTOCOL_VERSION,
        scope: authInfo.scope,
        tools: (authInfo.scope === 'write' ? MCP_TOOL_DEFS : MCP_TOOL_DEFS.filter(t => READ_ONLY_TOOLS.has(t.name))).map(t => t.name)
      });
    }
    if (req.method !== 'POST') {
      return json(res, 405, { detail: 'Method Not Allowed' });
    }
    const payload = await readBody(req);
    if (Array.isArray(payload)) {
      const responses = [];
      for (const item of payload) {
        const r = await handleRpcMessage(item, authInfo.scope);
        if (r !== null) responses.push(r);
      }
      if (!responses.length) {
        res.writeHead(202);
        return res.end();
      }
      return json(res, 200, responses);
    }
    const resp = await handleRpcMessage(payload, authInfo.scope);
    if (resp === null) {
      res.writeHead(202);
      return res.end();
    }
    return json(res, 200, resp);
  }

  return { handleHttp, MCP_TOOL_DEFS };
}

module.exports = { createMcpHandler, MCP_TOOL_DEFS, MCP_PROTOCOL_VERSION };
