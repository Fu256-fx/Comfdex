using System;
using System.Collections.Generic;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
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
        private const string NativeModulePath = "/extensions/comfdex_client/native-window.js";
        private const string NativeChannel = "comfdex:native-window:v1";
        private readonly string folder = AppDomain.CurrentDomain.BaseDirectory;
        private readonly JavaScriptSerializer json = new JavaScriptSerializer();
        private readonly WebView2 view = new WebView2();
        private readonly Timer pump = new Timer { Interval = 75 };
        private string mail;
        private Uri editor;
        private byte[] module;
        private long messageNumber;
        private bool ready;
        private bool windowMode;
        private bool failed;

        [DllImport("dwmapi.dll")]
        private static extern int DwmSetWindowAttribute(IntPtr hwnd, int attribute, ref int value, int size);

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
            FormClosed += delegate
            {
                pump.Dispose();
                if (!windowMode || failed || mail == null) return;
                try
                {
                    WriteMessage(json.Serialize(new { channel = NativeChannel, type = "window-closed" }));
                    WriteStatus("closed");
                }
                catch (IOException) { }
                catch (UnauthorizedAccessException) { }
            };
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
            if (phase == "failed") failed = true;
            var destination = Path.Combine(folder, "status.json");
            var temporary = destination + ".tmp";
            File.WriteAllText(temporary, json.Serialize(
                new { phase = phase, detail = detail }), new UTF8Encoding(false));
            if (File.Exists(destination)) File.Replace(temporary, destination, null);
            else File.Move(temporary, destination);
        }

        private static string ReadString(IDictionary<string, object> data, string key, string fallback = null)
        {
            object value;
            return data.TryGetValue(key, out value) ? value as string ?? fallback : fallback;
        }

        private static int ReadSize(IDictionary<string, object> data, string key, int fallback)
        {
            object value;
            return data.TryGetValue(key, out value) && value is int && (int)value > 0 ? (int)value : fallback;
        }

        private static bool IsStudioPath(string value)
        {
            return value.Length <= 1024 && !value.Contains("..") &&
                Regex.IsMatch(value, @"\A/(extensions|comfdex)/(?:[A-Za-z0-9_~.-]+/)*[A-Za-z0-9_~.-]+/?\z") &&
                Array.IndexOf(value.Split('/'), ".") == -1;
        }

        private void Theme(string background, bool dark)
        {
            var color = Regex.IsMatch(background ?? "", @"\A#[0-9a-fA-F]{6}\z")
                ? ColorTranslator.FromHtml(background) : Color.FromArgb(17, 20, 27);
            BackColor = color;
            view.DefaultBackgroundColor = color;
            var value = dark ? 1 : 0;
            try
            {
                if (DwmSetWindowAttribute(Handle, 20, ref value, sizeof(int)) != 0)
                    DwmSetWindowAttribute(Handle, 19, ref value, sizeof(int));
            }
            catch (DllNotFoundException) { }
            catch (EntryPointNotFoundException) { }
        }

        private void ConfigureWindow(Dictionary<string, object> request)
        {
            var work = Screen.FromPoint(Cursor.Position).WorkingArea;
            var width = Math.Min(work.Width, Math.Max(880, ReadSize(request, "width", 1280)));
            var height = Math.Min(work.Height, Math.Max(580, ReadSize(request, "height", 840)));
            FormBorderStyle = FormBorderStyle.Sizable;
            ShowInTaskbar = true;
            Text = ReadString(request, "title", "Comfdex Studio");
            MinimumSize = new Size(Math.Min(880, work.Width), Math.Min(580, work.Height));
            Bounds = new Rectangle(work.X + (work.Width - width) / 2, work.Y + (work.Height - height) / 2, width, height);
            var background = ReadString(request, "themeBg", "#11141b");
            if (!Regex.IsMatch(background, @"\A#[0-9a-fA-F]{6}\z")) background = "#11141b";
            Environment.SetEnvironmentVariable("WEBVIEW2_DEFAULT_BACKGROUND_COLOR", "FF" + background.Substring(1));
            object dark;
            Theme(background, !request.TryGetValue("dark", out dark) || !Equals(dark, false));
        }

        private async void Start(object sender, EventArgs args)
        {
            try
            {
                json.MaxJsonLength = 16 * 1024 * 1024;
                var request = json.Deserialize<Dictionary<string, object>>(
                    File.ReadAllText(Path.Combine(folder, "request.json")));
                var origin = ReadString(request, "origin", "");
                var target = new Uri(origin, UriKind.Absolute);
                var token = ReadString(request, "token", "");
                var mode = ReadString(request, "mode", "headless");
                windowMode = mode == "window";
                if ((mode != "headless" && !windowMode) || target.Scheme != "http" ||
                    (target.Host != "127.0.0.1" && !(windowMode && target.Host == "localhost")) ||
                    (windowMode && (!Regex.IsMatch(origin, @"\Ahttp://(127\.0\.0\.1|localhost):[0-9]{1,5}/?\z") || target.Port == 0)) ||
                    target.AbsolutePath != "/" || target.Query.Length != 0 ||
                    target.Fragment.Length != 0 || target.UserInfo.Length != 0 ||
                    !Regex.IsMatch(token, @"\A[0-9a-f-]{36}\z"))
                    throw new InvalidDataException("Invalid ComfyUI runtime target.");
                var studioPath = ReadString(request, "studioPath");
                if (windowMode && request.ContainsKey("studioPath") && (studioPath == null || !IsStudioPath(studioPath)))
                    throw new InvalidDataException("Invalid ComfyUI studio path.");
                editor = new Uri(target, windowMode ? (studioPath ?? "/") : "/?comfdex_client=" + token);
                mail = Path.Combine(folder, "messages");
                module = File.ReadAllBytes(Path.Combine(folder, windowMode ? "native-window.js" : "runtime.js"));
                if (windowMode) ConfigureWindow(request);
                pump.Start();

                var browserArgs = "--disable-background-timer-throttling --disable-renderer-backgrounding";
                // Chromium's proxy bypass permits only this host and port. A
                // closed local proxy blocks other network connections, including
                // WebSockets that do not raise WebResourceRequested.
                if (windowMode) browserArgs += " --proxy-server=127.0.0.1:1 --proxy-bypass-list=\"<-loopback>;" + target.Host + ":" + target.Port + "\"";
                var options = new CoreWebView2EnvironmentOptions(browserArgs);
                var environment = await CoreWebView2Environment.CreateAsync(
                    null, Path.Combine(folder, "browser"), options);
                await view.EnsureCoreWebView2Async(environment);
                if (IsDisposed) return;
                var browser = view.CoreWebView2;
                browser.Settings.AreDefaultContextMenusEnabled = windowMode;
                browser.Settings.AreDevToolsEnabled = false;
                browser.Settings.IsGeneralAutofillEnabled = false;
                browser.Settings.IsPasswordAutosaveEnabled = false;
                browser.NavigationStarting += (s, e) =>
                {
                    e.Cancel = windowMode ? !AllowedUrl(e.Uri) : e.Uri != editor.AbsoluteUri;
                    if (!e.Cancel && windowMode) ready = false;
                };
                if (windowMode) browser.FrameNavigationStarting += (s, e) => e.Cancel = !AllowedUrl(e.Uri) && e.Uri != "about:blank";
                browser.NewWindowRequested += (s, e) => e.Handled = true;
                browser.DownloadStarting += (s, e) => e.Cancel = true;
                browser.PermissionRequested += (s, e) => e.State = CoreWebView2PermissionState.Deny;
                browser.AddWebResourceRequestedFilter("*", CoreWebView2WebResourceContext.All,
                    CoreWebView2WebResourceRequestSourceKinds.All);
                browser.WebResourceRequested += ReadResource;
                browser.WebMessageReceived += Receive;
                browser.NavigationCompleted += (s, e) =>
                {
                    if (e.IsSuccess || (windowMode && e.WebErrorStatus == CoreWebView2WebErrorStatus.OperationCanceled)) return;
                    WriteStatus("failed", e.WebErrorStatus.ToString());
                    Close();
                };
                var virtualPath = windowMode ? NativeModulePath : ModulePath;
                var locationCheck = windowMode ? "location.origin === " + json.Serialize(target.GetLeftPart(UriPartial.Authority))
                    : "location.href === " + json.Serialize(editor.AbsoluteUri);
                await browser.AddScriptToExecuteOnDocumentCreatedAsync(
                    "if (window === top && " + locationCheck + ") {" +
                    "document.addEventListener('DOMContentLoaded', () => {" +
                    "const script = document.createElement('script'); " + (windowMode ? "" : "script.type = 'module'; ") +
                    "script.onerror = () => chrome.webview.postMessage('comfdex-runtime-unavailable'); " +
                    "script.src = " + json.Serialize(virtualPath) + "; document.head.appendChild(script);" +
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
            return (source.Scheme == editor.Scheme || (windowMode && source.Scheme == "ws")) && source.Host == editor.Host &&
                source.Port == editor.Port && source.UserInfo.Length == 0;
        }

        private static bool RebootPath(Uri source)
        {
            if (Regex.IsMatch(source.AbsolutePath, "%25|%2e|%2f|%5c", RegexOptions.IgnoreCase)) return true;
            var path = Regex.Replace(Uri.UnescapeDataString(source.AbsolutePath), "/+", "/");
            return Regex.IsMatch(path, @"/manager/reboot(?:/|$)", RegexOptions.IgnoreCase);
        }

        private bool AllowedUrl(string value)
        {
            Uri source;
            return Uri.TryCreate(value, UriKind.Absolute, out source) && source.Scheme == "http" &&
                SameOrigin(source) && !RebootPath(source);
        }

        private void ReadResource(object sender, CoreWebView2WebResourceRequestedEventArgs args)
        {
            var request = args.Request;
            var source = new Uri(request.Uri);
            if (source.Scheme == "data" || source.Scheme == "blob") return;
            var environment = view.CoreWebView2.Environment;
            // Backend mutations, including prompt submission, use the Comfdex host client.
            var readOnly = request.Method == "GET" || request.Method == "HEAD";
            var allowedMethod = readOnly || (windowMode && (request.Method == "POST" || request.Method == "PUT" || request.Method == "DELETE"));
            if (!SameOrigin(source) || !allowedMethod || (windowMode ? RebootPath(source) :
                source.AbsolutePath.TrimEnd('/').EndsWith("/manager/reboot", StringComparison.OrdinalIgnoreCase)))
            {
                args.Response = environment.CreateWebResourceResponse(null, 403, "Forbidden", "");
                return;
            }
            if (source.AbsolutePath == (windowMode ? NativeModulePath : ModulePath))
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
                if (windowMode) Opacity = 1;
                return;
            }
            if (args.WebMessageAsJson == "\"comfdex-runtime-unavailable\"")
            {
                WriteStatus("failed", "The ComfyUI frontend could not load the client runtime.");
                Close();
                return;
            }
            if (!ready || (windowMode && args.WebMessageAsJson.Length > 8 * 1024 * 1024)) return;
            WriteMessage(args.WebMessageAsJson);
        }

        private void WriteMessage(string payload)
        {
            var destination = Path.Combine(mail, "out-" + (++messageNumber).ToString("D12") + ".json");
            File.WriteAllText(destination + ".tmp", payload, new UTF8Encoding(false));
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
                    var content = File.ReadAllText(payload);
                    if (windowMode)
                    {
                        var command = json.Deserialize<Dictionary<string, object>>(content);
                        var type = ReadString(command, "type");
                        if (type == "focus")
                        {
                            if (WindowState == FormWindowState.Minimized) WindowState = FormWindowState.Normal;
                            Activate();
                        }
                        else if (type == "close") { Close(); return; }
                        else
                        {
                            object data;
                            if (type == "theme" && command.TryGetValue("theme", out data) && data is Dictionary<string, object>)
                            {
                                var palette = (Dictionary<string, object>)data;
                                object dark;
                                Theme(ReadString(palette, "background"), !palette.TryGetValue("dark", out dark) || !Equals(dark, false));
                            }
                            view.CoreWebView2.PostWebMessageAsJson(content);
                        }
                    }
                    else view.CoreWebView2.PostWebMessageAsJson(content);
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
