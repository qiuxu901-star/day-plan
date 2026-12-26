#!/usr/bin/env node
/* 潮汐 v2 提示词与技能冲突 Lint 工具
 * 检查范围：
 * 1. lib/prompts_v2.js 中的默认提示词与技能
 * 2. 若指定 --db <path>，同时检查数据库中的实际 prompts 与 active skills
 * 用法：node scripts/lint_prompts.js [--db data/workboard.db]
 */
'use strict';
const {
  DEFAULT_SYSTEM_PROMPT,
  DEFAULT_INTENT_ROUTER_SKILL,
  DEFAULT_KEYWORD_MATCH_SKILL,
  lintPromptsAndSkills
} = require('../lib/prompts_v2');

let exitCode = 0;

function check(label, payload) {
  const res = lintPromptsAndSkills(payload);
  if (res.ok) {
    console.log(`PASS  ${label} (0 conflicts)`);
  } else {
    exitCode = 1;
    console.error(`FAIL  ${label} (${res.issues.length} conflicts):`);
    res.issues.forEach(i => console.error(`  - [${i.level}] ${i.source} (${i.rule}): ${i.message}`));
  }
}

check('default prompts_v2', {
  system: DEFAULT_SYSTEM_PROMPT,
  skills: [
    { name: 'intent-router', status: 'active', content: DEFAULT_INTENT_ROUTER_SKILL },
    { name: 'keyword-task-match', status: 'active', content: DEFAULT_KEYWORD_MATCH_SKILL }
  ]
});

const dbArgIdx = process.argv.indexOf('--db');
if (dbArgIdx >= 0 && process.argv[dbArgIdx + 1]) {
  const { DatabaseSync } = require('node:sqlite');
  const dbPath = process.argv[dbArgIdx + 1];
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const sysRow = db.prepare("SELECT content FROM prompts WHERE key='system'").get();
  const skills = db.prepare("SELECT name, status, content FROM skills WHERE status='active'").all();
  check(`database(${dbPath})`, {
    system: sysRow ? sysRow.content : DEFAULT_SYSTEM_PROMPT,
    skills
  });
}

process.exit(exitCode);
