using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading.Tasks;
using System.Web.Script.Serialization;

internal static class CliBridge
{
    public class Config
    {
        public bool enabled { get; set; }
        public bool nativeOnly { get; set; }
        public Dictionary<string, string> commands { get; set; }
        public string workingDirectory { get; set; }
    }
    public class Request
    {
        public string action { get; set; }
        public string model { get; set; }
        public int imageCount { get; set; }
        public string packageRoot { get; set; }
        public string proxy { get; set; }
        public Config config { get; set; }
        public string engine { get; set; }
        public string[] args { get; set; }
        public string prompt { get; set; }
        public int timeout { get; set; }
    }

    static string Root = AppDomain.CurrentDomain.BaseDirectory;
    static readonly Encoding Utf8 = new UTF8Encoding(false);
    static readonly string[] Engines = { "codex", "agy", "claude" };
    static readonly string[] Extensions = { ".exe", ".cmd", ".bat", ".ps1" };
    static readonly Stopwatch Clock = Stopwatch.StartNew();
    static int Timeout;

    // A private job also covers grandchildren if taskkill is unavailable.
    [DllImport("kernel32.dll")] static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll")] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll")] static extern bool TerminateJobObject(IntPtr job, uint exitCode);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);

    static string Local(string name) { return Path.Combine(Root, name); }
    static string SystemTool(string name) { return Path.Combine(Environment.SystemDirectory, name); }
    static void Check()
    {
        if (File.Exists(Local("cancel"))) throw new OperationCanceledException();
        if (Clock.ElapsedMilliseconds >= Timeout) throw new TimeoutException();
    }

    static void Stop(Process process, IntPtr job)
    {
        try
        {
            if (job != IntPtr.Zero && TerminateJobObject(job, 1)) {
                process.WaitForExit(1000);
                if (process.HasExited) return;
            }
            if (process.HasExited) return;
            using (var killer = Process.Start(new ProcessStartInfo(SystemTool("taskkill.exe"),
                "/PID " + process.Id + " /T /F") { UseShellExecute = false, CreateNoWindow = true }))
                killer.WaitForExit(3000);
        }
        catch (System.ComponentModel.Win32Exception) { }
        finally
        {
            if (job != IntPtr.Zero) TerminateJobObject(job, 1);
            if (!process.HasExited) process.Kill();
            process.WaitForExit(1000);
        }
    }

    // Keep generated flags, overrides and file paths out of shell syntax.
    static string Quote(string value)
    {
        if (value.IndexOfAny(new[] { '"', '\r', '\n', '\0', '%' }) >= 0)
            throw new ArgumentException("请检查 CLI 路径或模型名。");
        return "\"" + value + "\"";
    }

    // A custom working directory must not reintroduce project hooks or MCP.
    static void CheckProject(string directory, string engine) {
        if (String.IsNullOrEmpty(directory)) return;
        var names = engine == "codex" ? new[] { ".codex" }
            : engine == "claude" ? new[] { ".claude", ".mcp.json" }
            : new[] { ".gemini", ".agents", ".agent", ".antigravity", ".mcp.json" };
        string home = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        for (var dir = new DirectoryInfo(directory); dir != null; dir = dir.Parent) {
            if (dir.FullName.Equals(home, StringComparison.OrdinalIgnoreCase) &&
                !dir.FullName.Equals(Path.GetFullPath(directory).TrimEnd(Path.DirectorySeparatorChar), StringComparison.OrdinalIgnoreCase)) break;
            foreach (var name in names) {
                string candidate = Path.Combine(dir.FullName, name);
                if (Directory.Exists(candidate) || File.Exists(candidate))
                    throw new ProxyException("PROXY_OVERRIDE", "工作目录包含 CLI 项目配置。请清空工作目录设置，使用独立临时目录。");
            }
        }
    }

    static string Run(string file, string[] args, string input, string directory, bool where, string proxy, string engine = null, bool catalog = false, Request acp = null)
    {
        Check();
        string command = String.Join(" ", args.Select(Quote));
        string ext = Path.GetExtension(file).ToLowerInvariant();
        if (ext == ".cmd" || ext == ".bat")
        {
            command = "/d /s /v:off /c \"" + Quote(file) + " " + command + "\"";
            file = SystemTool("cmd.exe");
        }
        else if (ext == ".ps1")
        {
            command = "-NoProfile -ExecutionPolicy Bypass -File " + Quote(Local("utf8.ps1")) + " " + Quote(file) + " " + command;
            file = SystemTool(@"WindowsPowerShell\v1.0\powershell.exe");
        }
        var start = new ProcessStartInfo(file, command) {
            WorkingDirectory = String.IsNullOrEmpty(directory) ? Root : directory,
            UseShellExecute = false, CreateNoWindow = true, RedirectStandardInput = true,
            RedirectStandardOutput = true, RedirectStandardError = true,
            StandardOutputEncoding = Utf8, StandardErrorEncoding = Utf8
        };
        start.Environment["PYTHONUTF8"] = "1";
        if (!where) {
            FixedProxy.ApplyToEnvironment(start, proxy, engine, Root, catalog);
            Check();
        }
        using (var child = Process.Start(start))
        {
            var job = CreateJobObject(IntPtr.Zero, null);
            if (job == IntPtr.Zero || !AssignProcessToJobObject(job, child.Handle)) {
                if (job != IntPtr.Zero) CloseHandle(job);
                Stop(child,IntPtr.Zero);
                throw new InvalidOperationException("无法管理 CLI 进程树，已停止运行。");
            }
            long nextProbe = Clock.ElapsedMilliseconds + 2000;
            var error = ReadErrors(child, engine);
            Action checkConnection = delegate {
                if (error.IsFaulted) error.GetAwaiter().GetResult();
                Check();
                if (!where && Clock.ElapsedMilliseconds >= nextProbe) {
                    FixedProxy.RequireReachable(proxy, 1500);
                    nextProbe = Clock.ElapsedMilliseconds + 2000;
                }
            };
            if (catalog || acp != null) {
                try {
                    if (acp != null) return AgentTransport.Acp(child, Root, acp, checkConnection);
                    return CliModels.Exchange(child, engine, checkConnection);
                }
                finally { Stop(child, job); if (job != IntPtr.Zero) CloseHandle(job); }
            }
            var output = child.StandardOutput.ReadToEndAsync();
            // Write raw UTF-8 without a BOM. Keep polling even if the CLI stops reading.
            var writer = Task.Run(delegate {
                try {
                    using (var stream = child.StandardInput.BaseStream) {
                        var bytes = Utf8.GetBytes(input);
                        stream.Write(bytes, 0, bytes.Length);
                    }
                } catch (IOException) { }
            });
            try
            {
                while (!child.WaitForExit(80)) checkConnection();
                while (!output.IsCompleted || !error.IsCompleted || !writer.IsCompleted) {
                    checkConnection();
                    System.Threading.Thread.Sleep(20);
                }
                checkConnection();
                writer.GetAwaiter().GetResult();
            }
            catch { Stop(child, job); throw; }
            finally { TerminateJobObject(job, 1); CloseHandle(job); }
            if (child.ExitCode == 0) return output.Result.Trim();
            if (where) return "";
            string detail = error.Result.Trim();
            if (detail.Length > 240) detail = detail.Substring(detail.Length - 240);
            throw new InvalidOperationException(detail.Length == 0 ? "CLI 运行失败。" : detail);
        }
    }

    internal static async Task<string> ReadErrors(Process child, string engine)
    {
        var tail = "";
        var buffer = new char[1024];
        int count;
        while ((count = await child.StandardError.ReadAsync(buffer, 0, buffer.Length)) != 0) {
            tail += new string(buffer, 0, count);
            if (engine == "agy" && (tail.IndexOf("Authentication required", StringComparison.OrdinalIgnoreCase) >= 0 ||
                tail.IndexOf("accounts.google.com/o/oauth", StringComparison.OrdinalIgnoreCase) >= 0))
                throw new ProxyException("PROXY_BROWSER", "AGY 需要重新授权，已停止登录流程。");
            if (tail.Length > 2048) tail = tail.Substring(tail.Length - 2048);
        }
        return tail;
    }

    static string Locate(Config config, string engine)
    {
        Check();
        string custom;
        if (!Engines.Contains(engine)) throw new ArgumentException("请选择本地 CLI。");
        if (config.commands != null && config.commands.TryGetValue(engine, out custom) && !String.IsNullOrEmpty(custom))
            return Path.IsPathRooted(custom) && Extensions.Contains(Path.GetExtension(custom).ToLowerInvariant())
                && File.Exists(custom) ? custom : "";
        string managed = CliInstaller.ManagedPath(engine);
        if (File.Exists(managed)) return managed;
        bool arm = Environment.GetEnvironmentVariable("PROCESSOR_ARCHITECTURE") == "ARM64";
        string native = engine == "agy" ? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), @"agy\bin\agy.exe")
            : engine == "codex" ? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData),
                @"npm\node_modules\@openai\codex\node_modules\@openai\codex-win32-" + (arm ? "arm64" : "x64"),
                "vendor", (arm ? "aarch64" : "x86_64") + @"-pc-windows-msvc\bin\codex.exe")
            : Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), @".local\bin\claude.exe");
        if (File.Exists(native)) return native;
        var paths = Run(SystemTool("where.exe"), new[] { "$PATH:" + engine + ".*" }, "", Root, true, null)
            .Split(new[] { '\r', '\n' }, StringSplitOptions.RemoveEmptyEntries);
        var dirs = (Environment.GetEnvironmentVariable("PATH") ?? "").Split(';')
            .Select(p => p.Trim('"')).Where(p => p.Length >= 3 && p[1] == ':' && p[2] == '\\');
        foreach (string ext in Extensions)
        {
            var name = engine + ext;
            foreach (var path in paths.Where(p => String.Equals(Path.GetFileName(p), name, StringComparison.OrdinalIgnoreCase))
                .Concat(dirs.Select(dir => Path.Combine(dir, name))))
            {
                Check();
                if (File.Exists(path)) return path;
            }
        }
        return "";
    }

    static object Execute(Request request)
    {
        System.Net.ServicePointManager.SecurityProtocol = System.Net.SecurityProtocolType.Tls12;
        if (request.action == "comfyScan") return LocalComfy.Scan(request.packageRoot);
        if (request.action == "comfyStart") return LocalComfy.Start(request.packageRoot);
        if (request.action == "relay") { ProxyRelay.Listen(request.proxy, Root); return new { ok = true }; }
        var config = request.config;
        if (request.action == "login") throw new ProxyException("PROXY_BROWSER", "已禁止启动外部登录。");
        if (request.action == "install") {
            Timeout = 600000;
            if (!Engines.Contains(request.engine)) throw new ArgumentException();
            return CliInstaller.Execute(request.engine, request.action, request.proxy, Check);
        }
        if (config == null || !config.enabled) return new { code = "CLI_DISABLED", error = "本地 CLI 已关闭。" };
        // Match CLI_WORK_TIMEOUT. Ordinary chat and discovery retain the 10 minute cap.
        Timeout = Math.Min(request.action == "work" ? 55 * 60 * 1000 : 600000, Math.Max(1000, request.timeout));
        if (String.IsNullOrEmpty(request.engine))
            return new { engines = Engines.Select(id => new { engine = id, path = Locate(config, id) }).ToArray() };
        FixedProxy.RequireReachable(request.proxy);
        string file = Locate(config, request.engine);
        if (file == "") return new { code = "CLI_MISSING", error = "未找到 " + request.engine + "。" };
        if (!file.EndsWith(".exe", StringComparison.OrdinalIgnoreCase) &&
            (config.nativeOnly || System.Text.RegularExpressions.Regex.IsMatch(File.ReadAllText(file), @"(?i)(?:all|https?|grpc|no)_proxy|node_use_env_proxy|openai_base_url|anthropic_base_url|agy_llm_gateway")))
            throw new ProxyException("PROXY_OVERRIDE", "独立代理已锁定，请选择 CLI 的 exe 文件。");
        if (request.action == "models") {
            var catalog = Run(file, CliModels.Args(request.engine), "", Root, false, request.proxy, request.engine, true);
            return new { models = CliModels.Parse(request.engine, catalog) };
        }
        bool work = request.action == "work";
        if (!work) CheckProject(config.workingDirectory, request.engine);
        string text;
        if (work) File.WriteAllText(Local("work.active"),"1");
        try {
            text = Run(file, request.args, request.prompt, work ? Local("workspace") : config.workingDirectory,
                false, request.proxy, request.engine, false, work && request.engine == "agy" ? request : null);
        } finally {
            if (work && File.Exists(Local("work.active"))) File.Delete(Local("work.active"));
        }
        if (request.engine == "codex" && File.Exists(Local("answer.txt"))) {
            var answer = File.ReadAllText(Local("answer.txt"), Utf8).Trim();
            if (answer.Length > 0) text = answer;
        }
        return new { text };
    }

    static int Main(string[] args)
    {
        try {
            if (args.Length == 1 && args[0] == "--mcp") return AgentTransport.Serve(Root);
            if (args.Length == 0 && File.Exists(Local("session.txt"))) return HelperSession.Listen();
            if (args.Length == 1) Root = HelperSession.DirectoryFor(args[0]);
            else if (args.Length != 0) return 1;
        } catch { return 1; }
        var json = new JavaScriptSerializer { MaxJsonLength = 128 * 1024 * 1024 };
        object result;
        try { result = Execute(json.Deserialize<Request>(File.ReadAllText(Local("request.json"), Utf8))); }
        catch (OperationCanceledException) { result = new { code = "CHAT_STOPPED", error = "已停止回复。" }; }
        catch (TimeoutException) { result = new { code = "CLI_TIMEOUT", error = "CLI 响应超时。" }; }
        catch (ProxyException e) { result = new { code = e.Code, error = e.Message }; }
        catch (InvalidOperationException e) { result = new { code = "CLI_EXIT", error = e.Message }; }
        catch { result = new { code = "CLI_START", error = "CLI 启动失败，请检查路径和工作目录。" }; }
        try {
            File.WriteAllText(Local("response.tmp"), json.Serialize(result), Utf8);
            File.Move(Local("response.tmp"), Local("response.json"));
            return 0;
        } catch { return 1; }
    }
}
