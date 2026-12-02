# Comfdex 桌面版

Windows 桌面版和 Photoshop 插件共用界面、模型设置、云端任务和普通 ComfyUI 工作流。桌面程序通过 Windows COM 连接已打开的 Photoshop，可以读取当前选区或整幅画布，并把生成结果回贴到取图时的文档和位置。云端生图也可以打开本地图片并保存结果。

桌面版使用独立配置和 Windows 加密凭据，首次使用时请在模型服务设置中保存 Key。依赖 SDPPP 回调的工作流继续在 Photoshop 插件版中运行。

窗口标题栏右上角的图钉按钮紧邻系统窗口控制按钮，可切换「始终置顶」，重启时会恢复上次选择；宽屏窗口自动切换为左侧导航栏布局。

在「设置 → 更新」中点击「检查更新 → 自动更新」可通过同一个 GitHub Release 同时更新本机已安装的桌面版与 Photoshop 插件，并保留数据目录、加密凭据和快捷方式配置。

## 构建和运行

在开发工具目录中运行 `npm ci`，再使用以下命令。

| 命令 | 用途 |
| --- | --- |
| `npm run build:desktop` | 构建桌面程序 |
| `npm run start:desktop` | 打开已构建的桌面程序 |
| `npm run package:desktop` | 生成 Windows x64 安装包和 SHA-256 文件 |
| `npm run package:update` | 生成包含插件与桌面端的 Windows 双端联合更新包 |
| `npm run package:installer` | 生成集桌面版、PS 插件与新手说明书于一体的单文件一键安装器 |
| `node verify-desktop-photoshop.mjs` | 用已打开的 Photoshop 验证 16 位取图、羽化选区、原文档回贴和两种校色 |

程序默认输出到开发工具目录下的「桌面交付」。在开发工具目录创建本机配置 `desktop.local.json`，并将其中的 `output` 设为绝对路径，可以让构建、打包和验证使用同一个本机目录。该文件由 Git 忽略。单次运行可通过环境变量 `COMFDEX_DESKTOP_OUTPUT` 覆盖输出路径。

版本统一读取 `src/release.json`。推送匹配的正式版本标签后，GitHub Actions 会把插件与桌面安装包放到同一个 Release。
