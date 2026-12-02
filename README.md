# Comfdex

面向 Photoshop 的 UXP 插件，将本地 ComfyUI 工作流、提示词对话和云端图像服务放在同一个面板中。

Windows 用户也可以使用独立桌面版。桌面版通过 Photoshop COM 取图和回贴，云端生图也支持本地图片和文件保存。[桌面版使用及构建](desktop/README.md)

## 下载与更新

在 [Releases](https://github.com/Fu256-fx/Comfdex/releases/latest) 下载：

- **新用户推荐（Windows 开箱即用）**：`Comfdex-版本号-Windows-AllInOne.exe` — 一键同时安装 Comfdex 桌面版和 Photoshop 插件，内置简明新手说明书。
- **单独安装包**：Photoshop 插件 `Comfdex-版本号-PLUGINS.zip`、Windows 桌面版 `Comfdex-Desktop-版本号-Windows-x64.exe`。
- **双端联合更新包**：`Comfdex-版本号-Windows-Update.zip`（由内置更新器自动下载与校验）。

1.0.11 及以上版本支持 Windows **双端联合自动更新**：无论在 Photoshop 插件还是桌面端打开「设置 → 更新」，检查后点击「自动更新」，更新程序会自动下载同一 GitHub 正式联合更新包、校验 SHA-256，等待你保存工作并退出 Photoshop 与桌面版，再备份旧版并一次性同步更新两个端（保留配置、加密凭据与快捷方式参数，失败自动回退）。无需安装 Git、手动解压或复制文件。

首次安装或从 0.0.28 及更早版本升级时，下载安装包并按包内说明安装一次。通过 UXP Developer Tool 加载的用户，使用新版 `Comfdex/manifest.json`，避免同时加载多个副本。后续由更新程序完成替换，插件配置与 Key 保存在独立数据目录。

Adobe 会在首次启动更新程序时显示授权提示；受保护的安装目录可能还需要 Windows 管理员授权。更新器不会强制关闭 Photoshop，替换失败时尝试恢复旧版，旧版备份保存在插件相邻的「Comfdex更新备份」目录。

备份中的清单命名为 `manifest.json.comfdex-backup`，避免 Photoshop 重复加载旧副本。需要手动恢复时，退出 Photoshop，将该备份放回原插件目录，再将清单恢复为 `manifest.json`。

## 使用要求

- Photoshop 26.0 及以上，并支持 UXP 本地 WebView。
- 自动安装支持 Windows 10/11 和 .NET Framework 4.8；其他平台可从 Releases 手动安装。
- 本地功能需要单独安装、运行 ComfyUI，配置对应模型、节点和工作流。插件安装包不包含这些文件。
- ComfyUI 连接地址支持本机 `http://localhost:8188` 和 `http://localhost:8189`。
- 云端功能需要用户自行配置服务地址、模型和 Key。

## 功能

- 基础编辑：抠图、扩图、移除、超分和图像编辑，连接对应 ComfyUI 工作流。
- 自定义工作流：参数声明、输入与参考图、输出选择、任务进度、打断和回传。
- Photoshop 取图与回传：读取选区、图层或文档，将结果写入新图层，支持透明度与高位深文档兼容处理。
- 提示词对话与图像服务：兼容 OpenAI 风格接口、Google 原生协议及 GRS。
- 自然校色：回传时创建可编辑的校色调整层，支持独立开关和偏好设置。自然校色算法作者：吻君。
- 插件更新：查询 GitHub 正式 Release、展示说明，自动下载、校验、备份并安装。

不同工作流仍受其节点、模型、显存与 Photoshop 宿主版本限制。浏览器预览不能替代 Photoshop 原生验收。

### SDPPP 工作流

同一工作流包含 Comfdex 和 SDPPP 声明时，优先使用 Comfdex 声明。只有 SDPPP 声明的工作流走 SDPPP 兼容环境。

Windows Photoshop 插件使用随包提供的工作流环境读取原始 SDPPP 画布。连接已经装有 SDPPP 和工作流所需节点的 ComfyUI 后，在 Comfdex 导入原 JSON 或打开服务器工作流。首次启动时，按 Photoshop 提示允许打开 Comfdex 配套程序。工作流环境使用 Windows 的 Microsoft Edge WebView2 运行时。

其他 Photoshop 平台仍通过 ComfyUI 侧的 [`comfyui-extension/`](comfyui-extension/) 加载 SDPPP 工作流。

## 数据保存

配置、预设和 Key 保存在用户本机。Key 使用 UXP SecureStorage，不回显到面板或写入源码。模型请求中的图片和提示词会发送到用户配置的服务。更新检查只读取 GitHub 的公开发布信息。

升级时保持插件 ID `dev.wenzi.comfdex`，并保留独立的本机插件数据目录。不要将个人配置、Key、缓存或模型提交到仓库。

## 开发

需要 Node.js 22.18+。在项目根目录运行：

```powershell
cd '辅助工具（可删除）'
npm.cmd ci
npm.cmd run typecheck
npm.cmd run build
npm.cmd test
npm.cmd run test:updater
npm.cmd run verify:updates
npm.cmd run package:plugins
```

`Comfdex/` 是构建后的可加载插件；`src/` 是 TypeScript 与 React 源码；`comfyui-extension/` 是配套 ComfyUI 扩展。辅助工具目录保留开发脚本和测试，备份、测试结果、依赖与交付归档由 Git 排除。

`npm.cmd run preview` 可启动本机预览。`verify:updates` 使用本机 Edge 无界面模式及明确的 UXP/Photoshop 替身，不提交图像生成任务，不调用付费 API。

## 发布

版本信息集中在 `src/release.json`。通过版本脚本同步版本，再推送 `v0.0.28` 这样的标签，GitHub Actions 会验证、打包并发布安装包与 SHA256 校验文件。详细步骤见 [发布指南](辅助工具（可删除）/发布文档/publishing.md)。

## 许可与致谢

项目使用 [GPL-3.0-only](LICENSE)。第三方组件、自然校色作者归属和相关许可见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) 及插件 `licenses/` 目录。分发时请保留这些文件。
