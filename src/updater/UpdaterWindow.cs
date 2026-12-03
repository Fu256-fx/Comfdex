using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;

namespace ComfdexUpdate {
  internal sealed class UpdaterWindow : Form {
    private readonly Label heading = new Label();
    private readonly Label message = new Label();
    private readonly ProgressBar progress = new ProgressBar();
    private readonly Button secondaryAction = new Button();
    private readonly Button action = new Button();
    private readonly Button cancel = new Button();
    private readonly CancellationTokenSource cancellation = new CancellationTokenSource();
    private readonly UpdateEngine engine;
    private readonly Mutex updateMutex;
    private readonly System.Windows.Forms.Timer heartbeatTimer = new System.Windows.Forms.Timer();
    private bool finished, installing, handedOff, mutexReleased;
    private string actionKind;

    internal bool MutexReleased { get { return mutexReleased; } }

    private void ReleaseMutexIfOwned() {
      if (mutexReleased || updateMutex == null) return;
      mutexReleased = true;
      try { updateMutex.ReleaseMutex(); } catch { }
    }

    [STAThread]
    private static void Main() {
      Application.EnableVisualStyles();
      Application.SetCompatibleTextRenderingDefault(false);
      string work = AppDomain.CurrentDomain.BaseDirectory;
      UpdateRequest request = null;
      try {
        request = new JavaScriptSerializer().Deserialize<UpdateRequest>(File.ReadAllText(Path.Combine(work, "request.json"), Encoding.UTF8));
        var engine = new UpdateEngine(work, request);
        engine.ValidateRequest();
        string lockKey = (engine.PluginTarget ?? "") + "|" + (engine.DesktopTarget ?? "");
        string name = "Local\\ComfdexUpdate-" + UpdateEngine.Hash(Encoding.UTF8.GetBytes(lockKey.ToLowerInvariant())).Substring(0, 32);
        using (var mutex = new Mutex(false, name)) {
          bool owns;
          try { owns = mutex.WaitOne(5000); } catch (AbandonedMutexException) { owns = true; }
          if (!owns) {
            UpdateEngine.WriteTerminalStatus(work, request.version, "failed", "已有另一个更新窗口正在运行，请先查看或关闭原窗口后重试。");
            MessageBox.Show("自动更新已在进行，请查看已打开的更新窗口。", "Comfdex 更新", MessageBoxButtons.OK, MessageBoxIcon.Information);
            return;
          }
          var window = new UpdaterWindow(engine, mutex);
          try { Application.Run(window); }
          finally { if (!window.MutexReleased) { try { mutex.ReleaseMutex(); } catch { } } }
        }
      } catch (Exception error) {
        try {
          if (request != null && File.Exists(Path.Combine(work, "request.json"))) {
            UpdateEngine.VersionOf(request.version);
            UpdateEngine.WriteTerminalStatus(work, request.version, "failed", "更新未完成：" + error.Message);
          }
        } catch { }
        MessageBox.Show(error.Message, "Comfdex 更新未完成", MessageBoxButtons.OK, MessageBoxIcon.Warning);
      }
    }

    private UpdaterWindow(UpdateEngine value, Mutex updateMutex) {
      engine = value;
      this.updateMutex = updateMutex;
      Text = "Comfdex 自动更新";
      ClientSize = new Size(500, 236);
      FormBorderStyle = FormBorderStyle.FixedDialog;
      MaximizeBox = false;
      StartPosition = FormStartPosition.CenterScreen;
      Font = new Font("Microsoft YaHei UI", 9);
      heading.Text = "更新至 Comfdex " + engine.Request.version;
      heading.Font = new Font(Font.FontFamily, 13, FontStyle.Bold);
      heading.SetBounds(24, 20, 452, 30);
      message.SetBounds(24, 62, 452, 70);
      message.Text = "正在准备自动更新…";
      progress.SetBounds(24, 144, 452, 16);
      secondaryAction.SetBounds(94, 184, 130, 30);
      secondaryAction.Visible = false;
      action.SetBounds(234, 184, 138, 30);
      action.Visible = false;
      cancel.Text = "取消更新";
      cancel.SetBounds(382, 184, 94, 30);
      cancel.Click += delegate { if (finished) Close(); else cancellation.Cancel(); };
      secondaryAction.Click += delegate {
        try {
          Process.Start(new ProcessStartInfo(engine.RestartPhotoshopPath) { UseShellExecute = true });
        } catch {
          message.Text = "更新已完成，请从平时的入口打开 Photoshop。";
        }
      };
      action.Click += delegate {
        if (actionKind == "elevate") {
          try {
            heartbeatTimer.Stop();
            ReleaseMutexIfOwned();
            Process.Start(new ProcessStartInfo(Application.ExecutablePath) { UseShellExecute = true, Verb = "runas", WorkingDirectory = AppDomain.CurrentDomain.BaseDirectory });
            handedOff = true; finished = true; Close();
          } catch {
            message.Text = "管理员授权未完成，可重试或取消。";
            heartbeatTimer.Start();
          }
        } else if (actionKind == "restart-desktop") {
          try {
            var info = new ProcessStartInfo(engine.RestartDesktopPath) {
              UseShellExecute = true,
              WorkingDirectory = Path.GetDirectoryName(engine.RestartDesktopPath),
              Arguments = engine.RestartDesktopArguments ?? "",
            };
            Process.Start(info);
            Close();
          } catch {
            message.Text = "更新已完成，请使用桌面版快捷方式重新打开 Comfdex。";
          }
        } else if (actionKind == "restart-photoshop") {
          try { Process.Start(new ProcessStartInfo(engine.RestartPhotoshopPath) { UseShellExecute = true }); Close(); }
          catch { message.Text = "更新已完成，请从平时的入口打开 Photoshop。"; }
        }
      };
      Controls.AddRange(new Control[] { heading, message, progress, secondaryAction, action, cancel });
      engine.OnStatus = delegate(UpdateStatus status) {
        if (!IsDisposed) BeginInvoke((Action)delegate {
          installing = status.phase == "installing";
          message.Text = status.message;
          progress.Value = Math.Max(0, Math.Min(100, status.percent));
          cancel.Enabled = !installing;
        });
      };
      heartbeatTimer.Interval = 5000;
      heartbeatTimer.Tick += delegate {
        if (!finished || (actionKind == "elevate" && !handedOff)) engine.TouchStatus();
        else heartbeatTimer.Stop();
      };
      FormClosing += delegate(object sender, FormClosingEventArgs args) {
        if (installing) { args.Cancel = true; return; }
        if (finished && actionKind == "elevate" && !handedOff) engine.Report("cancelled", "管理员授权已取消，原有安装未改动。", 0);
        if (!finished) { cancellation.Cancel(); args.Cancel = true; }
      };
      FormClosed += delegate {
        heartbeatTimer.Stop();
        heartbeatTimer.Dispose();
        ReleaseMutexIfOwned();
      };
      Shown += async delegate {
        try { TopMost = true; TopMost = false; BringToFront(); Activate(); } catch { }
        heartbeatTimer.Start();
        await RunUpdate();
      };
    }

    private async Task RunUpdate() {
      try {
        await Task.Run(() => engine.Run(cancellation.Token));
        finished = true;
        bool hasDesktop = !String.IsNullOrEmpty(engine.RestartDesktopPath) && File.Exists(engine.RestartDesktopPath);
        bool hasPs = !String.IsNullOrEmpty(engine.RestartPhotoshopPath) && File.Exists(engine.RestartPhotoshopPath);
        if (hasDesktop) {
          actionKind = "restart-desktop";
          action.Text = "打开桌面版";
          action.Visible = true;
          if (hasPs) {
            secondaryAction.Text = "打开 Photoshop";
            secondaryAction.Visible = true;
          }
        } else if (hasPs) {
          actionKind = "restart-photoshop";
          action.Text = "打开 Photoshop";
          action.Visible = true;
        }
      } catch (NeedElevationException error) {
        message.Text = error.Message;
        engine.Report("waiting", error.Message, 0);
        actionKind = "elevate"; action.Text = "授权安装"; action.Visible = true;
        finished = true;
      } catch (OperationCanceledException) {
        engine.Report("cancelled", "更新已取消，原有安装未改动。", 0);
        finished = true;
      } catch (Exception error) {
        engine.Report("failed", "更新未完成：" + error.Message, 0);
        finished = true;
      } finally {
        installing = false;
        cancel.Enabled = true;
        cancel.Text = "关闭";
        if (actionKind != "elevate") {
          heartbeatTimer.Stop();
          ReleaseMutexIfOwned();
        }
      }
    }
  }
}
