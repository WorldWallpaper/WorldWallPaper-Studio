# 移动端动态壁纸性能与避坑清单（Mobile Performance Playbook）

## 1. WebGL2 (`webgl_shader`) 移动端核心优化清单
1. **静态城景 2K 缓存 (`staticCachedRT`) + 深度遮挡动态层 (`dynRT`)**
   - 镜头停稳时一次性烘焙高分辨率（`~930×2080`，近 200 万像素）静态城景与深度图。
   - 静止帧只绘制移动物体，跳过静态建筑、阴影、`nrmRT`、积水光线步进与天空 FBM，GPU 耗时下降 **>85%**。
2. **甩镜专用预分配 `0.5x` 高速缓冲**
   - 420ms 镜头切换自带速度线与动态模糊，使用预分配且启动预热的 `transColorRT / transNrmRT / transCompRT`（像素量 1/4），首帧 `< 5ms` 零卡顿。
3. **消除离屏带宽黑洞**
   - 离屏 `colorRT` 使用 `THREE.UnsignedByteType`（32-bit `RGBA8`）与 `samples: 0`（交给 FXAA 抗锯齿），严禁在移动端开 `HalfFloatType`（64-bit）+ MSAA resolve。
4. **阴影贴图单次烘焙**
   - 光源与静态建筑固定时，仅初始化烘焙一次 `R.shadowMap.needsUpdate = true`，严禁每帧重绘阴影贴图。
5. **纹理显存瘦身**
   - 避免给每个远景行人生成独立 `1024×512` 脸部 CanvasTexture（80 张 = ~200MB 显存！），压缩为 `256×128` 并按特征 key 复用（< 1MB）。
6. **场景图矩阵与合批优化**
   - 合并静态建筑网格后设 `mesh.matrixAutoUpdate = false`，并在首帧同步后关闭 `scene.matrixWorldAutoUpdate = false`。
   - 对同几何、不同纯色的移动角色部件，用 `InstancedMesh.setColorAt()` 实例顶点色合批，避免上百个碎片 draw call。
   - 精简逐像素点光源数量（8 盏 → 3 盏核心霓虹点光），Bloom 8-tap → 4-tap，FBM 3 层 → 2 层。

## 2. Android `WallpaperService` 避坑清单
1. **切壁纸卡死（`EGL_BAD_ALLOC`）**：
   - `Surface.lockHardwareCanvas()` 会永久绑定内部 `mHwuiContext` 到 `Surface`。改用 `HardwareRenderer` + `RenderNode` 并在 `detachSurface()` 调用 `setSurface(null); destroy()`；OpenGL / Filament 必须在 `detachSurface()` 销毁 `EGLSurface` / `SwapChain` 并 `flushAndWait()`。
2. **后台/熄屏偷跑电**：
   - `VirtualDisplay` 永远处于 `ON` 状态，WebView 里的 `document.hidden` 永远为 `false`。
   - 必须结合 `Engine.onVisibilityChanged` + `PowerManager.isInteractive` + `ACTION_SCREEN_OFF/ON` 广播，不可见时立刻执行 `window.wwpSetPaused(true)` + `webView.onPause()`。
3. **120Hz 高刷屏降温**：
   - `Choreographer` 在 120Hz 屏幕上每秒触发 120 次。静止匀速动画建议限频在 30–45fps，仅在手势交互或镜头切换期间释放满帧 60–120fps。
4. **资产覆盖更新**：
   - `WwpRepository.ensureBundledWallpapers` 对比文件内容（不仅是文件长度）覆盖旧缓存，防止重打包后大小偶发一致导致手机不更新。
