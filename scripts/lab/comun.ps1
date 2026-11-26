# Banco de pruebas, L0 (docs/_experiments/banco-de-pruebas/PLAN.md): lo comun a los scripts de la VM del laboratorio.
#
# Reglas que este archivo hace cumplir:
# - Todo en D: (la VM, la configuracion de VirtualBox, la clave, los temporales y los registros).
# - La clave del usuario "lab" de la VM se genera al azar, se guarda cifrada con DPAPI (solo este usuario de Windows
#   en esta PC la puede leer) y nunca va en la linea de comandos: a VBoxManage le llega por la entrada estandar o por
#   un archivo temporal que se borra apenas termina el comando.
# - VBoxManage se corre con System.Diagnostics.Process (no con `&`): en PowerShell 5.1, la barra de progreso que
#   VBoxManage escribe en stderr se volveria un error.
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 3

$Lab = [ordered]@{
  Raiz       = 'D:\AMATISTA\lab'
  Vm         = 'amatista-lab'
  CarpetaVm  = 'D:\AMATISTA\lab\vm'
  VBoxHome   = 'D:\AMATISTA\lab\virtualbox'
  Descargas  = 'D:\AMATISTA\lab\descargas'
  Credencial = 'D:\AMATISTA\lab\credencial-vm.txt'
  Tmp        = 'D:\AMATISTA\lab\tmp'
  Logs       = 'D:\AMATISTA\lab\logs'
  Usuario    = 'lab'
  Hostname   = 'amatista-lab.lab.local'
  Snapshot   = 'limpio'
  # L4: internet simulado. "limpio-red" es hijo de "limpio" con la placa en una red INTERNA de VirtualBox (sin DHCP,
  # sin otras VMs, sin ruta a la PC ni a internet); FakeNet-NG contesta adentro de la VM.
  SnapshotRed = 'limpio-red'
  RedSimulada = 'amatista-sim'
  IpVm       = '10.66.0.10'
  IpPuerta   = '10.66.0.1'
  MemoriaMB  = 8192
  # 1 nucleo y sin paravirtualizacion: con VBS activo en la PC, VirtualBox corre sobre el hipervisor de Windows (NEM) y
  # con 2 o 4 nucleos la VM se cuelga (en el firmware o en el primer arranque de Windows). Medido en L0 (L0.md).
  Nucleos    = 1
  # Windows 11 26H2 no se instala con 1 nucleo (el instalador lo exige aunque se saltee el chequeo de CPU): la fase
  # WinPE corre con 4 y despues del primer reinicio la VM pasa a 1 (crear-vm.ps1). Medido en L3.
  NucleosInstalacion = 4
  Paravirt   = 'none'
  DiscoMB    = 81920
  # Windows 11 Enterprise de evaluacion 26H2, es-ES (KB5130867, Centro de evaluacion de Microsoft).
  IsoNombre  = '26300.9457.260913-1737.26h2_ge_release_svc_refresh_CLIENTENTERPRISEEVAL_OEMRET_x64FRE_es-es.iso'
  IsoSha256  = '8F344BEAA1C84646534E35F416B2086F6BEF54E521C09A997DC326A330E4C584'
}
$env:VBOX_USER_HOME = $Lab.VBoxHome
$VBoxManage = Join-Path $env:ProgramFiles 'Oracle\VirtualBox\VBoxManage.exe'
if (-not (Test-Path $VBoxManage)) { throw "VirtualBox no esta instalado ($VBoxManage)." }
foreach ($dir in $Lab.Raiz, $Lab.CarpetaVm, $Lab.VBoxHome, $Lab.Tmp, $Lab.Logs) { New-Item -ItemType Directory -Force $dir | Out-Null }

function Write-Paso([string]$Texto) {
  Write-Host ("[{0}] {1}" -f (Get-Date -Format 'HH:mm:ss'), $Texto)
}

function ConvertTo-Argumento([string]$Valor) {
  if ($Valor -eq '') { return '""' }
  if ($Valor -notmatch '[\s"]') { return $Valor }
  # Reglas de CommandLineToArgvW: las barras antes de una comilla se duplican.
  $escapado = [regex]::Replace($Valor, '(\\*)"', { param($m) ($m.Groups[1].Value * 2) + '\"' })
  $escapado = [regex]::Replace($escapado, '(\\+)$', { param($m) $m.Groups[1].Value * 2 })
  return '"' + $escapado + '"'
}

<# Corre VBoxManage. Devuelve { Code, Out, Err }. Sin -PermitirFalla, un codigo distinto de 0 es una excepcion. #>
function Invoke-VBox {
  param([Parameter(Mandatory)][string[]]$Argumentos, [string]$Entrada, [switch]$PermitirFalla)
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $VBoxManage
  $psi.Arguments = ($Argumentos | ForEach-Object { ConvertTo-Argumento $_ }) -join ' '
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.RedirectStandardInput = $PSBoundParameters.ContainsKey('Entrada')
  $psi.EnvironmentVariables['VBOX_USER_HOME'] = $Lab.VBoxHome
  $proceso = [System.Diagnostics.Process]::Start($psi)
  if ($psi.RedirectStandardInput) {
    $proceso.StandardInput.Write($Entrada)
    $proceso.StandardInput.Close()
  }
  $salida = $proceso.StandardOutput.ReadToEndAsync()
  $errores = $proceso.StandardError.ReadToEndAsync()
  $proceso.WaitForExit()
  $resultado = [pscustomobject]@{ Code = $proceso.ExitCode; Out = $salida.Result; Err = $errores.Result }
  if ($resultado.Code -ne 0 -and -not $PermitirFalla) {
    throw ("VBoxManage {0} fallo ({1}): {2}" -f $Argumentos[0], $resultado.Code, $resultado.Err.Trim())
  }
  return $resultado
}

function Test-VmExiste {
  return ((Invoke-VBox -Argumentos @('list', 'vms')).Out -match ('"' + [regex]::Escape($Lab.Vm) + '"'))
}

<# showvminfo --machinereadable como diccionario (clave -> valor sin comillas). #>
function Get-VmInfo {
  $info = @{}
  foreach ($linea in ((Invoke-VBox -Argumentos @('showvminfo', $Lab.Vm, '--machinereadable')).Out -split "`r?`n")) {
    if ($linea -match '^"?([^"=]+)"?=(.*)$') { $info[$Matches[1]] = $Matches[2].Trim('"') }
  }
  return $info
}

function Get-VmEstado { return (Get-VmInfo)['VMState'] }

function Get-PropiedadInvitado([string]$Nombre) {
  $r = Invoke-VBox -Argumentos @('guestproperty', 'get', $Lab.Vm, $Nombre) -PermitirFalla
  if ($r.Out -match 'Value:\s*(.*)') { return $Matches[1].Trim() }
  return $null
}

<# Cuantas veces se reinicio la VM desde que arranco. Se lee con enumerate: "guestproperty get" no devuelve las
   propiedades /VirtualBox/VMInfo (medido en L0). #>
function Get-Reinicios {
  # El patron de "enumerate" tiene que llevar un comodin: con el nombre exacto, VirtualBox 7.2 contesta "No properties
  # found" aunque la propiedad exista (medido en L3).
  $r = Invoke-VBox -Argumentos @('guestproperty', 'enumerate', $Lab.Vm, '/VirtualBox/VMInfo/Reset*') -PermitirFalla
  if ($r.Out -match "/VirtualBox/VMInfo/ResetCounter\s*=\s*'?(\d+)") { return [int]$Matches[1] }
  return $null
}

# ---- la clave del usuario "lab" ----

function New-ClaveLab {
  $alfabeto = [char[]]'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789'
  $bytes = New-Object byte[] 32
  $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
  try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
  return -join ($bytes | ForEach-Object { $alfabeto[$_ % $alfabeto.Length] })
}

function Save-ClaveLab([string]$Clave) {
  ConvertTo-SecureString $Clave -AsPlainText -Force | ConvertFrom-SecureString | Set-Content -Path $Lab.Credencial -Encoding ASCII
}

function Get-ClaveLab {
  if (-not (Test-Path $Lab.Credencial)) { throw "No esta la clave de la VM ($($Lab.Credencial)). Hay que rehacer la VM." }
  $segura = Get-Content $Lab.Credencial | ConvertTo-SecureString
  $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($segura)
  try { return [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
}

<# Corre el bloque con la ruta de un archivo temporal que tiene la clave (solo este usuario lo puede leer) y lo borra. #>
function Use-ArchivoClave([scriptblock]$Bloque) {
  $archivo = Join-Path $Lab.Tmp ([guid]::NewGuid().ToString('N') + '.txt')
  try {
    [IO.File]::WriteAllText($archivo, (Get-ClaveLab))
    return (& $Bloque $archivo)
  } finally {
    Remove-Item $archivo -Force -ErrorAction SilentlyContinue
  }
}

<# Corre un programa en la VM como "lab" y espera su salida. Devuelve { Code, Out, Err }. #>
function Invoke-Invitado {
  param([Parameter(Mandatory)][string]$Programa, [string[]]$Argumentos = @(), [int]$TimeoutMs = 120000, [switch]$PermitirFalla)
  return Use-ArchivoClave {
    param($archivo)
    $comando = @('guestcontrol', $Lab.Vm, 'run', "--username=$($Lab.Usuario)", "--passwordfile=$archivo", "--timeout=$TimeoutMs",
      '--wait-stdout', '--wait-stderr', '--', $Programa) + $Argumentos
    Invoke-VBox -Argumentos $comando -PermitirFalla:$PermitirFalla
  }
}

<# Copia un archivo de la PC a la VM. #>
function Copy-HaciaInvitado([string]$Origen, [string]$Destino) {
  return Use-ArchivoClave {
    param($archivo)
    Invoke-VBox -Argumentos @('guestcontrol', $Lab.Vm, 'copyto', "--username=$($Lab.Usuario)", "--passwordfile=$archivo", "--target-directory=$Destino", $Origen)
  }
}

<# Espera a que la VM responda a guestcontrol (Guest Additions andando y el usuario "lab" valido). #>
function Wait-Invitado([int]$TimeoutSeg = 600, [int]$IntervaloSeg = 5, [switch]$Reencender) {
  $limite = (Get-Date).AddSeconds($TimeoutSeg)
  while ((Get-Date) -lt $limite) {
    # -Reencender (instalacion, L3): la evaluacion de Windows sin activar se apaga sola cada hora (wlms.exe, medido) y
    # las Guest Additions recien instaladas arrancan recien en el inicio siguiente. Si la VM quedo apagada, se prende.
    if ($Reencender -and (Get-VmEstado) -in 'poweroff', 'aborted') {
      Write-Paso 'La VM se apago sola (licencia de evaluacion sin activar o fin de la instalacion): se prende otra vez.'
      Invoke-VBox -Argumentos @('startvm', $Lab.Vm, '--type=headless') | Out-Null
    }
    if (Get-PropiedadInvitado '/VirtualBox/GuestAdd/Version') {
      $r = Invoke-Invitado -Programa 'C:\Windows\System32\cmd.exe' -Argumentos @('/c', 'ver') -TimeoutMs 30000 -PermitirFalla
      if ($r.Code -eq 0 -and $r.Out -match '\d+\.\d+\.\d+') { return $r.Out.Trim() }
    }
    Start-Sleep -Seconds $IntervaloSeg
  }
  throw "La VM no respondio a guestcontrol en $TimeoutSeg s."
}

<# Apaga Windows desde adentro (con NEM, el boton de apagado ACPI se ignora) y espera. Si no responde, corta la energia. #>
function Stop-VmLimpia([int]$TimeoutSeg = 300) {
  if ((Get-VmEstado) -in 'poweroff', 'aborted', 'saved') { return }
  Invoke-Invitado -Programa 'C:\Windows\System32\shutdown.exe' -Argumentos @('/s', '/t', '0', '/f') -TimeoutMs 30000 -PermitirFalla | Out-Null
  try { Wait-VmApagada -TimeoutSeg $TimeoutSeg } catch {
    Invoke-VBox -Argumentos @('controlvm', $Lab.Vm, 'poweroff') -PermitirFalla | Out-Null
    Wait-VmApagada -TimeoutSeg 60
  }
}

<# Con la VM apagada: la arranca sin ventana, espera el inicio de sesion automatico y reemplaza el snapshot "limpio"
   por uno nuevo con el estado guardado (con NEM el snapshot en vivo tira a Windows; ver L0.md). #>
function Update-SnapshotLimpio([Parameter(Mandatory)][string]$Descripcion, [int]$EsperaSeg = 120, [int]$Intentos = 3, [string]$Nombre = $Lab.Snapshot) {
  for ($intento = 1; $intento -le $Intentos; $intento++) {
    Invoke-VBox -Argumentos @('startvm', $Lab.Vm, '--type=headless') | Out-Null
    Wait-Invitado -TimeoutSeg 900 -IntervaloSeg 10 | Out-Null
    $limite = (Get-Date).AddMinutes(10)
    function Test-Sesion { $n = (Get-PropiedadInvitado '/VirtualBox/GuestInfo/OS/LoggedInUsers') -as [int]; return ($null -ne $n -and $n -ge 1) }
    while ((Get-Date) -lt $limite -and -not (Test-Sesion)) { Start-Sleep -Seconds 5 }
    if (-not (Test-Sesion)) { throw 'El usuario lab no inicio sesion.' }
    Write-Paso "Sesion iniciada. Esperando $EsperaSeg s antes del snapshot..."
    Start-Sleep -Seconds $EsperaSeg
    Invoke-VBox -Argumentos @('controlvm', $Lab.Vm, 'savestate') | Out-Null
    # L4: "limpio-red" es hijo de "limpio". Si se rehace "limpio", el "limpio-red" viejo quedaria colgando del anterior
    # (VirtualBox no borra un snapshot con 2 hijos, medido) y ademas desactualizado: se borra; lo rehace herramientas-l4.
    if ($Nombre -eq $Lab.Snapshot -and (Get-Snapshots) -contains $Lab.SnapshotRed) {
      Invoke-VBox -Argumentos @('snapshot', $Lab.Vm, 'delete', $Lab.SnapshotRed) | Out-Null
      Write-Paso "Borrado '$($Lab.SnapshotRed)' (dependia del '$Nombre' anterior): rehacerlo con scripts\lab\herramientas-l4.ps1."
    }
    # La primera vez (L4, "limpio-red") todavia no existe: se toma sin reemplazar nada.
    $anterior = $Nombre + '-anterior'
    $existia = (Get-Snapshots) -contains $Nombre
    if ($existia) { Invoke-VBox -Argumentos @('snapshot', $Lab.Vm, 'edit', $Nombre, "--name=$anterior") | Out-Null }
    Invoke-VBox -Argumentos @('snapshot', $Lab.Vm, 'take', $Nombre, "--description=$Descripcion") | Out-Null
    if ($existia) { Invoke-VBox -Argumentos @('snapshot', $Lab.Vm, 'delete', $anterior) | Out-Null }
    # Un estado guardado puede quedar con guestcontrol roto despues de la primera restauracion (medido en L2: la
    # primera vez anda, las siguientes rechazan toda sesion). Se comprueba con dos restauraciones; si falla, se
    # descarta el estado guardado, se arranca en frio y se toma de nuevo.
    if (Test-SnapshotLimpio -Ciclos 2 -Nombre $Nombre) {
      Write-Paso "Snapshot '$Nombre' rehecho y comprobado (intento $intento): $Descripcion"
      return
    }
    Write-Paso "El snapshot no paso la comprobacion (intento $intento): se descarta el estado guardado y se toma de nuevo."
    if ((Get-VmEstado) -notin 'poweroff', 'aborted', 'saved') { Invoke-VBox -Argumentos @('controlvm', $Lab.Vm, 'poweroff') -PermitirFalla | Out-Null; Wait-VmApagada -TimeoutSeg 60 }
    Invoke-VBox -Argumentos @('snapshot', $Lab.Vm, 'restore', $Nombre) | Out-Null
    Invoke-VBox -Argumentos @('discardstate', $Lab.Vm) | Out-Null
  }
  throw "El snapshot '$Nombre' no paso la comprobacion en $Intentos intentos."
}

<# Restaura el snapshot limpio $Ciclos veces y comprueba que guestcontrol responda cada vez (tope 90 s). Lo deja
   restaurado (estado guardado). #>
function Test-SnapshotLimpio([int]$Ciclos = 2, [string]$Nombre = $Lab.Snapshot) {
  for ($c = 1; $c -le $Ciclos; $c++) {
    if ((Get-VmEstado) -notin 'poweroff', 'aborted', 'saved') { Invoke-VBox -Argumentos @('controlvm', $Lab.Vm, 'poweroff') -PermitirFalla | Out-Null; Wait-VmApagada -TimeoutSeg 60 }
    Invoke-VBox -Argumentos @('snapshot', $Lab.Vm, 'restore', $Nombre) | Out-Null
    Invoke-VBox -Argumentos @('startvm', $Lab.Vm, '--type=headless') | Out-Null
    $limite = (Get-Date).AddSeconds(90)
    $ok = $false
    while ((Get-Date) -lt $limite) {
      $r = Invoke-Invitado -Programa 'C:\Windows\System32\cmd.exe' -Argumentos @('/c', 'ver') -TimeoutMs 20000 -PermitirFalla
      if ($r.Code -eq 0) { $ok = $true; break }
      Start-Sleep -Milliseconds 500
    }
    if (-not $ok) { Write-Paso "Comprobacion del snapshot: guestcontrol no respondio en la restauracion $c."; return $false }
  }
  if ((Get-VmEstado) -notin 'poweroff', 'aborted', 'saved') { Invoke-VBox -Argumentos @('controlvm', $Lab.Vm, 'poweroff') -PermitirFalla | Out-Null; Wait-VmApagada -TimeoutSeg 60 }
  Invoke-VBox -Argumentos @('snapshot', $Lab.Vm, 'restore', $Nombre) | Out-Null
  return $true
}

<# Los nombres de los snapshots de la VM. #>
function Get-Snapshots {
  $r = Invoke-VBox -Argumentos @('snapshot', $Lab.Vm, 'list', '--machinereadable') -PermitirFalla
  return @(([regex]'(?m)^SnapshotName(?:-[\d-]+)?="([^"]*)"').Matches($r.Out) | ForEach-Object { $_.Groups[1].Value })
}

<# Vuelve al snapshot limpio y arranca la VM sin ventana, lista para guestcontrol. #>
function Start-DesdeLimpio {
  if ((Get-VmEstado) -notin 'poweroff', 'aborted', 'saved') { Invoke-VBox -Argumentos @('controlvm', $Lab.Vm, 'poweroff') -PermitirFalla | Out-Null; Wait-VmApagada -TimeoutSeg 60 }
  Invoke-VBox -Argumentos @('snapshot', $Lab.Vm, 'restore', $Lab.Snapshot) | Out-Null
  Invoke-VBox -Argumentos @('startvm', $Lab.Vm, '--type=headless') | Out-Null
  Wait-Invitado -TimeoutSeg 300 -IntervaloSeg 2 | Out-Null
}

function Wait-VmApagada([int]$TimeoutSeg = 300) {
  $limite = (Get-Date).AddSeconds($TimeoutSeg)
  while ((Get-Date) -lt $limite) {
    if ((Get-VmEstado) -in 'poweroff', 'aborted', 'saved') { return }
    Start-Sleep -Seconds 2
  }
  throw "La VM no se apago en $TimeoutSeg s."
}
