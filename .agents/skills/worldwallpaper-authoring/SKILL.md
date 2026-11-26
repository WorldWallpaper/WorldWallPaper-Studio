---
name: worldwallpaper-authoring
description: >-
  End-to-end authoring guide, architecture decision tree, and mobile performance playbook
  for creating WorldWallpaper (.wwp.webp / WWPK v2) interactive Android live wallpapers.
  Use when designing, building, optimizing, packaging, or debugging 2.5D illustrated particle
  wallpapers, Three.js + custom GLSL post-processing 3D scenes, native OpenGL ES 3.0 parametric
  scenes, or Filament glTF 3D dioramas for Android WallpaperService.
---

# WorldWallpaper 制作与优化指南（Skill）

本 Skill 沉淀了 **WorldWallpaper**（`.wwp.webp` / `WWPK v2` 单文件加密交互动态壁纸）的**端到端引导式创作流程**、多风格渲染选型、情境联动规范与移动端性能优化方法论。
> 项目级架构、宿主桥接契约与代码修改规范请同步参阅仓库根目录 [AGENTS.md](../../../AGENTS.md)。

---

## 零、交互式需求引导工作流（先对齐，再出图，后编码）

当用户想制作一款新壁纸时，**不要直接闷头写代码**——先通过以下 6 步结构化引导帮用户明确壁纸的完整属性蓝图：

### Step 1：主题、主角与全比例构图安全区（响应式适配）
引导用户明确画面的空间分工，**不锁死单一屏幕比例**（需同时兼容常见直板竖屏、折叠屏方屏及横屏平板）：
- **顶部安全区（约上 20%）**：留白衬托时钟/状态栏的区域放什么？（如星空、月晕、淡彩云层、远景天际线）
- **中部核心区（约中 55%）**：主视觉与桌面图标共存区放什么？（如城堡与巨龙、图标活动空间、纵深街景）
- **底部承托区（约下 25%）**：承托 Dock 栏的视觉基座是什么？（如粉色厚涂大云朵、湿润反光路面、海面/草地）
- **适配原则**：所有交互坐标、图标碰撞与角色定位统一使用 `0..1` 归一化坐标并按实时 `W / H` 动态计算；2D 背景底图采用等比 `cover` 裁切防拉伸，3D/像素管线按实时宽高比动态推导视场与内部像素网格。

### Step 2：艺术风格与动画形态（Art Direction）
引导用户明确视觉语言（WorldWallpaper 是全风格画布，不限于 3D）：
- **2D 插画 / 厚涂 / 水彩 / 扁平剪影**：背景用高质感离线 WebP 底图，**角色动作优先用序列帧 Sprite Sheet（而非程序拼几何体）**，保证风格统一。
- **3D 像素高斯泼溅**：使用 `@shapeshift-labs/ink-studio`（如《龙踞王城》）。
- **赛璐璐 3D / 透视错觉**：使用 Three.js + 自定义 GLSL 后处理（如《视角之外》）。
- **2.5D 矢量粒子 / 极简几何**：使用原生 `HardwareRenderer` 或 GLES 3.0（如《望星》）。

### Step 3：壁纸情境联动能力勾选（`capabilities` 五选 N）
询问用户是否需要接入软件层的 5 路真实世界数据（不需要则全不选，保持纯粹艺术表现）：
- [ ] `time` — 随本地真实时间与太阳高度角变化昼夜天色/灯光
- [ ] `media` — 随手机当前播放音乐（网易云/QQ/Spotify 等）联动封面、主色与 BPM 律动
- [ ] `weather` — 随所在地实时天气切换晴/多云/雨/暴风雨/雪/雾
- [ ] `alert` — 随所在地极端天气自动展示四级灾害预警视觉提示
- [ ] `layout` — 自动识别桌面图标与小组件真实位置，支持碰撞、攀爬、避让或挪开即时反应

### Step 4：操作与交互矩阵（Interaction Matrix）
区分**普通桌面态**与**隐藏桌面态（双击进入独立世界）**明确交互反馈：
- **桌面态交互**：
  - 点击可达空白处 / 图标 / 角色时如何反应？（如走过去、跳上去、蹭蹭手指）
  - 点击不可达高空时如何反应？（如转身抬头张望）
  - 桌面翻屏时如何反应？（如切换机位、风吹粒子、高处角色惊吓跌落）
  - 拖动/挪走角色脚下图标时如何反应？（如实时同步并掉落，且拖其他图标不误触）
- **隐藏桌面态（`InspectOverlayActivity`）**：
  - 支持 360° 环绕旋转 / 缩放，还是只保留纯手指互动？
  - 若壁纸启用了 `layout`，隐藏桌面后**必须自动屏蔽不可见的图标碰撞**，只保留手指交互。

### Step 5：先确认规划和参考，再生图，最后确认制作

1. 按 [AGENTS.md 的逐款评审流程](../../../AGENTS.md#选题后先审方案) 提交文字规划、已有作品参考及文字分镜，说明每件参考要借鉴什么。等用户明确确认具体款式的规划和参考。
2. 只为通过第一轮的款式生成手机竖屏概念图及必要的动作图，叠加时钟和图标交用户评审。
3. 用户明确确认该款概念图后，再基于 main 开独立制作分支、工作树和会话，开始正式素材制作、编码和打包。

### Step 6：动态自检、真机验收与向 `main` 提交 PR（Self-Verification & PR Gate）
- **序列帧 / 3D 多态自检**：凡含行走/抖毛/循环动作的序列帧图集或 3D 多状态场景，打包前必须用 Python + `ffmpeg` 或无头浏览器渲染实走视频/多态快照由 Agent 亲自审看（核对四肢交替、尾巴连贯性、统一缩放无大小跳变、连通域去杂点、3D 骨骼与穿模）。
- **真机实测**：打包 `wwp_pack.py verify` → 编译安装 → 真机截屏视觉核验 + `logcat` 零报错。
- **用户确认后提交 PR**：开发过程中仅在功能分支提交；**必须等待用户明确验收确认完成后**，再将功能分支推送到远端（`git push -u origin feat/wallpaper-<wallpaper_id>`）并向 `main` 分支发起 Pull Request（如 `gh pr create --base main --head feat/wallpaper-<wallpaper_id>`）。

---

## 一、先选对渲染路线：四种场景选型决策树

不要试图用一种渲染器硬做所有风格——选错渲染管线会导致画质千差万别（例如用静态 glTF 硬做动漫赛璐璐+墨线+速度线，永远达不到自定义 GLSL 的效果）。

| 场景类型 | 对应 `scene_type` | 典型视觉风格与案例 | 核心优势 | 单文件体积 | 切忌踩坑 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **A. 2.5D 插画 / 粒子 / 触控物理** | `star_signal_2d5`<br>`lua_canvas_2d5` | 矢量星光流、光效、LED 看板、手指划散/翻屏风吹（如《星光信号》） | 极小体积、原生 `HardwareRenderer + RenderNode` 60-120fps、触控物理极丝滑 | `5–30 KB` | **严禁**用 CPU `Bitmap` + `glTexSubImage2D` 每帧传全屏图（10MB/帧必卡顿发热）；**严禁**在多引擎 App 中直接用 `Surface.lockHardwareCanvas()`（切壁纸必卡死） |
| **B. 动漫插画 3D / 多通道 GLSL / 视觉错觉** | `webgl_shader` | 赛璐璐阶梯明暗、深度+法线+色差手绘墨线、积水反射、速度线甩镜（如《视角之外 · 城市透视错觉》） | 100% 还原桌面 WebGL2 + 自定义 GLSL 视觉效果，生态最丰富，支持 Three.js + 任意后处理 Shader | `400 KB–2 MB` | 必须使用 **2K 静态城景缓存 (`staticCachedRT`) + 深度遮挡动态层 (`dynRT`) + 预分配 `0.5x` 甩镜缓冲**，否则必然发糊或发烫 |
| **C. 极简参数化几何 / 建筑线框 / 矢量 3D** | `parametric_city_gles` | 参数化中空多边形、算法隐藏面剔除、极简赛博几何、纯 GLSL 程序化纹理 | 原生直绘物理分辨率 + 4x 免费 tile MSAA、冷启动 `< 0.7s`、无 WebView 内存占用 | `50–500 KB` | 不适合需要大量精细小物件（雨棚、空调外机、3D 人物、立体招牌）的复杂插画场景 |
| **D. 写实 PBR 3D 静态微缩模型** | `filament_glb` | 低多边形微缩建筑、真实光照金属/玻璃材质、环绕观赏 | Google Filament 移动端 PBR 渲染成熟、glTF 2.0 标准资产易导入 | `100 KB–3 MB` | 无法实现自定义屏幕空间手绘墨线、自定义 FBM 云层、动漫速度线与动态模糊后处理 |

---

## 二、各类壁纸的制作标准流程

### 情况 1：2.5D 插画 + 粒子物理壁纸（`star_signal_2d5` / `lua_canvas_2d5`）
1. **静动分层**：将背景天空、静物建筑、路灯光晕等静态元素在初始化时一次性绘制到离屏缓存（`staticBackdropBitmap`），每帧零重绘静态几何。
2. **动态粒子交互物理**：
   - **手指划过划散**：在 `ACTION_MOVE` 记录 `(normX, normY, vx, vy)` 轨迹，对半径内的粒子施加切向推力与径向斥力，并在 `update()` 中用阻尼弹簧回弹聚拢。
   - **翻屏风吹飘散**：监听 `onOffsetsChanged` 的偏移速度 `pageVel`，施加与翻屏同向的风场加速度；停下后通过弹簧系数自然归位。
   - **点击交互**：短按释放新粒子/光波，双击可触发独立查看层或彩蛋。
3. **GPU 硬件直绘（防卡死防掉帧）**：
   - Android 10+ (API 29+) 必须通过 `HardwareRenderer` + `RenderNode` 录制硬件 `RecordingCanvas`（参考 `EglBitmapBlitter.kt`），并在 `detachSurface()` 中显式调用 `setSurface(null)` + `destroy()`，确保切换壁纸时 `BufferQueueProducer` 干净解绑。

---

### 情况 2：高精细 3D 动漫插画 / 视觉错觉壁纸（`webgl_shader`）
1. **离线化与资源压缩**：
   - 将 Three.js (`three.module.js`)、扩展插件、`scene.js`、`index.html` 与立绘贴图全部打进 `.wwp.webp` 的 `WVFS` 虚拟文件系统（Zlib 9 级压缩后 1.3MB JS 仅 ~310KB）。
   - 所有 PNG 角色/广告立绘用 Pillow 等比缩放到最长边 `480px` 并 `quantize(256, FASTOCTREE)`，可将 4MB 贴图压至 `< 300KB` 且观感无损。
   - Android 侧通过 `WebViewClient.shouldInterceptRequest` 拦截 `https://wwp.local/*` 直接从内存 `WwpPackage.entries` 返回（**注意**：图片/二进制 MIME 必须传 `encoding = null`，文本传 `"utf-8"`）。
2. **必须做多比例响应式构图与天际线适配（严禁锁死单一比例！）**：
   - **痛点**：按单一横屏（如 `16:9`）或单一竖屏比例写死构图，换到不同长宽比设备（常见直板机、细长屏、折叠屏方屏或平板横屏）时极易出现上半屏大面积留空、主体被裁切或画面拉伸。
   - **解法**：
     1. 拔高街角主楼、中景地标与远景高楼群，确保在修长竖屏与宽屏下视觉重心都饱满；同时检查所有 `tower()` 的 `wallScreen: false` 避免自动小屏与主巨屏重叠。
     2. 在 `skyAt` 天空着色器里为高仰角构图加入**满月光晕**、加宽暮色云带高度、用 `smoothstep` 绘制**圆形抗锯齿微星**（严禁用 `floor()` 方块像素做星点）。
     3. 按实时 `ASPECT = W / H` 动态计算取景参数（`place(s)`）：
        ```js
        const effW = ASPECT < 1 ? s.W * Math.max(0.52, Math.min(0.62, ASPECT * 1.28)) : s.W;
        const k = ASPECT < 1 ? (s.W / (16 / 9)) / (effW / ASPECT) : 1;
        const effH = ASPECT < 1 ? (-0.54 + (s.H + 1) * k * 0.72) : s.H;
        ```
        保证在各类屏幕比例下都自然维持 **底部承托区 + 中部主视觉区 + 顶部留白区** 的协调层级。
3. **解决“清晰度 vs 发热卡顿”的核心架构（2K 静态缓存 + 动态层深度合成 + 高速甩镜缓冲）**：
   - **静态城景缓存 (`staticCachedRT`)**：镜头停稳时以 **`~930 × 2080`（约 200 万像素）** 一次性烘焙整座静态城市（建筑、阴影、法线、积水光线步进、Bloom、墨线、FXAA）并保留 `nrmRT.depthTexture`。
   - **动态层 3D 深度遮挡合成 (`dynRT` + `composeMaterial`)**：平时静止看壁纸时，隐藏全部静态建筑，每帧只渲染移动物体（行人、电车、雨丝、LED 跑马灯），在片元着色器中比对 `dynD < statD` 做精准前后遮挡（半透明雨丝 `depthWrite=false` 时 `dynD > 0.99995` 直接叠加），平时以 ~33fps 流畅运行。
   - **预分配 `0.5x` 甩镜缓冲 (`transColorRT / transNrmRT / transCompRT`)**：420ms 镜头切换带动态模糊和速度线，渲染到预分配且启动预热过的 `0.5x` 缓冲（像素量减至 1/4，首帧 `< 5ms` 零顿挫），切换结束瞬间自动切回 2K 超清静态缓存。
   - **更多移动端优化细节**：详见 [references/mobile_perf_checklist.md](./references/mobile_perf_checklist.md)。

---

### 情况 3：原生 OpenGL ES 3.0 参数化中空多边形壁纸（`parametric_city_gles`）
1. **中空外壳构建**：每个建筑/结构仅构建外表面（省略底面与内部不可见结构），用 `styleId` + `faceSize` 在片元着色器里用 `fwidth()` 程序化绘制锐利窗户、桁架、斑马线与墨线轮廓。
2. **双重隐藏面剔除**：
   - CPU 侧在镜头变化时遍历面列表，计算 `dot(faceNormal, camPos - faceCenter) > -0.05f` 与视锥前方判定，仅将可见面索引写入 `visibleIbo`。
   - GPU 侧开启 `GLES30.glEnable(GLES30.GL_CULL_FACE)` (`GL_BACK`)。
3. **120Hz 屏幕自适应降频**：动态切换期间满帧 60-120fps，静止匀速巡航时限帧 45fps，防止无谓耗电。

---

### 情况 4：标准 3D 微缩场景（`filament_glb`）
1. 使用 Python (`struct` + `json`) 或 Blender 导出符合 `glTF 2.0 (.glb)` 规范的压缩网格，将漫反射/自发光贴图合并到单张 `2048×2048` 图集以压低 Draw Calls（`≤ 40`）。
2. 在 `detachSurface()` 与 `destroy()` 中必须先调用 `engine.flushAndWait()` 再销毁 `SwapChain`，防止 EGL 异步占用导致切换壁纸黑屏或冻结。

---

## 三、Android 动态壁纸必须遵守的 4 条铁律

1. **翻屏触发手感（落点瞬时触发 + 中间态静默 + 首尾屏不误触）**：
   - 严禁在 `trackingDrag == true`（手指按住拖动中）或处于两屏之间中间态时触发镜头切换。
   - 多页桌面（`0.005f < xOffsetStep < 0.995f`）必须禁用 `ACTION_UP` 的 `!offsetMovedDuringTouch` 兜底，防止用户在首屏/尾屏继续硬滑时误触发动画。
   - 放手后当 `xOffset` 进入目标页 `±4.5% * step` 且目标页 ≠ 上次落位页（`distFromSettled >= 0.45 * step`）时，跳过系统 ~200ms 微幅弹簧拖尾，**立即触发并在同帧调用 `activeScene?.renderFrame()`**，消除“卡一下再动”的延迟感。
2. **切后台 / 熄屏 0.0% 功耗硬控**：
   - 国产 ROM（如 ColorOS/MIUI）在桌面熄屏时不一定回调 `onVisibilityChanged(false)`！
   - 必须同时结合 `isVisible && (powerManager?.isInteractive != false)`，并注册 `ACTION_SCREEN_OFF / ACTION_SCREEN_ON / ACTION_USER_PRESENT` 广播；不可见或熄屏时立刻调用 `window.wwpSetPaused(true)` + `webView.onPause()`（注意：**不要**调用全局静态的 `webView.pauseTimers()`，否则会冻住预览页 WebView）。
3. **单文件 `.wwp.webp` 加密打包与严格验签**：
   - 详见 [references/wwpk_v2_spec.md](./references/wwpk_v2_spec.md)。打包后务必运行 `python tools/wwp_pack.py verify <file>` 验证 `VALID_WWPK_V2` 与性能预算。
4. **真机 ADB 验收规范（Windows PowerShell）**：
   - 截屏严禁用 `adb exec-out screencap -p > a.png`（PowerShell 5.1 会按 UTF-16LE 破坏二进制 PNG），必须先 `adb shell screencap -p /sdcard/Download/x.png` 再 `adb pull`。
   - 验收必须覆盖 6 项：初始画面清晰度与竖屏构图、1→2→3 屏瞬时翻页、尾屏连滑 2 次不误触、半路拖出滑回不误触、首屏左滑顶边不误触、`top` 实测前后台 CPU/内存与 `logcat` 零报错。


---

## 四、可选情境联动开发规范（`WallpaperContext v1`）

情境联动是 **WorldWallpaper 软件层提供的可选能力**——**并非每张壁纸都需要适配**。需要响应真实世界状态的特定壁纸（参考内置测试样板 `samples/context_lab.wwp.webp`），只需按以下标准协议按需订阅即可。

### 1. 在 `manifest.json` 中声明支持的能力
```json
"capabilities": ["time", "media", "weather", "alert", "layout"]
```
只写本壁纸实际用到的通道即可；不需要联动的纯艺术壁纸直接省略该字段。

### 2. WebGL / Canvas 壁纸标准接入模板（零冷启动竞争）
由于 Chromium `<script type="module">` 异步执行可能晚于 `onPageFinished`，**必须同时支持同步初始拉取与实时推送双通道**：
```js
// 1) 实时推送入口（软件在状态变化时调用）
window.wwpUpdateContext = (ctx) => applyContext(ctx);

// 2) 冷启动同步水合（保证首帧即拿到最新上下文，绝不丢失）
let initialCtx = window.__wwpPendingContext || null;
if (!initialCtx && window.WwpHost && window.WwpHost.getInitialContextJson) {
  try {
    const raw = window.WwpHost.getInitialContextJson();
    if (raw) initialCtx = JSON.parse(raw);
  } catch (_) {}
}
if (initialCtx) applyContext(initialCtx);
```
> 若场景使用 `window.city` 代理对象封装 `runtime`，**务必**把 `updateContext(ctx)` 转发暴露出来。

### 3. 五路数据通道字典（`WallpaperContext v1`）

| 通道 | 字段 | 取值与含义 | 推荐视觉玩法 |
| :--- | :--- | :--- | :--- |
| **时间 (`time`)** | `enabled`, `hour` (`0..24`), `phase` (`dawn/day/golden/dusk/night`), `sunElevation` (`-1..1`), `dayFactor` (`0..1`), `warmth` (`0..1`) | 零权限、本地太阳高度角推算；关闭时保持默认夜景 | 天空渐层、日月轨道、暖窗亮灯率、远景雾色（仅在 `dayFactor`/`warmth` 变化 `≥ 0.015` 时重烘静态缓冲） |
| **音乐 (`media`)** | `enabled`, `playing`, `title`, `artist`, `packageName`, `accentHex`, `coverDataUri`, `beatBpm` | 基于系统 `MediaSession` 通吃网易云/QQ音乐/Spotify 等；`coverDataUri` 为已压缩的 128×128 JPEG Base64 | 专辑封面灯箱/黑胶唱片、主色呼吸光晕、BPM 律动频谱条、粒子流速加速 |
| **天气 (`weather`)** | `enabled`, `code` (`clear/cloudy/rain/storm/snow/fog`), `intensity` (`0..1`), `tempC`, `windSpeed` | 30 分钟本地缓存，支持自动粗定位（反地理编码中文地名）与手动城市下拉选单 | 雨丝/雪花/雷暴闪电/漂移云层/大雾光纱/路面水洼反光 |
| **预警 (`alert`)** | `active`, `level` (`none/blue/yellow/orange/red`), `type`, `title` | 依据当前位置强对流/极值天气自动推导四级预警 | 顶部警示跑马灯、屏幕微弱四色呼吸边晕（注意不遮挡桌面图标文字） |
| **图标 (`layout`)** | `enabled`, `pageIndex`, `rects` (`[[left, top, right, bottom], ...]`, 归一化 `0..1`) | 基于 `LauncherLayoutAccessibilityService` 仅监听系统桌面包名，全自动扫描当前屏图标/文件夹/小组件真实像素坐标并随翻屏自动切换 `pageIndex` | 雨滴/雪花撞击图标顶边溅射水花、光点粒子绕流避让、外扩发光轮廓（**注意**：视觉特效务必向 `rect` 外扩 `4px` 或绘于 `top` 上沿外侧，避免被不透明桌面图标/小组件本身遮挡） |

### 4. 真机隔离铁律
- **实际桌面壁纸**（`WorldWallpaperService`）永远只接收 `WallpaperContextBus.currentLive`（真实时间/真实媒体/真实天气/真实标定布局）；
- **全屏预览**（`PreviewActivity`）在「情境模拟器」开启时接收 `WallpaperContextBus.currentPreview`，用于快速验证极昼、雷暴、红色预警与图标碰撞框，绝不污染桌面真实壁纸。


---

## 五、全风格制作路线与 3D 像素高斯泼溅（`@shapeshift-labs/ink-studio`）

WorldWallpaper 的 `webgl_shader` 引擎是**全风格通用画布**，不仅限于 3D 城景，任何 2D / 2.5D / 3D 视觉风格都可封装为单文件 `.wwp.webp`：

| 风格方向 | 推荐技术路线 | 移动端性能要点 |
| :--- | :--- | :--- |
| **3D 像素高斯泼溅**（如《龙踞王城》） | 嵌入 `@shapeshift-labs/ink-studio`（MIT，零依赖）：SDF 雕塑烘焙 3D 高斯泼溅 + 像素抖动与手绘墨线 WebGL 2 渲染器 | 1) 按实时屏幕宽高比动态计算内部低清像素网格（将总像素预算控制在约 `10 万` 像素，配合 `image-rendering: pixelated` 整倍放大），兼容任意直板/折叠/横屏且极省电；<br>2) Splat 总数控制在 `20,000–35,000`（手机端烘焙 `< 1s`）；<br>3) **Android GPU 必修复**：在 `src/webgl/renderer.mjs` 中仅当 `patterned === true` 时才 `resize` `owner/key`（避免安卓 Adreno/Mali 不支持未使用的 `RGBA32I` FBO 报错），并在 `targets.mjs` 中 `texImage2D` 后重新 `framebufferTexture2D` |
| **水墨风 / 水彩风** | WebGL 2 双缓冲 Ping-Pong FBO 流体扩散 + 宣纸纤维法线贴图 | 静态水墨底稿缓存 + 局部流墨/飘雾动态层 |
| **插画风 / 美漫风** | 2.5D 分层矢量/Canvas 视差 + GLSL 半色调网点（Halftone）与粗墨线 | Draw Calls 极少，稳定 60fps |
| **2D 像素风** | HTML5 Canvas (`imageSmoothingEnabled = false`) + 调色板轮换 / 帧动画 | 单文件 `< 50 KB`，几乎零发热 |
