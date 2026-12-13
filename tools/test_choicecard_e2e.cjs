// Choice-card final verification (terminal). Independent of test_workbench_browser.cjs:
// boots the same demo server, seeds a conversation through the real page
// (same-origin trusted headers), then verifies the choice card renders from
// stored messages, is clickable/keyboard-usable, and answering sends a new
// user turn.
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const assert = require('node:assert/strict');
const { chromium } = require('playwright');

const CHROME = process.env.WWP_CHROME || '/tmp/wwp-auth-diagnostic/browsers/chromium-1255/chrome-linux64/chrome';

async function main() {
  const root = path.resolve(__dirname, '..');
  const data = await fs.mkdtemp(path.join(os.tmpdir(), 'wwp-choicecard-'));
  for (const name of ['wallpapers', 'trends', 'checks']) {
    try { await fs.cp(path.join(root, 'studio', name), path.join(data, name), { recursive: true }); } catch {}
  }
  const server = spawn(process.env.PYTHON || 'python3',
    ['tools/wwp_preview.py', '--port', '0', '--no-open', '--demo-dir', data],
    { cwd: root, stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env, PYTHONPATH: '/tmp/wwp-testdeps' } });
  let browser;
  try {
    const ready = await Promise.race([
      once(server.stdout, 'data'),
      once(server, 'exit').then(() => { throw new Error('演示服务启动失败'); }),
    ]);
    const base = ready[0].toString().match(/http:\/\/127\.0\.0\.1:\d+\//)?.[0];
    assert.ok(base, 'server base url');

    browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
    const page = await browser.newPage({ viewport: { width: 1440, height: 940 }, locale: 'zh-CN' });
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    page.setDefaultTimeout(25000);

    const baseClean = base.replace(/\/$/, '');
    await page.goto(baseClean + '/#chat', { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(1500);
    console.log('INITIAL_URL=' + page.url());
    console.log('INITIAL_TITLE=' + await page.title());
    console.log('INITIAL_BODY=' + (await page.locator('body').innerText()).slice(0, 300).replace(/\n/g, ' | '));

    // Seed conversation via the real page (same-origin trusted request).
    const seeded = await page.evaluate(async () => {
      const res = await fetch('studio-api/pipeline/conversation-create', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'X-Studio-Request': '1' },
        body: JSON.stringify({ workspace_id: '', current_work_id: '', active_work_id: '' }),
      });
      const body = await res.json();
      return { status: res.status, body };
    });
    assert.equal(seeded.status, 200, 'seed create: ' + JSON.stringify(seeded.body).slice(0, 300));
    const cid = seeded.body.conversation?.id;
    assert.ok(cid, 'conversation id');

    const convFile = path.join(data, 'conversations', cid + '.json');
    const conv = JSON.parse(await fs.readFile(convFile, 'utf8'));
    const card = {
      question_id: 'q_seed01', conversation_id: cid, question: '这只猫想走哪个方向？',
      options: [
        { id: 'heal_pet', label: '治愈萌宠', description: '软萌大眼、手绘水彩感' },
        { id: 'photo', label: '写实摄影', description: '真实毛发与光影' },
        { id: 'anime', label: '动漫插画', description: '赛璐璐干净线条' },
      ],
      allow_multiple: false, allow_custom_input: true, default_option_id: 'heal_pet',
    };
    const now = new Date().toISOString();
    conv.messages.push(
      { id: 'cmsg_seed_u', role: 'user', content: '生成一只猫', work_id: '', skill_refs: [], attachments: [], at: now },
      { id: 'cmsg_seed_a', role: 'assistant', content: '猫的方向帮你列好了，选一个吧。', work_id: '', skill_refs: [], attachments: [], at: now, question_request: { ...card, turn_id: 'cmsg_seed_a' } },
    );
    await fs.writeFile(convFile, JSON.stringify(conv, null, 2));

    // Reload so the freshly seeded conversation enters the sidebar list,
    // then open it (ChatView recovery restores the unanswered card).
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(1500);
    // Open the seeded conversation from the sidebar list. This also drives
    // ChatView's recovery path (refreshConvMessages restores the last
    // unanswered card). Wait deterministically for the sidebar heading, dump
    // visible buttons for diagnosis, then click the seeded row by title.
    await page.getByText('对话列表').waitFor({ timeout: 15000 }).catch(() => {});
    const listInfo = await page.evaluate(async () => {
      const res = await fetch('studio-api/pipeline/conversations');
      let items = [];
      try { items = (await res.json()).items || []; } catch {}
      const btns = Array.from(document.querySelectorAll('button')).map(b => (b.textContent || '').trim().slice(0, 60));
      return { count: items.length, titles: items.map(c => c.title), btns };
    });
    console.log('CONV_LIST=' + JSON.stringify(listInfo).slice(0, 1200));
    const convRow = page.locator('button', { hasText: '新对话' }).first();
    await convRow.waitFor({ timeout: 15000 });
    await convRow.click();
    await page.waitForFunction(
      () => document.body.innerText.includes('这只猫想走哪个方向？'),
      null,
      { timeout: 20000 },
    ).catch(() => {});
    console.log('URL_AFTER_OPEN=' + page.url());
    const body1 = await page.locator('body').innerText();
    const hasCard = body1.includes('这只猫想走哪个方向？') && body1.includes('治愈萌宠');
    console.log('CARD_RENDERED=' + hasCard);
    if (!hasCard) {
      await page.screenshot({ path: '/tmp/choicecard-fail.png', fullPage: true });
      console.log('BODY_HEAD=' + body1.slice(0, 2000));
    }
    assert.ok(hasCard, 'selection card renders after reload');

    // Keyboard: focus first option, move down, Enter answers with highlighted item.
    const opt = page.getByRole('radio', { name: /治愈萌宠/ }).first();
    await opt.focus();
    await page.keyboard.press('ArrowDown');
    const highlightedPhoto = await page.getByRole('radio', { name: /写实摄影/ }).first().getAttribute('aria-checked');
    console.log('ARROW_MOVED_CHECKED=' + highlightedPhoto);
    await page.keyboard.press('Enter');
    await page.waitForTimeout(3000);
    const body2 = await page.locator('body').innerText();
    const echo = body2.includes('已选') || body2.includes('选择：写实摄影');
    console.log('ANSWER_ECHO=' + echo);
    console.log('PAGEERRORS=' + JSON.stringify(errors));
    assert.deepEqual(errors, [], 'no page errors');
    assert.ok(echo, 'card answered echo or new user turn visible');
    console.log('CHOICE_CARD_E2E_OK');
  } finally {
    if (browser) await browser.close().catch(() => {});
    server.kill('SIGTERM');
  }
}
main().catch(e => { console.error('CHOICE_CARD_E2E_FAIL', e.message); process.exit(1); });
