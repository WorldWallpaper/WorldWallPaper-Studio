// Headless run of a signed delivery through the same simulator used by the workbench, including motion & scroll telemetry.
const fs = require('node:fs');
const path = require('node:path');
const {chromium} = require(process.env.WWP_PLAYWRIGHT || 'playwright');

async function run() {
    const [url, output] = process.argv.slice(2);
    const expected = new URL(url).searchParams.get('scene');
    // WWP_CHROME passthrough (canonical WSL shape): headless-shell path
    // so the workbench simulator does not depend on a system Chrome install.
    const browser = process.env.WWP_CHROME
        ? await chromium.launch({executablePath:process.env.WWP_CHROME, args:['--no-sandbox']})
        : await chromium.launch({channel:process.env.WWP_BROWSER || 'chrome'});
    try {
        const page = await browser.newPage({viewport:{width:1350,height:980}});
        const errors = [];
        page.on('pageerror', e => errors.push(e.message));
        await page.goto(url);
        await page.waitForFunction(key => {
            const frame = document.querySelector('#wallpaper');
            return frame?.getAttribute('src')?.startsWith('/scene/'+key+'/') &&
                   document.querySelector('#stage-status')?.dataset.state === 'ready';
        }, expected, {timeout:25000});

        const sizes = [];
        for (const size of ['360x800','360x640','600x600','800x360']) {
            await page.selectOption('#viewport',size);
            const [w,h] = size.split('x').map(Number);
            const scene = page.frames().find(f=>new URL(f.url()).pathname.startsWith('/scene/'+expected+'/'));
            if (!scene) throw Error('目标包未进入模拟器');
            await scene.waitForFunction(([w,h])=>innerWidth===w && innerHeight===h,[w,h]);
            await page.locator('[data-mode=inspect]').click();
            if (size === '360x800') {
                await page.waitForTimeout(180);
                await page.locator('#wallpaper').screenshot({path:path.join(output,'idle_a.png')});
                await page.waitForTimeout(1350);
                await page.locator('#wallpaper').screenshot({path:path.join(output,'idle_b.png')});
            }
            await page.locator('#wallpaper').screenshot({path:path.join(output,size+'.png')});
            await page.locator('[data-mode=home]').click();
            sizes.push(size);
        }

        // Measure page-scroll visual delta at 360x800 (both mid-gesture swipe and landed page 2)
        await page.selectOption('#viewport','360x800');
        const sceneFrame = page.frames().find(f=>new URL(f.url()).pathname.startsWith('/scene/'+expected+'/'));
        if (sceneFrame) {
            await sceneFrame.waitForFunction(()=>innerWidth===360 && innerHeight===800);
        }
        await page.evaluate(() => {
            const l = document.querySelector('#launcher');
            if (l) l.style.visibility = 'hidden';
        });
        await page.waitForTimeout(120);
        await page.locator('#wallpaper').screenshot({path:path.join(output,'scroll_base.png')});

        // Perform a horizontal drag across the phone screen to trigger real continuous wwpPageScroll / swipe
        const box = await page.locator('#screen').boundingBox();
        if (box) {
            const cy = box.y + box.height * 0.52;
            const startX = box.x + box.width * 0.82;
            const midX = box.x + box.width * 0.34;
            const endX = box.x + box.width * 0.16;
            await page.mouse.move(startX, cy);
            await page.mouse.down();
            await page.mouse.move((startX + midX) / 2, cy, {steps: 5});
            await page.mouse.move(midX, cy, {steps: 5});
            await page.waitForTimeout(90);
            await page.locator('#wallpaper').screenshot({path:path.join(output,'scroll_mid.png')});
            await page.mouse.move(endX, cy, {steps: 4});
            await page.mouse.up();
        } else {
            await page.click('#next');
        }
        await page.locator('#page-number').filter({hasText:'2 / 3'}).waitFor({timeout:5000}).catch(async () => {
            await page.click('#next');
            await page.locator('#page-number').filter({hasText:'2 / 3'}).waitFor({timeout:5000});
        });
        await page.waitForTimeout(280);
        await page.locator('#wallpaper').screenshot({path:path.join(output,'scroll_landed.png')});
        await page.evaluate(() => {
            const l = document.querySelector('#launcher');
            if (l) l.style.visibility = '';
        });

        await page.click('#pause');
        await page.locator('#stage-status[data-state=idle]').waitFor();
        await page.click('#pause');
        await page.locator('#stage-status[data-state=ready]').waitFor();
        if (errors.length || await page.locator('#error-count').isVisible()) throw Error(errors[0] || '模拟器记录到场景异常');
        fs.writeFileSync(path.join(output,'sizes.json'), JSON.stringify(sizes));
    } finally { await browser.close(); }
}
run().catch(err=>{console.error(err.message);process.exitCode=1;});
