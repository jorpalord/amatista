# Banco de pruebas, L0 (docs/_experiments/banco-de-pruebas/L0.md): activa la evaluacion de Windows de la VM y vuelve a
# tomar el snapshot "limpio".
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\lab\activar-vm.ps1
#
# La evaluacion de Windows 11 Enterprise se activa por internet. Sin red queda "en modo de notificacion" (0xC004F009) y,
# segun Microsoft, se apaga cada hora. Es una etapa de PREPARACION (PLAN.md, regla 5): la VM tiene red solo mientras
# dura este script, con NAT (sin adaptadores en la PC), y solo si no hay muestras adentro (C:\lab\in vacio).
param([int]$TimeoutMin = 20)
. (Join-Path $PSScriptRoot 'comun.ps1')

$sello = Get-Date -Format 'yyyyMMdd-HHmmss'
Start-Transcript -Path (Join-Path $Lab.Logs "activar-vm-$sello.log") | Out-Null
$conRed = $false
try {
  if (-not (Test-VmExiste)) { throw "No existe la VM $($Lab.Vm)." }

  # 1. Desde el snapshot limpio, apagada.
  Write-Paso "Volviendo al snapshot '$($Lab.Snapshot)'..."
  if ((Get-VmEstado) -notin 'poweroff', 'aborted', 'saved') { Invoke-VBox -Argumentos @('controlvm', $Lab.Vm, 'poweroff') -PermitirFalla | Out-Null; Wait-VmApagada -TimeoutSeg 60 }
  Invoke-VBox -Argumentos @('snapshot', $Lab.Vm, 'restore', $Lab.Snapshot) | Out-Null
  Invoke-VBox -Argumentos @('startvm', $Lab.Vm, '--type=headless') | Out-Null
  Wait-Invitado -TimeoutSeg 300 -IntervaloSeg 2 | Out-Null
  $entrada = Invoke-Invitado -Programa 'C:\Windows\System32\cmd.exe' -Argumentos @('/c', 'dir', '/b', '/a', 'C:\lab\in') -PermitirFalla
  if ($entrada.Out.Trim()) { throw "C:\lab\in no esta vacio: no se prende la red con algo adentro." }
  Stop-VmLimpia -TimeoutSeg 300

  # 2. Con NAT, activar.
  Write-Paso 'Prendiendo NAT (solo para activar) y arrancando...'
  Invoke-VBox -Argumentos @('modifyvm', $Lab.Vm, '--nic1=nat', '--cable-connected1=on') | Out-Null
  $conRed = $true
  Invoke-VBox -Argumentos @('startvm', $Lab.Vm, '--type=headless') | Out-Null
  Wait-Invitado -TimeoutSeg 900 -IntervaloSeg 10 | Out-Null
  $slmgr = 'C:\Windows\System32\slmgr.vbs'
  $cscript = 'C:\Windows\System32\cscript.exe'
  $limite = (Get-Date).AddMinutes($TimeoutMin)
  $activada = $false
  do {
    $ato = Invoke-Invitado -Programa $cscript -Argumentos @('//nologo', $slmgr, '/ato') -TimeoutMs 180000 -PermitirFalla
    Write-Paso ("slmgr /ato: " + (($ato.Out + $ato.Err) -replace '\s+', ' ').Trim())
    $dli = Invoke-Invitado -Programa $cscript -Argumentos @('//nologo', $slmgr, '/dli') -TimeoutMs 90000 -PermitirFalla
    $licencia = (($dli.Out -split "`r?`n") | Where-Object { $_ -match ':' } | Select-Object -Last 2) -join ' / '
    Write-Paso "Estado: $licencia"
    # LicenseStatus por WMI: 1 = con licencia (no depende del idioma de Windows).
    $wmi = Invoke-Invitado -Programa 'C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe' -Argumentos @('-NoProfile', '-Command',
      "(Get-CimInstance SoftwareLicensingProduct -Filter `"PartialProductKey IS NOT NULL AND ApplicationID='55c92734-d682-4d71-983e-d6ec3f16059f'`").LicenseStatus") -PermitirFalla
    if ($wmi.Out.Trim() -eq '1') { $activada = $true; break }
    Start-Sleep -Seconds 30
  } while ((Get-Date) -lt $limite)
  if (-not $activada) { throw "Windows no se activo en $TimeoutMin min (LicenseStatus=$($wmi.Out.Trim()))." }
  $xpr = Invoke-Invitado -Programa $cscript -Argumentos @('//nologo', $slmgr, '/xpr') -TimeoutMs 90000 -PermitirFalla
  Write-Paso ("Activada. " + (($xpr.Out -replace '\s+', ' ').Trim()))

  # 3. Sin red otra vez.
  Stop-VmLimpia -TimeoutSeg 300
  Invoke-VBox -Argumentos @('modifyvm', $Lab.Vm, '--nic1=none') | Out-Null
  $conRed = $false
  Write-Paso 'Red quitada (nic1=none).'

  # 4. Snapshot limpio nuevo (estado guardado, como en crear-vm.ps1).
  Invoke-VBox -Argumentos @('startvm', $Lab.Vm, '--type=headless') | Out-Null
  Wait-Invitado -TimeoutSeg 900 -IntervaloSeg 10 | Out-Null
  $limite = (Get-Date).AddMinutes(10)
  function Test-Sesion { $n = (Get-PropiedadInvitado '/VirtualBox/GuestInfo/OS/LoggedInUsers') -as [int]; return ($null -ne $n -and $n -ge 1) }
  while ((Get-Date) -lt $limite -and -not (Test-Sesion)) { Start-Sleep -Seconds 5 }
  if (-not (Test-Sesion)) { throw 'El usuario lab no inicio sesion.' }
  Write-Paso 'Sesion iniciada. Esperando 120 s antes del snapshot...'
  Start-Sleep -Seconds 120
  Invoke-VBox -Argumentos @('controlvm', $Lab.Vm, 'savestate') | Out-Null
  $anterior = $Lab.Snapshot + '-anterior'
  Invoke-VBox -Argumentos @('snapshot', $Lab.Vm, 'edit', $Lab.Snapshot, "--name=$anterior") | Out-Null
  Invoke-VBox -Argumentos @('snapshot', $Lab.Vm, 'take', $Lab.Snapshot, "--description=L0 $($sello): Windows activado, sin red, sesion de lab iniciada (estado guardado)") | Out-Null
  Invoke-VBox -Argumentos @('snapshot', $Lab.Vm, 'delete', $anterior) | Out-Null
  Write-Paso "Snapshot '$($Lab.Snapshot)' rehecho con Windows activado."
} finally {
  if ($conRed) {
    # Pase lo que pase, la VM no queda con red.
    if ((Get-VmEstado) -notin 'poweroff', 'aborted', 'saved') { Invoke-VBox -Argumentos @('controlvm', $Lab.Vm, 'poweroff') -PermitirFalla | Out-Null; Start-Sleep -Seconds 5 }
    Invoke-VBox -Argumentos @('modifyvm', $Lab.Vm, '--nic1=none') -PermitirFalla | Out-Null
    Write-Paso 'Red quitada (al salir con error).'
  }
  Stop-Transcript | Out-Null
}
