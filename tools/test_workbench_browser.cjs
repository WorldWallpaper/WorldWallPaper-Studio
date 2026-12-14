// End-to-end Playwright verification of the dialog-converged v2 WorldWallpaper Workbench.
// Path: 新对话立项 → 规划卡确认 → 概念图卡确认 → 实施卡测试 → 定稿卡（对话收敛方案 §7/§8）
//
// Canonical run (Phase A R4, WSL native — the ONLY supported shape):
//   PYTHON=$PWD/.venv/bin/python WWP_AGENT_FAKE_MODEL=1 \
//   WWP_AGENT_SIDECAR_PORT=<free-port> \
//   WWP_CHROME=/tmp/wwp-auth-diagnostic/browsers/chromium_headless_shell-1255/chrome-headless-shell-linux64/chrome-headless-shell \
//   /tmp/node-v22.21.1-linux-x64/bin/node tools/test_workbench_browser.cjs
// Why native Linux node + .venv python: _find_node() skips *.exe by
// design (agent_gateway.py:71-73), so a node.exe-driven run can never
// spawn the sidecar (health check fails, gateway returns ok:false);
// and bare 'python' lacks cryptography (wwp_preview.py:24 dies).
// The Windows-node.exe shape is therefore documented-unsupported;
// the guards below fail fast with that message instead of timing out
// downstream at the confirm card.
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const assert = require('node:assert/strict');
const { chromium } = require(process.env.WWP_PLAYWRIGHT || 'playwright');

// 浏览器发现（统一门禁修复）：门禁机常无 /opt/google/chrome，channel:'chrome' 必挂；
// 依次回退：$WWP_CHROME > Playwright 已下载的 chromium(_headless_shell) > channel:'chrome'。
// 这样本机无系统 Chrome 时也能借用已装 chromium，且保留原有显式路径语义不变。
async function launchBrowser(chromium) {
  if (process.env.WWP_CHROME) {
    return chromium.launch({ executablePath: process.env.WWP_CHROME, args: ['--no-sandbox'] });
  }
  const cacheDirs = [path.join(os.homedir(), '.cache', 'ms-playwright'), '/root/.cache/ms-playwright', '/home/qiansuo/.cache/ms-playwright'];
  const candidates = [];
  for (const d of cacheDirs) {
    try {
      for (const sub of await fs.readdir(d).catch(() => [])) {
        candidates.push(path.join(d, sub, 'chrome-headless-shell-linux64', 'chrome-headless-shell'));
        candidates.push(path.join(d, sub, 'chrome-linux64', 'chrome'));
        candidates.push(path.join(d, sub, 'chrome-headless-shell-linux64', 'chrome'));
      }
    } catch {}
  }
  for (const c of candidates) {
    try { await fs.access(c); return chromium.launch({ executablePath: c, args: ['--no-sandbox'] }); } catch {}
  }
  return chromium.launch({ channel: process.env.WWP_BROWSER || 'chrome' });
}

async function main() {
    const root = path.resolve(__dirname, '..');
    const hub = process.env.WWP_HUB_ROOT || path.resolve(root, '..', 'WorldWallPaper-Hub');
    const data = await fs.mkdtemp(path.join(os.tmpdir(), 'wwp-workbench-v2-'));
    for (const name of ['wallpapers', 'trends', 'checks']) {
        const src = path.join(root, 'studio', name);
        try {
            await fs.cp(src, path.join(data, name), { recursive: true });
        } catch {}
    }
    const evidence = process.env.WWP_EVIDENCE || data;
    await fs.mkdir(evidence, { recursive: true });

    // Phase A R4: pin the WSL-native shape (see header). Resolution:
    // explicit PYTHON must be a Linux binary with cryptography; the
    // repo .venv is the default. node.exe (win32 platform) is rejected
    // up front — _find_node() can never spawn the sidecar from there,
    // so failing here beats a 30s confirm-card timeout downstream.
    if (process.platform === 'win32') {
        throw new Error(
            '[browser-e2e] node.exe/win32 is unsupported for this harness: ' +
            'agent_gateway._find_node() skips *.exe by design, so the sidecar ' +
            'can never start. Re-run with a Linux node (e.g. /tmp/node-v22.21.1-linux-x64/bin/node) ' +
            'and PYTHON=$PWD/.venv/bin/python — see the canonical command in this file header.',
        );
    }
    const venvPython = path.join(root, '.venv', 'bin', 'python');
    let pythonExe = process.env.PYTHON || venvPython;
    try { await fs.access(pythonExe); } catch { pythonExe = venvPython; }
    if (/\.exe$/i.test(pythonExe)) {
        throw new Error(`[browser-e2e] PYTHON=${pythonExe} is a Windows binary; use the Linux .venv python (see header).`);
    }
    console.log(`[browser-e2e] python=${pythonExe} platform=${process.platform}`);

    // Phase A R4 canonical shape: sidecar port must be pinned by env or allocated
    // (default 4319 collides with stray review servers; health check then fails
    // against a foreign/unhealthy listener). Allocate a free port when unset.
    if (!process.env.WWP_AGENT_SIDECAR_PORT) {
        const { createServer } = require('node:net');
        const freePort = await new Promise((resolve, reject) => {
            const s = createServer();
            s.listen(0, '127.0.0.1', () => { const p2 = s.address().port; s.close(() => resolve(p2)); });
            s.on('error', reject);
        });
        process.env.WWP_AGENT_SIDECAR_PORT = String(freePort);
        console.log(`[browser-e2e] allocated sidecar port=${freePort}`);
    }
    const server = spawn(
        pythonExe,
        ['tools/wwp_preview.py', '--port', '0', '--no-open', '--demo-dir', data],
        { cwd: root, stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env, WWP_AGENT_FAKE_MODEL: process.env.WWP_AGENT_FAKE_MODEL || '1' } },
    );
    let browser;
    try {
        const ready = await Promise.race([
            once(server.stdout, 'data'),
            once(server, 'exit').then(() => { throw new Error('演示服务启动失败'); }),
        ]);
        const base = ready[0].toString().match(/http:\/\/127\.0\.0\.1:\d+\//)?.[0];
        assert.ok(base);
        assert.equal((await (await fetch(base + 'studio-api/session')).json()).demo, true);

        // Phase A R2: prefer an explicit executable (WWP_CHROME) so WSL
        // runs do not depend on a system Chrome channel install; fall
        // back to the chrome channel for developer machines.
        browser = await launchBrowser(chromium);
        const page = await browser.newPage({ viewport: { width: 1440, height: 940 }, locale: 'zh-CN' });
        const errors = [];
        page.on('pageerror', err => errors.push(err.message));
        // Phase A R3 diagnostics: surface page console + failed requests
        // so a send failure is visible in the log instead of a bare timeout.
        page.on('console', (m) => { if (m.type() === 'error') console.log('[page]', m.text().slice(0, 300)); });
        page.on('requestfailed', (r) => console.log('[reqfail]', r.url().slice(0, 160), r.failure()?.errorText));
        page.on('response', async (r) => {
            const u = r.url();
            if (u.includes('agent_gateway') || u.includes('conversation-create')) {
                let body = '';
                try { body = (await r.text()).slice(0, 600); } catch {}
                console.log('[resp]', r.status(), u.slice(0, 160), body.replace(/\n/g, ' '));
            }
        });
        page.setDefaultTimeout(25000);
        await page.addInitScript(() => {
            try { localStorage.setItem('wwp-active-work', ''); } catch {}
        });

        // 1. Default route lands on dialog view; in-progress library stays independent.
        await page.goto(base + '#chat', { waitUntil: 'domcontentloaded' });
        await page.getByText('开始一段新对话').waitFor();
        await page.goto(base + '#pipeline', { waitUntil: 'domcontentloaded' });
        await page.getByRole('heading', { name: '在研壁纸库' }).waitFor();
        await page.screenshot({ path: path.join(evidence, 'today.png') });

        // 2. Trends -> bring-to-chat prefill (idea + ref link into composer, not auto-create)
        await page.goto(base + '#trends', { waitUntil: 'domcontentloaded' });
        await page.locator('button[data-act="adopt"]').first().waitFor();
        await page.screenshot({ path: path.join(evidence, 'trends.png') });
        await page.getByRole('button', { name: '带到对话' }).first().click();
        await page.locator('textarea').first().waitFor();
        const prefilled = await page.locator('textarea').first().inputValue();
        assert.ok(prefilled.length > 0, '灵感预填应带入输入区');

        // 3. New dialog via single gateway call: LLM freely decides via tools.
        //    Exploration turn (no work) -> create turn (LLM calls create_wallpaper).
        //    Frontend no longer double-calls conversation-send + pipeline/chat.
        await page.goto(base + '#chat', { waitUntil: 'domcontentloaded' });
        const composer = page.locator('textarea').last();
        // Start directly with the deterministic create bucket (R2: per-
        // conversation fake script, FINAL §5/A1) instead of an
        // exploration turn the fake model cannot answer.
        // Phase A R3: instrument network sends so R01's "exactly one
        // POST / one terminal" is asserted on the wire + server state,
        // not on bubble text (the old !sending early-exit could go green
        // on a never-dispatched turn).
        const gatewayPosts = [];
        page.on('request', (req) => {
            if (req.url().includes('/agent_gateway/prompt') && req.method() === 'POST') gatewayPosts.push(req.url());
        });
        const sendText = 'WWP_FAKE_CREATE 做一张适合手机的雨夜城市动态壁纸，顶部给时钟留白，带陀螺仪视差';
        await composer.fill(sendText);
        await page.getByRole('button', { name: '发送', exact: true }).last().click();
        // Phase A R4: exact-count assertions (FINAL §5/A1 / R01).
        // The dead window.__wwpGatewayPosts probe is gone; the wire
        // counter above is now the single source. First send must be
        // EXACTLY one POST reaching the gateway and exactly one
        // server-persisted user turn — a fake-send regression (queued
        // forever, zero POST) cannot slip through a >=1 check.
        await page.waitForFunction(() => document.querySelectorAll('[data-confirm-card]').length > 0, { timeout: 30000 });
        assert.equal(gatewayPosts.length, 1, `R01: expected exactly 1 gateway POST after first send, got ${gatewayPosts.length}`);
        const countServerUsers = async () => {
            const convList = await (await fetch(base + 'studio-api/pipeline/conversations')).json();
            const items = convList.items || convList.conversations || [];
            let n = 0;
            for (const c of items) {
                const detail = await (await fetch(base + `studio-api/pipeline/conversation?id=${encodeURIComponent(c.id)}`)).json();
                const msgs = detail.messages || detail.conversation?.messages || [];
                n += msgs.filter((m) => m.role === 'user' && (m.content || '').includes('WWP_FAKE_CREATE')).length;
            }
            return n;
        };
        assert.equal(await countServerUsers(), 1, 'R01: expected exactly 1 server user turn after first send');
        console.log(`[browser-e2e] R01 first send: gatewayPosts=${gatewayPosts.length} serverUsers=1`);
        // Same-text double-send: a second identical message must be a
        // SECOND turn (distinct client_request_id), i.e. 2 POSTs and 2
        // server user turns — not deduped into one by text matching.
        await composer.fill(sendText);
        await page.getByRole('button', { name: '发送', exact: true }).last().click();
        // authoritative check: wire count reaches 2 within the window
        const deadline = Date.now() + 30000;
        while (gatewayPosts.length < 2 && Date.now() < deadline) await page.waitForTimeout(500);
        assert.equal(gatewayPosts.length, 2, `R01: expected exactly 2 gateway POSTs after same-text resend, got ${gatewayPosts.length}`);
        const users2 = await countServerUsers();
        assert.equal(users2, 2, `R01: expected exactly 2 server user turns after same-text resend, got ${users2}`);
        console.log(`[browser-e2e] R01 same-text resend: gatewayPosts=${gatewayPosts.length} serverUsers=${users2}`);
        await page.screenshot({ path: path.join(evidence, 'chat_home.png') });

        // 4. Confirm plan via docked confirm card (input stays usable alongside)
        // L4: deterministic single-select confirmation — pick the approve
        // option explicitly, then submit once via double-click-on-selected
        // semantics (first click selects, second submits), then positively
        // assert the plan-approval outcome instead of a blind timeout.
        await page.locator('[data-confirm-card]').waitFor();
        const planApprove = page.locator('[data-confirm-card] button', { hasText: '确认规划并生成概念图' }).first();
        await planApprove.waitFor();
        await planApprove.click(); // select
        await planApprove.click(); // submit selected
        await page.locator('[data-confirm-card]').waitFor({ state: 'detached', timeout: 30000 }).catch(async () => {
            // Card may transition to the concept card; assert plan is past planning.
            const bodyText = await page.textContent('body');
            assert.ok(!bodyText.includes('确认文字规划与参考'), '规划确认后不应仍停留在规划确认卡');
        });

        // Open same-page work preview for concept upload + approve.
        await page.getByRole('button', { name: '查看当前作品' }).click();
        const conceptArt = path.join(hub, 'tools', 'cloud_cat_src', 'bg_sky_clouds.webp');
        await page.getByText('手动接管选项').click();
        await page.locator('input[data-upload-concept="概念图"]').setInputFiles(conceptArt);
        await page.locator('.pl-phone-frame img').first().waitFor();
        await page.screenshot({ path: path.join(evidence, 'references.png') });
        // Confirm concept: prefer the deterministic card action; else the
        // docked card's approve option (select + submit), positively asserted.
        if (await page.locator('[data-approve-concept]').count()) {
            await page.locator('[data-approve-concept]').click();
        } else {
            const conceptApprove = page.locator('[data-confirm-card] button', { hasText: '确认画面并开始实施' }).first();
            await conceptApprove.waitFor({ timeout: 30000 });
            await conceptApprove.click();
            await conceptApprove.click();
        }
        await page.getByText(/实施|编码实施|打包/).first().waitFor({ timeout: 30000 });

        // 5. Implementation: upload signed package, play in simulator, run check.
        // L4: no swallowed catch — if the heading is missing after one
        // deterministic re-open, fail loudly with the visible stage text.
        try {
            await page.getByRole('heading', { name: '1. 编译打包与验签' }).waitFor({ timeout: 30000 });
        } catch (firstErr) {
            await page.getByRole('button', { name: '查看当前作品' }).click();
            try {
                await page.getByRole('heading', { name: '1. 编译打包与验签' }).waitFor({ timeout: 15000 });
            } catch {
                const visible = (await page.textContent('body'))?.slice(0, 2000) || '';
                throw new Error(`实施阶段标题未出现（首错：${firstErr.message}；页面文本节选：${visible}）`);
            }
        }
        await page.locator('input[data-upload-pkg]').first().setInputFiles(path.join(hub, 'samples', 'cloud_cat.wwp.webp'));
        await page.locator('[data-play-pkg]').waitFor();
        await page.locator('[data-play-pkg]').click();
        const preview = page.frameLocator('iframe.pl-sim-frame');
        await preview.locator('#wallpaper[src*="/scene/"]').waitFor();
        await preview.locator('#stage-status[data-state=ready]').waitFor();
        await preview.locator('#next').click();
        await preview.locator('#page-number').filter({ hasText: '2 / 3' }).waitFor();
        await page.screenshot({ path: path.join(evidence, 'product.png') });
        await page.locator('[role="dialog"] [data-close]').click();
        await page.locator('[data-run-check="simulator"]').click();
        // Tagging stage is gated by the run-check outcome (readyForTagging:
        // sim passed OR manual override). The simulator check must pass
        // before the catalog card appears; then click through to tagging.
        await page.waitForFunction(async () => {
            try {
                const r = await fetch('/studio-api/pipeline/detail?id=fake');
                const j = await r.json();
                const det = j?.checks_detail?.simulator?.status || '';
                const manual = j?.record?.delivery?.manual_override?.status || '';
                return det === 'passed' || manual === 'passed';
            } catch { return false; }
        }, null, { timeout: 60000 });
        // Advance to tagging via the in-view CTA (server stage follows on confirm-catalog).
        const toTagging = page.getByRole('button', { name: /前往标签与比例定稿/ });
        if (await toTagging.isVisible().catch(() => false)) await toTagging.click();
        await page.waitForTimeout(800);

        // 6. Tagging confirm card (auto-advanced); confirm via docked card.
        // L4: wait positively for a confirm affordance; fail if neither appears.
        await page.locator('[data-confirm-card], [data-confirm-catalog]').first().waitFor({ timeout: 90000 });
        if (await page.locator('[data-confirm-card]').count()) {
            const catalogApprove = page.locator('[data-confirm-card] button', { hasText: '核对定稿信息并入库' }).first();
            await catalogApprove.waitFor();
            await catalogApprove.click();
            await catalogApprove.click();
        } else {
            await page.locator('[data-confirm-catalog]').click();
        }
        // Positively assert archived outcome (heading or 已定稿 marker).
        await page.getByRole('heading', { name: '已定稿出厂铭牌' }).waitFor({ timeout: 30000 }).catch(async () => {
            await page.getByText('已定稿').first().waitFor({ timeout: 15000 });
        });
        await page.screenshot({ path: path.join(evidence, 'marketing.png') });

        await page.goto(base + '#catalog', { waitUntil: 'domcontentloaded' });
        await page.getByRole('heading', { name: '成品壁纸库' }).waitFor();

        // Old deep links still land somewhere sensible.
        await page.goto(base + '#skills', { waitUntil: 'domcontentloaded' });
        await page.getByRole('heading', { name: '技能与自进化中心' }).waitFor();

        assert.deepEqual(errors, []);
        console.log('E2E 验收通过：新对话立项 → 规划确认卡 → 概念图卡 → 实施测试 → 定稿卡 → 成品壁纸库。');
        console.log('截图输出目录：' + evidence);
    } finally {
        if (browser) await browser.close();
        server.kill();
    }
}

main().catch(err => {
    console.error(err);
    process.exitCode = 1;
});
