using System;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Text.RegularExpressions;
using System.Threading;

// Session-local mailbox. No listener, command strings, shell execution, or
// arbitrary executable paths. Every CLI/relay still gets its own worker.
internal static class HelperSession
{
    static readonly string Root = AppDomain.CurrentDomain.BaseDirectory;
    static readonly Regex Job = new Regex(@"\Acomfdex-(cli|network|sdppp)-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\z");
    static string Local(string name) { return Path.Combine(Root, name); }
    static bool Regular(string path) {
        return (File.GetAttributes(path) & FileAttributes.ReparsePoint) == 0;
    }
    internal static string DirectoryFor(string name) {
        if (!Job.IsMatch(name)) throw new InvalidDataException();
        var path = Path.Combine(new DirectoryInfo(Root).Parent.FullName, name);
        if (!Regular(path) || !Regular(Path.Combine(path,"request.json"))) throw new InvalidDataException();
        return path;
    }
    static void Launch(string marker, string plugin) {
        string name = Path.GetFileNameWithoutExtension(marker);
        if (!Job.IsMatch(name) || new FileInfo(marker).Length == 0) return;
        string dir = DirectoryFor(name);
        File.Delete(marker);
        var ack = Path.Combine(dir,"launched");
        if (File.Exists(ack)) return;
        try {
            if (File.Exists(Path.Combine(dir,"cancel")) || File.Exists(Path.Combine(dir,"stop"))) throw new OperationCanceledException();
            bool runtime = name.StartsWith("comfdex-sdppp-");
            var exe = Local("ComfdexCliBridge.exe");
            if (runtime) {
                exe = Path.Combine(dir,"ComfdexSdpppRuntime.exe");
                var assets = new[] { "ComfdexSdpppRuntime.exe", "Microsoft.Web.WebView2.Core.dll",
                    "Microsoft.Web.WebView2.WinForms.dll", "WebView2Loader.dll",
                    File.Exists(Path.Combine(dir,"native-window.js")) ? "native-window.js" : "runtime.js" };
                foreach (var asset in assets) {
                    var staged = Path.Combine(dir,asset);
                    if (!Regular(staged) || !File.ReadAllBytes(Path.Combine(plugin,"runtime",asset)).SequenceEqual(File.ReadAllBytes(staged)))
                        throw new InvalidDataException();
                }
            }
            using (var process = Process.Start(new ProcessStartInfo(exe, runtime ? "" : name) {
                WorkingDirectory=dir, UseShellExecute=false, CreateNoWindow=true
            })) {
                if (process == null) throw new InvalidOperationException();
                File.WriteAllText(ack,"1");
            }
        } catch { File.WriteAllText(Path.Combine(dir,"launch.failed"),"1"); }
    }
    static void WriteAtomic(string path, string text) {
        string tmp = path + ".tmp";
        File.WriteAllText(tmp, text);
        if (File.Exists(path)) File.Replace(tmp, path, null);
        else File.Move(tmp, path);
    }
    static bool LeaseActive() {
        try {
            string lease = Local("lease");
            return File.Exists(lease) &&
                DateTime.UtcNow - File.GetLastWriteTimeUtc(lease) < TimeSpan.FromSeconds(600);
        } catch (IOException) { return true; }
    }
    internal static int Listen() {
        if (!Regular(Root.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar))) return 1;
        string plugin = File.ReadAllText(Local("session.txt"));
        var tick = Stopwatch.StartNew();
        var ready = Local("ready");
        try {
            while (!File.Exists(Local("stop")) && LeaseActive()) {
                if (!File.Exists(ready) || tick.ElapsedMilliseconds > 5000) {
                    try {
                        WriteAtomic(ready, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds().ToString());
                        tick.Restart();
                    } catch (IOException) { }
                      catch (UnauthorizedAccessException) { }
                }
                foreach (string marker in Directory.GetFiles(Root,"*.start")) {
                    try { Launch(marker,plugin); }
                    catch (IOException) { }
                    catch (UnauthorizedAccessException) { }
                    catch (InvalidDataException) { }
                }
                Thread.Sleep(65);
            }
        } finally {
            try { if (File.Exists(ready)) File.Delete(ready); } catch (IOException) { } catch (UnauthorizedAccessException) { }
            try { if (File.Exists(ready + ".tmp")) File.Delete(ready + ".tmp"); } catch (IOException) { } catch (UnauthorizedAccessException) { }
        }
        return 0;
    }
}
