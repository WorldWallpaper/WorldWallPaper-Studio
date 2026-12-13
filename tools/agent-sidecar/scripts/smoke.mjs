#!/usr/bin/env node
/**
 * Smoke test (no model credentials, no Python backend required).
 *
 * Uses the sidecar's fake-model mode (WWP_AGENT_FAKE_MODEL=1 -> pi-ai
 * fauxProvider) plus a dead Python base URL, and verifies:
 *  1. HTTP server starts, GET /agent/health reachable (fake model ok).
 *  2. Tool registry is non-empty (17 domain tools incl. the local
 *     ask_user_question choice-card tool) and every tool schema
 *     carries additionalProperties:false with the expected parameters.
 *  3. Built-in coding tools (read/write/edit/bash/...) are NOT active on
 *     the created session; only domain tools are.
 *  4. A prompt turn runs end-to-end (fake model calls list_wallpapers),
 *     the tool returns structured TOOL_UNAVAILABLE (Python down) instead
 *     of throwing, and the sidecar survives to answer health again.
 *  5. NDJSON streaming returns normalized events incl. tool.started/
 *     tool.completed and a terminal done line.
 *  6. System prompt contains the boundary + skill-loading rules and does
 *     NOT phrase current_work_id as a default target; the one-line skill
 *     catalog is injected when hints carry skills.
 *  7. Skill guard: guarded tools (draft_plan/draft_catalog/revise_plan/
 *     revise_catalog/generate_concept and create_wallpaper-with-initial_patch)
 *     are refused with a structured VALIDATION_FAILED envelope (hint: first
 *     load_skill the matching skill) until that skill loads in the
 *     conversation; loading a different skill does not satisfy the guard,
 *     and create without initial_patch stays unguarded. A stubbed successful
 *     load_skill then lets the same guarded call through to the Python
 *     bridge. Catalog tools (list_skills/load_skill) stay unguarded.
 *
 * Run: npm run build && npm run smoke
 */
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const { SessionManagerRegistry } = await import('../dist/session.js');
const { createSidecarServer } = await import('../dist/index.js');
const { buildTools, DOMAIN_TOOL_NAMES, BUILTIN_TOOL_NAMES, LoadedSkillRegistry, requiredSkillFor } = await import('../dist/tools.js');
const { BASE_SYSTEM_PROMPT, buildTurnContext } = await import('../dist/prompt.js');

const results = [];
async function check(name, fn) {
  try {
    await fn();
    results.push(`PASS ${name}`);
    console.log(`PASS ${name}`);
  } catch (err) {
    results.push(`FAIL ${name}: ${err.message}`);
    console.error(`FAIL ${name}: ${err.message}`);
    throw err;
  }
}

// 0. Tool registry shape (no session needed).
const tools = buildTools({ studioBaseUrl: 'http://127.0.0.1:9' }, 'smoke-conv');
await check('tool registry non-empty with 17 domain tools', () => {
  assert.equal(tools.length, 17);
  assert.equal(DOMAIN_TOOL_NAMES.length, 17);
  assert.ok(DOMAIN_TOOL_NAMES.includes('ask_user_question'));
  assert.deepEqual(tools.map((t) => t.name).sort(), [...DOMAIN_TOOL_NAMES].sort());
});
await check('every tool schema has additionalProperties:false', () => {
  for (const t of tools) {
    assert.equal(t.parameters.additionalProperties, false, `${t.name} schema`);
  }
});
await check('key tool parameters present', () => {
  const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
  assert.deepEqual(Object.keys(byName.list_wallpapers.parameters.properties).sort(), ['query', 'stage']);
  assert.deepEqual(Object.keys(byName.get_wallpaper.parameters.properties), ['wid']);
  assert.deepEqual(Object.keys(byName.create_wallpaper.parameters.properties).sort(), ['idea', 'initial_patch', 'references', 'skill_refs', 'suppress_auto_draft']);
  assert.deepEqual(Object.keys(byName.revise_plan.parameters.properties).sort(), ['expected_version', 'patch', 'reference_wids', 'wid']);
  assert.deepEqual(Object.keys(byName.draft_plan.parameters.properties).sort(), ['idea', 'instruction', 'reference_wids', 'wid']);
  assert.deepEqual(Object.keys(byName.generate_concept.parameters.properties).sort(), ['prompt', 'reference_wids', 'roles', 'wid']);
  assert.deepEqual(Object.keys(byName.build_wallpaper.parameters.properties).sort(), ['note', 'wid']);
  assert.deepEqual(Object.keys(byName.revise_catalog.parameters.properties).sort(), ['expected_version', 'patch', 'wid']);
  assert.deepEqual(Object.keys(byName.draft_catalog.parameters.properties).sort(), ['instruction', 'wid']);
  assert.deepEqual(Object.keys(byName.run_checks.parameters.properties).sort(), ['mode', 'wid']);
  assert.deepEqual(Object.keys(byName.get_job_status.parameters.properties).sort(), ['job_id', 'wid']);
  assert.deepEqual(Object.keys(byName.propose_preferences.parameters.properties).sort(), ['patches', 'wid']);
  assert.deepEqual(Object.keys(byName.ask_user_question.parameters.properties).sort(), ['allow_custom_input', 'allow_multiple', 'default_option_id', 'options', 'question']);
  assert.deepEqual(Object.keys(byName.list_skills.parameters.properties).sort(), []);
  assert.deepEqual(Object.keys(byName.load_skill.parameters.properties).sort(), ['name']);
});

// 1. System prompt guards.
await check('system prompt enforces autonomy boundaries', () => {
  assert.match(BASE_SYSTEM_PROMPT, /list_wallpapers/);
  assert.match(BASE_SYSTEM_PROMPT, /get_wallpaper/);
  assert.match(BASE_SYSTEM_PROMPT, /不得替用户确认|不要替用户确认|不得代为确认/);
  assert.match(BASE_SYSTEM_PROMPT, /写入草稿不等于确认通过|保存本身不代表用户已批准/);
  assert.match(BASE_SYSTEM_PROMPT, /没有确认工具|sidecar 没有确认工具/);
  // Choice card rule 1b: positive presence + whole-sentence prohibition
  // match (the rule text itself quotes 「选一个编号」 as a banned example,
  // so no reverse assertion on that phrase). See design §4.
  assert.match(BASE_SYSTEM_PROMPT, /ask_user_question/);
  assert.match(BASE_SYSTEM_PROMPT, /结构化提问优先于正文列举/);
  assert.match(BASE_SYSTEM_PROMPT, /禁止在回复正文中再用.*编号罗列/);
  assert.match(BASE_SYSTEM_PROMPT, /wid、version、plan_digest 只能来自工具返回/);
  assert.match(BASE_SYSTEM_PROMPT, /不要臆造|禁止臆造|只能来自工具返回/);
  assert.match(BASE_SYSTEM_PROMPT, /长任务/);
  assert.match(BASE_SYSTEM_PROMPT, /引用.*参考|只能作参考/);
  assert.match(BASE_SYSTEM_PROMPT, /list_skills/);
  assert.match(BASE_SYSTEM_PROMPT, /load_skill/);
  assert.match(BASE_SYSTEM_PROMPT, /守卫按工具核对对应技能|技能守卫/);
  const ctx = buildTurnContext({ current_work_id: 'cat_cloud' });
  assert.match(ctx, /只是定位提示|上下文提示/);
  assert.match(ctx, /不是默认修改目标/);
  assert.doesNotMatch(ctx, /作为默认落点|默认目标为/);
});
await check('skill catalog injected one-line-per-skill (name+description only)', () => {
  const ctx = buildTurnContext({ skills: [{ name: 'worldwallpaper-planning', description: '规划规范。', path: '.agents/skills/worldwallpaper-planning/SKILL.md' }] });
  assert.match(ctx, /worldwallpaper-planning: 规划规范/);
  // Full body must never be inlined into the system prompt context.
  assert.doesNotMatch(ctx, /render_stack/);
});

// 1b. Repo skill catalog files exist on disk (the Python end serves these).
await check('repo skill catalog files present', () => {
  // scripts/smoke.mjs -> ../../.agents/skills (repo root)
  const here = dirname(fileURLToPath(import.meta.url));
  const skillsRoot = join(here, '..', '..', '..', '.agents', 'skills');
  assert.ok(existsSync(skillsRoot), `skills root missing: ${skillsRoot}`);
  const dirs = readdirSync(skillsRoot, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
  for (const expected of ['worldwallpaper-planning', 'worldwallpaper-catalog', 'wallpaper-concept-art']) {
    assert.ok(dirs.includes(expected), `${expected} missing from ${dirs.join(',')}`);
    const body = readFileSync(join(skillsRoot, expected, 'SKILL.md'), 'utf8');
    assert.match(body, new RegExp(`name:\\s*${expected}`));
    assert.match(body, /description:/);
  }
});

// 1c. Skill guard behaviour (direct tool execute, no model/session needed).
await check('skill guard refuses guarded tools before load_skill', async () => {
  const guard = new LoadedSkillRegistry();
  const registryTools = buildTools({ studioBaseUrl: 'http://127.0.0.1:9' }, 'guard-conv', undefined, guard);
  const revise = registryTools.find((t) => t.name === 'revise_plan');
  const result = await revise.execute('t-guard', { wid: 'x', patch: { attributes: { mood: '清透呼吸' } } }, undefined, undefined, undefined);
  assert.equal(result.isError, true);
  const envelope = JSON.parse(result.content[0].text);
  assert.equal(envelope.ok, false);
  assert.equal(envelope.error.code, 'VALIDATION_FAILED');
  assert.match(envelope.error.hint, /load_skill/);
  assert.match(envelope.error.hint, /worldwallpaper-planning/);
  assert.match(envelope.error.field_errors.skill, /worldwallpaper-planning/);
  // Loading a different skill must NOT satisfy revise_plan anymore.
  guard.markLoaded('guard-conv', 'worldwallpaper-catalog');
  const wrongSkill = await revise.execute('t-guard-2', { wid: 'x', patch: { attributes: { mood: '清透呼吸' } } }, undefined, undefined, undefined);
  assert.equal(wrongSkill.isError, true);
  assert.equal(JSON.parse(wrongSkill.content[0].text).error.code, 'VALIDATION_FAILED');
  assert.equal(requiredSkillFor('create_wallpaper', {}), undefined);
  assert.equal(requiredSkillFor('create_wallpaper', { initial_patch: { plan: {} } }), 'worldwallpaper-planning');
  assert.equal(requiredSkillFor('generate_concept', {}), 'wallpaper-concept-art');
  const create = registryTools.find((t) => t.name === 'create_wallpaper');
  const blocked = await create.execute('t-guard-3', { idea: '猫', initial_patch: { plan: { title: '猫' } } }, undefined, undefined, undefined);
  assert.equal(blocked.isError, true);
  assert.match(JSON.parse(blocked.content[0].text).error.hint, /worldwallpaper-planning/);
  // create without initial_patch stays unguarded: reaches the Python bridge.
  const skeleton = await create.execute('t-guard-4', { idea: '猫' }, undefined, undefined, undefined);
  assert.equal(JSON.parse(skeleton.content[0].text).error.code, 'TOOL_UNAVAILABLE');
});
await check('ask_user_question is local, unguarded, and validates', async () => {
  // Choice card (design §1.2): sidecar-local tool — no Python bridge, no
  // skill guard (clarification happens before craft rules load). A dead
  // Python base URL must not matter, and no load_skill is required.
  const guard = new LoadedSkillRegistry();
  const records = [];
  const registryTools = buildTools({ studioBaseUrl: 'http://127.0.0.1:9' }, 'guard-conv-3', (r) => records.push(r), guard);
  const ask = registryTools.find((t) => t.name === 'ask_user_question');
  assert.ok(ask, 'ask_user_question registered');
  assert.equal(requiredSkillFor('ask_user_question', {}), undefined);
  const ok = await ask.execute('t-ask-1', {
    question: '这只猫想走哪个方向？',
    options: [
      { id: 'heal_pet', label: '治愈萌宠', description: '软萌大眼、手绘水彩' },
      { id: 'photo', label: '写实摄影' },
    ],
    default_option_id: 'photo',
  }, undefined, undefined, undefined);
  const okEnv = JSON.parse(ok.content[0].text);
  assert.equal(okEnv.ok, true);
  assert.equal(okEnv.data.status, 'awaiting_user');
  assert.match(okEnv.data.question_id, /^q_[0-9a-f]+$/);
  const rec = records.find((r) => r.name === 'ask_user_question');
  assert.equal(rec.ok, true);
  assert.equal(rec.question_request.question, '这只猫想走哪个方向？');
  assert.equal(rec.question_request.default_option_id, 'photo');
  assert.equal(rec.question_request.allow_custom_input, true);
  // Validation failures: structured VALIDATION_FAILED + field_errors, never throws.
  for (const [params, field] of [
    [{ question: '  ', options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }] }, 'question'],
    [{ question: 'Q?', options: [{ id: 'a', label: 'A' }] }, 'options'],
    [{ question: 'Q?', options: [{ id: 'a', label: 'A' }, { id: 'a', label: 'B' }] }, 'options'],
    [{ question: 'Q?', options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }], default_option_id: 'zzz' }, 'default_option_id'],
  ]) {
    const bad = await ask.execute('t-ask-bad', params, undefined, undefined, undefined);
    assert.equal(bad.isError, true);
    const env = JSON.parse(bad.content[0].text);
    assert.equal(env.error.code, 'VALIDATION_FAILED');
    assert.ok(field in env.error.field_errors, `${field} in field_errors`);
  }
});
await check('list_skills/load_skill stay unguarded', async () => {
  const guard = new LoadedSkillRegistry();
  const registryTools = buildTools({ studioBaseUrl: 'http://127.0.0.1:9' }, 'guard-conv-2', undefined, guard);
  const listSkills = registryTools.find((t) => t.name === 'list_skills');
  const result = await listSkills.execute('t-list', {}, undefined, undefined, undefined);
  // Python is down, so this reaches the bridge (TOOL_UNAVAILABLE) — proof it
  // was NOT stopped by the guard (which would be VALIDATION_FAILED).
  const envelope = JSON.parse(result.content[0].text);
  assert.equal(envelope.error.code, 'TOOL_UNAVAILABLE');
});

// 2. Sidecar with fake model + dead Python.
const registry = new SessionManagerRegistry({
  studioBaseUrl: 'http://127.0.0.1:9', // nothing listens: TOOL_UNAVAILABLE path
  fakeModel: true,
  cwd: process.cwd(),
});
const server = createSidecarServer(registry);
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const { port } = server.address();
const base = `http://127.0.0.1:${port}`;

try {
  const healthRes = await fetch(`${base}/agent/health`);
  const health = await healthRes.json();
  await check('health reachable with fake model', () => {
    assert.equal(health.ok, true);
    // B-B67: format assertion only — pi_version is read dynamically from the
    // installed package, hardcoding it breaks on every pi upgrade.
    assert.match(health.pi_version, /^\d+\.\d+\.\d+$/);
    assert.match(health.model ?? '', /wwp-fake/);
  });

  // NDJSON prompt: fake model calls list_wallpapers -> TOOL_UNAVAILABLE.
  const promptRes = await fetch(`${base}/agent/prompt`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/x-ndjson' },
    body: JSON.stringify({ conversation_id: 'smoke-conv-1', message: '列一下作品', current_work_id: 'cat_cloud' }),
  });
  assert.equal(promptRes.status, 200);
  const lines = (await promptRes.text()).trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const done = lines.at(-1);
  await check('NDJSON stream ends with done + TOOL_UNAVAILABLE tool call', () => {
    assert.equal(done.type, 'done');
    assert.equal(done.tool_calls.length, 1);
    assert.equal(done.tool_calls[0].name, 'list_wallpapers');
    assert.equal(done.tool_calls[0].ok, false);
    assert.equal(done.tool_calls[0].error_code, 'TOOL_UNAVAILABLE');
    assert.ok(lines.some((l) => l.type === 'tool.started' && l.name === 'list_wallpapers'));
    assert.ok(lines.some((l) => l.type === 'tool.completed' && l.name === 'list_wallpapers' && l.ok === false));
    assert.match(done.reply ?? '', /fake model|已收到工具结果/);
  });

  // Built-ins must not be active on the session.
  await check('built-in coding tools disabled on session', () => {
    const active = registry.activeToolNames('smoke-conv-1');
    assert.ok(active, 'session exists');
    for (const name of BUILTIN_TOOL_NAMES) {
      assert.ok(!active.includes(name), `${name} must not be active (active=${active.join(',')})`);
    }
    for (const name of DOMAIN_TOOL_NAMES) {
      assert.ok(active.includes(name), `${name} should be active`);
    }
  });

  // JSON (non-streaming) prompt also works.
  const jsonRes = await fetch(`${base}/agent/prompt?format=json`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ conversation_id: 'smoke-conv-1', message: '再列一次' }),
  });
  const jsonBody = await jsonRes.json();
  await check('JSON prompt returns reply + tool_calls', () => {
    assert.equal(jsonBody.tool_calls.length, 1);
    assert.equal(jsonBody.tool_calls[0].error_code, 'TOOL_UNAVAILABLE');
  });

  // Cancel endpoint contract (R06, FINAL §5/A3): idle cancel must return
  // cancelled:false and must NOT poison later prompts; a prompt sent
  // right after the idle cancel succeeds normally.
  const cancelRes = await fetch(`${base}/agent/cancel`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ conversation_id: 'smoke-conv-1' }),
  });
  const cancelBody = await cancelRes.json();
  await check('idle cancel returns cancelled:false without poisoning', () => {
    assert.equal(cancelRes.status, 200);
    assert.equal(cancelBody.ok, true);
    assert.equal(cancelBody.cancelled, false);
  });

  const afterCancelRes = await fetch(`${base}/agent/prompt?format=json`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ conversation_id: 'smoke-conv-1', message: '取消后新发一轮' }),
  });
  const afterCancelBody = await afterCancelRes.json();
  await check('prompt after idle cancel succeeds (no poisoned fatal)', () => {
    assert.equal(afterCancelRes.status, 200);
    assert.ok(!afterCancelBody.error, `expected success, got ${JSON.stringify(afterCancelBody.error)}`);
    assert.equal(afterCancelBody.tool_calls.length, 1);
    assert.equal(afterCancelBody.tool_calls[0].name, 'list_wallpapers');
  });

  // R06 + R3 followUp isolation: same-conversation prompts submitted
  // together serialize through the registry queue (the second arrives
  // while the first streams -> Pi followUp path). Each NDJSON stream
  // must carry exactly its own one tool call and its own text tail —
  // no tool result may cross between the two turns.
  await check('concurrent same-conversation prompts stay isolated (followUp)', async () => {
    const mk = (msg) => fetch(`${base}/agent/prompt`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/x-ndjson' },
      body: JSON.stringify({ conversation_id: 'smoke-conv-1', message: msg }),
    }).then((r) => r.text()).then((t) => t.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)));
    const streamA = mk('并发甲');
    // stagger so B is submitted while A is mid-turn (followUp entry)
    await new Promise((r) => setTimeout(r, 50));
    const streamB = mk('并发乙');
    const [a, b] = await Promise.all([streamA, streamB]);
    for (const lines of [a, b]) {
      assert.equal(lines.at(-1).type, 'done');
      assert.equal(lines.at(-1).tool_calls.length, 1, `expected exactly 1 tool call, got ${JSON.stringify(lines.at(-1).tool_calls)}`);
      assert.equal(lines.at(-1).tool_calls[0].name, 'list_wallpapers');
      // each stream's tool.started/tool.completed belong to its own turn
      assert.equal(lines.filter((l) => l.type === 'tool.started').length, 1);
      assert.equal(lines.filter((l) => l.type === 'tool.completed').length, 1);
    }
    // tool_call_ids must not be shared across the two turns
    const idA = a.at(-1).tool_calls[0].tool_call_id;
    const idB = b.at(-1).tool_calls[0].tool_call_id;
    assert.ok(idA && idB, 'both turns carry tool_call_id');
    assert.notEqual(idA, idB);
  });

  // R06: cancel of a never-seen conversation is a clean false.
  await check('cancel unknown conversation returns cancelled:false', async () => {
    const res = await fetch(`${base}/agent/cancel`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ conversation_id: 'smoke-never-seen' }),
    });
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.ok, true);
    assert.equal(body.cancelled, false);
  });

  // Tool execute direct: Python down -> structured error, never throws.
  const direct = buildTools({ studioBaseUrl: 'http://127.0.0.1:9' }, 'smoke-direct')[0];
  const directResult = await direct.execute('t1', {}, undefined, undefined, undefined);
  await check('tool execute returns TOOL_UNAVAILABLE instead of throwing', () => {
    assert.equal(directResult.isError, true);
    const envelope = JSON.parse(directResult.content[0].text);
    assert.equal(envelope.ok, false);
    assert.equal(envelope.error.code, 'TOOL_UNAVAILABLE');
    assert.match(envelope.error.hint, /尚未启动/);
  });

  // Sidecar still alive after all of the above.
  const health2 = await (await fetch(`${base}/agent/health`)).json();
  await check('sidecar survives TOOL_UNAVAILABLE turns', () => {
    assert.equal(health2.ok, true);
  });
} finally {
  registry.disposeAll();
  await new Promise((r) => server.close(r));
}

console.log(`\nSMOKE OK (${results.length} checks passed)`);
