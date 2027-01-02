# What Firefox shows of a page to programs that ask in different ways.
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, Accessibility
$dir = Join-Path $env:TEMP "ffprobe"; New-Item -ItemType Directory -Force $dir, "$dir\p" | Out-Null
'<!doctype html><title>Probe page</title><input aria-label="Search products"><button>Search</button>' | Set-Content "$dir\page.html"
Start-Process "C:\Program Files\Mozilla Firefox\firefox.exe" "-no-remote -profile `"$dir\p`" `"file:///$($dir -replace '\\','/')/page.html`""
(Get-Item "C:\Program Files\Mozilla Firefox\firefox.exe").VersionInfo.ProductVersion
$root = [System.Windows.Automation.AutomationElement]::RootElement; $win = $null
for ($i = 0; $i -lt 60 -and -not $win; $i++) { Start-Sleep -Milliseconds 300; $win = $root.FindAll("Children", [System.Windows.Automation.Condition]::TrueCondition) | Where-Object { $_.Current.Name -like "Probe page*" } | Select-Object -First 1 }
"window: $($win.Current.Name) class $($win.Current.ClassName) framework $($win.Current.FrameworkId)"
foreach ($t in 0, 500, 1500, 3000) {
  Start-Sleep -Milliseconds $t
  $all = $win.FindAll("Descendants", [System.Windows.Automation.Condition]::TrueCondition)
  "after $t ms: $($all.Count) in all; " + (($all | Select-Object -First 60 | ForEach-Object { $_.Current.ControlType.ProgrammaticName.Replace('ControlType.','') + ':' + $_.Current.Name }) -join ' | ')
}
Add-Type -ReferencedAssemblies Accessibility -TypeDefinition @"
using System; using System.Text; using System.Runtime.InteropServices; using Accessibility;
public static class M {
  [DllImport("oleacc.dll")] static extern int AccessibleObjectFromWindow(IntPtr h, uint id, ref Guid iid, [MarshalAs(UnmanagedType.Interface)] out object o);
  [DllImport("oleacc.dll")] static extern int AccessibleChildren(IAccessible p, int start, int n, [Out] object[] c, out int got);
  static int count; static StringBuilder s;
  static void Walk(IAccessible a, int deep) { if (deep > 30 || count > 400) return; int n; try { n = a.accChildCount; } catch { return; } if (n == 0) return; object[] c = new object[n]; int got; if (AccessibleChildren(a, 0, n, c, out got) != 0 && got == 0) return;
    for (int i = 0; i < got; i++) { count++; IAccessible k = c[i] as IAccessible; try { string name = k != null ? k.get_accName(0) : a.get_accName(c[i]); object role = k != null ? k.get_accRole(0) : a.get_accRole(c[i]); if (!string.IsNullOrEmpty(name)) s.Append(role + ":" + name + " | "); } catch { } if (k != null) Walk(k, deep + 1); } }
  public static string Look(IntPtr h) { Guid g = new Guid("618736e0-3c3d-11cf-810c-00aa00389b71"); object o; int hr = AccessibleObjectFromWindow(h, 0xFFFFFFFC, ref g, out o); count = 0; s = new StringBuilder(); if (o is IAccessible) Walk((IAccessible)o, 0); return hr + ", " + count + " objects: " + s; }
}
"@
foreach ($t in 0, 800, 2500) { Start-Sleep -Milliseconds $t; $w = [Diagnostics.Stopwatch]::StartNew(); $x = [M]::Look([IntPtr]$win.Current.NativeWindowHandle); "old interface, after $t ms, took $($w.ElapsedMilliseconds) ms: " + $x.Substring(0, [Math]::Min(1500, $x.Length)) }
$all = $win.FindAll("Descendants", [System.Windows.Automation.Condition]::TrueCondition); "new interface after it: $($all.Count): " + (($all | Select-Object -First 80 | ForEach-Object { $_.Current.Name } | Where-Object { $_ }) -join ' | ')
