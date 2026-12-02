import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { access, cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { deflateSync } from "node:zlib";
import { desktopOutput } from "./desktop-paths.mjs";

const execFileAsync = promisify(execFile);
const tooling = path.dirname(fileURLToPath(import.meta.url));
const root = path.dirname(tooling);
const pluginRoot = path.join(root, "Comfdex");
const desktopUnpacked = path.join(desktopOutput, "win-unpacked");
const defaultOutDir = path.join(tooling, "交付归档");

if (process.platform !== "win32")
  throw new Error("The Windows all-in-one installer must be built on Windows.");

const release = JSON.parse(await readFile(path.join(root, "src/release.json"), "utf8"));
const version = release.version;
const outArgIndex = process.argv.indexOf("--out");
const outputExe = outArgIndex >= 0 && process.argv[outArgIndex + 1]
  ? path.resolve(process.argv[outArgIndex + 1])
  : path.join(defaultOutDir, `Comfdex-${version}-一键安装.exe`);

await access(path.join(pluginRoot, "manifest.json"));
await access(path.join(desktopUnpacked, "resources", "comfdex-desktop.json"));

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, bytes) {
  const name = Buffer.from(type);
  const out = Buffer.alloc(12 + bytes.length);
  out.writeUInt32BE(bytes.length, 0);
  name.copy(out, 4);
  bytes.copy(out, 8);
  out.writeUInt32BE(crc32(Buffer.concat([name, bytes])), 8 + bytes.length);
  return out;
}

function renderBrandPng(size) {
  const rowBytes = size * 4 + 1;
  const raw = Buffer.alloc(size * rowBytes);
  const pad = 3.2;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      // Dark rounded studio badge background + Comfdex geometric mark
      const nx = ((x + 0.5) / size) * 32;
      const ny = ((y + 0.5) / size) * 32;
      const rx = Math.max(0, Math.abs(nx - 16) - 11.2);
      const ry = Math.max(0, Math.abs(ny - 16) - 11.2);
      const inBadge = rx * rx + ry * ry <= 4.8 * 4.8;
      let rgba = inBadge ? [20, 25, 35, 255] : [0, 0, 0, 0];
      if (inBadge) {
        const u = ((nx - pad) * 32) / (32 - pad * 2);
        const v = ((ny - pad) * 32) / (32 - pad * 2);
        if (u >= 2 && u < 16 && v >= 2 && v < 30) rgba = [108, 159, 255, 255];
        if (u >= 19 && v >= 2 && u <= 30 && v <= 13 && (u - 19) ** 2 + (v - 13) ** 2 <= 121)
          rgba = [144, 183, 255, 255];
        if ((u - 24.5) ** 2 + (v - 24.5) ** 2 <= 5.5 ** 2) rgba = [230, 187, 90, 255];
      }
      Buffer.from(rgba).copy(raw, y * rowBytes + 1 + x * 4);
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8;
  header[9] = 6;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", header),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function buildMultiSizeIco(sizes) {
  const pngs = sizes.map((size) => ({ size, data: renderBrandPng(size) }));
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(pngs.length, 4);
  const dir = Buffer.alloc(pngs.length * 16);
  let offset = 6 + dir.length;
  pngs.forEach(({ size, data }, i) => {
    const base = i * 16;
    dir[base + 0] = size >= 256 ? 0 : size;
    dir[base + 1] = size >= 256 ? 0 : size;
    dir[base + 2] = 0;
    dir[base + 3] = 0;
    dir.writeUInt16LE(1, base + 4);
    dir.writeUInt16LE(32, base + 6);
    dir.writeUInt32LE(data.length, base + 8);
    dir.writeUInt32LE(offset, base + 12);
    offset += data.length;
  });
  return Buffer.concat([header, dir, ...pngs.map((p) => p.data)]);
}

const guideTxt = [
  `Comfdex ${version} 超简单说明书（1分钟学会）`,
  "================================================",
  "",
  "不用懂代码，记住下面 4 件小事就能马上开始画图和修图：",
  "",
  "【第 1 步：怎么打开它？】",
  "装好以后你有两个入口，功能一样，顺手用哪个都行：",
  "  1. 桌面版：直接双击桌面上的「Comfdex 桌面版」图标。",
  "     小技巧：点窗口右上角的图钉图标，窗口会一直浮在 PS 前面，不用来回切窗口！",
  "  2. PS 插件版：先关掉再重新打开 Photoshop，点顶部菜单「插件」→「Comfdex」。",
  "",
  "【第 2 步：想用「云端生图」或「提示词生成器」？】",
  "（不需要装本地 ComfyUI，填一个 Key 就能直接用）",
  "  1. 点右上角小齿轮「设置」→「模型服务」。",
  "  2. 选一个服务（比如 DeepSeek 或 GRS 云端生图），粘贴你的 API Key，点「保存」。",
  "  3. 回到主界面写想法或上传参考图，点「生成图片」就行！",
  "     桌面版点「保存图片」存电脑；PS 里可以直接点「回贴到 PS 新图层」。",
  "",
  "【第 3 步：想连你电脑上的本地 ComfyUI 做修图？】",
  "  1. 先启动你电脑里的 ComfyUI。",
  "  2. 点 Comfdex 右上角「未连接」，填好地址（默认 http://127.0.0.1:8188），点「连接 ComfyUI」。",
  "  3. 变成「连接成功」后，在 PS 里框选一块区域（或不框选整张图），选个工具点「运行」，完成后自动贴回 PS 新图层。",
  "",
  "【第 4 步：以后有新版本怎么升级？】",
  "  点右上角「设置」→「更新」→「检查更新」→「自动更新」。",
  "  按提示先关掉 PS 和桌面版，它会自动把两个版本一起升级好，你的 Key 和设置全都不会丢！",
  "",
  "【常见问题（3 句话解决）】",
  "  • PS 菜单里看不到 Comfdex？ → 请彻底关闭 Photoshop 再重新打开（需要 Photoshop 2025 / 26.0 或更高版本）。",
  "  • 想换界面配色？ → 点右上角主题图标，可以一键切换 PS 蓝 / Codex 墨黑 / Claude 暖炭 / 极简灰黑。",
  "  • 想卸载？ → 桌面版和用户数据都在安装目录里，不想用了直接删掉文件夹和插件目录就行，不留垃圾。",
  "",
].join("\r\n");

const guideHtml = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Comfdex ${version} 新手说明书（1分钟学会）</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    padding: 36px 20px 60px;
    background: #11141b;
    color: #eef2f8;
    font: 15px/1.75 "Microsoft YaHei UI", "Segoe UI", system-ui, sans-serif;
  }
  main { max-width: 740px; margin: 0 auto; }
  .hero {
    display: flex;
    align-items: center;
    gap: 16px;
    padding: 22px 24px;
    border-radius: 16px;
    background: #181e29;
    border: 1px solid rgba(154,188,255,.22);
    margin-bottom: 22px;
  }
  .hero h1 { margin: 0; font-size: 24px; line-height: 1.3; }
  .hero p { margin: 4px 0 0; color: #9aa7bd; font-size: 14px; }
  .step {
    padding: 20px 24px;
    border-radius: 14px;
    background: #171c26;
    border: 1px solid rgba(214,228,255,.09);
    margin-bottom: 14px;
  }
  .step h2 {
    margin: 0 0 10px;
    font-size: 17px;
    display: flex;
    align-items: center;
    gap: 10px;
  }
  .num {
    display: inline-grid;
    place-items: center;
    width: 26px;
    height: 26px;
    border-radius: 999px;
    background: #79a7ff;
    color: #0b1424;
    font-size: 13px;
    font-weight: 700;
    flex-shrink: 0;
  }
  ul, ol { margin: 0; padding-left: 20px; }
  li { margin: 6px 0; color: #d5ddeb; }
  strong { color: #ffffff; }
  .tip {
    margin-top: 10px;
    padding: 10px 14px;
    border-radius: 10px;
    background: rgba(121,167,255,.1);
    border: 1px solid rgba(121,167,255,.25);
    color: #c7dcff;
    font-size: 13.5px;
  }
  code {
    padding: 2px 6px;
    border-radius: 6px;
    background: #0e1118;
    border: 1px solid rgba(214,228,255,.12);
    color: #b6d0ff;
    font-family: Consolas, monospace;
    font-size: 13px;
  }
  footer { text-align: center; margin-top: 26px; color: #6f7c93; font-size: 12.5px; }
</style>
</head>
<body>
<main>
  <section class="hero">
    <svg width="44" height="44" viewBox="0 0 32 32" aria-hidden="true">
      <path fill="#6c9fff" d="M2 2h14v28H2z"/>
      <path fill="#90b7ff" d="M19 2a11 11 0 0 1 11 11H19Z"/>
      <circle fill="#e6bb5a" cx="24.5" cy="24.5" r="5.5"/>
    </svg>
    <div>
      <h1>Comfdex ${version} 新手说明书</h1>
      <p>不用懂代码，记住下面 4 件小事，1 分钟就能开始修图和画图！</p>
    </div>
  </section>

  <section class="step">
    <h2><span class="num">1</span> 怎么打开它？</h2>
    <ul>
      <li><strong>桌面版</strong>：直接双击桌面上的「<strong>Comfdex 桌面版</strong>」图标就能打开。</li>
      <li><strong>PS 插件版</strong>：先关掉再重新打开 Photoshop，点顶部菜单 <strong>「插件」→「Comfdex」</strong>。</li>
    </ul>
    <div class="tip">💡 小技巧：桌面版右上角有一个 <strong>📌 图钉按钮</strong>，点一下就会一直浮在 PS 窗口最前面，不用来回切窗口！</div>
  </section>

  <section class="step">
    <h2><span class="num">2</span> 想用「云端生图」或「提示词生成器」？</h2>
    <p style="margin:0 0 8px;color:#9aa7bd;font-size:13.5px;">不需要装本地 ComfyUI，只要填一个 Key 就能马上用：</p>
    <ol>
      <li>点界面右上角的 <strong>⚙️ 设置（小齿轮）</strong> → 切换到 <strong>「模型服务」</strong>。</li>
      <li>选一个服务（比如 DeepSeek 或 GRS 云端生图），把你的 <strong>API Key</strong> 粘贴进去。</li>
      <li>点 <strong>「保存」</strong>，回到主界面就能直接聊提示词、传图生成图片啦！</li>
    </ol>
    <div class="tip">💡 桌面版生成完点「保存图片」存到电脑；PS 插件里还能一键「回贴到 PS 新图层」。</div>
  </section>

  <section class="step">
    <h2><span class="num">3</span> 想连你电脑上的本地 ComfyUI 修图？</h2>
    <ol>
      <li>先启动你电脑上的 <strong>ComfyUI</strong>。</li>
      <li>点 Comfdex 右上角 <strong>「未连接」</strong>，填好地址（默认 <code>http://127.0.0.1:8188</code>），点 <strong>「连接 ComfyUI」</strong>。</li>
      <li>变成 <strong>「连接成功」</strong> 后，在 PS 里框选想改的区域（或不框选整张图），选个工具点 <strong>「运行」</strong>，结果会自动贴回 PS 新图层。</li>
    </ol>
  </section>

  <section class="step">
    <h2><span class="num">4</span> 以后有新版怎么升级？</h2>
    <p style="margin:0;color:#d5ddeb;">点右上角 <strong>⚙️ 设置 → 更新 → 检查更新 → 自动更新</strong>。按提示退出 PS 和桌面版后，它会自动把<strong>两个版本一起升级好</strong>，你保存的 Key、配置和快捷方式全都不会丢！</p>
  </section>

  <section class="step">
    <h2><span class="num">?</span> 3 句话解决常见问题</h2>
    <ul>
      <li><strong>PS 菜单里看不到 Comfdex？</strong> 请彻底退出 Photoshop 再重新打开（需要 Photoshop 2025 / 26.0 或更高版本）。</li>
      <li><strong>想换界面颜色？</strong> 点右上角的 <strong>🌗 主题图标</strong>，可一键切换 PS 蓝、Codex 墨黑、Claude 暖炭、极简灰黑。</li>
      <li><strong>不想用了怎么卸载？</strong> 桌面版和你的数据都在安装目录里，直接删除目录和插件文件夹即可，干干净净不留垃圾。</li>
    </ul>
  </section>

  <footer>Comfdex ${version} · 官方项目仓库：github.com/${release.repository}</footer>
</main>
</body>
</html>
`;

async function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest()));
  });
}

async function appendStream(sourcePath, targetStream) {
  return new Promise((resolve, reject) => {
    const rs = createReadStream(sourcePath);
    rs.on("error", reject);
    rs.on("end", resolve);
    rs.pipe(targetStream, { end: false });
  });
}

const stage = await mkdtemp(path.join(os.tmpdir(), "comfdex-aio-build-"));
try {
  // 1. Build crisp multi-size ICO
  const icoPath = path.join(stage, "comfdex.ico");
  await writeFile(icoPath, buildMultiSizeIco([16, 32, 48, 64, 256]));

  // 2. Compile C# GUI Installer stub into clean TEMP (Medium integrity!)
  const metaCs = path.join(stage, "InstallerMeta.cs");
  await writeFile(
    metaCs,
    `namespace ComfdexInstaller { internal static class InstallerMeta { internal const string Version = "${version}"; } }\n`,
    "utf8",
  );
  const stubExe = path.join(stage, "ComfdexInstallerStub.exe");
  const compiler = path.join(process.env.WINDIR || "C:\\Windows", "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
  await execFileAsync(
    compiler,
    [
      "/nologo",
      "/optimize+",
      "/platform:x64",
      "/codepage:65001",
      "/target:winexe",
      "/main:ComfdexInstaller.InstallerForm",
      `/win32icon:${icoPath}`,
      `/out:${stubExe}`,
      "/reference:System.IO.Compression.dll",
      "/reference:System.IO.Compression.FileSystem.dll",
      "/reference:System.Web.Extensions.dll",
      "/reference:System.Windows.Forms.dll",
      "/reference:System.Drawing.dll",
      path.join(root, "src", "installer", "ComfdexInstaller.cs"),
      metaCs,
    ],
    { windowsHide: true },
  );

  // 3. Build embedded payload ZIP (plugin + desktop + beginner HTML/TXT manual)
  const payloadDir = path.join(stage, "payload");
  const pluginStage = path.join(payloadDir, "plugin", "Comfdex");
  const desktopStage = path.join(payloadDir, "desktop");
  const guideStage = path.join(payloadDir, "guide");
  await Promise.all([
    mkdir(pluginStage, { recursive: true }),
    mkdir(desktopStage, { recursive: true }),
    mkdir(guideStage, { recursive: true }),
  ]);

  for (const name of ["manifest.json", "index.html", "host.js", "LICENSE", "THIRD_PARTY_NOTICES.md"])
    await cp(path.join(pluginRoot, name), path.join(pluginStage, name));
  for (const name of ["icons", "licenses", "webview", "updater", "runtime"])
    await cp(path.join(pluginRoot, name), path.join(pluginStage, name), { recursive: true });
  await cp(desktopUnpacked, desktopStage, { recursive: true });
  await writeFile(path.join(guideStage, "新手说明书（1分钟学会）.html"), guideHtml, "utf8");
  await writeFile(path.join(guideStage, "新手说明书（1分钟学会）.txt"), "\uFEFF" + guideTxt, "utf8");
  await writeFile(
    path.join(payloadDir, "update-manifest.json"),
    JSON.stringify({
      schemaVersion: 1,
      version,
      pluginId: "dev.wenzi.comfdex",
      desktopAppId: "dev.wenzi.comfdex.desktop",
      desktopExecutable: "Comfdex Desktop.exe",
    }, null, 2) + "\n",
  );

  const payloadZip = path.join(stage, "payload.zip");
  const packPs1 = path.join(stage, "pack.ps1");
  await writeFile(
    packPs1,
    [
      "param([string]$SourceDir, [string]$ZipPath)",
      "$ErrorActionPreference = 'Stop'",
      "Add-Type -AssemblyName System.IO.Compression",
      "Add-Type -AssemblyName System.IO.Compression.FileSystem",
      "$root = (Resolve-Path -LiteralPath $SourceDir).Path.TrimEnd('\\') + '\\'",
      "$fs = [System.IO.File]::Open($ZipPath, [System.IO.FileMode]::Create)",
      "try {",
      "  $zip = New-Object System.IO.Compression.ZipArchive($fs, [System.IO.Compression.ZipArchiveMode]::Create, $false)",
      "  try {",
      "    foreach ($file in (Get-ChildItem -LiteralPath $SourceDir -Recurse -File | Sort-Object FullName)) {",
      "      $rel = $file.FullName.Substring($root.Length).Replace('\\', '/')",
      "      $entry = $zip.CreateEntry($rel, [System.IO.Compression.CompressionLevel]::Optimal)",
      "      $in = [System.IO.File]::OpenRead($file.FullName)",
      "      try { $out = $entry.Open(); try { $in.CopyTo($out) } finally { $out.Dispose() } } finally { $in.Dispose() }",
      "    }",
      "  } finally { $zip.Dispose() }",
      "} finally { $fs.Dispose() }",
    ].join("\r\n"),
    "utf8",
  );
  await execFileAsync(
    "powershell.exe",
    ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", packPs1, payloadDir, payloadZip],
    { windowsHide: true },
  );

  // 4. Assemble final self-contained EXE = [stubExe] + [payloadZip] + [56-byte footer]
  const stubStat = await stat(stubExe);
  const zipStat = await stat(payloadZip);
  const zipSha = await sha256File(payloadZip);
  assert.equal(zipSha.length, 32);

  const footer = Buffer.alloc(56);
  footer.write("CMFDX101", 0, 8, "ascii");
  footer.writeBigInt64LE(BigInt(stubStat.size), 8);
  footer.writeBigInt64LE(BigInt(zipStat.size), 16);
  zipSha.copy(footer, 24);

  await mkdir(path.dirname(outputExe), { recursive: true });
  const ws = createWriteStream(outputExe);
  await appendStream(stubExe, ws);
  await appendStream(payloadZip, ws);
  await new Promise((resolve, reject) => {
    ws.on("error", reject);
    ws.end(footer, resolve);
  });

  const finalStat = await stat(outputExe);
  const finalSha = (await sha256File(outputExe)).toString("hex");
  if (process.argv.includes("--sha256")) {
    await writeFile(`${outputExe}.sha256`, `${finalSha}  ${path.basename(outputExe)}\n`);
  }
  console.log(JSON.stringify({
    outputExe,
    version,
    sizeMB: Number((finalStat.size / (1024 * 1024)).toFixed(1)),
    bytes: finalStat.size,
    sha256: finalSha,
  }, null, 2));
} finally {
  await rm(stage, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
