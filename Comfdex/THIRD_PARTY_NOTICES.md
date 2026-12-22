# Third-party notices

Comfdex is independently implemented and licensed under GPL-3.0-only. No SDPPP source, SDK, logo, configuration, or Python extension is distributed with it. Comfdex is an independent third-party plugin, not an official Adobe, ComfyUI, or SDPPP product.

## 吻君 · 自然校色 1.8.3

作者为吻君。经用户确认，原作者已同意接入。
集成的精细曲线、动作校色及深度匹配模块仅修改了深度匹配图层的名称前缀。
原作者归属、原包版本及文件哈希见 `Comfdex/licenses/natural-color.txt`。
本第三方组件的许可不由 Comfdex 的 GPL 声明替代。

## Distributed JavaScript

| Component | Version | License | Modified |
|---|---|---|---|
| React | 18.3.1 | MIT | No; production build bundled |
| React DOM | 18.3.1 | MIT | No; production build bundled |
| fflate | 0.8.2 | MIT | PNG compression in the host and SKILL ZIP import in the WebView |
| scheduler | 0.23.2 | MIT | No; production build bundled |
| loose-envify / js-tokens | 1.4.0 / 4.0.0 | MIT | Unmodified runtime dependency tree; production optimizer may omit unused code |

React and its bundled dependencies retain their license comments in `webview/app.js`. Complete installed runtime license files are copied into `Comfdex/licenses` by the build tool.

The Windows SDPPP client uses Microsoft WebView2 SDK 1.0.4022.49. Redistribution terms and third-party notices are included in `Comfdex/runtime/WebView2-LICENSE.txt` and `Comfdex/runtime/WebView2-NOTICE.txt`.

React, React DOM, scheduler: Copyright (c) Facebook, Inc. and its affiliates.

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

## Development tools (not loaded by Photoshop)
Socket.IO client, Socket.IO parser, Engine.IO client/parser and @socket.io/component-emitter are used for the local SDPPP protocol connection under their MIT licenses. Their license files are included in `Comfdex/licenses`. Comfdex loads declaration formatters from the user's installed ComfyUI SDPPP extension at runtime; the formatter source and SDPPP Photoshop SDK are not bundled.


| Component | Version | License |
|---|---|---|
| esbuild | 0.25.12 | MIT |
| TypeScript | 5.8.3 | Apache-2.0 |
| Playwright | 1.56.1 | Apache-2.0 |
| Prettier | 3.6.2 | MIT |
| @types/react | 18.3.18 | MIT |
| @types/react-dom | 18.3.5 | MIT |
| @types/node | 22.10.2 | MIT |
| csstype / @types/prop-types / undici-types | resolved in package-lock.json | MIT |

Tool licenses and copyright statements remain in their npm packages. `package-lock.json` pins the complete dependency tree. No third-party font is bundled. All brand geometry and UI icons are original code-native SVGs.

## 内置提示词模板与审美库 SKILL

- 九个修图提示词模板源自夏三七 Photoshop 插件的 AI 助手。原始模板与来源标注见 `src/data/prompt-skills.json`。模板保留原作者归属，其许可独立于 Comfdex 源码许可。
- 六个内置「审美库 SKILL」（`src/data/aesthetic-skills.ts`）为 Comfdex 面向 Photoshop / Camera Raw 与平面排版工作流原创编写，方法论部分汲取并致谢社区 MIT / MIT-0 开源项目思路：`yanliudesign/mono-color-skill`（MIT）、`GZ-L/photo-to-poster-skills`（MIT）、`lovstudio/professional-portrait-skill`（MIT）及 `konanok/photo-skills`（MIT-0）。

## 吻君 · 自然光雾

工作流和 ComfyUI 移植由吻君署名，效果源自「自然光雾」Photoshop 插件 0.8.4。Comfdex 提供内置入口和预览界面。节点由独立的 lm_natural_atmosphere 提供，原始第三方声明随节点保存在 NOTICE.txt。
