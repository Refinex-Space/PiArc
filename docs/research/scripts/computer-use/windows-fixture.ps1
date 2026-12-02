# A disposable WinForms fixture. It emits only window identities and test outcomes.
param([Parameter(Mandatory=$true)][Guid] $Marker)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -ReferencedAssemblies System.Windows.Forms -TypeDefinition @'
using System.Windows.Forms;
public sealed class SpikeWindow : Form {
    protected override bool ShowWithoutActivation { get { return true; } }
}
'@
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
function Write-Observation($value) {
    [Console]::Out.WriteLine(($value | ConvertTo-Json -Compress))
    [Console]::Out.Flush()
}
$name = "PiArcFixture-$Marker"
$form = [SpikeWindow]::new()
$form.Text = $name
$form.Size = [Drawing.Size]::new(420, 220)
$button = [Windows.Forms.Button]::new()
$button.Text = $name
$button.AccessibleName = $name
$button.Dock = 'Top'
$button.Add_Click({ Write-Observation @{ clicked = $true } })
$form.Controls.Add($button)
$edit = [Windows.Forms.TextBox]::new()
$edit.AccessibleName = "$name-field"
$edit.Dock = 'Bottom'
$edit.Add_TextChanged({
    if ($edit.Text -eq (-join ([char[]](0x539f, 0x751f, 0x7a97, 0x53e3)))) {
        Write-Observation @{ textMatched = $true }
    }
})
$form.Controls.Add($edit)
$other = [SpikeWindow]::new()
$other.Text = "$name-decoy"
$otherButton = [Windows.Forms.Button]::new()
$otherButton.Text = "$name-decoy-button"
$otherButton.Add_Click({ Write-Observation @{ decoyClicked = $true } })
$other.Controls.Add($otherButton)
$other.Show()
$form.Add_Shown({
    Write-Observation @{ window = $form.Handle.ToInt64(); decoy = $other.Handle.ToInt64() }
})
$timeout = [Windows.Forms.Timer]::new()
$timeout.Interval = 45000
$timeout.Add_Tick({ $form.Close() })
$timeout.Start()
try { [Windows.Forms.Application]::Run($form) }
finally { $timeout.Dispose(); $other.Dispose(); $form.Dispose() }
