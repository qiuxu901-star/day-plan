#!/usr/bin/env node
/* 潮汐 v2 端到端全量回归测试（覆盖全部 Phase 1-4 盲区）
 * 启动临时隔离端口 + 临时 SQLite + Mock OpenAI Tool-Use 服务器，零污染线上数据。
 */
'use strict';
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const PORT = 18192;
const MOCK_AI_PORT = 18193;
const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'tide-v2-test-'));
const DB_PATH = path.join(TMP_DIR, 'test.db');

let passed = 0, failed = 0;
function assert(cond, name, extra) {
  if (cond) {
    passed++;
    console.log('PASS ', name);
  } else {
    failed++;
    console.error('FAIL ', name, extra ? JSON.stringify(extra).slice(0, 300) : '');
  }
}

async function req(p, opts = {}) {
  const r = await fetch(`http://127.0.0.1:${PORT}${p}`, opts);
  const text = await r.text();
  let body;
  try { body = JSON.parse(text); } catch (_) { body = text; }
  return { status: r.status, body };
}

// 启动 Mock OpenAI Native Tool-Use 服务器
function startMockAi() {
  return new Promise(resolve => {
    const srv = http.createServer((rq, rs) => {
      let buf = '';
      rq.on('data', c => buf += c);
      rq.on('end', () => {
        const payload = JSON.parse(buf || '{}');
        const msgs = payload.messages || [];
        const last = msgs[msgs.length - 1] || {};
        const userMsgs = msgs.filter(m => m.role === 'user');
        const lastUser = (userMsgs[userMsgs.length - 1] || {}).content || '';

        // 第 2 轮（收到 tool 结果后）直接汇总回复
        if (last.role === 'tool') {
          const toolResults = msgs.filter(m => m.role === 'tool').map(m => {
            try { return JSON.parse(m.content); } catch (_) { return {}; }
          });
          const hasErr = toolResults.some(x => x.ok === false);
          const reply = hasErr
            ? '操作失败：' + toolResults.filter(x => x.ok === false).map(x => x.error || '错误').join('；')
            : '已完成全部操作（' + toolResults.length + ' 步）。';
          rs.writeHead(200, { 'Content-Type': 'application/json' });
          return rs.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: reply } }] }));
        }

        // 第 1 轮：按测试句返回 native tool_calls
        if (lastUser.includes('把A改P0，再记一个明天评审')) {
          rs.writeHead(200, { 'Content-Type': 'application/json' });
          return rs.end(JSON.stringify({
            choices: [{
              message: {
                role: 'assistant', content: '',
                tool_calls: [
                  { id: 'c1', type: 'function', function: { name: 'add_records', arguments: JSON.stringify({ table: 'task', items: [{ 任务名称: '任务A', 优先级: 'P0' }] }) } },
                  { id: 'c2', type: 'function', function: { name: 'add_records', arguments: JSON.stringify({ table: 'task', items: [{ 任务名称: '明天评审', 计划日: '明天' }] }) } }
                ]
              }
            }]
          }));
        }
        if (lastUser.includes('记一个P3非法任务')) {
          rs.writeHead(200, { 'Content-Type': 'application/json' });
          return rs.end(JSON.stringify({
            choices: [{
              message: {
                role: 'assistant', content: '',
                tool_calls: [
                  { id: 'c3', type: 'function', function: { name: 'add_records', arguments: JSON.stringify({ table: 'task', items: [{ 任务名称: '坏优先级', 优先级: 'P3' }] }) } }
                ]
              }
            }]
          }));
        }
        if (lastUser.includes('今天改一下备注')) {
          rs.writeHead(200, { 'Content-Type': 'application/json' });
          return rs.end(JSON.stringify({
            choices: [{ message: { role: 'assistant', content: '请说明要修改哪一条任务的备注内容。' } }]
          }));
        }
        if (lastUser.includes('幂等测试任务')) {
          rs.writeHead(200, { 'Content-Type': 'application/json' });
          return rs.end(JSON.stringify({
            choices: [{
              message: {
                role: 'assistant', content: '',
                tool_calls: [
                  { id: 'c4', type: 'function', function: { name: 'add_records', arguments: JSON.stringify({ table: 'task', items: [{ 任务名称: '幂等验证项' }] }) } }
                ]
              }
            }]
          }));
        }
        rs.writeHead(200, { 'Content-Type': 'application/json' });
        rs.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '收到。' } }] }));
      });
    });
    srv.listen(MOCK_AI_PORT, '127.0.0.1', () => resolve(srv));
  });
}

async function waitReady() {
  for (let i = 0; i < 40; i++) {
    try {
      const r = await req('/api/healthz');
      if (r.status === 200) return true;
    } catch (_) {}
    await new Promise(r => setTimeout(r, 150));
  }
  throw new Error('server failed to start');
}

(async () => {
  const mockAi = await startMockAi();
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: Object.assign({}, process.env, {
      WB_PORT: String(PORT),
      WB_DB_PATH: DB_PATH,
      WB_ADMIN_PASSWORD: 'test-password',
      WB_JWT_SECRET: 'test-secret-key',
      WB_AI_BASE_URL: `http://127.0.0.1:${MOCK_AI_PORT}`,
      WB_AI_API_KEY: 'sk-mock',
      WB_AI_MODEL: 'mock-tool-model',
      WB_AI_ALLOW_HOSTS: '127.0.0.1',
      WB_DISABLE_PROACTIVE: '1'
    }),
    stdio: ['ignore', 'pipe', 'pipe']
  });

  try {
    await waitReady();

    // 1. 登录与健康检查
    const login = await req('/api/auth/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'test-password' })
    });
    assert(login.status === 200 && !!login.body.token, '登录返回 JWT');
    const authHdr = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + login.body.token };

    const hz = await req('/api/healthz');
    assert(hz.body.schema_version === 2 && hz.body.health.healthy === true, 'healthz 返回 Schema v2 且健康');

    // 2. Schema 严格约束与拒写
    const badName = await req('/api/v1/task', { method: 'POST', headers: authHdr, body: JSON.stringify({ 任务名称: '   ' }) });
    assert(badName.status === 400, '空任务名称被拒写 (400)');

    const badStatus = await req('/api/v1/task', { method: 'POST', headers: authHdr, body: JSON.stringify({ 任务名称: '测试', 状态: 'doing' }) });
    assert(badStatus.status === 400, '非法状态 doing 被拒写 (400)');

    const badPri = await req('/api/v1/task', { method: 'POST', headers: authHdr, body: JSON.stringify({ 任务名称: '测试', 优先级: 'P3' }) });
    assert(badPri.status === 400, '非法优先级 P3 被拒写 (400)');

    const badDate = await req('/api/v1/task', { method: 'POST', headers: authHdr, body: JSON.stringify({ 任务名称: '测试', 计划日: '2026-02-30' }) });
    assert(badDate.status === 400, '不存在日期 2026-02-30 被拒写 (400)');

    const badFk = await req('/api/v1/subtask', { method: 'POST', headers: authHdr, body: JSON.stringify({ 父任务ID: 'non-exist', 子项名称: '子项' }) });
    assert(badFk.status === 400, '不存在父任务ID 的子任务被拒写 (400)');

    // 3. 相对日期解析（周五/下周一/月底）与多入口一致性
    const kRes = await req('/api/keys', { method: 'POST', headers: authHdr, body: JSON.stringify({ scope: 'write', note: 'test-key' }) });
    const apiKey = kRes.body.key;
    assert(!!apiKey && apiKey.startsWith('wb_'), '创建读写 API Key');

    const tRest = await req('/api/v1/task', { method: 'POST', headers: authHdr, body: JSON.stringify({ title: '入口一致测试1', plan_date: '明天', due: '周五' }) });
    const tExt = await req('/api/external/v1/task', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-API-Key': apiKey },
      body: JSON.stringify({ title: '入口一致测试2', plan_date: '明天', due: '周五' })
    });
    assert(tRest.status === 200 && tExt.status === 200, 'REST 与 External API 均成功写入');
    assert(tRest.body.saved['计划日'] === tExt.body.saved['计划日'] && /^\d{4}-\d{2}-\d{2}$/.test(tRest.body.saved['计划日']), '多入口「明天」解析为完全一致的 YYYY-MM-DD');
    assert(tRest.body.saved['到期日'] === tExt.body.saved['到期日'] && /^\d{4}-\d{2}-\d{2}$/.test(tRest.body.saved['到期日']), '多入口「周五」解析为完全一致的 YYYY-MM-DD');

    const tMonthEnd = await req('/api/v1/task', { method: 'POST', headers: authHdr, body: JSON.stringify({ 任务名称: '月底任务', 到期日: '本月底', 计划日: '下周一' }) });
    assert(tMonthEnd.status === 200 && /^\d{4}-\d{2}-\d{2}$/.test(tMonthEnd.body.saved['到期日']) && /^\d{4}-\d{2}-\d{2}$/.test(tMonthEnd.body.saved['计划日']), '「本月底」「下周一」解析成功');

    // 4. 跨午夜时长 + 时间自动关联任务外键 + 收工对账
    const mainTask = await req('/api/v1/task', { method: 'POST', headers: authHdr, body: JSON.stringify({ 任务名称: '核心架构重构', 优先级: 'P0' }) });
    const mainTaskId = mainTask.body.record_id;
    const crossNight = await req('/api/v1/time', {
      method: 'POST', headers: authHdr,
      body: JSON.stringify({ 事项: '核心架构重构', 开始时间: '23:00', 结束时间: '01:00' })
    });
    assert(crossNight.status === 200 && crossNight.body.saved['时长'] === 120, '跨午夜 23:00-01:00 正确算出 120 分钟');
    assert(crossNight.body.saved['任务ID'] === mainTaskId, 'time 精确同名自动绑定任务ID 外键');

    const rv = await req('/api/v1/review', { headers: authHdr });
    const recItem = (rv.body['对账'] || []).find(x => x.record_id === mainTaskId);
    assert(recItem && recItem['投入分钟'] === 120, '收工对账按任务ID外键精确归集 120 分钟');

    // 5. 收集箱转为任务
    const inb = await req('/api/v1/inbox', { method: 'POST', headers: authHdr, body: JSON.stringify({ 内容: '整理客服FAQ', 类型: '想法'.replace('想法','思考'), 标签: '客服' }) });
    const conv = await req(`/api/v1/inbox/${inb.body.record_id}/convert`, { method: 'POST', headers: authHdr, body: JSON.stringify({}) });
    assert(conv.status === 200 && conv.body.ok && !!conv.body.task_id, '收集箱一键转为任务成功');
    const inbAfter = await req(`/api/v1/inbox/${inb.body.record_id}`, { headers: authHdr });
    assert(inbAfter.body['状态'] === '已转任务' && inbAfter.body['转任务ID'] === conv.body.task_id, '收集箱状态置为「已转任务」且绑定转任务ID');

    // 6. 大快照撤销（>800 字节不再截断）：批量修改 15 条 + 撤销
    const bulkIds = [];
    for (let i = 0; i < 15; i++) {
      const r = await req('/api/v1/task', { method: 'POST', headers: authHdr, body: JSON.stringify({ 任务名称: `批撤测试任务_${i}_` + '长标题填充'.repeat(8), 优先级: 'P2' }) });
      bulkIds.push(r.body.record_id);
    }
    const batchUpd = await req('/api/agent/chat', {
      method: 'POST', headers: authHdr,
      body: JSON.stringify({
        message: '批量改优先级',
        preset_intent: 'tool',
        slots: { tool_call: { tool: 'batch_update_records', args: { table: 'task', updates: bulkIds.map(id => ({ record_id: id, fields: { 优先级: 'P0' } })) } } }
      })
    });
    assert(batchUpd.body.ok && batchUpd.body.audit_ids.length === 1, '批量修改 15 条任务成功并生成撤销快照');
    const undoBulk = await req('/api/agent/undo', { method: 'POST', headers: authHdr, body: JSON.stringify({ audit_ids: batchUpd.body.audit_ids }) });
    assert(undoBulk.status === 200 && undoBulk.body.undone === 15, '大快照(>800字)批量撤销 15 条全部成功', undoBulk.body);
    const checkReverted = await req(`/api/v1/task/${bulkIds[14]}`, { headers: authHdr });
    assert(checkReverted.body['优先级'] === 'P2', '第 15 条任务优先级已还原为 P2');

    // 7. 删除带子任务 + 长备注任务后撤销完整恢复
    const subAdd = await req('/api/v1/subtask', { method: 'POST', headers: authHdr, body: JSON.stringify({ 父任务ID: mainTaskId, 子项名称: '子项1' }) });
    assert(subAdd.status === 200, '新增子任务成功');
    await req(`/api/v1/task/${mainTaskId}`, { method: 'PATCH', headers: authHdr, body: JSON.stringify({ 备注: '超长备注'.repeat(400) }) });
    const delExec = await req('/api/agent/chat', {
      method: 'POST', headers: authHdr,
      body: JSON.stringify({
        message: '确认删除', preset_intent: 'tool',
        slots: { tool_call: { tool: 'delete_record', args: { table: 'task', record_id: mainTaskId, confirm: true } } }
      })
    });
    assert(delExec.body.ok && delExec.body.audit_ids.length === 1, '删除带超长备注与子任务的任务成功');
    const undoDel = await req('/api/agent/undo', { method: 'POST', headers: authHdr, body: JSON.stringify({ audit_ids: delExec.body.audit_ids }) });
    assert(undoDel.status === 200 && undoDel.body.undone >= 1, '撤销超长备注任务删除成功');
    const restoredTask = await req(`/api/v1/task/${mainTaskId}`, { headers: authHdr });
    const restoredSubs = await req(`/api/v1/subtask?filters=${encodeURIComponent(JSON.stringify({ 父任务ID: mainTaskId }))}`, { headers: authHdr });
    assert(restoredTask.status === 200 && restoredSubs.body.total === 1, '原任务与级联子任务均已完整恢复');

    // 8. L1 删除后的 Agent 链路测试：多意图全执行 + 短句不误批量 + 失败诚实报告
    const multi = await req('/api/agent/chat', {
      method: 'POST', headers: authHdr,
      body: JSON.stringify({ message: '把A改P0，再记一个明天评审' })
    });
    assert(multi.body.ok && multi.body.data.created && multi.body.data.created.length === 2, '多意图复合句两条记录全部执行（无 L1 劫持）', multi.body);

    const shortSent = await req('/api/agent/chat', {
      method: 'POST', headers: authHdr,
      body: JSON.stringify({ message: '今天改一下备注' })
    });
    assert(shortSent.body.ok && (!shortSent.body.audit_ids || shortSent.body.audit_ids.length === 0), '短句「今天改一下备注」不误触发批量改期');

    const failHonest = await req('/api/agent/chat', {
      method: 'POST', headers: authHdr,
      body: JSON.stringify({ message: '记一个P3非法任务' })
    });
    assert(failHonest.body.ok === false && /优先级非法|失败/.test(failHonest.body.reply), '非法优先级写入如实报错（ok:false）', failHonest.body);

    // 9. 持久化幂等 + 服务端历史恢复撤销按钮
    const idem1 = await req('/api/agent/chat', { method: 'POST', headers: authHdr, body: JSON.stringify({ message: '幂等测试任务', client_msg_id: 'idem-001' }) });
    const idem2 = await req('/api/agent/chat', { method: 'POST', headers: authHdr, body: JSON.stringify({ message: '幂等测试任务', client_msg_id: 'idem-001' }) });
    const idemRows = await req('/api/v1/task?keyword=' + encodeURIComponent('幂等验证项'), { headers: authHdr });
    assert(idem1.body.ok && idem2.body.ok && idemRows.body.total === 1, '相同 client_msg_id 重复请求严格幂等（仅落库 1 条）');

    const hist = await req('/api/agent/history?limit=20', { headers: authHdr });
    assert(hist.status === 200 && hist.body.items.some(m => m.role === 'ai' && m.meta && m.meta.undoable === true), '服务端对话历史保存完整 undoable 元数据');

    // 10. 提示词冲突 Lint
    const lintOk = await req('/api/prompts/lint', { headers: authHdr });
    assert(lintOk.body.ok === true && lintOk.body.issues.length === 0, '默认提示词 Lint 0 冲突');
    await req('/api/skills', { method: 'POST', headers: authHdr, body: JSON.stringify({ name: 'bad-legacy-skill', description: 'test', content: '只输出严格JSON，禁止解释文字。' }) });
    const lintBad = await req('/api/prompts/lint', { headers: authHdr });
    assert(lintBad.body.ok === false && lintBad.body.issues.length >= 1, '冲突技能注入后 Lint 立即检出冲突');

    // 11. Remote MCP（initialize + tools/list + 幂等 tide_add_records）
    const mcpHdr = { 'Content-Type': 'application/json', 'X-API-Key': apiKey };
    const mInit = await req('/api/mcp', { method: 'POST', headers: mcpHdr, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) });
    const mList = await req('/api/mcp', { method: 'POST', headers: mcpHdr, body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) });
    assert(mInit.status === 200 && mList.body.result.tools.length === 18, 'MCP initialize 与 18 工具列表正常');
    const mSchema = await req('/api/mcp', { method: 'POST', headers: mcpHdr, body: JSON.stringify({ jsonrpc: '2.0', id: 21, method: 'tools/call', params: { name: 'tide_get_schema', arguments: {} } }) });
    assert(!mSchema.body.result.isError && mSchema.body.result.content[0].text.includes('"schema_version": 2'), 'MCP tide_get_schema 返回 v2 字段与写入规范');

    const mAdd1 = await req('/api/mcp', {
      method: 'POST', headers: mcpHdr,
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'tide_add_records', arguments: { table: 'task', source: 'clara', items: [{ 任务名称: 'MCP幂等项', 计划日: '明天' }], idempotency_key: 'mcp-k-1' } } })
    });
    const mAdd2 = await req('/api/mcp', {
      method: 'POST', headers: mcpHdr,
      body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'tide_add_records', arguments: { table: 'task', source: 'clara', items: [{ 任务名称: 'MCP幂等项', 计划日: '明天' }], idempotency_key: 'mcp-k-1' } } })
    });
    const mcpRows = await req('/api/v1/task?keyword=' + encodeURIComponent('MCP幂等项'), { headers: authHdr });
    assert(!mAdd1.body.result.isError && !mAdd2.body.result.isError && mcpRows.body.total === 1 && mcpRows.body.items[0]['来源'] === 'mcp:clara', 'MCP tide_add_records 幂等与 source 来源标注生效');

    // 12. 同步旁路退役检查
    const syncPush = await req('/api/sync/push', { method: 'POST', headers: authHdr, body: JSON.stringify({ table: 'task', records: [] }) });
    assert(syncPush.status === 404, '双主写入旁路 /api/sync/push 已退役 (404)');

    console.log(`\n=== 潮汐 v2 全量回归结果: ${passed}/${passed + failed} ===`);
  } finally {
    child.kill('SIGTERM');
    mockAi.close();
    fs.rmSync(TMP_DIR, { recursive: true, force: true });
  }
  process.exit(failed === 0 ? 0 : 1);
})();
