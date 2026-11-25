# Banco de pruebas, L2 (docs/_experiments/banco-de-pruebas/L2.md): instala en la VM las herramientas del analisis
# estatico y rehace el snapshot "limpio" con ellas.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\lab\herramientas-vm.ps1
#
# - Las herramientas se bajaron a la PC (D:\AMATISTA\lab\descargas\herramientas) y se verificaron ahi: SHA-256
#   publicado por su release oficial, o la firma de Microsoft (Sigcheck). Este script vuelve a comprobarlas antes de
#   copiarlas.
# - Entran a la VM por guestcontrol: la VM NO tiene red en ningun momento.
# - Se descomprimen sin permisos de administrador en C:\lab\herramientas\<nombre>. El MSI de 7-Zip no se instala: lo
#   extrae lessmsi.
# - Cada herramienta se prueba (version) y el resultado queda en C:\lab\herramientas\versiones.json, que el agente
#   copia al informe.
param()
. (Join-Path $PSScriptRoot 'comun.ps1')

$Herramientas = @(
  @{ Nombre = 'capa';    Archivo = 'capa-v10.0.0-windows.zip';   Sha256 = '8712991044321dbb2a5b0d60f7a5327a50c9c30a295e7ddb5c1088cb17fb59df'; Version = '10.0.0' }
  @{ Nombre = 'floss';   Archivo = 'floss-v3.2.0-windows.zip';   Sha256 = 'c0c73bb99d043fedd8e913038b65d1591fd6308cd938d8a91df87b733b369af5'; Version = '3.2.0' }
  @{ Nombre = 'die';     Archivo = 'die_win64_4.0.0.zip';        Sha256 = '522a649e795123ab89bb7963e3b7c0b492af5a1ece8052f1dee04f3d5cd58593'; Version = '4.0.0' }
  @{ Nombre = 'lessmsi'; Archivo = 'lessmsi-v2.12.9.zip';        Sha256 = '5b4e187e74b184ad3a63ccf06c3d17dae2b8c4b6c298a996dbd51a9f6db29d21'; Version = '2.12.9' }
  @{ Nombre = '7zip';    Archivo = '7z2606-x64.msi';             Sha256 = '6dc822569e777d9a3ecd5ffcbc22b55600af87e6c5d9810a64e8566cf5a4af9f'; Version = '26.06' }
  @{ Nombre = 'sigcheck'; Archivo = 'Sigcheck.zip';              Sha256 = $null; Version = '2.93' }
)
$origen = Join-Path $Lab.Descargas 'herramientas'
$sello = Get-Date -Format 'yyyyMMdd-HHmmss'
Start-Transcript -Path (Join-Path $Lab.Logs "herramientas-vm-$sello.log") | Out-Null
try {
  # ---- 1. comprobar en la PC ----
  foreach ($h in $Herramientas) {
    $f = Join-Path $origen $h.Archivo
    if (-not (Test-Path $f)) { throw "Falta $($h.Archivo) en $origen." }
    if ($h.Sha256) {
      $got = (Get-FileHash $f -Algorithm SHA256).Hash.ToLower()
      if ($got -ne $h.Sha256) { throw "$($h.Archivo): el SHA-256 no coincide ($got)." }
    } else {
      $x = Join-Path $Lab.Tmp ('sigcheck-' + [guid]::NewGuid().ToString('N'))
      Expand-Archive -LiteralPath $f -DestinationPath $x
      try {
        foreach ($exe in Get-ChildItem $x -Filter *.exe) {
          $s = Get-AuthenticodeSignature -LiteralPath $exe.FullName
          if ($s.Status -ne 'Valid' -or $s.SignerCertificate.Subject -notmatch '^CN=Microsoft Corporation,') { throw "$($exe.Name): sin firma valida de Microsoft ($($s.Status))." }
        }
      } finally { Remove-Item -Recurse -Force $x }
    }
    Write-Paso "Verificada en la PC: $($h.Archivo)"
  }

  # ---- 2. a la VM (sin red) ----
  Write-Paso "Volviendo al snapshot '$($Lab.Snapshot)' y arrancando..."
  Start-DesdeLimpio
  $vmInfo = Get-VmInfo
  if (@(1..8 | Where-Object { $vmInfo["nic$_"] -and $vmInfo["nic$_"] -ne 'none' }).Count -gt 0) { throw 'La VM tiene una placa de red: no se sigue.' }
  $destino = 'C:\lab\herramientas\_descargas'
  Invoke-Invitado -Programa 'C:\Windows\System32\cmd.exe' -Argumentos @('/c', 'mkdir', $destino) -PermitirFalla | Out-Null
  foreach ($h in $Herramientas) {
    Copy-HaciaInvitado -Origen (Join-Path $origen $h.Archivo) -Destino ($destino + '\') | Out-Null
    Write-Paso "Copiada a la VM: $($h.Archivo)"
  }

  # ---- 3. descomprimir y probar, dentro de la VM ----
  $instalar = @'
$ErrorActionPreference = 'Stop'
$base = 'C:\lab\herramientas'
$d = Join-Path $base '_descargas'
foreach ($z in 'capa-v10.0.0-windows.zip|capa', 'floss-v3.2.0-windows.zip|floss', 'die_win64_4.0.0.zip|die', 'lessmsi-v2.12.9.zip|lessmsi', 'Sigcheck.zip|sigcheck') {
  $archivo, $nombre = $z -split '\|'
  Expand-Archive -LiteralPath (Join-Path $d $archivo) -DestinationPath (Join-Path $base $nombre) -Force
}
$lessmsi = Get-ChildItem (Join-Path $base 'lessmsi') -Recurse -Filter lessmsi.exe | Select-Object -First 1
& $lessmsi.FullName x (Join-Path $d '7z2606-x64.msi') (Join-Path $base '7zip-msi\') | Out-Null
$siete = Get-ChildItem (Join-Path $base '7zip-msi') -Recurse -Filter 7z.exe | Select-Object -First 1
New-Item -ItemType Directory -Force (Join-Path $base '7zip') | Out-Null
Copy-Item (Join-Path $siete.DirectoryName '*') (Join-Path $base '7zip') -Recurse -Force
Remove-Item -Recurse -Force (Join-Path $base '7zip-msi'), $d
function Find-Exe([string]$carpeta, [string]$nombre) { (Get-ChildItem (Join-Path $base $carpeta) -Recurse -Filter $nombre | Select-Object -First 1).FullName }
$rutas = [ordered]@{
  capa = Find-Exe 'capa' 'capa.exe'
  floss = Find-Exe 'floss' 'floss.exe'
  diec = Find-Exe 'die' 'diec.exe'
  lessmsi = $lessmsi.FullName
  '7z' = Find-Exe '7zip' '7z.exe'
  sigcheck = Find-Exe 'sigcheck' 'sigcheck64.exe'
}
function Get-Primera([string]$exe, [string[]]$argumentos) {
  try { $salida = & $exe @argumentos 2>&1 | Out-String } catch { $salida = $_.Exception.Message }
  (($salida -split "`r?`n") | Where-Object { $_.Trim() } | Select-Object -First 2) -join ' / '
}
$versiones = [ordered]@{
  capa = Get-Primera $rutas.capa @('--version')
  floss = Get-Primera $rutas.floss @('--version')
  diec = Get-Primera $rutas.diec @('--version')
  lessmsi = Get-Primera $rutas.lessmsi @('v')
  '7z' = Get-Primera $rutas.'7z' @('i')
  sigcheck = Get-Primera $rutas.sigcheck @('-accepteula', '-nobanner', '-h', $rutas.sigcheck)
}
[ordered]@{ rutas = $rutas; versiones = $versiones } | ConvertTo-Json -Depth 4 | Set-Content (Join-Path $base 'versiones.json') -Encoding UTF8
Get-Content (Join-Path $base 'versiones.json') -Raw
'@
  $codificado = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($instalar))
  Write-Paso 'Descomprimiendo y probando las herramientas dentro de la VM (puede tardar con 1 nucleo)...'
  $r = Invoke-Invitado -Programa 'C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe' -Argumentos @('-NoProfile', '-NonInteractive', '-EncodedCommand', $codificado) -TimeoutMs 1800000 -PermitirFalla
  if ($r.Code -ne 0) { throw "Fallo la instalacion en la VM ($($r.Code)): $($r.Err.Trim())" }
  Write-Host $r.Out
  $json = $r.Out | ConvertFrom-Json
  foreach ($p in $json.rutas.PSObject.Properties) { if (-not $p.Value) { throw "No se encontro el ejecutable de $($p.Name) en la VM." } }

  # ---- 4. snapshot limpio nuevo ----
  Stop-VmLimpia -TimeoutSeg 300
  Update-SnapshotLimpio -Descripcion "L2 $($sello): con las herramientas del analisis estatico, sin red, sesion de lab iniciada (estado guardado)"
} finally {
  Stop-Transcript | Out-Null
}
