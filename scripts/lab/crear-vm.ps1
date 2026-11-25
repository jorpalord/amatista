# Banco de pruebas, L0 (docs/_experiments/banco-de-pruebas/PLAN.md): crea (o rehace, con -Rehacer) la VM del
# laboratorio y la deja en su snapshot "limpio".
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\lab\crear-vm.ps1 [-Rehacer]
#   ... -SoloTerminar: solo el paso 4, sobre una VM ya instalada (si el paso 4 se corto).
#
# Lo que hace, en orden:
#  1. Verifica la ISO de Windows 11 Enterprise de evaluacion con el SHA-256 publicado por Microsoft.
#  2. Crea la VM en D: con todo lo que no hace falta apagado: sin red, sin portapapeles, sin arrastrar, sin carpetas
#     compartidas, sin USB, sin audio, sin escritorio remoto ni grabacion. EFI con arranque seguro y TPM 2.0.
#  3. Instala Windows sola (instalacion desatendida de VirtualBox) con el usuario "lab" (clave al azar, cifrada con
#     DPAPI en D:) y las Guest Additions. Al primer inicio de sesion, como administrador, prepara la VM (abajo).
#  4. Saca los discos de instalacion, reinicia, espera el inicio de sesion automatico y toma el snapshot "limpio"
#     con la VM prendida (volver a el deja la VM lista en segundos).
param([switch]$Rehacer, [switch]$SoloTerminar, [int]$TimeoutInstalacionMin = 120)
. (Join-Path $PSScriptRoot 'comun.ps1')

$sello = Get-Date -Format 'yyyyMMdd-HHmmss'

<# Paso 4: apaga la VM, saca los discos de instalacion, arranca sin ventana, espera el inicio de sesion automatico y toma
   el snapshot "limpio" con la VM prendida. Se puede correr solo sobre una VM ya instalada: -SoloTerminar. #>
function Complete-VmLimpia {
  Write-Paso 'Apagando la VM para sacar los discos de instalacion...'
  Stop-VmLimpia -TimeoutSeg 300
  $info = Get-VmInfo
  foreach ($ranura in @($info.Keys)) {
    if ($ranura -notmatch '^(.+)-(\d+)-(\d+)$') { continue }
    # Se guardan antes del siguiente -match, que pisa $Matches.
    $controlador = $Matches[1]; $puerto = $Matches[2]; $dispositivo = $Matches[3]
    if ($info[$ranura] -match '\.(iso|viso|img)$') {
      Invoke-VBox -Argumentos @('storageattach', $Lab.Vm, "--storagectl=$controlador", "--port=$puerto", "--device=$dispositivo", '--medium=none') | Out-Null
      Write-Paso "Sacado: $($info[$ranura])"
    }
  }
  Write-Paso 'Arrancando otra vez (sin ventana) y esperando el inicio de sesion automatico...'
  Invoke-VBox -Argumentos @('startvm', $Lab.Vm, '--type=headless') | Out-Null
  Wait-Invitado -TimeoutSeg 900 -IntervaloSeg 10 | Out-Null
  $limite = (Get-Date).AddMinutes(10)
  function Test-Sesion { $n = (Get-PropiedadInvitado '/VirtualBox/GuestInfo/OS/LoggedInUsers') -as [int]; return ($null -ne $n -and $n -ge 1) }
  while ((Get-Date) -lt $limite -and -not (Test-Sesion)) { Start-Sleep -Seconds 5 }
  if (-not (Test-Sesion)) { throw 'El usuario lab no inicio sesion solo despues del reinicio.' }
  Write-Paso 'Sesion iniciada. Esperando 120 s a que termine el arranque antes del snapshot...'
  Start-Sleep -Seconds 120
  # Sin --live: con NEM, el snapshot en vivo deja a Windows sin CPU mientras copia la memoria y Windows se cae (0x133,
  # DPC_WATCHDOG_VIOLATION; medido en L0). Se guarda el estado con la VM pausada y el snapshot incluye ese estado:
  # volver a el y arrancar retoma la VM en el mismo instante.
  Invoke-VBox -Argumentos @('controlvm', $Lab.Vm, 'savestate') | Out-Null
  Invoke-VBox -Argumentos @('snapshot', $Lab.Vm, 'take', $Lab.Snapshot, "--description=L0 $($sello): Windows recien instalado, sin red, sesion de lab iniciada (estado guardado)") | Out-Null
  Write-Paso "Snapshot '$($Lab.Snapshot)' tomado. Listo: correr scripts\lab\verificar-vm.ps1."
}

Start-Transcript -Path (Join-Path $Lab.Logs "crear-vm-$sello.log") | Out-Null
try {
  if ($SoloTerminar) {
    if (-not (Test-VmExiste)) { throw "No existe la VM $($Lab.Vm)." }
    Complete-VmLimpia
    return
  }
  # ---- 1. la ISO ----
  $iso = Join-Path $Lab.Descargas $Lab.IsoNombre
  if (-not (Test-Path $iso)) { throw "Falta la ISO: $iso" }
  Write-Paso 'Verificando la ISO (SHA-256)...'
  $hash = (Get-FileHash $iso -Algorithm SHA256).Hash
  if ($hash -ne $Lab.IsoSha256) { throw "La ISO no coincide con el SHA-256 publicado ($hash)." }
  $detect = Invoke-VBox -Argumentos @('unattended', 'detect', "--iso=$iso", '--machine-readable')
  Write-Paso ("ISO verificada. " + (($detect.Out -split "`r?`n" | Where-Object { $_ -match '^(OSTypeId|OSVersion|OSFlavor|OSLanguages|ImageCount)' }) -join ' '))

  # ---- 2. la VM ----
  if (Test-VmExiste) {
    if (-not $Rehacer) { throw "La VM $($Lab.Vm) ya existe. Para rehacerla desde cero: -Rehacer." }
    Write-Paso 'Rehaciendo: se apaga y se borra la VM anterior con sus discos y snapshots.'
    if ((Get-VmEstado) -notin 'poweroff', 'aborted') { Invoke-VBox -Argumentos @('controlvm', $Lab.Vm, 'poweroff') -PermitirFalla | Out-Null; Start-Sleep -Seconds 3 }
    Invoke-VBox -Argumentos @('unregistervm', $Lab.Vm, '--delete-all') | Out-Null
  }
  # La carpeta temporal de las claves: solo este usuario.
  & icacls.exe $Lab.Tmp /inheritance:r /grant:r "$($env:USERNAME):(OI)(CI)F" | Out-Null
  Invoke-VBox -Argumentos @('setproperty', 'machinefolder', $Lab.CarpetaVm) | Out-Null

  Write-Paso "Creando la VM $($Lab.Vm)..."
  Invoke-VBox -Argumentos @('createvm', "--name=$($Lab.Vm)", '--ostype=Windows11_64', "--basefolder=$($Lab.CarpetaVm)", '--register') | Out-Null
  Invoke-VBox -Argumentos @('modifyvm', $Lab.Vm,
    "--memory=$($Lab.MemoriaMB)", "--cpus=$($Lab.Nucleos)", "--paravirt-provider=$($Lab.Paravirt)", '--firmware=efi', '--tpm-type=2.0', '--ioapic=on', '--rtc-use-utc=on',
    '--graphicscontroller=vboxsvga', '--vram=128', '--mouse=ps2', '--keyboard=ps2',
    '--nic1=none', '--nic2=none', '--nic3=none', '--nic4=none',
    '--clipboard-mode=disabled', '--clipboard-file-transfers=disabled', '--drag-and-drop=disabled',
    '--audio-enabled=off', '--usb-ohci=off', '--usb-ehci=off', '--usb-xhci=off',
    '--vrde=off', '--recording=off') | Out-Null
  foreach ($paso in 'inituefivarstore', 'enrollmssignatures', 'enrollorclpk') { Invoke-VBox -Argumentos @('modifynvram', $Lab.Vm, $paso) | Out-Null }
  Invoke-VBox -Argumentos @('modifynvram', $Lab.Vm, 'secureboot', '--enable') | Out-Null

  $carpeta = Join-Path $Lab.CarpetaVm $Lab.Vm
  $disco = Join-Path $carpeta "$($Lab.Vm).vdi"
  Invoke-VBox -Argumentos @('createmedium', 'disk', "--filename=$disco", "--size=$($Lab.DiscoMB)", '--format=VDI', '--variant=Standard') | Out-Null
  Invoke-VBox -Argumentos @('storagectl', $Lab.Vm, '--name=SATA', '--add=sata', '--controller=IntelAhci', '--portcount=4', '--bootable=on') | Out-Null
  Invoke-VBox -Argumentos @('storageattach', $Lab.Vm, '--storagectl=SATA', '--port=0', '--device=0', '--type=hdd', "--medium=$disco") | Out-Null

  # ---- 3. instalacion desatendida ----
  # Lo que corre como administrador al primer inicio de sesion (FirstLogonCommands de la plantilla de VirtualBox).
  $preparar = @'
$ErrorActionPreference = 'Continue'
New-Item -ItemType Directory -Force C:\lab\in, C:\lab\out, C:\lab\registro | Out-Null
$w = 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon'
Remove-ItemProperty -Path $w -Name AutoLogonCount -ErrorAction SilentlyContinue
Set-ItemProperty -Path $w -Name AutoAdminLogon -Value '1'
powercfg /change standby-timeout-ac 0; powercfg /change monitor-timeout-ac 0; powercfg /change disk-timeout-ac 0; powercfg /hibernate off
$p = 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\Personalization'
New-Item -Force $p | Out-Null
Set-ItemProperty $p -Name NoLockScreen -Value 1 -Type DWord
Set-Service wuauserv -StartupType Disabled -ErrorAction SilentlyContinue
"preparado $(Get-Date -Format o)" | Set-Content C:\lab\registro\preparado.txt
'@
  $codificado = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($preparar))
  $postInstalacion = "powershell.exe -NoProfile -ExecutionPolicy Bypass -EncodedCommand $codificado"

  $clave = New-ClaveLab
  Save-ClaveLab $clave
  Write-Paso 'Configurando la instalacion desatendida (usuario lab, Guest Additions) y arrancando la VM sin ventana...'
  Invoke-VBox -Entrada $clave -Argumentos @('unattended', 'install', $Lab.Vm, "--iso=$iso",
    "--user=$($Lab.Usuario)", '--user-password-file=stdin', '--full-user-name=Laboratorio',
    '--install-additions', "--hostname=$($Lab.Hostname)", '--image-index=1',
    "--post-install-command=$postInstalacion", '--start-vm=headless') | Out-Null
  $clave = $null

  Write-Paso "Instalando Windows (hasta $TimeoutInstalacionMin min). Se espera a las Guest Additions y al usuario lab..."
  $version = Wait-Invitado -TimeoutSeg ($TimeoutInstalacionMin * 60) -IntervaloSeg 20
  Write-Paso "La VM responde: $version"
  $limite = (Get-Date).AddMinutes(10)
  do {
    $marca = Invoke-Invitado -Programa 'C:\Windows\System32\cmd.exe' -Argumentos @('/c', 'type', 'C:\lab\registro\preparado.txt') -PermitirFalla
    if ($marca.Code -eq 0 -and $marca.Out -match 'preparado') { break }
    Start-Sleep -Seconds 10
  } while ((Get-Date) -lt $limite)
  if ($marca.Out -notmatch 'preparado') { throw 'La preparacion del primer inicio de sesion no termino (falta C:\lab\registro\preparado.txt).' }
  Write-Paso "Preparacion hecha: $($marca.Out.Trim())"

  Complete-VmLimpia
} finally {
  Stop-Transcript | Out-Null
}
