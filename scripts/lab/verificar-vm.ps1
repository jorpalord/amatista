# Banco de pruebas, L0 (docs/_experiments/banco-de-pruebas/PLAN.md): prueba de aceptacion de la VM del laboratorio.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\lab\verificar-vm.ps1 [-Ciclos 3]
#
# Comprueba la configuracion (todo lo que no hace falta, apagado), el snapshot "limpio", lo que hay dentro de la VM
# (Windows, C:\lab, ningun adaptador de red) y mide el ciclo "volver al snapshot -> la VM responde". Escribe el
# resultado en D:\AMATISTA\lab\logs\verificar-vm-<fecha>.json. Termina con codigo 1 si algo falla.
param([int]$Ciclos = 3, [int]$TopeCicloSeg = 30)
. (Join-Path $PSScriptRoot 'comun.ps1')

$resultados = New-Object System.Collections.Generic.List[object]
function Test-Punto([string]$Nombre, [bool]$Ok, [string]$Detalle = '') {
  $resultados.Add([pscustomobject]@{ nombre = $Nombre; ok = $Ok; detalle = $Detalle })
  Write-Host ("{0} {1}{2}" -f ($(if ($Ok) { 'OK   ' } else { 'FALLA' })), $Nombre, $(if ($Detalle) { " -- $Detalle" } else { '' }))
}

if (-not (Test-VmExiste)) { throw "No existe la VM $($Lab.Vm). Crearla con scripts\lab\crear-vm.ps1." }

# ---- configuracion ----
$info = Get-VmInfo
$nics = @(1..8 | ForEach-Object { $info["nic$_"] } | Where-Object { $_ -and $_ -ne 'none' })
Test-Punto 'sin red: ninguna placa de red' ($nics.Count -eq 0) ("nic1=" + $info['nic1'])
$clip = $info['clipboard']; $arrastrar = $info['draganddrop']
Test-Punto 'sin portapapeles compartido ni arrastrar' ($clip -eq 'disabled' -and $arrastrar -eq 'disabled') "clipboard=$clip draganddrop=$arrastrar"
$compartidas = @($info.Keys | Where-Object { $_ -like 'SharedFolderName*' })
Test-Punto 'sin carpetas compartidas' ($compartidas.Count -eq 0) ($compartidas -join ', ')
Test-Punto 'sin USB' ($info['usb'] -eq 'off' -and $info['ehci'] -eq 'off' -and $info['xhci'] -eq 'off') ("usb=$($info['usb']) ehci=$($info['ehci']) xhci=$($info['xhci'])")
$audio = ($info.Keys | Where-Object { $_ -match '^audio' } | ForEach-Object { "$_=$($info[$_])" }) -join ' '
Test-Punto 'sin audio' ($info['audio_out'] -eq 'off' -or $info['audio'] -eq 'none' -or $info['audio_enabled'] -eq 'off') $audio
Test-Punto 'sin escritorio remoto ni grabacion' ($info['vrde'] -eq 'off' -and ($info['recording_enabled'] -in 'off', $null)) ("vrde=$($info['vrde']) recording=$($info['recording_enabled'])")
# showvminfo de VirtualBox 7.2 no informa el TPM: se lee del .vbox.
$tpm = if ((Get-Content $info['CfgFile'] -Raw) -match '<TrustedPlatformModule type="([^"]+)"') { $Matches[1] } else { 'ninguno' }
Test-Punto 'EFI con arranque seguro y TPM 2.0' ($info['firmware'] -eq 'EFI' -and $info['SecureBoot'] -eq 'on' -and $tpm -eq 'v2_0') ("firmware=$($info['firmware']) secureboot=$($info['SecureBoot']) tpm=$tpm")
Test-Punto "memoria $($Lab.MemoriaMB) MB y $($Lab.Nucleos) nucleos" ([int]$info['memory'] -eq $Lab.MemoriaMB -and [int]$info['cpus'] -eq $Lab.Nucleos) ("memory=$($info['memory']) cpus=$($info['cpus'])")
$discosInstalacion = @($info.Keys | Where-Object { $_ -match '^.+-\d+-\d+$' -and $info[$_] -match '\.(iso|viso|img)$' })
Test-Punto 'sin discos de instalacion conectados' ($discosInstalacion.Count -eq 0) (($discosInstalacion | ForEach-Object { $info[$_] }) -join ', ')
$snapshots = (Invoke-VBox -Argumentos @('snapshot', $Lab.Vm, 'list', '--machinereadable') -PermitirFalla).Out
Test-Punto "snapshot '$($Lab.Snapshot)'" ($snapshots -match ('SnapshotName[^=]*="' + [regex]::Escape($Lab.Snapshot) + '"'))
$todo = Join-Path $Lab.CarpetaVm $Lab.Vm
Test-Punto 'la VM y sus discos en D:' ($info['CfgFile'] -like 'D:\*' -and $todo -like 'D:\*') $info['CfgFile']

# ---- el ciclo: volver al snapshot y esperar que responda ----
$tiempos = @()
for ($i = 1; $i -le $Ciclos; $i++) {
  if ((Get-VmEstado) -notin 'poweroff', 'aborted', 'saved') {
    Invoke-VBox -Argumentos @('controlvm', $Lab.Vm, 'poweroff') -PermitirFalla | Out-Null
    Wait-VmApagada -TimeoutSeg 60
  }
  $reloj = [System.Diagnostics.Stopwatch]::StartNew()
  Invoke-VBox -Argumentos @('snapshot', $Lab.Vm, 'restore', $Lab.Snapshot) | Out-Null
  Invoke-VBox -Argumentos @('startvm', $Lab.Vm, '--type=headless') | Out-Null
  Wait-Invitado -TimeoutSeg 180 -IntervaloSeg 1 | Out-Null
  $reloj.Stop()
  $tiempos += [math]::Round($reloj.Elapsed.TotalSeconds, 1)
}
$peor = ($tiempos | Measure-Object -Maximum).Maximum
Test-Punto "volver al snapshot y responder en menos de $TopeCicloSeg s ($Ciclos veces)" ($peor -lt $TopeCicloSeg) (($tiempos | ForEach-Object { "$_ s" }) -join ', ')

# ---- dentro de la VM ----
$ver = Invoke-Invitado -Programa 'C:\Windows\System32\cmd.exe' -Argumentos @('/c', 'ver') -PermitirFalla
Test-Punto 'Windows 11 de evaluacion (26300) dentro de la VM' ($ver.Code -eq 0 -and $ver.Out -match '26300') $ver.Out.Trim()
$carpetas = Invoke-Invitado -Programa 'C:\Windows\System32\cmd.exe' -Argumentos @('/c', 'if exist C:\lab\in if exist C:\lab\out echo si') -PermitirFalla
Test-Punto 'C:\lab\in y C:\lab\out en la VM' ($carpetas.Out -match 'si')
# L2: las herramientas del analisis estatico, con sus rutas en versiones.json.
$comprobar = "`$v = Get-Content 'C:\lab\herramientas\versiones.json' -Raw | ConvertFrom-Json; `$f = @(`$v.rutas.PSObject.Properties | Where-Object { -not (Test-Path -LiteralPath `$_.Value) } | ForEach-Object { `$_.Name }); '{0}/{1} {2}' -f (@(`$v.rutas.PSObject.Properties).Count - `$f.Count), @(`$v.rutas.PSObject.Properties).Count, (`$f -join ',')"
$herr = Invoke-Invitado -Programa 'C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe' -Argumentos @('-NoProfile', '-Command', $comprobar) -PermitirFalla
Test-Punto 'las herramientas (6 del estatico L2, Procmon y Sysmon L3, FakeNet L4) en la VM' ($herr.Code -eq 0 -and $herr.Out.Trim() -match '^(9/9|8/8)') $herr.Out.Trim()
# L3: la VM ejecuta muestras. UAC apagado (guestcontrol corre como administrador de verdad), C:\lab excluido del
# Defender DE LA VM (si no, borra la muestra antes de verla correr) y Sysmon registrando con su configuracion.
$l3 = Invoke-Invitado -Programa 'C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe' -Argumentos @('-NoProfile', '-Command',
  "`$lua = (Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System').EnableLUA; `$ex = @((Get-MpPreference).ExclusionPath) -contains 'C:\lab'; `$s = (Get-Service Sysmon64 -ErrorAction SilentlyContinue).Status; `$cfg = ((& 'C:\Windows\Sysmon64.exe' -c 2>`$null | Out-String) -replace [char]0, '') -match 'amatista-lab\.xml'; '{0}|{1}|{2}|{3}' -f `$lua, `$ex, `$s, `$cfg") -PermitirFalla
$lua, $exclusion, $sysmon, $config = ($l3.Out.Trim() -split '\|') + @('', '', '', '')
Test-Punto 'UAC apagado en la VM (L3)' ($lua -eq '0') "EnableLUA=$lua"
Test-Punto 'C:\lab excluido del Defender de la VM (L3; el de la PC no se toca)' ($exclusion -eq 'True') "exclusion=$exclusion"
Test-Punto 'Sysmon corriendo en la VM con la configuracion del laboratorio (L3)' ($sysmon -eq 'Running' -and $config -eq 'True') "servicio=$sysmon; config=$config"
$red = Invoke-Invitado -Programa 'C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe' -Argumentos @('-NoProfile', '-Command', '@(Get-NetAdapter -ErrorAction SilentlyContinue).Count') -PermitirFalla
Test-Punto 'la VM no ve ningun adaptador de red' ($red.Code -eq 0 -and $red.Out.Trim() -eq '0') ("adaptadores=" + $red.Out.Trim())
# Justo despues de retomar la VM, WMI puede tardar en responder: hasta 6 intentos.
for ($intento = 1; $intento -le 6; $intento++) {
$lic = Invoke-Invitado -Programa 'C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe' -Argumentos @('-NoProfile', '-Command',
  "`$p = Get-CimInstance SoftwareLicensingProduct -Filter `"PartialProductKey IS NOT NULL AND ApplicationID='55c92734-d682-4d71-983e-d6ec3f16059f'`"; '{0} {1}' -f `$p.LicenseStatus, [math]::Round(`$p.GracePeriodRemaining / 1440)") -PermitirFalla
$estado, $dias = ($lic.Out.Trim() -split ' ') + @('', '')
if ($estado) { break }
Start-Sleep -Seconds 10
}
Test-Punto 'Windows activado (si no, la evaluacion se apaga cada hora)' ($estado -eq '1') "LicenseStatus=$estado; dias que quedan=$dias"
$sesion = (Get-PropiedadInvitado '/VirtualBox/GuestInfo/OS/LoggedInUsers') -as [int]
Test-Punto 'la sesion de lab esta iniciada (para capturas y ventanas en L3)' ($null -ne $sesion -and $sesion -ge 1) "usuarios=$sesion"

# ---- con que motor corre (informativo) ----
$registro = Join-Path $todo 'Logs\VBox.log'
$motor = 'desconocido'
if (Test-Path $registro) {
  $texto = Get-Content $registro -Raw
  if ($texto -match 'NEM:|native execution manager|WHvGetCapability') { $motor = 'hipervisor de Windows (NEM)' }
  elseif ($texto -match 'HM: HMR3Init: Intel CPU with VT-x|VT-x') { $motor = 'VT-x propio de VirtualBox' }
}
Write-Host "Motor de virtualizacion: $motor"

$fallas = @($resultados | Where-Object { -not $_.ok })
$salida = [pscustomobject]@{ fecha = (Get-Date -Format o); vm = $Lab.Vm; motor = $motor; ciclosSeg = $tiempos; resultados = $resultados }
$archivo = Join-Path $Lab.Logs ("verificar-vm-{0}.json" -f (Get-Date -Format 'yyyyMMdd-HHmmss'))
$salida | ConvertTo-Json -Depth 4 | Set-Content -Path $archivo -Encoding UTF8
Write-Host ("{0}/{1} OK. Resultado: {2}" -f ($resultados.Count - $fallas.Count), $resultados.Count, $archivo)
if ($fallas.Count -gt 0) { exit 1 }
