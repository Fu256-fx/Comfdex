using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.IO.Compression;
using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;

namespace ComfdexUpdate {
  internal sealed class UpdateRequest {
    public int protocol { get; set; }
    public string target { get; set; }
    public string version { get; set; }
  }
  internal sealed class UpdateStatus {
    public string phase { get; set; }
    public string message { get; set; }
    public string version { get; set; }
    public int percent { get; set; }
  }
  internal sealed class NeedElevationException : Exception {
    public NeedElevationException() : base("插件安装目录需要管理员权限，请点击「授权安装」后继续。") {}
  }
  internal sealed class UpdateEngine {
    internal const string PluginId = "dev.wenzi.comfdex";
    internal const int MaxArchiveBytes = 32 * 1024 * 1024;
    internal readonly string Work;
    internal readonly UpdateRequest Request;
    internal string OriginalVersion;
    internal string RestartPath;
    internal Action<UpdateStatus> OnStatus = delegate {};
    internal Func<bool> PhotoshopRunning = IsPhotoshopRunning;
    internal Action AfterSwitch = delegate {};
    internal Func<CancellationToken, Task<byte[]>> FetchPackage = null;
    private readonly JavaScriptSerializer json = new JavaScriptSerializer();
    internal UpdateEngine(string work, UpdateRequest request) {
      Work = Path.GetFullPath(work);
      Request = request;
    }
    internal static Version VersionOf(string value) {
      if (value == null || !Regex.IsMatch(value, @"^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$")) throw new InvalidDataException("版本号无效。");
      return new Version(value);
    }
    internal static void NoReparse(string path) {
      for (DirectoryInfo directory = new DirectoryInfo(path); directory != null; directory = directory.Parent)
        if (directory.Exists && (directory.Attributes & FileAttributes.ReparsePoint) != 0) throw new InvalidDataException("更新目录包含链接，请使用实际插件目录。");
    }
    internal static string PluginVersion(string path) {
      NoReparse(path);
      string full = Path.GetFullPath(path).TrimEnd(Path.DirectorySeparatorChar);
      string leaf = Path.GetFileName(full);
      if (!(leaf.Equals("Comfdex", StringComparison.OrdinalIgnoreCase) || leaf.Equals(PluginId, StringComparison.OrdinalIgnoreCase)) || full.Length < 12)
        throw new InvalidDataException("目标不是受支持的 Comfdex 插件目录。");
      string file = Path.Combine(full, "manifest.json");
      if (!File.Exists(file) || new FileInfo(file).Length > 128 * 1024) throw new InvalidDataException("找不到有效的插件清单。");
      var manifest = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(File.ReadAllText(file, Encoding.UTF8));
      object id, version, host;
      if (!manifest.TryGetValue("id", out id) || !PluginId.Equals(id as string) || !manifest.TryGetValue("version", out version) || !manifest.TryGetValue("host", out host)) throw new InvalidDataException("插件身份不匹配，已停止更新。");
      var hostData = host as Dictionary<string, object>;
      if (hostData == null || !hostData.ContainsKey("app") || !"PS".Equals(hostData["app"])) throw new InvalidDataException("目标不是 Photoshop 插件。");
      VersionOf(version as string);
      return (string)version;
    }
    internal void ValidateRequest() {
      if (Request == null || Request.protocol != 1 || String.IsNullOrWhiteSpace(Request.target)) throw new InvalidDataException("更新请求无效。");
      Version next = VersionOf(Request.version);
      string full = Path.GetFullPath(Request.target).TrimEnd(Path.DirectorySeparatorChar);
      if (!Path.IsPathRooted(Request.target) || full.StartsWith(@"\\") || !Regex.IsMatch(full, @"^[a-zA-Z]:\\")) throw new InvalidDataException("自动更新需要本机 Windows 插件目录。");
      Request.target = full;
      OriginalVersion = PluginVersion(full);
      if (next <= VersionOf(OriginalVersion)) throw new InvalidDataException("该版本已安装或比当前版本更旧，无需更新。");
      if (Work.StartsWith(full + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException("更新程序需要从独立暂存目录运行。");
      NoReparse(Work);
    }
    internal void Report(string phase, string message, int percent) {
      var status = new UpdateStatus { phase = phase, message = message, version = Request.version, percent = percent };
      string output = Path.Combine(Work, "status.json");
      // Small status reads can race one write; the plugin retries on its next poll.
      try { File.WriteAllText(output, json.Serialize(status), new UTF8Encoding(false)); } catch (IOException) { }
      OnStatus(status);
    }
    internal static bool AllowedNetworkUri(Uri uri) {
      return uri.Scheme == "https" && uri.IsDefaultPort && String.IsNullOrEmpty(uri.UserInfo) &&
        (uri.Host == "api.github.com" || uri.Host == "github.com" || uri.Host == "release-assets.githubusercontent.com" || uri.Host == "objects.githubusercontent.com");
    }
    internal async Task<byte[]> Download(string url, int limit, CancellationToken token, Action<int> progress) {
      ServicePointManager.SecurityProtocol = SecurityProtocolType.Tls12;
      Uri current = new Uri(url);
      for (int redirect = 0; redirect < 6; redirect++) {
        if (!AllowedNetworkUri(current)) throw new InvalidDataException("下载地址不是 GitHub 官方发布服务。");
        var request = (HttpWebRequest)WebRequest.Create(current);
        request.UserAgent = "Comfdex-Updater";
        request.Accept = "application/vnd.github+json";
        request.AllowAutoRedirect = false;
        request.Timeout = 20000;
        request.ReadWriteTimeout = 30000;
        using (var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(120)))
        using (var linked = CancellationTokenSource.CreateLinkedTokenSource(token, deadline.Token))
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
              using (var input = response.GetResponseStream())
              using (var output = new MemoryStream()) {
                byte[] buffer = new byte[65536];
                int read;
                while ((read = await input.ReadAsync(buffer, 0, buffer.Length, linked.Token).ConfigureAwait(false)) > 0) {
                  if (output.Length + read > limit) throw new InvalidDataException("更新文件超过大小限制。");
                  output.Write(buffer, 0, read);
                  if (progress != null && response.ContentLength > 0) progress((int)(output.Length * 100 / response.ContentLength));
                }
                linked.Token.ThrowIfCancellationRequested();
                return output.ToArray();
              }
            }
          } catch (OperationCanceledException) {
            token.ThrowIfCancellationRequested();
            throw new IOException("下载更新超时，请检查网络后重试。");
          } catch (WebException) {
            token.ThrowIfCancellationRequested();
            throw new IOException("无法从 GitHub 下载更新，请检查网络后重试。");
          }
        }
      }
      throw new IOException("GitHub 下载跳转次数过多，请稍后重试。");
    }
    internal async Task<byte[]> DownloadRelease(CancellationToken token) {
      Report("downloading", "正在读取正式版本…", 0);
      string api = "https://api.github.com/repos/" + ProductInfo.Repository + "/releases/tags/v" + Request.version;
      var release = json.Deserialize<Dictionary<string, object>>(Encoding.UTF8.GetString(await Download(api, 1024 * 1024, token, null).ConfigureAwait(false)));
      object tag, draft, prerelease, assets;
      if (!release.TryGetValue("tag_name", out tag) || !String.Equals(tag as string, "v" + Request.version, StringComparison.Ordinal) ||
        !release.TryGetValue("draft", out draft) || !false.Equals(draft) || !release.TryGetValue("prerelease", out prerelease) || !false.Equals(prerelease) || !release.TryGetValue("assets", out assets))
        throw new InvalidDataException("未找到对应的正式发布版本。");
      string name = "Comfdex-" + Request.version + "-PLUGINS.zip";
      string baseUrl = "https://github.com/" + ProductInfo.Repository + "/releases/download/v" + Request.version + "/";
      Dictionary<string, object> archive = null, checksumAsset = null;
      var assetList = assets as System.Collections.IEnumerable;
      if (assetList == null) throw new InvalidDataException("发布附件列表无效。");
      foreach (object value in assetList) {
        var asset = value as Dictionary<string, object>;
        if (asset == null || !asset.ContainsKey("name") || !asset.ContainsKey("state") || !"uploaded".Equals(asset["state"])) continue;
        if (name.Equals(asset["name"])) archive = asset;
        if ((name + ".sha256").Equals(asset["name"])) checksumAsset = asset;
      }
      if (archive == null || !archive.ContainsKey("browser_download_url") || !String.Equals(archive["browser_download_url"] as string, baseUrl + name, StringComparison.Ordinal) || !archive.ContainsKey("size"))
        throw new InvalidDataException("该版本未提供匹配的插件安装包。");
      long size = Convert.ToInt64(archive["size"]);
      if (size <= 0 || size > MaxArchiveBytes) throw new InvalidDataException("插件安装包大小无效。");
      string checksum = archive.ContainsKey("digest") ? archive["digest"] as string : null;
      if (checksum != null && checksum.StartsWith("sha256:", StringComparison.Ordinal)) checksum = checksum.Substring(7);
      else checksum = null;
      if (checksum == null && checksumAsset != null && checksumAsset.ContainsKey("browser_download_url") && String.Equals(checksumAsset["browser_download_url"] as string, baseUrl + name + ".sha256", StringComparison.Ordinal)) {
        string line = Encoding.UTF8.GetString(await Download(baseUrl + name + ".sha256", 1024, token, null).ConfigureAwait(false)).Trim();
        string[] fields = Regex.Split(line, @"\s+");
        if (fields.Length == 2 && fields[1] == name) checksum = fields[0];
      }
      if (checksum == null || !Regex.IsMatch(checksum, @"^[a-fA-F0-9]{64}$")) throw new InvalidDataException("发布缺少有效的 SHA256 校验，已停止更新。");
      Report("downloading", "正在自动下载新版安装包…", 0);
      byte[] bytes = await Download(baseUrl + name, MaxArchiveBytes, token, delegate(int percent) { Report("downloading", "正在自动下载新版安装包…", percent); }).ConfigureAwait(false);
      if (bytes.LongLength != size) throw new InvalidDataException("安装包下载不完整，请重试。");
      Report("verifying", "正在校验安装包…", 100);
      VerifyHash(bytes, checksum);
      return bytes;
    }
    internal static string Hash(byte[] bytes) {
      using (var hash = SHA256.Create()) return BitConverter.ToString(hash.ComputeHash(bytes)).Replace("-", "").ToLowerInvariant();
    }
    internal static void VerifyHash(byte[] bytes, string expected) {
      if (!String.Equals(Hash(bytes), expected, StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException("安装包校验失败，原插件未改动，请重新下载。");
    }
    internal static string SafeEntry(string entry) {
      string name = entry.Replace('\\', '/');
      if (!name.StartsWith("Comfdex/", StringComparison.Ordinal) || name.Contains(":")) throw new InvalidDataException("安装包包含越界路径。");
      string relative = name.Substring(8);
      string[] parts = relative.TrimEnd('/').Split('/');
      foreach (string part in parts) {
        if (part == "" && relative == "") return "";
        if (part == "" || part == "." || part == ".." || part.TrimEnd(' ', '.') != part || part.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0 || Regex.IsMatch(part, @"^(CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])(\.|$)", RegexOptions.IgnoreCase))
          throw new InvalidDataException("安装包包含无效路径。");
      }
      return relative;
    }
    internal string Extract(byte[] bytes) {
      string root = Path.Combine(Work, "unpacked", "Comfdex");
      if (Directory.Exists(root)) throw new IOException("更新暂存目录已存在，请重新开始更新。");
      Directory.CreateDirectory(root);
      var names = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
      long total = 0;
      using (var stream = new MemoryStream(bytes))
      using (var zip = new ZipArchive(stream, ZipArchiveMode.Read)) {
        if (zip.Entries.Count > 512) throw new InvalidDataException("安装包文件数量超出限制。");
        foreach (var entry in zip.Entries) {
          string relative = SafeEntry(entry.FullName);
          if (((entry.ExternalAttributes >> 16) & 0xF000) == 0xA000) throw new InvalidDataException("安装包不允许符号链接。");
          total += entry.Length;
          if (total > 96 * 1024 * 1024 || entry.Length > MaxArchiveBytes) throw new InvalidDataException("解压文件大小超出限制。");
          if (relative == "" || relative.EndsWith("/")) continue;
          if (!names.Add(relative)) throw new InvalidDataException("安装包包含重复文件。");
          string target = Path.GetFullPath(Path.Combine(root, relative.Replace('/', Path.DirectorySeparatorChar)));
          if (!target.StartsWith(root + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException("安装包路径越界。");
          Directory.CreateDirectory(Path.GetDirectoryName(target));
          using (var input = entry.Open()) using (var output = new FileStream(target, FileMode.CreateNew)) {
            byte[] buffer = new byte[65536]; int read; long count = 0;
            while ((read = input.Read(buffer, 0, buffer.Length)) > 0) {
              count += read;
              if (count > entry.Length || count > MaxArchiveBytes) throw new InvalidDataException("解压文件超过声明大小。");
              output.Write(buffer, 0, read);
            }
          }
          if (new FileInfo(target).Length != entry.Length) throw new InvalidDataException("安装包文件不完整。");
        }
      }
      if (PluginVersion(root) != Request.version) throw new InvalidDataException("安装包中的插件身份或版本不匹配。");
      foreach (string name in new[] { "index.html", "host.js", "webview/app.js", "webview/app.css", "LICENSE" })
        if (!File.Exists(Path.Combine(root, name))) throw new InvalidDataException("安装包缺少必要运行文件。");
      return root;
    }
    internal static bool IsPhotoshopRunning() {
      foreach (Process process in Process.GetProcessesByName("Photoshop")) using (process) { if (!process.HasExited) return true; }
      return false;
    }
    internal void RememberPhotoshop() {
      foreach (Process process in Process.GetProcessesByName("Photoshop")) using (process) {
        try { string path = process.MainModule.FileName; if (Path.GetFileName(path).Equals("Photoshop.exe", StringComparison.OrdinalIgnoreCase)) RestartPath = path; } catch { }
      }
    }
    internal void CheckWritable() {
      string parent = Path.GetDirectoryName(Request.target);
      string probe = Path.Combine(parent, ".comfdex-probe-" + Guid.NewGuid().ToString("N"));
      try { using (var file = new FileStream(probe, FileMode.CreateNew)) file.WriteByte(1); File.Delete(probe); }
      catch (UnauthorizedAccessException) { throw new NeedElevationException(); }
    }
    internal static Dictionary<string, string> TreeHashes(string root) {
      NoReparse(root);
      var result = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
      foreach (string folder in Directory.GetDirectories(root)) foreach (var item in TreeHashes(folder)) result.Add(Path.GetFileName(folder) + "/" + item.Key, item.Value);
      foreach (string file in Directory.GetFiles(root)) {
        if ((File.GetAttributes(file) & FileAttributes.ReparsePoint) != 0) throw new InvalidDataException("插件文件包含链接。");
        result.Add(Path.GetFileName(file), Hash(File.ReadAllBytes(file)));
      }
      return result;
    }
    internal static void CopyTree(string source, string target, bool stageManifest = false) {
      NoReparse(source);
      Directory.CreateDirectory(target);
      foreach (string file in Directory.GetFiles(source)) {
        string name = Path.GetFileName(file);
        if (stageManifest && name.Equals("manifest.json", StringComparison.OrdinalIgnoreCase)) name = "manifest.json.comfdex-staged";
        File.Copy(file, Path.Combine(target, name), false);
      }
      foreach (string folder in Directory.GetDirectories(source)) CopyTree(folder, Path.Combine(target, Path.GetFileName(folder)));
    }
    internal static void SameTree(Dictionary<string, string> expected, string root) {
      var actual = TreeHashes(root);
      if (actual.Count != expected.Count) throw new IOException("安装文件数量不匹配。");
      foreach (var item in expected) if (!actual.ContainsKey(item.Key) || actual[item.Key] != item.Value) throw new IOException("安装文件校验失败。");
    }
    internal string Install(string source, CancellationToken token) {
      string parent = Path.GetDirectoryName(Request.target);
      string candidate = Path.Combine(parent, ".comfdex-next-" + Guid.NewGuid().ToString("N"));
      string backups = Path.Combine(parent, "Comfdex更新备份");
      NoReparse(parent);
      if (Directory.Exists(backups)) NoReparse(backups);
      Directory.CreateDirectory(backups);
      string backup = Path.Combine(backups, OriginalVersion + "_" + DateTime.Now.ToString("yyyyMMdd_HHmmss") + "_" + Guid.NewGuid().ToString("N").Substring(0, 8));
      string backupManifest = Path.Combine(backup, "manifest.json");
      string disabledManifest = Path.Combine(backup, "manifest.json.comfdex-backup");
      var hashes = TreeHashes(source);
      CopyTree(source, candidate, true);
      var stagedHashes = new Dictionary<string, string>(hashes, StringComparer.OrdinalIgnoreCase);
      stagedHashes["manifest.json.comfdex-staged"] = stagedHashes["manifest.json"];
      stagedHashes.Remove("manifest.json");
      SameTree(stagedHashes, candidate);
      token.ThrowIfCancellationRequested();
      if (PhotoshopRunning()) throw new IOException("Photoshop 已重新打开，请退出后重试更新。");
      if (PluginVersion(Request.target) != OriginalVersion) throw new IOException("插件版本已变化，请重新检查更新。");
      bool movedOld = false;
      try {
        Directory.Move(Request.target, backup);
        movedOld = true;
        // Backup folders must not be discovered as a second installed UXP plugin.
        File.Move(backupManifest, disabledManifest);
        Directory.Move(candidate, Request.target);
        File.Move(Path.Combine(Request.target, "manifest.json.comfdex-staged"), Path.Combine(Request.target, "manifest.json"));
        AfterSwitch();
        SameTree(hashes, Request.target);
        if (PluginVersion(Request.target) != Request.version) throw new IOException("安装后版本核验失败。");
        File.WriteAllText(Path.Combine(Work, "backup.txt"), backup, new UTF8Encoding(false));
        return backup;
      } catch {
        if (movedOld) {
          if (Directory.Exists(Request.target)) {
            string failed = Path.Combine(parent, ".comfdex-failed-" + Guid.NewGuid().ToString("N"));
            Directory.Move(Request.target, failed);
            if (File.Exists(Path.Combine(failed, "manifest.json"))) File.Move(Path.Combine(failed, "manifest.json"), Path.Combine(failed, "manifest.json.comfdex-staged"));
          }
          Directory.Move(backup, Request.target);
          if (File.Exists(Path.Combine(Request.target, "manifest.json.comfdex-backup"))) File.Move(Path.Combine(Request.target, "manifest.json.comfdex-backup"), Path.Combine(Request.target, "manifest.json"));
        }
        throw;
      }
    }
    internal async Task Run(CancellationToken token) {
      ValidateRequest();
      RememberPhotoshop();
      CheckWritable();
      byte[] bytes = await (FetchPackage == null ? DownloadRelease(token) : FetchPackage(token)).ConfigureAwait(false);
      token.ThrowIfCancellationRequested();
      string source = Extract(bytes);
      Report("waiting", "新版已下载并校验。请保存工作并退出所有 Photoshop 窗口，随后自动安装。", 100);
      while (PhotoshopRunning()) await Task.Delay(1000, token).ConfigureAwait(false);
      token.ThrowIfCancellationRequested();
      Report("installing", "正在备份旧版并安装，请稍候…", 100);
      Install(source, token);
      Report("completed", "已更新至 " + Request.version + "。旧版已备份，可以重新打开 Photoshop。", 100);
    }
  }
}
