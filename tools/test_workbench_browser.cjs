// End-to-end Playwright verification of the streamlined v2 WorldWallpaper Workbench.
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

        // 1. Pipeline Hub
        await page.goto(base + '#pipeline', { waitUntil: 'domcontentloaded' });
        await page.locator('h3').first().waitFor();
        await page.screenshot({ path: path.join(evidence, 'today.png') });

        // 2. Trends -> Adopt a trend into Pipeline
        await page.goto(base + '#trends', { waitUntil: 'domcontentloaded' });
        await page.locator('button[data-act="adopt"]').first().waitFor();
        await page.screenshot({ path: path.join(evidence, 'trends.png') });
        await page.locator('button[data-act="adopt"]').first().click();

        // 3. Step 1: Planning & Structured Attributes + Floating AI Tabbed Chat Drawer
        await page.locator('[data-approve-plan]').waitFor();
        await page.locator('[data-open-drawer]').waitFor();
        await page.locator('[data-open-drawer]').click();
        await page.locator('.pl-chat-drawer').waitFor();
        await page.locator('[data-new-thread]').click();
        await page.locator('textarea[name="chat_message"]').fill('增加陀螺仪重力视差与 16:9 横屏适配，主体下移留出顶部时钟区');
        await page.locator('.pl-drawer-composer button[type="submit"]').click();
        await page.locator('.pl-change-badge').first().waitFor();
        await page.screenshot({ path: path.join(evidence, 'chat_drawer.png') });
        await page.locator('[data-close-drawer]').click();
        await page.locator('[data-open-drawer]').waitFor();

        await page.locator('[data-pick-cat="治愈萌宠"]').click();
        await page.locator('[data-pick-style="手绘水彩插画"]').click();
        await page.locator('input[name="title"]').fill('云端小猫 · 全流程演练');
        await page.locator('input[name="subtitle"]').fill('踩在桌面图标上打盹与跳跃的水彩三花猫');
        await page.screenshot({ path: path.join(evidence, 'review.png') });
        await page.locator('[data-approve-plan]').click();

        // 4. Step 2: Concept Art with Desktop Clock & Icon Overlay
        await page.locator('[data-approve-concept]').waitFor();
        const conceptArt = path.join(hub, 'tools', 'cloud_cat_src', 'bg_sky_clouds.webp');
        await page.getByText('手动接管选项').click();
        await page.locator('input[data-upload-concept="概念图"]').setInputFiles(conceptArt);
        await page.locator('.pl-phone-frame img').first().waitFor();
        await page.screenshot({ path: path.join(evidence, 'references.png') });
        await page.locator('[data-approve-concept]').click();

        // 5. Step 3: Implementation & Automated Multi-Aspect Simulator Check
        await page.getByRole('heading', { name: '1. 编译打包与验签' }).waitFor();
        await page.locator('input[data-upload-pkg]').first().setInputFiles(path.join(hub, 'samples', 'cloud_cat.wwp.webp'));
        await page.locator('[data-play-pkg]').waitFor();

        // Open interactive simulator modal & verify context bus
        await page.locator('[data-play-pkg]').click();
        const preview = page.frameLocator('iframe.pl-sim-frame');
        await preview.locator('#wallpaper[src*="/scene/"]').waitFor();
        await preview.locator('#stage-status[data-state=ready]').waitFor();
        await preview.locator('#next').click();
        await preview.locator('#page-number').filter({ hasText: '2 / 3' }).waitFor();
        await page.screenshot({ path: path.join(evidence, 'product.png') });
        await page.locator('[role="dialog"] [data-close]').click();

        // Run automated 4-aspect simulator smoke test!
        await page.locator('[data-run-check="simulator"]').click();

        // 6. Step 4: Pre-Marketing Aspect Ratio & Tag Sign-off (auto-advanced!)
        await page.locator('[data-confirm-catalog]').waitFor({ timeout: 90000 });
        const featureInput = page.locator('input[data-add-tag="features"]');
        await featureInput.fill('桌面图标互动');
        await featureInput.press('Enter');
        await page.screenshot({ path: path.join(evidence, 'handoff.png') });
        await page.locator('[data-confirm-catalog]').click();

        // 7. Step 5: Archived Plaque & Marketing Reserve + Catalog Gallery
        await page.getByRole('heading', { name: '已定稿出厂铭牌' }).waitFor();
        await page.screenshot({ path: path.join(evidence, 'marketing.png') });

        await page.goto(base + '#catalog', { waitUntil: 'domcontentloaded' });
        await page.getByRole('heading', { name: '成品壁纸库' }).waitFor();
        await page.getByText('云端小猫 · 全流程演练').waitFor();
        await page.screenshot({ path: path.join(evidence, 'storefront.png') });

        await page.goto(base + '#skills', { waitUntil: 'domcontentloaded' });
        await page.getByRole('heading', { name: '技能与自进化中心' }).waitFor();
        await page.getByText('EVO-001').waitFor();

        assert.deepEqual(errors, []);
        console.log('E2E 验收通过：热点立项 → 结构化属性规划 → 概念图叠加桌面预览 → 自动四比例模拟器实测 → 标签与比例定稿归档 → 成品壁纸库。');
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
