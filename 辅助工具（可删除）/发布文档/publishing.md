# 发布新版

GitHub 仓库：https://github.com/Fu256-fx/Comfdex

用户端查询仓库的最新正式 Release，不读取开发分支。用户无需 Git 或 GitHub Token。

## 日常发布

在项目根目录打开 PowerShell。以 0.0.28 为例：

```powershell
node '辅助工具（可删除）/version.mjs' 0.0.28
```

修改 [发布说明](release-notes.md)，写明新版改动与安装提示。进入开发工具目录执行：

```powershell
cd '辅助工具（可删除）'
npm.cmd ci
npm.cmd run typecheck
npm.cmd run build
npm.cmd test
npm.cmd run test:updater
npm.cmd run verify:updates
npm.cmd run package:plugins
npm.cmd run package:desktop
cd ..
git add .
git commit -m "Release 0.0.28"
git push origin main
git tag v0.0.28
git push origin v0.0.28
```

GitHub Actions 会检查标签与版本是否一致，把 Photoshop 插件 ZIP、Windows 桌面安装包和各自的 SHA-256 文件放进同一个正式 Release。插件用户可以在「设置 → 更新」中安装新版。桌面用户从同一发布页选择 Windows 安装包。

`src/release.json` 是界面与宿主共用的版本及更新仓库配置。版本脚本同时更新 manifest、开发包和锁文件，构建前会检查一致性。不要只修改界面文字或上传 GitHub 自动生成的源码压缩包充当安装包。

## 可选的桌面更新镜像

在 `src/release.json` 的 `updateMirror` 下配置 `cnbRepository`（如 `team/repo`）或 `mirrorBaseUrl`（HTTPS 根地址）。设置页填写的地址优先，其次是发布配置中的 HTTPS 地址，最后是 CNB 的 `https://cnb.cool/<repo>/-/releases/download`。两项留空时直接使用 GitHub。

在镜像根目录提供 `latest.json`，可使用 GitHub 正式 Release 的 JSON 或精简格式 `{"version":"1.0.21"}`。精简格式表示已提供联合包。先上传 `v1.0.21/Comfdex-1.0.21-Windows-Update.zip` 和同名的 `.zip.sha256` 文件，再更新版本信息。校验文件为一行 64 位十六进制 SHA256、两个空格及完整文件名。若镜像已经发布下一版，更新器会尝试读取所选版本的 `v1.0.21/latest.json`。

仅使用可信镜像。SHA256 可以验证文件与发布摘要一致，镜像同时提供文件和摘要时仍需信任镜像运营方。镜像不可用或校验失败时自动回退到 GitHub 官方，选择「GitHub 官方」可跳过镜像。

## 发布注意

- 只使用 `v主版本.次版本.补丁版本` 的正式版本标签，如 `v0.0.28`。开发版不要标记为正式发布。
- 安装包文件名必须与版本匹配；没有对应安装包时，插件只提供发布页入口。
- 仓库中保留源码与第三方许可。ComfyUI 模型、用户配置、Key、缓存、开发备份及测试截图不上传。
- 从 0.0.29 起，Windows 用户可点击「自动更新」，由随包分发的更新器自动下载、校验并在 Photoshop 退出后备份及安装。首次安装和从更早版本迁移仍需安装一次。
- Windows 更新器源码位于 `src/updater/`，构建时使用系统自带 .NET Framework C# 编译器生成；GitHub Actions 同时运行更新器离线检查。打包必须包含整个 `updater/` 目录。
- 若 Actions 失败，先查看失败日志并修复。不要把失败构建当作已经发布的新版。
