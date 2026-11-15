using System;
using System.IO;
using System.IO.Compression;
using System.Text;
using System.Threading;
using System.Threading.Tasks;

namespace ComfdexUpdate {
  internal static class UpdaterTests {
    private static int passed;
    private static void Check(bool value, string message) { if (!value) throw new Exception(message); passed++; }
    private static void Throws(Action action, string message) { bool failed = false; try { action(); } catch { failed = true; } Check(failed, message); }
    private static void Plugin(string folder, string version) {
      Directory.CreateDirectory(Path.Combine(folder, "webview"));
      File.WriteAllText(Path.Combine(folder, "manifest.json"), "{\"id\":\"dev.wenzi.comfdex\",\"version\":\"" + version + "\",\"host\":{\"app\":\"PS\"}}");
      foreach (string file in new[] { "host.js", "index.html", "webview/app.js", "webview/app.css", "LICENSE" }) File.WriteAllText(Path.Combine(folder, file), file + " " + version);
    }
    private static byte[] Zip(string folder) {
      using (var stream = new MemoryStream()) {
        using (var zip = new ZipArchive(stream, ZipArchiveMode.Create, true)) foreach (string file in Directory.GetFiles(folder, "*", SearchOption.AllDirectories)) {
          string name = "Comfdex/" + file.Substring(folder.Length + 1).Replace('\\', '/');
          using (var output = zip.CreateEntry(name).Open()) { byte[] bytes = File.ReadAllBytes(file); output.Write(bytes, 0, bytes.Length); }
        }
        return stream.ToArray();
      }
    }
    private static UpdateEngine Engine(string root, string label) {
      string target = Path.Combine(root, label, "Comfdex"), work = Path.Combine(root, label, "work");
      Plugin(target, "0.0.1"); Directory.CreateDirectory(work);
      var engine = new UpdateEngine(work, new UpdateRequest { protocol = 1, target = target, version = "0.0.2" });
      engine.PhotoshopRunning = delegate { return false; };
      engine.ValidateRequest(); return engine;
    }
    private static void Main(string[] args) {
      Console.WriteLine("Starting Windows updater checks.");
      string root = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "ComfdexUpdater-tests-" + Guid.NewGuid().ToString("N"));
      try {
        Directory.CreateDirectory(root);
        foreach (string path in new[] { "Comfdex/../escape.txt", "../Comfdex/host.js", "Comfdex/C:/bad", "Comfdex/webview/../../evil", "Comfdex/con.txt", "Comfdex/file.txt.", "Other/host.js", "Comfdex//file" }) Throws(delegate { UpdateEngine.SafeEntry(path); }, "Unsafe ZIP path accepted: " + path);
        Check(UpdateEngine.SafeEntry("Comfdex/webview/app.js") == "webview/app.js", "Valid ZIP path rejected");
        Check(!UpdateEngine.AllowedNetworkUri(new Uri("http://github.com/")), "HTTP was accepted");
        Check(!UpdateEngine.AllowedNetworkUri(new Uri("https://github.com.evil.invalid/")), "Spoofed host accepted");
        Check(!UpdateEngine.AllowedNetworkUri(new Uri("https://github.com:8443/")), "Unexpected port accepted");
        Check(UpdateEngine.AllowedNetworkUri(new Uri("https://release-assets.githubusercontent.com/asset")), "GitHub release CDN rejected");
        Throws(delegate { UpdateEngine.VerifyHash(new byte[] {1, 2}, new string('a', 64)); }, "Hash mismatch accepted");

        string source = Path.Combine(root, "source", "Comfdex"); Plugin(source, "0.0.2");
        byte[] package = Zip(source);
        var engine = Engine(root, "success");
        string extracted = engine.Extract(package);
        string backup = engine.Install(extracted, CancellationToken.None);
        Check(UpdateEngine.PluginVersion(engine.Request.target) == "0.0.2", "New version not installed");
        Check(File.ReadAllText(Path.Combine(backup, "host.js")) == "host.js 0.0.1", "Original version was not backed up");
        Check(!File.Exists(Path.Combine(backup, "manifest.json")) && File.Exists(Path.Combine(backup, "manifest.json.comfdex-backup")), "Backup must not load as a duplicate plugin");
        UpdateEngine.SameTree(UpdateEngine.TreeHashes(source), engine.Request.target); passed++;
        Throws(delegate { engine.ValidateRequest(); }, "Duplicate/downgrade update accepted");

        var rollback = Engine(root, "rollback");
        var original = UpdateEngine.TreeHashes(rollback.Request.target);
        rollback.AfterSwitch = delegate { throw new IOException("simulated verification failure"); };
        Throws(delegate { rollback.Install(source, CancellationToken.None); }, "Switch failure ignored");
        UpdateEngine.SameTree(original, rollback.Request.target); passed++;

        var cancel = Engine(root, "cancel");
        var cts = new CancellationTokenSource(); cts.Cancel();
        Throws(delegate { cancel.Install(source, cts.Token); }, "Cancellation ignored");
        Check(UpdateEngine.PluginVersion(cancel.Request.target) == "0.0.1", "Cancellation changed the installed plugin");

        var busy = Engine(root, "photoshop-open"); busy.PhotoshopRunning = delegate { return true; };
        Throws(delegate { busy.Install(source, CancellationToken.None); }, "Open Photoshop did not prevent file replacement");
        Check(UpdateEngine.PluginVersion(busy.Request.target) == "0.0.1", "Open Photoshop target changed");
        foreach (string pending in Directory.GetDirectories(Path.GetDirectoryName(busy.Request.target), ".comfdex-next-*")) Check(!File.Exists(Path.Combine(pending, "manifest.json")), "Pending package must not load as another plugin");
        foreach (string failed in Directory.GetDirectories(Path.GetDirectoryName(rollback.Request.target), ".comfdex-failed-*")) Check(!File.Exists(Path.Combine(failed, "manifest.json")), "Rolled-back package must not load as another plugin");

        var waiting = Engine(root, "wait-cancel"); var waitCts = new CancellationTokenSource();
        waiting.PhotoshopRunning = delegate { return true; };
        waiting.FetchPackage = delegate { return Task.FromResult(package); };
        waiting.OnStatus = delegate(UpdateStatus status) { if (status.phase == "waiting") waitCts.Cancel(); };
        Throws(delegate { waiting.Run(waitCts.Token).GetAwaiter().GetResult(); }, "Waiting was not cancellable");
        Check(UpdateEngine.PluginVersion(waiting.Request.target) == "0.0.1", "Waiting for Photoshop changed plugin files");

        string wrong = Path.Combine(root, "wrong", "Comfdex"); Plugin(wrong, "0.0.2");
        File.WriteAllText(Path.Combine(wrong, "manifest.json"), "{\"id\":\"other.plugin\",\"version\":\"0.0.2\",\"host\":{\"app\":\"PS\"}}");
        Throws(delegate { UpdateEngine.PluginVersion(wrong); }, "Another plugin identity accepted");
        foreach (string version in new[] { "0.0.2-beta", "1.2", "01.2.3", "1.2.3/evil" }) Throws(delegate { UpdateEngine.VersionOf(version); }, "Malformed version accepted");

        if (args.Length > 0 && args[0] == "--live") {
          var live = Engine(root, "live"); live.Request.version = "0.0.28";
          live.Run(CancellationToken.None).GetAwaiter().GetResult();
          Check(UpdateEngine.PluginVersion(live.Request.target) == "0.0.28", "Live GitHub package was not installed");
          Console.WriteLine("Verified live GitHub download, checksum, extraction, backup and replacement in an isolated test folder.");
        }
        Console.WriteLine("Windows updater checks passed: " + passed);
      } catch (Exception error) { Console.Error.WriteLine(error.GetType().FullName + ": " + error.Message); Environment.ExitCode = 1; }
      finally {
        string absolute = Path.GetFullPath(root);
        if (Path.GetDirectoryName(absolute).Equals(Path.GetFullPath(AppDomain.CurrentDomain.BaseDirectory).TrimEnd(Path.DirectorySeparatorChar), StringComparison.OrdinalIgnoreCase) && Path.GetFileName(absolute).StartsWith("ComfdexUpdater-tests-", StringComparison.Ordinal)) {
          if (Directory.Exists(absolute)) { UpdateEngine.NoReparse(absolute); Directory.Delete(absolute, true); }
        }
      }
    }
  }
}
