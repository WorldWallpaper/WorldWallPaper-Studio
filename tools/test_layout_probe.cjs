// Layout probe for §10.1/A17: inner timeline scrolls, window.scrollY stable,
// composer visible. Serves the freshly built dist from C:\wwp-build via a
// tiny static server rooted at that dir (dist assets under /assets).
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('C:\\wwp-build\\node_modules\\playwright');

const ROOT = 'C:\\wwp-build\\workbench\\dist';
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml' };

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
  const page = await browser.newPage({ viewport: { width: 1440, height: 940 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.route('**/studio-api/**', async (route) => {
    const u = route.request().url();
    const reply = (obj) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(obj) });
    if (u.includes('session')) return reply({ demo: true, request_token: 'probe' });
    if (u.includes('pipeline/list')) return reply({ items: [] });
    if (u.includes('pipeline/conversations')) return reply({ items: [] });
    if (u.includes('pipeline/workspace')) return reply({ workspace_id: 'probe', label: 'Probe' });
    if (u.includes('skills/list')) return reply({ items: [] });
    if (u.includes('pipeline/detail')) return reply({ id: 'wpprobe', token: 't', stage: 'planning', stage_label: '规划', version: 1, cover_url: '', thread_running: false, record: { id: 'wpprobe', version: 1, stage: 'planning', origin: { kind: 'idea', idea: '', trend_id: '' }, attributes: { render_stack: '', scene_type: '', art_style: '', category: '', interaction_mode: '', capabilities: [], target_aspects: ['9:16'], mood: '', requires_action_image: false }, plan: { title: '探针作品', subtitle: '', composition: '', motion: '', storyboard: '', linkages: [], references: [] }, plan_digest: '', concepts: [], jobs: { draft: { status: 'idle' }, concept: { status: 'idle' }, build: { status: 'idle' } }, delivery: { sha: '', path: '', size_bytes: 0, verified: false, manifest: {}, manual_override: { status: '', note: '', at: '' } }, catalog: { confirmed: false, supported_aspects: [], aspect_note: '', tags: { style: [], subject: [], features: [], mood: [] }, archived_paths: [] }, threads: [], pending_queue: [], interaction_drafts: {}, updated: '' }, pending_interactions: [], checks_detail: { simulator: {}, device: {} }, reference_frames: {}, marketing_files: [], taxonomy: { stages: [], render_stacks: [], scene_type: '', interaction_modes: [], capabilities: [], aspects: [], art_styles: [], categories: [], moods: [] }, image_service: { enabled: false, reason: '', model: '', host: '' } });
    return reply({});
  });
  await page.goto(`http://127.0.0.1:${port}/#chat/wpprobe`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(4000);
  try { await page.waitForSelector('[data-timeline="chat"]', { timeout: 8000 }); } catch {}
  await page.waitForTimeout(1000);
  const result = await page.evaluate(async () => {
    const tl = document.querySelector('[data-timeline="chat"]');
    const out = { found: Boolean(tl), pageErrors: [], hash: location.hash, bodyText: document.body.innerText.slice(0, 300) };
    if (!tl) return out;
    // Inject many rows to force overflow.
    for (let i = 0; i < 60; i++) {
      const d = document.createElement('div');
      d.textContent = '探针行 ' + i + ' ' + 'x'.repeat(40);
      d.style.cssText = 'padding:8px;border:1px solid #ccc;margin:4px 0';
      tl.appendChild(d);
    }
    await new Promise((r) => setTimeout(r, 300));
    out.scrollHeight = tl.scrollHeight;
    out.clientHeight = tl.clientHeight;
    out.overflow = tl.scrollHeight > tl.clientHeight;
    out.winScrollBefore = window.scrollY;
    tl.scrollTop = tl.scrollHeight;
    await new Promise((r) => setTimeout(r, 300));
    out.atBottom = Math.abs(tl.scrollHeight - tl.scrollTop - tl.clientHeight) < 4;
    out.winScrollAfterInnerScroll = window.scrollY;
    const ta = document.querySelector('textarea[aria-label="输入消息"]');
    out.textareaVisible = Boolean(ta && ta.getBoundingClientRect().bottom <= window.innerHeight && ta.getBoundingClientRect().top >= 0);
    out.textareaRect = ta ? { top: Math.round(ta.getBoundingClientRect().top), bottom: Math.round(ta.getBoundingClientRect().bottom), vh: window.innerHeight } : null;
    // Ctrl+End in timeline restores follow (code path exists; stick state via scroll metrics).
    tl.focus();
    tl.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', ctrlKey: true, bubbles: true }));
    await new Promise((r) => setTimeout(r, 300));
    out.winScrollAfterCtrlEnd = window.scrollY;
    return out;
  });
  console.log(JSON.stringify({ result, pageErrors: errors.slice(0, 5) }, null, 2));
  await browser.close();
  server.close();
})().catch((e) => { console.error('PROBE_FAIL', e.message); process.exit(1); });
