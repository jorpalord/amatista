# Banco de pruebas, L3 (docs/_experiments/banco-de-pruebas/L3.md): instala en la VM Process Monitor y Sysmon (con una
# configuracion propia) y rehace el snapshot "limpio".
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\lab\herramientas-l3.ps1
#
# - Se bajaron a la PC (D:\AMATISTA\lab\descargas\herramientas) desde download.sysinternals.com, con el permiso del
#   usuario, y se aceptan sus licencias (EULA) dentro de la VM. Microsoft no publica sus hashes: se verifica la firma
#   de Microsoft en cada ejecutable antes de copiarlos.
# - Entran a la VM por guestcontrol: la VM NO tiene red.
# - Desde L3 la VM tiene UAC apagado (crear-vm.ps1): lo que lanza guestcontrol corre como administrador, que es lo
#   que piden el driver de Sysmon y el de Process Monitor.
# - Sysmon queda instalado (servicio Sysmon64) en el snapshot. La configuracion registra, de todos los procesos:
#   creacion y fin de procesos, conexiones de red, archivos creados y borrados, cambios en el registro y consultas
#   DNS. El agente se queda despues solo con el arbol de procesos de la muestra.
param()
. (Join-Path $PSScriptRoot 'comun.ps1')

$origen = Join-Path $Lab.Descargas 'herramientas'
$archivos = 'ProcessMonitor.zip', 'Sysmon.zip'
$sello = Get-Date -Format 'yyyyMMdd-HHmmss'
Start-Transcript -Path (Join-Path $Lab.Logs "herramientas-l3-$sello.log") | Out-Null
try {
  # ---- 1. firmas en la PC ----
  foreach ($a in $archivos) {
    $f = Join-Path $origen $a
    if (-not (Test-Path $f)) { throw "Falta $a en $origen." }
    $x = Join-Path $Lab.Tmp ('verificar-' + [guid]::NewGuid().ToString('N'))
    Expand-Archive -LiteralPath $f -DestinationPath $x
    try {
      foreach ($exe in Get-ChildItem $x -Filter *.exe) {
        $s = Get-AuthenticodeSignature -LiteralPath $exe.FullName
        if ($s.Status -ne 'Valid' -or $s.SignerCertificate.Subject -notmatch '^CN=Microsoft (Corporation|Windows Publisher),') { throw "$($exe.Name): sin firma valida de Microsoft ($($s.Status))." }
      }
    } finally { Remove-Item -Recurse -Force $x }
    Write-Paso "Firma de Microsoft verificada en la PC: $a ($((Get-FileHash $f -Algorithm SHA256).Hash.ToLower()))"
  }

  # ---- 2. a la VM (sin red) ----
  Write-Paso "Volviendo al snapshot '$($Lab.Snapshot)' y arrancando..."
  Start-DesdeLimpio
  $vmInfo = Get-VmInfo
  if (@(1..8 | Where-Object { $vmInfo["nic$_"] -and $vmInfo["nic$_"] -ne 'none' }).Count -gt 0) { throw 'La VM tiene una placa de red: no se sigue.' }
  $destino = 'C:\lab\herramientas\_descargas'
  Invoke-Invitado -Programa 'C:\Windows\System32\cmd.exe' -Argumentos @('/c', 'mkdir', $destino) -PermitirFalla | Out-Null
  foreach ($a in $archivos) { Copy-HaciaInvitado -Origen (Join-Path $origen $a) -Destino ($destino + '\') | Out-Null; Write-Paso "Copiada a la VM: $a" }

  # ---- 3. instalar dentro de la VM ----
  $instalar = @'
$ErrorActionPreference = 'Stop'
$base = 'C:\lab\herramientas'
$d = Join-Path $base '_descargas'
$admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $admin) { throw 'guestcontrol no corre como administrador (UAC deberia estar apagado: rehacer la VM con crear-vm.ps1)' }
Expand-Archive -LiteralPath (Join-Path $d 'ProcessMonitor.zip') -DestinationPath (Join-Path $base 'procmon') -Force
Expand-Archive -LiteralPath (Join-Path $d 'Sysmon.zip') -DestinationPath (Join-Path $base 'sysmon') -Force
Remove-Item -Recurse -Force $d
$sysmon = Join-Path $base 'sysmon\Sysmon64.exe'
$config = Join-Path $base 'sysmon\amatista-lab.xml'
@"
<Sysmon schemaversion="4.90">
  <HashAlgorithms>SHA256</HashAlgorithms>
  <EventFiltering>
    <RuleGroup name="amatista-lab" groupRelation="or">
      <ProcessCreate onmatch="exclude" />
      <ProcessTerminate onmatch="exclude" />
      <NetworkConnect onmatch="exclude" />
      <FileCreate onmatch="exclude" />
      <FileDeleteDetected onmatch="exclude" />
      <RegistryEvent onmatch="exclude" />
      <DnsQuery onmatch="exclude" />
    </RuleGroup>
  </EventFiltering>
</Sysmon>
"@ | Set-Content -Path $config -Encoding ASCII
# Sysmon escribe su cartel por la salida de errores: con 'Stop', PowerShell 5.1 convierte esa linea en un error que corta
# el script aunque la instalacion ande (medido en L3). Se instala con 'Continue' y se juzga por el servicio (abajo).
$ErrorActionPreference = 'Continue'
$salidaSysmon = & $sysmon -accepteula -i $config 2>&1 | Out-String
$ErrorActionPreference = 'Stop'
Write-Output ($salidaSysmon -replace '\s+', ' ').Trim()
$servicio = Get-Service Sysmon64 -ErrorAction SilentlyContinue
if (-not $servicio -or $servicio.Status -ne 'Running') { throw 'Sysmon64 no quedo corriendo' }
& wevtutil.exe sl Microsoft-Windows-Sysmon/Operational /ms:268435456 | Out-Null
$v = Get-Content (Join-Path $base 'versiones.json') -Raw | ConvertFrom-Json
$procmon = Join-Path $base 'procmon\Procmon64.exe'
$v.rutas | Add-Member -NotePropertyName procmon -NotePropertyValue $procmon -Force
$v.rutas | Add-Member -NotePropertyName sysmon -NotePropertyValue $sysmon -Force
$v.versiones | Add-Member -NotePropertyName procmon -NotePropertyValue ('Process Monitor ' + (Get-Item $procmon).VersionInfo.FileVersion) -Force
$v.versiones | Add-Member -NotePropertyName sysmon -NotePropertyValue ('Sysmon ' + (Get-Item $sysmon).VersionInfo.FileVersion) -Force
$v | ConvertTo-Json -Depth 4 | Set-Content (Join-Path $base 'versiones.json') -Encoding UTF8
'sysmon: ' + $servicio.Status
Get-Content (Join-Path $base 'versiones.json') -Raw
'@
  $codificado = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($instalar))
  Write-Paso 'Instalando Sysmon y Process Monitor dentro de la VM...'
  $r = Invoke-Invitado -Programa 'C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe' -Argumentos @('-NoProfile', '-NonInteractive', '-EncodedCommand', $codificado) -TimeoutMs 900000 -PermitirFalla
  Write-Host $r.Out
  if ($r.Code -ne 0) { throw "Fallo la instalacion en la VM ($($r.Code)): $($r.Err.Trim())" }

  # ---- 4. snapshot limpio nuevo, comprobado ----
  Stop-VmLimpia -TimeoutSeg 300
  Update-SnapshotLimpio -Descripcion "L3 $($sello): con Sysmon y Process Monitor, UAC apagado, Defender excluye C:\, sin red (estado guardado)"
} finally {
  Stop-Transcript | Out-Null
}
