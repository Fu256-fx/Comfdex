## Comfdex 1.0.7

- 新增二次打光工作台。可拖动点光源或束光筒实时预览，在全屏中调整 CTO／CTB 色片、景深和阴影羽化。成图按原尺寸回贴并保留透明度。
- 二次打光支持 16 位回贴。Photoshop 16 位文档配合 ComfyUI 的 `ComfdexLoadImage16` 和 `ComfdexSaveImage16` 可保留 16 位像素精度。
- 基础编辑新增一键换衣，支持服装参考图、选区以及 2MP 或 4MP 输出。
- 调整窄面板布局和高分屏停靠图标。完成提示音的音量可调节和试听。

### 安装与升级

需要 Photoshop 26.0 或更新版本。首次安装或从 0.0.28 及更早版本升级时，退出 Photoshop 后将 `Comfdex-1.0.7-PLUGINS.zip` 解压到 Photoshop 的 `Plug-ins` 目录。Windows 上已安装 0.0.29 或更新版本的用户可在「设置 → 更新」中自动升级。

使用二次打光前，请在本地 ComfyUI 配置对应工作流与模型，更新 `comfdex_workflows` 扩展后重启 ComfyUI。[ComfyUI 扩展源码](https://github.com/Fu256-fx/Comfdex/tree/v1.0.7/comfyui-extension)
