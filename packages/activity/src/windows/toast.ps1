# Use only the notification types and terminal families chosen by desktop.ts.
Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Threading;
using System.Diagnostics;
using System.Runtime.InteropServices;
public static class PiWindow {
    delegate bool Visit(IntPtr h, IntPtr data);
    [DllImport("user32.dll")] static extern bool EnumWindows(Visit cb, IntPtr data);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
    [DllImport("user32.dll")] static extern bool ShowWindowAsync(IntPtr h, int cmd);
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
    static uint Pid(IntPtr h) { uint id; GetWindowThreadProcessId(h, out id); return id; }
    static string ClassName(IntPtr h) {
        var name = new StringBuilder(256);
        GetClassName(h, name, name.Capacity);
        return name.ToString();
    }
    static string ProcessName(IntPtr h) {
        try { using (var p = Process.GetProcessById((int)Pid(h))) return p.ProcessName.ToLowerInvariant(); }
        catch { return ""; }
    }
    public static bool TerminalInFront() {
        var h = GetForegroundWindow();
        switch (ClassName(h)) {
            case "CASCADIA_HOSTING_WINDOW_CLASS": case "ConsoleWindowClass":
            case "mintty": case "org.wezfurlong.wezterm": return true;
        }
        switch (ProcessName(h)) {
            case "windowsterminal": case "openconsole": case "conhost": case "wezterm-gui":
            case "mintty": case "code": case "code - insiders": case "alacritty":
            case "tabby": case "warp": return true;
        }
        return false;
    }
    static IntPtr target;
    static uint owner;
    static string windowClass;
    public static bool Capture(string terminal) {
        if (terminal == "wezterm-gui") windowClass = "org.wezfurlong.wezterm";
        else if (terminal == "windowsterminal") windowClass = "CASCADIA_HOSTING_WINDOW_CLASS";
        else return false;
        int count = 0;
        EnumWindows(delegate(IntPtr h, IntPtr unused) {
            if (IsWindowVisible(h) && ClassName(h) == windowClass && ProcessName(h) == terminal) {
                count++; target = h; owner = Pid(h);
            }
            return count < 2;
        }, IntPtr.Zero);
        return count == 1 && owner != 0;
    }
    public static ManualResetEvent Done = new ManualResetEvent(false);
    public static bool Activated;
    public static void Dismiss(object toast, object args) { Done.Set(); }
    public static void Click(object toast, object args) {
        try {
            if (Pid(target) != owner || ClassName(target) != windowClass || !IsWindowVisible(target)) return;
            if (IsIconic(target)) ShowWindowAsync(target, 9);
            SetForegroundWindow(target);
            Activated = true;
        } finally { Done.Set(); }
    }
    public static bool InFront() { return GetForegroundWindow() == target; }
}
'@
if (-not $allowFocused -and $operation -ne 'test' -and [PiWindow]::TerminalInFront()) { exit 10 }
Set-PiIdentity
$null = [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType=WindowsRuntime]
$null = [Windows.UI.Notifications.ToastNotification, Windows.UI.Notifications, ContentType=WindowsRuntime]
$null = [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType=WindowsRuntime]
$sender = [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($appId)
# A new, unpackaged AUMID can return E_NOTFOUND until the first Show().
$setting = $sender.Setting
if ($null -ne $setting -and $setting -ne 'Enabled') { exit 11 }
$clickable = [PiWindow]::Capture($terminal)
$xml = [Windows.Data.Xml.Dom.XmlDocument]::new()
$xml.LoadXml('<toast><visual><binding template="ToastGeneric"><text/></binding></visual></toast>')
$binding = $xml.GetElementsByTagName('binding').Item(0)
$null = $binding.FirstChild.AppendChild($xml.CreateTextNode($message))
$toast = [Windows.UI.Notifications.ToastNotification]::new($xml)
if ($clickable) {
    # Windows PowerShell 5.1 cannot use Register-ObjectEvent with WinRT tokens.
    # Bind native delegates; no PowerShell code runs on a callback thread.
    try {
        foreach ($pair in @{ Activated='Click'; Dismissed='Dismiss' }.GetEnumerator()) {
            $eventInfo = $toast.GetType().GetEvent($pair.Key)
            $handler = [Delegate]::CreateDelegate($eventInfo.EventHandlerType, [PiWindow].GetMethod($pair.Value))
            $null = $eventInfo.GetAddMethod().Invoke($toast, [object[]]@($handler))
        }
    } catch { $clickable = $false }
}
$sender.Show($toast)
[Console]::WriteLine('sent')
if ($clickable) {
    $null = [PiWindow]::Done.WaitOne(30000)
    if ([PiWindow]::Activated) {
        Start-Sleep -Milliseconds 180
        if ([PiWindow]::InFront()) { [Console]::WriteLine('focused') }
        else { [Console]::WriteLine('clicked') }
    }
    [GC]::KeepAlive($toast)
}
