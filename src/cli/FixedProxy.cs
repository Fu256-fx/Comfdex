using System;
using System.Diagnostics;
using System.Linq;
using System.Net;
using System.Net.Sockets;
using System.Text.RegularExpressions;

internal sealed class ProxyException : Exception
{
    public readonly string Code;
    public ProxyException(string code, string message) : base(message) { Code = code; }
}

// Never consult Windows proxy settings, PAC files, bypass lists or NO_PROXY.
// .NET Framework can bypass IWebProxy for loopback targets before IsBypassed.
internal sealed class FixedProxy : IWebProxy
{
    readonly Uri proxy;
    public FixedProxy(string address, Uri destination)
    {
        proxy = ValidateAddress(address);
        if (destination.IsLoopback ||
            (destination.Scheme != "https" && destination.Scheme != "http") ||
            destination.UserInfo.Length != 0 ||
            (destination.Host == proxy.Host && destination.Port == proxy.Port))
            throw new ProxyException("PROXY_INVALID", "此目标不能通过独立代理访问。");
    }

    public static Uri ValidateAddress(string address)
    {
        if (String.IsNullOrEmpty(address)) throw new ProxyException("PROXY_REQUIRED", "请先启用独立代理。");
        if (!Regex.IsMatch(address, @"\Ahttp://[a-zA-Z0-9.-]+:[0-9]{1,5}\z"))
            throw new ProxyException("PROXY_INVALID", "代理地址无效，已阻止请求。");
        Uri uri;
        if (!Uri.TryCreate(address, UriKind.Absolute, out uri) || uri.Port < 1 || uri.Port > 65535)
            throw new ProxyException("PROXY_INVALID", "代理地址无效，已阻止请求。");
        return uri;
    }

    // Fail closed before spawning any CLI process if the configured proxy port is offline.
    public static void RequireReachable(string address, int timeoutMs = 2500)
    {
        var uri = ValidateAddress(address);
        try
        {
            using (var client = new TcpClient())
            {
                var connect = client.BeginConnect(uri.Host, uri.Port, null, null);
                if (!connect.AsyncWaitHandle.WaitOne(timeoutMs) || !client.Connected)
                    throw new ProxyException("PROXY_FAILED", "代理连接失败（" + address + "），已阻止 CLI 运行。");
                client.EndConnect(connect);
            }
        }
        catch (ProxyException) { throw; }
        catch
        {
            throw new ProxyException("PROXY_FAILED", "代理连接失败（" + address + "），已阻止 CLI 运行。");
        }
    }

    // Apply proxy env vars strictly to the child CLI process without touching OS or Photoshop settings.
    public static void ApplyToEnvironment(ProcessStartInfo start, string address, string engine, string root, bool catalog)
    {
        var uri = ValidateAddress(address);
        string canonical = "http://" + uri.Host + ":" + uri.Port;
        foreach (string key in start.Environment.Keys.ToArray()) {
            if (Regex.IsMatch(key, @"(?i)^(?:OPENAI_(?:BASE_URL|API_BASE)|CODEX_(?:HOME|API_BASE_URL|PROXY.*)|ANTHROPIC_(?:BASE_URL|GATEWAY_URL)|CLAUDE_CONFIG_DIR|CLAUDE_CODE_(?:USE_.*|.*BASE_URL|.*PROXY.*)|AGY_LLM_GATEWAY_.*|ANTIGRAVITY_(?:GEMINI_DIR|APP_DATA_DIR|CONFIG_REL_DIR|OPEN_URL)|GOOGLE_GEMINI_BASE_URL|GEMINI_API_BASE_URL|NODE_OPTIONS)$"))
                start.Environment.Remove(key);
        }
        if (engine == "agy") {
            start.Environment["USERPROFILE"] = start.Environment["HOME"] = root;
            start.Environment["AGY_CLI_DISABLE_AUTO_UPDATE"] = "1";
            start.Environment["AGY_CLI_NONINTERACTIVE_HEADLESS"] = "1";
            start.Environment["ANTIGRAVITY_REMOTE_OOB_AUTH"] = "1";
        }
        if (engine == "claude") start.Environment["CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"] = "1";
        // app-server lacks exec's --ignore-user-config. Never copy user credentials.
        if (engine == "codex" && catalog) start.Environment["CODEX_HOME"] = root;
        string[] proxyKeys = { "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "GRPC_PROXY_EXP", "GRPC_PROXY" };
        foreach (string key in proxyKeys)
        {
            start.Environment.Remove(key);
            start.Environment[key] = canonical;
        }
        start.Environment["NODE_USE_ENV_PROXY"] = "1";
        start.Environment["NO_GRPC_PROXY"] = "localhost,127.0.0.1,::1";
        start.Environment.Remove("NO_PROXY");
        start.Environment["NO_PROXY"] = "localhost,127.0.0.1,::1";
    }

    public Uri GetProxy(Uri destination) { return proxy; }
    public bool IsBypassed(Uri destination) { return false; }
    public ICredentials Credentials { get; set; }
}
