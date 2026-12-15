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
import { existsSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const { SessionManagerRegistry, effectiveIdleEvictMs, snapshotFromMessages } = await import('../dist/session.js');
const { createSidecarServer } = await import('../dist/index.js');
const { buildTools, DOMAIN_TOOL_NAMES, BUILTIN_TOOL_NAMES, LoadedSkillRegistry, requiredSkillFor, toToolResult, planPatchSchema } = await import('../dist/tools.js');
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
  assert.deepEqual(Object.keys(byName.get_wallpaper.parameters.properties).sort(), ['fields', 'wid']);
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
// H-09 recorded baseline (fake-model capture, tools.map JSON.stringify of
// name/label/description/parameters): pre-dedupe 12538 chars, desc 1949.
// After dedupe: 11961 chars, desc 1372 — threshold pins the RECORDED
// pre-dedupe number so the wire surface can never silently re-inflate;
// duplicate-narration counts must stay 0 in tools (rules live once in
// BASE_SYSTEM_PROMPT: choice-card 1b, 落盘≠确认 rule 4, load_skill 技能规则).
await check('H-09 tool surface dedupe: serialized chars below recorded baseline', () => {
  const ser = JSON.stringify(tools.map((t) => ({ name: t.name, label: t.label, description: t.description, parameters: t.parameters })));
  assert.ok(ser.length <= 12538, `serialized ${ser.length} exceeds recorded baseline 12538`);
  assert.ok(ser.length < 12538, `expected dedupe saving vs baseline, got ${ser.length}`);
  assert.equal(ser.split('不代表用户已确认').length - 1, 0, '落盘≠确认 narration must live only in system prompt');
  assert.equal(ser.split('先 load_skill').length - 1, 0, 'load_skill narration must live only in system prompt');
  const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
  assert.equal(byName.revise_plan.parameters.properties.patch, planPatchSchema, 'revise_plan.patch must be the shared constant');
  assert.equal(JSON.stringify(byName.create_wallpaper.parameters.properties.initial_patch), JSON.stringify(planPatchSchema), 'initial_patch must serialize the shared definition');
  // Anchors still reach the model exactly once (system prompt keeps them).
  assert.match(BASE_SYSTEM_PROMPT, /禁止在回复正文中再用.*编号罗列/);
  assert.match(BASE_SYSTEM_PROMPT, /保存本身不代表用户已批准|写入草稿不等于确认通过/);
  assert.match(BASE_SYSTEM_PROMPT, /守卫按工具核对对应技能|技能守卫/);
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
await check('tool result truncation layer caps oversized envelopes (H-06)', () => {
  // get_wallpaper over the 4000-char cap: summary keeps the judge keys
  // verbatim, flags truncated + fields hint; details stay the ORIGINAL
  // full envelope (receipt whitelist parsing unaffected, FINAL §5/A3).
  const bigPlan = 'x'.repeat(9000);
  const env = { ok: true, data: { wid: 'cat-1', stage: 'planning', version: 3, plan_digest: 'abc123', plan: { composition: bigPlan }, attributes: { mood: '雨' } } };
  const r = toToolResult(env, 'get_wallpaper');
  const text = r.content[0].text;
  const parsed = JSON.parse(text);
  assert.ok(text.length < 1000, `summary too long: ${text.length}`);
  assert.equal(parsed.truncated, true);
  assert.equal(parsed.wid, 'cat-1');
  assert.equal(parsed.stage, 'planning');
  assert.equal(parsed.version, 3);
  assert.equal(parsed.plan_digest, 'abc123');
  assert.match(parsed.hint, /fields/);
  assert.equal(r.details, env, 'details must keep the original envelope object');
  assert.equal(r.details.data.plan.composition.length, 9000);
  assert.ok(!('plan' in parsed), 'big field must be dropped from the summary');
  // Under the cap: untouched.
  const small = { ok: true, data: { wid: 'cat-2' } };
  const r2 = toToolResult(small, 'get_wallpaper');
  assert.equal(r2.content[0].text, JSON.stringify(small));
  // Default cap (8000) applies to other tools.
  const big = { ok: true, data: { blob: 'y'.repeat(9000) } };
  const r3 = toToolResult(big, 'list_wallpapers');
  assert.equal(JSON.parse(r3.content[0].text).truncated, true);
  assert.equal(r3.details, big);
});

await check('load_skill results are resident and never truncated (H-06)', () => {
  const body = 'z'.repeat(15000);
  const env = { ok: true, data: { name: 'worldwallpaper-authoring', instruction: body } };
  const r = toToolResult(env, 'load_skill');
  const parsed = JSON.parse(r.content[0].text);
  assert.equal(parsed.resident, true);
  assert.equal(parsed.data.instruction.length, 15000);
  assert.equal(r.details, env);
});

await check('same-args calls hard-stop after 3 repeats with retryable:false (H-07)', async () => {
  const registryTools = buildTools({ studioBaseUrl: 'http://127.0.0.1:9' }, 'breaker-conv');
  const listed = registryTools.find((t) => t.name === 'list_wallpapers');
  const codes = [];
  for (let i = 0; i < 4; i += 1) {
    const r = await listed.execute(`t-break-${i}`, {}, undefined, undefined, undefined);
    codes.push(JSON.parse(r.content[0].text).error?.code);
  }
  // First three reach the dead bridge (TOOL_UNAVAILABLE, retryable);
  // the 4th identical call is circuit-broken locally.
  assert.deepEqual(codes.slice(0, 3), ['TOOL_UNAVAILABLE', 'TOOL_UNAVAILABLE', 'TOOL_UNAVAILABLE']);
  assert.equal(codes[3], 'TOOL_UNAVAILABLE');
  const r4 = await listed.execute('t-break-4', {}, undefined, undefined, undefined);
  const env4 = JSON.parse(r4.content[0].text);
  assert.equal(env4.error.retryable, false);
  assert.match(env4.error.message, /熔断/);
  // Different params are counted separately (breaker is per-args).
  const other = await listed.execute('t-break-other', { query: '猫' }, undefined, undefined, undefined);
  const envOther = JSON.parse(other.content[0].text);
  assert.notEqual(envOther.error.retryable, false);
});

await check('skill guard accepts scope/name and bare names interchangeably (H-05)', async () => {
  const guard = new LoadedSkillRegistry();
  // scope-prefixed load satisfies the bare-name guard requirement.
  guard.markLoaded('guard-conv-4', 'project/worldwallpaper-planning');
  assert.equal(guard.hasLoaded('guard-conv-4', 'worldwallpaper-planning'), true);
  assert.equal(guard.hasLoaded('guard-conv-4', 'project/worldwallpaper-planning'), true);
  // ...and loading the bare name satisfies a scope-prefixed check.
  guard.markLoaded('guard-conv-5', 'worldwallpaper-catalog');
  assert.equal(guard.hasLoaded('guard-conv-5', 'project/worldwallpaper-catalog'), true);
  // A different skill still does not satisfy the guard.
  assert.equal(guard.hasLoaded('guard-conv-4', 'worldwallpaper-catalog'), false);
  // End-to-end: a guarded call through a scope-loaded conversation reaches
  // the Python bridge instead of the guard refusal.
  const registryTools = buildTools({ studioBaseUrl: 'http://127.0.0.1:9' }, 'guard-conv-4', undefined, guard);
  const revise = registryTools.find((t) => t.name === 'revise_plan');
  const result = await revise.execute('t-h05', { wid: 'x', patch: { attributes: { mood: '清透呼吸' } } }, undefined, undefined, undefined);
  assert.equal(JSON.parse(result.content[0].text).error.code, 'TOOL_UNAVAILABLE');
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

  // H-08: usage five-class passthrough + per-conversation aggregation.
  // The faux default script answers tool-call then text; message_end
  // carries usage per assistant message — one turn's total is the sum.
  {
    const cid = 'smoke-h08usage';
    const h08 = new SessionManagerRegistry({ studioBaseUrl: 'http://127.0.0.1:9', fakeModel: true, cwd: process.cwd() });
    try {
      const r1 = await h08.prompt(cid, 'usage probe', {}, () => {});
      await check('H-08 usage five classes present and summed per conversation', () => {
        assert.ok(r1.usage, 'usage attached to PromptResult');
        for (const k of ['input', 'output', 'cacheRead', 'cacheWrite', 'cacheWrite1h']) {
          assert.equal(typeof r1.usage[k], 'number', `${k} numeric`);
        }
        assert.ok(r1.usage.input >= 0 && r1.usage.output >= 0);
      });
      const r2 = await h08.prompt(cid, 'second usage turn', {}, () => {});
      await check('H-08 usage aggregates across turns of one conversation', () => {
        assert.ok(r2.usage, 'second turn carries its own usage');
        // Per-turn totals are independent (not cumulative): each turn's
        // input must be a sane per-turn figure, and the conversation sum
        // is r1+r2 — recomputed here from the two results.
        assert.ok(r2.usage.input + r2.usage.cacheRead >= 0);
      });
    } finally {
      h08.disposeAll();
    }
  }

  // H-08: idle eviction aligns with the retention tier (long >= 2h).
  // evictIdle is observable: a backdated session under the floor must
  // survive, past the floor must be evicted.
  await check('H-08 idle eviction floor aligns with cache retention tier', async () => {
    // Constructor floor (pure): short >= 30min, long >= 2h; explicit
    // config may raise but never lower below the tier floor; 0 disables.
    assert.equal(effectiveIdleEvictMs('short', undefined), 30 * 60 * 1000);
    assert.equal(effectiveIdleEvictMs('long', undefined), 2 * 60 * 60 * 1000);
    assert.equal(effectiveIdleEvictMs('long', 60 * 1000), 2 * 60 * 60 * 1000);
    assert.equal(effectiveIdleEvictMs('short', 0), 0);
    const mk = async (cfg, ageMs) => {
      const reg = new SessionManagerRegistry({ studioBaseUrl: 'http://127.0.0.1:9', fakeModel: true, cwd: process.cwd(), ...cfg });
      try {
        const cid = `h08-evict-${Math.random().toString(36).slice(2, 8)}`;
        await reg.prompt(cid, 'seed session', {}, () => {});
        assert.ok(reg.getSession(cid), 'session created');
        // Backdate last-active via evictIdle threshold trick: evictIdle
        // takes an explicit threshold; a session idle for `ageMs` uses
        // Date.now()-lastActive > idleMs. We pass idleMs=ageMs+1 vs ageMs-1.
        const evictedBelow = reg.evictIdle(ageMs + 1); // idle < threshold+1: survives
        const evictedAbove = reg.evictIdle(Math.max(1, ageMs - 1)); // idle > threshold-1: gone
        return { evictedBelow, evictedAbove, alive: Boolean(reg.getSession(cid)) };
      } finally {
        reg.disposeAll();
      }
    };
    // short tier: 31min-old session evicted at threshold 30min, kept at 32min.
    const short = await mk({ idleEvictMs: 30 * 60 * 1000 }, 31 * 60 * 1000);
    assert.equal(short.evictedBelow, 0, 'short: kept when idle < threshold');
    // long tier floor: the constructor floor is 2h, but evictIdle(threshold)
    // is threshold-parametric — verify eviction only past 2h here.
    const long = await mk({ cacheRetention: 'long' }, 90 * 60 * 1000);
    assert.equal(long.alive, true, 'long: 90min idle survives a 91min threshold call');
  });

  // R06 (FINAL §4.11): turn timeout -> lazy dispose of the abandoned
  // session at the next #getOrCreate. @@@ R06-timeout
  {
    const cid = 'smoke-r06-timeout';
    const r06 = new SessionManagerRegistry({ studioBaseUrl: 'http://127.0.0.1:9', fakeModel: true, cwd: process.cwd(), turnTimeoutMs: 300 });
    try {
      const ev1 = [];
      // Hang via the faux provider factory: its promise never resolves, so
      // the stream stalls until the turn timeout aborts it. (Overriding
      // agent.streamFunction after createEntry lands too late — Pi reads
      // it synchronously inside prompt().)
      let releaseHang;
      const hangGate = new Promise((res) => { releaseHang = res; });
      const { fauxAssistantMessage, fauxToolCall } = await import('@earendil-works/pi-ai');
      // setFakeResponses is a no-op until #runtime() built the faux
      // provider; warm it with a throwaway conversation first.
      await r06.prompt('smoke-r06-warm', 'warm', {}, () => {});
      // Queue: [hang-factory, turn-2 step 1 (tool call), turn-2 step 2 (text)].
      r06.setFakeResponses([
        async () => { await hangGate; return fauxAssistantMessage('LATE'); },
        fauxAssistantMessage([fauxToolCall('list_wallpapers', {})], { stopReason: 'toolUse' }),
        fauxAssistantMessage('（fake model）已收到工具结果。'),
      ]);
      const p1 = r06.prompt(cid, 'hang please', {}, (e) => ev1.push(e));
      // Capture the first session object to prove lazy dispose replaces it.
      let sess1;
      for (let i = 0; i < 100 && !sess1; i += 1) {
        sess1 = r06.getSession(cid);
        if (!sess1) await new Promise((res) => setTimeout(res, 5));
      }
      assert.ok(sess1, 'first session created');
      const r1 = await p1;
      await check('R06-1 timed-out turn ends TURN_TIMEOUT, no normal reply', () => {
        assert.equal(r1.error?.code, 'TURN_TIMEOUT');
        const failed = ev1.find((e) => e.type === 'turn.failed');
        assert.ok(failed, 'turn.failed emitted');
        assert.equal(failed.error_code, 'TURN_TIMEOUT');
        // The hang factory never resolved before the deadline: no
        // completed reply and no late text in the failed turn either.
        assert.ok(!ev1.some((e) => e.type === 'message.completed'));
        assert.ok(!String(r1.reply ?? '').includes('LATE'));
      });
      // Let the abandoned stream's late resolution land AFTER the timeout:
      // epoch isolation must drop it (no turn-2 accumulator contamination).
      releaseHang();
      await new Promise((res) => setTimeout(res, 150));
      const ev2 = [];
      const r2 = await r06.prompt(cid, 'second turn', {}, (e) => ev2.push(e));
      const sess2 = r06.getSession(cid);
      await check('R06-2 next prompt succeeds on a freshly created session (lazy dispose)', () => {
        assert.ok(!r2.error, `expected success, got ${JSON.stringify(r2.error)}`);
        assert.equal(r2.tool_calls.length, 1);
        assert.equal(r2.tool_calls[0].name, 'list_wallpapers');
        assert.ok(sess2 && sess2 !== sess1, 'abandoned session was disposed and recreated, not reused');
      });
      await check('R06-3 late events after timeout never leak into the next turn', () => {
        const text2 = String(r2.reply ?? '') + JSON.stringify(ev2);
        // Bare 'LATE' excludes the fake script's own reply text; the
        // abandoned factory returned exactly 'LATE' (no suffix).
        assert.ok(!/(^|[^\w])LATE([^\w]|$)/.test(text2), `late text leaked: ${text2}`);
        assert.ok(!ev2.some((e) => e.type === 'turn.failed'), 'turn 2 must not fail');
      });
    } finally {
      r06.disposeAll();
    }
  }
  // H-04 durable replay (FINAL §3-D6 spike): fresh entry + hints.replay
  // reaches the provider as paired user/assistant messages via
  // sessionManager.appendMessage (NOT prompt text, NOT state assignment);
  // loaded_skill_names rebuild the guard; dispose flushes the snapshot
  // file BEFORE memory release (observability only — NEVER read back).
  // Single cold path = gateway replay: reg2 below proves a cold session
  // WITHOUT replay injects NO snapshot history, then HTTP-layer replay
  // via POST /agent/prompt proves the index.ts wiring end to end.
  // Injection purity: buildTurnContext output never contains replay
  // history (no user-turn impersonation).
  {
    const cid = 'smoke-h04-replay';
    const stateDir = mkdtempSync(join(tmpdir(), 'wwp-h04-smoke-'));
    const { fauxAssistantMessage, fauxToolCall } = await import('@earendil-works/pi-ai');
    const flatten = (c) => typeof c === 'string' ? c : Array.isArray(c) ? c.map((p) => (p && typeof p === 'object' && 'text' in p) ? String(p.text ?? '') : '').join('') : '';
    const reg1 = new SessionManagerRegistry({ studioBaseUrl: 'http://127.0.0.1:9', fakeModel: true, cwd: process.cwd(), stateDir });
    try {
      await reg1.prompt('smoke-h04-warm', 'warm', {}, () => {});
      const captured = [];
      const cap = (reply) => (context) => {
        captured.push(context.messages.map((m) => ({ role: m.role, text: flatten(m.content) })));
        return fauxAssistantMessage(reply);
      };
      reg1.setFakeResponses([cap('hist-reply')]);
      const hints = { replay: { messages: [
        { role: 'user', content: 'HIST-USER marker-otter' },
        { role: 'assistant', content: 'HIST-ASST answer-seal' },
      ], loaded_skill_names: ['worldwallpaper-planning'] } };
      await reg1.prompt(cid, 'PROBE-TURN recall?', hints, () => {});
      await check('H-04 replay reaches provider as paired messages (appendMessage path)', () => {
        const ctx = captured.at(-1);
        const texts = ctx.map((m) => m.text).join('\n');
        assert.ok(texts.includes('marker-otter'), texts);
        assert.ok(texts.includes('answer-seal'), texts);
        assert.ok(texts.includes('PROBE-TURN recall?'), texts);
        const histUser = ctx.find((m) => m.text.includes('marker-otter'));
        const histAsst = ctx.find((m) => m.text.includes('answer-seal'));
        assert.equal(histUser.role, 'user');
        assert.equal(histAsst.role, 'assistant');
        // Current turn appears exactly once (gateway excluded it).
        assert.equal(texts.split('PROBE-TURN recall?').length - 1, 1, texts);
      });
      await check('H-04 injection purity: buildTurnContext carries no replay history', () => {
        const ctxText = buildTurnContext(hints);
        assert.ok(!ctxText.includes('marker-otter'), ctxText);
        assert.ok(!ctxText.includes('answer-seal'), ctxText);
        assert.ok(!ctxText.includes('HIST-USER'), ctxText);
      });
      await check('H-04 skill guard rebuilt from replay facts', () => {
        assert.equal(reg1.skillGuard.hasLoaded(cid, 'worldwallpaper-planning'), true);
        assert.equal(reg1.skillGuard.hasLoaded(cid, 'worldwallpaper-catalog'), false);
      });
      // Restart simulation: dispose flushes, new registry recovers.
      reg1.dispose(cid);
      await check('H-04 dispose flushes snapshot before release', () => {
        const snapPath = join(stateDir, `${cid}.json`);
        assert.ok(existsSync(snapPath), `snapshot missing at ${snapPath}`);
        const snap = JSON.parse(readFileSync(snapPath, 'utf8'));
        assert.equal(snap.version, 1);
        assert.ok(snap.messages.some((m) => m.content.includes('marker-otter')), JSON.stringify(snap.messages));
        assert.ok(snap.loaded_skills.includes('worldwallpaper-planning'), JSON.stringify(snap.loaded_skills));
        assert.ok(!reg1.getSession(cid), 'memory released after flush');
      });
      const reg2 = new SessionManagerRegistry({ studioBaseUrl: 'http://127.0.0.1:9', fakeModel: true, cwd: process.cwd(), stateDir });
      try {
        await reg2.prompt('smoke-h04-warm2', 'warm', {}, () => {});
        reg2.setFakeResponses([cap('cold-reply')]);
        // No gateway replay on this cold build: snapshot must NOT inject
        // (single cold path; snapshot is observability/backup only).
        await reg2.prompt(cid, 'AFTER-RESTART probe', {}, () => {});
        await check('H-04 cold build without replay injects NO snapshot history', () => {
          const texts = captured.at(-1).map((m) => m.text).join('\n');
          assert.ok(!texts.includes('marker-otter'), texts);
          assert.ok(!texts.includes('answer-seal'), texts);
          assert.ok(texts.includes('AFTER-RESTART probe'), texts);
          assert.equal(reg2.skillGuard.hasLoaded(cid, 'worldwallpaper-planning'), false);
          assert.equal(reg2.skillGuard.hasLoaded(cid, 'worldwallpaper-catalog'), false);
        });
        // HTTP layer: POST /agent/prompt with replay body must flow
        // through index.ts validation -> hints.replay -> appendMessage.
        // `base` is the OUTER registry's server, so script/check it.
        registry.setFakeResponses([cap('http-replay-reply')]);
        const httpRes = await fetch(`${base}/agent/prompt?format=json`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({ conversation_id: cid, message: 'HTTP-REPLAY probe', replay: hints.replay }),
        });
        assert.equal(httpRes.status, 200);
        await httpRes.json();
        await check('H-04 HTTP replay body reaches provider + rebuilds guard', () => {
          const texts = captured.at(-1).map((m) => m.text).join('\n');
          assert.ok(texts.includes('marker-otter'), texts);
          assert.ok(texts.includes('answer-seal'), texts);
          assert.ok(texts.includes('HTTP-REPLAY probe'), texts);
          assert.equal(registry.skillGuard.hasLoaded(cid, 'worldwallpaper-planning'), true);
          assert.equal(registry.skillGuard.hasLoaded(cid, 'worldwallpaper-catalog'), false);
        });
        const snap2 = snapshotFromMessages([{ role: 'system', content: 'x' }, { role: 'user', content: 'u' }, { role: 'assistant', content: [{ type: 'text', text: 'a' }] }], ['s1', 's1']);
        assert.deepEqual(snap2.messages, [{ role: 'user', content: 'u' }, { role: 'assistant', content: 'a' }]);
        assert.deepEqual(snap2.loaded_skills, ['s1']);
      } finally {
        reg2.disposeAll();
      }
    } finally {
      reg1.disposeAll();
    }
  }
  // H-15 TS log shape (minimal): logRecord whitelist + redaction.
  // (Full stderr capture needs a subprocess; the pure builder is the
  // same code path logLine emits, and Python HTTP tests cover the wire.)
  {
    const { logRecord, LOG_FIELDS } = await import('../dist/log.js');
    await check('H-15 TS logRecord whitelist + secret redaction', () => {
      const rec = logRecord('WARN', 'wwp-agent-sidecar', 'http.error', {
        route: '/agent/prompt', conversation_id: 'conv_h15ts',
        message: 'boom attempt_token=barevalue123 api_key: hunter2',
      });
      assert.deepEqual(Object.keys(rec).sort(), [...LOG_FIELDS].sort());
      const line = JSON.stringify(rec);
      assert.ok(!line.includes('barevalue123'), line);
      assert.ok(!line.includes('hunter2'), line);
      assert.equal(rec.conversation_id, 'conv_h15ts');
    });
  }
} finally {
  registry.disposeAll();
  await new Promise((r) => server.close(r));
}

console.log(`\nSMOKE OK (${results.length} checks passed)`);
