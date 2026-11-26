# WorldWallpaper 本地创作工作台

双击 Windows 下的 `tools/preview.cmd`，在[本地创作工作台](http://127.0.0.1:8765/)体验从「选题立项」到「定稿入库」的自动化流水线。按工具栏「刷新」同步本地项目状态。服务仅监听本机回环地址，关闭终端即停止。

```powershell
python -m pip install cryptography Pillow
Push-Location tools
npm ci
Pop-Location
python tools/wwp_preview.py
```

需要 Python 3.11+ 与桌面浏览器。参考视频抽帧需要 PATH 上的 FFmpeg 与 FFprobe，AI 自动规划与概念图生成默认使用本机已登录的 Codex CLI（或 Ollama / 兼容图像服务）。默认端口占用时可运行 `tools\preview.cmd --port 8766`。

---

## 核心设计理念：人只做主观拍板，AI 与自动化包办客观执行

工作台收拢为 3 个核心视图（**创作流水线**、**灵感与热点**、**成品壁纸库**），每款壁纸从诞生到定稿共用**单一作品编号 (`<wallpaper_id>`)** 与五步闯关流程：

1. **选题立项（主观介入）**：在流水线顶部或「灵感与热点」页直接输入一句话创意（支持顺手贴入 B 站 / 小红书 / 网页参考链接），或从 ArtStation、B 站、Steam、ESPN 热点卡片一键点「选为选题立项」。
2. **① 规划与属性（AI 自动起草 + 页底半幅对话修改）**：立项后无需填长表，系统自动选定渲染技术栈、题材、艺术风格、交互模式、六路情境能力与目标适配画幅比例，并起草构图、动态与分镜。你可点按胶囊微调属性、行内改字，或随时点击**页底悬浮按钮「✦ AI 对话修改」**呼出半幅多标签页对话抽屉——用标签页切换/新建不同修改线程，实时查看 AI 的执行步骤、流式修改过程与前后对比摘要。确认后点击「确认规划，生成概念图」。
3. **② 概念图确认（主观核对画面）**：自动调用项目概念图 Skill 生成竖屏概念图与关键动作图。页面内置**「叠加模拟时钟与桌面图标层」**开关，直观核对遮挡与留白；也可通过「手动接管」上传本地画稿。点击「确认画面，开始编码实施」自动启动独立 Git 工作树编码打包。
4. **③ 实施与自动测试（全客观自动化 + 手动旁路）**：
   - **零手工验收表单**：产出 `.wwp.webp` 签名包后，自动运行桌面 Chrome 多比例冒烟测试（`9:20`、`9:16`、`1:1`、`20:9` 截图 + 翻页 + 暂停恢复 + 零脚本异常）。
   - **Android 真机自动热投递实测**：连接开启 USB 调试的手机后，无需手工预装同 SHA 包，工作台通过 `adb` 将单个 `.wwp.webp` 热投递至调试目录 `files/dev_wallpapers/`、直达打开 `PreviewActivity`，自动采样 `logcat` 与实机截图。同时保留「仅推送到手机亲自把玩」「扫描本地包」「人工确认通过」等手动通道。
5. **④ 标签与比例定稿 → ⑤ 市场运营（预留）**：在进入运营前，对照实测截图一屏勾选正式支持的画面比例，并核对/增删多维标签（艺术风格、题材分类、互动卖点、情绪氛围），点击「定稿入库」自动归档至 `samples/<id>.wwp.webp` 与 `studio/checks/<sha>/catalog.json`。第 5 步预留干净的「视频与商品图工坊」插槽。

---

Studio 与 Hub 的同级检出方式、自定义路径及 Android 宿主位置见[启动与仓库布局](../README.md)。下文的 `samples/` 位于 Hub。

## 项目文件约定（v2 统一档案）

| 位置 | 用途 |
| --- | --- |
| `studio/wallpapers/<id>.json` | 单一壁纸全生命周期档案（立项来源、结构化属性、规划、概念图、当前交付包摘要、定稿标签与适配比例）。 |
| `studio/wallpapers/assets/<id>/`、`handoffs/<id>/` | 内容哈希命名的参考画面、概念图、动作图与开发交接规格单。 |
| `studio/trends/{feed,settings,decisions}.json`、`thumbs/` | 每日多源热点采样、AI 创意提案与人工立项/忽略记录。 |
| `studio/deliveries/<id>/<sha>.wwp.webp` | 开发与验证阶段的签名包缓存。定稿入库后正式提升至 `samples/<id>.wwp.webp`。 |
| `studio/checks/<sha>/` | 按包 `SHA-256` 绑定的模拟器多比例实测截图、真机实测截图与 `catalog.json` 定稿铭牌。 |
| `.agents/skills/<name>/SKILL.md` | 左下角「工序技能配置」可查阅或修改项目内置技能。 |

若需从历史旧版目录（`studio/topics/`）一次性迁移至 v2 档案格式，可执行：

```powershell
python tools/migrate_studio_v2.py
```

---

## 自动化回归与桌面全链路复验

运行后端单元回归与预览模型测试：

```powershell
python -m unittest discover -s tools -p "test_*.py"
node --test tools/preview/model.test.mjs
```

运行完整桌面浏览器端到端验收（覆盖热点立项 → 属性规划 → 概念图时钟图标叠加预览 → 四比例模拟器自动实测 → 标签与比例定稿入库 → 成品库展示）：

```powershell
$env:PYTHON = (python -c "import sys; print(sys.executable)")
node tools/test_workbench_browser.cjs
```

实测界面快照：[创作流水线](workbench/today.png) · [灵感与热点](workbench/trends.png) · [规划与结构化属性](workbench/review.png) · [概念图桌面叠加预览](workbench/references.png) · [桌面交互模拟器](workbench/product.png) · [标签与画面比例定稿](workbench/handoff.png) · [出厂铭牌与运营预留](workbench/marketing.png) · [成品壁纸库](workbench/storefront.png)。
