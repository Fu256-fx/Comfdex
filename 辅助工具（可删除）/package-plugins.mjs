import { zipSync, unzipSync } from "fflate";
import { readdir, readFile, mkdir, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import path from "node:path";
import assert from "node:assert/strict";

const tooling = path.dirname(fileURLToPath(import.meta.url));
const pluginRoot = path.resolve(tooling, "../Comfdex");
const out = path.join(tooling, "交付归档");
const files = {};
async function collect(directory, prefix) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    const name = `${prefix}/${entry.name}`;
    if (entry.isDirectory()) await collect(full, name);
    else if (entry.isFile()) files[name] = new Uint8Array(await readFile(full));
    else throw Error(`Unsupported package entry: ${name}`);
  }
}
for (const name of ["manifest.json", "index.html", "host.js", "LICENSE", "THIRD_PARTY_NOTICES.md"])
  files[`Comfdex/${name}`] = new Uint8Array(await readFile(path.join(pluginRoot, name)));
for (const name of ["icons", "licenses", "webview", "updater", "runtime", "cli"])
  await collect(path.join(pluginRoot, name), `Comfdex/${name}`);

const text = (name) => Buffer.from(files[`Comfdex/${name}`]).toString("utf8");
const manifest = JSON.parse(text("manifest.json"));
const release = JSON.parse(await readFile(path.resolve(tooling, "../src/release.json"), "utf8"));
assert.equal(manifest.id, "dev.wenzi.comfdex");
assert.equal(manifest.version, release.version);
assert.ok(files[`Comfdex/${manifest.main}`]);
for (const name of ["host.js", "webview/app.js", "webview/app.css"])
  assert.ok(files[`Comfdex/${name}`]?.length, `Missing runtime asset: ${name}`);
for (const icon of [...manifest.icons, ...manifest.entrypoints.flatMap((entry) => entry.icons ?? [])])
  assert.ok(files[`Comfdex/${icon.path}`], `Missing icon: ${icon.path}`);
assert.ok(text("host.js").includes(`"${manifest.version}"`));
assert.ok(text("webview/app.js").includes(manifest.version));
assert.ok(files["Comfdex/updater/ComfdexUpdater.exe"]?.length > 1024);
assert.ok(files["Comfdex/updater/ComfdexUpdater.exe.config"]?.length);
assert.ok(files["Comfdex/runtime/ComfdexSdpppRuntime.exe"]?.length > 1024);
assert.ok(files["Comfdex/runtime/runtime.js"]?.length);
assert.ok(files["Comfdex/runtime/native-window.js"]?.length);
assert.ok(files["Comfdex/cli/ComfdexCliBridge.exe"]?.length > 1024);

const instructions = [
  `Comfdex ${manifest.version} — Photoshop PLUGINS 解压安装包`,
  "",
  "安装方法",
  "1. 保存工作并退出 Photoshop。",
  "2. 将压缩包中的 Comfdex 文件夹放到 Photoshop 安装目录的 Plug-ins（PLUGINS）文件夹。",
  "   也可以直接把本压缩包解压到 Plug-ins；应得到 Plug-ins\\Comfdex\\manifest.json。",
  "   不要多套一层版本号文件夹，也不要只复制 manifest.json。",
  `3. 重新启动 Photoshop，在顶部“插件”菜单中打开 Comfdex，确认界面版本为 ${manifest.version}。`,
  "",
  "支持 Photoshop 2025 / 26.0 及以上，宿主需支持本地 UXP WebView。",
  "首次使用：在 Comfdex 设置中填写正在运行的 ComfyUI 地址，连接后读取并选择对应工作流。",
  "ComfyUI、模型和工作流沿用本机安装。",
  "",
  "通过 CLI 使用 Chat 和 Work",
  "1. 在「设置 → 网络」选择独立代理，填写自己的 HTTP 或混合代理地址，测试后保存。",
  "2. 在「本地 CLI」启用并选择已登录的 CLI，或使用「安装并启用」。",
  "3. 选择自动获取的模型并保存。也可点击「获取模型」刷新，或手动填写模型 ID。",
  "4. 在 Chat 或 Work 里选择模型和思考强度。CLI 代理不可用时会停止调用。",
  "",
  "已有旧版本",
  "请备份并移走旧的 Comfdex 插件目录，再放入本包的 Comfdex 文件夹，避免同时加载两个副本。",
  "通过 UXP Developer Tool 加载的旧副本应先 Unload，再使用本包。",
  "不要改动其他插件目录。",
  "",
  "更新说明",
  `https://github.com/${release.repository}/releases/tag/v${manifest.version}`,
  "本版已支持自动更新：设置 → 更新 → 检查更新 → 自动更新。",
  "允许启动更新程序后，它会自动下载并校验新版；保存工作并退出 Photoshop 后自动备份及安装。",
  "更新程序不会强制关闭 Photoshop；完成后可在更新窗口重新打开 Photoshop。",
  "自动更新需要 Windows 和 .NET Framework 4.8（受支持的 Windows 10/11 通常已自带）。",
  "",
  "许可及作者归属见同目录 LICENSE、THIRD_PARTY_NOTICES.md 和 licenses 文件夹。",
  "",
].join("\r\n");
files["Comfdex/安装说明.txt"] = new TextEncoder().encode("\uFEFF" + instructions);

const filename = `Comfdex-${manifest.version}-PLUGINS.zip`;
await mkdir(out, { recursive: true });
const bytes = zipSync(files, { level: 9 });
const archive = path.join(out, filename);
await writeFile(archive, bytes);
const unpacked = unzipSync(new Uint8Array(await readFile(archive)));
assert.deepEqual(Object.keys(unpacked).sort(), Object.keys(files).sort());
for (const [name, original] of Object.entries(files)) {
  assert.ok(name.startsWith("Comfdex/") && !name.includes(".."));
  assert.deepEqual(unpacked[name], original, `Archive entry differs: ${name}`);
}
const report = {
  filename,
  version: manifest.version,
  bytes: bytes.length,
  sha256: createHash("sha256").update(bytes).digest("hex"),
  installPath: "Plug-ins/Comfdex/manifest.json",
  files: Object.keys(files).sort(),
  everyEntryVerified: true,
};
await writeFile(path.join(out, `${filename}.sha256`), `${report.sha256}  ${filename}\n`);
await writeFile(path.join(out, `${filename}.校验.json`), JSON.stringify(report, null, 2) + "\n");
console.log(JSON.stringify({ ...report, files: report.files.length, archive }, null, 2));
