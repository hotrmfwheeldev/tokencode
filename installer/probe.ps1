# Clicks "Add project" in the installed window and shows what comes up.
$app = "$env:LOCALAPPDATA\Programs\tokencode"; $one = "$env:TEMP\shop"; [void](New-Item -ItemType Directory $one -Force)
[void](New-Item -ItemType Directory "$HOME\.tokencode" -Force); [IO.File]::WriteAllText("$HOME\.tokencode\projects.json", (ConvertTo-Json @((Get-Item $one).FullName)))
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
Add-Type @'
using System; using System.Text; using System.Collections.Generic; using System.Runtime.InteropServices;
public class U {
  [DllImport("user32.dll")] public static extern bool MoveWindow(IntPtr h, int x, int y, int w, int t, bool r);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint x, uint y, uint d, IntPtr e);
  [DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr h, ref P p);
  [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr h, out R r);
  [DllImport("user32.dll")] static extern bool EnumWindows(F f, IntPtr l);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr h, int i);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint p);
  delegate bool F(IntPtr h, IntPtr l); public struct P { public int x, y; } public struct R { public int l, t, r, b; }
  public static string[] All() { var o = new List<string>(); EnumWindows((h, l) => { if (IsWindowVisible(h)) { var s = new StringBuilder(200); GetWindowText(h, s, 200); uint p; GetWindowThreadProcessId(h, out p); string n = "?"; try { n = System.Diagnostics.Process.GetProcessById((int)p).ProcessName; } catch {} o.Add(n + " | " + s + " | topmost " + ((GetWindowLong(h, -20) & 8) != 0) + (h == GetForegroundWindow() ? " | in front" : "")); } return true; }, IntPtr.Zero); return o.ToArray(); }
}
'@
function Shot($n) { $s = [Windows.Forms.Screen]::PrimaryScreen.Bounds; $b = New-Object Drawing.Bitmap $s.Width, $s.Height; [Drawing.Graphics]::FromImage($b).CopyFromScreen(0, 0, 0, 0, $b.Size); $b.Save("$PWD\probe-$n.png") }
$win = Start-Process "$app\tokencode-window.exe" -PassThru
for ($i = 0; $i -lt 60; $i++) { Start-Sleep 1; $win.Refresh(); if ($win.HasExited -or $win.MainWindowTitle -like 'tokencode control*') { break } }
Start-Sleep 4; $win.Refresh(); $h = $win.MainWindowHandle; "title: $($win.MainWindowTitle)"
[void][U]::MoveWindow($h, 0, 0, 1000, 720, $true); [void][U]::SetForegroundWindow($h); Start-Sleep 1; Shot 'before'
$r = New-Object U+R; [void][U]::GetClientRect($h, [ref]$r); $p = New-Object U+P; $p.x = 120; $p.y = $r.b - 61; [void][U]::ClientToScreen($h, [ref]$p)
[void][U]::SetCursorPos($p.x, $p.y); Start-Sleep -m 300; [U]::mouse_event(2, 0, 0, 0, [IntPtr]0); [U]::mouse_event(4, 0, 0, 0, [IntPtr]0)
foreach ($t in 1, 3, 8) { Start-Sleep $t; "--- after $t more seconds"; [U]::All(); Shot "after$t" }
Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" | ForEach-Object { "$($_.ProcessId) of $($_.ParentProcessId): $($_.CommandLine.Substring(0, [Math]::Min(120, $_.CommandLine.Length)))" }
[Windows.Forms.SendKeys]::SendWait('{ENTER}'); Start-Sleep 3; $win.Refresh(); "title after Enter: $($win.MainWindowTitle)"; "--- windows"; [U]::All(); Shot 'end'
Get-Content "$HOME\.tokencode\projects.json"
