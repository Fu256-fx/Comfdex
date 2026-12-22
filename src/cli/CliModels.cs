using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading.Tasks;
using System.Web.Script.Serialization;

internal static class CliModels
{
    static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = 4 * 1024 * 1024 };
    static readonly Encoding Utf8 = new UTF8Encoding(false);

    public static string[] Args(string engine) {
        if (engine == "agy") return new[] { "models" };
        if (engine == "codex") return new[] { "app-server", "-c", "web_search=disabled", "--disable", "apps", "--disable", "plugins", "--disable", "hooks" };
        if (engine == "claude") return new[] { "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
            "--strict-mcp-config", "--setting-sources=", "--disable-slash-commands", "--no-session-persistence", "--permission-mode", "dontAsk", "--tools=" };
        throw new ArgumentException();
    }

    static object Get(object value, string key) {
        var obj = value as Dictionary<string, object>;
        object result;
        return obj != null && obj.TryGetValue(key, out result) ? result : null;
    }
    static object[] ArrayOf(object value) { return value as object[] ?? new object[0]; }
    static void Send(Process child, object value) {
        var bytes = Utf8.GetBytes(Json.Serialize(value) + "\n");
        child.StandardInput.BaseStream.Write(bytes, 0, bytes.Length);
        child.StandardInput.BaseStream.Flush();
    }
    static InvalidOperationException Missing() {
        return new InvalidOperationException("未获取到模型，请检查 CLI 登录和代理。");
    }

    // Only the catalog handshake. Never start a thread, submit a prompt or forward CLI logs.
    public static string Exchange(Process child, string engine, Action check) {
        if (engine == "agy") {
            var text = child.StandardOutput.ReadToEndAsync();
            child.StandardInput.Close();
            while (!child.WaitForExit(80)) check();
            while (!text.Wait(80)) check();
            if (child.ExitCode != 0 || text.Result.Length > 1024 * 1024) throw Missing();
            return text.Result;
        }
        if (engine == "codex") {
            Send(child, new { id=1, method="initialize", @params=new { clientInfo=new { name="comfdex", title="Comfdex", version="1.0" } } });
        } else {
            Send(child, new { type="control_request", request_id="comfdex-models", request=new { subtype="initialize" } });
        }
        var entries = new List<object>();
        int requestId = 1, size = 0;
        while (true) {
            check();
            var line = child.StandardOutput.ReadLineAsync();
            while (!line.Wait(80)) check();
            if (line.Result == null || (size += line.Result.Length) > 4 * 1024 * 1024) throw Missing();
            if (!line.Result.StartsWith("{")) continue;
            var response = Json.DeserializeObject(line.Result);
            if (engine == "claude") {
                var envelope = Get(response, "response");
                if (Get(envelope, "request_id") as string != "comfdex-models") continue;
                return Json.Serialize(Get(Get(envelope, "response"), "models"));
            }
            if (!Object.Equals(Get(response, "id"), requestId)) continue;
            if (Get(response, "error") != null) throw Missing();
            string cursor = null;
            if (requestId == 1) {
                Send(child, new { method="initialized", @params=new {} });
            } else {
                var result = Get(response, "result");
                entries.AddRange(ArrayOf(Get(result, "data")));
                cursor = Get(result, "nextCursor") as string;
                if (String.IsNullOrEmpty(cursor) || entries.Count >= 500 || requestId >= 10)
                    return Json.Serialize(entries);
            }
            Send(child, new { id=++requestId, method="model/list", @params=new { limit=100, includeHidden=false, cursor } });
        }
    }

    public static object[] Parse(string engine, string raw) {
        var models = new List<object>();
        var seen = new HashSet<string>();
        Action<string,string,bool,string[]> add = (id,label,vision,efforts) => {
            if (String.IsNullOrEmpty(id) || !Regex.IsMatch(id, @"\A[a-zA-Z0-9_][a-zA-Z0-9_.:/@+-]{0,199}\z") ||
                models.Count >= 500 || !seen.Add(id)) return;
            if (String.IsNullOrWhiteSpace(label) || label.Length > 160 || label.Any(Char.IsControl)) label = id;
            models.Add(new { id, label, capabilities=vision ? new[] {"chat","vision"} : new[] {"chat"}, efforts });
        };
        if (engine == "agy") {
            foreach (var line in raw.Split('\n')) {
                var fields = line.Trim().Split(new[] {'\t'}, 2);
                if (fields.Length == 2 && !fields[0].Equals("ID", StringComparison.OrdinalIgnoreCase))
                    add(fields[0].Trim(), fields[1].Trim(), true, new string[0]);
            }
        } else {
            foreach (var model in ArrayOf(Json.DeserializeObject(raw))) {
                if (Object.Equals(Get(model, "hidden"), true)) continue;
                var id = (Get(model, "model") ?? Get(model, "value") ?? Get(model, "id")) as string;
                var label = (Get(model, "displayName") ?? Get(model, "display_name")) as string;
                var modalities = ArrayOf(Get(model, "inputModalities"));
                var efforts = ArrayOf(Get(model, "supportedReasoningEfforts"))
                    .Select(e => Get(e,"reasoningEffort") as string).Where(e => !String.IsNullOrEmpty(e)).ToArray();
                add(id, label, modalities.Length == 0 || modalities.Contains("image"), efforts);
            }
        }
        if (models.Count == 0) throw Missing();
        return models.ToArray();
    }
}
