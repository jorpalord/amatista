# Banco de pruebas, L4 (docs/_experiments/banco-de-pruebas/L4.md): internet simulado. Instala FakeNet-NG en la VM y
# prepara el snapshot "limpio-red".
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\lab\herramientas-l4.ps1 [-Sha256 <hash esperado>]
#
# - FakeNet-NG (Mandiant, Apache-2.0) se baja DENTRO de la VM: el Defender de la PC lo pone en cuarentena apenas toca
#   el disco, y la regla 7 del PLAN prohibe exclusiones en la PC. Es una etapa de PREPARACION (regla 5): la VM tiene
#   NAT solo mientras dura la descarga, y solo si C:\lab\in esta vacio. GitHub no publica el hash del zip: se baja por
#   HTTPS de github.com, se comprueba el tamano exacto y, si se pasa -Sha256 (el anotado en L4.md), tambien el hash.
# - Quedan DOS snapshots:
#     "limpio"      sin placa de red (como desde L0). Lo usan el analisis estatico y el dinamico sin red.
#     "limpio-red"  hijo de "limpio": placa en la red INTERNA de VirtualBox "amatista-sim" (sin DHCP, sin otras VMs,
#                   sin ruta a la PC ni a internet), con IP fija. Lo usa solo el analisis con red simulada, que es una
#                   aprobacion dura (PLAN.md, regla 4). FakeNet contesta adentro; se arranca en cada analisis.
param([string]$Sha256 = '', [int]$TimeoutMin = 15)
. (Join-Path $PSScriptRoot 'comun.ps1')

$url = 'https://github.com/mandiant/flare-fakenet-ng/releases/download/v3.5/fakenet3.5.zip'
$tamano = 8351400
$sello = Get-Date -Format 'yyyyMMdd-HHmmss'
Start-Transcript -Path (Join-Path $Lab.Logs "herramientas-l4-$sello.log") | Out-Null
$conRed = $false
$ps = 'C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe'
try {
  if (-not (Test-VmExiste)) { throw "No existe la VM $($Lab.Vm)." }
  if (@(Invoke-VBox -Argumentos @('list', 'dhcpservers') -PermitirFalla).Out -match $Lab.RedSimulada) { throw "Hay un servidor DHCP de VirtualBox para '$($Lab.RedSimulada)': la red simulada no lleva DHCP." }

  # ---- 1. Desde "limpio", sin nada adentro ----
  Write-Paso "Volviendo al snapshot '$($Lab.Snapshot)'..."
  Start-DesdeLimpio
  $entrada = Invoke-Invitado -Programa 'C:\Windows\System32\cmd.exe' -Argumentos @('/c', 'dir', '/b', '/a', 'C:\lab\in') -PermitirFalla
  if ($entrada.Out.Trim()) { throw 'C:\lab\in no esta vacio: no se prende la red con algo adentro.' }
  Stop-VmLimpia -TimeoutSeg 300

  # ---- 2. Con NAT, solo para bajar FakeNet ----
  Write-Paso 'Prendiendo NAT (solo para bajar FakeNet-NG) y arrancando...'
  Invoke-VBox -Argumentos @('modifyvm', $Lab.Vm, '--nic1=nat', '--cable-connected1=on') | Out-Null
  $conRed = $true
  Invoke-VBox -Argumentos @('startvm', $Lab.Vm, '--type=headless') | Out-Null
  Wait-Invitado -TimeoutSeg 900 -IntervaloSeg 10 | Out-Null
  $bajar = @"
`$ErrorActionPreference = 'Stop'
`$d = 'C:\lab\descargas'; New-Item -ItemType Directory -Force `$d | Out-Null
`$zip = Join-Path `$d 'fakenet3.5.zip'
for (`$i = 1; `$i -le 5; `$i++) {
  & C:\Windows\System32\curl.exe -sS -L --fail --proto =https --tlsv1.2 --max-time 300 -o `$zip '$url'
  if (`$LASTEXITCODE -eq 0) { break }
  Start-Sleep -Seconds 15
}
if (-not (Test-Path `$zip)) { throw 'no se pudo bajar' }
'{0} {1}' -f (Get-Item `$zip).Length, (Get-FileHash `$zip -Algorithm SHA256).Hash.ToLower()
"@
  $r = Invoke-Invitado -Programa $ps -Argumentos @('-NoProfile', '-Command', $bajar) -TimeoutMs ($TimeoutMin * 60000)
  $largo, $hash = ($r.Out.Trim() -split '\s+')[-2, -1]
  if ([int64]$largo -ne $tamano) { throw "fakenet3.5.zip: $largo bytes, se esperaban $tamano." }
  if ($Sha256 -and $hash -ne $Sha256.ToLower()) { throw "fakenet3.5.zip: SHA-256 $hash, se esperaba $Sha256." }
  Write-Paso "FakeNet-NG bajado en la VM: $largo bytes, SHA-256 $hash$(if (-not $Sha256) { ' (primera vez: anotarlo en L4.md)' })"
  Stop-VmLimpia -TimeoutSeg 300
  Invoke-VBox -Argumentos @('modifyvm', $Lab.Vm, '--nic1=none') | Out-Null
  $conRed = $false
  Write-Paso 'Red quitada (nic1=none).'

  # ---- 3. Instalar (sin red) ----
  Invoke-VBox -Argumentos @('startvm', $Lab.Vm, '--type=headless') | Out-Null
  Wait-Invitado -TimeoutSeg 900 -IntervaloSeg 10 | Out-Null
  $instalar = @"
`$ErrorActionPreference = 'Stop'
`$destino = 'C:\lab\herramientas\fakenet'
if (Test-Path `$destino) { Remove-Item -Recurse -Force `$destino }
Expand-Archive -LiteralPath 'C:\lab\descargas\fakenet3.5.zip' -DestinationPath `$destino -Force
Remove-Item -Recurse -Force 'C:\lab\descargas'
`$exe = Get-ChildItem `$destino -Recurse -Filter fakenet.exe | Select-Object -First 1
if (-not `$exe) { throw 'no esta fakenet.exe en el zip' }
`$ErrorActionPreference = 'Continue'
`$ayuda = (& `$exe.FullName -h 2>&1 | Out-String)
`$ErrorActionPreference = 'Stop'
`$f = 'C:\lab\herramientas\versiones.json'
`$b = [IO.File]::ReadAllBytes(`$f)
`$t = if (`$b.Length -ge 3 -and `$b[0] -eq 0xEF -and `$b[1] -eq 0xBB -and `$b[2] -eq 0xBF) { [Text.Encoding]::UTF8.GetString(`$b, 3, `$b.Length - 3) } else { [Text.Encoding]::UTF8.GetString(`$b) }
`$v = `$t | ConvertFrom-Json
`$v.rutas | Add-Member -NotePropertyName fakenet -NotePropertyValue `$exe.FullName -Force
`$v.versiones | Add-Member -NotePropertyName fakenet -NotePropertyValue 'FakeNet-NG 3.5' -Force
[IO.File]::WriteAllText(`$f, (`$v | ConvertTo-Json -Depth 5), (New-Object Text.UTF8Encoding `$false))
`$exe.FullName
`$ayuda
"@
  $r = Invoke-Invitado -Programa $ps -Argumentos @('-NoProfile', '-Command', $instalar) -TimeoutMs 300000
  Write-Paso "FakeNet-NG instalado. Ayuda:`n$($r.Out.Trim())"
  Stop-VmLimpia -TimeoutSeg 300
  Update-SnapshotLimpio -Descripcion "L4 $($sello): FakeNet-NG 3.5 instalado (sin arrancar), sin red (estado guardado)"

  # ---- 4. "limpio-red": placa en la red interna, IP fija ----
  Write-Paso "Preparando '$($Lab.SnapshotRed)': placa en la red interna '$($Lab.RedSimulada)'..."
  if ((Get-VmEstado) -notin 'poweroff', 'aborted', 'saved') { Invoke-VBox -Argumentos @('controlvm', $Lab.Vm, 'poweroff') -PermitirFalla | Out-Null; Wait-VmApagada -TimeoutSeg 60 }
  Invoke-VBox -Argumentos @('snapshot', $Lab.Vm, 'restore', $Lab.Snapshot) | Out-Null
  Invoke-VBox -Argumentos @('discardstate', $Lab.Vm) | Out-Null
  Invoke-VBox -Argumentos @('modifyvm', $Lab.Vm, '--nic1=intnet', "--intnet1=$($Lab.RedSimulada)", '--cable-connected1=on', '--nic-type1=82540EM', '--mac-address1=auto') | Out-Null
  Invoke-VBox -Argumentos @('startvm', $Lab.Vm, '--type=headless') | Out-Null
  Wait-Invitado -TimeoutSeg 900 -IntervaloSeg 10 | Out-Null
  $ip = @"
`$ErrorActionPreference = 'Stop'
`$n = Get-NetAdapter | Where-Object { `$_.Status -ne 'Disabled' } | Select-Object -First 1
if (-not `$n) { throw 'no aparecio la placa' }
Set-NetIPInterface -InterfaceIndex `$n.ifIndex -Dhcp Disabled
Get-NetIPAddress -InterfaceIndex `$n.ifIndex -AddressFamily IPv4 -ErrorAction SilentlyContinue | Remove-NetIPAddress -Confirm:`$false -ErrorAction SilentlyContinue
New-NetIPAddress -InterfaceIndex `$n.ifIndex -IPAddress '$($Lab.IpVm)' -PrefixLength 24 -DefaultGateway '$($Lab.IpPuerta)' | Out-Null
Set-DnsClientServerAddress -InterfaceIndex `$n.ifIndex -ServerAddresses '$($Lab.IpPuerta)'
Disable-NetAdapterBinding -Name `$n.Name -ComponentID ms_tcpip6
Set-NetConnectionProfile -InterfaceIndex `$n.ifIndex -NetworkCategory Private -ErrorAction SilentlyContinue
'{0} {1}' -f `$n.Name, (Get-NetIPAddress -InterfaceIndex `$n.ifIndex -AddressFamily IPv4).IPAddress
"@
  $r = Invoke-Invitado -Programa $ps -Argumentos @('-NoProfile', '-Command', $ip) -TimeoutMs 120000
  Write-Paso "Placa configurada: $($r.Out.Trim())"
  Stop-VmLimpia -TimeoutSeg 300
  # "limpio-red" se toma con la VM APAGADA (sin estado guardado). Medido en L4: con la placa en la red interna, despues
  # de restaurar un estado guardado guestcontrol rechazaba toda sesion (Failed to accept session N: VERR_NOT_FOUND) en 3
  # de 3 intentos. Restaurarlo arranca Windows en frio (unos 50 s con 1 nucleo hasta el inicio de sesion automatico).
  if ((Get-Snapshots) -contains $Lab.SnapshotRed) { Invoke-VBox -Argumentos @('snapshot', $Lab.Vm, 'delete', $Lab.SnapshotRed) | Out-Null }
  Invoke-VBox -Argumentos @('snapshot', $Lab.Vm, 'take', $Lab.SnapshotRed, "--description=L4 $($sello): red interna '$($Lab.RedSimulada)' sin DHCP, IP fija $($Lab.IpVm) (VM apagada: arranca en frio)") | Out-Null
  # Comprobarlo: restaurar, arrancar en frio, que responda y que inicie sesion lab.
  Invoke-VBox -Argumentos @('snapshot', $Lab.Vm, 'restore', $Lab.SnapshotRed) | Out-Null
  Invoke-VBox -Argumentos @('startvm', $Lab.Vm, '--type=headless') | Out-Null
  $relojRed = [Diagnostics.Stopwatch]::StartNew()
  Wait-Invitado -TimeoutSeg 600 -IntervaloSeg 5 | Out-Null
  $limiteSesion = (Get-Date).AddMinutes(5)
  while ((Get-Date) -lt $limiteSesion -and -not (((Get-PropiedadInvitado '/VirtualBox/GuestInfo/OS/LoggedInUsers') -as [int]) -ge 1)) { Start-Sleep -Seconds 3 }
  if (-not (((Get-PropiedadInvitado '/VirtualBox/GuestInfo/OS/LoggedInUsers') -as [int]) -ge 1)) { throw "Desde '$($Lab.SnapshotRed)' el usuario lab no inicio sesion." }
  Write-Paso ("'{0}' comprobado: arranca en frio y lab inicia sesion en {1:N0} s." -f $Lab.SnapshotRed, $relojRed.Elapsed.TotalSeconds)
  Invoke-VBox -Argumentos @('controlvm', $Lab.Vm, 'poweroff') -PermitirFalla | Out-Null
  Wait-VmApagada -TimeoutSeg 60

  # ---- 5. La VM vuelve a "limpio" (sin placa) ----
  if ((Get-VmEstado) -notin 'poweroff', 'aborted', 'saved') { Invoke-VBox -Argumentos @('controlvm', $Lab.Vm, 'poweroff') -PermitirFalla | Out-Null; Wait-VmApagada -TimeoutSeg 60 }
  Invoke-VBox -Argumentos @('snapshot', $Lab.Vm, 'restore', $Lab.Snapshot) | Out-Null
  $nic = (Get-VmInfo)['nic1']
  if ($nic -ne 'none') { throw "Despues de volver a '$($Lab.Snapshot)', nic1=$nic (se esperaba none)." }
  Write-Paso "Listo: '$($Lab.Snapshot)' sin red y '$($Lab.SnapshotRed)' con la red interna."
} finally {
  if ($conRed) {
    # Pase lo que pase, la VM no queda con NAT.
    if ((Get-VmEstado) -notin 'poweroff', 'aborted', 'saved') { Invoke-VBox -Argumentos @('controlvm', $Lab.Vm, 'poweroff') -PermitirFalla | Out-Null; Start-Sleep -Seconds 5 }
    Invoke-VBox -Argumentos @('modifyvm', $Lab.Vm, '--nic1=none') -PermitirFalla | Out-Null
    Write-Paso 'Red quitada (al salir con error).'
  }
  Stop-Transcript | Out-Null
}
