using System;
using System.Collections.Generic;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Web.Script.Serialization;

internal sealed class CliInstaller
{
    readonly string proxy;
    readonly Action check;
    CliInstaller(string address, Action cancel) { proxy = address; check = cancel; }

    internal static string ManagedPath(string engine) {
        return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            "Comfdex", "cli", engine, engine == "codex" ? @"bin\codex.exe" : engine + ".exe");
    }
    internal static object Execute(string engine, string action, string proxy, Action check) {
        if (action != "install")
            throw new ProxyException("PROXY_BROWSER", "Comfdex 无法约束外部浏览器，已禁止启动 CLI 登录。");
        FixedProxy.RequireReachable(proxy);
        string path = ManagedPath(engine);
        try {
            new CliInstaller(proxy, check).Install(engine, path);
            return new { path };
        } catch (OperationCanceledException) { throw; }
          catch (TimeoutException) { throw; }
          catch (ProxyException) { throw; }
          catch (InvalidDataException) { throw new InvalidOperationException("官方安装包格式或校验值不匹配，已停止安装。"); }
          catch (IOException) { throw new InvalidOperationException("无法写入安装目录，请关闭正在使用的 CLI 并检查磁盘空间。"); }
          catch { throw new InvalidOperationException("代理下载失败，请检查网络。"); }
    }

    static void Verify(bool ok) { if (!ok) throw new InvalidDataException(); }

    void Download(string url, Stream output, long limit) {
        var uri = new Uri(url);
        for (int hop = 0; hop < 6; hop++) {
            check();
            Verify(uri.Scheme == "https" && uri.IsDefaultPort && uri.UserInfo.Length == 0 &&
                new[] {"storage.googleapis.com","registry.npmjs.org","antigravity-cli-auto-updater-974169037036.us-central1.run.app"}.Contains(uri.Host));
            var req = (HttpWebRequest)WebRequest.Create(uri);
            req.AllowAutoRedirect = false;
            req.Proxy = new FixedProxy(proxy, uri);
            req.UserAgent = "Comfdex-CLI-Installer";
            req.Timeout = req.ReadWriteTimeout = 45000;
            using (var response = (HttpWebResponse)req.GetResponse()) {
                if ((int)response.StatusCode >= 300 && (int)response.StatusCode < 400) {
                    uri = new Uri(uri, response.Headers["Location"]);
                    continue;
                }
                Verify(response.StatusCode == HttpStatusCode.OK && response.ContentLength <= limit);
                using (var input = response.GetResponseStream()) {
                    byte[] bytes = new byte[131072];
                    int size;
                    while ((size = input.Read(bytes,0,bytes.Length)) > 0) {
                        check();
                        Verify(output.Position + size <= limit);
                        output.Write(bytes,0,size);
                    }
                    Verify(response.ContentLength < 0 || response.ContentLength == output.Position);
                    return;
                }
            }
        }
        throw new InvalidDataException();
    }
    Dictionary<string,object> Manifest(string url) {
        using (var data = new MemoryStream()) {
            Download(url,data,8*1024*1024);
            return new JavaScriptSerializer {MaxJsonLength=8388608}.Deserialize<Dictionary<string,object>>(
                Encoding.UTF8.GetString(data.ToArray()));
        }
    }
    void Extract(Stream file, Dictionary<string,string> wanted) {
        // Only write the regular files named by the application, not arbitrary
        // archive entries, links, or archive-provided destination paths.
        using (var gzip = new GZipStream(file, CompressionMode.Decompress))
        using (var reader = new BinaryReader(gzip)) {
            long remaining = 1536L * 1024 * 1024;
            byte[] buffer = new byte[131072];
            for (int entry = 0; entry < 1024; entry++) {
                var header = reader.ReadBytes(512);
                Verify(header.Length == 512 && header[0] != 0);
                string name = Encoding.ASCII.GetString(header,0,100).TrimEnd('\0');
                string prefix = Encoding.ASCII.GetString(header,345,155).TrimEnd('\0');
                if (prefix.Length > 0) name = prefix + "/" + name;
                long size = Convert.ToInt64(Encoding.ASCII.GetString(header,124,12).Trim('\0',' '),8);
                Verify(size >= 0 && size <= remaining);
                remaining -= size;
                int padding = (int)((512 - size % 512) % 512);
                string target;
                if (wanted.TryGetValue(name,out target)) {
                    Verify(header[156] == 48 || header[156] == 0);
                    Directory.CreateDirectory(Path.GetDirectoryName(target));
                    wanted.Remove(name);
                }
                using (var output = target == null ? Stream.Null : new FileStream(target,FileMode.CreateNew,FileAccess.Write)) {
                    while (size > 0) {
                        check();
                        int count = reader.Read(buffer,0,(int)Math.Min(size,buffer.Length));
                        Verify(count > 0);
                        output.Write(buffer,0,count);
                        size -= count;
                    }
                }
                if (wanted.Count == 0) return;
                Verify(reader.ReadBytes(padding).Length == padding);
            }
        }
        throw new InvalidDataException();
    }
    void Install(string engine, string final) {
        Verify(Environment.Is64BitOperatingSystem);
        bool arm = Environment.GetEnvironmentVariable("PROCESSOR_ARCHITECTURE") == "ARM64";
        string cpu = arm ? "arm64" : "x64";
        string url, digest;
        string current = Path.GetDirectoryName(final);
        if (engine == "codex") current = Path.GetDirectoryName(current);
        string temp = current + "." + Guid.NewGuid().ToString("N");
        string archive = temp + ".tgz";
        string old = temp + ".old";
        var wanted = new Dictionary<string,string>();
        string main = engine == "codex" ? "bin/codex.exe" : engine + ".exe";
        if (engine == "agy") {
            var info = Manifest("https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/windows_" +
                (arm ? "arm64" : "amd64") + ".json");
            url = (string)info["url"];
            Verify(url.StartsWith("https://storage.googleapis.com/antigravity-public/",StringComparison.Ordinal));
            digest = (string)info["sha512"];
        } else {
            string package, version = "latest";
            if (engine == "codex") {
                package = "@openai/codex";
                var release = Manifest("https://registry.npmjs.org/@openai%2Fcodex/latest");
                var deps = (Dictionary<string,object>)release["optionalDependencies"];
                string spec = (string)deps["@openai/codex-win32-" + cpu];
                Verify(System.Text.RegularExpressions.Regex.IsMatch(spec, @"\Anpm:@openai/codex@\d+\.\d+\.\d+-win32-" + cpu + @"\z"));
                version = spec.Substring("npm:@openai/codex@".Length);
                string prefix = "package/vendor/" + (arm ? "aarch64" : "x86_64") + "-pc-windows-msvc/";
                foreach (string name in new[] {"codex-package.json",main,"bin/codex-code-mode-host.exe",
                    "codex-resources/codex-command-runner.exe","codex-resources/codex-windows-sandbox-setup.exe","codex-path/rg.exe"})
                    wanted.Add(prefix + name,Path.Combine(temp,name));
            } else {
                package = "@anthropic-ai/claude-code-win32-" + cpu;
                wanted.Add("package/claude.exe",Path.Combine(temp,main));
            }
            var info = Manifest("https://registry.npmjs.org/" + package.Replace("/","%2F") + "/" + version);
            var dist = (Dictionary<string,object>)info["dist"];
            url = (string)dist["tarball"];
            Verify(url.StartsWith("https://registry.npmjs.org/" + package + "/-/",StringComparison.Ordinal));
            digest = (string)dist["integrity"];
        }
        Directory.CreateDirectory(temp);
        try {
            string payload = engine == "agy" ? Path.Combine(temp, main) : archive;
            using (var file = new FileStream(payload,FileMode.CreateNew,FileAccess.ReadWrite,FileShare.None)) {
                Download(url, file, 768L*1024*1024);
                file.Position = 0;
                using (var hash = SHA512.Create()) {
                    var sum = hash.ComputeHash(file);
                    var actual = engine == "agy" ? BitConverter.ToString(sum).Replace("-","").ToLowerInvariant()
                        : "sha512-" + Convert.ToBase64String(sum);
                    Verify(actual == digest);
                }
                file.Position = 0;
                if (wanted.Count > 0) Extract(file,wanted);
            }
            using (var exe = File.OpenRead(Path.Combine(temp,main))) Verify(exe.ReadByte() == 'M' && exe.ReadByte() == 'Z');
            check();
            // Swap only our dedicated engine folder and retain the previous
            // installation if a running process prevents the replacement.
            File.WriteAllText(Path.Combine(temp,".comfdex-managed"),engine);
            if (Directory.Exists(current)) {
                if (!File.Exists(Path.Combine(current,".comfdex-managed"))) throw new IOException();
                Directory.Move(current,old);
            }
            try { Directory.Move(temp,current); }
            catch { if (Directory.Exists(old)) Directory.Move(old,current); throw; }
            if (Directory.Exists(old)) {
                try { Directory.Delete(old,true); } catch (IOException) {}
            }
        } finally {
            if (File.Exists(archive)) File.Delete(archive);
            if (Directory.Exists(temp)) Directory.Delete(temp,true);
        }
    }
}
