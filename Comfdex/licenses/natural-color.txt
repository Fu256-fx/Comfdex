# 吻君 · 自然校色

来源为用户提供的自然校色 1.8.3 深度匹配取样修复版。
原包 SHA-256 为 `2bf8a6a13c762f6d42e6c3e37eed8274d8b65aed11d48a032422542d139d8422`。
原作者为吻君。经用户确认，作者已同意接入 Comfdex。

仅修改了 `deep-match-host.js` 的图层名称前缀，其余 JavaScript 文件保留原包字节。下表列出集成文件的 SHA-256。
该第三方代码保留原作者归属，不将 Comfdex 的 GPL 声明扩展解释为作者另行授予的许可。

Comfdex 在 Photoshop 回传时提供精细曲线、亮度对比度与色彩平衡、深度匹配。
精细曲线和动作校色使用 Comfdex 的强度设置、调整层写入与历史回滚流程。
深度匹配保留 Photoshop 实读范围和缓存层级，按对齐区域写入局部蒙版。
扩图的重叠色样没有局部蒙版坐标，选择深度匹配时扩图改用精细曲线。
未加载独立面板、全局图层监听或手动光影迁移。无需另装自然校色插件。

| 文件 | SHA-256 |
| --- | --- |
| algorithm.js | 7449779be22d379c1244062e1f42fdfe8187d9a99d81c1d6c07b6826d6c5a4b0 |
| deep-edge-scope.js | 9345aa2c322184dc424fd7f60a95427f129bc1706d3169f018859b2b7957ff7d |
| deep-match-host.js | 023897a9e82b557ce9e56021f9bba75af0d9dbff823af6491091e24550524bc0 |
| deep-match.js | fd1b071bfefb207df486dc2663c16570462ee6a36ac2e19c783543e7917d5f73 |
| deep-sampling.js | 9a17412439bd9dbcd3fdcc289de0ef8ca0831689be04c8c831ae7f2aabc2f627 |
| deep-seam.js | f667338a50c6931c1f2ac1b94bf3393af76eee4fb630f6d79e9f3fd2ce8c90d8 |
| pixel-profile.js | fcf91595465f537fe5a6d49d9fc72e1577b714cc840a98d047b8142f23f9be21 |
| pixel-read.js | 621d64139fe21e7a7837b7d9a8c77bf970d73c3790a367e25ec93fc9122d012e |
| precision-curve-refinement.js | a0bfe83fe4334f1d3411600cb772fabaa4657c228b2c8c69495ef7c5bc6b5b07 |
| v170-engine.js | c4adc45256727e6db5fdd6ee9487184f434808c00dc509d9ce3469b8039a147e |
