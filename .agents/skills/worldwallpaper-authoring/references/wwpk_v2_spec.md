# WWPK v2 (`.wwp.webp`) 格式规范与打包工具参考

## 1. 容器结构
`.wwp.webp` 本质是标准 **WebP RIFF** 图片（可在相册直接显示封面预览），在 RIFF 末尾追加自定义 `WWPK` Chunk：

```
RIFF [size] WEBP
  ├── VP8 / VP8L / VP8X ...   (标准 WebP 封面图，推荐 720x1280, quality=90)
  └── WWPK [chunk_size]
        ├── Prefix (44 B): Magic("WWP2", 4B) + Version(0x0200, 2B) + Flags(2B) + CipherSize(4B) + SHA512[:32](32B)
        ├── Signature (64 B): Ed25519(Prefix || Nonce || Ciphertext)
        ├── Nonce (12 B): 随机 ChaCha20-Poly1305 Nonce
        └── Ciphertext: ChaCha20-Poly1305(Zlib9(WVFS), AAD=Prefix)
```

- `WVFS` 内部布局：`Magic("WVFS", 4B) + EntryCount(4B) + [PathLen(2B) + DataLen(4B) + PathUTF8 + RawBytes] * N`
- 解密、Ed25519 验签、SHA-512 校验与 Zlib 解压全部在 Android C++ 原生库 `libwwp_core.so` (`wwp_native.cpp`) 内执行。

## 2. 强制性能与安全预算（双端校验）
打包工具 (`tools/wwp_pack.py`) 与 Android 解析器 (`WwpPackage.kt`) 同步执行以下硬限制：
- 单文件体积上限：`15 MB`
- `manifest.json` 必填字段：`id`, `name`, `version`, `triangles`, `draw_calls`, `vram_mb`
- `triangles <= 50,000`
- `draw_calls <= 40`
- `vram_mb <= 64.0`

## 3. 各 `scene_type` 必备 WVFS 文件清单
- `star_signal_2d5`: `manifest.json`, `star_signal_config.json`, `led_glyphs.json`
- `lua_canvas_2d5`: `manifest.json`, `scripts/main.lua`
- `webgl_shader`: `manifest.json`, `index.html`, `scene.js` (+ `vendor/...`, `cutouts/...`)
- `parametric_city_gles`: `manifest.json`, `city_scene.json`, `atlas_ads.png`
- `filament_glb`: `manifest.json`, `scene.glb`

## 4. 常用打包与校验命令
```powershell
# 生成/重打包城市透视错觉壁纸
python tools/generate_unfold_town.py

# 验签并列出 WVFS 内容与 manifest
python tools/wwp_pack.py verify android/app/src/main/assets/wallpapers/cloudstep_tramway.wwp.webp

# 通用目录打包
python tools/wwp_pack.py pack --cover preview.webp --assets ./my_wallpaper_dir --output ./out.wwp.webp
```


---

## 五、`WallpaperContext v1` 完整 JSON 契约

当壁纸实现 `window.wwpUpdateContext(ctx)` 或读取 `window.WwpHost.getInitialContextJson()` 时，收到的标准 JSON 结构如下：

```json
{
  "version": 1,
  "simulated": false,
  "time": {
    "enabled": true,
    "hour": 18.45,
    "phase": "golden",
    "sunElevation": -0.02,
    "dayFactor": 0.12,
    "warmth": 0.94
  },
  "media": {
    "enabled": true,
    "playing": true,
    "title": "了不起 (Foresight)",
    "artist": "门尼",
    "packageName": "com.netease.cloudmusic",
    "accentHex": "#38BDF8",
    "coverDataUri": "data:image/jpeg;base64,...",
    "beatBpm": 110
  },
  "weather": {
    "enabled": true,
    "code": "rain",
    "intensity": 0.68,
    "tempC": 16.5,
    "windSpeed": 4.2
  },
  "alert": {
    "active": true,
    "level": "orange",
    "type": "typhoon",
    "title": "台风橙色预警 · 请减少不必要外出"
  },
  "layout": {
    "enabled": true,
    "pageIndex": 0,
    "rects": [
      [0.06, 0.14, 0.47, 0.34],
      [0.53, 0.14, 0.94, 0.34]
    ]
  }
}
```
