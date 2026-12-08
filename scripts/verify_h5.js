#!/usr/bin/env node
// 用 jsdom 回放 web/workboard.html，注入同构 API 响应，验证渲染、登录与关键交互。
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

const nodeMajor = parseInt(process.versions.node.split('.')[0], 10);
if (nodeMajor < 22) {
  console.error(`错误: verify_h5.js 需要 Node >= 22（当前 ${process.version}）。`);
  console.error('请使用 Node 22+ 运行，例如: /Users/qiuxu/.workbuddy/binaries/node/versions/22.23.4-6/bin/node scripts/verify_h5.js');
  process.exit(2);
}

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
  console.error('错误: 未找到 jsdom，请通过 NODE_PATH / JSDOM_PATH 指定或安装 jsdom。');
  process.exit(2);
}

const { JSDOM, VirtualConsole } = loadJsdom();

const HTML = path.join(__dirname, '..', 'web', 'workboard.html');
const errors = [];
const swallowedErrors = [];
const fetchedUrls = [];
const vc = new VirtualConsole();
vc.on('jsdomError', e => errors.push('jsdomError: ' + e.message));
vc.on('error', (...a) => errors.push('console.error: ' + a.join(' ')));

const html = fs.readFileSync(HTML, 'utf8');

const dom = new JSDOM(html, {
  runScripts: 'dangerously',
  pretendToBeVisual: true,
  url: 'http://localhost/workboard/',
  virtualConsole: vc,
  beforeParse(window) {
    // 捕获被 .catch(function(){}) 静默吞掉的 ReferenceError / TypeError / SyntaxError（防止假绿）
    const origCatch = window.Promise.prototype.catch;
    window.Promise.prototype.catch = function(onRejected) {
      return origCatch.call(this, function(err) {
        if (err && (err instanceof window.ReferenceError || err instanceof window.TypeError || err instanceof window.SyntaxError ||
            /ReferenceError|TypeError|SyntaxError/.test(String(err.name || err)))) {
          swallowedErrors.push(String(err.stack || err));
        }
        return typeof onRejected === 'function' ? onRejected(err) : undefined;
      });
    };

    const TOKEN = 'fake-token';
    window.localStorage.setItem('wb_token', TOKEN);
    const taskRow = {
      '任务名称': '【回放验证】测试任务', '状态': '待办', '优先级': 'P1',
      '计划日': '2026-12-08T00:00:00Z', '到期日': '2026-12-10T00:00:00Z',
      record_id: 'replay-001', _id: 'replay-001'
    };
    const meta = {
      task: { label: '任务表', properties: [
        {name:'任务名称',type:'text'}, {name:'状态',type:'select',config:{options:[
          {id:'a',text:'待办',style:18},{id:'b',text:'进行中',style:20},{id:'c',text:'已完成',style:26}]}},
        {name:'优先级',type:'select',config:{options:[
          {id:'d',text:'P0',style:14},{id:'e',text:'P1',style:2},{id:'f',text:'P2',style:16}]}},
        {name:'计划日',type:'date'}, {name:'到期日',type:'date'}
      ]},
      review:{label:'复盘表',properties:[]}, milestone:{label:'阶段表',properties:[]},
      time:{label:'时间表',properties:[]}, week:{label:'周计划表',properties:[]},
      log:{label:'留痕表',properties:[]}, inbox:{label:'收集箱',properties:[]},
      subtask:{label:'子任务表',properties:[
        {name:'子项名称',type:'text'},{name:'父任务ID',type:'text'},{name:'状态',type:'select'}
      ]}
    };
    window.fetch = function(url, opts) {
      opts = opts || {};
      fetchedUrls.push(String(url));
      let body = {};
      if (url.includes('/healthz')) body = {status:'ok', counts:{task:1}, ai_enabled:false};
      else if (url.includes('/v1/stats')) body = {task:1,review:0,milestone:0,time:0,week:0,log:0,inbox:0,subtask:0};
      else if (url.includes('/meta/tables')) body = meta;
      else if (url.includes('/v1/task?')) body = {items:[taskRow], total:1, page:1, size:200, has_more:false, next_page:null};
      else if (/\/v1\/\w+\?/.test(url)) body = {items:[], total:0, page:1, size:200, has_more:false, next_page:null};
      else if (url.includes('/api/keys')) body = (opts.method === 'POST') ? {id:'k_test',key:'wb_fake',scope:'read'} : [{id:'k_test',scope:'read',note:'测试',revoked:0,created_at:'2026-12-08'}];
      else if (url.includes('/api/skills')) body = [{id:'s_test',name:'test-skill',description:'_desc',content:'_content',updated_at:'2026-12-08'}];
      else if (url.includes('/api/ai/config')) body = {base_url:'https://api.deepseek.com',model:'deepseek-chat',context_max:300000,api_key_masked:'sk-8b0…acf3',api_key_set:true,source:'database'};
      else if (url.includes('/api/prompts')) body = {system:{content:'系统提示词',custom:true,updated_at:'2026-12-08T08:00:00Z'}};
      else if (url.includes('/api/agent/chat')) body = {ok:true,intent:'start',reply:'当前最重要的3件事',data:{top3:[{任务:'测试',优先级:'P1',分数:140}]},audit_ids:[],undoable:false};
      else body = {record_id:'new-1'};
      return Promise.resolve({ok:true, status:200, json:()=>Promise.resolve(body)});
    };
    window.alert = () => {};
    window.scrollTo = () => {};
  }
});

setTimeout(() => {
  const d = dom.window.document;
  const checks = [];
  checks.push(['登录框不阻塞(已有token)', !d.getElementById('wbLogin')]);
  checks.push(['鉴权探活走 /v1/stats', fetchedUrls.some(u => u.includes('/v1/stats'))]);
  checks.push(['subtask 表正常拉取(不错路由到 log)', fetchedUrls.filter(u => u.includes('/v1/subtask?')).length === 1 && fetchedUrls.filter(u => u.includes('/v1/log?')).length === 1]);
  checks.push(['页面标题存在', /工作计划台|今天，慢慢来|潮起时/.test(d.body.textContent)]);
  checks.push(['侧边栏/导航渲染', !!d.querySelector('[data-view], .nav, .side, nav') || d.body.textContent.length > 500]);
  const bodyLen = d.body.textContent.replace(/\s+/g,'').length;
  checks.push(['DOM有实际内容('+bodyLen+'字)', bodyLen > 200]);
  checks.push(['无JS运行时错误', errors.length === 0]);
  checks.push(['无被吞没的运行时异常(db is not defined等)', swallowedErrors.length === 0]);
  checks.push(['日历 #calWrap 节点存在', !!d.getElementById('calWrap')]);
  // 切换日历周视图检查月视图隐藏且标题到周日
  const wkBtn = d.querySelector('#calModeSwitch [data-cal-mode="week"]');
  if (wkBtn) wkBtn.click();
  checks.push(['日历周视图隐藏月视图且显示周视图', !!d.getElementById('calWrap') && d.getElementById('calWrap').style.display === 'none' && d.getElementById('calWeekView').style.display === '']);
  checks.push(['APP Key 页面存在', !!d.getElementById('view-keys')]);
  checks.push(['AI生成Key页面已回退', !d.getElementById('view-aikey')]);
  checks.push(['技能管理页面存在', !!d.getElementById('view-skills')]);
  checks.push(['模型配置页面存在', !!d.getElementById('view-aiconfig')]);
  checks.push(['模型配置导航2处', d.querySelectorAll('[data-view="aiconfig"]').length===2]);
  checks.push(['模型配置字段齐全', !!d.getElementById('aiBaseUrl') && !!d.getElementById('aiModel') && !!d.getElementById('aiKey') && !!d.getElementById('aiCtxMax')]);
  checks.push(['Agent管理独立页存在', !!d.getElementById('view-agentadmin')]);
  checks.push(['Agent管理导航2处', d.querySelectorAll('[data-view="agentadmin"]').length===2]);
  checks.push(['提示词编辑器存在', !!d.getElementById('pmText') && !!d.getElementById('pmSave')]);
  checks.push(['技能库与验收区存在', !!d.getElementById('kitSkillList') && !!d.getElementById('kitTests')]);
  checks.push(['Agent对话区存在', !!d.getElementById('agentDock')]);
  checks.push(['鲸鱼SVG存在', !!d.querySelector('.wb-whale')]);
  checks.push(['快捷指令4个', d.querySelectorAll('#agentQuick button').length===4]);
  checks.push(['对话输入框存在', !!d.getElementById('agentInput')]);
  checks.push(['Agent为默认active页', !!d.querySelector('#view-agent.active')]);
  checks.push(['无ID选择器劫持视图', !/\.view#view-[a-z]+\s*\{[^}]*display\s*:/.test(html)]);
  checks.push(['仅一个active视图', d.querySelectorAll('.view.active').length===1]);
  checks.push(['新导航按钮存在', d.querySelectorAll('[data-view="keys"]').length>=2]);

  let pass = 0;
  console.log('\n=== H5 回放验证 ===');
  for (const [name, ok] of checks) {
    console.log((ok?'PASS':'FAIL') + '  ' + name);
    if (ok) pass++;
  }
  if (errors.length) console.log('\n错误:', errors.slice(0,5));
  if (swallowedErrors.length) console.log('\n被吞没异常:', swallowedErrors.slice(0,5));
  console.log('\n结果: ' + pass + '/' + checks.length);
  process.exit(pass === checks.length ? 0 : 1);
}, 1500);
