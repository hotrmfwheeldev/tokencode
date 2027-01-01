# Runs on Windows before a release: install over a running old version, check what is left, then uninstall.
param([string]$Old, [string]$New, [string]$Version)
$ErrorActionPreference = 'Stop'
$programs = "$env:LOCALAPPDATA\Programs"; $app = "$programs\tokencode"; $forge = "$programs\forge"
$keys = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall'
$desktop = [Environment]::GetFolderPath('Desktop')
function Check($ok, $what) { if (-not $ok) { throw "FAILED: $what" }; Write-Host "ok: $what" }
function Install($file) {
  $p = Start-Process $file /S -PassThru
  if (-not $p.WaitForExit(120000)) { $p.Kill(); throw "FAILED: $file did not finish" }
  Check ($p.ExitCode -eq 0) "$file installed"
}

Install $Old
Check ((& "$app\tokencode.exe" --version) -ne "tokencode $Version") 'the old version is installed'
'old' | Set-Content "$app\llama\left-over.dll"
# An install from when tokencode was called forge, and a file in its folder that is not ours
New-Item -ItemType Directory "$forge\llama" | Out-Null
Copy-Item "$app\tokencode.exe" "$forge\forge.exe"; Copy-Item "$app\uninstall.exe" "$forge\uninstall.exe"
'mine' | Set-Content "$forge\keep.txt"; 'x' | Set-Content "$forge\llama\a.dll"; 'x' | Set-Content "$desktop\forge.lnk"
New-Item "$keys\forge" -Force | Out-Null
Set-ItemProperty "$keys\forge" UninstallString "`"$forge\uninstall.exe`""
$data = "$env:USERPROFILE\.tokencode"; New-Item -ItemType Directory $data -Force | Out-Null; 'chat' | Set-Content "$data\test-chat.txt"

# Both programs are open, and so is a llama-server that belongs to another app
$project = New-Item -ItemType Directory "$env:TEMP\a project"
$other = New-Item -ItemType Directory "$env:TEMP\other"; Copy-Item "$app\llama\*" $other -Recurse
$open = @(Start-Process "$app\tokencode.exe" "--gui --root `"$project`"" -PassThru -WindowStyle Hidden; Start-Process "$app\llama\llama-server.exe" '--port 8991' -PassThru -WindowStyle Hidden)
$foreign = Start-Process "$other\llama-server.exe" '--port 8992' -PassThru -WindowStyle Hidden
Start-Sleep 5
Check (-not ($open + $foreign | Where-Object HasExited)) 'the old version, its model server and another app are running'

Install $New
Check (-not ($open | Where-Object { -not $_.HasExited })) 'the old version was closed'
Check (-not $foreign.HasExited) 'the other app is still running'
Stop-Process $foreign
Check ((& "$app\tokencode.exe" --version) -eq "tokencode $Version") "tokencode $Version is installed"
Check (-not (Test-Path "$app\llama\left-over.dll")) 'no old files are left'
# llama-server ends with an error when it does not know an option or cannot find the folder
New-Item -ItemType Directory -Force "$data\read" | Out-Null
foreach ($folder in "$data\read", "$data\gone") {
  $p = Start-Process "$app\llama\llama-server.exe" "--slot-save-path `"$folder`" --ctx-checkpoints 6 -b 4096 -ub 4096 --version" -Wait -PassThru -WindowStyle Hidden
  Check (($p.ExitCode -eq 0) -eq (Test-Path $folder)) "the engine takes the options for saved chats: $(Split-Path $folder -Leaf)"
}
Check (-not (Test-Path "$forge\forge.exe") -and -not (Test-Path "$forge\llama") -and -not (Test-Path "$keys\forge") -and -not (Test-Path "$desktop\forge.lnk")) 'forge is removed'
Check (Test-Path "$forge\keep.txt") 'a file that is not ours stays'
Check (Test-Path "$data\test-chat.txt") 'chats stay'
Check ((Get-ItemProperty "$keys\tokencode").DisplayVersion -eq $Version) 'Windows lists the new version'

# The new version works
$log = "$env:TEMP\gui.log"
$gui = Start-Process "$app\tokencode.exe" "--gui --root `"$project`"" -PassThru -WindowStyle Hidden -RedirectStandardOutput $log
for ($i = 0; $i -lt 30 -and -not ((Get-Content $log -Raw) -match 'http\S+'); $i++) { Start-Sleep 1 }
Check ((Get-Content $log -Raw) -match 'http\S+') 'it starts'
Check ((Invoke-WebRequest $Matches[0] -UseBasicParsing).Content -match 'tokencode control') 'the page opens'
Stop-Process $gui

# Its own window
$win = Start-Process "$app\tokencode-window.exe" -PassThru
for ($i = 0; $i -lt 60; $i++) { Start-Sleep 1; $win.Refresh(); if ($win.HasExited -or $win.MainWindowTitle -like 'tokencode control*') { break } }
Start-Sleep 3
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
$s = [Windows.Forms.Screen]::PrimaryScreen.Bounds; $b = New-Object Drawing.Bitmap $s.Width, $s.Height
[Drawing.Graphics]::FromImage($b).CopyFromScreen(0, 0, 0, 0, $b.Size); $b.Save("$PWD\window-start.png")
Check (-not $win.HasExited -and $win.MainWindowTitle -like 'tokencode control*') 'the window opens the project'
function Tree($id) { $id; Get-CimInstance Win32_Process -Filter "ParentProcessId=$id" | ForEach-Object { Tree $_.ProcessId } }
$tree = @(Tree $win.Id); $own = @(Get-Process -Id $tree | Where-Object Name -ne 'tokencode')
Write-Host ("ok: the window uses {0:n0} MB of memory of its own" -f (($own | Measure-Object PrivateMemorySize64 -Sum).Sum / 1MB))
Start-Process "$app\tokencode-window.exe" -Wait
Check (@(Get-Process tokencode-window).Count -eq 1) 'a second start shows the same window'
[void]$win.CloseMainWindow(); [void]$win.WaitForExit(25000); Start-Sleep 1
Check ($win.HasExited -and -not (Get-Process tokencode -ErrorAction SilentlyContinue)) 'closing the window stops everything'

'console.log("graded")' | Set-Content "$project\x.mjs"
$env:BUN_BE_BUN = '1'; $said = & "$app\tokencode.exe" "$project\x.mjs"; Remove-Item Env:BUN_BE_BUN
Check ($said -eq 'graded') 'the benchmark can run code'
Start-Sleep 1

Start-Process "$app\uninstall.exe" /S -Wait
for ($i = 0; $i -lt 30 -and (Test-Path $app); $i++) { Start-Sleep 1 } # it continues from a temporary copy
Check (-not (Test-Path $app)) 'uninstall removes the program'
Check (Test-Path "$data\test-chat.txt") 'uninstall keeps chats'
