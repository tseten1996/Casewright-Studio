using System;
using System.Diagnostics;
using System.IO;
using System.Windows.Forms;

class Launcher
{
    static int Main()
    {
        try
        {
            string root = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "resources");
            var start = new ProcessStartInfo(Path.Combine(root, "node.exe"), "main.js")
            {
                WorkingDirectory = root,
                UseShellExecute = false,
                CreateNoWindow = true
            };
            start.EnvironmentVariables["CASEWRIGHT_DESKTOP"] = "1";
            start.EnvironmentVariables["PLAYWRIGHT_BROWSERS_PATH"] = Path.Combine(root, "browsers");
            using (var studio = Process.Start(start))
            {
                studio.WaitForExit();
                if (studio.ExitCode == 0) return 0;
            }
        }
        catch (System.ComponentModel.Win32Exception) { }
        MessageBox.Show("Could not open Studio. Check that the complete resources folder is beside the app.",
            "Casewright Studio", MessageBoxButtons.OK, MessageBoxIcon.Error);
        return 1;
    }
}
