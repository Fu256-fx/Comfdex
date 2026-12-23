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
- 本地 CLI 需要在「设置 → 网络」启用独立 HTTP 代理。在「本地 CLI」点「获取模型」或填写模型 ID 并保存。打开设置或聊天页不会自动请求模型。请预先在可信网络中自行登录，插件禁止启动浏览器登录。
- Codex 忽略用户配置，模型目录在独立配置目录中读取，可能与账号实际可用列表不同。Claude 限制 MCP、设置来源和内置工具。AGY 使用临时用户目录和非交互模式，部分版本可能无法沿用登录状态。检测到自定义工作目录的 CLI 项目配置时，清空工作目录设置即可改用临时目录。
- 本地 CLI 的 Work 模式将工具调度交给各官方客户端，仅通过本轮临时 stdio MCP 提供 Comfdex 工具（AGY 走官方 ACP + MCP，Codex 走 `exec` + MCP，Claude Code 走 `-p` + `--mcp-config`），普通 Chat 不开放 Photoshop 工具；快照、权限校验、调用配额和图层整理仍由宿主统一执行。
- 运行时每两秒检查代理端口，一次失败就停止 CLI，代理错误不会自动重试。约束只作用于遵守参数和代理环境变量的程序，不改变系统、Photoshop 或浏览器的网络设置。普通云端 API 在关闭独立代理后仍使用默认网络。
- Windows 面板第一次使用本机助手时，Photoshop 可能要求授权。本机助手固定在 `comfdex-session\ComfdexCliBridge.exe`，勾选「记住我的选择」后重开或重载面板不再重复弹窗；同一会话内 CLI、独立代理、秋叶扫描和工作流共用助手。更新安装、文件选取及主动打开的大窗仍可能单独显示。
- Windows 面板顶部点连接状态，再点「启动并连接秋叶」。首次启动请在列表中选定可信的整合包，成功后会记住目录。要换包，点「扫描本机」。扫描常用目录及运行中的环境，遗漏的包可指定根目录。端口和地址在「手动连接」中。
- Work 支持按原画布坐标查看局部，最长边 2048 像素。同一轮可用最近四次取图的编号复查同一范围，比较变化比例、位置和亮度。涉及图像内容的判断需要支持视觉的模型。对比不会切换历史状态，改变画布尺寸后需重新取图。
- Work 可以组合矩形、椭圆和多边形选区，并在提交本地任务前检查节点、参数、服务列出的模型选项与当前可用显存。静态检查无法预测推理峰值或验证最终成图。
- Work 内置工具目录（`ps_tool_catalog`，同时覆盖 Photoshop 与 Comfdex 全部工具）、多点取色、局部精修画笔（画笔、减淡、加深、仿制、纹理/污点修复、柔化、锐化与局部推移/收缩/膨胀）、图层自由变换、局部透视变形（`ps_perspective`）、8/16 位高低频分离、吻君深度追色（`ps_match_color` 支持 `deepMatch`）与分步检查点；局部精修、蒙版画笔与透视变形会自动对比前后区域。蒙版画笔与深度追色仅在 Photoshop UXP 插件内可用。
- Work 可直接调用 Comfdex 全部本地与云端功能：二次打光（`comfdex_run_relight`）、影视辉光（`comfdex_run_glow`）、全部 10 项基础编辑工具（含自然光雾 `layered` 分层切换、一键换衣/多图参考 `referenceImages`）、ComfyUI 服务器任意工作流（`workflowPath`）、云端多参考图生图（`comfdex_run_cloud_image` `referenceImagePaths`），以及本机秋叶整合包状态检查、扫描、连接与已保存默认包的安全启动（`comfdex_local_comfy`）。
- 快速启动直接运行所选整合包中的 Python 和 ComfyUI，读取秋叶配置的端口和附加参数，关闭浏览器自动弹出。它不执行绘世的更新、环境修复或全部自定义启动流程。停止等待只结束连接检查。手动连接支持 `http://localhost:端口` 或 `http://127.0.0.1:端口`，范围为 1024 至 65535。
- 「基础编辑」中的「吻君 · 一键白棚」使用服务器上的 `Comfdex_吻君 一键白棚.json` 和 `lm_wenjun_studio` 专用工作台。整图净棚前请取消 Photoshop 选区。
- 云端功能需要用户自行配置服务地址、模型和 Key。

## 功能

### 任务队列与长任务

- 本地任务被打断时，面板会说明后端是否接受了请求。若后端无法连接，可以先点「重试打断」。等本地读写结束后，也可以点「结束跟踪并释放队列」。后端仍可能占用显存，重新提交前请检查 ComfyUI 队列。
- 最近 20 条已完成或已取消的记录按完成顺序保留。云端结果原图最多常驻两张，合计上限为 32 MiB。较早的图片从原缓存文件按需读取，清理缓存前请保存需要的结果。此限制只针对已完成的云端结果字节，不包括输入、蒙版和界面预览。
- 使用本地 CLI 时，Work 的助手时限为 55 分钟，单次 MCP 工具调用上限为 50 分钟。普通 Chat 单次 CLI 时限仍为 10 分钟。客户端或服务商可能有更短的时限。

### 工具

- 基础编辑：抠图、扩图、移除、超分和图像编辑，连接对应 ComfyUI 工作流。
- 自定义工作流：参数声明、输入与参考图、输出选择、任务进度、打断和回传。
- Photoshop 取图与回传：读取选区、图层或文档，将结果写入新图层，支持透明度与高位深文档兼容处理。
- 提示词对话与图像服务：兼容 OpenAI 风格接口、Google 原生协议及 GRS。
- 自然校色采用吻君开发的 1.8.3 版算法。Photoshop 插件在「设置 → 偏好 → 校色方式」中提供精细曲线、亮度对比度与色彩平衡、深度匹配。深度匹配适用于 8/16 位 RGB 文档，按实际重叠区域对齐并生成剪贴调整层。扩图在该模式下使用精细曲线。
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
