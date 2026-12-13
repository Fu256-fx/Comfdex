using System;
using System.Collections.Generic;
using System.IO;
using System.IO.Compression;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;

namespace ComfdexUpdate {
  internal static class UpdaterTests {
    private static int passed;
    private static void Check(bool value, string message) { if (!value) throw new Exception(message); passed++; }
    private static void Throws(Action action, string message) { bool failed = false; try { action(); } catch { failed = true; } Check(failed, message); }

    private static void Plugin(string folder, string version) {
      Directory.CreateDirectory(Path.Combine(folder, "webview"));
      Directory.CreateDirectory(Path.Combine(folder, "updater"));
      File.WriteAllText(Path.Combine(folder, "manifest.json"), "{\"id\":\"dev.wenzi.comfdex\",\"version\":\"" + version + "\",\"host\":{\"app\":\"PS\"}}");
      foreach (string file in new[] { "host.js", "index.html", "webview/app.js", "webview/app.css", "LICENSE", "updater/ComfdexUpdater.exe", "updater/ComfdexUpdater.exe.config" })
        File.WriteAllText(Path.Combine(folder, file.Replace('/', Path.DirectorySeparatorChar)), file + " " + version);
    }

    private static void Desktop(string folder, string version, bool withManifest) {
      Directory.CreateDirectory(Path.Combine(folder, "resources", "native"));
      Directory.CreateDirectory(Path.Combine(folder, "resources", "updater"));
      File.WriteAllText(Path.Combine(folder, "Comfdex Desktop.exe"), "desktop-exe " + version);
      File.WriteAllText(Path.Combine(folder, "resources", "app.asar"), "asar " + version);
      File.WriteAllText(Path.Combine(folder, "resources", "native", "ComfdexPhotoshopBridge.exe"), "bridge " + version);
      File.WriteAllText(Path.Combine(folder, "resources", "native", "photoshop.jsx"), "jsx " + version);
      File.WriteAllText(Path.Combine(folder, "resources", "updater", "ComfdexUpdater.exe"), "updater " + version);
      File.WriteAllText(Path.Combine(folder, "resources", "updater", "ComfdexUpdater.exe.config"), "<configuration/>");
      if (withManifest) {
        File.WriteAllText(
          Path.Combine(folder, "resources", "comfdex-desktop.json"),
          "{\"appId\":\"dev.wenzi.comfdex.desktop\",\"version\":\"" + version + "\",\"executable\":\"Comfdex Desktop.exe\"}");
      }
    }

    private static byte[] ZipPlugin(string folder) {
      using (var stream = new MemoryStream()) {
        using (var zip = new ZipArchive(stream, ZipArchiveMode.Create, true)) foreach (string file in Directory.GetFiles(folder, "*", SearchOption.AllDirectories)) {
          string name = "Comfdex/" + file.Substring(folder.Length + 1).Replace('\\', '/');
          using (var output = zip.CreateEntry(name).Open()) { byte[] bytes = File.ReadAllBytes(file); output.Write(bytes, 0, bytes.Length); }
        }
        return stream.ToArray();
      }
    }

    private static string WriteBundleZip(string zipPath, string version, string pluginFolder, string desktopFolder) {
      using (var stream = new FileStream(zipPath, FileMode.Create, FileAccess.Write, FileShare.None))
      using (var zip = new ZipArchive(stream, ZipArchiveMode.Create, false)) {
        string manifest = "{\"schemaVersion\":1,\"version\":\"" + version + "\",\"pluginId\":\"dev.wenzi.comfdex\",\"desktopAppId\":\"dev.wenzi.comfdex.desktop\",\"desktopExecutable\":\"Comfdex Desktop.exe\"}";
        using (var output = zip.CreateEntry("update-manifest.json").Open()) {
          byte[] bytes = Encoding.UTF8.GetBytes(manifest);
          output.Write(bytes, 0, bytes.Length);
        }
        foreach (string file in Directory.GetFiles(pluginFolder, "*", SearchOption.AllDirectories)) {
          string name = "plugin/Comfdex/" + file.Substring(pluginFolder.Length + 1).Replace('\\', '/');
          using (var output = zip.CreateEntry(name).Open()) { byte[] bytes = File.ReadAllBytes(file); output.Write(bytes, 0, bytes.Length); }
        }
        foreach (string file in Directory.GetFiles(desktopFolder, "*", SearchOption.AllDirectories)) {
          string name = "desktop/" + file.Substring(desktopFolder.Length + 1).Replace('\\', '/');
          using (var output = zip.CreateEntry(name).Open()) { byte[] bytes = File.ReadAllBytes(file); output.Write(bytes, 0, bytes.Length); }
        }
      }
      return zipPath;
    }

    private static UpdateEngine PluginOnlyEngine(string root, string label) {
      string target = Path.Combine(root, label, "Comfdex"), work = Path.Combine(root, label, "work");
      Plugin(target, "0.0.1"); Directory.CreateDirectory(work);
      var engine = new UpdateEngine(work, new UpdateRequest { protocol = 1, target = target, version = "0.0.2" });
      engine.EnableAutoDiscovery = false;
      engine.RegistryPath = Path.Combine(root, label, "registry.json");
      engine.ShortcutSearchRoots = new List<string>();
      engine.PhotoshopRunning = delegate { return false; };
      engine.DesktopRunning = delegate { return false; };
      engine.ValidateRequest();
      return engine;
    }

    private static byte[] JsonBytes(object data) {
      return Encoding.UTF8.GetBytes(new JavaScriptSerializer().Serialize(data));
    }

    private static void Official(UpdateEngine engine, byte[] zip, bool bundle = true, string digest = null) {
      string tag = "v" + engine.Request.version;
      string name = "Comfdex-" + engine.Request.version + (bundle ? "-Windows-Update.zip" : "-PLUGINS.zip");
      string url = "https://github.com/" + ProductInfo.Repository + "/releases/download/" + tag + "/" + name;
      engine.Request.updateSource = "github";
      engine.TestResponse = delegate(Uri uri) {
        if (uri.AbsoluteUri == "https://api.github.com/repos/" + ProductInfo.Repository + "/releases/tags/" + tag)
          return JsonBytes(new {
            tag_name = tag, draft = false, prerelease = false,
            assets = new[] { new { name, state = "uploaded", size = zip.Length, browser_download_url = url,
                                  digest = digest ?? "sha256:" + UpdateEngine.Hash(zip) } }
          });
        if (uri.AbsoluteUri == url) return zip;
        throw new IOException("Unexpected URL " + uri);
      };
    }

    private static void MirrorChecks(string root, byte[] zip) {
      const string name = "Comfdex-0.0.2-PLUGINS.zip";
      const string cnb = "https://cnb.cool/team/repo/-/releases/download";
      const string custom = "https://mirror.example/releases";
      foreach (string reason in new[] { "success", "tag", "timeout", "checksum", "wrong-file", "invalid", "github" }) {
        var engine = PluginOnlyEngine(root, "mirror-" + reason);
        Official(engine, zip, false);
        var official = engine.TestResponse;
        engine.Request.protocol = 2;
        engine.Request.updateSource = reason == "github" ? "github" : reason == "success" ? "auto" : "mirror";
        engine.Request.cnbRepository = "team/repo";
        string mirror = reason == "success" ? cnb : custom;
        if (mirror == custom) engine.Request.mirrorBaseUrl = custom + "/";
        var urls = new List<string>();
        engine.TestResponse = delegate(Uri uri) {
          string url = uri.AbsoluteUri;
          urls.Add(url);
          if (!url.StartsWith(mirror + "/")) return official(uri);
          if (reason == "timeout") throw new IOException("timeout");
          if (reason == "tag" && url == mirror + "/latest.json") return JsonBytes(new { version = "0.0.3" });
          if (url == mirror + "/latest.json" || url == mirror + "/v0.0.2/latest.json")
            return JsonBytes(new { version = "0.0.2", assets = new[] { name } });
          if (url == mirror + "/v0.0.2/" + name + ".sha256")
            return Encoding.UTF8.GetBytes((reason == "invalid" ? "bad" : UpdateEngine.Hash(zip)) +
              "  " + (reason == "wrong-file" ? "different.zip" : name) + "\n");
          if (url == mirror + "/v0.0.2/" + name) return reason == "checksum" ? new byte[] { 1,2,3 } : zip;
          throw new IOException("Unexpected mirror URL " + url);
        };
        engine.Run(CancellationToken.None).GetAwaiter().GetResult();
        Check((urls[0] == mirror + "/latest.json") == (reason != "github"), "Wrong primary " + reason);
        Check(urls.Exists(u => u.StartsWith("https://api.github.com/")) == (reason != "success" && reason != "tag"),
          "Unexpected official fallback " + reason);
        Check(Directory.GetFiles(engine.Work, "*.zip").Length == 0 && !Directory.Exists(Path.Combine(engine.Work, "unpacked")),
          "Staging leaked " + reason);
        Check(File.Exists(Path.Combine(engine.Work, "backup.txt")) && File.ReadAllText(Path.Combine(engine.Work, "status.json")).Contains("completed"),
          "Lost terminal record " + reason);
      }
      var bad = PluginOnlyEngine(root, "bad-digest");
      foreach (string url in new[] { "http://mirror.example", "https://u:p@mirror.example", "https://x/?y=1", "https://x/#fragment" }) {
        bad.Request.mirrorBaseUrl = url;
        Throws(delegate { bad.MirrorBase(); }, "Invalid mirror accepted");
      }
      Check(!UpdateEngine.AllowedDownload(new Uri("https://mirror.example.evil/"), new Uri(custom)), "Mirror redirect escaped origin");
      Check(!UpdateEngine.AllowedDownload(new Uri("http://mirror.example/"), new Uri(custom)), "Mirror redirect downgraded HTTPS");
      foreach (string digest in new[] { "", "sha256:1234", "sha256:" + new string('a', 64) }) {
        Official(bad, zip, false, digest);
        Throws(delegate { bad.Run(CancellationToken.None).GetAwaiter().GetResult(); }, "Unverified package installed");
        Check(!Directory.Exists(Path.Combine(bad.Work, "unpacked")) && UpdateEngine.PluginVersion(bad.PluginTarget) == "0.0.1",
          "Unverified bytes reached extraction");
      }
      Official(bad, zip, false);
      bad.OnStatus = delegate(UpdateStatus status) {
        if (status.phase == "verifying") File.WriteAllBytes(Path.Combine(bad.Work, "package.zip"), new byte[zip.Length]);
      };
      Throws(delegate { bad.Run(CancellationToken.None).GetAwaiter().GetResult(); }, "Modified disk contents accepted");
      Check(!Directory.Exists(Path.Combine(bad.Work, "unpacked")), "Modified disk contents reached extraction");

      var cancelled = PluginOnlyEngine(root, "mirror-cancel");
      cancelled.Request.mirrorBaseUrl = custom;
      var stop = new CancellationTokenSource();
      int attempts = 0;
      cancelled.TestResponse = delegate { attempts++; stop.Cancel(); throw new IOException("cancelled"); };
      Throws(delegate { cancelled.Run(stop.Token).GetAwaiter().GetResult(); }, "Cancelled mirror update succeeded");
      Check(attempts == 1, "Cancellation triggered fallback");

      // Built-in China GitHub proxy pool: first proxy tampered (bad SHA256), second proxy succeeds,
      // package-proxy-*.zip is cleaned up after install, and direct GitHub is not needed.
      string proxyTag = "v0.0.2", proxyAssetName = "Comfdex-0.0.2-PLUGINS.zip", proxyHash = UpdateEngine.Hash(zip);
      string officialApi = "https://api.github.com/repos/" + ProductInfo.Repository + "/releases/tags/" + proxyTag;
      string officialZip = "https://github.com/" + ProductInfo.Repository + "/releases/download/" + proxyTag + "/" + proxyAssetName;
      byte[] releaseJson = Encoding.UTF8.GetBytes(new JavaScriptSerializer().Serialize(new Dictionary<string, object> {
        { "tag_name", proxyTag }, { "draft", false }, { "prerelease", false },
        { "assets", new object[] { new Dictionary<string, object> {
          { "name", proxyAssetName }, { "state", "uploaded" }, { "size", zip.Length },
          { "browser_download_url", officialZip }, { "digest", "sha256:" + proxyHash },
        } } },
      }));
      var proxyEngine = PluginOnlyEngine(root, "proxy-failover");
      proxyEngine.Request.updateSource = "auto";
      proxyEngine.GithubProxiesOverride = new[] { "https://p1.example", "https://p2.example" };
      var proxyHits = new List<string>();
      proxyEngine.TestResponse = delegate(Uri uri) {
        proxyHits.Add(uri.AbsoluteUri);
        if (uri.AbsoluteUri == "https://p1.example/" + officialApi) return releaseJson;
        if (uri.AbsoluteUri == "https://p1.example/" + officialZip) return new byte[zip.Length]; // tampered!
        if (uri.AbsoluteUri == "https://p2.example/" + officialZip) return zip;
        throw new IOException("unexpected " + uri);
      };
      proxyEngine.Run(CancellationToken.None).GetAwaiter().GetResult();
      Check(UpdateEngine.PluginVersion(proxyEngine.PluginTarget) == "0.0.2", "Proxy failover did not install");
      Check(proxyHits.Contains("https://p1.example/" + officialZip) && proxyHits.Contains("https://p2.example/" + officialZip), "Proxy pool did not fail over after hash mismatch");
      Check(!proxyHits.Exists(u => u.StartsWith("https://github.com/")), "Official GitHub hit when second proxy succeeded");
      Check(!File.Exists(Path.Combine(proxyEngine.Work, "package-proxy-0.zip")) && !File.Exists(Path.Combine(proxyEngine.Work, "package-proxy-1.zip")), "Proxy packages were not deleted");

      // If all proxies fail, seamlessly fall back to GitHub official.
      var proxyFallback = PluginOnlyEngine(root, "proxy-fallback-github");
      proxyFallback.Request.updateSource = "auto";
      proxyFallback.GithubProxiesOverride = new[] { "https://dead1.example", "https://dead2.example" };
      var fbHits = new List<string>();
      proxyFallback.TestResponse = delegate(Uri uri) {
        fbHits.Add(uri.AbsoluteUri);
        if (uri.Host == "dead1.example" || uri.Host == "dead2.example") throw new IOException("proxy down");
        if (uri.AbsoluteUri == officialApi) return releaseJson;
        if (uri.AbsoluteUri == officialZip) return zip;
        throw new IOException("unexpected " + uri);
      };
      proxyFallback.Run(CancellationToken.None).GetAwaiter().GetResult();
      Check(UpdateEngine.PluginVersion(proxyFallback.PluginTarget) == "0.0.2", "GitHub fallback after dead proxies failed");
      Check(fbHits.Contains(officialZip), "Official GitHub was not used after all proxies failed");
    }

    [STAThread]
    private static void Main(string[] args) {
      Console.WriteLine("Starting Windows unified updater checks.");
      string root = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "ComfdexUpdater-tests-" + Guid.NewGuid().ToString("N"));
      try {
        Directory.CreateDirectory(root);

        // 1. ZIP path & network security checks (legacy plugin + unified bundle).
        foreach (string path in new[] { "Comfdex/../escape.txt", "../Comfdex/host.js", "Comfdex/C:/bad", "Comfdex/webview/../../evil", "Comfdex/con.txt", "Comfdex/file.txt.", "Other/host.js", "Comfdex//file" })
          Throws(delegate { UpdateEngine.SafeEntry(path); }, "Unsafe plugin ZIP path accepted: " + path);
        Check(UpdateEngine.SafeEntry("Comfdex/webview/app.js") == "webview/app.js", "Valid plugin ZIP path rejected");

        foreach (string path in new[] { "desktop/../escape.exe", "plugin/Other/host.js", "plugin/Comfdex/../../evil.js", "desktop/C:/bad", "desktop/nul.txt", "other/file.txt", "/update-manifest.json" })
          Throws(delegate { UpdateEngine.SafeBundleEntry(path); }, "Unsafe bundle ZIP path accepted: " + path);
        Check(UpdateEngine.SafeBundleEntry("update-manifest.json") == "update-manifest.json", "Valid bundle manifest rejected");
        Check(UpdateEngine.SafeBundleEntry("plugin/Comfdex/host.js") == "plugin/Comfdex/host.js", "Valid bundle plugin entry rejected");
        Check(UpdateEngine.SafeBundleEntry("desktop/resources/app.asar") == "desktop/resources/app.asar", "Valid bundle desktop entry rejected");

        Check(!UpdateEngine.AllowedNetworkUri(new Uri("http://github.com/")), "HTTP was accepted");
        Check(!UpdateEngine.AllowedNetworkUri(new Uri("https://github.com.evil.invalid/")), "Spoofed host accepted");
        Check(!UpdateEngine.AllowedNetworkUri(new Uri("https://github.com:8443/")), "Unexpected port accepted");
        Check(UpdateEngine.AllowedNetworkUri(new Uri("https://release-assets.githubusercontent.com/asset")), "GitHub release CDN rejected");
        Throws(delegate { UpdateEngine.VerifyHash(new byte[] {1, 2}, new string('a', 64)); }, "Hash mismatch accepted");

        // 2. Existing plugin-only tests (backwards compatibility).
        string pluginSrc002 = Path.Combine(root, "source002", "Comfdex"); Plugin(pluginSrc002, "0.0.2");
        string desktopSrc002 = Path.Combine(root, "source002", "desktop"); Desktop(desktopSrc002, "0.0.2", true);
        byte[] legacyPkg = ZipPlugin(pluginSrc002);
        MirrorChecks(root, legacyPkg);
        string bundle002 = WriteBundleZip(Path.Combine(root, "Comfdex-0.0.2-Windows-Update.zip"), "0.0.2", pluginSrc002, desktopSrc002);

        var engine = PluginOnlyEngine(root, "success");
        string extracted = engine.Extract(legacyPkg);
        string backup = engine.Install(extracted, CancellationToken.None);
        Check(UpdateEngine.PluginVersion(engine.PluginTarget) == "0.0.2", "New plugin version not installed");
        Check(File.ReadAllText(Path.Combine(backup, "host.js")) == "host.js 0.0.1", "Original plugin version was not backed up");
        Check(!File.Exists(Path.Combine(backup, "manifest.json")) && File.Exists(Path.Combine(backup, "manifest.json.comfdex-backup")), "Backup must not load as a duplicate plugin");
        UpdateEngine.SameTree(UpdateEngine.TreeHashes(pluginSrc002), engine.PluginTarget); passed++;
        Throws(delegate { engine.ValidateRequest(); }, "Duplicate/downgrade update accepted");

        var rollback = PluginOnlyEngine(root, "rollback");
        var original = UpdateEngine.TreeHashes(rollback.PluginTarget);
        rollback.AfterSwitch = delegate { throw new IOException("simulated verification failure"); };
        Throws(delegate { rollback.Install(pluginSrc002, CancellationToken.None); }, "Switch failure ignored");
        UpdateEngine.SameTree(original, rollback.PluginTarget); passed++;

        var cancel = PluginOnlyEngine(root, "cancel");
        var cts = new CancellationTokenSource(); cts.Cancel();
        Throws(delegate { cancel.Install(pluginSrc002, cts.Token); }, "Cancellation ignored");
        Check(UpdateEngine.PluginVersion(cancel.PluginTarget) == "0.0.1", "Cancellation changed the installed plugin");

        var busy = PluginOnlyEngine(root, "photoshop-open"); busy.PhotoshopRunning = delegate { return true; };
        Throws(delegate { busy.Install(pluginSrc002, CancellationToken.None); }, "Open Photoshop did not prevent file replacement");
        Check(UpdateEngine.PluginVersion(busy.PluginTarget) == "0.0.1", "Open Photoshop target changed");
        foreach (string pending in Directory.GetDirectories(Path.GetDirectoryName(busy.PluginTarget), ".comfdex-next-*"))
          Check(!File.Exists(Path.Combine(pending, "manifest.json")), "Pending package must not load as another plugin");
        foreach (string failed in Directory.GetDirectories(Path.GetDirectoryName(rollback.PluginTarget), ".comfdex-failed-*"))
          Check(!File.Exists(Path.Combine(failed, "manifest.json")), "Rolled-back package must not load as another plugin");

        var waiting = PluginOnlyEngine(root, "wait-cancel"); var waitCts = new CancellationTokenSource();
        waiting.PhotoshopRunning = delegate { return true; };
        Official(waiting, legacyPkg, false);
        waiting.OnStatus = delegate(UpdateStatus status) { if (status.phase == "waiting") waitCts.Cancel(); };
        Throws(delegate { waiting.Run(waitCts.Token).GetAwaiter().GetResult(); }, "Waiting was not cancellable");
        Check(UpdateEngine.PluginVersion(waiting.PluginTarget) == "0.0.1", "Waiting for Photoshop changed plugin files");

        // 3. Dual-target in-place update from plugin initiator (auto-discovering desktop via registry) + credential preservation.
        string dualRoot = Path.Combine(root, "dual-inplace");
        string dualPlugin = Path.Combine(dualRoot, "Plugins", "dev.wenzi.comfdex");
        string dualDesktop = Path.Combine(dualRoot, "DesktopApp", "win-unpacked");
        string dualUserData = Path.Combine(dualRoot, "DesktopApp", "桌面版数据");
        string dualWork = Path.Combine(dualRoot, "work");
        string dualRegistry = Path.Combine(dualRoot, "installations.json");
        Plugin(dualPlugin, "0.0.1");
        Desktop(dualDesktop, "0.0.1", true);
        Directory.CreateDirectory(Path.Combine(dualUserData, "credentials"));
        File.WriteAllText(Path.Combine(dualUserData, "credentials", "api-key"), "encrypted-secret");
        File.WriteAllText(Path.Combine(dualUserData, "comfdex-window.json"), "{\"alwaysOnTop\":true}");
        Directory.CreateDirectory(dualWork);
        File.WriteAllText(dualRegistry, "{\"schemaVersion\":1,\"desktopTarget\":\"" + dualDesktop.Replace("\\", "\\\\") + "\",\"desktopUserDataDir\":\"" + dualUserData.Replace("\\", "\\\\") + "\"}");

        var dualEngine = new UpdateEngine(dualWork, new UpdateRequest { protocol = 2, initiator = "plugin", target = dualPlugin, pluginTarget = dualPlugin, version = "0.0.2", preferBundle = true });
        dualEngine.EnableAutoDiscovery = false;
        dualEngine.RegistryPath = dualRegistry;
        dualEngine.ShortcutSearchRoots = new List<string>();
        dualEngine.PhotoshopRunning = delegate { return false; };
        dualEngine.DesktopRunning = delegate { return false; };
        Official(dualEngine, File.ReadAllBytes(bundle002));
        foreach (string target in new[] { dualPlugin, dualDesktop }) {
          string backups = Path.Combine(Path.GetDirectoryName(target), "Comfdex更新备份");
          Directory.CreateDirectory(Path.Combine(backups, "0.0.0_20260101_120000_abcdef12"));
          Directory.CreateDirectory(Path.Combine(backups, "desktop_0.0.0_20260102_120000_abcdef12"));
          Directory.CreateDirectory(Path.Combine(backups, "personal"));
        }
        InstallResult dualRes = dualEngine.Run(CancellationToken.None).GetAwaiter().GetResult();
        foreach (string current in new[] { dualRes.PluginBackup, dualRes.DesktopBackup }) {
          string backups = Path.GetDirectoryName(current);
          Check(Directory.Exists(current) && Directory.GetDirectories(backups).Length == 2 &&
            Directory.Exists(Path.Combine(backups, "personal")), "Did not keep exactly one managed backup");
        }
        Check(dualRes.UpdatedPlugin && dualRes.UpdatedDesktop, "Dual update did not update both ends");
        Check(UpdateEngine.PluginVersion(dualPlugin) == "0.0.2", "Dual update plugin version mismatch");
        Check(UpdateEngine.DesktopVersion(dualDesktop, true) == "0.0.2", "Dual update desktop version mismatch");
        UpdateEngine.SameTree(UpdateEngine.TreeHashes(pluginSrc002), dualPlugin); passed++;
        UpdateEngine.SameTree(UpdateEngine.TreeHashes(desktopSrc002), dualDesktop); passed++;
        Check(File.ReadAllText(Path.Combine(dualUserData, "credentials", "api-key")) == "encrypted-secret", "Desktop credentials were not preserved");
        Check(File.ReadAllText(Path.Combine(dualUserData, "comfdex-window.json")) == "{\"alwaysOnTop\":true}", "Desktop window settings were not preserved");

        // 4. Dual-target VERSIONED desktop layout (D:\...\版本\1.0.10\win-unpacked + shortcut with --user-data-dir) + plugin 1.0.9 -> 1.0.11!
        string verSrcPlugin = Path.Combine(root, "source1011", "Comfdex"); Plugin(verSrcPlugin, "1.0.11");
        string verSrcDesktop = Path.Combine(root, "source1011", "desktop"); Desktop(verSrcDesktop, "1.0.11", true);
        string bundle1011 = WriteBundleZip(Path.Combine(root, "Comfdex-1.0.11-Windows-Update.zip"), "1.0.11", verSrcPlugin, verSrcDesktop);

        string vRoot = Path.Combine(root, "dual-versioned");
        string vPlugin = Path.Combine(vRoot, "UXP", "dev.wenzi.comfdex");
        string vDesktopBase = Path.Combine(vRoot, "Comfdex桌面版");
        string vDesktopOld = Path.Combine(vDesktopBase, "版本", "1.0.10", "win-unpacked");
        string vDesktopNew = Path.Combine(vDesktopBase, "版本", "1.0.11", "win-unpacked");
        string vUserData = Path.Combine(vDesktopBase, "桌面版数据");
        string vShortcut = Path.Combine(vDesktopBase, "打开 Comfdex 桌面版.lnk");
        string vWork = Path.Combine(vRoot, "work");
        string vReg = Path.Combine(vRoot, "installations.json");
        Plugin(vPlugin, "1.0.9");
        // Deliberately omit comfdex-desktop.json to test real legacy 1.0.10 upgrade!
        Desktop(vDesktopOld, "1.0.10", false);
        Directory.CreateDirectory(Path.Combine(vUserData, "credentials"));
        File.WriteAllText(Path.Combine(vUserData, "credentials", "grsai"), "protected-bytes");
        File.WriteAllText(Path.Combine(vUserData, "comfdex-state-v1.json"), "{\"theme\":\"claude\"}");
        string expectedArgs = "--user-data-dir=\"" + vUserData + "\"";
        ShortcutHelper.Write(vShortcut, Path.Combine(vDesktopOld, "Comfdex Desktop.exe"), vDesktopOld, expectedArgs, ",0");
        Directory.CreateDirectory(vWork);
        File.WriteAllText(vReg, "{\"schemaVersion\":1,\"pluginTarget\":\"" + vPlugin.Replace("\\", "\\\\") + "\"}");

        var vEngine = new UpdateEngine(vWork, new UpdateRequest {
          protocol = 2,
          initiator = "desktop",
          desktopTarget = vDesktopOld,
          desktopUserDataDir = vUserData,
          version = "1.0.11",
          preferBundle = true,
        });
        vEngine.EnableAutoDiscovery = false;
        vEngine.RegistryPath = vReg;
        vEngine.ShortcutSearchRoots = new List<string> { vDesktopBase };
        vEngine.PhotoshopRunning = delegate { return false; };
        vEngine.DesktopRunning = delegate { return false; };
        Official(vEngine, File.ReadAllBytes(bundle1011));
        string versions = Path.Combine(vDesktopBase, "版本");
        foreach (string ver in new[] { "1.0.8", "1.0.9", "1.0.12" })
          Desktop(Path.Combine(versions, ver, "win-unpacked"), ver, true);
        Directory.CreateDirectory(Path.Combine(versions, "1.0.7"));
        Directory.CreateDirectory(Path.Combine(versions, "1.0.7-beta"));
        string oldBackups = Path.Combine(versions, "Comfdex更新备份");
        Directory.CreateDirectory(Path.Combine(oldBackups, "desktop_1.0.9_20260101_120000_abcdef12"));
        string lastBackup = Path.Combine(oldBackups, "desktop_1.0.8_20260102_120000_abcdef12");
        Directory.CreateDirectory(lastBackup);
        InstallResult vRes = vEngine.Run(CancellationToken.None).GetAwaiter().GetResult();
        Check(Directory.Exists(lastBackup) && Directory.GetDirectories(oldBackups).Length == 1, "Version layout backup pruning failed");
        Check(!Directory.Exists(Path.Combine(versions, "1.0.8")) && !Directory.Exists(Path.Combine(versions, "1.0.9")),
          "Older releases survived semantic version pruning");
        foreach (string keep in new[] { "1.0.7", "1.0.7-beta", "1.0.12" })
          Check(Directory.Exists(Path.Combine(versions, keep)), "Deleted unrelated or newer version " + keep);
        Check(vRes.UpdatedPlugin && vRes.UpdatedDesktop, "Versioned dual update did not update both ends");
        Check(vRes.UpdatedShortcuts == 1, "Expected 1 updated shortcut, got " + vRes.UpdatedShortcuts);
        Check(UpdateEngine.PluginVersion(vPlugin) == "1.0.11", "Versioned dual update plugin version mismatch");
        Check(UpdateEngine.DesktopVersion(vDesktopNew, true) == "1.0.11", "Versioned dual update new desktop version mismatch");
        Check(Directory.Exists(vDesktopOld), "Previous versioned desktop directory should stay intact as backup");
        Check(File.ReadAllText(Path.Combine(vWork, "backup.txt")).Contains("desktop_previous=" + vDesktopOld), "Incorrect rollback record");
        ShortcutSnapshot updatedSnap = ShortcutHelper.Read(vShortcut);
        Check(updatedSnap != null, "Updated shortcut could not be read");
        Check(String.Equals(ShortcutHelper.CanonicalPath(updatedSnap.TargetPath), ShortcutHelper.CanonicalPath(Path.Combine(vDesktopNew, "Comfdex Desktop.exe")), StringComparison.OrdinalIgnoreCase), "Shortcut TargetPath not updated to 1.0.11");
        Check(String.Equals(ShortcutHelper.CanonicalPath(updatedSnap.WorkingDirectory), ShortcutHelper.CanonicalPath(vDesktopNew), StringComparison.OrdinalIgnoreCase), "Shortcut WorkingDirectory not updated to 1.0.11");
        Check(updatedSnap.Arguments == expectedArgs, "Shortcut --user-data-dir arguments were altered: " + updatedSnap.Arguments);
        Check(File.ReadAllText(Path.Combine(vUserData, "credentials", "grsai")) == "protected-bytes", "Versioned desktop credentials modified");
        Check(File.ReadAllText(Path.Combine(vUserData, "comfdex-state-v1.json")) == "{\"theme\":\"claude\"}", "Versioned desktop state modified");

        // 5. Cross-end atomic rollback: plugin already switched, then desktop switch fails -> BOTH plugin + desktop + shortcut roll back!
        string rbRoot = Path.Combine(root, "dual-rollback");
        string rbPlugin = Path.Combine(rbRoot, "UXP", "dev.wenzi.comfdex");
        string rbDesktopBase = Path.Combine(rbRoot, "Comfdex桌面版");
        string rbDesktopOld = Path.Combine(rbDesktopBase, "版本", "1.0.10", "win-unpacked");
        string rbDesktopNew = Path.Combine(rbDesktopBase, "版本", "1.0.11", "win-unpacked");
        string rbUserData = Path.Combine(rbDesktopBase, "桌面版数据");
        string rbShortcut = Path.Combine(rbDesktopBase, "打开 Comfdex 桌面版.lnk");
        string rbWork = Path.Combine(rbRoot, "work");
        Plugin(rbPlugin, "1.0.9");
        Desktop(rbDesktopOld, "1.0.10", false);
        Directory.CreateDirectory(rbUserData);
        string rbArgs = "--user-data-dir=\"" + rbUserData + "\"";
        ShortcutHelper.Write(rbShortcut, Path.Combine(rbDesktopOld, "Comfdex Desktop.exe"), rbDesktopOld, rbArgs, ",0");
        Directory.CreateDirectory(rbWork);
        var rbPluginOrigHashes = UpdateEngine.TreeHashes(rbPlugin);
        var rbDesktopOrigHashes = UpdateEngine.TreeHashes(rbDesktopOld);

        var rbEngine = new UpdateEngine(rbWork, new UpdateRequest {
          protocol = 2,
          initiator = "plugin",
          pluginTarget = rbPlugin,
          desktopTarget = rbDesktopOld,
          desktopUserDataDir = rbUserData,
          version = "1.0.11",
          preferBundle = true,
        });
        rbEngine.EnableAutoDiscovery = false;
        rbEngine.RegistryPath = Path.Combine(rbRoot, "installations.json");
        rbEngine.ShortcutSearchRoots = new List<string> { rbDesktopBase };
        rbEngine.PhotoshopRunning = delegate { return false; };
        rbEngine.DesktopRunning = delegate { return false; };
        Official(rbEngine, File.ReadAllBytes(bundle1011));
        string rbPrevious = Path.Combine(rbDesktopBase, "版本", "1.0.8", "win-unpacked");
        Desktop(rbPrevious, "1.0.8", true);
        rbEngine.AfterDesktopSwitch = delegate { throw new IOException("simulated desktop verification failure after plugin switched"); };
        Throws(delegate { rbEngine.Run(CancellationToken.None).GetAwaiter().GetResult(); }, "Dual rollback failure was ignored");
        Check(UpdateEngine.PluginVersion(rbPlugin) == "1.0.9", "Plugin was not rolled back after desktop failure");
        Check(Directory.Exists(rbPrevious), "Pruned a version before final verification");
        UpdateEngine.SameTree(rbPluginOrigHashes, rbPlugin); passed++;
        UpdateEngine.SameTree(rbDesktopOrigHashes, rbDesktopOld); passed++;
        Check(!Directory.Exists(rbDesktopNew), "Failed new versioned desktop dir was not quarantined/removed");
        ShortcutSnapshot rbSnap = ShortcutHelper.Read(rbShortcut);
        Check(rbSnap != null, "Rolled-back shortcut could not be read");
        Check(String.Equals(ShortcutHelper.CanonicalPath(rbSnap.TargetPath), ShortcutHelper.CanonicalPath(Path.Combine(rbDesktopOld, "Comfdex Desktop.exe")), StringComparison.OrdinalIgnoreCase), "Shortcut TargetPath was not rolled back");
        Check(rbSnap.Arguments == rbArgs, "Shortcut Arguments were not preserved on rollback");
        foreach (string failed in Directory.GetDirectories(Path.GetDirectoryName(rbPlugin), ".comfdex-failed-*"))
          Check(!File.Exists(Path.Combine(failed, "manifest.json")), "Failed plugin dir must not leave active manifest.json");

        // 6. Desktop running blocks installation; legacy plugin-only ZIP rejected when desktop needs update.
        string busyRoot = Path.Combine(root, "dual-busy");
        string busyPlugin = Path.Combine(busyRoot, "UXP", "dev.wenzi.comfdex");
        string busyDesktop = Path.Combine(busyRoot, "App", "win-unpacked");
        string busyWork = Path.Combine(busyRoot, "work");
        Plugin(busyPlugin, "0.0.1");
        Desktop(busyDesktop, "0.0.1", true);
        Directory.CreateDirectory(busyWork);
        var busyDual = new UpdateEngine(busyWork, new UpdateRequest { protocol = 2, pluginTarget = busyPlugin, desktopTarget = busyDesktop, version = "0.0.2" });
        busyDual.EnableAutoDiscovery = false;
        busyDual.RegistryPath = Path.Combine(busyRoot, "reg.json");
        busyDual.ShortcutSearchRoots = new List<string>();
        busyDual.PhotoshopRunning = delegate { return false; };
        busyDual.DesktopRunning = delegate { return true; };
        busyDual.ValidateRequest();
        ExtractedPackage extracted002 = busyDual.ExtractPackage(bundle002);
        Throws(delegate { busyDual.InstallAll(extracted002, CancellationToken.None); }, "Running desktop did not block replacement");
        Check(UpdateEngine.PluginVersion(busyPlugin) == "0.0.1" && UpdateEngine.DesktopVersion(busyDesktop, true) == "0.0.1", "Running desktop modified files");

        string rejectWork = Path.Combine(busyRoot, "work-legacy");
        Directory.CreateDirectory(rejectWork);
        var rejectLegacy = new UpdateEngine(rejectWork, new UpdateRequest { protocol = 2, pluginTarget = busyPlugin, desktopTarget = busyDesktop, version = "0.0.2" });
        rejectLegacy.EnableAutoDiscovery = false;
        rejectLegacy.RegistryPath = Path.Combine(busyRoot, "reg.json");
        rejectLegacy.ShortcutSearchRoots = new List<string>();
        rejectLegacy.ValidateRequest();
        Throws(delegate { rejectLegacy.Extract(legacyPkg); }, "Plugin-only ZIP accepted when desktop also needs update");

        // 7. Partial catch-up: plugin 0.0.1, desktop already 0.0.2 -> updates plugin only, keeps desktop at 0.0.2.
        string partialRoot = Path.Combine(root, "dual-partial");
        string partialPlugin = Path.Combine(partialRoot, "UXP", "dev.wenzi.comfdex");
        string partialDesktop = Path.Combine(partialRoot, "App", "win-unpacked");
        string partialWork = Path.Combine(partialRoot, "work");
        Plugin(partialPlugin, "0.0.1");
        Desktop(partialDesktop, "0.0.2", true);
        Directory.CreateDirectory(partialWork);
        var partialEngine = new UpdateEngine(partialWork, new UpdateRequest { protocol = 2, pluginTarget = partialPlugin, desktopTarget = partialDesktop, version = "0.0.2" });
        partialEngine.EnableAutoDiscovery = false;
        partialEngine.RegistryPath = Path.Combine(partialRoot, "reg.json");
        partialEngine.ShortcutSearchRoots = new List<string>();
        partialEngine.PhotoshopRunning = delegate { return false; };
        partialEngine.DesktopRunning = delegate { return true; }; // Desktop is already 0.0.2 so doesn't need restart!
        Official(partialEngine, File.ReadAllBytes(bundle002));
        InstallResult partialRes = partialEngine.Run(CancellationToken.None).GetAwaiter().GetResult();
        Check(partialRes.UpdatedPlugin && !partialRes.UpdatedDesktop, "Partial catch-up should only update outdated end");
        Check(UpdateEngine.PluginVersion(partialPlugin) == "0.0.2" && UpdateEngine.DesktopVersion(partialDesktop, true) == "0.0.2", "Partial catch-up final versions mismatch");

        // 8. Wrong identity / malformed version rejections.
        string wrong = Path.Combine(root, "wrong", "Comfdex"); Plugin(wrong, "0.0.2");
        File.WriteAllText(Path.Combine(wrong, "manifest.json"), "{\"id\":\"other.plugin\",\"version\":\"0.0.2\",\"host\":{\"app\":\"PS\"}}");
        Throws(delegate { UpdateEngine.PluginVersion(wrong); }, "Another plugin identity accepted");
        string wrongDesktop = Path.Combine(root, "wrong", "desktop"); Desktop(wrongDesktop, "0.0.2", true);
        File.WriteAllText(Path.Combine(wrongDesktop, "resources", "comfdex-desktop.json"), "{\"appId\":\"other.app\",\"version\":\"0.0.2\",\"executable\":\"Comfdex Desktop.exe\"}");
        Throws(delegate { UpdateEngine.DesktopVersion(wrongDesktop, true); }, "Another desktop identity accepted");
        foreach (string version in new[] { "0.0.2-beta", "1.2", "01.2.3", "1.2.3/evil" })
          Throws(delegate { UpdateEngine.VersionOf(version); }, "Malformed version accepted");

        // 9. Status reporting includes PID + updatedAt heartbeat, and terminal status writes clean recovery markers.
        var hbEngine = PluginOnlyEngine(root, "heartbeat");
        hbEngine.Report("downloading", "正在下载…", 25);
        string statusPath = Path.Combine(hbEngine.Work, "status.json");
        var ser = new System.Web.Script.Serialization.JavaScriptSerializer();
        var s1 = ser.Deserialize<Dictionary<string, object>>(File.ReadAllText(statusPath, Encoding.UTF8));
        Check(Convert.ToInt32(s1["pid"]) == System.Diagnostics.Process.GetCurrentProcess().Id, "status.json missing current PID");
        Check(s1.ContainsKey("updatedAt") && !String.IsNullOrEmpty(s1["updatedAt"] as string), "status.json missing updatedAt");
        string t1 = s1["updatedAt"] as string;
        Thread.Sleep(25);
        hbEngine.TouchStatus();
        var s2 = ser.Deserialize<Dictionary<string, object>>(File.ReadAllText(statusPath, Encoding.UTF8));
        Check((s2["updatedAt"] as string) != t1, "TouchStatus did not refresh updatedAt");
        hbEngine.Report("failed", "测试失败", 0);
        var s3 = ser.Deserialize<Dictionary<string, object>>(File.ReadAllText(statusPath, Encoding.UTF8));
        string t3 = s3["updatedAt"] as string;
        Thread.Sleep(25);
        hbEngine.TouchStatus();
        var s4 = ser.Deserialize<Dictionary<string, object>>(File.ReadAllText(statusPath, Encoding.UTF8));
        Check((s4["updatedAt"] as string) == t3, "TouchStatus must not overwrite terminal status");
        string mutexWork = Path.Combine(root, "mutex-terminal");
        Directory.CreateDirectory(mutexWork);
        UpdateEngine.WriteTerminalStatus(mutexWork, "0.0.2", "failed", "已有另一个更新窗口正在运行");
        var s5 = ser.Deserialize<Dictionary<string, object>>(File.ReadAllText(Path.Combine(mutexWork, "status.json"), Encoding.UTF8));
        Check("failed".Equals(s5["phase"]) && Convert.ToInt32(s5["pid"]) > 0, "WriteTerminalStatus did not write valid failed status");

        if (args.Length > 0 && args[0] == "--live") {
          var live = PluginOnlyEngine(root, "live"); live.Request.version = "0.0.28";
          live.Run(CancellationToken.None).GetAwaiter().GetResult();
          Check(UpdateEngine.PluginVersion(live.PluginTarget) == "0.0.28", "Live GitHub package was not installed");
          Console.WriteLine("Verified live GitHub download, checksum, extraction, backup and replacement in an isolated test folder.");
        }
        Console.WriteLine("Windows unified updater checks passed: " + passed);
      } catch (Exception error) {
        Console.Error.WriteLine(error.GetType().FullName + ": " + error.Message);
        Environment.ExitCode = 1;
      } finally {
        string absolute = Path.GetFullPath(root);
        if (Path.GetDirectoryName(absolute).Equals(Path.GetFullPath(AppDomain.CurrentDomain.BaseDirectory).TrimEnd(Path.DirectorySeparatorChar), StringComparison.OrdinalIgnoreCase) &&
            Path.GetFileName(absolute).StartsWith("ComfdexUpdater-tests-", StringComparison.Ordinal)) {
          if (Directory.Exists(absolute)) { UpdateEngine.NoReparse(absolute); Directory.Delete(absolute, true); }
        }
      }
    }
  }
}
