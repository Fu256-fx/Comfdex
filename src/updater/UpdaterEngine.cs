using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.IO.Compression;
using System.Net;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using Microsoft.Win32;

namespace ComfdexUpdate {
  internal sealed class UpdateRequest {
    public int protocol { get; set; }
    public string initiator { get; set; }
    public string target { get; set; }
    public string pluginTarget { get; set; }
    public string desktopTarget { get; set; }
    public string desktopUserDataDir { get; set; }
    public string version { get; set; }
    public bool? preferBundle { get; set; }
    public string updateSource { get; set; }
    public string cnbRepository { get; set; }
    public string networkProxy { get; set; }
    public string mirrorBaseUrl { get; set; }
  }

  internal sealed class UpdateStatus {
    public string phase { get; set; }
    public string message { get; set; }
    public string version { get; set; }
    public int percent { get; set; }
    public int pid { get; set; }
    public string updatedAt { get; set; }
  }

  internal sealed class ExtractedPackage {
    public bool IsBundle { get; set; }
    public string PluginSource { get; set; }
    public string DesktopSource { get; set; }
  }

  internal sealed class InstallResult {
    public bool UpdatedPlugin { get; set; }
    public bool UpdatedDesktop { get; set; }
    public string PluginBackup { get; set; }
    public string DesktopBackup { get; set; }
    public string FinalPluginTarget { get; set; }
    public string FinalDesktopTarget { get; set; }
    public int UpdatedShortcuts { get; set; }
  }

  internal sealed class ShortcutSnapshot {
    public string Path { get; set; }
    public string TargetPath { get; set; }
    public string WorkingDirectory { get; set; }
    public string Arguments { get; set; }
    public string IconLocation { get; set; }
  }

  internal sealed class NeedElevationException : Exception {
    public NeedElevationException() : base("安装目录需要管理员权限，请点击「授权安装」后继续。") {}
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

  internal static class ShortcutHelper {
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern uint GetLongPathName(string lpszShortPath, StringBuilder lpszLongPath, uint cchBuffer);

    internal static string CanonicalPath(string path) {
      if (String.IsNullOrWhiteSpace(path)) return "";
      string full = Path.GetFullPath(path).TrimEnd(Path.DirectorySeparatorChar);
      var sb = new StringBuilder(1024);
      uint len = GetLongPathName(full, sb, (uint)sb.Capacity);
      if (len > 0 && len < sb.Capacity) return sb.ToString().TrimEnd(Path.DirectorySeparatorChar);
      if (len >= sb.Capacity) {
        sb = new StringBuilder((int)len + 1);
        len = GetLongPathName(full, sb, (uint)sb.Capacity);
        if (len > 0 && len < sb.Capacity) return sb.ToString().TrimEnd(Path.DirectorySeparatorChar);
      }
      // If the leaf doesn't exist yet, resolve the longest existing ancestor.
      var stack = new Stack<string>();
      string cursor = full;
      while (!String.IsNullOrEmpty(cursor) && !Directory.Exists(cursor) && !File.Exists(cursor)) {
        string leaf = Path.GetFileName(cursor);
        string parent = Path.GetDirectoryName(cursor);
        if (String.IsNullOrEmpty(parent) || parent == cursor) break;
        stack.Push(leaf);
        cursor = parent;
      }
      if (!String.IsNullOrEmpty(cursor)) {
        sb = new StringBuilder(1024);
        len = GetLongPathName(cursor, sb, (uint)sb.Capacity);
        if (len > 0 && len < sb.Capacity) cursor = sb.ToString().TrimEnd(Path.DirectorySeparatorChar);
        while (stack.Count > 0) cursor = Path.Combine(cursor, stack.Pop());
        return cursor.TrimEnd(Path.DirectorySeparatorChar);
      }
      return full;
    }

    private static T RunSta<T>(Func<T> action) {
      if (Thread.CurrentThread.GetApartmentState() == ApartmentState.STA) return action();
      T result = default(T);
      Exception caught = null;
      var thread = new Thread(delegate() {
        try { result = action(); }
        catch (Exception ex) { caught = ex; }
      });
      thread.SetApartmentState(ApartmentState.STA);
      thread.Start();
      thread.Join();
      if (caught != null) throw new IOException(caught.Message, caught);
      return result;
    }

    internal static ShortcutSnapshot Read(string lnkPath) {
      try {
        return RunSta(delegate() {
          var link = (IShellLinkW)new ShellLinkCoClass();
          try {
            ((IPersistFile)link).Load(Path.GetFullPath(lnkPath), 0);
            var target = new StringBuilder(1024);
            var workDir = new StringBuilder(1024);
            var args = new StringBuilder(4096);
            var iconPath = new StringBuilder(1024);
            int iconIndex = 0;
            link.GetPath(target, target.Capacity, IntPtr.Zero, 0);
            link.GetWorkingDirectory(workDir, workDir.Capacity);
            link.GetArguments(args, args.Capacity);
            link.GetIconLocation(iconPath, iconPath.Capacity, out iconIndex);
            string iconLoc = iconPath.Length > 0 ? (iconPath.ToString() + "," + iconIndex) : ("," + iconIndex);
            return new ShortcutSnapshot {
              Path = CanonicalPath(lnkPath),
              TargetPath = target.ToString(),
              WorkingDirectory = workDir.ToString(),
              Arguments = args.ToString(),
              IconLocation = iconLoc,
            };
          } finally {
            Marshal.FinalReleaseComObject(link);
          }
        });
      } catch {
        return null;
      }
    }

    internal static void Write(string lnkPath, string targetPath, string workingDirectory, string arguments, string iconLocation) {
      RunSta(delegate() {
        var link = (IShellLinkW)new ShellLinkCoClass();
        try {
          string fullLnk = Path.GetFullPath(lnkPath);
          if (File.Exists(fullLnk)) {
            try { ((IPersistFile)link).Load(fullLnk, 0); } catch { }
          }
          link.SetPath(CanonicalPath(targetPath));
          link.SetWorkingDirectory(CanonicalPath(workingDirectory));
          link.SetArguments(arguments ?? "");
          if (iconLocation != null) {
            int comma = iconLocation.LastIndexOf(',');
            string iconPath = comma >= 0 ? iconLocation.Substring(0, comma) : iconLocation;
            int iconIndex = 0;
            if (comma >= 0) int.TryParse(iconLocation.Substring(comma + 1), out iconIndex);
            link.SetIconLocation(iconPath, iconIndex);
          }
          ((IPersistFile)link).Save(fullLnk, true);
          return true;
        } finally {
          Marshal.FinalReleaseComObject(link);
        }
      });
    }

    internal static string ExtractUserDataDir(string arguments) {
      if (String.IsNullOrWhiteSpace(arguments)) return null;
      Match quoted = Regex.Match(arguments, @"--user-data-dir=""([^""]+)""");
      if (quoted.Success) return quoted.Groups[1].Value;
      Match plain = Regex.Match(arguments, @"--user-data-dir=([^\s""]+)");
      if (plain.Success) return plain.Groups[1].Value;
      return null;
    }

    internal static List<ShortcutSnapshot> FindMatching(IEnumerable<string> roots, string targetExe) {
      var results = new List<ShortcutSnapshot>();
      var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
      string expected = CanonicalPath(targetExe);
      foreach (string root in roots) {
        if (String.IsNullOrWhiteSpace(root) || !Directory.Exists(root)) continue;
        var candidates = new List<string>();
        try {
          candidates.AddRange(Directory.GetFiles(root, "*.lnk", SearchOption.TopDirectoryOnly));
          foreach (string sub in Directory.GetDirectories(root)) {
            try { candidates.AddRange(Directory.GetFiles(sub, "*.lnk", SearchOption.TopDirectoryOnly)); } catch { }
          }
        } catch { continue; }
        foreach (string lnk in candidates) {
          string full = CanonicalPath(lnk);
          if (!seen.Add(full)) continue;
          ShortcutSnapshot snap = Read(full);
          if (snap == null || String.IsNullOrWhiteSpace(snap.TargetPath)) continue;
          try {
            if (String.Equals(CanonicalPath(snap.TargetPath), expected, StringComparison.OrdinalIgnoreCase))
              results.Add(snap);
          } catch { }
        }
      }
      return results;
    }
  }

  internal sealed class UpdateEngine {
    internal const string PluginId = "dev.wenzi.comfdex";
    internal const string DesktopAppId = "dev.wenzi.comfdex.desktop";
    internal const string DesktopExecutable = "Comfdex Desktop.exe";
    internal const long MaxPluginArchiveBytes = 64L * 1024 * 1024;
    internal const long MaxBundleArchiveBytes = 512L * 1024 * 1024;
    internal const long MaxSingleFileBytes = 384L * 1024 * 1024;
    internal const long MaxExtractedBytes = 1024L * 1024 * 1024;
    internal const int MaxArchiveEntries = 4096;

    internal readonly string Work;
    internal readonly UpdateRequest Request;
    internal string PluginTarget;
    internal string DesktopTarget;
    internal string DesktopInstallDestination;
    internal string DesktopRoot;
    internal string DesktopUserDataDir;
    internal bool DesktopUsesVersionFolder;
    internal string OriginalPluginVersion;
    internal string OriginalDesktopVersion;
    internal bool NeedsPluginUpdate;
    internal bool NeedsDesktopUpdate;
    internal string RestartPhotoshopPath;
    internal string RestartDesktopPath;
    internal string RestartDesktopArguments;
    internal string RegistryPath;
    internal bool EnableAutoDiscovery = true;
    internal List<string> ShortcutSearchRoots = null;
    internal Action<UpdateStatus> OnStatus = delegate {};
    internal Func<bool> PhotoshopRunning = IsPhotoshopRunning;
    internal Func<bool> DesktopRunning;
    internal Action AfterPluginSwitch = delegate {};
    internal Action AfterDesktopSwitch = delegate {};
    internal Action AfterSwitch = delegate {};
    // Tests substitute only the transport, never the package verification.
    internal Func<Uri, byte[]> TestResponse = null;
    internal string[] GithubProxiesOverride = null;
    private readonly JavaScriptSerializer json = new JavaScriptSerializer();
    private readonly object statusLock = new object();
    private UpdateStatus lastStatus;

    internal UpdateEngine(string work, UpdateRequest request) {
      Work = Path.GetFullPath(work);
      Request = request;
      string localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
      if (!String.IsNullOrEmpty(localAppData))
        RegistryPath = Path.Combine(localAppData, "Comfdex", "installations.json");
      DesktopRunning = delegate { return IsDesktopRunning(DesktopTarget); };
    }

    internal static Version VersionOf(string value) {
      if (value == null || !Regex.IsMatch(value, @"^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$"))
        throw new InvalidDataException("版本号无效。");
      return new Version(value);
    }

    internal static bool TryVersionOf(string value, out Version version) {
      version = null;
      if (value == null || !Regex.IsMatch(value, @"^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$")) return false;
      return Version.TryParse(value, out version);
    }

    internal static void NoReparse(string path) {
      for (DirectoryInfo directory = new DirectoryInfo(path); directory != null; directory = directory.Parent)
        if (directory.Exists && (directory.Attributes & FileAttributes.ReparsePoint) != 0)
          throw new InvalidDataException("更新目录包含链接，请使用实际安装目录。");
    }

    internal static string ValidateLocalPath(string raw, string errorMessage) {
      if (String.IsNullOrWhiteSpace(raw)) throw new InvalidDataException(errorMessage);
      string full = Path.GetFullPath(raw).TrimEnd(Path.DirectorySeparatorChar);
      if (!Path.IsPathRooted(raw) || full.StartsWith(@"\\") || !Regex.IsMatch(full, @"^[a-zA-Z]:\\"))
        throw new InvalidDataException(errorMessage);
      NoReparse(full);
      return full;
    }

    internal static string PluginVersion(string path) {
      string full = ValidateLocalPath(path, "自动更新需要本机 Windows 插件目录。");
      string leaf = Path.GetFileName(full);
      if (!(leaf.Equals("Comfdex", StringComparison.OrdinalIgnoreCase) || leaf.Equals(PluginId, StringComparison.OrdinalIgnoreCase)) || full.Length < 12)
        throw new InvalidDataException("目标不是受支持的 Comfdex 插件目录。");
      string file = Path.Combine(full, "manifest.json");
      if (!File.Exists(file) || new FileInfo(file).Length > 128 * 1024)
        throw new InvalidDataException("找不到有效的插件清单。");
      var manifest = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(File.ReadAllText(file, Encoding.UTF8));
      object id, version, host;
      if (manifest == null || !manifest.TryGetValue("id", out id) || !PluginId.Equals(id as string) ||
          !manifest.TryGetValue("version", out version) || !manifest.TryGetValue("host", out host))
        throw new InvalidDataException("插件身份不匹配，已停止更新。");
      var hostData = host as Dictionary<string, object>;
      if (hostData == null || !hostData.ContainsKey("app") || !"PS".Equals(hostData["app"]))
        throw new InvalidDataException("目标不是 Photoshop 插件。");
      VersionOf(version as string);
      return (string)version;
    }

    internal static bool TryPluginVersion(string path, out string version) {
      version = null;
      try { version = PluginVersion(path); return true; }
      catch { return false; }
    }

    internal static string DesktopVersion(string path, bool requireManifest) {
      string full = ValidateLocalPath(path, "自动更新需要本机 Windows 桌面版目录。");
      if (full.Length < 10 || !Directory.Exists(full))
        throw new InvalidDataException("目标不是受支持的 Comfdex 桌面版目录。");
      if (!File.Exists(Path.Combine(full, DesktopExecutable)) ||
          !File.Exists(Path.Combine(full, "resources", "app.asar")) ||
          !File.Exists(Path.Combine(full, "resources", "native", "ComfdexPhotoshopBridge.exe")) ||
          !File.Exists(Path.Combine(full, "resources", "native", "photoshop.jsx")))
        throw new InvalidDataException("目标不是有效的 Comfdex 桌面版目录。");
      string manifestPath = Path.Combine(full, "resources", "comfdex-desktop.json");
      if (File.Exists(manifestPath)) {
        if (new FileInfo(manifestPath).Length > 128 * 1024)
          throw new InvalidDataException("桌面版清单文件过大。");
        var data = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(File.ReadAllText(manifestPath, Encoding.UTF8));
        object appId, version, exe;
        if (data == null || !data.TryGetValue("appId", out appId) || !DesktopAppId.Equals(appId as string) ||
            !data.TryGetValue("version", out version) || !data.TryGetValue("executable", out exe) ||
            !DesktopExecutable.Equals(exe as string))
          throw new InvalidDataException("桌面版身份或清单不匹配，已停止更新。");
        VersionOf(version as string);
        return (string)version;
      }
      if (requireManifest)
        throw new InvalidDataException("桌面版安装包缺少版本清单。");
      // Legacy packaged desktop directory created before comfdex-desktop.json existed.
      string leaf = Path.GetFileName(full);
      string parent = Path.GetDirectoryName(full);
      string parentLeaf = parent != null ? Path.GetFileName(parent) : null;
      string grandParent = parent != null ? Path.GetDirectoryName(parent) : null;
      string grandLeaf = grandParent != null ? Path.GetFileName(grandParent) : null;
      Version inferred;
      if (leaf.Equals("win-unpacked", StringComparison.OrdinalIgnoreCase) &&
          grandLeaf != null && grandLeaf.Equals("版本", StringComparison.OrdinalIgnoreCase) &&
          TryVersionOf(parentLeaf, out inferred))
        return parentLeaf;
      return "0.0.0";
    }

    internal static bool TryDesktopVersion(string path, out string version) {
      version = null;
      try { version = DesktopVersion(path, false); return true; }
      catch { return false; }
    }

    private Dictionary<string, object> ReadRegistry() {
      if (String.IsNullOrWhiteSpace(RegistryPath) || !File.Exists(RegistryPath)) return null;
      try {
        if (new FileInfo(RegistryPath).Length > 128 * 1024) return null;
        return json.Deserialize<Dictionary<string, object>>(File.ReadAllText(RegistryPath, Encoding.UTF8));
      } catch {
        return null;
      }
    }

    private void WriteRegistry(string finalPlugin, string finalDesktop, string userDataDir, string version) {
      if (String.IsNullOrWhiteSpace(RegistryPath)) return;
      try {
        var existing = ReadRegistry() ?? new Dictionary<string, object>();
        existing["schemaVersion"] = 1;
        if (!String.IsNullOrWhiteSpace(finalPlugin)) {
          existing["pluginTarget"] = finalPlugin;
          existing["pluginVersion"] = version;
        }
        if (!String.IsNullOrWhiteSpace(finalDesktop)) {
          existing["desktopTarget"] = finalDesktop;
          existing["desktopVersion"] = version;
        }
        if (!String.IsNullOrWhiteSpace(userDataDir))
          existing["desktopUserDataDir"] = userDataDir;
        existing["updatedAt"] = DateTime.UtcNow.ToString("o");
        string dir = Path.GetDirectoryName(RegistryPath);
        Directory.CreateDirectory(dir);
        string pending = Path.Combine(dir, ".comfdex-registry-" + Guid.NewGuid().ToString("N") + ".tmp");
        File.WriteAllText(pending, json.Serialize(existing), new UTF8Encoding(false));
        if (File.Exists(RegistryPath)) File.Delete(RegistryPath);
        File.Move(pending, RegistryPath);
      } catch { }
    }

    private static string ReadString(Dictionary<string, object> dict, string key) {
      object value;
      if (dict != null && dict.TryGetValue(key, out value)) return value as string;
      return null;
    }

    private List<string> EffectiveShortcutRoots() {
      var roots = new List<string>();
      var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
      Action<string> add = delegate(string dir) {
        if (String.IsNullOrWhiteSpace(dir)) return;
        try {
          string full = Path.GetFullPath(dir).TrimEnd(Path.DirectorySeparatorChar);
          if (Directory.Exists(full) && seen.Add(full)) roots.Add(full);
        } catch { }
      };
      if (ShortcutSearchRoots != null) {
        foreach (string dir in ShortcutSearchRoots) add(dir);
      } else {
        add(Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory));
        string startMenu = Environment.GetFolderPath(Environment.SpecialFolder.Programs);
        add(startMenu);
      }
      if (!String.IsNullOrWhiteSpace(DesktopRoot)) add(DesktopRoot);
      if (!String.IsNullOrWhiteSpace(DesktopTarget)) {
        string parent = Path.GetDirectoryName(DesktopTarget);
        add(parent);
        if (!String.IsNullOrWhiteSpace(parent)) add(Path.GetDirectoryName(parent));
      }
      return roots;
    }

    private string AutoDiscoverPlugin() {
      var candidates = new List<string>();
      var reg = ReadRegistry();
      string regPlugin = ReadString(reg, "pluginTarget");
      if (!String.IsNullOrWhiteSpace(regPlugin)) candidates.Add(regPlugin);
      if (EnableAutoDiscovery) {
        string appData = Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData);
        if (!String.IsNullOrEmpty(appData))
          candidates.Add(Path.Combine(appData, "Adobe", "UXP", "Plugins", "External", PluginId));
        string commonFiles = Environment.GetFolderPath(Environment.SpecialFolder.CommonProgramFiles);
        if (!String.IsNullOrEmpty(commonFiles))
          candidates.Add(Path.Combine(commonFiles, "Adobe", "UXP", "Plugins", "External", PluginId));
        string programFiles = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
        if (!String.IsNullOrEmpty(programFiles)) {
          string adobe = Path.Combine(programFiles, "Adobe");
          if (Directory.Exists(adobe)) {
            try {
              foreach (string dir in Directory.GetDirectories(adobe, "Adobe Photoshop*")) {
                candidates.Add(Path.Combine(dir, "Plug-ins", "Comfdex"));
                candidates.Add(Path.Combine(dir, "Plug-ins", PluginId));
              }
            } catch { }
          }
        }
      }
      foreach (string candidate in candidates) {
        string ver;
        if (TryPluginVersion(candidate, out ver)) return Path.GetFullPath(candidate).TrimEnd(Path.DirectorySeparatorChar);
      }
      return null;
    }

    private string AutoDiscoverDesktop() {
      var candidates = new List<string>();
      var reg = ReadRegistry();
      string regDesktop = ReadString(reg, "desktopTarget");
      if (!String.IsNullOrWhiteSpace(regDesktop)) candidates.Add(regDesktop);
      if (EnableAutoDiscovery) {
        try {
          foreach (Process proc in Process.GetProcessesByName("Comfdex Desktop")) using (proc) {
            try {
              string exe = proc.MainModule.FileName;
              if (!String.IsNullOrEmpty(exe) && Path.GetFileName(exe).Equals(DesktopExecutable, StringComparison.OrdinalIgnoreCase))
                candidates.Add(Path.GetDirectoryName(exe));
            } catch { }
          }
        } catch { }
        foreach (string root in EffectiveShortcutRoots()) {
          if (!Directory.Exists(root)) continue;
          try {
            foreach (string lnk in Directory.GetFiles(root, "*Comfdex*.lnk", SearchOption.TopDirectoryOnly)) {
              ShortcutSnapshot snap = ShortcutHelper.Read(lnk);
              if (snap != null && !String.IsNullOrWhiteSpace(snap.TargetPath) &&
                  Path.GetFileName(snap.TargetPath).Equals(DesktopExecutable, StringComparison.OrdinalIgnoreCase))
                candidates.Add(Path.GetDirectoryName(snap.TargetPath));
            }
          } catch { }
        }
        try {
          using (RegistryKey uninstall = Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Uninstall")) {
            if (uninstall != null) {
              foreach (string name in uninstall.GetSubKeyNames()) {
                using (RegistryKey sub = uninstall.OpenSubKey(name)) {
                  if (sub == null) continue;
                  string display = sub.GetValue("DisplayName") as string;
                  if (display == null || display.IndexOf("Comfdex", StringComparison.OrdinalIgnoreCase) < 0) continue;
                  string loc = sub.GetValue("InstallLocation") as string;
                  if (!String.IsNullOrWhiteSpace(loc)) candidates.Add(loc);
                  string icon = sub.GetValue("DisplayIcon") as string;
                  if (!String.IsNullOrWhiteSpace(icon)) {
                    int comma = icon.IndexOf(',');
                    string exePath = (comma >= 0 ? icon.Substring(0, comma) : icon).Trim(' ', '"');
                    if (Path.GetFileName(exePath).Equals(DesktopExecutable, StringComparison.OrdinalIgnoreCase))
                      candidates.Add(Path.GetDirectoryName(exePath));
                  }
                }
              }
            }
          }
        } catch { }
        string localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        if (!String.IsNullOrEmpty(localAppData))
          candidates.Add(Path.Combine(localAppData, "Programs", "comfdex-desktop"));
      }
      foreach (string candidate in candidates) {
        string ver;
        if (TryDesktopVersion(candidate, out ver)) return Path.GetFullPath(candidate).TrimEnd(Path.DirectorySeparatorChar);
      }
      return null;
    }

    private void ResolveDesktopLayout() {
      DesktopUsesVersionFolder = false;
      DesktopInstallDestination = DesktopTarget;
      DesktopRoot = DesktopTarget != null ? Path.GetDirectoryName(DesktopTarget) : null;
      if (DesktopTarget == null) return;
      string leaf = Path.GetFileName(DesktopTarget);
      string parent = Path.GetDirectoryName(DesktopTarget);
      string parentLeaf = parent != null ? Path.GetFileName(parent) : null;
      string grandParent = parent != null ? Path.GetDirectoryName(parent) : null;
      string grandLeaf = grandParent != null ? Path.GetFileName(grandParent) : null;
      Version folderVer;
      if (leaf.Equals("win-unpacked", StringComparison.OrdinalIgnoreCase) &&
          grandLeaf != null && grandLeaf.Equals("版本", StringComparison.OrdinalIgnoreCase) &&
          TryVersionOf(parentLeaf, out folderVer)) {
        DesktopUsesVersionFolder = true;
        DesktopRoot = Path.GetDirectoryName(grandParent);
        DesktopInstallDestination = Path.Combine(grandParent, Request.version, "win-unpacked");
        NoReparse(DesktopInstallDestination);
      }
      if (String.IsNullOrWhiteSpace(DesktopUserDataDir)) {
        List<ShortcutSnapshot> shortcuts = ShortcutHelper.FindMatching(EffectiveShortcutRoots(), Path.Combine(DesktopTarget, DesktopExecutable));
        foreach (ShortcutSnapshot snap in shortcuts) {
          string extracted = ShortcutHelper.ExtractUserDataDir(snap.Arguments);
          if (!String.IsNullOrWhiteSpace(extracted)) { DesktopUserDataDir = extracted; break; }
        }
      }
      if (String.IsNullOrWhiteSpace(DesktopUserDataDir)) {
        string regUserData = ReadString(ReadRegistry(), "desktopUserDataDir");
        if (!String.IsNullOrWhiteSpace(regUserData)) DesktopUserDataDir = regUserData;
      }
    }

    internal void ValidateRequest() {
      if (Request == null || (Request.protocol != 1 && Request.protocol != 2))
        throw new InvalidDataException("更新请求无效。");
      Version next = VersionOf(Request.version);
      if (Request.updateSource == null) Request.updateSource = "auto";
      if (Request.updateSource != "auto" && Request.updateSource != "mirror" && Request.updateSource != "github")
        throw new InvalidDataException("更新线路无效。");
      if (String.IsNullOrEmpty(Request.cnbRepository)) Request.cnbRepository = ProductInfo.CnbRepository;
      if (String.IsNullOrEmpty(Request.mirrorBaseUrl)) Request.mirrorBaseUrl = ProductInfo.MirrorBaseUrl;
      NoReparse(Work);

      string explicitPlugin = !String.IsNullOrWhiteSpace(Request.pluginTarget) ? Request.pluginTarget : Request.target;
      string explicitDesktop = Request.desktopTarget;
      if (!String.IsNullOrWhiteSpace(Request.desktopUserDataDir))
        DesktopUserDataDir = ValidateLocalPath(Request.desktopUserDataDir, "桌面版数据目录无效。");

      if (!String.IsNullOrWhiteSpace(explicitPlugin)) {
        PluginTarget = ValidateLocalPath(explicitPlugin, "自动更新需要本机 Windows 插件目录。");
        OriginalPluginVersion = PluginVersion(PluginTarget);
        Request.target = PluginTarget;
        Request.pluginTarget = PluginTarget;
      } else {
        string foundPlugin = AutoDiscoverPlugin();
        if (foundPlugin != null) {
          PluginTarget = foundPlugin;
          OriginalPluginVersion = PluginVersion(PluginTarget);
        }
      }

      if (!String.IsNullOrWhiteSpace(explicitDesktop)) {
        DesktopTarget = ValidateLocalPath(explicitDesktop, "自动更新需要本机 Windows 桌面版目录。");
        OriginalDesktopVersion = DesktopVersion(DesktopTarget, false);
        Request.desktopTarget = DesktopTarget;
      } else {
        string foundDesktop = AutoDiscoverDesktop();
        if (foundDesktop != null) {
          DesktopTarget = foundDesktop;
          OriginalDesktopVersion = DesktopVersion(DesktopTarget, false);
        }
      }

      if (PluginTarget == null && DesktopTarget == null)
        throw new InvalidDataException("未找到可更新的 Comfdex 插件或桌面版安装目录。");

      ResolveDesktopLayout();

      NeedsPluginUpdate = false;
      NeedsDesktopUpdate = false;
      if (PluginTarget != null) {
        Version curPlugin = VersionOf(OriginalPluginVersion);
        if (next < curPlugin) throw new InvalidDataException("已安装的 Photoshop 插件版本高于目标版本，已阻止降级。");
        NeedsPluginUpdate = next > curPlugin;
      }
      if (DesktopTarget != null) {
        Version curDesktop = VersionOf(OriginalDesktopVersion);
        if (next < curDesktop) throw new InvalidDataException("已安装的 Comfdex 桌面版版本高于目标版本，已阻止降级。");
        NeedsDesktopUpdate = next > curDesktop;
      }
      if (!NeedsPluginUpdate && !NeedsDesktopUpdate)
        throw new InvalidDataException("该版本已安装或比当前版本更旧，无需更新。");

      if (NeedsPluginUpdate && Work.StartsWith(PluginTarget + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase))
        throw new InvalidDataException("更新程序需要从独立暂存目录运行。");
      if (NeedsDesktopUpdate) {
        if (Work.StartsWith(DesktopTarget + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase) ||
            Work.StartsWith(DesktopInstallDestination + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase))
          throw new InvalidDataException("更新程序需要从独立暂存目录运行。");
      }
    }

    internal static void WriteStatusFile(string work, UpdateStatus status) {
      string output = Path.Combine(work, "status.json");
      try {
        File.WriteAllText(output, new JavaScriptSerializer().Serialize(status), new UTF8Encoding(false));
      } catch (IOException) { }
    }

    internal static void WriteTerminalStatus(string work, string version, string phase, string message) {
      WriteStatusFile(work, new UpdateStatus {
        phase = phase,
        message = message,
        version = version,
        percent = 0,
        pid = Process.GetCurrentProcess().Id,
        updatedAt = DateTime.UtcNow.ToString("o"),
      });
    }

    internal void Report(string phase, string message, int percent) {
      var status = new UpdateStatus {
        phase = phase,
        message = message,
        version = Request.version,
        percent = percent,
        pid = Process.GetCurrentProcess().Id,
        updatedAt = DateTime.UtcNow.ToString("o"),
      };
      lock (statusLock) {
        lastStatus = status;
        WriteStatusFile(Work, status);
      }
      OnStatus(status);
    }

    internal void TouchStatus() {
      lock (statusLock) {
        if (lastStatus == null) return;
        if (lastStatus.phase == "completed" || lastStatus.phase == "cancelled" || lastStatus.phase == "failed") return;
        lastStatus.pid = Process.GetCurrentProcess().Id;
        lastStatus.updatedAt = DateTime.UtcNow.ToString("o");
        WriteStatusFile(Work, lastStatus);
      }
    }

    internal static bool AllowedNetworkUri(Uri uri) {
      return uri.Scheme == "https" && uri.IsDefaultPort && String.IsNullOrEmpty(uri.UserInfo) &&
        (uri.Host == "api.github.com" || uri.Host == "github.com" || uri.Host == "release-assets.githubusercontent.com" || uri.Host == "objects.githubusercontent.com");
    }

    internal string MirrorBase() {
      if (Request.updateSource == "github") return null;
      if (!String.IsNullOrEmpty(Request.mirrorBaseUrl)) {
        string text = Request.mirrorBaseUrl.Trim();
        Uri uri;
        if (!Regex.IsMatch(text, @"^https://[^/?#]+", RegexOptions.IgnoreCase) || Regex.IsMatch(text, @"[\s\\?#@]") ||
            !Uri.TryCreate(text, UriKind.Absolute, out uri) || uri.Scheme != "https" ||
            String.IsNullOrEmpty(uri.Host) || !String.IsNullOrEmpty(uri.UserInfo))
          throw new InvalidDataException("镜像地址必须为有效的 HTTPS 网址。");
        return uri.AbsoluteUri.TrimEnd('/');
      }
      if (String.IsNullOrEmpty(Request.cnbRepository)) return null;
      if (!Regex.IsMatch(Request.cnbRepository, @"^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*(/[a-zA-Z0-9_-][a-zA-Z0-9_.-]*)+\z"))
        throw new InvalidDataException("CNB 仓库路径无效。");
      return "https://cnb.cool/" + Request.cnbRepository + "/-/releases/download";
    }

    internal List<string> GithubProxyCandidates() {
      var list = new List<string>();
      if (Request.updateSource == "github") return list;
      string[] raw = GithubProxiesOverride ?? ProductInfo.GithubProxies;
      if (raw == null) return list;
      var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
      foreach (string entry in raw) {
        if (String.IsNullOrWhiteSpace(entry)) continue;
        string text = entry.Trim();
        Uri uri;
        if (!Regex.IsMatch(text, @"^https://[^/?#]+", RegexOptions.IgnoreCase) || Regex.IsMatch(text, @"[\s\\?#@]") ||
            !Uri.TryCreate(text, UriKind.Absolute, out uri) || uri.Scheme != "https" ||
            String.IsNullOrEmpty(uri.Host) || !String.IsNullOrEmpty(uri.UserInfo))
          continue;
        string normalized = uri.AbsoluteUri.TrimEnd('/');
        if (seen.Add(normalized)) list.Add(normalized);
      }
      return list;
    }

    internal static bool AllowedDownload(Uri current, Uri mirror, bool allowOfficialRedirect = false) {
      if (mirror == null) return AllowedNetworkUri(current);
      if (allowOfficialRedirect && AllowedNetworkUri(current)) return true;
      return current.Scheme == "https" && String.IsNullOrEmpty(current.UserInfo) &&
        current.Host == mirror.Host && current.Port == mirror.Port;
    }

    private async Task<byte[]> Download(string url, int limit, CancellationToken token, Uri mirror, bool allowOfficialRedirect = false) {
      string temp = Path.Combine(Work, ".download-" + Guid.NewGuid().ToString("N"));
      try {
        await DownloadToFile(url, temp, limit, token, null, mirror, allowOfficialRedirect).ConfigureAwait(false);
        return File.ReadAllBytes(temp);
      } finally {
        try { if (File.Exists(temp)) File.Delete(temp); } catch { }
      }
    }

    private async Task DownloadToFile(string url, string destination, long limit, CancellationToken token, Action<int> progress, Uri mirror, bool allowOfficialRedirect = false) {
      ServicePointManager.SecurityProtocol = SecurityProtocolType.Tls12;
      Uri current = new Uri(url);
      for (int redirect = 0; redirect < 6; redirect++) {
        token.ThrowIfCancellationRequested();
        if (!AllowedDownload(current, mirror, allowOfficialRedirect)) throw new InvalidDataException("更新下载地址或跳转无效。");
        if (TestResponse != null) {
          byte[] bytes = TestResponse(current);
          if (bytes.Length > limit) throw new InvalidDataException("更新文件超过大小限制。");
          File.WriteAllBytes(destination, bytes);
          return;
        }
        var request = (HttpWebRequest)WebRequest.Create(current);
        if (Request.networkProxy != null) request.Proxy = new FixedProxy(Request.networkProxy, current);
        request.UserAgent = "Comfdex-Updater";
        request.Accept = current.Host == "api.github.com" ? "application/vnd.github+json" : "*/*";
        request.AllowAutoRedirect = false;
        request.Timeout = 20000;
        request.ReadWriteTimeout = 60000;
        using (var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(mirror == null ? 20 : 10)))
        using (var overall = new CancellationTokenSource(TimeSpan.FromMinutes(15)))
        using (var linked = CancellationTokenSource.CreateLinkedTokenSource(token, deadline.Token, overall.Token))
        using (linked.Token.Register(request.Abort)) {
          try {
            using (var response = (HttpWebResponse)await request.GetResponseAsync().ConfigureAwait(false)) {
              int status = (int)response.StatusCode;
              if (status >= 300 && status < 400) {
                if (String.IsNullOrEmpty(response.Headers["Location"])) throw new InvalidDataException("下载跳转无效。");
                current = new Uri(current, response.Headers["Location"]);
                continue;
              }
              if (response.ContentLength > limit) throw new InvalidDataException("更新文件超过大小限制。");
              int idleTimeout = mirror == null ? 45000 : 15000;
              deadline.CancelAfter(idleTimeout);
              using (var input = response.GetResponseStream())
              using (var output = new FileStream(destination, FileMode.CreateNew, FileAccess.Write, FileShare.None)) {
                byte[] buffer = new byte[65536];
                int read;
                long total = 0;
                int lastPercent = -1;
                DateTime lastTouch = DateTime.UtcNow;
                while ((read = await input.ReadAsync(buffer, 0, buffer.Length, linked.Token).ConfigureAwait(false)) > 0) {
                  deadline.CancelAfter(idleTimeout);
                  total += read;
                  if (total > limit) throw new InvalidDataException("更新文件超过大小限制。");
                  output.Write(buffer, 0, read);
                  if (progress != null && response.ContentLength > 0) {
                    int percent = (int)(total * 100L / response.ContentLength);
                    if (percent != lastPercent) {
                      lastPercent = percent;
                      lastTouch = DateTime.UtcNow;
                      progress(percent);
                    } else if ((DateTime.UtcNow - lastTouch).TotalSeconds >= 5) {
                      lastTouch = DateTime.UtcNow;
                      TouchStatus();
                    }
                  } else if ((DateTime.UtcNow - lastTouch).TotalSeconds >= 5) {
                    lastTouch = DateTime.UtcNow;
                    TouchStatus();
                  }
                }
                linked.Token.ThrowIfCancellationRequested();
                if (response.ContentLength >= 0 && total != response.ContentLength)
                  throw new InvalidDataException("安装包下载不完整，请重试。");
                return;
              }
            }
          } catch (OperationCanceledException) {
            token.ThrowIfCancellationRequested();
            throw new IOException("下载更新超时，请检查网络后重试。");
          } catch (WebException ex) {
            token.ThrowIfCancellationRequested();
            var http = ex.Response as HttpWebResponse;
            if (http != null && ((int)http.StatusCode == 403 || (int)http.StatusCode == 429))
              throw new IOException("GitHub 暂时限制了访问（HTTP " + (int)http.StatusCode + "），请切换网络节点或稍后重试。");
            throw new IOException("无法从 GitHub 下载更新，请检查网络后重试。");
          }
        }
      }
      throw new IOException("GitHub 下载跳转次数过多，请稍后重试。");
    }

    private async Task<FileStream> DownloadReleaseToFile(CancellationToken token) {
      Report("downloading", "正在读取正式版本…", 0);
      bool dedicatedMirrorFailed = false;
      try {
        string mirror = MirrorBase();
        if (mirror != null) return await DownloadSource(mirror, token).ConfigureAwait(false);
      } catch (Exception) {
        token.ThrowIfCancellationRequested();
        dedicatedMirrorFailed = true;
        Report("downloading", "镜像访问或校验失败，正在切换至 GitHub 官方…", 0);
      }
      if (!dedicatedMirrorFailed) {
        List<string> proxies = GithubProxyCandidates();
        if (proxies.Count > 0) {
          try {
            return await DownloadViaGithubProxies(proxies, token).ConfigureAwait(false);
          } catch (Exception) {
            token.ThrowIfCancellationRequested();
            Report("downloading", "国内加速节点均不可用，正在切换至 GitHub 官方…", 0);
          }
        }
      }
      return await DownloadSource(null, token).ConfigureAwait(false);
    }

    private async Task<FileStream> DownloadViaGithubProxies(List<string> proxies, CancellationToken token) {
      string tag = "v" + Request.version;
      string officialApi = "https://api.github.com/repos/" + ProductInfo.Repository + "/releases/tags/" + tag;
      string officialBaseUrl = "https://github.com/" + ProductInfo.Repository + "/releases/download/" + tag + "/";

      Dictionary<string, object> release = null;
      string metadataProxy = null;
      foreach (string proxy in proxies) {
        token.ThrowIfCancellationRequested();
        try {
          Uri proxyOrigin = new Uri(proxy);
          var candidate = await Metadata(proxy + "/" + officialApi, proxyOrigin, token, true).ConfigureAwait(false);
          object draftVal, preVal;
          if (MatchesTag(candidate, tag, true) &&
              candidate.TryGetValue("draft", out draftVal) && false.Equals(draftVal) &&
              candidate.TryGetValue("prerelease", out preVal) && false.Equals(preVal)) {
            release = candidate;
            metadataProxy = proxy;
            break;
          }
        } catch (Exception) {
          token.ThrowIfCancellationRequested();
        }
      }
      if (release == null) {
        release = await Metadata(officialApi, null, token, false).ConfigureAwait(false);
        object draftVal, preVal;
        if (!MatchesTag(release, tag, true) ||
            !release.TryGetValue("draft", out draftVal) || !false.Equals(draftVal) ||
            !release.TryGetValue("prerelease", out preVal) || !false.Equals(preVal))
          throw new InvalidDataException("未找到对应的正式发布版本。");
      }

      string bundleName = "Comfdex-" + Request.version + "-Windows-Update.zip";
      string pluginName = "Comfdex-" + Request.version + "-PLUGINS.zip";
      Dictionary<string, object> bundleAsset = null, bundleSha = null, pluginAsset = null, pluginSha = null;
      object assets;
      if (!release.TryGetValue("assets", out assets)) throw new InvalidDataException("发布附件列表无效。");
      var assetList = assets as System.Collections.IList;
      if (assetList == null) throw new InvalidDataException("发布附件列表无效。");
      foreach (object value in assetList) {
        var asset = value as Dictionary<string, object>;
        if (asset == null || !asset.ContainsKey("name") || !asset.ContainsKey("state") || !"uploaded".Equals(asset["state"])) continue;
        string assetName = asset["name"] as string;
        if (bundleName.Equals(assetName)) bundleAsset = asset;
        else if ((bundleName + ".sha256").Equals(assetName)) bundleSha = asset;
        else if (pluginName.Equals(assetName)) pluginAsset = asset;
        else if ((pluginName + ".sha256").Equals(assetName)) pluginSha = asset;
      }

      bool useBundle = NeedsDesktopUpdate || (Request.preferBundle != false && bundleAsset != null);
      Dictionary<string, object> chosen = useBundle ? bundleAsset : pluginAsset;
      Dictionary<string, object> chosenSha = useBundle ? bundleSha : pluginSha;
      string chosenName = useBundle ? bundleName : pluginName;
      long maxBytes = useBundle ? MaxBundleArchiveBytes : MaxPluginArchiveBytes;

      if (chosen == null || ReadString(chosen, "browser_download_url") != officialBaseUrl + chosenName || !chosen.ContainsKey("size"))
        throw new InvalidDataException(useBundle ? "该版本未提供匹配的联合更新包。" : "该版本未提供匹配的插件安装包。");

      long size;
      if (!Int64.TryParse(Convert.ToString(chosen["size"]), out size) || size <= 0 || size > maxBytes)
        throw new InvalidDataException("更新包大小无效。");

      string digest = ReadString(chosen, "digest");
      string checksum = digest != null && digest.StartsWith("sha256:", StringComparison.Ordinal) ? digest.Substring(7) : null;
      if (checksum == null && ReadString(chosenSha, "browser_download_url") == officialBaseUrl + chosenName + ".sha256") {
        var shaOrder = new List<string>();
        if (metadataProxy != null) shaOrder.Add(metadataProxy);
        foreach (string p in proxies) if (p != metadataProxy) shaOrder.Add(p);
        foreach (string p in shaOrder) {
          token.ThrowIfCancellationRequested();
          try {
            string line = Encoding.UTF8.GetString(await Download(p + "/" + officialBaseUrl + chosenName + ".sha256", 1024, token, new Uri(p), true).ConfigureAwait(false)).Trim();
            string[] fields = Regex.Split(line, @"\s+");
            if (fields.Length == 2 && fields[1] == chosenName && Regex.IsMatch(fields[0], @"^[a-fA-F0-9]{64}\z")) {
              checksum = fields[0];
              break;
            }
          } catch (Exception) {
            token.ThrowIfCancellationRequested();
          }
        }
        if (checksum == null) {
          string line = Encoding.UTF8.GetString(await Download(officialBaseUrl + chosenName + ".sha256", 1024, token, null, false).ConfigureAwait(false)).Trim();
          string[] fields = Regex.Split(line, @"\s+");
          if (fields.Length == 2 && fields[1] == chosenName) checksum = fields[0];
        }
      }
      if (checksum == null || !Regex.IsMatch(checksum, @"^[a-fA-F0-9]{64}\z"))
        throw new InvalidDataException("发布缺少有效的 SHA256 校验，已停止更新。");

      var downloadOrder = new List<string>();
      if (metadataProxy != null) downloadOrder.Add(metadataProxy);
      foreach (string p in proxies) if (p != metadataProxy) downloadOrder.Add(p);

      Exception lastError = null;
      for (int idx = 0; idx < downloadOrder.Count; idx++) {
        token.ThrowIfCancellationRequested();
        string proxy = downloadOrder[idx];
        Uri proxyOrigin = new Uri(proxy);
        string packageFile = Path.Combine(Work, "package-proxy-" + idx + ".zip");
        string label = "国内加速节点（" + (idx + 1) + "/" + downloadOrder.Count + "）" + (useBundle ? "正在下载联合更新包…" : "正在下载安装包…");
        Report("downloading", label, 0);
        FileStream verified = null;
        try {
          TryDeletePackage(packageFile);
          await DownloadToFile(proxy + "/" + officialBaseUrl + chosenName, packageFile, maxBytes, token, delegate(int percent) {
            Report("downloading", label, percent);
          }, proxyOrigin, true).ConfigureAwait(false);
          token.ThrowIfCancellationRequested();
          Report("verifying", "正在校验安装包…", 100);
          verified = new FileStream(packageFile, FileMode.Open, FileAccess.Read, FileShare.Read);
          if (verified.Length != size)
            throw new InvalidDataException("安装包下载不完整，请重试。");
          string actualHash;
          using (var sha = SHA256.Create()) actualHash = BitConverter.ToString(sha.ComputeHash(verified)).Replace("-", "");
          if (!String.Equals(actualHash, checksum, StringComparison.OrdinalIgnoreCase))
            throw new InvalidDataException("加速节点安装包 SHA256 校验不匹配。");
          verified.Position = 0;
          return verified;
        } catch (Exception ex) {
          if (verified != null) verified.Dispose();
          TryDeletePackage(packageFile);
          token.ThrowIfCancellationRequested();
          lastError = ex;
        }
      }
      throw lastError ?? new IOException("国内加速节点均不可用。");
    }

    private async Task<Dictionary<string, object>> Metadata(string url, Uri origin, CancellationToken token, bool allowOfficialRedirect = false) {
      byte[] bytes = await Download(url, 1024 * 1024, token, origin, allowOfficialRedirect).ConfigureAwait(false);
      return json.Deserialize<Dictionary<string, object>>(Encoding.UTF8.GetString(bytes));
    }

    private async Task<FileStream> DownloadSource(string mirror, CancellationToken token) {
      bool official = mirror == null;
      Uri origin = official ? null : new Uri(mirror);
      string tag = "v" + Request.version;
      string api = official ? "https://api.github.com/repos/" + ProductInfo.Repository + "/releases/tags/" + tag
                            : mirror + "/latest.json";
      string baseUrl = (official ? "https://github.com/" + ProductInfo.Repository + "/releases/download" : mirror) + "/" + tag + "/";
      var release = await Metadata(api, origin, token).ConfigureAwait(false);
      // A newer latest.json can appear between the UI check and installation.
      if (!official && !MatchesTag(release, tag, false))
        release = await Metadata(baseUrl + "latest.json", origin, token).ConfigureAwait(false);
      object draft, prerelease, assets;
      if (!MatchesTag(release, tag, official) ||
          (release.TryGetValue("draft", out draft) ? !false.Equals(draft) : official) ||
          (release.TryGetValue("prerelease", out prerelease) ? !false.Equals(prerelease) : official))
        throw new InvalidDataException("未找到对应的正式发布版本。");

      string bundleName = "Comfdex-" + Request.version + "-Windows-Update.zip";
      string pluginName = "Comfdex-" + Request.version + "-PLUGINS.zip";
      Dictionary<string, object> bundleAsset = null, bundleSha = null, pluginAsset = null, pluginSha = null;
      if (!release.TryGetValue("assets", out assets) && !official) assets = new object[] { bundleName };
      var assetList = assets as System.Collections.IList;
      if (assetList == null) throw new InvalidDataException("发布附件列表无效。");
      foreach (object value in assetList) {
        var asset = value as Dictionary<string, object>;
        if (!official && value is string) asset = new Dictionary<string, object> { { "name", value } };
        if (asset == null || !asset.ContainsKey("name") ||
            (asset.ContainsKey("state") ? !"uploaded".Equals(asset["state"]) : official)) continue;
        string assetName = asset["name"] as string;
        if (bundleName.Equals(assetName)) bundleAsset = asset;
        else if ((bundleName + ".sha256").Equals(assetName)) bundleSha = asset;
        else if (pluginName.Equals(assetName)) pluginAsset = asset;
        else if ((pluginName + ".sha256").Equals(assetName)) pluginSha = asset;
      }

      bool useBundle = NeedsDesktopUpdate || (Request.preferBundle != false && bundleAsset != null);
      Dictionary<string, object> chosen = useBundle ? bundleAsset : pluginAsset;
      Dictionary<string, object> chosenSha = useBundle ? bundleSha : pluginSha;
      string chosenName = useBundle ? bundleName : pluginName;
      long maxBytes = useBundle ? MaxBundleArchiveBytes : MaxPluginArchiveBytes;

      if (chosen == null || (official && (ReadString(chosen, "browser_download_url") != baseUrl + chosenName ||
          !chosen.ContainsKey("size"))))
        throw new InvalidDataException(useBundle ? "该版本未提供匹配的联合更新包。" : "该版本未提供匹配的插件安装包。");

      long size = 0;
      if (chosen.ContainsKey("size") && (!Int64.TryParse(Convert.ToString(chosen["size"]), out size) || size <= 0 || size > maxBytes))
        throw new InvalidDataException("更新包大小无效。");
      string digest = ReadString(chosen, "digest");
      string checksum = digest != null && digest.StartsWith("sha256:", StringComparison.Ordinal)
        ? digest.Substring(7) : (official ? null : ReadString(chosen, "sha256"));
      if (checksum == null && (!official || ReadString(chosenSha, "browser_download_url") == baseUrl + chosenName + ".sha256")) {
        string line = Encoding.UTF8.GetString(await Download(baseUrl + chosenName + ".sha256", 1024, token, origin).ConfigureAwait(false)).Trim();
        string[] fields = Regex.Split(line, @"\s+");
        if (fields.Length == 2 && fields[1] == chosenName) checksum = fields[0];
      }
      if (checksum == null || !Regex.IsMatch(checksum, @"^[a-fA-F0-9]{64}\z"))
        throw new InvalidDataException("发布缺少有效的 SHA256 校验，已停止更新。");

      string packageFile = Path.Combine(Work, official ? "package.zip" : "package-mirror.zip");
      string label = (official ? "GitHub 官方" : "国内镜像") + (useBundle ? "正在下载联合更新包…" : "正在下载安装包…");
      Report("downloading", label, 0);
      FileStream verified = null;
      try {
        await DownloadToFile(baseUrl + chosenName, packageFile, maxBytes, token, delegate(int percent) {
          Report("downloading", label, percent);
        }, origin).ConfigureAwait(false);
        token.ThrowIfCancellationRequested();
        Report("verifying", "正在校验安装包…", 100);
        // Hash and extract through the same read-only handle, denying writes
        // and replacement until ZipArchive has finished reading.
        verified = new FileStream(packageFile, FileMode.Open, FileAccess.Read, FileShare.Read);
        if (verified.Length <= 0 || verified.Length > maxBytes || (size > 0 && verified.Length != size))
          throw new InvalidDataException("安装包下载不完整，请重试。");
        string actualHash;
        using (var sha = SHA256.Create()) actualHash = BitConverter.ToString(sha.ComputeHash(verified)).Replace("-", "");
        if (!String.Equals(actualHash, checksum, StringComparison.OrdinalIgnoreCase))
          throw new InvalidDataException("安装包校验失败，原有安装未改动，请重新下载。");
        verified.Position = 0;
        return verified;
      } catch {
        if (verified != null) verified.Dispose();
        TryDeletePackage(packageFile);
        throw;
      }
    }

    private static bool MatchesTag(Dictionary<string, object> release, string tag, bool official) {
      string name = ReadString(release, "tag_name");
      if (name != null || official) return name == tag;
      string version = ReadString(release, "version");
      return version == tag || version == tag.Substring(1);
    }

    internal static string Hash(byte[] bytes) {
      using (var hash = SHA256.Create())
        return BitConverter.ToString(hash.ComputeHash(bytes)).Replace("-", "").ToLowerInvariant();
    }

    internal static string HashFile(string path) {
      using (var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read))
      using (var hash = SHA256.Create())
        return BitConverter.ToString(hash.ComputeHash(stream)).Replace("-", "").ToLowerInvariant();
    }

    internal static void VerifyHash(byte[] bytes, string expected) {
      if (!String.Equals(Hash(bytes), expected, StringComparison.OrdinalIgnoreCase))
        throw new InvalidDataException("安装包校验失败，原插件未改动，请重新下载。");
    }

    private static string ValidateRelativeParts(string relative) {
      if (relative.Contains(":")) throw new InvalidDataException("安装包包含越界路径。");
      string[] parts = relative.TrimEnd('/').Split('/');
      foreach (string part in parts) {
        if (part == "" && relative == "") return "";
        if (part == "" || part == "." || part == ".." || part.TrimEnd(' ', '.') != part ||
            part.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0 ||
            Regex.IsMatch(part, @"^(CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])(\.|$)", RegexOptions.IgnoreCase))
          throw new InvalidDataException("安装包包含无效路径。");
      }
      return relative;
    }

    internal static string SafeEntry(string entry) {
      string name = entry.Replace('\\', '/');
      if (!name.StartsWith("Comfdex/", StringComparison.Ordinal) || name.Contains(":"))
        throw new InvalidDataException("安装包包含越界路径。");
      return ValidateRelativeParts(name.Substring(8));
    }

    internal static string SafeBundleEntry(string entry) {
      string name = entry.Replace('\\', '/');
      if (name.Contains(":") || name.StartsWith("/", StringComparison.Ordinal))
        throw new InvalidDataException("安装包包含越界路径。");
      if (name == "update-manifest.json") return name;
      if (name.StartsWith("plugin/Comfdex/", StringComparison.Ordinal)) {
        ValidateRelativeParts(name.Substring("plugin/Comfdex/".Length));
        return name;
      }
      if (name == "plugin/" || name == "plugin/Comfdex/" || name == "desktop/") return name;
      if (name.StartsWith("desktop/", StringComparison.Ordinal)) {
        ValidateRelativeParts(name.Substring("desktop/".Length));
        return name;
      }
      throw new InvalidDataException("联合更新包包含未授权路径：" + entry);
    }

    internal string Extract(byte[] bytes) {
      string tempZip = Path.Combine(Work, "package-mem.zip");
      File.WriteAllBytes(tempZip, bytes);
      ExtractedPackage extracted = ExtractPackage(tempZip);
      return extracted.PluginSource;
    }

    internal ExtractedPackage ExtractPackage(string zipPath) {
      using (var stream = File.OpenRead(zipPath)) return ExtractPackage(stream);
    }

    private ExtractedPackage ExtractPackage(Stream stream) {
      string unpackRoot = Path.Combine(Work, "unpacked");
      if (Directory.Exists(unpackRoot)) throw new IOException("更新暂存目录已存在，请重新开始更新。");
      Directory.CreateDirectory(unpackRoot);

      bool isBundle = false;
      using (var zip = new ZipArchive(stream, ZipArchiveMode.Read, true)) {
        if (zip.Entries.Count == 0 || zip.Entries.Count > MaxArchiveEntries)
          throw new InvalidDataException("安装包文件数量无效或超出限制。");
        foreach (var entry in zip.Entries) {
          string norm = entry.FullName.Replace('\\', '/');
          if (norm == "update-manifest.json") { isBundle = true; break; }
        }
        var names = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        long total = 0;
        string destinationBase = isBundle ? unpackRoot : Path.Combine(unpackRoot, "Comfdex");
        Directory.CreateDirectory(destinationBase);

        foreach (var entry in zip.Entries) {
          if (((entry.ExternalAttributes >> 16) & 0xF000) == 0xA000)
            throw new InvalidDataException("安装包不允许符号链接。");
          string relative = isBundle ? SafeBundleEntry(entry.FullName) : SafeEntry(entry.FullName);
          total += entry.Length;
          if (total > MaxExtractedBytes || entry.Length > MaxSingleFileBytes)
            throw new InvalidDataException("解压文件大小超出限制。");
          if (relative == "" || relative.EndsWith("/")) continue;
          if (!names.Add(relative)) throw new InvalidDataException("安装包包含重复文件。");
          string target = Path.GetFullPath(Path.Combine(destinationBase, relative.Replace('/', Path.DirectorySeparatorChar)));
          if (!target.StartsWith(destinationBase + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase))
            throw new InvalidDataException("安装包路径越界。");
          Directory.CreateDirectory(Path.GetDirectoryName(target));
          using (var input = entry.Open())
          using (var output = new FileStream(target, FileMode.CreateNew, FileAccess.Write, FileShare.None)) {
            byte[] buffer = new byte[65536];
            int read;
            long count = 0;
            while ((read = input.Read(buffer, 0, buffer.Length)) > 0) {
              count += read;
              if (count > entry.Length || count > MaxSingleFileBytes)
                throw new InvalidDataException("解压文件超过声明大小。");
              output.Write(buffer, 0, read);
            }
          }
          if (new FileInfo(target).Length != entry.Length)
            throw new InvalidDataException("安装包文件不完整。");
        }
      }

      if (isBundle) {
        string manifestFile = Path.Combine(unpackRoot, "update-manifest.json");
        if (!File.Exists(manifestFile) || new FileInfo(manifestFile).Length > 128 * 1024)
          throw new InvalidDataException("联合更新包缺少有效的清单文件。");
        var meta = json.Deserialize<Dictionary<string, object>>(File.ReadAllText(manifestFile, Encoding.UTF8));
        if (meta == null || !Equals(meta.ContainsKey("schemaVersion") ? Convert.ToInt32(meta["schemaVersion"]) : 0, 1) ||
            !String.Equals(ReadString(meta, "version"), Request.version, StringComparison.Ordinal) ||
            !String.Equals(ReadString(meta, "pluginId"), PluginId, StringComparison.Ordinal) ||
            !String.Equals(ReadString(meta, "desktopAppId"), DesktopAppId, StringComparison.Ordinal))
          throw new InvalidDataException("联合更新包清单身份或版本不匹配。");

        string pluginRoot = Path.Combine(unpackRoot, "plugin", "Comfdex");
        if (PluginVersion(pluginRoot) != Request.version)
          throw new InvalidDataException("联合更新包中的插件版本不匹配。");
        foreach (string name in new[] { "index.html", "host.js", "webview/app.js", "webview/app.css", "LICENSE" })
          if (!File.Exists(Path.Combine(pluginRoot, name)))
            throw new InvalidDataException("联合更新包缺少插件必要运行文件。");

        string desktopRoot = Path.Combine(unpackRoot, "desktop");
        if (DesktopVersion(desktopRoot, true) != Request.version)
          throw new InvalidDataException("联合更新包中的桌面版版本不匹配。");
        foreach (string name in new[] { DesktopExecutable, "resources/app.asar", "resources/comfdex-desktop.json", "resources/native/ComfdexPhotoshopBridge.exe", "resources/native/photoshop.jsx", "resources/updater/ComfdexUpdater.exe" })
          if (!File.Exists(Path.Combine(desktopRoot, name.Replace('/', Path.DirectorySeparatorChar))))
            throw new InvalidDataException("联合更新包缺少桌面版必要运行文件。");

        return new ExtractedPackage { IsBundle = true, PluginSource = pluginRoot, DesktopSource = desktopRoot };
      }

      if (NeedsDesktopUpdate)
        throw new InvalidDataException("该安装包仅含 Photoshop 插件，不包含桌面版更新文件。");
      string legacyPluginRoot = Path.Combine(unpackRoot, "Comfdex");
      if (PluginVersion(legacyPluginRoot) != Request.version)
        throw new InvalidDataException("安装包中的插件身份或版本不匹配。");
      foreach (string name in new[] { "index.html", "host.js", "webview/app.js", "webview/app.css", "LICENSE" })
        if (!File.Exists(Path.Combine(legacyPluginRoot, name)))
          throw new InvalidDataException("安装包缺少必要运行文件。");
      return new ExtractedPackage { IsBundle = false, PluginSource = legacyPluginRoot, DesktopSource = null };
    }

    internal static bool IsPhotoshopRunning() {
      foreach (Process process in Process.GetProcessesByName("Photoshop")) using (process) { if (!process.HasExited) return true; }
      return false;
    }

    internal static bool IsDesktopRunning(string desktopTarget) {
      string normalizedTarget = null;
      if (!String.IsNullOrWhiteSpace(desktopTarget)) {
        try { normalizedTarget = Path.GetFullPath(desktopTarget).TrimEnd(Path.DirectorySeparatorChar) + Path.DirectorySeparatorChar; }
        catch { normalizedTarget = null; }
      }
      foreach (Process process in Process.GetProcessesByName("Comfdex Desktop")) using (process) {
        if (process.HasExited) continue;
        if (normalizedTarget == null) return true;
        try {
          string file = process.MainModule.FileName;
          if (String.IsNullOrEmpty(file) || file.StartsWith(normalizedTarget, StringComparison.OrdinalIgnoreCase))
            return true;
        } catch {
          // If process path cannot be read (e.g., elevated), assume it may be using the target.
          return true;
        }
      }
      return false;
    }

    internal void RememberApps() {
      foreach (Process process in Process.GetProcessesByName("Photoshop")) using (process) {
        try {
          string path = process.MainModule.FileName;
          if (Path.GetFileName(path).Equals("Photoshop.exe", StringComparison.OrdinalIgnoreCase))
            RestartPhotoshopPath = path;
        } catch { }
      }
      if (NeedsDesktopUpdate) {
        RestartDesktopPath = Path.Combine(DesktopInstallDestination, DesktopExecutable);
        if (!String.IsNullOrWhiteSpace(DesktopUserDataDir))
          RestartDesktopArguments = "--user-data-dir=\"" + DesktopUserDataDir + "\"";
      }
    }

    private static void ProbeWritableDirectory(string dir) {
      NoReparse(dir);
      Directory.CreateDirectory(dir);
      string probe = Path.Combine(dir, ".comfdex-probe-" + Guid.NewGuid().ToString("N"));
      try {
        using (var file = new FileStream(probe, FileMode.CreateNew)) file.WriteByte(1);
        File.Delete(probe);
      } catch (UnauthorizedAccessException) {
        throw new NeedElevationException();
      }
    }

    internal void CheckWritable() {
      if (NeedsPluginUpdate) ProbeWritableDirectory(Path.GetDirectoryName(PluginTarget));
      if (NeedsDesktopUpdate) {
        if (DesktopUsesVersionFolder)
          ProbeWritableDirectory(Path.GetDirectoryName(Path.GetDirectoryName(DesktopInstallDestination)));
        else
          ProbeWritableDirectory(Path.GetDirectoryName(DesktopTarget));
      }
    }

    internal static Dictionary<string, string> TreeHashes(string root) {
      NoReparse(root);
      var result = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
      foreach (string folder in Directory.GetDirectories(root))
        foreach (var item in TreeHashes(folder))
          result.Add(Path.GetFileName(folder) + "/" + item.Key, item.Value);
      foreach (string file in Directory.GetFiles(root)) {
        if ((File.GetAttributes(file) & FileAttributes.ReparsePoint) != 0)
          throw new InvalidDataException("安装文件包含链接。");
        result.Add(Path.GetFileName(file), HashFile(file));
      }
      return result;
    }

    internal static void CopyTree(string source, string target, bool stageManifest = false) {
      NoReparse(source);
      Directory.CreateDirectory(target);
      foreach (string file in Directory.GetFiles(source)) {
        string name = Path.GetFileName(file);
        if (stageManifest && name.Equals("manifest.json", StringComparison.OrdinalIgnoreCase))
          name = "manifest.json.comfdex-staged";
        File.Copy(file, Path.Combine(target, name), false);
      }
      foreach (string folder in Directory.GetDirectories(source))
        CopyTree(folder, Path.Combine(target, Path.GetFileName(folder)));
    }

    internal static void SameTree(Dictionary<string, string> expected, string root) {
      var actual = TreeHashes(root);
      if (actual.Count != expected.Count) throw new IOException("安装文件数量不匹配。");
      foreach (var item in expected)
        if (!actual.ContainsKey(item.Key) || actual[item.Key] != item.Value)
          throw new IOException("安装文件校验失败。");
    }

    private static void TryQuarantine(string directory, string parent, string prefix, bool disableManifest) {
      try {
        if (!Directory.Exists(directory)) return;
        string failed = Path.Combine(parent, prefix + Guid.NewGuid().ToString("N"));
        Directory.Move(directory, failed);
        if (disableManifest && File.Exists(Path.Combine(failed, "manifest.json")))
          File.Move(Path.Combine(failed, "manifest.json"), Path.Combine(failed, "manifest.json.comfdex-staged"));
      } catch { }
    }

    private static void CheckTree(string directory) {
      NoReparse(directory);
      foreach (string path in Directory.GetFileSystemEntries(directory)) {
        FileAttributes attributes = File.GetAttributes(path);
        if ((attributes & FileAttributes.ReparsePoint) != 0)
          throw new InvalidDataException("清理目录包含链接。");
        if ((attributes & FileAttributes.Directory) != 0) CheckTree(path);
      }
    }

    private static void TryDeleteDirectory(string directory) {
      try {
        if (Directory.Exists(directory)) {
          CheckTree(directory);
          Directory.Delete(directory, true);
        }
      } catch { }
    }

    private void TryDeletePackage(string path) {
      try {
        NoReparse(Work);
        string name = Path.GetFileName(path);
        if (Path.GetDirectoryName(Path.GetFullPath(path)).Equals(Work, StringComparison.OrdinalIgnoreCase) &&
            Regex.IsMatch(name, @"^package(-mirror|-proxy-\d+)?\.zip$") &&
            File.Exists(path) && (File.GetAttributes(path) & FileAttributes.ReparsePoint) == 0)
          File.Delete(path);
      } catch { }
    }

    private void DeleteOldSibling(string parent, string candidate) {
      try {
        NoReparse(parent);
        string path = Path.GetFullPath(candidate);
        if (!String.Equals(Path.GetDirectoryName(path), parent, StringComparison.OrdinalIgnoreCase)) return;
        foreach (string keep in new[] { Work, PluginTarget, DesktopInstallDestination, DesktopUserDataDir }) {
          if (String.IsNullOrEmpty(keep)) continue;
          string full = ShortcutHelper.CanonicalPath(keep);
          if (full.Equals(path, StringComparison.OrdinalIgnoreCase) ||
              full.StartsWith(path + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase)) return;
        }
        TryDeleteDirectory(path);
      } catch { }
    }

    // A moved directory retains its old mtime. Prefer the backup just made,
    // then the timestamp in the updater's own folder name.
    private void PruneBackups(string parent, string newest) {
      try {
        NoReparse(parent);
        var backups = new List<string>();
        string latestStamp = "";
        string keep = newest;
        foreach (string path in Directory.GetDirectories(parent)) {
          Match match = Regex.Match(Path.GetFileName(path),
            @"^(?:desktop_)?([0-9]+\.[0-9]+\.[0-9]+)_([0-9]{8}_[0-9]{6})_[a-fA-F0-9]{8}\z");
          Version version;
          if (!match.Success || !TryVersionOf(match.Groups[1].Value, out version)) continue;
          if ((File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0) continue;
          backups.Add(path);
          string stamp = match.Groups[2].Value;
          if (newest == null && (String.CompareOrdinal(stamp, latestStamp) > 0 ||
              (stamp == latestStamp && Directory.GetLastWriteTimeUtc(path) > Directory.GetLastWriteTimeUtc(keep)))) {
            keep = path;
            latestStamp = stamp;
          }
        }
        foreach (string path in backups)
          if (!String.Equals(path, keep, StringComparison.OrdinalIgnoreCase)) DeleteOldSibling(parent, path);
      } catch { }
    }

    private List<string> PreviousVersions(string parent) {
      var previous = new List<string>();
      try {
        NoReparse(parent);
        if (Path.GetFileName(parent) != "版本") return previous;
        Version installed = VersionOf(Request.version);
        foreach (string path in Directory.GetDirectories(parent)) {
          Version version;
          string name = Path.GetFileName(path);
          if (!TryVersionOf(name, out version) || version >= installed) continue;
          string app = Path.Combine(path, "win-unpacked");
          string found;
          if (String.Equals(app, DesktopInstallDestination, StringComparison.OrdinalIgnoreCase) ||
              !TryDesktopVersion(app, out found) || found != name) continue;
          previous.Add(path);
        }
        previous.Sort((a, b) => VersionOf(Path.GetFileName(b)).CompareTo(VersionOf(Path.GetFileName(a))));
      } catch { previous.Clear(); }
      return previous;
    }

    internal string Install(string source, CancellationToken token) {
      InstallResult result = InstallAll(new ExtractedPackage { IsBundle = false, PluginSource = source, DesktopSource = null }, token);
      return result.PluginBackup;
    }

    internal InstallResult InstallAll(ExtractedPackage package, CancellationToken token) {
      string pluginParent = NeedsPluginUpdate ? Path.GetDirectoryName(PluginTarget) : null;
      string pluginCandidate = null;
      string pluginBackup = null;
      Dictionary<string, string> pluginHashes = null;

      string desktopStageParent = null;
      string desktopCandidate = null;
      string desktopBackup = null;
      string desktopVersionWrapper = null;
      bool createdDesktopVersionWrapper = false;
      Dictionary<string, string> desktopHashes = null;
      List<ShortcutSnapshot> matchingShortcuts = new List<ShortcutSnapshot>();
      List<ShortcutSnapshot> modifiedShortcuts = new List<ShortcutSnapshot>();

      bool pluginMovedOld = false;
      bool desktopMovedOld = false;
      bool desktopPlacedNew = false;

      try {
        // Stage 1: Stage & hash-verify all candidates before touching any live installation.
        if (NeedsPluginUpdate) {
          NoReparse(pluginParent);
          string backups = Path.Combine(pluginParent, "Comfdex更新备份");
          if (Directory.Exists(backups)) NoReparse(backups);
          Directory.CreateDirectory(backups);
          pluginBackup = Path.Combine(backups, OriginalPluginVersion + "_" + DateTime.Now.ToString("yyyyMMdd_HHmmss") + "_" + Guid.NewGuid().ToString("N").Substring(0, 8));
          pluginCandidate = Path.Combine(pluginParent, ".comfdex-next-" + Guid.NewGuid().ToString("N"));
          pluginHashes = TreeHashes(package.PluginSource);
          CopyTree(package.PluginSource, pluginCandidate, true);
          var stagedPluginHashes = new Dictionary<string, string>(pluginHashes, StringComparer.OrdinalIgnoreCase);
          stagedPluginHashes["manifest.json.comfdex-staged"] = stagedPluginHashes["manifest.json"];
          stagedPluginHashes.Remove("manifest.json");
          SameTree(stagedPluginHashes, pluginCandidate);
        }

        if (NeedsDesktopUpdate) {
          if (String.IsNullOrWhiteSpace(package.DesktopSource) || !Directory.Exists(package.DesktopSource))
            throw new InvalidDataException("更新包缺少桌面版运行文件。");
          desktopStageParent = DesktopUsesVersionFolder
            ? Path.GetDirectoryName(Path.GetDirectoryName(DesktopInstallDestination))
            : Path.GetDirectoryName(DesktopTarget);
          NoReparse(desktopStageParent);
          string desktopBackups = Path.Combine(desktopStageParent, "Comfdex更新备份");
          if (Directory.Exists(desktopBackups)) NoReparse(desktopBackups);
          Directory.CreateDirectory(desktopBackups);
          desktopBackup = Path.Combine(desktopBackups, "desktop_" + OriginalDesktopVersion + "_" + DateTime.Now.ToString("yyyyMMdd_HHmmss") + "_" + Guid.NewGuid().ToString("N").Substring(0, 8));
          desktopCandidate = Path.Combine(desktopStageParent, ".comfdex-desktop-next-" + Guid.NewGuid().ToString("N"));
          desktopHashes = TreeHashes(package.DesktopSource);
          CopyTree(package.DesktopSource, desktopCandidate, false);
          SameTree(desktopHashes, desktopCandidate);
          if (DesktopUsesVersionFolder)
            matchingShortcuts = ShortcutHelper.FindMatching(EffectiveShortcutRoots(), Path.Combine(DesktopTarget, DesktopExecutable));
        }

        // Stage 2: Final pre-commit checks (cancellation, running apps, unchanged versions).
        token.ThrowIfCancellationRequested();
        if (NeedsPluginUpdate && PhotoshopRunning())
          throw new IOException("Photoshop 已重新打开，请退出后重试更新。");
        if (NeedsDesktopUpdate && DesktopRunning())
          throw new IOException("Comfdex 桌面版仍在运行，请退出后重试更新。");
        if (NeedsPluginUpdate && PluginVersion(PluginTarget) != OriginalPluginVersion)
          throw new IOException("插件版本已变化，请重新检查更新。");
        if (NeedsDesktopUpdate && DesktopVersion(DesktopTarget, false) != OriginalDesktopVersion)
          throw new IOException("桌面版版本已变化，请重新检查更新。");

        // Stage 3: Switch Photoshop plugin.
        if (NeedsPluginUpdate) {
          string backupManifest = Path.Combine(pluginBackup, "manifest.json");
          string disabledManifest = Path.Combine(pluginBackup, "manifest.json.comfdex-backup");
          Directory.Move(PluginTarget, pluginBackup);
          pluginMovedOld = true;
          // Backup folders must not be discovered as a second installed UXP plugin.
          File.Move(backupManifest, disabledManifest);
          Directory.Move(pluginCandidate, PluginTarget);
          pluginCandidate = null;
          File.Move(Path.Combine(PluginTarget, "manifest.json.comfdex-staged"), Path.Combine(PluginTarget, "manifest.json"));
          AfterPluginSwitch();
          SameTree(pluginHashes, PluginTarget);
          if (PluginVersion(PluginTarget) != Request.version)
            throw new IOException("插件安装后版本核验失败。");
        }

        // Stage 4: Switch Desktop app (and update shortcuts if versioned layout).
        if (NeedsDesktopUpdate) {
          if (DesktopUsesVersionFolder) {
            desktopVersionWrapper = Path.GetDirectoryName(DesktopInstallDestination);
            if (!Directory.Exists(desktopVersionWrapper)) {
              Directory.CreateDirectory(desktopVersionWrapper);
              createdDesktopVersionWrapper = true;
            }
            if (Directory.Exists(DesktopInstallDestination)) {
              Directory.Move(DesktopInstallDestination, desktopBackup);
              desktopMovedOld = true;
            }
            Directory.Move(desktopCandidate, DesktopInstallDestination);
            desktopCandidate = null;
            desktopPlacedNew = true;
            string oldExe = Path.Combine(DesktopTarget, DesktopExecutable);
            string newExe = Path.Combine(DesktopInstallDestination, DesktopExecutable);
            foreach (ShortcutSnapshot snap in matchingShortcuts) {
              string newIcon = snap.IconLocation;
              if (!String.IsNullOrEmpty(newIcon) && newIcon.IndexOf(DesktopTarget, StringComparison.OrdinalIgnoreCase) >= 0)
                newIcon = Regex.Replace(newIcon, Regex.Escape(DesktopTarget), DesktopInstallDestination.Replace("$", "$$"), RegexOptions.IgnoreCase);
              modifiedShortcuts.Add(snap);
              ShortcutHelper.Write(snap.Path, newExe, DesktopInstallDestination, snap.Arguments, newIcon);
            }
          } else {
            Directory.Move(DesktopTarget, desktopBackup);
            desktopMovedOld = true;
            Directory.Move(desktopCandidate, DesktopTarget);
            desktopCandidate = null;
            desktopPlacedNew = true;
          }
          AfterDesktopSwitch();
          SameTree(desktopHashes, DesktopInstallDestination);
          if (DesktopVersion(DesktopInstallDestination, true) != Request.version)
            throw new IOException("桌面版安装后版本核验失败。");
        }

        // Stage 5: Final cross-end verification & hook.
        AfterSwitch();
        if (PluginTarget != null && PluginVersion(PluginTarget) != Request.version)
          throw new IOException("插件最终版本核验失败。");
        string finalDesktop = NeedsDesktopUpdate ? DesktopInstallDestination : DesktopTarget;
        if (finalDesktop != null && DesktopVersion(finalDesktop, NeedsDesktopUpdate) != Request.version)
          throw new IOException("桌面版最终版本核验失败。");

        var previous = NeedsDesktopUpdate && DesktopUsesVersionFolder
          ? PreviousVersions(desktopStageParent) : new List<string>();
        string previousDesktop = previous.Count > 0 ? Path.Combine(previous[0], "win-unpacked") : DesktopTarget;
        string pluginRoot = pluginBackup != null ? Path.GetDirectoryName(pluginBackup) : null;
        string desktopRoot = desktopBackup != null ? Path.GetDirectoryName(desktopBackup) : null;
        bool sharedBackups = pluginRoot != null && String.Equals(pluginRoot, desktopRoot, StringComparison.OrdinalIgnoreCase);
        var backupLines = new List<string>();
        if (pluginBackup != null && !(sharedBackups && desktopMovedOld)) backupLines.Add("plugin=" + pluginBackup);
        if (desktopMovedOld && desktopBackup != null) backupLines.Add("desktop=" + desktopBackup);
        if (NeedsDesktopUpdate && DesktopUsesVersionFolder) backupLines.Add("desktop_previous=" + previousDesktop);
        File.WriteAllText(Path.Combine(Work, "backup.txt"), String.Join(Environment.NewLine, backupLines), new UTF8Encoding(false));
        WriteRegistry(PluginTarget, finalDesktop, DesktopUserDataDir, Request.version);

        var result = new InstallResult {
          UpdatedPlugin = NeedsPluginUpdate,
          UpdatedDesktop = NeedsDesktopUpdate,
          PluginBackup = sharedBackups && desktopMovedOld ? null : pluginBackup,
          DesktopBackup = desktopMovedOld ? desktopBackup : (NeedsDesktopUpdate && DesktopUsesVersionFolder ? previousDesktop : null),
          FinalPluginTarget = PluginTarget,
          FinalDesktopTarget = finalDesktop,
          UpdatedShortcuts = modifiedShortcuts.Count,
        };
        // Only prune after both targets and the recovery record are committed.
        // Cleanup errors must never turn a successful install into a rollback.
        if (pluginRoot != null && !sharedBackups) PruneBackups(pluginRoot, pluginBackup);
        if (desktopRoot != null) PruneBackups(desktopRoot, desktopMovedOld ? desktopBackup : (sharedBackups ? pluginBackup : null));
        for (int i = 1; i < previous.Count; i++) DeleteOldSibling(desktopStageParent, previous[i]);
        return result;
      } catch {
        // Roll back shortcuts first.
        for (int i = modifiedShortcuts.Count - 1; i >= 0; i--) {
          ShortcutSnapshot snap = modifiedShortcuts[i];
          try { ShortcutHelper.Write(snap.Path, snap.TargetPath, snap.WorkingDirectory, snap.Arguments, snap.IconLocation); } catch { }
        }
        // Roll back desktop changes.
        if (desktopPlacedNew) {
          TryQuarantine(DesktopInstallDestination, desktopStageParent, ".comfdex-desktop-failed-", false);
          if (desktopMovedOld && Directory.Exists(desktopBackup)) {
            string restoreTarget = DesktopUsesVersionFolder ? DesktopInstallDestination : DesktopTarget;
            try { Directory.Move(desktopBackup, restoreTarget); } catch { }
          } else if (createdDesktopVersionWrapper && Directory.Exists(desktopVersionWrapper)) {
            try { if (Directory.GetFileSystemEntries(desktopVersionWrapper).Length == 0) Directory.Delete(desktopVersionWrapper, false); } catch { }
          }
        } else if (desktopMovedOld && Directory.Exists(desktopBackup)) {
          string restoreTarget = DesktopUsesVersionFolder ? DesktopInstallDestination : DesktopTarget;
          if (!Directory.Exists(restoreTarget)) {
            try { Directory.Move(desktopBackup, restoreTarget); } catch { }
          }
        }
        // Roll back plugin changes.
        if (pluginMovedOld) {
          if (Directory.Exists(PluginTarget))
            TryQuarantine(PluginTarget, pluginParent, ".comfdex-failed-", true);
          if (Directory.Exists(pluginBackup)) {
            Directory.Move(pluginBackup, PluginTarget);
            if (File.Exists(Path.Combine(PluginTarget, "manifest.json.comfdex-backup")))
              File.Move(Path.Combine(PluginTarget, "manifest.json.comfdex-backup"), Path.Combine(PluginTarget, "manifest.json"));
          }
        }
        // Clean up any unmoved desktop staging candidate (never leave staged plugin manifest active).
        if (desktopCandidate != null) TryDeleteDirectory(desktopCandidate);
        throw;
      }
    }

    private string WaitingAppsMessage(bool psOpen, bool desktopOpen) {
      if (psOpen && desktopOpen)
        return "新版已下载并校验。请保存工作并退出 Photoshop 和 Comfdex 桌面版，随后自动同时更新两端。";
      if (psOpen)
        return "新版已下载并校验。请保存工作并退出所有 Photoshop 窗口，随后自动安装。";
      if (desktopOpen)
        return "新版已下载并校验。请退出 Comfdex 桌面版，随后自动安装。";
      return "新版已下载并校验，正在准备安装…";
    }

    internal async Task<InstallResult> Run(CancellationToken token) {
      ValidateRequest();
      RememberApps();
      CheckWritable();
      string zipPath;
      ExtractedPackage extracted;
      using (var package = await DownloadReleaseToFile(token).ConfigureAwait(false)) {
        token.ThrowIfCancellationRequested();
        zipPath = package.Name;
        extracted = ExtractPackage(package);
      }

      bool psOpen = NeedsPluginUpdate && PhotoshopRunning();
      bool desktopOpen = NeedsDesktopUpdate && DesktopRunning();
      Report("waiting", WaitingAppsMessage(psOpen, desktopOpen), 100);
      int waitTicks = 0;
      while (psOpen || desktopOpen) {
        await Task.Delay(1000, token).ConfigureAwait(false);
        waitTicks++;
        bool nextPs = NeedsPluginUpdate && PhotoshopRunning();
        bool nextDesktop = NeedsDesktopUpdate && DesktopRunning();
        if (nextPs != psOpen || nextDesktop != desktopOpen) {
          psOpen = nextPs;
          desktopOpen = nextDesktop;
          if (psOpen || desktopOpen) {
            waitTicks = 0;
            Report("waiting", WaitingAppsMessage(psOpen, desktopOpen), 100);
          }
        } else if (waitTicks % 5 == 0) {
          TouchStatus();
        }
      }
      token.ThrowIfCancellationRequested();
      string installingMessage = (NeedsPluginUpdate && NeedsDesktopUpdate)
        ? "正在备份旧版并同时更新 Photoshop 插件和桌面版，请稍候…"
        : (NeedsDesktopUpdate ? "正在备份旧版并更新 Comfdex 桌面版，请稍候…" : "正在备份旧版并安装，请稍候…");
      Report("installing", installingMessage, 100);
      InstallResult result = InstallAll(extracted, token);
      TryDeletePackage(zipPath);
      TryDeleteDirectory(Path.Combine(Work, "unpacked"));
      string doneMessage;
      if (result.UpdatedPlugin && result.UpdatedDesktop)
        doneMessage = "已同时更新 Photoshop 插件和 Comfdex 桌面版至 " + Request.version + "。旧版已备份，数据与快捷方式已保留。";
      else if (result.UpdatedDesktop)
        doneMessage = "已更新 Comfdex 桌面版至 " + Request.version + "。旧版已备份，数据与快捷方式已保留。";
      else
        doneMessage = "已更新至 " + Request.version + "。旧版已备份，可以重新打开 Photoshop。";
      Report("completed", doneMessage, 100);
      return result;
    }
  }
}
