#!/usr/bin/env node
// 潮汐 v2 H5 回放验证（jsdom）：验证首页确定性盘面、6 项导航、1 击完成、子项反勾、收集箱转任务、日历切换、设置各 Tab、二维码 CSS 保护与服务端撤销恢复。
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

const nodeMajor = parseInt(process.versions.node.split('.')[0], 10);
if (nodeMajor < 22) {
  console.error(`错误: verify_h5.js 需要 Node >= 22（当前 ${process.version}）。`);
  process.exit(2);
}

function loadJsdom() {
  const candidates = [
    process.env.JSDOM_PATH,
    'jsdom',
    path.join(__dirname, '..', 'node_modules', 'jsdom'),
    path.join(os.homedir(), '.workbuddy', 'binaries', 'node', 'workspace', 'node_modules', 'jsdom')
  ].filter(Boolean);
  for (const c of candidates) {
    try { return require(c); } catch (_) {}
  }
  console.error('错误: 未找到 jsdom');
  process.exit(2);
}

const { JSDOM, VirtualConsole } = loadJsdom();
const HTML = path.join(__dirname, '..', 'web', 'workboard.html');
const html = fs.readFileSync(HTML, 'utf8');
const errors = [];
const swallowedErrors = [];
const fetched = [];

const vc = new VirtualConsole();
vc.on('jsdomError', e => errors.push('jsdomError: ' + e.message));
vc.on('error', (...a) => errors.push('console.error: ' + a.join(' ')));

const today = new Date().toISOString().slice(0, 10);
const dom = new JSDOM(html, {
  runScripts: 'dangerously',
  pretendToBeVisual: true,
  url: 'http://localhost/workboard/',
  virtualConsole: vc,
  beforeParse(window) {
    const origCatch = window.Promise.prototype.catch;
    window.Promise.prototype.catch = function(onRejected) {
      return origCatch.call(this, function(err) {
        if (err && /ReferenceError|TypeError|SyntaxError/.test(String(err.name || ''))) {
          swallowedErrors.push(String(err.stack || err));
        }
        return typeof onRejected === 'function' ? onRejected(err) : undefined;
      });
    };
    window.localStorage.setItem('wb_token', 'fake-token');
    const taskRow = { record_id: 't1', _id: 't1', 任务名称: '【回放】评审方案', 状态: '待办', 优先级: 'P0', 计划日: today, 到期日: today, 开始时间: '14:00', 结束时间: '15:00', 事项类型: '主线工作', 负责人: '', 备注: '' };
    const subRow = { record_id: 's1', _id: 's1', 父任务ID: 't1', 子项名称: '准备原型', 状态: '已完成', 优先级: '' };
    const inboxRow = { record_id: 'i1', _id: 'i1', 内容: '整理FAQ', 类型: '想法', 状态: '待处理', 标签: '客服', 记录日期: today };
    const timeRow = { record_id: 'tm1', _id: 'tm1', 任务ID: 't1', 日期: today, 事项: '评审方案', 开始时间: '10:00', 结束时间: '11:00', 时长: 60, 分类: '主线工作', 备注: '' };

    window.fetch = function(url, opts) {
      opts = opts || {};
      fetched.push({ url: String(url), method: opts.method || 'GET', body: opts.body || '' });
      let body = { ok: true };
      if (url.includes('/v1/stats')) body = { task: 1, subtask: 1, time: 1, inbox: 1, review: 0, week: 0, milestone: 0 };
      else if (url.includes('/v1/task?')) body = { items: [taskRow], total: 1 };
      else if (url.includes('/v1/subtask?')) body = { items: [subRow], total: 1 };
      else if (url.includes('/v1/time?')) body = { items: [timeRow], total: 1 };
      else if (url.includes('/v1/inbox?')) body = { items: [inboxRow], total: 1 };
      else if (url.includes('/v1/review?')) body = { items: [], total: 0 };
      else if (url.includes('/v1/week?')) body = { items: [], total: 0 };
      else if (url.includes('/v1/milestone?')) body = { items: [], total: 0 };
      else if (url.includes('/v1/kickoff')) body = { 最关键3件: [{ record_id: 't1', 任务: '【回放】评审方案' }], 总表: { 未完成: 1, 逾期未完成: 0 } };
      else if (url.includes('/v1/review')) body = { 一句话: '今日计划 1 项', 对账: [{ record_id: 't1', 任务: '【回放】评审方案', 状态: '待办', 已完成: false, 投入分钟: 60 }] };
      else if (url.includes('/v1/health')) body = { schema_version: 2, healthy: true, task_total: 1, null_status_tasks: 0, time_link_rate: 100, time_linked: 1, time_total: 1, duplicate_task_groups: 0 };
      else if (url.includes('/settings')) body = { categories: ['主线工作', '沟通协作'] };
      else if (url.includes('/agent/history')) body = { session_id: 'web-main', items: [
        { role: 'me', text: '记个任务' },
        { role: 'ai', text: '已记下 1 条。', meta: { undoable: true, audit_ids: [42] } }
      ] };
      else if (url.includes('/prompts/lint')) body = { ok: true, issues: [] };
      else if (url.includes('/prompts')) body = { system: { content: '管家系统提示词' } };
      else if (url.includes('/skills')) body = [{ id: 'sk1', name: 'intent-router', description: '路由', status: 'active', content: '# ok' }];
      else if (url.includes('/ai/config')) body = { base_url: 'https://api.deepseek.com', model: 'deepseek-chat', context_max: 300000, api_key_set: true, api_key_masked: 'sk-12…34' };
      else if (url.includes('/wechat/status')) body = { bound: false, enabled: false };
      else if (url.includes('/proactive/jobs')) body = [];
      else if (url.includes('/keys')) body = [];
      else if (url.includes('/v1/audit')) body = [];
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
    };
  }
});

setTimeout(() => {
  const d = dom.window.document;
  const checks = [];
  checks.push(['登录框不阻塞(已有token)', !d.getElementById('wbLogin')]);
  checks.push(['默认首页为今日确定性盘面(#view-today.active)', !!d.querySelector('#view-today.active')]);
  checks.push(['仅一个 active 视图', d.querySelectorAll('.view.active').length === 1]);
  checks.push(['侧栏导航严格收敛为 6 项', d.querySelectorAll('#sideNav [data-view]').length === 6]);
  checks.push(['移动端导航严格收敛为 6 项', d.querySelectorAll('#mobNav [data-view]').length === 6]);
  checks.push(['顶部一句话录入框存在', !!d.getElementById('quickInput') && !!d.getElementById('quickSendBtn')]);
  checks.push(['全局搜索框存在', !!d.getElementById('globalSearch')]);
  checks.push(['今日 TOP3 渲染出任务', d.getElementById('todayTop3').textContent.includes('【回放】评审方案')]);
  checks.push(['今日时间轴渲染出记录', d.getElementById('todayTimeline').textContent.includes('评审方案')]);

  // 1 击完成任务（乐观更新 + PATCH）
  const chkBtn = d.querySelector('#todayPlanList [data-toggle-task="t1"]');
  if (chkBtn) chkBtn.click();
  checks.push(['任务 1 击完成触发 PATCH /v1/task/t1', fetched.some(f => f.method === 'PATCH' && f.url.includes('/v1/task/t1') && f.body.includes('已完成'))]);

  // 展开子项并反勾已完成子项 → 待办
  const expBtn = d.querySelector('#todayPlanList [data-expand-sub="t1"]');
  if (expBtn) expBtn.click();
  const subChk = d.querySelector('[data-toggle-sub="s1"]');
  if (subChk) subChk.click();
  checks.push(['已完成子项可反勾为待办(PATCH /v1/subtask/s1)', fetched.some(f => f.method === 'PATCH' && f.url.includes('/v1/subtask/s1') && f.body.includes('待办'))]);

  // 切到收集箱并点击「转为任务」
  d.querySelector('#sideNav [data-view="inbox"]').click();
  const convBtn = d.querySelector('#inboxList [data-convert-inbox="i1"]');
  if (convBtn) convBtn.click();
  checks.push(['收集箱「转为任务」按钮可达并调 /convert', fetched.some(f => f.method === 'POST' && f.url.includes('/v1/inbox/i1/convert'))]);

  // 切到日历并切换周甘特
  d.querySelector('#sideNav [data-view="calendar"]').click();
  d.querySelector('#calModeSwitch [data-cal-mode="week"]').click();
  checks.push(['日历周甘特切换正常且任务条可点击', d.getElementById('calWrap').style.display === 'none' && d.getElementById('calWeekView').style.display === '' && !!d.querySelector('#calWeekView [data-edit-task="t1"]')]);

  // 切到对话页检查服务端恢复的撤销按钮
  d.getElementById('btnOpenAgent').click();
  checks.push(['刷新后对话页从服务端恢复撤销按钮', d.getElementById('agentMsgs').textContent.includes('撤销此次变更')]);

  // 静态护栏
  checks.push(['二维码 CSS 保护规则存在且无全局 svg 污染', html.includes('#wxQrSvg svg') && !/(^|[\n}])\s*svg\s*\{[^}]*width\s*:/.test(html)]);
  checks.push(['无原生 window.confirm', !html.includes('window.confirm')]);
  checks.push(['无 JS 运行时错误', errors.length === 0]);
  checks.push(['无被吞没的运行时异常', swallowedErrors.length === 0]);

  let pass = 0;
  console.log('\n=== 潮汐 v2 H5 回放验证 ===');
  for (const [name, ok] of checks) {
    console.log((ok ? 'PASS' : 'FAIL') + '  ' + name);
    if (ok) pass++;
  }
  if (errors.length) console.log('\n错误:', errors.slice(0, 5));
  if (swallowedErrors.length) console.log('\n被吞没异常:', swallowedErrors.slice(0, 5));
  console.log(`\n结果: ${pass}/${checks.length}`);
  process.exit(pass === checks.length ? 0 : 1);
}, 1200);
