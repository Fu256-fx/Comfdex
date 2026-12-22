using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Management;
using System.Net;
using System.Net.NetworkInformation;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Runtime.InteropServices;
using System.Text;
using System.Web.Script.Serialization;

// Only inspect local Aki packs. The panel never supplies a command or executable.
internal static class LocalComfy
{
    internal class Package {
        public string root, status;
        public int port;
        internal string flags;
    }
    class Preferences {
        public Arguments args { get; set; }
    }
    class Arguments {
        public int? port { get; set; }
        public string extra_args { get; set; }
        public int? preview_method { get; set; }
    }

    static readonly StringComparer Paths = StringComparer.OrdinalIgnoreCase;
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    static extern uint QueryDosDevice(string name, StringBuilder target, int capacity);

    static bool LocalDrive(string path)
    {
        var device = new StringBuilder(1024);
        return QueryDosDevice(path.Substring(0, 2), device, device.Capacity) != 0 &&
            device.ToString().StartsWith(@"\Device\HarddiskVolume", StringComparison.OrdinalIgnoreCase) &&
            new DriveInfo(path.Substring(0, 3)).DriveType == DriveType.Fixed;
    }
    static readonly Regex Port = new Regex(@"(?:^|\s)--port(?:=|\s+)""?(\d{1,5})""?(?=\s|$)");
    static string Python(string root) { return Path.Combine(root, @"python\python.exe"); }
    static string MainFile(string root) { return Path.Combine(root, @"ComfyUI\main.py"); }

    static Package ReadPack(string path)
    {
        if (String.IsNullOrEmpty(path) || !Regex.IsMatch(path, @"^[a-zA-Z]:\\")) return null;
        try {
            string root = Path.GetFullPath(path).TrimEnd('\\');
            if (root.Length < 3 || !File.Exists(Path.Combine(root, @".launcher\StableDiffusionWebUILauncher.exe")) ||
                !File.Exists(Python(root)) || !File.Exists(MainFile(root))) return null;
            string file = Path.Combine(root, @".launcher\preference.json");
            var args = new JavaScriptSerializer().Deserialize<Preferences>(File.ReadAllText(file)).args;
            if (args == null) return null;
            string flags = args.extra_args ?? "";
            var port = Port.Match(flags);
            int number = port.Success ? Int32.Parse(port.Groups[1].Value) : args.port ?? 8188;
            if (number < 1024 || number > 65535) return null;
            flags = Port.Replace(flags, "");
            flags = Regex.Replace(flags, @"(?:^|\s)--auto-launch(?=\s|$)", "");
            if (args.preview_method == 0 && !flags.Contains("--preview-method")) flags += " --preview-method none";
            return new Package { root = root, port = number, flags = flags, status = "offline" };
        } catch (Exception) { return null; } // inaccessible directory or incomplete pack
    }

    static IEnumerable<string> Children(string path)
    {
        try {
            return new DirectoryInfo(path).EnumerateDirectories().Where(p =>
                (p.Attributes & FileAttributes.ReparsePoint) == 0).Take(300).Select(p => p.FullName).ToArray();
        } catch (Exception) { return new string[0]; }
    }

    static Dictionary<string,int> Running(HashSet<string> candidates)
    {
        var running = new Dictionary<string,int>(Paths);
        foreach (string name in new[] {"python", "pythonw", "StableDiffusionWebUILauncher"})
        foreach (var process in Process.GetProcessesByName(name))
        using (process) {
            try {
                var folder = Directory.GetParent(process.MainModule.FileName).Parent;
                if (folder == null || !File.Exists(MainFile(folder.FullName))) continue;
                candidates.Add(folder.FullName);
                if (name == "StableDiffusionWebUILauncher") continue;
                using (var info = new ManagementObject("Win32_Process.Handle='" + process.Id + "'")) {
                    var args = Convert.ToString(info["CommandLine"]);
                    if (!Regex.IsMatch(args, @"(?:^|[\\/\s""])main\.py(?:[\s""]|$)", RegexOptions.IgnoreCase)) continue;
                    var port = Port.Match(args);
                    running[folder.FullName] = port.Success ? Int32.Parse(port.Groups[1].Value) : 8188;
                }
            } catch (Exception) { /* process exited or access denied */ }
        }
        return running;
    }

    static Package[] Find(string hint, bool search)
    {
        var roots = new HashSet<string>(Paths);
        if (!String.IsNullOrEmpty(hint) && Regex.IsMatch(hint, @"^[a-zA-Z]:\\")) roots.Add(hint);
        var running = Running(roots);
        var found = roots.Where(LocalDrive).Select(ReadPack).Where(p => p != null).ToList();
        if (search) {
            var bases = new List<string> {
                Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), "Downloads"),
                Environment.GetFolderPath(Environment.SpecialFolder.MyDocuments)
            };
            bases.AddRange(Environment.GetLogicalDrives());
            var clock = Stopwatch.StartNew();
            var packName = new Regex(@"comfy|秋叶|秋葉|整合包|绘世|low memory|^ai|^yao|耀AI", RegexOptions.IgnoreCase);
            // A disconnected or sleeping volume must not hold up the panel.
            var searches = bases.Where(p => !String.IsNullOrEmpty(p)).Select(path => Task.Run(() => {
                var candidates = new List<string>();
                if (!LocalDrive(path)) return new Package[0];
                foreach (string dir in Children(path)) {
                    if (clock.ElapsedMilliseconds > 1800) break;
                    if (packName.IsMatch(Path.GetFileName(dir))) candidates.Add(dir);
                    if (Regex.IsMatch(Path.GetFileName(dir), @"comfy|秋叶|秋葉|整合包|绘世|^ai|^sd$|软件|工具|stable.diffusion", RegexOptions.IgnoreCase))
                        candidates.AddRange(Children(dir).Where(p => packName.IsMatch(Path.GetFileName(p))));
                }
                return candidates.TakeWhile(p => clock.ElapsedMilliseconds < 2100)
                    .Select(ReadPack).Where(p => p != null).ToArray();
            })).ToArray();
            try { Task.WaitAll(searches, 2300); } catch (AggregateException) { }
            foreach (var task in searches)
                if (task.Status == TaskStatus.RanToCompletion) found.AddRange(task.Result);
        }
        var listeners = new HashSet<int>(IPGlobalProperties.GetIPGlobalProperties().GetActiveTcpListeners().Select(e => e.Port));
        var packages = found.Where(p => search || Paths.Equals(p.root, hint)).GroupBy(p => p.root, Paths)
            .Select(g => g.First()).ToArray();
        foreach (var p in packages) {
            int actual;
            bool active = running.TryGetValue(p.root, out actual);
            if (active && actual >= 1024 && actual <= 65535) p.port = actual;
            if (!listeners.Contains(p.port)) {
                if (active) p.status = "starting";
                continue;
            }
            // A port listener alone cannot identify a ComfyUI instance.
            p.status = "occupied";
            try {
                var req = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:" + p.port + "/system_stats");
                req.Proxy = null;
                req.AllowAutoRedirect = false;
                req.Timeout = req.ReadWriteTimeout = 1000;
                using (var response = req.GetResponse())
                using (var reader = new StreamReader(response.GetResponseStream())) {
                    var buffer = new char[65536];
                    int count = reader.ReadBlock(buffer, 0, buffer.Length);
                    var stats = new JavaScriptSerializer().Deserialize<Stats>(new string(buffer, 0, count));
                    if (stats.system != null && stats.devices != null) {
                        string script = (stats.system.argv ?? new string[0]).FirstOrDefault();
                        if (Paths.Equals(script, MainFile(p.root)) ||
                            (active && (String.IsNullOrEmpty(script) || !Path.IsPathRooted(script)))) p.status = "online";
                    }
                }
            } catch (Exception) { if (active) p.status = "starting"; }
        }
        return packages;
    }
    class Stats {
        public SystemInfo system { get; set; }
        public object[] devices { get; set; }
    }
    class SystemInfo {
        public string[] argv { get; set; }
    }

    internal static object Scan(string root)
    {
        return new { packages = Find(root, true) };
    }

    internal static object Start(string root)
    {
        using (var gate = new Mutex(false, @"Local\ComfdexAkiStart")) {
            try {
                if (!gate.WaitOne(5000)) throw new InvalidOperationException("另一个窗口正在启动秋叶，请稍后重新扫描。");
            } catch (AbandonedMutexException) { }
            try {
                var pack = Find(root, false).FirstOrDefault(p => Paths.Equals(p.root, root));
                if (pack == null) throw new InvalidOperationException("整合包已移动或配置无效，请重新扫描。");
                if (pack.status == "occupied") throw new InvalidOperationException("端口 " + pack.port + " 已被其他服务占用。");
                if (pack.status == "offline") {
                    // Reuse the bundled interpreter and launcher's extra arguments, without opening a browser.
                    var start = new ProcessStartInfo(Python(root),
                        "\"" + MainFile(root) + "\" --port " + pack.port + " --disable-auto-launch " + pack.flags) {
                        WorkingDirectory = Path.Combine(root, "ComfyUI"),
                        UseShellExecute = false, CreateNoWindow = true
                    };
                    start.Environment["PYTHONUTF8"] = "1";
                    start.Environment["PYTHONIOENCODING"] = "utf-8";
                    start.Environment["PATH"] = Path.Combine(root, "python") + ";" +
                        Path.Combine(root, @"git\cmd") + ";" + Environment.GetEnvironmentVariable("PATH");
                    foreach (var item in new Dictionary<string,string> {
                        {"TMP", "temp"}, {"TEMP", "temp"}, {"TORCHINDUCTOR_CACHE_DIR", @"cache\torchinductor"},
                        {"TRITON_CACHE_DIR", @"cache\triton"}
                    }) {
                        var dir = Path.Combine(root, ".launcher", item.Value);
                        if (Directory.Exists(dir)) start.Environment[item.Key] = dir;
                    }
                    using (var process = Process.Start(start)) {
                        if (process.WaitForExit(900)) throw new InvalidOperationException("ComfyUI 启动后立即退出，请检查整合包依赖和启动参数。");
                    }
                    pack.status = "starting";
                }
                return new { packages = new[] {pack} };
            } finally { gate.ReleaseMutex(); }
        }
    }
}
