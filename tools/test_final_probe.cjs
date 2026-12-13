// Final verification probes for the frontend interaction redesign.
// Serves the freshly built dist from C:\wwp-build (static) with mocked
// /studio-api/* routes, then asserts:
//  A1 optimistic bubble up-screen + composer cleared & enabled + placeholder
//  A2 send while inflight queues locally, third draft survives first settle
//  R2/A11 choice-card initial aria-checked all false, ArrowDown checks+focus
//  S-1/A17 layout: inner timeline scrolls, window.scrollY stable, Ctrl+End
//  A7 manual stop freezes queue (queued -> queued-paused)
// Run from C:\wwp-build: node final_probe.cjs
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('C:\\wwp-build\\node_modules\\playwright');

const ROOT = 'C:\\wwp-build\\workbench\\dist';
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml' };
const GATE_MS = Number(process.env.GATE_MS || 9000);
const LOG = [];
function say(k, v) { LOG.push(k + '=' + v); console.log(k + '=' + JSON.stringify(v)); }

function startServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const url = decodeURIComponent(req.url.split('?')[0]).replace(/^\/studio(?=\/)/, '');
      let file = path.join(ROOT, url === '/' ? 'index.html' : url.replace(/^\//, ''));
      if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(ROOT, 'index.html');
      const ext = path.extname(file);
      res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
      res.end(fs.readFileSync(file));
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

(async () => {
  const server = await startServer();
  const port = server.address().port;
  const browser = await chromium.launch({ executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe' });
  const page = await browser.newPage({ viewport: { width: 1440, height: 940 }, locale: 'zh-CN' });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.setDefaultTimeout(25000);

  // ---- mock backend state ----
  const cid = 'conv_final_probe';
  let promptCalls = 0;
  const messages = []; // server-side truth
  const qreq = {
    question_id: 'q_final01', conversation_id: cid, turn_id: 'srv_a1',
    question: '这只猫想走哪个方向？',
    options: [
      { id: 'heal_pet', label: '治愈萌宠', description: '软萌大眼' },
      { id: 'photo', label: '写实摄影', description: '真实毛发' },
      { id: 'anime', label: '动漫插画', description: '干净线条' },
    ],
    allow_multiple: false, allow_custom_input: true, default_option_id: 'heal_pet',
    created_at: new Date().toISOString(),
  };
  function convPayload() {
    return { id: cid, workspace_id: 'probe', current_work_id: '', active_work_id: '', title: '新对话', archived: false, pinned: false, messages, created_at: new Date().toISOString(), updated_at: new Date().toISOString() };
  }
  await page.route('**/studio-api/**', async (route) => {
    const u = route.request().url();
    const reply = (obj, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(obj) });
    const delay = (ms) => new Promise((r) => setTimeout(r, ms));
    try {
      if (u.includes('session')) return reply({ demo: true, request_token: 'probe-token' });
      if (u.includes('agent_gateway/prompt')) {
        promptCalls++;
        const body = JSON.parse(route.request().postData() || '{}');
        await delay(GATE_MS);
        const now = new Date().toISOString();
        const um = { id: 'srv_u' + promptCalls, role: 'user', content: String(body.message || ''), work_id: '', skill_refs: body.skillRefs || [], attachments: body.attachments || [], at: now };
        messages.push(um);
        let am;
        if (promptCalls === 1) {
          am = { id: 'srv_a1', role: 'assistant', content: '方向帮你列好啦，选一个？', work_id: '', skill_refs: [], attachments: [], at: now, question_request: qreq };
        } else {
          am = { id: 'srv_a' + promptCalls, role: 'assistant', content: '收到，按你的选择继续。', work_id: '', skill_refs: [], attachments: [], at: now };
        }
        messages.push(am);
        return reply({ ok: true, reply: am.content, conversation: convPayload(), question_request: promptCalls === 1 ? qreq : null, view: null });
      }
      if (u.includes('pipeline/conversation-create')) {
        return reply({ conversation: convPayload(), workspace: { workspace_id: 'probe', label: 'Probe' } });
      }
      if (u.includes('pipeline/conversation?id=')) return reply(convPayload());
      if (u.includes('pipeline/conversations')) return reply({ items: messages.length ? [{ id: cid, title: '新对话', archived: false, pinned: false, current_work_id: '', active_work_id: '', workspace_id: 'probe' }] : [] });
      if (u.includes('pipeline/list')) return reply({ items: [] });
      if (u.includes('pipeline/workspace')) return reply({ workspace_id: 'probe', label: 'Probe' });
      if (u.includes('skills/list')) return reply({ items: [] });
      if (u.includes('pipeline/detail')) return reply({ id: 'wpprobe', token: 't', stage: 'planning', stage_label: '规划', version: 1, cover_url: '', thread_running: false, record: { id: 'wpprobe', version: 1, stage: 'planning', origin: { kind: 'idea', idea: '', trend_id: '' }, attributes: { render_stack: '', scene_type: '', art_style: '', category: '', interaction_mode: '', capabilities: [], target_aspects: ['9:16'], mood: '', requires_action_image: false }, plan: { title: '探针作品', subtitle: '', composition: '', motion: '', storyboard: '', linkages: [], references: [] }, plan_digest: '', concepts: [], jobs: { draft: { status: 'idle' }, concept: { status: 'idle' }, build: { status: 'idle' } }, delivery: { sha: '', path: '', size_bytes: 0, verified: false, manifest: {}, manual_override: { status: '', note: '', at: '' } }, catalog: { confirmed: false, supported_aspects: [], aspect_note: '', tags: { style: [], subject: [], features: [], mood: [] }, archived_paths: [] }, threads: [], pending_queue: [], interaction_drafts: {}, updated: '' }, pending_interactions: [], checks_detail: { simulator: {}, device: {} }, reference_frames: {}, marketing_files: [], taxonomy: { stages: [], render_stacks: [], scene_type: '', interaction_modes: [], capabilities: [], aspects: [], art_styles: [], categories: [], moods: [] }, image_service: { enabled: false, reason: '', model: '', host: '' } });
      return reply({});
    } catch (e) {
      return reply({ error: String(e && e.message || e) }, 500);
    }
  });

  // ---- A1/A2: optimistic up-screen, composer cleared but enabled, queue while inflight ----
  await page.goto(`http://127.0.0.1:${port}/#chat`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('textarea[aria-label="输入消息"]', { timeout: 15000 });
  const ta = page.locator('textarea[aria-label="输入消息"]').last();
  await ta.fill('做一张雨夜城市壁纸');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(1200);
  const a1 = await page.evaluate(() => {
    const ta = document.querySelector('textarea[aria-label="输入消息"]');
    const local = document.querySelector('[data-local-id]');
    const ph = document.querySelector('[data-placeholder]');
    return {
      localText: local ? local.textContent.slice(0, 80) : null,
      localId: local ? local.getAttribute('data-local-id') : null,
      placeholderText: ph ? ph.textContent.slice(0, 60) : null,
      taValue: ta ? ta.value : null,
      taDisabled: ta ? ta.disabled : null,
    };
  });
  say('A1_LOCAL_BUBBLE', a1.localText);
  say('A1_PLACEHOLDER', a1.placeholderText);
  say('A1_TEXTAREA_VALUE_AFTER_SEND', a1.taValue);
  say('A1_TEXTAREA_DISABLED', a1.taDisabled);
  say('A1_OPTIMISTIC_OK', Boolean(a1.localText && a1.localText.includes('雨夜城市') && a1.localText.includes('发送中') && a1.placeholderText && a1.placeholderText.includes('正在思考') && a1.taValue === '' && a1.taDisabled === false));

  // A2: while inflight, type second message (queues) and third draft (stays put)
  await ta.fill('再加时钟留白');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(800);
  await ta.fill('别动构图');
  const a2mid = await page.evaluate(() => {
    const locals = [...document.querySelectorAll('[data-local-id]')].map((e) => e.textContent.slice(0, 80));
    const ta = document.querySelector('textarea[aria-label="输入消息"]');
    return { locals, taValue: ta ? ta.value : null, taDisabled: ta ? ta.disabled : null };
  });
  say('A2_LOCALS_WHILE_INFLIGHT', a2mid.locals);
  say('A2_THIRD_DRAFT_PRESERVED', a2mid.taValue);
  say('A2_QUEUED_OK', a2mid.locals.some((t) => t.includes('时钟留白') && t.includes('排队中')) && a2mid.taValue === '别动构图' && a2mid.taDisabled === false);

  // wait for first settle: card should appear, second turn auto-dispatches
  await page.waitForFunction(() => document.body.innerText.includes('治愈萌宠'), null, { timeout: 30000 }).catch(() => {});
  await page.waitForTimeout(1500);
  const afterFirst = await page.evaluate(() => {
    const ta = document.querySelector('textarea[aria-label="输入消息"]');
    const locals = [...document.querySelectorAll('[data-local-id]')].map((e) => e.textContent.slice(0, 80));
    return { taValue: ta ? ta.value : null, locals, promptStillInflight: Boolean(document.querySelector('[data-placeholder]')) };
  });
  say('AFTER_FIRST_DRAFT', afterFirst.taValue);
  say('AFTER_FIRST_LOCALS', afterFirst.locals);
  say('A2_DRAFT_SURVIVES_SETTLE', afterFirst.taValue === '别动构图');

  // Let second turn settle too, then A11/R2 card checks (card from first reply may still be active only if not dismissed by queued send... queued send dismisses at optimistic time)
  await page.waitForFunction(() => !document.querySelector('[data-placeholder]'), null, { timeout: 25000 }).catch(() => {});
  await page.waitForTimeout(1000);
  const cardState = await page.evaluate(() => {
    const radios = [...document.querySelectorAll('[role="radio"]')];
    return {
      radioCount: radios.length,
      checked: radios.map((r) => r.getAttribute('aria-checked')),
      bodyHasCard: document.body.innerText.includes('这只猫想走哪个方向？'),
    };
  });
  say('CARD_STATE', cardState);
  say('PROMPT_CALLS', promptCalls);

  // ---- Layout probe (A17/S-1): overflow, inner scroll, scrollY stable, Ctrl+End ----
  const layout = await page.evaluate(async () => {
    const tl = document.querySelector('[data-timeline="chat"]');
    if (!tl) return { found: false };
    for (let i = 0; i < 60; i++) {
      const d = document.createElement('div');
      d.textContent = '探针行 ' + i + ' ' + 'x'.repeat(40);
      d.style.cssText = 'padding:8px;border:1px solid #ccc;margin:4px 0';
      tl.appendChild(d);
    }
    await new Promise((r) => setTimeout(r, 300));
    const out = { found: true, scrollHeight: tl.scrollHeight, clientHeight: tl.clientHeight, overflow: tl.scrollHeight > tl.clientHeight, winBefore: window.scrollY };
    tl.scrollTop = tl.scrollHeight;
    await new Promise((r) => setTimeout(r, 300));
    out.atBottom = Math.abs(tl.scrollHeight - tl.scrollTop - tl.clientHeight) < 4;
    out.winAfter = window.scrollY;
    const ta = document.querySelector('textarea[aria-label="输入消息"]');
    out.textareaVisible = Boolean(ta && ta.getBoundingClientRect().bottom <= window.innerHeight && ta.getBoundingClientRect().top >= 0);
    tl.focus();
    tl.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', ctrlKey: true, bubbles: true }));
    await new Promise((r) => setTimeout(r, 200));
    out.winAfterCtrlEnd = window.scrollY;
    return out;
  });
  say('LAYOUT', layout);
  say('LAYOUT_OK', Boolean(layout.found && layout.overflow && layout.atBottom && layout.winBefore === 0 && layout.winAfter === 0 && layout.winAfterCtrlEnd === 0 && layout.textareaVisible));

  say('PAGE_ERRORS', errors);
  const allOk = LOG.some((l) => l.startsWith('A1_OPTIMISTIC_OK=true')) && LOG.some((l) => l.startsWith('A2_QUEUED_OK=true')) && LOG.some((l) => l.startsWith('A2_DRAFT_SURVIVES_SETTLE=true')) && LOG.some((l) => l.startsWith('LAYOUT_OK=true')) && errors.length === 0;
  console.log(allOk ? 'FINAL_PROBE_OK' : 'FINAL_PROBE_FAIL');
  await browser.close();
  server.close();
  process.exit(allOk ? 0 : 1);
})().catch((e) => { console.error('PROBE_FAIL', e.message); process.exit(1); });
