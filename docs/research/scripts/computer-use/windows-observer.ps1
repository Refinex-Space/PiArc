# Independent observer for the packaged Windows Computer Use acceptance. It never sends input.
#
# Two processes, so a hung UI Automation call can never stop the input record:
#   powershell -NoProfile -STA -File windows-observer.ps1 -Out <decoy.jsonl> [-Seconds 1800]
#     Shows a decoy window that counts every key, click and text change it receives, and
#     samples the foreground window and the physical cursor every 20 ms. No UI Automation.
#   powershell -NoProfile -File windows-observer.ps1 -Display -Hwnd <calculator frame> -Out <display.jsonl>
#     Reads the Calculator display (AutomationId CalculatorResults) of that exact window every
#     200 ms through UI Automation.
#   powershell -NoProfile -File windows-observer.ps1 -Read
#     One snapshot of the Calculator display, foreground window and cursor to stdout.
# Both loops write a heartbeat every 5 s so a gap in either record is visible. Output is JSON
# Lines with handles and fixture values only; no other window titles are written.
param([string] $Out, [int] $Seconds = 1800, [switch] $Read, [switch] $Display, [long] $Hwnd = 0)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, System.Windows.Forms, System.Drawing
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class Win {
    [StructLayout(LayoutKind.Sequential)] public struct P { public int X; public int Y; }
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern bool GetCursorPos(out P p);
    [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr h);
}
'@
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$A = [Windows.Automation.AutomationElement]
$P = [Windows.Automation.PropertyCondition]
function Now { [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() }

function Read-Display([IntPtr] $frame) {
    try {
        $w = $A::FromHandle($frame)
        $r = $w.FindFirst([Windows.Automation.TreeScope]::Descendants,
            $P::new($A::AutomationIdProperty, 'CalculatorResults'))
        if ($r) { return $r.Current.Name }
    } catch { }
    return $null
}

function Find-Calculator {
    $wins = $A::RootElement.FindAll([Windows.Automation.TreeScope]::Children,
        [Windows.Automation.Condition]::TrueCondition)
    foreach ($w in $wins) {
        try {
            $r = $w.FindFirst([Windows.Automation.TreeScope]::Descendants,
                $P::new($A::AutomationIdProperty, 'CalculatorResults'))
            if ($r) {
                return @{ hwnd = $w.Current.NativeWindowHandle; display = $r.Current.Name
                          pid = $w.Current.ProcessId }
            }
        } catch { }
    }
    return $null
}

if ($Read) {
    $c = Find-Calculator
    $pt = [Win+P]::new(); [void][Win]::GetCursorPos([ref]$pt)
    ([ordered]@{
        t = Now; calc = $c
        calcDpi = if ($c) { [Win]::GetDpiForWindow([IntPtr]$c.hwnd) } else { $null }
        foreground = [Win]::GetForegroundWindow().ToInt64(); cursor = @($pt.X, $pt.Y)
    } | ConvertTo-Json -Compress -Depth 4)
    exit 0
}
if (-not $Out) { throw 'Specify -Out, -Display -Hwnd <h> -Out, or -Read' }
$writer = [IO.StreamWriter]::new($Out, $true, [Text.UTF8Encoding]::new($false))
$writer.AutoFlush = $true
function Emit($o) { $writer.WriteLine(($o | ConvertTo-Json -Compress -Depth 4)) }
$deadline = [DateTime]::UtcNow.AddSeconds($Seconds)

if ($Display) {
    if ($Hwnd -eq 0) { throw 'Specify the Calculator frame with -Hwnd' }
    $frame = [IntPtr]$Hwnd
    $last = '<start>'; $beat = 0
    Emit @{ t = Now; displayWatch = $Hwnd }
    try {
        while ([DateTime]::UtcNow -lt $deadline) {
            $value = Read-Display $frame
            $t = Now
            if ($value -ne $last) { Emit @{ t = $t; display = $value }; $last = $value }
            if ($t - $beat -ge 5000) { Emit @{ t = $t; heartbeat = 'display' }; $beat = $t }
            Start-Sleep -Milliseconds 200
        }
    } finally { $writer.Dispose() }
    exit 0
}

$form = [Windows.Forms.Form]::new()
$form.Text = 'PiArc decoy'
$form.Size = [Drawing.Size]::new(360, 200)
$form.StartPosition = 'Manual'
$form.Location = [Drawing.Point]::new(40, 40)
$box = [Windows.Forms.TextBox]::new(); $box.Dock = 'Top'; $box.AccessibleName = 'PiArc decoy field'
$btn = [Windows.Forms.Button]::new(); $btn.Text = '7'; $btn.Dock = 'Bottom'; $btn.Height = 60
$btn.AccessibleName = 'PiArc decoy 7'
$box.Add_KeyDown({ Emit @{ t = Now; decoy = 'key' } })
$box.Add_TextChanged({ Emit @{ t = Now; decoy = 'text'; len = $box.Text.Length } })
$btn.Add_Click({ Emit @{ t = Now; decoy = 'click' } })
$form.Add_MouseDown({ Emit @{ t = Now; decoy = 'mouse' } })
$form.Controls.Add($box); $form.Controls.Add($btn)

$last = $null; $beat = 0
$timer = [Windows.Forms.Timer]::new(); $timer.Interval = 20
$timer.Add_Tick({
    $pt = [Win+P]::new(); [void][Win]::GetCursorPos([ref]$pt)
    $fg = [Win]::GetForegroundWindow().ToInt64()
    $t = Now
    $key = "$fg|$($pt.X),$($pt.Y)"
    if ($key -ne $script:last) {
        $script:last = $key
        Emit ([ordered]@{ t = $t; foreground = $fg; cursor = @($pt.X, $pt.Y) })
    }
    if ($t - $script:beat -ge 5000) { Emit @{ t = $t; heartbeat = 'decoy' }; $script:beat = $t }
    if ([DateTime]::UtcNow -gt $deadline) { $form.Close() }
})
$form.Add_Shown({
    Emit @{ t = Now; decoyWindow = $form.Handle.ToInt64() }
    $timer.Start()
})
try { [Windows.Forms.Application]::Run($form) }
finally { $timer.Dispose(); $form.Dispose(); $writer.Dispose() }
