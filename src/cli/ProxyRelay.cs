using System;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Collections.Generic;
using System.Web.Script.Serialization;

// UXP does not expose a per-request proxy. Carry the request over authenticated
// loopback, without serializing API keys, prompts or image data to a staging file.
internal static class ProxyRelay
{
    public sealed class Envelope
    {
        public string url { get; set; }
        public string method { get; set; }
        public Dictionary<string,string> headers { get; set; }
    }
    static readonly string Key = Guid.NewGuid().ToString("N") + Guid.NewGuid().ToString("N");
    static int active;

    public static void Listen(string proxy, string root)
    {
        var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.ExclusiveAddressUse = true;
        listener.Start();
        string ready = Path.Combine(root, "ready.json");
        try {
            int port = ((IPEndPoint)listener.LocalEndpoint).Port;
            File.WriteAllText(ready + ".tmp", new JavaScriptSerializer().Serialize(new {port, key = Key}));
            File.Move(ready + ".tmp", ready);
            DateTime last = DateTime.UtcNow;
            while (File.Exists(ready) && !File.Exists(Path.Combine(root, "cancel"))) {
                if (listener.Pending() && Volatile.Read(ref active) < 16) {
                    var client = listener.AcceptTcpClient();
                    Interlocked.Increment(ref active);
                    Task.Run(delegate {
                        try { using (client) Forward(client, proxy); }
                        catch { /* closed client or malformed loopback request */ }
                        finally { Interlocked.Decrement(ref active); }
                    });
                } else Thread.Sleep(40);
                if (Volatile.Read(ref active) > 0) last = DateTime.UtcNow;
                if ((DateTime.UtcNow - last).TotalMinutes > 10) break;
            }
        } finally {
            listener.Stop();
            File.Delete(ready);
        }
    }

    static string Header(string value) {
        if (value == null || value.IndexOfAny(new [] {'\r','\n','\0'}) >= 0) throw new InvalidDataException();
        return value;
    }
    static void Send(Stream stream, string text) {
        byte[] data = Encoding.ASCII.GetBytes(text);
        stream.Write(data, 0, data.Length);
    }
    static void Forward(TcpClient client, string proxy) {
        client.NoDelay = true;
        client.ReceiveTimeout = 15000;
        client.SendTimeout = 60000;
        var local = client.GetStream();
        var buffer = new byte[65536];
        int n = 0;
        while (true) {
            int b = local.ReadByte();
            if (b < 0 || n == buffer.Length) return;
            buffer[n++] = (byte)b;
            if (n >= 4 && b == 10 && buffer[n-2] == 13 && buffer[n-3] == 10 && buffer[n-4] == 13) break;
        }
        var lines = Encoding.ASCII.GetString(buffer, 0, n).Split(new[]{"\r\n"},StringSplitOptions.RemoveEmptyEntries);
        if (lines[0] != "POST /request HTTP/1.1") return;
        var fields = new Dictionary<string,string>(StringComparer.OrdinalIgnoreCase);
        for (int i=1; i<lines.Length; i++) {
            int colon = lines[i].IndexOf(':');
            if (colon <= 0) return;
            string key = lines[i].Substring(0,colon).Trim();
            string val = lines[i].Substring(colon+1).Trim();
            if (fields.ContainsKey(key)) {
                string lower = key.ToLowerInvariant();
                if (lower == "x-comfdex-key" || lower == "x-comfdex-request" || lower == "content-length" || lower == "transfer-encoding" || lower == "origin") return;
            }
            fields[key] = val;
        }
        if (!fields.ContainsKey("X-Comfdex-Key") || fields["X-Comfdex-Key"] != Key ||
            !fields.ContainsKey("X-Comfdex-Request") ||
            fields.ContainsKey("Transfer-Encoding") || fields.ContainsKey("Origin") && fields["Origin"] != "null") return;
        int length = fields.ContainsKey("Content-Length") ? Int32.Parse(fields["Content-Length"]) : 0;
        if (length < 0 || length > 256 * 1024 * 1024) return;
        if (fields.ContainsKey("Expect")) Send(local, "HTTP/1.1 100 Continue\r\n\r\n");
        var meta = new JavaScriptSerializer().Deserialize<Envelope>(Uri.UnescapeDataString(fields["X-Comfdex-Request"]));
        if (meta == null || String.IsNullOrEmpty(meta.url) || (meta.method != "GET" && meta.method != "POST")) return;
        var destination = new Uri(meta.url);
        var route = new FixedProxy(proxy, destination);
        var request = (HttpWebRequest)WebRequest.Create(destination);
        request.Proxy = route;
        request.Method = meta.method;
        request.AllowAutoRedirect = false;
        request.AutomaticDecompression = DecompressionMethods.Deflate | DecompressionMethods.GZip;
        request.ReadWriteTimeout = request.Timeout = 600000;
        request.UserAgent = "Comfdex";
        if (meta.headers != null) foreach (var pair in meta.headers) {
            var value = Header(pair.Value);
            switch (pair.Key.ToLowerInvariant()) {
                case "content-type": request.ContentType = value; break;
                case "user-agent": request.UserAgent = value; break;
                case "accept": request.Accept = value; break;
                case "authorization": case "x-goog-api-key": case "accept-language":
                case "x-github-api-version": request.Headers.Add(pair.Key, value); break;
                default: return;
            }
        }
        using (var monitor = new Timer(delegate {
            try { if (client.Client.Poll(0, SelectMode.SelectRead) && client.Client.Available == 0) request.Abort(); }
            catch { request.Abort(); }
        },null,500,500)) {
            try {
                if (meta.method == "POST") {
                    request.ContentLength = length;
                    request.AllowWriteStreamBuffering = false;
                    using (var body = request.GetRequestStream()) {
                        while (length > 0) {
                            int count = local.Read(buffer, 0, Math.Min(length,buffer.Length));
                            if (count <= 0) throw new EndOfStreamException();
                            body.Write(buffer,0,count);
                            length -= count;
                        }
                    }
                }
                HttpWebResponse response;
                try { response = (HttpWebResponse)request.GetResponse(); }
                catch (WebException ex) {
                    response = ex.Response as HttpWebResponse;
                    if (response == null) throw;
                }
                using (response)
                using (var source = response.GetResponseStream()) {
                    // Never let the local HTTP client follow an upstream redirect.
                    Send(local, "HTTP/1.1 200 OK\r\nConnection: close\r\nTransfer-Encoding: chunked\r\nCache-Control: no-store\r\n" +
                        "X-Comfdex-Status: " + (int)response.StatusCode + "\r\nContent-Type: " +
                        Header(response.ContentType ?? "application/octet-stream") + "\r\n" +
                        (response.Headers["Location"] == null ? "" : "Location: " + Header(response.Headers["Location"]) + "\r\n") + "\r\n");
                    int count;
                    while ((count = source.Read(buffer,0,buffer.Length)) > 0) {
                        Send(local, count.ToString("X") + "\r\n");
                        local.Write(buffer,0,count);
                        Send(local,"\r\n");
                    }
                    Send(local,"0\r\n\r\n");
                }
            } finally { request.Abort(); }
        }
    }
}
