using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using Microsoft.Win32;

internal static class PhotoshopBridge {
    private sealed class Candidate {
        public int Version;
        public string Program;
        public string ProcessToken;
    }

    [STAThread]
    private static int Main(string[] args) {
        Console.OutputEncoding = new UTF8Encoding(false);
        if (args.Length < 1 || args.Length > 2) return 3;
        object photoshop = null;
        try {
            string expected = args.Length > 1 ? args[1] : "";
            var processes = RunningPhotoshop();
            if (processes.Count == 0) throw new InvalidOperationException("PS_NOT_RUNNING");
            var candidates = new List<Candidate>();
            foreach (string name in Registry.ClassesRoot.GetSubKeyNames()) {
                var version = Regex.Match(name, @"^Photoshop\.Application(?:\.(\d+))?$", RegexOptions.IgnoreCase);
                if (!version.Success) continue;
                using (var identity = Registry.ClassesRoot.OpenSubKey(name + @"\CLSID")) {
                    if (identity == null) continue;
                    using (var server = Registry.ClassesRoot.OpenSubKey(@"CLSID\" + identity.GetValue("") + @"\LocalServer32")) {
                        if (server == null) continue;
                        var command = Regex.Match(Convert.ToString(server.GetValue("")), "^\\s*\"?(.+?\\.exe)\"?(?:\\s|$)", RegexOptions.IgnoreCase);
                        string token;
                        if (command.Success && processes.TryGetValue(command.Groups[1].Value, out token) &&
                            (expected.Length == 0 || expected == token)) {
                            candidates.Add(new Candidate {
                                Version = version.Groups[1].Success ?
                                    int.Parse(version.Groups[1].Value, CultureInfo.InvariantCulture) : 0,
                                Program = name,
                                ProcessToken = token
                            });
                        }
                    }
                }
            }
            if (candidates.Count == 0)
                throw new InvalidOperationException(expected.Length > 0 ? "PS_DOCUMENT_CHANGED" : "PS_COM_REGISTRATION");
            var candidate = candidates.OrderByDescending(item => item.Version).First();
            try { photoshop = Marshal.GetActiveObject(candidate.Program); }
            catch (COMException) {
                // Photoshop versions that lack a Running Object Table entry still
                // accept automation through their registered single-instance server.
                var type = Type.GetTypeFromProgID(candidate.Program, true);
                photoshop = Activator.CreateInstance(type);
            }
            if (!RunningPhotoshop().ContainsValue(candidate.ProcessToken))
                throw new InvalidOperationException("PS_DOCUMENT_CHANGED");
            string script = File.ReadAllText(args[0], Encoding.UTF8);
            photoshop.GetType().InvokeMember("DoJavaScript",
                BindingFlags.InvokeMethod | BindingFlags.OptionalParamBinding, null, photoshop, new object[] { script });
            Console.Write(candidate.ProcessToken);
            return 0;
        } catch (Exception error) {
            Console.Error.Write((error.InnerException ?? error).Message);
            return 1;
        } finally {
            if (photoshop != null && Marshal.IsComObject(photoshop)) Marshal.ReleaseComObject(photoshop);
        }
    }

    private static Dictionary<string, string> RunningPhotoshop() {
        var running = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (var process in Process.GetProcessesByName("Photoshop")) {
            using (process) {
                try {
                    running[process.MainModule.FileName] = process.Id.ToString(CultureInfo.InvariantCulture) +
                        "-" + process.StartTime.ToUniversalTime().Ticks.ToString(CultureInfo.InvariantCulture);
                } catch (InvalidOperationException) {}
                catch (System.ComponentModel.Win32Exception) {}
            }
        }
        return running;
    }
}
