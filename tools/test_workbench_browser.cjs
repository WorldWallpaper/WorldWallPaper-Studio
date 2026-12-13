// End-to-end Playwright verification of the dialog-converged v2 WorldWallpaper Workbench.
// Path: 新对话立项 → 规划卡确认 → 概念图卡确认 → 实施卡测试 → 定稿卡（对话收敛方案 §7/§8）
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const assert = require('node:assert/strict');
const { chromium } = require(process.env.WWP_PLAYWRIGHT || 'playwright');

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

    const server = spawn(
        process.env.PYTHON || 'python',
        ['tools/wwp_preview.py', '--port', '0', '--no-open', '--demo-dir', data],
        { cwd: root, stdio: ['ignore', 'pipe', 'inherit'] },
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

        browser = await chromium.launch({ channel: process.env.WWP_BROWSER || 'chrome' });
        const page = await browser.newPage({ viewport: { width: 1440, height: 940 }, locale: 'zh-CN' });
        const errors = [];
        page.on('pageerror', err => errors.push(err.message));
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
        await composer.fill('先讨论三个方向：雨夜城市、云端小猫、海边灯塔，哪种更治愈？');
        await page.getByRole('button', { name: '发送', exact: true }).last().click();
        await page.waitForTimeout(2500);
        await composer.fill('做一张适合手机的雨夜城市动态壁纸，顶部给时钟留白，带陀螺仪视差');
        await page.getByRole('button', { name: '发送', exact: true }).last().click();
        // work summary bar + confirm card appear after LLM creates + drafts
        await page.locator('[data-confirm-card]').waitFor({ timeout: 30000 });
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
