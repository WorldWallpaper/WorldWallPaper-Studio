# WorldWallPaper-Studio

本地壁纸创作工作台，包含选题、两轮人工评审、开发交接、桌面模拟器、成品验收和运营记录。原项目迁移基线为 WorldWallpaper 的 `0e6b5b9`。

## AI 设置

在左下角打开 **AI 设置**。窄窗口的入口在标题栏。对话和生图分别保存，下次请求时生效。选回「自动」并保存，可清除该项手动配置，恢复原有环境变量和本机配置。

- **对话**支持 ChatGPT 账号、OpenAI API 和兼容 Responses 的服务。选择 ChatGPT 后点击「登录 ChatGPT」，前往 OpenAI 授权，回到工作台选择模型并保存。授权回调需要本机 1455 端口。可在此退出登录。
- **生图**支持 OpenAI API 和兼容图片生成、编辑接口的服务。演示项目仍禁用真实出图。热点采集和独立规划任务沿用各自的设置。
- 自定义地址填服务根路径，例如 https://example.com/v1 。除本机回环地址外使用 HTTPS。测试连接会将密钥发送给该地址的 /models 接口，检查模型是否在列表中，不生成内容。部分代理不提供该接口，可另行保存。检查 ChatGPT 账号时只核对本机登录记录和 Pi 模型目录。
- 配置和凭据保存在用户目录下的 `~/.worldwallpaper-studio/`，按数据目录隔离，演示与正式项目互不共用。API 密钥以本地文件形式保存，勿分享此目录。更换服务地址后请重新输入密钥。模型切换后，后续对话可能将当前会话历史发送给所选服务商。

## 启动

将本仓库和 [WorldWallPaper-Hub](https://github.com/Ratel-pwn/WorldWallPaper-Hub) 检出到同一父目录。已提交的前端构建产物在 `tools/workbench/dist/`，正常启动无需重新编译；改完 React 源码后先执行编译再启动（见下）。

```powershell
python -m pip install cryptography Pillow
npm ci --prefix tools
# 对话和 ChatGPT 登录需要 Node.js >= 22.19
npm ci --prefix tools/agent-sidecar
npm run build --prefix tools/agent-sidecar
python tools/wwp_preview.py
```

工作台默认打开 http://127.0.0.1:8765/ 。Windows 也可以双击 `tools/preview.cmd` 启动（使用已交付的前端产物）。

修改 React 源码后执行 `npm run build --prefix tools` 重新编译（产物写入 `tools/workbench/dist/`），再启动服务即可看到新前端。

| 仓库 | 数据与操作 |
| --- | --- |
| Studio | `studio/` 保存作品档案、热点、参考素材、审核决定和按哈希标识的开发交付与验收记录。`.agents/skills/` 保存工作台维护的项目技能。 |
| Hub | `samples/` 是成品库，`tools/` 保存壁纸源码和生成器；开发工作树从 Hub 创建。自定义位置用 `WWP_HUB_ROOT`。 |
| [WorldWallpaper](https://github.com/Ratel-pwn/WorldWallpaper) | 真机验收可读取同级宿主的调试 APK，勾选纳入 APK 时写入宿主的壁纸资源目录。自定义位置用 `WWP_HOST_ROOT`。营销成品默认读取宿主的 `marketing/output/`，可用 `WWP_MARKETING_ROOT` 指定含 `output/` 的目录。 |

目录变量填写绝对路径。发布用的签名私钥在本机配置，`WWP_SIGNING_KEY` 可指定其位置。新制作会话也会查找 Hub 或宿主本地的 `tools/keys/wwp_signing.json`。日常浏览、验签和桌面预览使用随仓库交付的运行时校验材料。

[工作台流程](docs/TEAM_WORKBENCH.md) · [桌面模拟器](docs/DESKTOP_PREVIEW.md)
