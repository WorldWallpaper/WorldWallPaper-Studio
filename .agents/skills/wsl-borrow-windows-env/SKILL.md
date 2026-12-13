---
name: wsl-borrow-windows-env
description: 在 WSL 里跑浏览器验收/Node/Python 工具链时，先考虑借用 Windows 侧已有的 Chrome、node.exe 或模型端点，而不是假定 WSL 缺环境就放弃。触发场景：WSL 里找不到 Chrome/Chromium、node、python 或 playwright，或出现 chrome distribution not found、Remote debugging pipe、EADDRINUSE、模型端点 403/超时等报错时。
---

# WSL 借用 Windows 环境（浏览器验收与工具链）

本技能沉淀 2026-12-14 在 WorldWallPaper-Studio 的 WSL 会话里跑 `tools/test_workbench_browser.cjs` 时摸清的本机事实与走通的方法。核心原则：**WSL 里缺工具不等于本机缺工具——先查 Windows 侧（`/mnt/c/...`），用 CDP/端口/IPC 这类跨界协议桥接，而不是在 WSL 里反复试注定失败的直启方式。**

## 一、先实地核对，不要凭印象下结论

在动手前用一条命令把四类工具的位置都验清（本机实测如下，后续会话以实际输出为准）：

```bash
which google-chrome chromium chromium-browser node python python3
ls /opt/google/chrome/chrome ~/.cache/ms-playwright 2>&1 | head
ls "/mnt/c/Program Files/Google/Chrome/Application/chrome.exe"
ls /mnt/d/node.js/node.exe && /mnt/d/node.js/node.exe --version
```

本机已确认的事实（2026-12-14）：

- WSL 里**没有** Linux 版 Chrome/Chromium（`/opt/google/chrome` 不存在、`which` 为空、Playwright 缓存为空）——走默认 `channel: 'chrome'` 必然报 `chrome distribution not found at /opt/google/chrome/chrome`。
- Windows 侧 **有** Chrome：`C:\Program Files\Google\Chrome\Application\chrome.exe`，版本 158.0.8127.108。
- WSL 里**没有** Linux `node` 在 PATH 上（`which node` 为空）；但有 `bun`（`~/.bun/bin/bun`，1.4.4）可跑 JS，也存在已缓存的 Linux node：`/tmp/node-v22.21.1-linux-x64/bin/node`（该路径在 `tools/workbench/agent_gateway.py` 的 `_find_node()` 候选列表里）。Windows 的 `/mnt/d/node.js/node.exe`（v22.16.0）也能跑，但**不能**被 Linux 侧 Playwright 当驱动直启 chrome.exe（见下）。
- Python：仓库 `.venv/bin/python`（3.12.3，含 cryptography/PIL 依赖）可用；系统 `python3` 缺 PIL，不要用它起服务。

## 二、浏览器：用 CDP over TCP，不要用 executablePath 直启

**不要**在 Linux 进程里用 `executablePath` 指向 `/mnt/c/.../chrome.exe` 直启。实测报错：`Remote debugging pipe file descriptors are not open` + `exitCode=13`，因为跨 OS 的 `--remote-debugging-pipe` 文件描述符传不过去。

走通的方法是 **CDP over TCP**：

1. 用 Windows 侧的 chrome.exe 以调试端口拉起（WSL 里通过 interop 直接执行 .exe 即可）：

   ```bash
   "/mnt/c/Program Files/Google/Chrome/Application/chrome.exe" \
     --headless=new --disable-gpu --no-sandbox \
     --remote-debugging-port=9223 --remote-debugging-address=0.0.0.0 \
     --user-data-dir='C:\wwp-e2e-cdp-profile' about:blank
   ```

2. 验证端点可达：`curl -s http://127.0.0.1:9223/json/version` 能返回 Browser/Protocol-Version 即通（WSL 与 Windows 共享 localhost 时走 127.0.0.1；若不通可改用 WSL 的 eth0 地址，`ip addr show eth0` 查）。

3. Linux 侧脚本把启动方式从 `chromium.launch({channel:'chrome'})` 换成 CDP 接入，页面/断言逻辑一字不动：

   ```js
   const cdpUrl = process.env.WWP_CDP_URL || 'http://127.0.0.1:9223';
   browser = await chromium.connectOverCDP(cdpUrl);
   ```

仓库里已有同类先例可参照：`tools/test_final_probe.cjs`、`tools/test_layout_probe.cjs` 用写死的 Windows chrome.exe 路径（Windows node 驱动时可用）；`tools/test_choicecard_e2e.cjs` 用环境变量 `WWP_CHROME` 指向可执行文件路径。主验收脚本 `tools/test_workbench_browser.cjs` 默认走 `channel`，在 WSL 里需要上面这层 CDP 适配（或等其支持 `WWP_CHROME` 环境变量后再直跑）。

## 三、验收脚本的其余环境垫脚石

- **Python**：脚本用 `process.env.PYTHON || 'python'` 起演示服务（`tools/test_workbench_browser.cjs:24-28`）；WSL 里没有 `python` 命令会 ENOENT。传 `PYTHON=<repo>/.venv/bin/python` 即可。后端服务本身留在 Linux 侧跑（不要让 Windows python 去跑，它缺 cryptography）。
- **JS 运行时**：用 `bun <script>.cjs` 跑验收副本；Playwright 从仓库 `tools/node_modules/playwright` 解析（副本里把 `require('playwright')` 显式指到该绝对路径，或设 `WWP_PLAYWRIGHT`）。
- **Hub 样例**：脚本默认找同级 `WorldWallPaper-Hub`（`path.resolve(root,'..','WorldWallPaper-Hub')`），本机该目录存在（含 `samples/cloud_cat.wwp.webp`、`tools/cloud_cat_src/`），无需额外处理；不在同级时用 `WWP_HUB_ROOT` 覆盖，路径填绝对路径。
- **截图证据**：用 `WWP_EVIDENCE` 指定输出目录，避免写进仓库。

## 四、sidecar 端口冲突：新实例用干净端口

工作台的 agent 网关（`tools/workbench/agent_gateway.py`）会拉起本机 Pi sidecar（默认端口 4319）。若已有旧实例占着 4319 且记着另一实例的 token，新网关会与它不匹配、页面一直“发送中”。处理：给本次验收的服务进程设 `WWP_AGENT_SIDECAR_PORT=<空闲端口如9323>`，网关会用该端口新起一个干净 sidecar（日志在 `/tmp/wwp-agent-sidecar-<port>.log`）。不要去杀用户正在用的 4319 实例。

健康自检（先于浏览器）：

```bash
curl -s http://127.0.0.1:<port>/agent/health   # 期望 ok:true + model + token_hint
```

## 五、验证到哪一步，如实定性

2026-12-14 实测结论（供后续比对，不要把未跑完说成通过）：

- **链路已通的部分**：Windows Chrome 158 经 CDP 接入后，页面能打开、`#chat` 能落地到对话页、第一条消息能填入并发出。浏览器这层不再是阻塞项。
- **未跑完的真正原因**：首轮对话卡在模型服务。本机 `~/.codex/config.toml` 指向 `https://sub.omniai.cc/v1`（model `gpt-6.3-astra`），Python 侧 `GET /v1/models`、`POST /v1/responses` 均返回 HTTP 403（error code 1010）；用 Node 网络栈直连同一端点 20 秒超时。故 `agent_gateway/prompt` 的首轮 LLM 回合无法完成，完整 E2E（规划确认→概念图→实施→定稿）未执行。**这是外部模型端点不可用，与前端改动无关。**

遇到同样的 first-turn 卡死，先分层定位再下结论：

1. 浏览器层通不通：`curl /json/version` + 页面能否落地（见上）。
2. 网关/sidecar 层：`agent_gateway/health` 是否 ok；sidecar 日志 `/tmp/wwp-agent-sidecar-<port>.log` 有无 EADDRINUSE。
3. 模型层：用最小请求直连端点（GET `/v1/models` 或一条极短 POST），把状态码/超时原样记录。假模型 `WWP_AGENT_FAKE_MODEL=1` 可用于隔离验证网关↔sidecar↔Python 工具链，但单实例会话建立可能很慢（实测 >50s 未 settle），不要据此宣称验收通过。

只有三层都通、且脚本完整跑到结尾输出验收通过，才可宣称浏览器验收通过；否则把卡点层级和原始报错写进证据文件（如 `docs/workbench/state-layer-evidence.json` 的 browser 门），并给出复跑条件（修好模型凭据/端点后重跑）。

## 六、收尾

- 用完后关掉自己拉起的 Chrome 调试进程（按命令行里的 `--remote-debugging-port` 与用户数据目录识别，不要误杀用户自己开的浏览器）。
- 不要改验收脚本的断言来绕过失败；副本放临时目录，原脚本零改动。
