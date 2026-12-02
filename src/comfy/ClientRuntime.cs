using System;
using System.Collections.Generic;
using System.Drawing;
using System.IO;
using System.Text;
using System.Text.RegularExpressions;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace Comfdex
{
    internal sealed class ClientRuntime : Form
    {
        private const string ModulePath = "/extensions/comfdex_client/runtime.js";
        private readonly string folder = AppDomain.CurrentDomain.BaseDirectory;
        private readonly JavaScriptSerializer json = new JavaScriptSerializer();
        private readonly WebView2 view = new WebView2();
        private readonly Timer pump = new Timer { Interval = 75 };
        private string mail;
        private Uri editor;
        private byte[] module;
        private long messageNumber;
        private bool ready;

        private ClientRuntime()
        {
            ShowInTaskbar = false;
            FormBorderStyle = FormBorderStyle.None;
            Opacity = 0;
            StartPosition = FormStartPosition.Manual;
            Location = new Point(-24000, -24000);
            Size = new Size(960, 720);
            view.Dock = DockStyle.Fill;
            Controls.Add(view);
            Shown += Start;
            pump.Tick += Poll;
            FormClosed += delegate { pump.Dispose(); };
        }

        [STAThread]
        private static void Main()
        {
            Application.EnableVisualStyles();
            using (var window = new ClientRuntime())
                Application.Run(window);
        }

        private void WriteStatus(string phase, string detail = null)
        {
            var destination = Path.Combine(folder, "status.json");
            var temporary = destination + ".tmp";
            File.WriteAllText(temporary, json.Serialize(
                new { phase = phase, detail = detail }), new UTF8Encoding(false));
            if (File.Exists(destination)) File.Replace(temporary, destination, null);
            else File.Move(temporary, destination);
        }

        private async void Start(object sender, EventArgs args)
        {
            try
            {
                var request = json.Deserialize<Dictionary<string, string>>(
                    File.ReadAllText(Path.Combine(folder, "request.json")));
                var target = new Uri(request["origin"], UriKind.Absolute);
                var token = request["token"];
                if (target.Scheme != "http" || target.Host != "127.0.0.1" ||
                    target.AbsolutePath != "/" || target.Query.Length != 0 ||
                    target.Fragment.Length != 0 || target.UserInfo.Length != 0 ||
                    !Regex.IsMatch(token, @"\A[0-9a-f-]{36}\z"))
                    throw new InvalidDataException("Invalid ComfyUI runtime target.");
                editor = new Uri(target, "/?comfdex_client=" + token);
                mail = Path.Combine(folder, "messages");
                module = File.ReadAllBytes(Path.Combine(folder, "runtime.js"));
                pump.Start();

                var options = new CoreWebView2EnvironmentOptions(
                    "--disable-background-timer-throttling --disable-renderer-backgrounding");
                var environment = await CoreWebView2Environment.CreateAsync(
                    null, Path.Combine(folder, "browser"), options);
                await view.EnsureCoreWebView2Async(environment);
                if (IsDisposed) return;
                var browser = view.CoreWebView2;
                browser.Settings.AreDefaultContextMenusEnabled = false;
                browser.Settings.AreDevToolsEnabled = false;
                browser.Settings.IsGeneralAutofillEnabled = false;
                browser.Settings.IsPasswordAutosaveEnabled = false;
                browser.NavigationStarting += (s, e) => e.Cancel = e.Uri != editor.AbsoluteUri;
                browser.NewWindowRequested += (s, e) => e.Handled = true;
                browser.DownloadStarting += (s, e) => e.Cancel = true;
                browser.PermissionRequested += (s, e) => e.State = CoreWebView2PermissionState.Deny;
                browser.AddWebResourceRequestedFilter("*", CoreWebView2WebResourceContext.All,
                    CoreWebView2WebResourceRequestSourceKinds.All);
                browser.WebResourceRequested += ReadResource;
                browser.WebMessageReceived += Receive;
                browser.NavigationCompleted += (s, e) =>
                {
                    if (e.IsSuccess) return;
                    WriteStatus("failed", e.WebErrorStatus.ToString());
                    Close();
                };
                await browser.AddScriptToExecuteOnDocumentCreatedAsync(
                    "if (window === top && location.href === " + json.Serialize(editor.AbsoluteUri) + ") {" +
                    "document.addEventListener('DOMContentLoaded', () => {" +
                    "const script = document.createElement('script'); script.type = 'module'; " +
                    "script.onerror = () => chrome.webview.postMessage('comfdex-runtime-unavailable'); " +
                    "script.src = " + json.Serialize(ModulePath) + "; document.head.appendChild(script);" +
                    "}, {once:true});}");
                browser.Navigate(editor.AbsoluteUri);
            }
            catch (Exception error)
            {
                WriteStatus("failed", error.Message);
                Close();
            }
        }

        private bool SameOrigin(Uri source)
        {
            return source.Scheme == editor.Scheme && source.Host == editor.Host &&
                source.Port == editor.Port && source.UserInfo.Length == 0;
        }

        private void ReadResource(object sender, CoreWebView2WebResourceRequestedEventArgs args)
        {
            var request = args.Request;
            var source = new Uri(request.Uri);
            if (source.Scheme == "data" || source.Scheme == "blob") return;
            var environment = view.CoreWebView2.Environment;
            // Backend mutations, including prompt submission, use the Comfdex host client.
            if (!SameOrigin(source) || (request.Method != "GET" && request.Method != "HEAD") ||
                source.AbsolutePath.TrimEnd('/').EndsWith("/manager/reboot", StringComparison.OrdinalIgnoreCase))
            {
                args.Response = environment.CreateWebResourceResponse(null, 403, "Forbidden", "");
                return;
            }
            if (source.AbsolutePath == ModulePath)
                args.Response = environment.CreateWebResourceResponse(new MemoryStream(module, false),
                    200, "OK", "Content-Type: text/javascript\r\nCache-Control: no-store");
        }

        private void Receive(object sender, CoreWebView2WebMessageReceivedEventArgs args)
        {
            // The editor can update its history URL without leaving this document.
            Uri source;
            if (!Uri.TryCreate(args.Source, UriKind.Absolute, out source) || !SameOrigin(source))
                return;
            if (args.WebMessageAsJson == "\"comfdex-runtime-ready\"")
            {
                ready = true;
                WriteStatus("ready");
                return;
            }
            if (args.WebMessageAsJson == "\"comfdex-runtime-unavailable\"")
            {
                WriteStatus("failed", "The ComfyUI frontend could not load the client runtime.");
                Close();
                return;
            }
            if (!ready) return;
            var destination = Path.Combine(mail, "out-" + (++messageNumber).ToString("D12") + ".json");
            File.WriteAllText(destination + ".tmp", args.WebMessageAsJson, new UTF8Encoding(false));
            File.Move(destination + ".tmp", destination);
        }

        private void Poll(object sender, EventArgs args)
        {
            if (File.Exists(Path.Combine(folder, "stop")) ||
                DateTime.UtcNow - File.GetLastWriteTimeUtc(Path.Combine(folder, "lease")) > TimeSpan.FromSeconds(60))
            {
                Close();
                return;
            }
            if (!ready) return;
            string[] messages = Directory.GetFiles(mail, "in-*.ready");
            Array.Sort(messages, StringComparer.Ordinal);
            foreach (var marker in messages)
            {
                var payload = Path.ChangeExtension(marker, ".json");
                try
                {
                    view.CoreWebView2.PostWebMessageAsJson(File.ReadAllText(payload));
                    File.Delete(marker);
                    File.Delete(payload);
                }
                catch (IOException)
                {
                    // Retry a briefly locked file on the next tick.
                    break;
                }
            }
        }
    }
}
