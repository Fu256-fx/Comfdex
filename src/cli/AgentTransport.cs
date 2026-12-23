using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;

internal static class AgentTransport
{
    static readonly Encoding Utf8 = new UTF8Encoding(false);
    static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = 128 * 1024 * 1024 };

    static object Get(object obj, string name) {
        var map = obj as Dictionary<string,object>;
        object value;
        return map != null && map.TryGetValue(name,out value) ? value : null;
    }
    static string Str(object obj, string name) { return Get(obj,name) as string; }
    static bool Ready(string path) {
        try { return File.Exists(path) && new FileInfo(path).Length > 0; }
        catch (IOException) { return false; }
    }
    static string ReadAll(string path) {
        for (int attempt = 0; ; attempt++) {
            try { return File.ReadAllText(path,Utf8); }
            catch (IOException) {
                if (attempt >= 10) throw;
                Thread.Sleep(25);
            }
        }
    }
    static void Remove(string path) {
        try { if (File.Exists(path)) File.Delete(path); } catch (IOException) { } catch (UnauthorizedAccessException) { }
    }

    // Only a child process of this turn's official CLI uses this stdin/stdout
    // endpoint. No TCP server or globally registered MCP configuration.
    internal static int Serve(string root) {
        var catalog = Path.Combine(root,"tools.json");
        string active = Path.Combine(root,"work.active");
        string cancel = Path.Combine(root,"cancel");
        if (!File.Exists(catalog) || !File.Exists(active) || File.Exists(cancel)) return 1;
        var tools = Json.DeserializeObject(File.ReadAllText(catalog,Utf8)) as object[];
        if (tools == null) return 1;
        using (var input = new StreamReader(Console.OpenStandardInput(),Utf8))
        using (var output = new StreamWriter(Console.OpenStandardOutput(),Utf8) {AutoFlush=true}) {
            string line;
            while ((line=input.ReadLine()) != null) {
                if (!File.Exists(active) || File.Exists(cancel) || line.Length > 4*1024*1024) return 1;
                if (String.IsNullOrWhiteSpace(line)) continue;
                object msg;
                try { msg = Json.DeserializeObject(line); } catch { continue; }
                object id = Get(msg,"id");
                string method = Str(msg,"method");
                if (id == null || Str(msg,"jsonrpc") != "2.0") continue;
                var p = Get(msg,"params");
                object result;
                if (method == "initialize") {
                    string requested = Str(p,"protocolVersion");
                    var version = new[]{"2024-11-05","2025-03-26","2025-06-18","2025-11-25"}.Contains(requested)
                        ? requested : "2025-11-25";
                    result = new {protocolVersion=version,capabilities=new {tools=new {listChanged=false}},
                        serverInfo=new {name="comfdex",version="1.0.0"}};
                } else if (method == "ping") result = new {};
                else if (method == "tools/list") result = new {tools};
                else if (method == "tools/call") {
                    var name = Str(p,"name");
                    var args = Get(p,"arguments") ?? new Dictionary<string,object>();
                    if (String.IsNullOrEmpty(name) || !tools.Any(t=>Str(t,"name")==name) || !(args is Dictionary<string,object>)) {
                        output.WriteLine(Json.Serialize(new {jsonrpc="2.0",id,error=new {code=-32602,message="Unknown tool or invalid arguments"}}));
                        continue;
                    }
                    string path = Path.Combine(root,"mcp-"+Guid.NewGuid().ToString("N"));
                    File.WriteAllText(path+".tmp",Json.Serialize(new {name,arguments=args}),Utf8);
                    File.Move(path+".tmp",path+".json");
                    var elapsed = Stopwatch.StartNew();
                    while (!Ready(path+".ready")) {
                        if (!File.Exists(active) || File.Exists(cancel) || elapsed.Elapsed >= TimeSpan.FromMinutes(50)) return 1;
                        Thread.Sleep(35);
                    }
                    result = Json.DeserializeObject(ReadAll(path+".result"));
                    Remove(path+".ready");
                    Remove(path+".result");
                } else {
                    output.WriteLine(Json.Serialize(new {jsonrpc="2.0",id,error=new {code=-32601,message="Method not found"}}));
                    continue;
                }
                output.WriteLine(Json.Serialize(new {jsonrpc="2.0",id,result}));
            }
        }
        return 0;
    }

    sealed class AcpClient {
        internal Process child;
        internal Action check;
        internal string session;
        internal HashSet<string> allowed;
        internal bool denied;
        object Permission(object p) {
            var tool = Get(p,"toolCall");
            var name = Str(tool,"name");
            var options = Get(p,"options") as object[] ?? new object[0];
            if (session != null && session == Str(p,"sessionId") && !String.IsNullOrEmpty(name) && allowed.Contains(name)) {
                foreach (var option in options)
                    if (Str(option,"kind")=="allow_once" && !String.IsNullOrEmpty(Str(option,"optionId")))
                        return new {outcome=new {outcome="selected",optionId=Str(option,"optionId")}};
            }
            denied = true;
            return new {outcome=new {outcome="cancelled"}};
        }
        internal readonly StringBuilder reply = new StringBuilder();
        int next;
        void Send(object message) {
            check();
            var bytes = Utf8.GetBytes(Json.Serialize(message)+"\n");
            var stream = child.StandardInput.BaseStream;
            var pending = stream.WriteAsync(bytes,0,bytes.Length);
            while (!pending.Wait(80)) check();
            stream.Flush();
        }
        internal object Call(string method,object parameters) {
            int id = ++next;
            Send(new {jsonrpc="2.0",id,method,@params=parameters});
            for (;;) {
                check();
                var line = child.StandardOutput.ReadLineAsync();
                while (!line.Wait(80)) check();
                if (line.Result == null || line.Result.Length > 16777216)
                    throw new InvalidOperationException("AGY 的 ACP 会话提前结束，请检查登录及版本。");
                if (!line.Result.StartsWith("{")) continue;
                object msg;
                try { msg = Json.DeserializeObject(line.Result); } catch { continue; }
                if (Str(msg,"jsonrpc")!="2.0") continue;
                string operation = Str(msg,"method");
                var p = Get(msg,"params");
                if (operation != null) {
                    object requestId = Get(msg,"id");
                    if (requestId != null) {
                        // Match an exact tool name in this session, never a display
                        // title or an "allow always" choice. The host validates arguments.
                        if (operation == "session/request_permission")
                            Send(new {jsonrpc="2.0",id=requestId,result=Permission(p)});
                        else Send(new {jsonrpc="2.0",id=requestId,error=new {code=-32601,message="Unsupported client capability"}});
                    } else if (operation == "session/update" && session!=null && session==Str(p,"sessionId")) {
                        var update = Get(p,"update");
                        var block = Get(update,"content");
                        if (Str(update,"sessionUpdate")=="agent_message_chunk" && Str(block,"type")=="text") {
                            reply.Append(Str(block,"text"));
                            if (reply.Length > 2000000) throw new InvalidOperationException("AGY 回复过长。");
                        }
                    }
                    continue;
                }
                if (!Object.Equals(Get(msg,"id"),id)) continue;
                var error = Get(msg,"error");
                if (error!=null) {
                    if (Object.Equals(Get(error,"code"),-32000)) throw new ProxyException("PROXY_BROWSER","AGY 需要授权。请在插件外登录。");
                    throw new InvalidOperationException("AGY ACP 请求失败（"+method+" / "+Get(error,"code")+"），请检查模型、登录和版本。");
                }
                return Get(msg,"result");
            }
        }
    }

    internal static string Acp(Process child,string root,CliBridge.Request request,Action check) {
        var catalog = (object[])Json.DeserializeObject(File.ReadAllText(Path.Combine(root,"tools.json"),Utf8));
        var client = new AcpClient {child=child,check=check,
            allowed=new HashSet<string>(catalog.Select(t=>"mcp_comfdex_"+Str(t,"name")),StringComparer.Ordinal)};
        var init = client.Call("initialize",new {protocolVersion=1,clientCapabilities=new {},clientInfo=new {name="comfdex",version="1.0.0"}});
        if (!Object.Equals(Get(init,"protocolVersion"),1)) throw new InvalidOperationException("AGY ACP 版本不兼容。");
        var server = new {name="comfdex",command=Path.Combine(root,"ComfdexCliBridge.exe"),args=new[]{"--mcp"},env=new object[0]};
        var started = client.Call("session/new",new {cwd=Path.Combine(root,"workspace"),mcpServers=new[]{server}});
        string sessionId = client.session = Str(started,"sessionId");
        if (String.IsNullOrEmpty(sessionId)) throw new InvalidOperationException("未能建立 AGY ACP 会话。");
        if (!String.IsNullOrEmpty(request.model)) {
            var models = Get(Get(started,"models"),"availableModels") as object[];
            if (models!=null && !models.Any(m=>Str(m,"modelId")==request.model))
                throw new InvalidOperationException("AGY 当前账号没有这个模型或档位，请重新获取模型。");
            client.Call("session/set_model",new {sessionId,modelId=request.model});
        }
        var prompt = new List<object>{new {type="text",text=request.prompt}};
        if (request.imageCount < 0 || request.imageCount > 32) throw new InvalidDataException();
        if (request.imageCount > 0 && !Object.Equals(Get(Get(Get(init,"agentCapabilities"),"promptCapabilities"),"image"),true))
            throw new InvalidOperationException("当前 AGY ACP 版本不支持附图。");
        for(int i=0;i<request.imageCount;i++) {
            check();
            prompt.Add(new {type="image",mimeType="image/png",data=Convert.ToBase64String(File.ReadAllBytes(Path.Combine(root,i+".png")))});
        }
        var result = client.Call("session/prompt",new {sessionId,prompt});
        if (Str(result,"stopReason")!="end_turn") throw new InvalidOperationException("AGY 未正常完成本轮任务，请核对执行记录。");
        var text = client.reply.ToString().Trim();
        if (text.Length == 0 && client.denied) throw new InvalidOperationException("已拦截 AGY 对本轮 Comfdex 工具以外的权限请求。");
        if (text.Length == 0) throw new InvalidOperationException("AGY ACP 未返回最终答复。");
        return text;
    }
}
