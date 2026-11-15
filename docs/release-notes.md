## Comfdex 0.0.28

- 设置新增「更新」板块：查看当前版本、检查 GitHub 最新正式版、阅读更新说明、打开发布页及下载插件安装包。
- 仅在点击「检查更新」时连接 GitHub。支持查询超时、网络异常、尚无正式版本及请求频率限制的提示。
- 更新采用下载后手动安装：保存工作并退出 Photoshop，替换插件目录，再启动 Photoshop。
- 接入公开仓库 Fu256-fx/Comfdex，新增版本同步与 GitHub Actions 自动发布安装包和 SHA256 校验文件。
- 保留自然校色作者原始文件的字节，避免 Git 换行符转换造成校验失败。

### 安装与升级

下载 `Comfdex-0.0.28-PLUGINS.zip`，解压后按包内安装说明操作。安装包包含 Photoshop 插件；ComfyUI、模型和工作流需单独配置。

通过 UXP Developer Tool 加载的用户，请先 Unload 旧副本，再加载新版 `Comfdex/manifest.json`。避免同时加载多个相同插件。

本版要求 Photoshop 26.0+ 及可用的 UXP 本地 WebView。下载不等于已安装，替换文件后需重新加载插件或重启 Photoshop。
