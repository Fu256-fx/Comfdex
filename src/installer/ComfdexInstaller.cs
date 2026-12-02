using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.IO.Compression;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Win32;

namespace ComfdexInstaller {
  internal sealed class InstallPlan {
    public bool installDesktop { get; set; }
    public string desktopRoot { get; set; }
    public bool createDesktopShortcut { get; set; }
    public bool installPlugin { get; set; }
    public string pluginTarget { get; set; }
    public string shortcutDirOverride { get; set; }
    public string startMenuDirOverride { get; set; }
    public string registryPathOverride { get; set; }
    public bool skipProcessCheck { get; set; }
  }

  internal sealed class PayloadHeader {
    public long Offset;
    public long Length;
    public string Sha256;
  }

  internal sealed class SubStream : Stream {
    private readonly Stream inner;
    private readonly long start;
    private readonly long length;
    private long pos;

    internal SubStream(Stream stream, long offset, long size) {
      inner = stream;
      start = offset;
      length = size;
      pos = 0;
      inner.Seek(start, SeekOrigin.Begin);
    }

    public override bool CanRead { get { return true; } }
    public override bool CanSeek { get { return true; } }
    public override bool CanWrite { get { return false; } }
    public override long Length { get { return length; } }
    public override long Position {
      get { return pos; }
      set { Seek(value, SeekOrigin.Begin); }
    }

    public override void Flush() { }

    public override int Read(byte[] buffer, int offset, int count) {
      long remaining = length - pos;
      if (remaining <= 0) return 0;
      if (count > remaining) count = (int)remaining;
      if (inner.Position != start + pos) inner.Seek(start + pos, SeekOrigin.Begin);
      int read = inner.Read(buffer, offset, count);
      pos += read;
      return read;
    }

    public override long Seek(long offset, SeekOrigin origin) {
      long target = origin == SeekOrigin.Begin ? offset : (origin == SeekOrigin.Current ? pos + offset : length + offset);
      if (target < 0 || target > length) throw new ArgumentOutOfRangeException("offset");
      pos = target;
      inner.Seek(start + pos, SeekOrigin.Begin);
      return pos;
    }

    public override void SetLength(long value) { throw new NotSupportedException(); }
    public override void Write(byte[] buffer, int offset, int count) { throw new NotSupportedException(); }
  }

  [ComImport]
  [Guid("00021401-0000-0000-C000-000000000046")]
  internal class ShellLinkCoClass { }

  [ComImport]
  [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  [Guid("000214F9-0000-0000-C000-000000000046")]
  internal interface IShellLinkW {
    void GetPath([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder pszFile, int cchMaxPath, IntPtr pfd, uint fFlags);
    void GetIDList(out IntPtr ppidl);
    void SetIDList(IntPtr pidl);
    void GetDescription([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder pszName, int cchMaxName);
    void SetDescription([MarshalAs(UnmanagedType.LPWStr)] string pszName);
    void GetWorkingDirectory([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder pszDir, int cchMaxPath);
    void SetWorkingDirectory([MarshalAs(UnmanagedType.LPWStr)] string pszDir);
    void GetArguments([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder pszArgs, int cchMaxPath);
    void SetArguments([MarshalAs(UnmanagedType.LPWStr)] string pszArgs);
    void GetHotkey(out short pwHotkey);
    void SetHotkey(short wHotkey);
    void GetShowCmd(out int piShowCmd);
    void SetShowCmd(int iShowCmd);
    void GetIconLocation([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder pszIconPath, int cchIconPath, out int piIcon);
    void SetIconLocation([MarshalAs(UnmanagedType.LPWStr)] string pszIconPath, int iIcon);
    void SetRelativePath([MarshalAs(UnmanagedType.LPWStr)] string pszPathRel, uint dwReserved);
    void Resolve(IntPtr hwnd, uint fFlags);
    void SetPath([MarshalAs(UnmanagedType.LPWStr)] string pszFile);
  }

  [ComImport]
  [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  [Guid("0000010b-0000-0000-C000-000000000046")]
  internal interface IPersistFile {
    void GetClassID(out Guid pClassID);
    [PreserveSig] int IsDirty();
    void Load([In, MarshalAs(UnmanagedType.LPWStr)] string pszFileName, uint dwMode);
    void Save([In, MarshalAs(UnmanagedType.LPWStr)] string pszFileName, [In, MarshalAs(UnmanagedType.Bool)] bool fRemember);
    void SaveCompleted([In, MarshalAs(UnmanagedType.LPWStr)] string pszFileName);
    void GetCurFile([MarshalAs(UnmanagedType.LPWStr)] out string ppszFileName);
  }

  internal static class ShortcutWriter {
    internal static void Create(string lnkPath, string targetPath, string workingDir, string arguments, string description) {
      Action work = delegate() {
        Directory.CreateDirectory(Path.GetDirectoryName(lnkPath));
        var link = (IShellLinkW)new ShellLinkCoClass();
        try {
          link.SetPath(Path.GetFullPath(targetPath));
          link.SetWorkingDirectory(Path.GetFullPath(workingDir));
          link.SetArguments(arguments ?? "");
          if (!String.IsNullOrEmpty(description)) link.SetDescription(description);
          ((IPersistFile)link).Save(Path.GetFullPath(lnkPath), true);
        } finally {
          Marshal.FinalReleaseComObject(link);
        }
      };
      if (Thread.CurrentThread.GetApartmentState() == ApartmentState.STA) {
        work();
        return;
      }
      Exception caught = null;
      var thread = new Thread(delegate() {
        try { work(); } catch (Exception ex) { caught = ex; }
      });
      thread.SetApartmentState(ApartmentState.STA);
      thread.Start();
      thread.Join();
      if (caught != null) throw new IOException(caught.Message, caught);
    }
  }

  internal static class InstallerCore {
    internal const string PluginId = "dev.wenzi.comfdex";
    internal const string DesktopExeName = "Comfdex Desktop.exe";
    internal const string GuideHtmlName = "新手说明书（1分钟学会）.html";
    internal const string GuideTxtName = "新手说明书（1分钟学会）.txt";
    private const string Magic = "CMFDX101";

    internal static readonly string QuickGuidePlain =
      "Comfdex " + InstallerMeta.Version + " 超简单说明书（1分钟学会）\r\n" +
      "================================================\r\n\r\n" +
      "不用懂代码，记住下面 4 件小事就能开始修图和画图：\r\n\r\n" +
      "【第 1 步：怎么打开它？】\r\n" +
      "装好以后你有两个入口，功能一样，顺手用哪个都行：\r\n" +
      "  1. 桌面版：直接双击桌面上的「Comfdex 桌面版」图标。\r\n" +
      "     小技巧：点窗口右上角的图钉图标，窗口会一直浮在 PS 前面，不用来回切换！\r\n" +
      "  2. PS 插件版：先关掉再重新打开 Photoshop，点顶部菜单「插件」→「Comfdex」。\r\n\r\n" +
      "【第 2 步：想直接用「云端生图」或「提示词生成器」？】\r\n" +
      "（不需要装本地 ComfyUI，填好 Key 就能用）\r\n" +
      "  1. 点右上角小齿轮「设置」→「模型服务」。\r\n" +
      "  2. 选一个服务（如 DeepSeek 或 GRS 云端生图），粘贴你的 API Key，点「保存」。\r\n" +
      "  3. 回到主界面写想法或上传参考图，点「生成图片」就行！\r\n" +
      "     桌面版可点「保存图片」，PS 里可一键「回贴到 PS 新图层」。\r\n\r\n" +
      "【第 3 步：想连你电脑上的本地 ComfyUI 做修图？】\r\n" +
      "  1. 先启动你电脑里的 ComfyUI。\r\n" +
      "  2. 点 Comfdex 右上角「未连接」，填好地址（默认 http://127.0.0.1:8188），点「连接 ComfyUI」。\r\n" +
      "  3. 变成「连接成功」后，在 PS 里框选区域（或不框选整张图），选个工具点「运行」，等完成自动回贴新图层。\r\n\r\n" +
      "【第 4 步：以后有新版本怎么升级？】\r\n" +
      "  点右上角「设置」→「更新」→「检查更新」→「自动更新」。\r\n" +
      "  按提示退出 PS 和桌面版后，它会自动把两个版本一起升级好，你的 Key 和设置不会丢！\r\n\r\n" +
      "【3 个常见小问题】\r\n" +
      "  • PS 菜单里看不到 Comfdex？ → 请彻底退出 Photoshop 再重新打开（需要 PS 2025 / 26.0 或更高版本）。\r\n" +
      "  • 想换皮肤颜色？ → 点右上角的主题图标，可切 PS 蓝 / Codex 墨黑 / Claude 暖炭 / 极简灰黑。\r\n" +
      "  • 不想要了怎么删？ → 桌面版和用户数据都在安装目录里，直接删文件夹和插件目录就行，不留残留。\r\n";

    internal static PayloadHeader ReadPayloadHeader(string exePath) {
      using (var fs = new FileStream(exePath, FileMode.Open, FileAccess.Read, FileShare.Read)) {
        if (fs.Length < 56) throw new InvalidDataException("安装包文件不完整，请重新获取完整安装包。");
        fs.Seek(fs.Length - 56, SeekOrigin.Begin);
        byte[] footer = new byte[56];
        int read = fs.Read(footer, 0, 56);
        if (read != 56) throw new InvalidDataException("无法读取安装包校验信息。");
        string magic = Encoding.ASCII.GetString(footer, 0, 8);
        if (magic != Magic) throw new InvalidDataException("安装包未包含内置程序数据，请使用正式发布的一键安装包。");
        long offset = BitConverter.ToInt64(footer, 8);
        long length = BitConverter.ToInt64(footer, 16);
        if (offset <= 0 || length <= 0 || offset + length != fs.Length - 56)
          throw new InvalidDataException("安装包数据长度校验失败，可能下载不完整。");
        string sha = BitConverter.ToString(footer, 24, 32).Replace("-", "").ToLowerInvariant();
        return new PayloadHeader { Offset = offset, Length = length, Sha256 = sha };
      }
    }

    internal static void VerifyPayloadSha(string exePath, PayloadHeader header, Action<int> onProgress, CancellationToken token) {
      using (var fs = new FileStream(exePath, FileMode.Open, FileAccess.Read, FileShare.Read))
      using (var sha = SHA256.Create()) {
        fs.Seek(header.Offset, SeekOrigin.Begin);
        byte[] buffer = new byte[131072];
        long remaining = header.Length;
        long done = 0;
        int lastPct = -1;
        while (remaining > 0) {
          token.ThrowIfCancellationRequested();
          int toRead = remaining > buffer.Length ? buffer.Length : (int)remaining;
          int read = fs.Read(buffer, 0, toRead);
          if (read <= 0) throw new InvalidDataException("安装包读取中断，请重新下载。");
          sha.TransformBlock(buffer, 0, read, null, 0);
          remaining -= read;
          done += read;
          int pct = (int)(done * 100L / header.Length);
          if (pct != lastPct) { lastPct = pct; if (onProgress != null) onProgress(pct); }
        }
        sha.TransformFinalBlock(new byte[0], 0, 0);
        string actual = BitConverter.ToString(sha.Hash).Replace("-", "").ToLowerInvariant();
        if (!String.Equals(actual, header.Sha256, StringComparison.OrdinalIgnoreCase))
          throw new InvalidDataException("安装包完整性校验失败（文件可能损坏），请重新下载后再安装。");
      }
    }

    internal static string DefaultRegistryPath() {
      return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Comfdex", "installations.json");
    }

    private static Dictionary<string, object> ReadJsonObject(string path) {
      try {
        if (!File.Exists(path)) return null;
        return new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(File.ReadAllText(path, Encoding.UTF8));
      } catch {
        return null;
      }
    }

    private static string GetStr(Dictionary<string, object> dict, string key) {
      object v;
      return dict != null && dict.TryGetValue(key, out v) ? v as string : null;
    }

    internal static string DetectDefaultDesktopRoot() {
      var reg = ReadJsonObject(DefaultRegistryPath());
      string existing = GetStr(reg, "desktopTarget");
      if (!String.IsNullOrWhiteSpace(existing)) {
        try {
          string full = Path.GetFullPath(existing).TrimEnd(Path.DirectorySeparatorChar);
          string leaf = Path.GetFileName(full);
          string parent = Path.GetDirectoryName(full);
          string grand = parent != null ? Path.GetDirectoryName(parent) : null;
          if (leaf.Equals("win-unpacked", StringComparison.OrdinalIgnoreCase) &&
              grand != null && Path.GetFileName(grand).Equals("版本", StringComparison.OrdinalIgnoreCase)) {
            string root = Path.GetDirectoryName(grand);
            if (!String.IsNullOrWhiteSpace(root)) return root;
          }
          if (!String.IsNullOrWhiteSpace(parent)) return full;
        } catch { }
      }
      try {
        var dDrive = new DriveInfo("D");
        if (dDrive.IsReady && dDrive.DriveType == DriveType.Fixed) {
          string candidate = @"D:\Comfdex桌面版";
          return candidate;
        }
      } catch { }
      return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Comfdex桌面版");
    }

    internal sealed class PluginOption {
      public string Label;
      public string Path;
      public override string ToString() { return Label; }
    }

    internal static List<PluginOption> DetectPhotoshopPluginTargets() {
      var options = new List<PluginOption>();
      var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
      Action<string, string> add = delegate(string label, string dir) {
        if (String.IsNullOrWhiteSpace(dir)) return;
        try {
          string full = Path.GetFullPath(dir).TrimEnd(Path.DirectorySeparatorChar);
          if (seen.Add(full)) options.Add(new PluginOption { Label = label + " — " + full, Path = full });
        } catch { }
      };

      // 1. Existing registered or UXP External install (prioritize updating existing install so no duplicate copies).
      var reg = ReadJsonObject(DefaultRegistryPath());
      string regPlugin = GetStr(reg, "pluginTarget");
      if (!String.IsNullOrWhiteSpace(regPlugin) && Directory.Exists(regPlugin))
        add("已有插件位置（推荐覆盖升级）", regPlugin);

      string externalDir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "Adobe", "UXP", "Plugins", "External", PluginId);
      if (Directory.Exists(externalDir))
        add("已有 UXP 插件目录（推荐覆盖升级）", externalDir);

      // 2. Installed Adobe Photoshop versions from Registry (HKLM) and standard folders.
      var psRoots = new List<string>();
      var seenPs = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
      Action<string> addPsRoot = delegate(string dir) {
        if (String.IsNullOrWhiteSpace(dir)) return;
        try {
          string full = Path.GetFullPath(dir).TrimEnd(Path.DirectorySeparatorChar);
          if (Directory.Exists(full) && Directory.Exists(Path.Combine(full, "Plug-ins")) && seenPs.Add(full))
            psRoots.Add(full);
        } catch { }
      };

      try {
        using (RegistryKey key = Registry.LocalMachine.OpenSubKey(@"SOFTWARE\Adobe\Photoshop")) {
          if (key != null) {
            foreach (string subName in key.GetSubKeyNames()) {
              using (RegistryKey sub = key.OpenSubKey(subName)) {
                if (sub != null) addPsRoot(sub.GetValue("ApplicationPath") as string);
              }
            }
          }
        }
      } catch { }

      var searchAdobeDirs = new List<string>();
      string pf = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
      if (!String.IsNullOrEmpty(pf)) searchAdobeDirs.Add(Path.Combine(pf, "Adobe"));
      foreach (DriveInfo drive in DriveInfo.GetDrives()) {
        try {
          if (!drive.IsReady || drive.DriveType != DriveType.Fixed) continue;
          searchAdobeDirs.Add(Path.Combine(drive.RootDirectory.FullName, "Program Files", "Adobe"));
          searchAdobeDirs.Add(Path.Combine(drive.RootDirectory.FullName, "Adobe"));
        } catch { }
      }
      foreach (string adobeDir in searchAdobeDirs) {
        if (!Directory.Exists(adobeDir)) continue;
        try {
          foreach (string dir in Directory.GetDirectories(adobeDir, "Adobe Photoshop*"))
            addPsRoot(dir);
        } catch { }
      }

      // Sort newest Photoshop versions first (e.g., 2026 before 2025, stable before Beta).
      psRoots.Sort(delegate(string a, string b) { return String.Compare(b, a, StringComparison.OrdinalIgnoreCase); });
      foreach (string psRoot in psRoots) {
        string psName = Path.GetFileName(psRoot);
        add(psName, Path.Combine(psRoot, "Plug-ins", "Comfdex"));
      }
      return options;
    }

    internal static string NormalizePluginDirectory(string selected) {
      string full = Path.GetFullPath(selected).TrimEnd(Path.DirectorySeparatorChar);
      string leaf = Path.GetFileName(full);
      if (leaf.Equals("Comfdex", StringComparison.OrdinalIgnoreCase) || leaf.Equals(PluginId, StringComparison.OrdinalIgnoreCase))
        return full;
      if (leaf.Equals("Plug-ins", StringComparison.OrdinalIgnoreCase) || leaf.Equals("PLUGINS", StringComparison.OrdinalIgnoreCase))
        return Path.Combine(full, "Comfdex");
      if (Directory.Exists(Path.Combine(full, "Plug-ins")))
        return Path.Combine(full, "Plug-ins", "Comfdex");
      return Path.Combine(full, "Comfdex");
    }

    internal static bool IsProcessRunning(string name) {
      foreach (Process p in Process.GetProcessesByName(name)) using (p) { if (!p.HasExited) return true; }
      return false;
    }

    internal static bool NeedsElevation(InstallPlan plan) {
      var dirsToCheck = new List<string>();
      if (plan.installDesktop && !String.IsNullOrWhiteSpace(plan.desktopRoot))
        dirsToCheck.Add(plan.desktopRoot);
      if (plan.installPlugin && !String.IsNullOrWhiteSpace(plan.pluginTarget))
        dirsToCheck.Add(Path.GetDirectoryName(plan.pluginTarget));
      foreach (string dir in dirsToCheck) {
        if (!CanWriteDirectory(dir)) return true;
      }
      return false;
    }

    private static bool CanWriteDirectory(string target) {
      try {
        string current = Path.GetFullPath(target);
        while (!Directory.Exists(current)) {
          string parent = Path.GetDirectoryName(current);
          if (String.IsNullOrEmpty(parent) || parent == current) break;
          current = parent;
        }
        if (!Directory.Exists(current)) return false;
        string probe = Path.Combine(current, ".comfdex-write-probe-" + Guid.NewGuid().ToString("N"));
        using (var fs = new FileStream(probe, FileMode.CreateNew, FileAccess.Write, FileShare.None)) fs.WriteByte(1);
        File.Delete(probe);
        return true;
      } catch (UnauthorizedAccessException) {
        return false;
      } catch {
        return false;
      }
    }

    private static string SafeRelative(string entryName, string prefix) {
      string norm = entryName.Replace('\\', '/');
      if (!norm.StartsWith(prefix, StringComparison.Ordinal) || norm.Contains(":"))
        throw new InvalidDataException("安装包包含非法路径：" + entryName);
      string rel = norm.Substring(prefix.Length);
      if (rel == "" || rel.EndsWith("/")) return "";
      foreach (string seg in rel.Split('/')) {
        if (seg == "" || seg == "." || seg == ".." || seg.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0)
          throw new InvalidDataException("安装包包含非法文件名：" + entryName);
      }
      return rel;
    }

    private static void ExtractPrefix(ZipArchive zip, string prefix, string destination, bool stageManifest, Action<int> onFileDone) {
      Directory.CreateDirectory(destination);
      foreach (ZipArchiveEntry entry in zip.Entries) {
        string norm = entry.FullName.Replace('\\', '/');
        if (!norm.StartsWith(prefix, StringComparison.Ordinal)) continue;
        if (((entry.ExternalAttributes >> 16) & 0xF000) == 0xA000)
          throw new InvalidDataException("安装包不允许符号链接。");
        string rel = SafeRelative(norm, prefix);
        if (rel == "") continue;
        if (stageManifest && rel.Equals("manifest.json", StringComparison.OrdinalIgnoreCase))
          rel = "manifest.json.comfdex-staged";
        string full = Path.GetFullPath(Path.Combine(destination, rel.Replace('/', Path.DirectorySeparatorChar)));
        if (!full.StartsWith(Path.GetFullPath(destination).TrimEnd(Path.DirectorySeparatorChar) + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase))
          throw new InvalidDataException("安装包路径越界。");
        Directory.CreateDirectory(Path.GetDirectoryName(full));
        using (var input = entry.Open())
        using (var output = new FileStream(full, FileMode.Create, FileAccess.Write, FileShare.None)) {
          input.CopyTo(output, 65536);
        }
        if (onFileDone != null) onFileDone(1);
      }
    }

    internal sealed class RunOutcome {
      public string DesktopExe;
      public string DesktopUserData;
      public string GuideHtmlPath;
      public string PluginPath;
    }

    internal static RunOutcome Execute(string exePath, InstallPlan plan, Action<int, string> report, CancellationToken token) {
      if (!plan.installDesktop && !plan.installPlugin)
        throw new InvalidDataException("请至少勾选一项要安装的内容。");

      report(2, "正在校验安装包完整性…");
      PayloadHeader header = ReadPayloadHeader(exePath);
      VerifyPayloadSha(exePath, header, delegate(int p) {
        report(2 + p * 23 / 100, "正在校验安装包完整性… " + p + "%");
      }, token);

      var outcome = new RunOutcome();
      string finalDesktopDir = null;
      string desktopUserData = null;
      string finalPluginDir = null;

      using (var fs = new FileStream(exePath, FileMode.Open, FileAccess.Read, FileShare.Read))
      using (var sub = new SubStream(fs, header.Offset, header.Length))
      using (var zip = new ZipArchive(sub, ZipArchiveMode.Read)) {
        int totalFiles = 0;
        foreach (var e in zip.Entries) {
          string n = e.FullName.Replace('\\', '/');
          if (n.EndsWith("/")) continue;
          if ((plan.installDesktop && n.StartsWith("desktop/")) ||
              (plan.installPlugin && n.StartsWith("plugin/Comfdex/")) ||
              n.StartsWith("guide/"))
            totalFiles++;
        }
        if (totalFiles < 5) throw new InvalidDataException("安装包内容不完整。");
        int doneFiles = 0;
        Action<int> bump = delegate(int delta) {
          doneFiles += delta;
          int pct = 25 + (doneFiles * 65 / Math.Max(1, totalFiles));
          report(Math.Min(92, pct), "正在安装 Comfdex " + InstallerMeta.Version + " 文件（" + doneFiles + "/" + totalFiles + "）…");
        };

        // 1. Install Desktop App
        if (plan.installDesktop) {
          string desktopRoot = Path.GetFullPath(plan.desktopRoot).TrimEnd(Path.DirectorySeparatorChar);
          string versionsDir = Path.Combine(desktopRoot, "版本");
          string verFolder = Path.Combine(versionsDir, InstallerMeta.Version);
          finalDesktopDir = Path.Combine(verFolder, "win-unpacked");
          desktopUserData = Path.Combine(desktopRoot, "桌面版数据");
          Directory.CreateDirectory(versionsDir);
          Directory.CreateDirectory(desktopUserData);

          string stageDir = Path.Combine(versionsDir, ".comfdex-install-" + Guid.NewGuid().ToString("N"));
          string backupDir = null;
          try {
            report(26, "正在解压 Comfdex 桌面版…");
            ExtractPrefix(zip, "desktop/", stageDir, false, bump);
            token.ThrowIfCancellationRequested();
            if (!File.Exists(Path.Combine(stageDir, DesktopExeName)))
              throw new InvalidDataException("安装包缺少桌面版主程序。");
            Directory.CreateDirectory(verFolder);
            if (Directory.Exists(finalDesktopDir)) {
              string backups = Path.Combine(versionsDir, "Comfdex更新备份");
              Directory.CreateDirectory(backups);
              backupDir = Path.Combine(backups, "desktop_" + DateTime.Now.ToString("yyyyMMdd_HHmmss") + "_" + Guid.NewGuid().ToString("N").Substring(0, 6));
              Directory.Move(finalDesktopDir, backupDir);
            }
            Directory.Move(stageDir, finalDesktopDir);
            stageDir = null;
          } catch {
            if (backupDir != null && Directory.Exists(backupDir) && !Directory.Exists(finalDesktopDir)) {
              try { Directory.Move(backupDir, finalDesktopDir); } catch { }
            }
            if (stageDir != null && Directory.Exists(stageDir)) {
              try { Directory.Delete(stageDir, true); } catch { }
            }
            throw;
          }

          // Extract simple beginner manual into Desktop root folder.
          ExtractPrefix(zip, "guide/", desktopRoot, false, bump);

          string desktopExe = Path.Combine(finalDesktopDir, DesktopExeName);
          string args = "--user-data-dir=\"" + desktopUserData + "\"";
          string desc = "Comfdex " + InstallerMeta.Version + " 桌面版";

          // Create shortcut inside install folder, Desktop (optional), and Start Menu.
          ShortcutWriter.Create(Path.Combine(desktopRoot, "打开 Comfdex 桌面版.lnk"), desktopExe, finalDesktopDir, args, desc);
          if (plan.createDesktopShortcut) {
            string desktopDir = !String.IsNullOrWhiteSpace(plan.shortcutDirOverride)
              ? plan.shortcutDirOverride
              : Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory);
            ShortcutWriter.Create(Path.Combine(desktopDir, "Comfdex 桌面版.lnk"), desktopExe, finalDesktopDir, args, desc);
          }
          string startMenuDir = !String.IsNullOrWhiteSpace(plan.startMenuDirOverride)
            ? plan.startMenuDirOverride
            : Environment.GetFolderPath(Environment.SpecialFolder.Programs);
          try {
            ShortcutWriter.Create(Path.Combine(startMenuDir, "Comfdex 桌面版.lnk"), desktopExe, finalDesktopDir, args, desc);
          } catch { }

          outcome.DesktopExe = desktopExe;
          outcome.DesktopUserData = desktopUserData;
          string guideHtml = Path.Combine(desktopRoot, GuideHtmlName);
          if (File.Exists(guideHtml)) outcome.GuideHtmlPath = guideHtml;
        }

        // 2. Install Photoshop Plugin
        if (plan.installPlugin) {
          finalPluginDir = NormalizePluginDirectory(plan.pluginTarget);
          string pluginParent = Path.GetDirectoryName(finalPluginDir);
          Directory.CreateDirectory(pluginParent);
          string stageDir = Path.Combine(pluginParent, ".comfdex-plugin-" + Guid.NewGuid().ToString("N"));
          string backupDir = null;
          bool movedOld = false;
          try {
            report(78, "正在安装 Photoshop 插件…");
            ExtractPrefix(zip, "plugin/Comfdex/", stageDir, true, bump);
            token.ThrowIfCancellationRequested();
            if (!File.Exists(Path.Combine(stageDir, "manifest.json.comfdex-staged")) ||
                !File.Exists(Path.Combine(stageDir, "host.js")))
              throw new InvalidDataException("安装包缺少 Photoshop 插件核心文件。");

            if (Directory.Exists(finalPluginDir)) {
              string backups = Path.Combine(pluginParent, "Comfdex更新备份");
              Directory.CreateDirectory(backups);
              backupDir = Path.Combine(backups, "backup_" + DateTime.Now.ToString("yyyyMMdd_HHmmss") + "_" + Guid.NewGuid().ToString("N").Substring(0, 6));
              Directory.Move(finalPluginDir, backupDir);
              movedOld = true;
              string oldManifest = Path.Combine(backupDir, "manifest.json");
              if (File.Exists(oldManifest))
                File.Move(oldManifest, Path.Combine(backupDir, "manifest.json.comfdex-backup"));
            }
            Directory.Move(stageDir, finalPluginDir);
            stageDir = null;
            File.Move(Path.Combine(finalPluginDir, "manifest.json.comfdex-staged"), Path.Combine(finalPluginDir, "manifest.json"));
          } catch {
            if (movedOld) {
              try {
                if (Directory.Exists(finalPluginDir)) {
                  string failed = Path.Combine(pluginParent, ".comfdex-failed-" + Guid.NewGuid().ToString("N"));
                  Directory.Move(finalPluginDir, failed);
                  string fm = Path.Combine(failed, "manifest.json");
                  if (File.Exists(fm)) File.Move(fm, Path.Combine(failed, "manifest.json.comfdex-staged"));
                }
                if (backupDir != null && Directory.Exists(backupDir)) {
                  Directory.Move(backupDir, finalPluginDir);
                  string bm = Path.Combine(finalPluginDir, "manifest.json.comfdex-backup");
                  if (File.Exists(bm)) File.Move(bm, Path.Combine(finalPluginDir, "manifest.json"));
                }
              } catch { }
            }
            if (stageDir != null && Directory.Exists(stageDir)) {
              try { Directory.Delete(stageDir, true); } catch { }
            }
            throw;
          }
          outcome.PluginPath = finalPluginDir;

          // If Desktop wasn't installed, also extract the beginner guide into a handy spot if not yet extracted.
          if (String.IsNullOrEmpty(outcome.GuideHtmlPath)) {
            string guideTemp = Path.Combine(Path.GetTempPath(), "Comfdex-" + InstallerMeta.Version + "-新手说明书");
            ExtractPrefix(zip, "guide/", guideTemp, false, null);
            string g = Path.Combine(guideTemp, GuideHtmlName);
            if (File.Exists(g)) outcome.GuideHtmlPath = g;
          }
        }
      }

      // 3. Record installation paths in %LOCALAPPDATA%\Comfdex\installations.json for future unified GitHub auto-updates!
      report(96, "正在登记双端联合更新信息…");
      string regPath = !String.IsNullOrWhiteSpace(plan.registryPathOverride) ? plan.registryPathOverride : DefaultRegistryPath();
      try {
        var reg = ReadJsonObject(regPath) ?? new Dictionary<string, object>();
        reg["schemaVersion"] = 1;
        if (!String.IsNullOrWhiteSpace(finalPluginDir)) {
          reg["pluginTarget"] = finalPluginDir;
          reg["pluginVersion"] = InstallerMeta.Version;
        }
        if (!String.IsNullOrWhiteSpace(finalDesktopDir)) {
          reg["desktopTarget"] = finalDesktopDir;
          reg["desktopVersion"] = InstallerMeta.Version;
        }
        if (!String.IsNullOrWhiteSpace(desktopUserData))
          reg["desktopUserDataDir"] = desktopUserData;
        reg["updatedAt"] = DateTime.UtcNow.ToString("o");
        Directory.CreateDirectory(Path.GetDirectoryName(regPath));
        string tmp = regPath + "." + Guid.NewGuid().ToString("N") + ".tmp";
        File.WriteAllText(tmp, new JavaScriptSerializer().Serialize(reg), new UTF8Encoding(false));
        if (File.Exists(regPath)) File.Delete(regPath);
        File.Move(tmp, regPath);
      } catch { }

      report(100, "安装完成！");
      return outcome;
    }
  }

  internal sealed class GuideDialog : Form {
    internal GuideDialog() {
      Text = "Comfdex " + InstallerMeta.Version + " 新手说明书（1分钟学会）";
      ClientSize = new Size(620, 520);
      MinimumSize = new Size(520, 420);
      StartPosition = FormStartPosition.CenterParent;
      BackColor = Color.FromArgb(18, 22, 30);
      ForeColor = Color.FromArgb(238, 242, 248);
      Font = new Font("Microsoft YaHei UI", 9.5f);

      var box = new TextBox();
      box.Multiline = true;
      box.ReadOnly = true;
      box.ScrollBars = ScrollBars.Vertical;
      box.BorderStyle = BorderStyle.None;
      box.BackColor = Color.FromArgb(24, 29, 39);
      box.ForeColor = Color.FromArgb(234, 239, 248);
      box.Font = new Font("Microsoft YaHei UI", 10f);
      box.Text = InstallerCore.QuickGuidePlain;
      box.SelectionStart = 0;
      box.SelectionLength = 0;
      box.Dock = DockStyle.Fill;

      var pad = new Panel();
      pad.Dock = DockStyle.Fill;
      pad.Padding = new Padding(18, 16, 18, 12);
      pad.Controls.Add(box);

      var bottom = new Panel();
      bottom.Dock = DockStyle.Bottom;
      bottom.Height = 56;
      bottom.Padding = new Padding(18, 10, 18, 12);

      var close = new Button();
      close.Text = "看懂了，返回安装";
      close.Width = 156;
      close.Height = 34;
      close.FlatStyle = FlatStyle.Flat;
      close.FlatAppearance.BorderSize = 0;
      close.BackColor = Color.FromArgb(121, 167, 255);
      close.ForeColor = Color.FromArgb(11, 20, 36);
      close.Font = new Font("Microsoft YaHei UI", 9.5f, FontStyle.Bold);
      close.Dock = DockStyle.Right;
      close.Click += delegate { Close(); };
      bottom.Controls.Add(close);

      Controls.Add(pad);
      Controls.Add(bottom);
    }
  }

  internal sealed class InstallerForm : Form {
    private static readonly Color Bg = Color.FromArgb(17, 20, 27);
    private static readonly Color CardBg = Color.FromArgb(26, 32, 43);
    private static readonly Color InputBg = Color.FromArgb(16, 19, 26);
    private static readonly Color BorderColor = Color.FromArgb(50, 62, 82);
    private static readonly Color TextPrimary = Color.FromArgb(238, 242, 248);
    private static readonly Color TextMuted = Color.FromArgb(152, 164, 184);
    private static readonly Color Accent = Color.FromArgb(121, 167, 255);
    private static readonly Color AccentInk = Color.FromArgb(11, 20, 36);
    private static readonly Color SuccessGreen = Color.FromArgb(105, 209, 159);

    private readonly CheckBox chkDesktop = new CheckBox();
    private readonly TextBox txtDesktop = new TextBox();
    private readonly Button btnBrowseDesktop = new Button();
    private readonly CheckBox chkShortcut = new CheckBox();

    private readonly CheckBox chkPlugin = new CheckBox();
    private readonly ComboBox cmbPlugin = new ComboBox();
    private readonly Button btnBrowsePlugin = new Button();
    private readonly Label lblPluginHint = new Label();

    private readonly ProgressBar progress = new ProgressBar();
    private readonly Label lblStatus = new Label();
    private readonly Button btnGuide = new Button();
    private readonly Button btnInstall = new Button();
    private readonly Button btnLaunchDesktop = new Button();
    private readonly Button btnOpenGuideFile = new Button();
    private readonly Button btnClose = new Button();

    private readonly CancellationTokenSource cts = new CancellationTokenSource();
    private bool busy;
    private InstallerCore.RunOutcome lastOutcome;
    private readonly InstallPlan resumePlan;

    [STAThread]
    private static int Main(string[] args) {
      // Headless isolated verification mode (only used by automated packaging tests).
      if (args.Length >= 2 && args[0] == "--silent-test") {
        try {
          var plan = new JavaScriptSerializer().Deserialize<InstallPlan>(File.ReadAllText(args[1], Encoding.UTF8));
          InstallerCore.RunOutcome res = InstallerCore.Execute(Application.ExecutablePath, plan, delegate(int pct, string msg) {
            Console.WriteLine("[" + pct + "%] " + msg);
          }, CancellationToken.None);
          Console.WriteLine("OK desktop=" + (res.DesktopExe ?? "") + " plugin=" + (res.PluginPath ?? "") + " guide=" + (res.GuideHtmlPath ?? ""));
          return 0;
        } catch (Exception ex) {
          Console.Error.WriteLine("FAIL: " + ex.Message);
          return 1;
        }
      }

      InstallPlan resume = null;
      if (args.Length >= 2 && args[0] == "--resume") {
        try {
          if (File.Exists(args[1])) {
            resume = new JavaScriptSerializer().Deserialize<InstallPlan>(File.ReadAllText(args[1], Encoding.UTF8));
            File.Delete(args[1]);
          }
        } catch { }
      }

      Application.EnableVisualStyles();
      Application.SetCompatibleTextRenderingDefault(false);
      try {
        InstallerCore.ReadPayloadHeader(Application.ExecutablePath);
      } catch (Exception error) {
        MessageBox.Show(error.Message, "Comfdex 安装包错误", MessageBoxButtons.OK, MessageBoxIcon.Error);
        return 1;
      }
      Application.Run(new InstallerForm(resume));
      return 0;
    }

    private Panel MakeCard(int x, int y, int w, int h) {
      var p = new Panel();
      p.SetBounds(x, y, w, h);
      p.BackColor = CardBg;
      p.Paint += delegate(object s, PaintEventArgs e) {
        using (var pen = new Pen(BorderColor, 1))
          e.Graphics.DrawRectangle(pen, 0, 0, p.Width - 1, p.Height - 1);
      };
      return p;
    }

    private void StyleSecondaryButton(Button b) {
      b.FlatStyle = FlatStyle.Flat;
      b.BackColor = Color.FromArgb(35, 43, 58);
      b.ForeColor = TextPrimary;
      b.FlatAppearance.BorderColor = BorderColor;
      b.FlatAppearance.BorderSize = 1;
      b.Cursor = Cursors.Hand;
    }

    private void StylePrimaryButton(Button b) {
      b.FlatStyle = FlatStyle.Flat;
      b.BackColor = Accent;
      b.ForeColor = AccentInk;
      b.FlatAppearance.BorderSize = 0;
      b.Font = new Font("Microsoft YaHei UI", 10f, FontStyle.Bold);
      b.Cursor = Cursors.Hand;
    }

    private InstallerForm(InstallPlan resume) {
      resumePlan = resume;
      Text = "Comfdex " + InstallerMeta.Version + " 一键安装（桌面版 + PS 插件）";
      ClientSize = new Size(660, 560);
      FormBorderStyle = FormBorderStyle.FixedSingle;
      MaximizeBox = false;
      StartPosition = FormStartPosition.CenterScreen;
      BackColor = Bg;
      ForeColor = TextPrimary;
      Font = new Font("Microsoft YaHei UI", 9.5f);
      try { Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath); } catch { }

      // Header Banner
      var header = new Panel();
      header.SetBounds(0, 0, 660, 92);
      header.BackColor = Color.FromArgb(21, 25, 34);
      header.Paint += delegate(object s, PaintEventArgs e) {
        e.Graphics.SmoothingMode = SmoothingMode.AntiAlias;
        // Draw Comfdex geometric brand mark
        using (var b1 = new SolidBrush(Color.FromArgb(108, 159, 255)))
          e.Graphics.FillRectangle(b1, 28, 22, 18, 36);
        using (var b2 = new SolidBrush(Color.FromArgb(144, 183, 255)))
          e.Graphics.FillPie(b2, 36, 22, 28, 28, 270, 90);
        using (var b3 = new SolidBrush(Color.FromArgb(230, 187, 90)))
          e.Graphics.FillEllipse(b3, 50, 44, 14, 14);
        using (var pen = new Pen(Color.FromArgb(38, 46, 62), 1))
          e.Graphics.DrawLine(pen, 0, header.Height - 1, header.Width, header.Height - 1);
      };

      var lblTitle = new Label();
      lblTitle.Text = "Comfdex " + InstallerMeta.Version + " 一键安装";
      lblTitle.Font = new Font("Microsoft YaHei UI", 15f, FontStyle.Bold);
      lblTitle.ForeColor = TextPrimary;
      lblTitle.SetBounds(80, 18, 380, 30);

      var lblSub = new Label();
      lblSub.Text = "一次安装，同时装好桌面版和 Photoshop 插件，开箱即用";
      lblSub.ForeColor = TextMuted;
      lblSub.Font = new Font("Microsoft YaHei UI", 9.5f);
      lblSub.SetBounds(80, 52, 410, 24);

      btnGuide.Text = "📖 看小白说明书";
      btnGuide.SetBounds(504, 28, 130, 34);
      StyleSecondaryButton(btnGuide);
      btnGuide.Click += delegate {
        using (var dialog = new GuideDialog()) dialog.ShowDialog(this);
      };

      header.Controls.AddRange(new Control[] { lblTitle, lblSub, btnGuide });
      Controls.Add(header);

      // Card 1: Desktop App
      var cardDesktop = MakeCard(24, 112, 612, 132);
      chkDesktop.Text = "安装 Comfdex 桌面版（推荐 · 带标题栏置顶图钉，独立可用）";
      chkDesktop.Checked = true;
      chkDesktop.Font = new Font("Microsoft YaHei UI", 10f, FontStyle.Bold);
      chkDesktop.ForeColor = TextPrimary;
      chkDesktop.SetBounds(16, 14, 570, 26);
      chkDesktop.CheckedChanged += delegate { UpdateControlsEnabled(); };

      var lblDeskPath = new Label();
      lblDeskPath.Text = "安装与数据目录（程序、设置和说明书都在这里）：";
      lblDeskPath.ForeColor = TextMuted;
      lblDeskPath.Font = new Font("Microsoft YaHei UI", 8.5f);
      lblDeskPath.SetBounds(36, 44, 460, 20);

      txtDesktop.SetBounds(36, 66, 456, 26);
      txtDesktop.BackColor = InputBg;
      txtDesktop.ForeColor = TextPrimary;
      txtDesktop.BorderStyle = BorderStyle.FixedSingle;
      txtDesktop.Text = InstallerCore.DetectDefaultDesktopRoot();

      btnBrowseDesktop.Text = "更改目录…";
      btnBrowseDesktop.SetBounds(502, 65, 92, 28);
      StyleSecondaryButton(btnBrowseDesktop);
      btnBrowseDesktop.Click += delegate {
        using (var dlg = new FolderBrowserDialog()) {
          dlg.Description = "选择 Comfdex 桌面版存放文件夹";
          if (Directory.Exists(txtDesktop.Text)) dlg.SelectedPath = txtDesktop.Text;
          if (dlg.ShowDialog(this) == DialogResult.OK && !String.IsNullOrWhiteSpace(dlg.SelectedPath))
            txtDesktop.Text = dlg.SelectedPath;
        }
      };

      chkShortcut.Text = "在桌面创建「Comfdex 桌面版」快捷方式（已有配置与 API Key 会自动保留）";
      chkShortcut.Checked = true;
      chkShortcut.ForeColor = TextMuted;
      chkShortcut.Font = new Font("Microsoft YaHei UI", 8.5f);
      chkShortcut.SetBounds(36, 100, 550, 22);

      cardDesktop.Controls.AddRange(new Control[] { chkDesktop, lblDeskPath, txtDesktop, btnBrowseDesktop, chkShortcut });
      Controls.Add(cardDesktop);

      // Card 2: Photoshop Plugin
      var cardPlugin = MakeCard(24, 258, 612, 134);
      chkPlugin.Text = "安装 Photoshop 插件（支持 Photoshop 2025 / 26.0 及以上）";
      chkPlugin.Font = new Font("Microsoft YaHei UI", 10f, FontStyle.Bold);
      chkPlugin.ForeColor = TextPrimary;
      chkPlugin.SetBounds(16, 14, 570, 26);
      chkPlugin.CheckedChanged += delegate { UpdateControlsEnabled(); };

      var lblPsPath = new Label();
      lblPsPath.Text = "Photoshop 插件安装目录（已自动检测本机 PS）：";
      lblPsPath.ForeColor = TextMuted;
      lblPsPath.Font = new Font("Microsoft YaHei UI", 8.5f);
      lblPsPath.SetBounds(36, 44, 460, 20);

      cmbPlugin.SetBounds(36, 66, 456, 26);
      cmbPlugin.BackColor = InputBg;
      cmbPlugin.ForeColor = TextPrimary;
      cmbPlugin.FlatStyle = FlatStyle.Flat;
      cmbPlugin.DropDownStyle = ComboBoxStyle.DropDown;

      List<InstallerCore.PluginOption> detected = InstallerCore.DetectPhotoshopPluginTargets();
      foreach (var item in detected) cmbPlugin.Items.Add(item);
      if (detected.Count > 0) {
        cmbPlugin.SelectedIndex = 0;
        chkPlugin.Checked = true;
        lblPluginHint.Text = "已自动找到 " + detected.Count + " 个 Photoshop 插件位置；旧版会自动备份，不会冲突。";
      } else {
        chkPlugin.Checked = false;
        lblPluginHint.Text = "未自动找到 Photoshop（只装桌面版也能直接用！如有安装可点右侧手动选 PS 文件夹）。";
      }

      btnBrowsePlugin.Text = "手动选 PS…";
      btnBrowsePlugin.SetBounds(502, 65, 92, 28);
      StyleSecondaryButton(btnBrowsePlugin);
      btnBrowsePlugin.Click += delegate {
        using (var dlg = new FolderBrowserDialog()) {
          dlg.Description = "选择 Photoshop 安装目录或 Plug-ins 文件夹";
          if (dlg.ShowDialog(this) == DialogResult.OK && !String.IsNullOrWhiteSpace(dlg.SelectedPath)) {
            string normalized = InstallerCore.NormalizePluginDirectory(dlg.SelectedPath);
            cmbPlugin.Text = normalized;
            chkPlugin.Checked = true;
            lblPluginHint.Text = "将安装到：" + normalized;
          }
        }
      };

      lblPluginHint.ForeColor = TextMuted;
      lblPluginHint.Font = new Font("Microsoft YaHei UI", 8.5f);
      lblPluginHint.SetBounds(36, 100, 560, 24);

      cardPlugin.Controls.AddRange(new Control[] { chkPlugin, lblPsPath, cmbPlugin, btnBrowsePlugin, lblPluginHint });
      Controls.Add(cardPlugin);

      // Status & Progress area
      lblStatus.Text = "准备就绪。点击下方「一键安装」，约 10 秒即可完成。";
      lblStatus.ForeColor = TextMuted;
      lblStatus.Font = new Font("Microsoft YaHei UI", 9.5f);
      lblStatus.SetBounds(26, 412, 608, 42);

      progress.SetBounds(24, 458, 612, 16);
      progress.Minimum = 0;
      progress.Maximum = 100;

      // Action buttons row
      btnInstall.Text = "一键安装 Comfdex " + InstallerMeta.Version;
      btnInstall.SetBounds(24, 494, 240, 40);
      StylePrimaryButton(btnInstall);
      btnInstall.Click += async delegate { await StartInstall(BuildPlan()); };

      btnLaunchDesktop.Text = "🚀 立即打开桌面版";
      btnLaunchDesktop.SetBounds(24, 494, 180, 40);
      StylePrimaryButton(btnLaunchDesktop);
      btnLaunchDesktop.Visible = false;
      btnLaunchDesktop.Click += delegate {
        if (lastOutcome != null && !String.IsNullOrEmpty(lastOutcome.DesktopExe) && File.Exists(lastOutcome.DesktopExe)) {
          try {
            Process.Start(new ProcessStartInfo(lastOutcome.DesktopExe) {
              UseShellExecute = true,
              WorkingDirectory = Path.GetDirectoryName(lastOutcome.DesktopExe),
              Arguments = "--user-data-dir=\"" + lastOutcome.DesktopUserData + "\"",
            });
            Close();
          } catch {
            MessageBox.Show("安装已完成，请双击桌面上的「Comfdex 桌面版」图标打开。", "Comfdex");
          }
        }
      };

      btnOpenGuideFile.Text = "📖 打开新手说明书";
      btnOpenGuideFile.SetBounds(216, 494, 164, 40);
      StyleSecondaryButton(btnOpenGuideFile);
      btnOpenGuideFile.Visible = false;
      btnOpenGuideFile.Click += delegate {
        if (lastOutcome != null && !String.IsNullOrEmpty(lastOutcome.GuideHtmlPath) && File.Exists(lastOutcome.GuideHtmlPath)) {
          try { Process.Start(new ProcessStartInfo(lastOutcome.GuideHtmlPath) { UseShellExecute = true }); return; } catch { }
        }
        using (var dlg = new GuideDialog()) dlg.ShowDialog(this);
      };

      btnClose.Text = "关闭";
      btnClose.SetBounds(536, 494, 100, 40);
      StyleSecondaryButton(btnClose);
      btnClose.Click += delegate {
        if (busy) cts.Cancel();
        else Close();
      };

      Controls.AddRange(new Control[] { lblStatus, progress, btnInstall, btnLaunchDesktop, btnOpenGuideFile, btnClose });
      UpdateControlsEnabled();

      if (resumePlan != null) {
        chkDesktop.Checked = resumePlan.installDesktop;
        if (!String.IsNullOrWhiteSpace(resumePlan.desktopRoot)) txtDesktop.Text = resumePlan.desktopRoot;
        chkShortcut.Checked = resumePlan.createDesktopShortcut;
        chkPlugin.Checked = resumePlan.installPlugin;
        if (!String.IsNullOrWhiteSpace(resumePlan.pluginTarget)) cmbPlugin.Text = resumePlan.pluginTarget;
        Shown += async delegate { await StartInstall(resumePlan); };
      }

      FormClosing += delegate(object s, FormClosingEventArgs e) {
        if (busy) {
          cts.Cancel();
          e.Cancel = true;
        }
      };
    }

    private void UpdateControlsEnabled() {
      bool editable = !busy && lastOutcome == null;
      chkDesktop.Enabled = editable;
      txtDesktop.Enabled = editable && chkDesktop.Checked;
      btnBrowseDesktop.Enabled = editable && chkDesktop.Checked;
      chkShortcut.Enabled = editable && chkDesktop.Checked;
      chkPlugin.Enabled = editable;
      cmbPlugin.Enabled = editable && chkPlugin.Checked;
      btnBrowsePlugin.Enabled = editable && chkPlugin.Checked;
      btnInstall.Enabled = editable && (chkDesktop.Checked || chkPlugin.Checked);
    }

    private string SelectedPluginPath() {
      var opt = cmbPlugin.SelectedItem as InstallerCore.PluginOption;
      if (opt != null && String.Equals(cmbPlugin.Text, opt.Label, StringComparison.Ordinal))
        return opt.Path;
      return (cmbPlugin.Text ?? "").Trim();
    }

    private InstallPlan BuildPlan() {
      return new InstallPlan {
        installDesktop = chkDesktop.Checked,
        desktopRoot = (txtDesktop.Text ?? "").Trim(),
        createDesktopShortcut = chkShortcut.Checked,
        installPlugin = chkPlugin.Checked,
        pluginTarget = SelectedPluginPath(),
      };
    }

    private async Task StartInstall(InstallPlan plan) {
      if (busy) return;
      if (!plan.installDesktop && !plan.installPlugin) {
        MessageBox.Show("请至少勾选一项要安装的内容。", "提示", MessageBoxButtons.OK, MessageBoxIcon.Information);
        return;
      }
      if (plan.installDesktop && String.IsNullOrWhiteSpace(plan.desktopRoot)) {
        MessageBox.Show("请选择桌面版安装目录。", "提示", MessageBoxButtons.OK, MessageBoxIcon.Information);
        return;
      }
      if (plan.installPlugin && String.IsNullOrWhiteSpace(plan.pluginTarget)) {
        MessageBox.Show("请选择 Photoshop 目录，或先取消勾选「安装 Photoshop 插件」。", "提示", MessageBoxButtons.OK, MessageBoxIcon.Information);
        return;
      }

      // Check elevation BEFORE touching anything.
      if (InstallerCore.NeedsElevation(plan)) {
        DialogResult confirm = MessageBox.Show(
          "所选的 Photoshop 目录需要管理员权限才能写入。\n\n点击「确定」后，请在系统弹窗中点「是」，安装程序会自动继续完成安装。",
          "需要管理员授权",
          MessageBoxButtons.OKCancel,
          MessageBoxIcon.Information);
        if (confirm != DialogResult.OK) return;
        string stateFile = Path.Combine(Path.GetTempPath(), "comfdex-setup-" + Guid.NewGuid().ToString("N") + ".json");
        File.WriteAllText(stateFile, new JavaScriptSerializer().Serialize(plan), new UTF8Encoding(false));
        try {
          Process.Start(new ProcessStartInfo(Application.ExecutablePath) {
            UseShellExecute = true,
            Verb = "runas",
            Arguments = "--resume \"" + stateFile + "\"",
          });
          Close();
        } catch {
          try { File.Delete(stateFile); } catch { }
          lblStatus.Text = "未获得管理员权限，你可以重试，或先取消勾选 PS 插件只装桌面版。";
        }
        return;
      }

      busy = true;
      btnClose.Text = "取消";
      UpdateControlsEnabled();

      try {
        // Wait cleanly if Photoshop or Comfdex Desktop is open (never force-kill!).
        while (!plan.skipProcessCheck) {
          bool psOpen = plan.installPlugin && InstallerCore.IsProcessRunning("Photoshop");
          bool deskOpen = plan.installDesktop && InstallerCore.IsProcessRunning("Comfdex Desktop");
          if (!psOpen && !deskOpen) break;
          if (psOpen && deskOpen)
            lblStatus.Text = "检测到 Photoshop 和旧版桌面版正在运行，请先保存工作并关闭它们，关闭后自动开始安装…";
          else if (psOpen)
            lblStatus.Text = "检测到 Photoshop 正在运行，请先保存工作并关闭 Photoshop，关闭后自动开始安装…";
          else
            lblStatus.Text = "检测到旧版 Comfdex 桌面版正在运行，请先关闭它，关闭后自动开始安装…";
          await Task.Delay(800, cts.Token);
        }

        string exe = Application.ExecutablePath;
        InstallerCore.RunOutcome outcome = await Task.Run(delegate {
          return InstallerCore.Execute(exe, plan, delegate(int pct, string msg) {
            if (!IsDisposed) BeginInvoke((Action)delegate {
              progress.Value = Math.Max(0, Math.Min(100, pct));
              lblStatus.Text = msg;
            });
          }, cts.Token);
        });

        lastOutcome = outcome;
        progress.Value = 100;
        lblStatus.ForeColor = SuccessGreen;
        if (plan.installDesktop && plan.installPlugin)
          lblStatus.Text = "🎉 安装成功！桌面版和 Photoshop 插件（v" + InstallerMeta.Version + "）都已装好。\n重新打开 Photoshop 后在顶部「插件 → Comfdex」即可看到，也可直接点下方打开桌面版。";
        else if (plan.installDesktop)
          lblStatus.Text = "🎉 安装成功！Comfdex 桌面版（v" + InstallerMeta.Version + "）已就绪，点击下方按钮即可打开。";
        else
          lblStatus.Text = "🎉 安装成功！Photoshop 插件（v" + InstallerMeta.Version + "）已装好，请重启 Photoshop 在「插件 → Comfdex」中打开。";

        btnInstall.Visible = false;
        if (!String.IsNullOrEmpty(outcome.DesktopExe)) btnLaunchDesktop.Visible = true;
        btnOpenGuideFile.Visible = true;
        if (String.IsNullOrEmpty(outcome.DesktopExe)) btnOpenGuideFile.Left = 24;
        btnClose.Text = "完成";
      } catch (OperationCanceledException) {
        lblStatus.Text = "已取消安装，电脑原有文件未受影响。";
        btnClose.Text = "关闭";
      } catch (Exception error) {
        lblStatus.ForeColor = Color.FromArgb(240, 130, 122);
        lblStatus.Text = "安装未完成：" + error.Message;
        btnClose.Text = "关闭";
      } finally {
        busy = false;
        UpdateControlsEnabled();
      }
    }
  }
}
