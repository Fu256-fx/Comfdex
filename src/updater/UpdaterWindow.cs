using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Security.Principal;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;

namespace ComfdexUpdate {
  internal sealed class UpdaterWindow : Form {
    private readonly Label heading = new Label();
    private readonly Label message = new Label();
    private readonly ProgressBar progress = new ProgressBar();
    private readonly Button action = new Button();
    private readonly Button cancel = new Button();
    private readonly CancellationTokenSource cancellation = new CancellationTokenSource();
    private readonly UpdateEngine engine;
    private bool finished, installing, handedOff;
    private string actionKind;
    [STAThread] private static void Main() {
      Application.EnableVisualStyles();
      Application.SetCompatibleTextRenderingDefault(false);
      string work = AppDomain.CurrentDomain.BaseDirectory;
      UpdateRequest request = null;
      try {
        request = new JavaScriptSerializer().Deserialize<UpdateRequest>(File.ReadAllText(Path.Combine(work, "request.json")));
        var engine = new UpdateEngine(work, request);
        engine.ValidateRequest();
        string name = "Local\\ComfdexUpdate-" + UpdateEngine.Hash(System.Text.Encoding.UTF8.GetBytes(request.target.ToLowerInvariant())).Substring(0, 32);
        using (var mutex = new Mutex(false, name)) {
          bool owns;
          try { owns = mutex.WaitOne(5000); } catch (AbandonedMutexException) { owns = true; }
          if (!owns) { MessageBox.Show("自动更新已在进行，请查看已打开的更新窗口。", "Comfdex 更新"); return; }
          try { Application.Run(new UpdaterWindow(engine, mutex)); } finally { mutex.ReleaseMutex(); }
        }
      } catch (Exception error) {
        try {
          if (request != null && File.Exists(Path.Combine(work, "request.json"))) {
            UpdateEngine.VersionOf(request.version);
            File.WriteAllText(Path.Combine(work, "status.json"), new JavaScriptSerializer().Serialize(new UpdateStatus { phase = "failed", version = request.version, message = "更新未完成：" + error.Message, percent = 0 }));
          }
        } catch { }
        MessageBox.Show(error.Message, "Comfdex 更新未完成", MessageBoxButtons.OK, MessageBoxIcon.Warning);
      }
    }
    private UpdaterWindow(UpdateEngine value, Mutex updateMutex) {
      engine = value;
      Text = "Comfdex 自动更新";
      ClientSize = new Size(480, 230);
      FormBorderStyle = FormBorderStyle.FixedDialog;
      MaximizeBox = false;
      StartPosition = FormStartPosition.CenterScreen;
      Font = new Font("Microsoft YaHei UI", 9);
      heading.Text = "更新至 Comfdex " + engine.Request.version;
      heading.Font = new Font(Font.FontFamily, 13, FontStyle.Bold);
      heading.SetBounds(24, 20, 435, 30);
      message.SetBounds(24, 64, 430, 65);
      message.Text = "正在准备自动更新…";
      progress.SetBounds(24, 140, 430, 16);
      action.SetBounds(220, 181, 130, 30);
      action.Visible = false;
      cancel.Text = "取消更新";
      cancel.SetBounds(360, 181, 94, 30);
      cancel.Click += delegate { if (finished) Close(); else cancellation.Cancel(); };
      action.Click += delegate {
        if (actionKind == "elevate") {
          try {
            Process.Start(new ProcessStartInfo(Application.ExecutablePath) { UseShellExecute = true, Verb = "runas", WorkingDirectory = AppDomain.CurrentDomain.BaseDirectory });
            // Release the target lock before the elevated process initializes.
            handedOff = true; finished = true; Close();
          } catch { message.Text = "管理员授权未完成，可重试或取消。"; }
        } else if (actionKind == "restart") {
          try { Process.Start(new ProcessStartInfo(engine.RestartPath) { UseShellExecute = true }); Close(); }
          catch { message.Text = "更新已完成，请从平时的入口打开 Photoshop。"; }
        }
      };
      Controls.AddRange(new Control[] { heading, message, progress, action, cancel });
      engine.OnStatus = delegate(UpdateStatus status) {
        if (!IsDisposed) BeginInvoke((Action)delegate {
          installing = status.phase == "installing";
          message.Text = status.message;
          progress.Value = Math.Max(0, Math.Min(100, status.percent));
          cancel.Enabled = !installing;
        });
      };
      FormClosing += delegate(object sender, FormClosingEventArgs args) {
        if (installing) { args.Cancel = true; return; }
        if (finished && actionKind == "elevate" && !handedOff) engine.Report("cancelled", "管理员授权已取消，原插件未改动。", 0);
        if (!finished) { cancellation.Cancel(); args.Cancel = true; }
      };
      Shown += async delegate { await RunUpdate(); };
    }
    private async Task RunUpdate() {
      try {
        await Task.Run(() => engine.Run(cancellation.Token));
        finished = true;
        if (!String.IsNullOrEmpty(engine.RestartPath) && File.Exists(engine.RestartPath)) { actionKind = "restart"; action.Text = "打开 Photoshop"; action.Visible = true; }
      } catch (NeedElevationException error) {
        message.Text = error.Message;
        engine.Report("waiting", error.Message, 0);
        actionKind = "elevate"; action.Text = "授权安装"; action.Visible = true;
        // No files have been changed. The user can approve the normal Windows UAC prompt.
        finished = true;
      } catch (OperationCanceledException) {
        engine.Report("cancelled", "更新已取消，原插件未改动。", 0);
        finished = true;
      } catch (Exception error) {
        engine.Report("failed", "更新未完成：" + error.Message, 0);
        finished = true;
      } finally {
        installing = false;
        cancel.Enabled = true;
        cancel.Text = "关闭";
      }
    }
  }
}
