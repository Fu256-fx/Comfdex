# Comfdex

面向 Photoshop 的 UXP 插件，将本地 ComfyUI 工作流、提示词对话和云端图像服务放在同一个面板中。

## 下载与更新

在 [Releases](https://github.com/Fu256-fx/Comfdex/releases/latest) 下载 `Comfdex-版本号-PLUGINS.zip`。

已安装用户可打开「设置 → 更新」，查看当前版本、检查最新正式版、阅读更新说明并下载新版。查询无需 GitHub 登录或 Token，仅在点击检查时联网。

下载后保存工作并退出 Photoshop，按包内安装说明替换 Comfdex 插件目录，再启动 Photoshop。通过 UXP Developer Tool 加载的用户，先 Unload 旧副本，再加载新版 `Comfdex/manifest.json`。避免同时加载多个相同插件。下载不会自动完成安装。

## 使用要求

- Photoshop 26.0 及以上，并支持 UXP 本地 WebView。
- 本地功能需要单独安装、运行 ComfyUI，配置对应模型、节点和工作流。插件安装包不包含这些文件。
- ComfyUI 连接地址支持本机 `http://localhost:8188` 和 `http://localhost:8189`。
- 云端功能需要用户自行配置服务地址、模型和 Key。

## 功能

- 基础编辑：抠图、扩图、移除、超分和图像编辑，连接对应 ComfyUI 工作流。
- 自定义工作流：参数声明、输入与参考图、输出选择、任务进度、打断和回传。
- Photoshop 取图与回传：读取选区、图层或文档，将结果写入新图层，支持透明度与高位深文档兼容处理。
- 提示词对话与图像服务：兼容 OpenAI 风格接口、Google 原生协议及 GRS。
- 自然校色：回传时创建可编辑的校色调整层，支持独立开关和偏好设置。自然校色算法作者：吻君。
- 插件更新：查询 GitHub 正式 Release、展示更新说明、打开安装包下载入口。

不同工作流仍受其节点、模型、显存与 Photoshop 宿主版本限制。浏览器预览不能替代 Photoshop 原生验收。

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
npm.cmd run verify:updates
npm.cmd run package:plugins
```

`Comfdex/` 是构建后的可加载插件；`src/` 是 TypeScript 与 React 源码；`comfyui-extension/` 是配套 ComfyUI 扩展。辅助工具目录保留开发脚本和测试，备份、测试结果、依赖与交付归档由 Git 排除。

`npm.cmd run preview` 可启动本机预览。`verify:updates` 使用本机 Edge 无界面模式及明确的 UXP/Photoshop 替身，不提交图像生成任务，不调用付费 API。

## 发布

版本信息集中在 `src/release.json`。通过版本脚本同步版本，再推送 `v0.0.28` 这样的标签，GitHub Actions 会验证、打包并发布安装包与 SHA256 校验文件。详细步骤见 [发布指南](docs/publishing.md)。

## 许可与致谢

项目使用 [GPL-3.0-only](LICENSE)。第三方组件、自然校色作者归属和相关许可见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) 及插件 `licenses/` 目录。分发时请保留这些文件。
