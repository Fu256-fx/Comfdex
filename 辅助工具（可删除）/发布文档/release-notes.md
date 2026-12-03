## Comfdex 1.0.18

- Windows 桌面版随包提供 SDPPP 工作流环境。连接已装有 `sd-ppp` 和所需节点的本机 ComfyUI 即可读取 SDPPP 画布。
- 「基础编辑 → 添加功能」支持导入本地 JSON 或选择 ComfyUI 已保存的工作流。可设置功能标题、小标题和图标，内置 26 个图标。
- 自定义功能沿用基础编辑的列表与转场。右侧「⋯」菜单可以编辑和删除条目，删除前会确认。

首次安装请下载 `Comfdex-1.0.18-Windows-AllInOne.exe`，内含 Windows 桌面版和 Photoshop 插件。已有用户可在「设置 → 更新」中获取本次联合更新。

## Comfdex 1.0.15

- **修复自动更新状态卡死导致拉不出更新窗口的问题**：
  - 更新任务进入完成、取消或失败状态后立即释放更新互斥锁，不再因旧的失败弹窗未关闭而阻断后续重试；同时抢锁失败时明确回写终止状态，不再残留 `starting` 状态。
  - 更新窗口启动后自动置前并定期写入进程 PID 与心跳时间；桌面版与插件端检测到更新进程已退出、被拦截或启动超时时会自动恢复为可重试状态，并兼容自动修复旧版遗留的卡死状态文件。
  - 区分 GitHub 匿名访问限流（HTTP 403/429）错误提示，便于切换网络后重试。

已安装的旧版可通过「设置 → 更新」检查并自动更新（若旧版此前因重复点击卡在“正在启动更新程序…”，可删除 `%TEMP%\comfdex-updates\comfdex-update-active.json` 后重试，或直接运行 `Comfdex-1.0.15-Windows-AllInOne.exe` 覆盖升级并保留原有配置与数据）。

## Comfdex 1.0.14

- 重新构建 Windows 双端联合包和一键安装器。修复 Windows 8.3 短路径导致归档清单被打进多余目录的问题，已安装的旧版可通过「设置 → 更新」获取修复后的 1.0.14 联合包。
- Windows Photoshop 插件内置 SDPPP 工作流环境，可原样读取有 SDPPP 声明的 ComfyUI 画布。已在 SDPPP 1.9.21 和 2.0.0 上验证，ComfyUI 侧只需已有的 SDPPP 和工作流节点。
- 同时包含两种声明时，优先使用 Comfdex 声明。首次使用 SDPPP 工作流时，Photoshop 会提示打开配套程序。

## Comfdex 1.0.13

- 读取 SDPPP 工作流时，授权接口返回 HTTP 404 或 405 会提示在当前连接的 ComfyUI 安装或更新 `comfdex_workflows` 扩展，并在重启后重新读取。其他 ComfyUI 的 405 报错会显示请求方法和路径。

## Comfdex 1.0.12

- 将本地 ComfyUI 成图下载上限从 100 MiB 提高到 512 MiB，修复大尺寸 16 位 PNG 生成后卡在 Photoshop 回写前的问题。
- 将成图下载超时延长至 60 秒，给较大的文件留出传输时间。

已安装的用户可在 Photoshop 插件或 Windows 桌面端的「设置 → 更新」中检查并升级。首次安装可下载 `Comfdex-1.0.12-Windows-AllInOne.exe`。

## Comfdex 1.0.11

- **桌面版标题栏与宽屏布局升级**：将「始终置顶」图钉移至窗口原生标题栏（紧邻最小化/最大化/关闭按钮），标题栏与原生窗口控件自动跟随主题配色联动，置顶状态重启自动恢复；宽屏切换为左侧导航栏布局，窄屏保持紧凑布局。
- **四套深色主题配色重调**：重点重做 **Codex 墨黑**（纯黑石墨 + 翡翠绿）与 **Claude 暖炭**（温润石炭 + 陶土珊瑚），并优化 PS 蓝与极简灰黑的明暗层次与对比度（WCAG AA+）。
- **双端同仓库一次联合更新**：同一 GitHub Release 提供 `Comfdex-1.0.11-Windows-Update.zip` 联合更新包；无论在 Photoshop 插件还是桌面端触发「设置 → 更新 → 自动更新」，均会校验同一版本并同步升级本机已安装的插件与桌面版，保留配置、加密凭据与快捷方式参数，中途异常自动回退。
- **开箱即用一键安装器**：新增 `Comfdex-1.0.11-Windows-AllInOne.exe`，集成桌面版、Photoshop 插件自动识别安装以及内置 1 分钟新手说明书。

### 安装与升级

- **新用户推荐**：下载 `Comfdex-1.0.11-Windows-AllInOne.exe` 双击一键安装桌面版和 Photoshop 插件（内含简明新手说明书）。
- **已有旧版升级**：在 Photoshop 插件或桌面端的「设置 → 更新」点击检查更新并自动更新；旧版插件或桌面版也可直接运行一键安装器覆盖升级，已有 API Key、偏好设置与快捷方式参数均会保留。

## Comfdex 1.0.10

- Windows 桌面版新增「始终置顶」按钮，重启后会恢复上次选择。

## Comfdex 1.0.9

- 修正点击 Comfdex 标志触发的英文彩蛋。
- DeepSeek 官方默认 API 地址改为 `https://api.deepseek.com/v1`，已保存的官方旧地址继续沿用原有 Key。

## Comfdex 1.0.8

- Photoshop 云端生图在提交时直接读取当前选区，没有选区时读取整幅画布。生成后可从结果卡回贴到原文档的新图层，并沿用自然校色设置。
- 新增 Windows 桌面版。可和已打开的 Photoshop 联动，也可在云端生图中打开本地图片并保存文件。
- 同一个 Release 提供 Photoshop 插件 ZIP、Windows 桌面安装包和对应的 SHA-256 文件。

### 安装与升级

Photoshop 用户可以从「设置 → 更新」升级，或从发布页下载插件 ZIP。Windows 桌面用户下载文件名含有 `Desktop` 的 EXE 安装包，首次使用时在模型服务设置中保存 Key。

依赖 SDPPP 回调的工作流可以继续在 Photoshop 插件版中运行。

## Comfdex 1.0.7

- 新增二次打光工作台。可拖动点光源或束光筒实时预览，在全屏中调整 CTO／CTB 色片、景深和阴影羽化。成图按原尺寸回贴并保留透明度。
- 二次打光支持 16 位回贴。Photoshop 16 位文档配合 ComfyUI 的 `ComfdexLoadImage16` 和 `ComfdexSaveImage16` 可保留 16 位像素精度。
- 基础编辑新增一键换衣，支持服装参考图、选区以及 2MP 或 4MP 输出。
- 调整窄面板布局和高分屏停靠图标。完成提示音的音量可调节和试听。

### 安装与升级

需要 Photoshop 26.0 或更新版本。首次安装或从 0.0.28 及更早版本升级时，退出 Photoshop 后将 `Comfdex-1.0.7-PLUGINS.zip` 解压到 Photoshop 的 `Plug-ins` 目录。Windows 上已安装 0.0.29 或更新版本的用户可在「设置 → 更新」中自动升级。

使用二次打光前，请在本地 ComfyUI 配置对应工作流与模型，更新 `comfdex_workflows` 扩展后重启 ComfyUI。[ComfyUI 扩展源码](https://github.com/Fu256-fx/Comfdex/tree/v1.0.7/comfyui-extension)
