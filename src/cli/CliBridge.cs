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
        public Dictionary<string, string> commands { get; set; }
        public string workingDirectory { get; set; }
    }
    public class Request
    {
        public Config config { get; set; }
        public string engine { get; set; }
        public string[] args { get; set; }
        public string prompt { get; set; }
        public int timeout { get; set; }
    }

    static readonly string Root = AppDomain.CurrentDomain.BaseDirectory;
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

    // Generated arguments contain switches, model IDs and absolute file paths only.
    static string Quote(string value)
    {
        if (value.IndexOfAny(new[] { '"', '\r', '\n', '\0', '%' }) >= 0)
            throw new ArgumentException("请检查 CLI 路径或模型名。");
        return "\"" + value + "\"";
    }

    static string Run(string file, string[] args, string input, string directory, bool where)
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
        start.EnvironmentVariables["PYTHONUTF8"] = "1";
        using (var child = Process.Start(start))
        {
            var job = CreateJobObject(IntPtr.Zero, null);
            if (job != IntPtr.Zero) AssignProcessToJobObject(job, child.Handle);
            var output = child.StandardOutput.ReadToEndAsync();
            var error = child.StandardError.ReadToEndAsync();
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
                while (!child.WaitForExit(80)) Check();
                while (!Task.WaitAll(new Task[] { output, error, writer }, 80)) Check();
            }
            catch { Stop(child, job); throw; }
            finally { if (job != IntPtr.Zero) CloseHandle(job); }
            if (child.ExitCode == 0) return output.Result.Trim();
            if (where) return "";
            string detail = error.Result.Trim();
            if (detail.Length > 240) detail = detail.Substring(detail.Length - 240);
            throw new InvalidOperationException(detail.Length == 0 ? "CLI 运行失败。" : detail);
        }
    }

    static string Locate(Config config, string engine)
    {
        Check();
        string custom;
        if (!Engines.Contains(engine)) throw new ArgumentException("请选择本地 CLI。");
        if (config.commands != null && config.commands.TryGetValue(engine, out custom) && !String.IsNullOrEmpty(custom))
            return Path.IsPathRooted(custom) && Extensions.Contains(Path.GetExtension(custom).ToLowerInvariant())
                && File.Exists(custom) ? custom : "";
        var paths = Run(SystemTool("where.exe"), new[] { "$PATH:" + engine + ".*" }, "", Root, true)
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
        var config = request.config;
        if (config == null || !config.enabled) return new { code = "CLI_DISABLED", error = "本地 CLI 已关闭。" };
        Timeout = Math.Min(600000, Math.Max(1000, request.timeout));
        if (String.IsNullOrEmpty(request.engine))
            return new { engines = Engines.Select(id => new { engine = id, path = Locate(config, id) }).ToArray() };
        string file = Locate(config, request.engine);
        if (file == "") return new { code = "CLI_MISSING", error = "未找到 " + request.engine + "。" };
        string text = Run(file, request.args, request.prompt, config.workingDirectory, false);
        if (request.engine == "codex" && File.Exists(Local("answer.txt"))) {
            var answer = File.ReadAllText(Local("answer.txt"), Utf8).Trim();
            if (answer.Length > 0) text = answer;
        }
        return new { text };
    }

    static int Main()
    {
        var json = new JavaScriptSerializer { MaxJsonLength = 16 * 1024 * 1024 };
        object result;
        try { result = Execute(json.Deserialize<Request>(File.ReadAllText(Local("request.json"), Utf8))); }
        catch (OperationCanceledException) { result = new { code = "CHAT_STOPPED", error = "已停止回复。" }; }
        catch (TimeoutException) { result = new { code = "CLI_TIMEOUT", error = "CLI 响应超时。" }; }
        catch (InvalidOperationException e) { result = new { code = "CLI_EXIT", error = e.Message }; }
        catch { result = new { code = "CLI_START", error = "CLI 启动失败，请检查路径和工作目录。" }; }
        try {
            File.WriteAllText(Local("response.tmp"), json.Serialize(result), Utf8);
            File.Move(Local("response.tmp"), Local("response.json"));
            return 0;
        } catch { return 1; }
    }
}
