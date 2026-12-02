// Banco de pruebas, L1 y L2 (docs/_experiments/banco-de-pruebas/L1.md y L2.md): el agente que corre DENTRO de la VM.
//
// Va como texto en el codigo (asi viaja con la app empaquetada, sin archivos extra). En cada ciclo se copia a
// C:\lab\in con la orden y la muestra cifrada; el snapshot limpio no lo tiene (si tiene las herramientas, desde L2).
//
// Que hace:
//  1. Lee C:\lab\in\orden.json (sha256, nombre, claves en hex) y la borra.
//  2. Comprueba el HMAC de C:\lab\in\muestra.amlab y la descifra (AES-256-CBC, .NET Framework) a C:\lab\in\muestra\.
//     Es el UNICO lugar donde la muestra existe en claro.
//  3. Calcula su SHA-256 y lo compara con el de la orden.
//  4. L2, analisis estatico (sin ejecutar la muestra), con las herramientas de C:\lab\herramientas (versiones.json):
//     Detect It Easy (tipo), Sigcheck (firma), el PE leido aca mismo (cabecera, secciones con entropia, importaciones),
//     capa (capacidades y ATT&CK), FLOSS (cadenas), y 7-Zip o lessmsi (contenido de instaladores y comprimidos; el
//     indice de Advanced Installer, que ninguna de las dos abre, lo lee el agente).
//     Cada herramienta tiene su tope de tiempo; si falla o se pasa, el informe lo dice y se sigue con la siguiente.
//  5. Escribe C:\lab\out\informe.json (esquema de src/shared/lab.ts), con los topes de STATIC_LIMITS.
// Nota: el texto va en una plantilla de TypeScript; por eso el PowerShell no usa el acento grave ni la secuencia
// dolar-llave.
export const LAB_AGENT_FILE = 'agente.ps1'

export const LAB_AGENT_PS1 = String.raw`# Agente del laboratorio de Amatista (L1 y L2). Corre dentro de la VM descartable.
$ErrorActionPreference = 'Stop'
$inicio = (Get-Date).ToString('o')
# Plazo del agente en segundos: lo pasa la PC como argumento (lo que le queda al ciclo menos lo que necesita para sacar
# el informe). El analisis estatico lo reparte: cada herramienta corre con su tope o con lo que quede, lo que sea menor, y
# el informe sale siempre, aunque sea parcial. Sin argumento (modo manual), sin plazo.
$PLAZO = 0
if ($args.Count -ge 1) { $PLAZO = [int]$args[0] }
$relojAgente = [Diagnostics.Stopwatch]::StartNew()
$RESERVA_INFORME = 30
$RESERVA_DINAMICO = 600
$MIN_HERRAMIENTA = 15
$sinTiempo = New-Object System.Collections.Generic.List[string]
$notas = New-Object System.Collections.Generic.List[string]
$entrada = 'C:\lab\in'
$salida = 'C:\lab\out'
$herramientasDir = 'C:\lab\herramientas'
New-Item -ItemType Directory -Force $salida | Out-Null
$sha = ''; $nombre = 'muestra'; $tamano = 0; $verificada = $false; $destino = $null; $estatico = $null
try {
  $ordenArchivo = Join-Path $entrada 'orden.json'
  $orden = Get-Content -LiteralPath $ordenArchivo -Raw | ConvertFrom-Json
  Remove-Item -LiteralPath $ordenArchivo -Force
  $sha = [string]$orden.sha256
  $nombre = ([string]$orden.nombre) -replace '[\\/:*?"<>|\x00-\x1f]', '_'
  if (-not $nombre) { $nombre = 'muestra' }
  function ConvertFrom-Hex([string]$h) { $b = New-Object byte[] ($h.Length / 2); for ($i = 0; $i -lt $b.Length; $i++) { $b[$i] = [Convert]::ToByte($h.Substring($i * 2, 2), 16) }; return ,$b }
  $claveCifrado = ConvertFrom-Hex ([string]$orden.enc)
  $claveMac = ConvertFrom-Hex ([string]$orden.mac)
  $datos = [IO.File]::ReadAllBytes((Join-Path $entrada 'muestra.amlab'))
  $magia = [Text.Encoding]::ASCII.GetBytes('AMLAB1')
  if ($datos.Length -lt 6 + 16 + 32) { throw 'archivo AMLAB1 demasiado corto' }
  for ($i = 0; $i -lt 6; $i++) { if ($datos[$i] -ne $magia[$i]) { throw 'no es un archivo AMLAB1' } }
  $hmac = New-Object System.Security.Cryptography.HMACSHA256 (, $claveMac)
  $calculado = $hmac.ComputeHash($datos, 0, $datos.Length - 32)
  $diferencia = 0
  for ($i = 0; $i -lt 32; $i++) { $diferencia = $diferencia -bor ($calculado[$i] -bxor $datos[$datos.Length - 32 + $i]) }
  if ($diferencia -ne 0) { throw 'HMAC invalido: la muestra fue alterada en el camino' }
  $aes = New-Object System.Security.Cryptography.AesCryptoServiceProvider
  $aes.Mode = [System.Security.Cryptography.CipherMode]::CBC
  $aes.Padding = [System.Security.Cryptography.PaddingMode]::PKCS7
  $aes.Key = $claveCifrado
  $iv = New-Object byte[] 16
  [Array]::Copy($datos, 6, $iv, 0, 16)
  $aes.IV = $iv
  $descifrador = $aes.CreateDecryptor()
  $plano = $descifrador.TransformFinalBlock($datos, 22, $datos.Length - 22 - 32)
  $carpeta = Join-Path $entrada 'muestra'
  New-Item -ItemType Directory -Force $carpeta | Out-Null
  $destino = Join-Path $carpeta $nombre
  [IO.File]::WriteAllBytes($destino, $plano)
  $tamano = $plano.Length
  $calculadoSha = (Get-FileHash -LiteralPath $destino -Algorithm SHA256).Hash.ToLowerInvariant()
  $verificada = ($calculadoSha -eq $sha)
  if (-not $verificada) { $notas.Add("el SHA-256 descifrado ($calculadoSha) no coincide con el de la orden") }
} catch {
  $notas.Add('error del agente: ' + $_.Exception.Message)
}

# ---------------------------------------------------------------------------------------------------------------
# L2: analisis estatico. La muestra NO se ejecuta.
# ---------------------------------------------------------------------------------------------------------------
$LIM = @{ herramientas = 10; detecciones = 20; secciones = 32; importaciones = 40; funcionesPorDll = 40; capacidades = 150; ataque = 10; destacadas = 100; decodificadas = 50; contenido = 200; nombre = 200; cadena = 300 }

function Limit-Text([object]$v, [int]$max) {
  if ($null -eq $v) { return '' }
  $s = ([string]$v) -replace '[\x00-\x09\x0b-\x1f\x7f]', ''
  if ($s.Length -gt $max) { $s = $s.Substring(0, $max) }
  return $s
}

Add-Type -AssemblyName System.Web.Extensions
$json = New-Object System.Web.Script.Serialization.JavaScriptSerializer
$json.MaxJsonLength = [int]::MaxValue
$json.RecursionLimit = 512

function Read-ToolText([string]$archivo) {
  if (-not (Test-Path -LiteralPath $archivo)) { return '' }
  $b = [IO.File]::ReadAllBytes($archivo)
  if ($b.Length -ge 2 -and $b[0] -eq 0xFF -and $b[1] -eq 0xFE) { return [Text.Encoding]::Unicode.GetString($b, 2, $b.Length - 2) }
  if ($b.Length -ge 2 -and $b[1] -eq 0) { return [Text.Encoding]::Unicode.GetString($b) }
  if ($b.Length -ge 3 -and $b[0] -eq 0xEF -and $b[1] -eq 0xBB -and $b[2] -eq 0xBF) { return [Text.Encoding]::UTF8.GetString($b, 3, $b.Length - 3) }
  return [Text.Encoding]::UTF8.GetString($b)
}

$trabajo = Join-Path $salida 'trabajo'
# Marcas de progreso con la hora, DENTRO de la VM (C:\lab\progreso.txt): no salen nunca de la VM (de ahi sale solo el
# informe). Sirven para ver desde guestcontrol en que fase esta el agente si un ciclo se cuelga (medido en L4).
function Write-Progreso([string]$texto) {
  # Al lado de C:\lab\out (en la VM, C:\lab\progreso.txt); en la prueba de la PC, en su carpeta temporal.
  try { Add-Content -LiteralPath (Join-Path (Split-Path -Parent $salida) 'progreso.txt') -Value ((Get-Date -Format 'HH:mm:ss') + ' ' + $texto) } catch { }
}
Write-Progreso 'agente: inicio'
$herramientas = New-Object System.Collections.Generic.List[object]
$versiones = $null
$rutas = $null

<# Segundos que el analisis estatico puede usar todavia: el plazo menos lo corrido, la escritura del informe y, si se
   ejecuta la muestra, lo que necesita esa parte (sus segundos mas $RESERVA_DINAMICO). Sin plazo, sin limite. #>
function Get-SegundosLibres {
  if ($PLAZO -le 0) { return [int]::MaxValue }
  $reserva = $RESERVA_INFORME
  if ($orden -and $orden.ejecutar -eq $true) { $reserva += [int]$orden.segundos + $RESERVA_DINAMICO }
  return [int][Math]::Floor($PLAZO - $relojAgente.Elapsed.TotalSeconds - $reserva)
}

<# Corre una herramienta con tope de tiempo (el suyo o lo que quede del plazo, lo que sea menor). Devuelve la salida
   (texto) o $null; anota el resultado en $herramientas. Al pasarse mata el ARBOL: capa y FLOSS (PyInstaller) corren en
   un proceso hijo que, si no, seguiria usando el unico nucleo de la VM. #>
function Invoke-Tool([string]$clave, [string]$argumentos, [int]$topeSeg) {
  $exe = $null
  if ($rutas) { $exe = $rutas[$clave] }
  $version = ''
  if ($versiones -and $versiones.ContainsKey($clave)) { $version = Limit-Text $versiones[$clave] $LIM.nombre }
  $reloj = [Diagnostics.Stopwatch]::StartNew()
  $entradaLista = [ordered]@{ nombre = $clave; version = $version; ok = $false; ms = 0; error = $null }
  try {
    if (-not $exe -or -not (Test-Path -LiteralPath $exe)) { throw 'la herramienta no esta en la VM' }
    $libres = Get-SegundosLibres
    $tope = [int][Math]::Min($topeSeg, $libres)
    if ($libres -lt $MIN_HERRAMIENTA) {
      $sinTiempo.Add($clave)
      throw ('sin tiempo: al ciclo le quedaban ' + [Math]::Max(0, $libres) + ' s')
    }
    $out = Join-Path $trabajo ($clave + '.out')
    $err = Join-Path $trabajo ($clave + '.err')
    $p = Start-Process -FilePath $exe -ArgumentList $argumentos -NoNewWindow -PassThru -RedirectStandardOutput $out -RedirectStandardError $err -WorkingDirectory $trabajo
    # Sin leer el handle ya, PowerShell 5.1 deja ExitCode vacio al terminar y una salida limpia sin texto parecia error.
    $null = $p.Handle
    if (-not $p.WaitForExit($tope * 1000)) {
      try { & taskkill.exe /PID $p.Id /T /F 2>&1 | Out-Null } catch { }
      try { if (-not $p.HasExited) { $p.Kill() } } catch { }
      if ($tope -lt $topeSeg) {
        $sinTiempo.Add($clave)
        throw ('se paso de lo que quedaba del ciclo (' + $tope + ' s)')
      }
      throw ('se paso el tope de ' + $topeSeg + ' s')
    }
    $texto = Read-ToolText $out
    if ($p.ExitCode -ne 0 -and -not $texto.Trim()) { throw ('salio con codigo ' + $p.ExitCode + ': ' + (Limit-Text (Read-ToolText $err) 300)) }
    $entradaLista.ok = $true
    return $texto
  } catch {
    $entradaLista.error = Limit-Text $_.Exception.Message 300
    return $null
  } finally {
    $reloj.Stop()
    $entradaLista.ms = [int]$reloj.ElapsedMilliseconds
    $herramientas.Add($entradaLista)
  }
}

function Get-Entropy([byte[]]$b, [int]$inicio, [int]$largo) {
  if ($largo -le 0) { return 0.0 }
  $cuenta = New-Object int[] 256
  $fin = $inicio + $largo
  for ($i = $inicio; $i -lt $fin; $i++) { $cuenta[$b[$i]]++ }
  $e = 0.0
  foreach ($c in $cuenta) { if ($c -gt 0) { $p = $c / $largo; $e -= $p * [Math]::Log($p, 2) } }
  return [Math]::Round($e, 3)
}

function Read-AsciiZ([byte[]]$b, [int]$off, [int]$max) {
  if ($off -lt 0 -or $off -ge $b.Length) { return '' }
  $fin = $off
  while ($fin -lt $b.Length -and $b[$fin] -ne 0 -and ($fin - $off) -lt $max) { $fin++ }
  return [Text.Encoding]::ASCII.GetString($b, $off, $fin - $off)
}

<# El PE, leido aca (sin herramientas). $null si no es un PE valido. #>
function Read-Pe([byte[]]$b) {
  if ($b.Length -lt 64 -or $b[0] -ne 0x4D -or $b[1] -ne 0x5A) { return $null }
  $e = [BitConverter]::ToInt32($b, 0x3C)
  if ($e -lt 0 -or $e + 24 -gt $b.Length -or [BitConverter]::ToUInt32($b, $e) -ne 0x4550) { return $null }
  $maquinaCod = [BitConverter]::ToUInt16($b, $e + 4)
  $nSecciones = [BitConverter]::ToUInt16($b, $e + 6)
  $marca = [BitConverter]::ToUInt32($b, $e + 8)
  $tamOpt = [BitConverter]::ToUInt16($b, $e + 20)
  $caract = [BitConverter]::ToUInt16($b, $e + 22)
  $opt = $e + 24
  if ($opt + $tamOpt -gt $b.Length -or $tamOpt -lt 96) { return $null }
  $magicOpt = [BitConverter]::ToUInt16($b, $opt)
  $pe64 = ($magicOpt -eq 0x20b)
  $subsistemaCod = [BitConverter]::ToUInt16($b, $opt + 68)
  $dd = $opt + 96
  if ($pe64) { $dd = $opt + 112 }
  $nDd = 0
  if ($dd + 0 -le $opt + $tamOpt) { $nDd = [BitConverter]::ToUInt32($b, $dd - 4) }
  function Get-Dir([int]$i) { if ($i -ge $nDd -or ($dd + $i * 8 + 8) -gt ($opt + $tamOpt)) { return @(0, 0) }; return @([BitConverter]::ToUInt32($b, $dd + $i * 8), [BitConverter]::ToUInt32($b, $dd + $i * 8 + 4)) }
  $maquinas = @{ 0x14c = 'x86'; 0x8664 = 'x64'; 0xaa64 = 'ARM64'; 0x1c0 = 'ARM'; 0x1c4 = 'ARMv7' }
  $subsistemas = @{ 1 = 'nativo'; 2 = 'ventanas (GUI)'; 3 = 'consola'; 9 = 'Windows CE'; 10 = 'aplicacion EFI'; 11 = 'driver EFI de arranque'; 12 = 'driver EFI'; 14 = 'Xbox'; 16 = 'aplicacion de arranque' }
  $secciones = New-Object System.Collections.Generic.List[object]
  $tablaSec = $opt + $tamOpt
  $mapa = @()
  for ($i = 0; $i -lt [Math]::Min($nSecciones, 96); $i++) {
    $s = $tablaSec + $i * 40
    if ($s + 40 -gt $b.Length) { break }
    $nombreSec = ([Text.Encoding]::ASCII.GetString($b, $s, 8)).TrimEnd([char]0)
    $vTam = [BitConverter]::ToUInt32($b, $s + 8)
    $va = [BitConverter]::ToUInt32($b, $s + 12)
    $crudo = [BitConverter]::ToUInt32($b, $s + 16)
    $ptr = [BitConverter]::ToUInt32($b, $s + 20)
    $ch = [BitConverter]::ToUInt32($b, $s + 36)
    $largo = [Math]::Max(0, [Math]::Min([int64]$crudo, [int64]$b.Length - [int64]$ptr))
    $ent = 0.0
    if ($ptr -lt $b.Length) { $ent = Get-Entropy $b ([int]$ptr) ([int]$largo) }
    $mapa += ,@($va, [Math]::Max($vTam, $crudo), $ptr)
    if ($secciones.Count -lt $LIM.secciones) {
      $secciones.Add([ordered]@{ nombre = (Limit-Text $nombreSec 16); tamanoVirtual = [int64]$vTam; tamanoCrudo = [int64]$crudo; entropia = [double]$ent; ejecutable = [bool](($ch -band 0x20000000) -ne 0) })
    }
  }
  function Convert-Rva([int64]$rva) { foreach ($m in $mapa) { if ($rva -ge $m[0] -and $rva -lt ($m[0] + $m[1])) { return [int64]($rva - $m[0] + $m[2]) } }; return -1 }
  $importaciones = New-Object System.Collections.Generic.List[object]
  $imp = Get-Dir 1
  $off = Convert-Rva $imp[0]
  if ($imp[0] -ne 0 -and $off -ge 0) {
    for ($k = 0; $k -lt 1000; $k++) {
      $d = $off + $k * 20
      if ($d + 20 -gt $b.Length) { break }
      $oft = [BitConverter]::ToUInt32($b, $d); $nombreRva = [BitConverter]::ToUInt32($b, $d + 12); $ft = [BitConverter]::ToUInt32($b, $d + 16)
      if ($oft -eq 0 -and $nombreRva -eq 0 -and $ft -eq 0) { break }
      if ($importaciones.Count -ge $LIM.importaciones) { break }
      $dll = Read-AsciiZ $b (Convert-Rva $nombreRva) 256
      $funciones = New-Object System.Collections.Generic.List[string]
      $thunk = $oft
      if ($thunk -eq 0) { $thunk = $ft }
      $t = Convert-Rva $thunk
      $paso = 4
      if ($pe64) { $paso = 8 }
      for ($j = 0; $t -ge 0 -and $j -lt 4000; $j++) {
        $p = $t + $j * $paso
        if ($p + $paso -gt $b.Length) { break }
        # El bit alto (ordinal) se lee del ultimo byte: los literales hexadecimales grandes de PowerShell 5.1 son Int64
        # con signo y no se combinan bien con UInt64.
        $vacio = $true
        for ($z = 0; $z -lt $paso; $z++) { if ($b[$p + $z] -ne 0) { $vacio = $false; break } }
        if ($vacio) { break }
        if ($funciones.Count -ge $LIM.funcionesPorDll) { continue }
        $ordinal = ($b[$p + $paso - 1] -band 0x80) -ne 0
        if ($ordinal) {
          $funciones.Add('#' + [BitConverter]::ToUInt16($b, $p))
        } else {
          $rvaNombre = [int64]([BitConverter]::ToUInt32($b, $p) -band 0x7FFFFFFF)
          $funciones.Add((Limit-Text (Read-AsciiZ $b ([int](Convert-Rva $rvaNombre) + 2) 120) 120))
        }
      }
      $importaciones.Add([ordered]@{ dll = (Limit-Text $dll $LIM.nombre); funciones = $funciones.ToArray() })
    }
  }
  $clr = Get-Dir 14
  $compilado = $null
  if ($marca -ne 0) { $compilado = [DateTimeOffset]::FromUnixTimeSeconds([int64]$marca).ToString('o') }
  $maquina = $maquinas[[int]$maquinaCod]
  if (-not $maquina) { $maquina = '0x' + $maquinaCod.ToString('x') }
  $subsistema = $subsistemas[[int]$subsistemaCod]
  if (-not $subsistema) { $subsistema = [string]$subsistemaCod }
  return [ordered]@{ maquina = $maquina; subsistema = $subsistema; compilado = $compilado; dll = [bool](($caract -band 0x2000) -ne 0); dotnet = [bool]($clr[0] -ne 0); secciones = $secciones.ToArray(); importaciones = $importaciones.ToArray() }
}

<# Advanced Installer: un EXE con sus archivos pegados despues del PE y un indice al final, que DIE no reconoce y 7-Zip no
   abre (medido 2026-12-02 con un instalador de 150 MB: el 98,8 % del archivo era overlay). Formato, medido en esa muestra:
   - pie (los ultimos 74 bytes): uint32 0, fin del indice, cantidad de entradas, 100, fin del indice, inicio del indice,
     inicio del overlay, 32 caracteres (un hash), uint32 y "ADVINSTSFX";
   - cada entrada: 3 uint32 (el tercero: 2 = codificada, con los primeros 512 bytes en XOR 0xFF), tamano, offset, largo
     del nombre y el nombre en UTF-16.
   Devuelve $null si no hay pie. Si el indice no cierra exacto (cantidad, nombres, datos dentro del archivo y antes del
   indice, el recorrido termina en el fin que dice el pie), ninguna entrada y el motivo: nada se adivina. #>
function Read-AdvInst([byte[]]$b) {
  $L = [int64]$b.Length
  if ($L -lt 98) { return $null }
  if ([Text.Encoding]::ASCII.GetString($b, $L - 10, 10) -ne 'ADVINSTSFX') { return $null }
  # Las entradas se devuelven como arreglo: un List[object] adentro de un [ordered] rompe @($r.entradas) en PowerShell 5.1
  # ("Los tipos de argumentos no coinciden", medido).
  $res = [ordered]@{ entradas = @(); error = $null }
  $lista = New-Object System.Collections.Generic.List[object]
  $pie = $L - 74
  $fin = [int64][BitConverter]::ToUInt32($b, $pie + 4)
  $n = [int64][BitConverter]::ToUInt32($b, $pie + 8)
  $inicio = [int64][BitConverter]::ToUInt32($b, $pie + 20)
  if ($n -lt 1 -or $n -gt 4096 -or $inicio -ge $fin -or $fin -gt $pie) { $res.error = 'el pie no cierra'; return $res }
  $p = $inicio
  for ($i = 0; $i -lt $n; $i++) {
    if ($p + 24 -gt $fin) { $res.error = 'el indice se corta en la entrada ' + $i; break }
    $cod = [int64][BitConverter]::ToUInt32($b, $p + 8)
    $tam = [int64][BitConverter]::ToUInt32($b, $p + 12)
    $off = [int64][BitConverter]::ToUInt32($b, $p + 16)
    $largo = [int64][BitConverter]::ToUInt32($b, $p + 20)
    if ($largo -lt 1 -or $largo -gt 260 -or ($p + 24 + $largo * 2) -gt $fin) { $res.error = 'nombre invalido en la entrada ' + $i; break }
    $nombreAi = [Text.Encoding]::Unicode.GetString($b, $p + 24, $largo * 2)
    if ($nombreAi -match '[\x00-\x1f]') { $res.error = 'nombre invalido en la entrada ' + $i; break }
    if ($off + $tam -gt $inicio) { $res.error = 'la entrada ' + $i + ' sale de los datos'; break }
    $lista.Add([ordered]@{ nombre = $nombreAi; tamano = $tam; offset = $off; cod = $cod })
    $p += 24 + $largo * 2
  }
  if (-not $res.error -and $p -ne $fin) { $res.error = 'el indice no termina donde dice el pie' }
  if (-not $res.error) { $res.entradas = $lista.ToArray() }
  return $res
}

<# El tipo de comprimido de una entrada del indice por su firma, ya decodificada ('7z', 'zip', 'cab'), o $null. Con
   $destino, ademas la escribe ahi (decodificada). Solo codigos conocidos: 0 (tal cual) y 2 (XOR 0xFF en 512 bytes). #>
function Export-AdvInstEntrada([byte[]]$b, $e, [string]$destino) {
  if ($e.cod -ne 0 -and $e.cod -ne 2) { return $null }
  $cab = [int][Math]::Min(512, $e.tamano)
  if ($cab -lt 6) { return $null }
  $primeros = New-Object byte[] $cab
  [Array]::Copy($b, [int64]$e.offset, $primeros, [int64]0, [int64]$cab)
  if ($e.cod -eq 2) { for ($k = 0; $k -lt $cab; $k++) { $primeros[$k] = $primeros[$k] -bxor 0xFF } }
  $tipoAi = $null
  $cabeceraHex = (($primeros[0..5] | ForEach-Object { $_.ToString('x2') }) -join '')
  if ($cabeceraHex -eq '377abcaf271c') { $tipoAi = '7z' }
  elseif ($cabeceraHex.StartsWith('504b0304')) { $tipoAi = 'zip' }
  elseif ($cabeceraHex.StartsWith('4d534346')) { $tipoAi = 'cab' }
  if (-not $tipoAi -or -not $destino) { return $tipoAi }
  $fs = [IO.File]::Create($destino)
  try {
    $fs.Write($primeros, 0, $cab)
    if ($e.tamano -gt $cab) { $fs.Write($b, [int]($e.offset + $cab), [int]($e.tamano - $cab)) }
  } finally { $fs.Dispose() }
  return $tipoAi
}

<# Los archivos (sin carpetas) de la salida de "7z l -slt": [ordered]@{ ruta; tamano }, hasta $max. #>
function ConvertFrom-Lista7z([string]$t, [int]$max) {
  $lista = New-Object System.Collections.Generic.List[object]
  $partes = $t -split '(?m)^----------\s*$'
  if ($partes.Count -lt 2) { return }
  foreach ($bloque in ($partes[1] -split '(\r?\n){2,}')) {
    if ($lista.Count -ge $max) { break }
    if ($bloque -match '(?m)^(Folder = \+|Attributes = D)') { continue }
    if ($bloque -match '(?m)^Path = (.+)$') {
      $ruta = $Matches[1].Trim()
      $tam = 0L
      if ($bloque -match '(?m)^Size = (\d+)') { $tam = [int64]$Matches[1] }
      $lista.Add([ordered]@{ ruta = $ruta; tamano = $tam })
    }
  }
  return $lista.ToArray()
}

$patrones = [ordered]@{
  url = '(?i)\b(?:https?|ftp)://[^\s"''<>]{3,}'
  ip = '\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b'
  registro = '(?i)(?:HKEY_[A-Z_]+|\bHKLM\b|\bHKCU\b|SOFTWARE\\(?:Microsoft|Classes|Policies|Wow6432Node))'
  comando = '(?i)\b(?:powershell|cmd\.exe|rundll32|regsvr32|schtasks|wmic|certutil|bitsadmin|mshta|vssadmin|bcdedit)\b'
  ruta = '(?i)(?:\b[a-z]:\\[^\s"<>|]{3,}|%(?:appdata|temp|tmp|programdata|userprofile|systemroot|windir|localappdata)%)'
}
# Ruido medido en L2 (notepad.exe): los manifiestos traen version="6.0.0.0" (parece una IP) y espacios de nombres XML
# (http://schemas.microsoft.com/..., parecen URL). No se destacan.
$espaciosXml = '(?i)^(?:https?://)?(?:schemas\.(?:microsoft|openxmlformats|xmlsoap)\.(?:com|org)|www\.w3\.org|ns\.adobe\.com|purl\.org)/'

<# El tipo de una cadena para destacarla (url, ip, registro, comando, ruta) o $null. #>
function Get-TipoCadena([string]$texto) {
  foreach ($tipoP in $patrones.Keys) {
    if ($tipoP -eq 'url') {
      $reales = @([regex]::Matches($texto, $patrones.url) | Where-Object { $_.Value -notmatch $espaciosXml })
      if ($reales.Count -gt 0) { return 'url' }
      continue
    }
    if ($tipoP -eq 'ip') {
      if ($texto -match '(?i)version') { continue }
    }
    if ($texto -match $patrones[$tipoP]) { return $tipoP }
  }
  return $null
}

# L6, modo manual: solo descifrar (el usuario trabaja a mano en la VM); sin analisis.
if ($verificada -and $destino -and $orden -and $orden.soloDescifrar -eq $true) { $notas.Add('L6: modo manual; la muestra quedo descifrada en C:\lab\in\muestra, sin analizar ni ejecutar') }
if ($verificada -and $destino -and -not ($orden -and $orden.soloDescifrar -eq $true)) {
  Write-Progreso 'estatico: inicio'
  # Cada seccion en su propio try: un error en una herramienta (o en leer su salida) no borra lo que dieron las demas.
  function Add-ErrorSeccion([string]$seccion, $err) { $notas.Add('L2: error en ' + $seccion + ': ' + (Limit-Text $err.Exception.Message 300)) }
  New-Item -ItemType Directory -Force $trabajo | Out-Null
  try {
    $vArchivo = Join-Path $herramientasDir 'versiones.json'
    if (Test-Path -LiteralPath $vArchivo) {
      $v = $json.DeserializeObject((Read-ToolText $vArchivo))
      $rutas = $v['rutas']; $versiones = $v['versiones']
    } else { $notas.Add('L2: no estan las herramientas en la VM (C:\lab\herramientas\versiones.json)') }
  } catch { Add-ErrorSeccion 'versiones.json' $_ }
  $q = '"' + $destino + '"'

  # Tipo (Detect It Easy)
  $tipo = $null
  try {
    $t = Invoke-Tool 'diec' ('-j ' + $q) 300
    if ($t) {
      $d = $json.DeserializeObject($t)
      $det = New-Object System.Collections.Generic.List[string]
      $formato = ''
      foreach ($x in @($d['detects'])) {
        if (-not $x) { continue }
        if (-not $formato) { $formato = [string]$x['filetype'] }
        foreach ($val in @($x['values'])) { if ($val -and $det.Count -lt $LIM.detecciones) { $det.Add((Limit-Text $val['string'] $LIM.nombre)) } }
      }
      $tipo = [ordered]@{ formato = (Limit-Text $formato $LIM.nombre); detecciones = $det.ToArray() }
    }
  } catch { Add-ErrorSeccion 'el tipo (Detect It Easy)' $_ }

  # Firma (Sigcheck)
  $firma = $null
  try {
    $t = Invoke-Tool 'sigcheck' ('-accepteula -nobanner -c -a ' + $q) 120
    if ($t) {
      $fila = @($t | ConvertFrom-Csv)[0]
      if ($fila) {
        $firma = [ordered]@{
          estado = (Limit-Text $fila.Verified $LIM.nombre); editor = (Limit-Text $fila.Publisher $LIM.nombre); empresa = (Limit-Text $fila.Company $LIM.nombre)
          producto = (Limit-Text $fila.Product $LIM.nombre); version = (Limit-Text $fila.'File Version' $LIM.nombre); descripcion = (Limit-Text $fila.Description $LIM.nombre)
          nombreOriginal = (Limit-Text $fila.'Original Name' $LIM.nombre)
        }
      }
    }
  } catch { Add-ErrorSeccion 'la firma (Sigcheck)' $_ }

  # El PE (aca mismo)
  $pe = $null
  $reloj = [Diagnostics.Stopwatch]::StartNew()
  $peEntrada = [ordered]@{ nombre = 'lector PE (agente)'; version = 'L2'; ok = $true; ms = 0; error = $null }
  try { $pe = Read-Pe $plano } catch { $peEntrada.ok = $false; $peEntrada.error = Limit-Text $_.Exception.Message 300 }
  $peEntrada.ms = [int]$reloj.ElapsedMilliseconds
  $herramientas.Add($peEntrada)

  $capacidades = $null
  $cadenas = $null
  if ($pe) {
    # Capacidades (capa)
    try {
      $t = Invoke-Tool 'capa' ('-j -q ' + $q) 600
      if ($t) {
        $c = $json.DeserializeObject($t)
        $lista = New-Object System.Collections.Generic.List[object]
        foreach ($regla in @($c['rules'].Values)) {
          if ($lista.Count -ge $LIM.capacidades) { break }
          if (-not $regla) { continue }
          $meta = $regla['meta']
          if ($meta['lib']) { continue }
          $ataque = New-Object System.Collections.Generic.List[string]
          foreach ($a in @($meta['attack'])) { if ($a -and $ataque.Count -lt $LIM.ataque) { $ataque.Add((Limit-Text (([string]$a['id']) + ' ' + ([string]$a['technique']) + ' (' + ([string]$a['tactic']) + ')') 120)) } }
          $lista.Add([ordered]@{ nombre = (Limit-Text $meta['name'] $LIM.nombre); espacio = (Limit-Text $meta['namespace'] $LIM.nombre); attack = $ataque.ToArray() })
        }
        $capacidades = $lista.ToArray()
      }
    } catch { Add-ErrorSeccion 'las capacidades (capa)' $_ }
    # Cadenas (FLOSS): estaticas y decodificadas
    try {
      $t = Invoke-Tool 'floss' ('-j -q --only static decoded -- ' + $q) 600
      if ($t) {
        $f = $json.DeserializeObject($t)
        $s = $f['strings']
        $todas = New-Object System.Collections.Generic.List[string]
        foreach ($k in 'static_strings', 'stack_strings', 'tight_strings', 'decoded_strings') { foreach ($x in @($s[$k])) { if ($x) { $todas.Add([string]$x['string']) } } }
        $vistas = New-Object 'System.Collections.Generic.HashSet[string]'
        $destacadas = New-Object System.Collections.Generic.List[object]
        foreach ($texto in $todas) {
          if ($destacadas.Count -ge $LIM.destacadas) { break }
          $tipoP = Get-TipoCadena $texto
          if ($tipoP) {
            $corto = Limit-Text $texto $LIM.cadena
            if ($vistas.Add($corto)) { $destacadas.Add([ordered]@{ tipo = $tipoP; texto = $corto }) }
          }
        }
        $decodificadas = New-Object System.Collections.Generic.List[string]
        foreach ($k in 'decoded_strings', 'stack_strings', 'tight_strings') { foreach ($x in @($s[$k])) { if ($x -and $decodificadas.Count -lt $LIM.decodificadas) { $decodificadas.Add((Limit-Text $x['string'] $LIM.cadena)) } } }
        $cadenas = [ordered]@{ total = [int]$todas.Count; destacadas = $destacadas.ToArray(); decodificadas = $decodificadas.ToArray() }
      }
    } catch { Add-ErrorSeccion 'las cadenas (FLOSS)' $_ }
  }

  # Contenido: instaladores y comprimidos (no un PE comun: 7-Zip listaria sus secciones)
  $contenido = $null
  try {
    $esInstalador = $false
    if ($tipo) { foreach ($dd in $tipo.detecciones) { if ($dd -match '(?i)installer|sfx|nsis|inno|wix|archive') { $esInstalador = $true } } }
    $esMsi = ($nombre -match '(?i)\.msi$') -or ($tipo -and $tipo.formato -match '(?i)msi')
    $advinst = $null
    if (-not $esMsi -and $pe) { $advinst = Read-AdvInst $plano }
    if ($advinst -and $advinst.error) { $notas.Add('L2: tiene el pie de Advanced Installer (ADVINSTSFX), pero su indice no se reconoce: ' + $advinst.error) }
    if ($esMsi) {
      $t = Invoke-Tool 'lessmsi' ('l -t File ' + $q) 180
      if ($t) {
        $lista = New-Object System.Collections.Generic.List[object]
        foreach ($fila in @($t | ConvertFrom-Csv)) {
          if ($lista.Count -ge $LIM.contenido) { break }
          $n = [string]$fila.FileName
          if ($n.Contains('|')) { $n = $n.Split('|')[1] }
          $tam = 0L
          [void][int64]::TryParse([string]$fila.FileSize, [ref]$tam)
          $lista.Add([ordered]@{ ruta = (Limit-Text $n $LIM.nombre); tamano = $tam })
        }
        $contenido = $lista.ToArray()
      }
    } elseif ($advinst -and -not $advinst.error) {
      # Advanced Installer: las entradas del indice y, adentro de las que son comprimidos (7z, ZIP o CAB), sus archivos
      # con 7-Zip ("<entrada>\<ruta>"). Cada comprimido se escribe decodificado en la carpeta de trabajo y se borra al
      # listarlo. Hasta $MAX_ANIDADOS (cada uno es una herramienta mas en el informe, que guarda hasta 10).
      $MAX_ANIDADOS = 4
      $lista = New-Object System.Collections.Generic.List[object]
      foreach ($entAi in $advinst.entradas) { if ($lista.Count -lt $LIM.contenido) { $lista.Add([ordered]@{ ruta = (Limit-Text $entAi.nombre $LIM.nombre); tamano = [int64]$entAi.tamano }) } }
      $intentos = 0
      $listados = New-Object System.Collections.Generic.List[string]
      $sinListar = New-Object System.Collections.Generic.List[string]
      $dirAi = Join-Path $trabajo 'advinst'
      New-Item -ItemType Directory -Force $dirAi | Out-Null
      foreach ($entAi in $advinst.entradas) {
        $tipoAi = Export-AdvInstEntrada $plano $entAi $null
        if (-not $tipoAi) { continue }
        if ($intentos -ge $MAX_ANIDADOS -or $lista.Count -ge $LIM.contenido) { $sinListar.Add($entAi.nombre); continue }
        $archivoAi = Join-Path $dirAi ('anidado' + $intentos + '.' + $tipoAi)
        $intentos++
        try {
          [void](Export-AdvInstEntrada $plano $entAi $archivoAi)
          $t = Invoke-Tool '7z' ('l -slt "' + $archivoAi + '"') 180
          if ($t) {
            $listados.Add($entAi.nombre)
            foreach ($c in (ConvertFrom-Lista7z $t ($LIM.contenido - $lista.Count))) {
              $lista.Add([ordered]@{ ruta = (Limit-Text ($entAi.nombre + '\' + $c.ruta) $LIM.nombre); tamano = $c.tamano })
            }
          }
        } finally { Remove-Item -LiteralPath $archivoAi -Force -ErrorAction SilentlyContinue }
      }
      $contenido = $lista.ToArray()
      $notaAi = 'L2: instalador de Advanced Installer (su indice lo lee el agente: DIE no lo reconoce y 7-Zip no lo abre): ' + $advinst.entradas.Count + ' archivos'
      if ($listados.Count -gt 0) { $notaAi += '; listados por dentro con 7-Zip: ' + ($listados -join ', ') }
      if ($sinListar.Count -gt 0) { $notaAi += '; sin listar (tope): ' + ($sinListar -join ', ') }
      $notas.Add((Limit-Text $notaAi 500))
    } elseif (-not $pe -or $esInstalador) {
      $t = Invoke-Tool '7z' ('l -slt ' + $q) 180
      if ($t) {
        $tipoArchivo = ''
        if ($t -match '(?m)^Type = (.+)$') { $tipoArchivo = $Matches[1].Trim() }
        if ($tipoArchivo -and $tipoArchivo -notmatch '^(?i)(PE|COFF|ELF|MachO|TE)$') {
          $lista = New-Object System.Collections.Generic.List[object]
          foreach ($c in (ConvertFrom-Lista7z $t $LIM.contenido)) { $lista.Add([ordered]@{ ruta = (Limit-Text $c.ruta $LIM.nombre); tamano = $c.tamano }) }
          $contenido = $lista.ToArray()
        }
      }
    }
  } catch { Add-ErrorSeccion 'el contenido (7-Zip o lessmsi)' $_ }

  $estatico = [ordered]@{ herramientas = $herramientas.GetRange(0, [Math]::Min($herramientas.Count, $LIM.herramientas)).ToArray(); tipo = $tipo; firma = $firma; pe = $pe; capacidades = $capacidades; cadenas = $cadenas; contenido = $contenido }
  $notas.Add('L2: analisis estatico; la muestra no se ejecuto')
}
# ---------------------------------------------------------------------------------------------------------------
# L3: analisis dinamico SIN RED. Solo si la orden lo pide (la aprobacion dura la hace main antes de mandar la orden).
# La muestra corre como usuario estandar (runas /trustlevel) en la sesion de escritorio de "lab" (una tarea programada
# interactiva), con un tope de tiempo; al final se corta todo su arbol de procesos.
# ---------------------------------------------------------------------------------------------------------------
$dinamico = $null
function Get-ToolVersion([string]$k) { if ($versiones -and $versiones.ContainsKey($k)) { return (Limit-Text $versiones[$k] 200) }; return '' }
$DLIM = @{ procesos = 50; archivos = 200; borrados = 100; registro = 200; red = 100; dns = 100; persistencia = 50; texto = 300; simDns = 100; simHttp = 100; simConexiones = 100 }

function Get-Persistencia {
  $s = New-Object 'System.Collections.Generic.HashSet[string]'
  $claves = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run', 'HKCU:\Software\Microsoft\Windows\CurrentVersion\RunOnce', 'HKLM:\Software\Microsoft\Windows\CurrentVersion\Run', 'HKLM:\Software\Microsoft\Windows\CurrentVersion\RunOnce', 'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Run'
  foreach ($k in $claves) {
    if (Test-Path $k) { $it = Get-ItemProperty $k; foreach ($pp in $it.PSObject.Properties) { if ($pp.Name -notmatch '^PS(Path|ParentPath|ChildName|Drive|Provider)$') { [void]$s.Add('run|' + $k + '\' + $pp.Name + ' = ' + $pp.Value) } } }
  }
  foreach ($sv in Get-CimInstance Win32_Service) { [void]$s.Add('servicio|' + $sv.Name + ' = ' + $sv.PathName) }
  foreach ($tk in Get-ScheduledTask) { if ($tk.TaskName -ne 'AmatistaMuestra') { [void]$s.Add('tarea|' + $tk.TaskPath + $tk.TaskName) } }
  foreach ($dir in ($env:APPDATA + '\Microsoft\Windows\Start Menu\Programs\Startup'), 'C:\ProgramData\Microsoft\Windows\Start Menu\Programs\StartUp') {
    if (Test-Path $dir) { foreach ($f in Get-ChildItem $dir -Force) { [void]$s.Add('inicio|' + $f.FullName) } }
  }
  return ,$s
}

# L4 (medido): con la red simulada, FakeNet y Windows llenan el registro de Sysmon y leerlo entero (cada evento a XML en
# PowerShell, con 1 nucleo) tardaba mas que el ciclo. Se le pide al registro SOLO lo necesario, filtrado por XPath:
# 1) las creaciones de procesos (pocas) para armar el arbol; 2) los demas eventos de ESOS procesos (por ProcessGuid).
function Get-SysmonXPath([string]$xpath) {
  $lista = New-Object System.Collections.Generic.List[object]
  try { $ev = Get-WinEvent -LogName 'Microsoft-Windows-Sysmon/Operational' -FilterXPath $xpath -ErrorAction Stop } catch { return ,$lista }
  foreach ($e in $ev) {
    $x = [xml]$e.ToXml()
    $d = @{ _id = $e.Id }
    foreach ($n in $x.Event.EventData.Data) { $d[[string]$n.Name] = [string]$n.InnerText }
    $lista.Add($d)
  }
  return ,$lista
}

<# El arbol de la muestra segun Sysmon y sus eventos (creaciones, red, archivos, registro, DNS), sin leer el resto. #>
function Get-SysmonArbol([datetime]$desde, [string]$imagen) {
  $tiempo = "TimeCreated[@SystemTime>='" + $desde.ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ss.fffZ') + "']"
  $creados = Get-SysmonXPath ('*[System[EventID=1 and ' + $tiempo + ']]')
  $arbol = Get-Arbol $creados $imagen
  $eventos = New-Object System.Collections.Generic.List[object]
  foreach ($c in $creados) { if ($arbol.guids.Contains([string]$c['ProcessGuid'])) { $eventos.Add($c) } }
  $guids = @($arbol.guids)
  for ($i = 0; $i -lt $guids.Count; $i += 20) {
    $tramo = $guids[$i..([Math]::Min($i + 19, $guids.Count - 1))]
    $cond = ($tramo | ForEach-Object { "Data[@Name='ProcessGuid']='" + $_ + "'" }) -join ' or '
    $xp = '*[System[(EventID=3 or EventID=11 or EventID=12 or EventID=13 or EventID=14 or EventID=22 or EventID=23 or EventID=26) and ' + $tiempo + ']] and *[EventData[' + $cond + ']]'
    foreach ($e in (Get-SysmonXPath $xp)) { $eventos.Add($e) }
  }
  return @{ eventos = $eventos; arbol = $arbol }
}

<# Los ProcessGuid del arbol de la muestra (desde el proceso cuya imagen es la muestra), y sus PID. #>
# L3 (medido con 1 nucleo): leer el registro de Sysmon tarda mas que la ventana para ver arrancar la muestra, y el agente
# la daba por no arrancada. Mientras corre, la muestra se SIGUE con la lista de procesos de Windows (instantanea): por la
# ruta del ejecutable y despues sus hijos por proceso padre, creados despues de $desde (contra el reuso de PIDs). Devuelve
# los procesos del arbol que siguen vivos; $conocidos acumula todos los PIDs que tuvo. Sysmon queda para el informe.
function Update-ArbolVivo([string]$imagen, $conocidos, [datetime]$desde) {
  $todos = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue)
  foreach ($p in $todos) {
    if ($p.ExecutablePath -and $p.ExecutablePath -ieq $imagen -and $p.CreationDate -ge $desde) { [void]$conocidos.Add([int]$p.ProcessId) }
  }
  $cambio = $true
  while ($cambio) {
    $cambio = $false
    foreach ($p in $todos) {
      if ($conocidos.Contains([int]$p.ParentProcessId) -and $p.CreationDate -ge $desde -and $conocidos.Add([int]$p.ProcessId)) { $cambio = $true }
    }
  }
  return @($todos | Where-Object { $conocidos.Contains([int]$_.ProcessId) })
}

function Get-Arbol($eventos, [string]$imagen) {
  $guids = New-Object 'System.Collections.Generic.HashSet[string]'
  $pids = New-Object System.Collections.Generic.List[int]
  $creados = @($eventos | Where-Object { $_['_id'] -eq 1 })
  foreach ($c in $creados) { if ($c['Image'] -ieq $imagen) { if ($guids.Add($c['ProcessGuid'])) { $pids.Add([int]$c['ProcessId']) } } }
  $cambio = $true
  while ($cambio) {
    $cambio = $false
    foreach ($c in $creados) { if ($guids.Contains($c['ParentProcessGuid']) -and $guids.Add($c['ProcessGuid'])) { $pids.Add([int]$c['ProcessId']); $cambio = $true } }
  }
  return @{ guids = $guids; pids = $pids }
}

# L4: lee el registro de FakeNet-NG. DNS: todas las consultas; HTTP: metodo, ruta, puerto, Host y proceso; conexiones: las
# que redirigio el Diverter, con el proceso. HTTP y conexiones, solo las del arbol de la muestra si se conoce (pids vacio =
# todas).
# HTTP por proceso: el servidor HTTP de FakeNet 3.5 no anota ni el PID ni el puerto de origen, y la linea "requested" del
# Diverter tampoco trae el puerto de origen. Lo que si hay (codigo de FakeNet 3.5, diverterbase.py): cada servidor le pasa
# al Diverter el puerto de origen de cada pedido (logNbi), el Diverter lo cruza con su tabla puerto de origen -> proceso, y
# AL PARARSE imprime el resumen "Network-Based Indicators" por proceso: "[n] Process ID: pid, Process Name: nombre",
# "Protocol: http", "Source port", "Destination port" y "-Method", "-URI", "-Host"... recortados a 40 caracteres + "...".
# Cada pedido del servidor HTTP se cruza con esas entradas por metodo, URI y Host (recortados igual). Si no se puede saber
# de que proceso es (FakeNet cortado sin resumen, sin entrada, o pedidos distintos que el recorte vuelve iguales y son de
# procesos distintos), el pedido queda "sin proceso" (null) y se muestra igual: nunca se le inventa uno.
# Lineas ancladas al principio, con la fecha y el registro que las escribio: lo que manda la muestra (cabeceras, cuerpos)
# tambien aparece en el registro, pero dentro de lineas de los servidores o en restos de menos de 40 caracteres (el recorte
# del resumen), mas cortos que el prefijo de 42 del Diverter; asi no se puede hacer pasar por el Diverter ni por otro
# servidor. Se parte solo en LF: un CR suelto en una cabecera no arma una linea nueva.
$FN_PRE = '^\d\d/\d\d/\d\d \d\d:\d\d:\d\d [^\[]{1,8}\['
$FN_DIV = $FN_PRE + ' {10}Diverter\] '
$FN_TOPE = 5000

function Get-NbiCorto([string]$v) {
  if ($v.Length -gt 40) { return $v.Substring(0, 40) + '...' }
  return $v
}

function Read-FakeNetLog([string]$archivo, $pidsMuestra) {
  $dnsF = New-Object System.Collections.Generic.List[string]
  $httpTodos = New-Object System.Collections.Generic.List[object]
  $nbis = New-Object System.Collections.Generic.List[object]
  $conF = New-Object System.Collections.Generic.List[object]
  $vistosFn = New-Object 'System.Collections.Generic.HashSet[string]'
  $ultimoHttp = $null
  $hacia = $null
  $nbiProc = $null
  $nbiProto = $null
  $nbiAct = $null
  $texto = [IO.File]::ReadAllText($archivo, [Text.Encoding]::Default)
  foreach ($l in $texto.Split([char]10)) {
    $l = $l.TrimEnd([char]13)
    if ($l -match ($FN_PRE + " *DNS Server\] Received (\w+) request for domain '([^']+)'")) {
      $q = Limit-Text ($Matches[1] + ' ' + $Matches[2]) 300
      if ($dnsF.Count -lt $DLIM.simDns -and $vistosFn.Add('d|' + $q)) { $dnsF.Add($q) }
      continue
    }
    if ($l -match ($FN_PRE + ' *HTTPListener(\d+)\]\s+(GET|POST|PUT|HEAD|DELETE|OPTIONS|PATCH|CONNECT) (\S+) HTTP/')) {
      $ultimoHttp = $null
      if ($httpTodos.Count -lt $FN_TOPE) {
        $ultimoHttp = @{ metodo = $Matches[2]; host = $null; ruta = $Matches[3]; puerto = [int]$Matches[1]; pid = $null; proceso = $null }
        $httpTodos.Add($ultimoHttp)
      }
      continue
    }
    if ($ultimoHttp -and $null -eq $ultimoHttp.host -and $l -match ($FN_PRE + ' *HTTPListener\d+\]\s+Host:\s*(\S+)')) { $ultimoHttp.host = $Matches[1]; continue }
    # Resumen NBI del Diverter (al pararse FakeNet): proceso, protocolo y cada pedido con sus campos.
    if ($l -match ($FN_DIV + '\[\d+\] Process ID: (\S+), Process Name: (.*)$')) {
      $pidN = 0
      $nbiProc = @{ pid = $null; proceso = $null }
      if ([int]::TryParse($Matches[1], [ref]$pidN)) { $nbiProc = @{ pid = $pidN; proceso = (Limit-Text ($Matches[2].Trim() + ' (' + $pidN + ')') 300) } }
      $nbiProto = $null
      $nbiAct = $null
      continue
    }
    if ($nbiProc -and $l -match ($FN_DIV + '\s+Protocol: (\S+)$')) { $nbiProto = $Matches[1]; $nbiAct = $null; continue }
    if ($nbiProc -and $l -match ($FN_DIV + '\s+\d+\.Transport Layer Protocol: ')) {
      $nbiAct = $null
      if ($nbiProto -eq 'http' -and $nbis.Count -lt $FN_TOPE) {
        $nbiAct = @{ pid = $nbiProc.pid; proceso = $nbiProc.proceso; metodo = $null; uri = $null; host = '' }
        $nbis.Add($nbiAct)
      }
      continue
    }
    if ($nbiAct -and $l -match ($FN_DIV + '\s+-([^:]+): (.*)$')) {
      $clave = $Matches[1]
      $valor = $Matches[2]
      if ($clave -ceq 'Method') { $nbiAct.metodo = $valor }
      elseif ($clave -ceq 'URI') { $nbiAct.uri = $valor }
      elseif ($clave -ieq 'Host' -and $nbiAct.host -eq '') { $nbiAct.host = $valor.Trim() }
      continue
    }
    # Formato real de FakeNet-NG 3.5 (medido en la VM): "[Diverter] proceso.exe (pid) requested TCP ip:puerto".
    if ($l -match ($FN_DIV + '(.+?)\s+\((\d+)\)\s+requested\s+(TCP|UDP)\s+(\S+)')) {
      $pidC = [int]$Matches[2]
      $nombreC = $Matches[1].Trim()
      $destinoC = $Matches[3] + ' ' + $Matches[4]
      if (($pidsMuestra.Count -eq 0 -or $pidsMuestra.Contains($pidC)) -and $conF.Count -lt $DLIM.simConexiones -and $vistosFn.Add('c|' + $destinoC + '|' + $nombreC)) {
        $conF.Add([ordered]@{ destino = (Limit-Text $destinoC 300); proceso = (Limit-Text ($nombreC + ' (' + $pidC + ')') 300) })
      }
      continue
    }
    # Formato del README de otras versiones: "from: a -> b" y despues "pid: N name: X".
    if ($l -match ($FN_DIV + '\s*from:\s*\S+\s*->\s*(\S+)')) { $hacia = $Matches[1]; continue }
    if ($hacia -and $l -match ($FN_DIV + '\s*pid:\s*(\d+)\s+name:\s*(.+)$')) {
      $pidC = [int]$Matches[1]
      $nombreC = $Matches[2].Trim()
      if (($pidsMuestra.Count -eq 0 -or $pidsMuestra.Contains($pidC)) -and $conF.Count -lt $DLIM.simConexiones -and $vistosFn.Add('c|' + $hacia + '|' + $nombreC)) {
        $conF.Add([ordered]@{ destino = (Limit-Text $hacia 300); proceso = (Limit-Text ($nombreC + ' (' + $pidC + ')') 300) })
      }
      $hacia = $null
      continue
    }
  }

  # HTTP: cada pedido con su proceso, por grupos de metodo + URI + Host tal como los recorta el resumen NBI.
  # Diccionario de .NET (distingue mayusculas, a diferencia de @{}); separador LF, que no puede estar en una linea.
  $sep = [string][char]10
  $grupos = New-Object 'System.Collections.Generic.Dictionary[string,object]'
  foreach ($h in $httpTodos) {
    $k = $h.metodo + $sep + (Get-NbiCorto $h.ruta) + $sep + (Get-NbiCorto ([string]$h.host))
    if (-not $grupos.ContainsKey($k)) { $grupos[$k] = @{ l = (New-Object System.Collections.Generic.List[object]); n = (New-Object System.Collections.Generic.List[object]) } }
    $grupos[$k].l.Add($h)
  }
  foreach ($e in $nbis) {
    if ($null -eq $e.metodo -or $null -eq $e.uri) { continue }
    $k = $e.metodo + $sep + $e.uri + $sep + $e.host
    if ($grupos.ContainsKey($k)) { $grupos[$k].n.Add($e) }
  }
  foreach ($g in $grupos.Values) {
    if ($g.n.Count -ne $g.l.Count) { continue }
    $procs = New-Object 'System.Collections.Generic.HashSet[string]'
    foreach ($e in $g.n) { [void]$procs.Add([string]$e.proceso) }
    $completos = New-Object 'System.Collections.Generic.HashSet[string]'
    foreach ($h in $g.l) { [void]$completos.Add($h.ruta + $sep + [string]$h.host) }
    # Un solo proceso: todos son suyos. Varios procesos: solo si los pedidos son identicos (entonces da igual cual es cual).
    if ($procs.Count -eq 1 -or $completos.Count -eq 1) {
      for ($i = 0; $i -lt $g.l.Count; $i++) { $g.l[$i].pid = $g.n[$i].pid; $g.l[$i].proceso = $g.n[$i].proceso }
    }
  }
  $httpF = New-Object System.Collections.Generic.List[object]
  foreach ($h in $httpTodos) {
    if ($httpF.Count -ge $DLIM.simHttp) { break }
    if ($null -ne $h.pid -and $pidsMuestra.Count -gt 0 -and -not $pidsMuestra.Contains([int]$h.pid)) { continue }
    $hostF = $null
    if ($null -ne $h.host) { $hostF = Limit-Text $h.host 300 }
    $httpF.Add([ordered]@{ metodo = $h.metodo; host = $hostF; ruta = (Limit-Text $h.ruta 300); puerto = $h.puerto; proceso = $h.proceso })
  }
  return @{ dns = $dnsF.ToArray(); http = $httpF.ToArray(); conexiones = $conF.ToArray() }
}

Write-Progreso 'estatico: fin'
if ($verificada -and $destino -and $orden -and $orden.ejecutar -eq $true) {
  Write-Progreso 'dinamico: inicio'
  $dHerramientas = New-Object System.Collections.Generic.List[object]
  $dError = $null
  $ejecutado = $false
  $comoUsuario = 'estandar'
  $terminoSolo = $false
  $segundos = [int]$orden.segundos
  if ($segundos -le 0) { $segundos = 60 }
  $procmonEntrada = $null
  $procmonResumen = $null
  $antes = $null
  $t0 = $null
  $ejecutar = $null
  # L4: red simulada (FakeNet-NG). Solo si la orden la pide: el arranque desde "limpio-red" y la aprobacion los hace main.
  $conocidos = $null
  $eventosFinales = $null
  $fnEntrada = $null
  $fnProc = $null
  $fnLog = Join-Path $trabajo 'fakenet.log'
  $fnStop = Join-Path $trabajo 'fakenet.stop'
  $simulada = $null
  try {
    New-Item -ItemType Directory -Force $trabajo | Out-Null
    $sysmon = Get-Service -Name Sysmon64 -ErrorAction SilentlyContinue
    $dHerramientas.Add([ordered]@{ nombre = 'sysmon'; version = (Get-ToolVersion 'sysmon'); ok = [bool]($sysmon -and $sysmon.Status -eq 'Running'); ms = 0; error = $(if ($sysmon -and $sysmon.Status -eq 'Running') { $null } else { 'el servicio Sysmon64 no esta corriendo' }) })
    $antes = Get-Persistencia

    # L4: FakeNet-NG contesta adentro de la VM (DNS, HTTP, HTTPS...) y anota cada intento en su registro. Se para
    # creando el archivo de parada (-f). Opciones confirmadas con la ayuda real de FakeNet-NG 3.5 en la VM (-c -v -l -s -f -n;
    # no tiene -p, que si figura en el README de otras versiones).
    if ($orden.redSimulada -eq $true) {
      $fnEntrada = [ordered]@{ nombre = 'fakenet'; version = (Get-ToolVersion 'fakenet'); ok = $false; ms = 0; error = $null }
      $fnExe = $null
      if ($rutas) { $fnExe = $rutas['fakenet'] }
      if ($fnExe -and (Test-Path -LiteralPath $fnExe)) {
        Remove-Item -LiteralPath $fnLog, $fnStop -Force -ErrorAction SilentlyContinue
        # En la red interna no hay nadie: el ARP de la puerta no se resuelve y Windows descarta los paquetes ANTES de que
        # FakeNet los desvie (medido en L4: TCP a cualquier IP de afuera "no conecta"). Una entrada ARP fija con una MAC
        # inventada los deja salir hacia la puerta y FakeNet los desvia. Si alguno se le escapara, iria a esa MAC que no
        # existe en la red interna y la grabacion de la PC lo contaria como "fuera".
        $rutaFn = Get-NetRoute -DestinationPrefix '0.0.0.0/0' -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($rutaFn -and $rutaFn.NextHop -ne '0.0.0.0') {
          New-NetNeighbor -InterfaceIndex $rutaFn.ifIndex -IPAddress $rutaFn.NextHop -LinkLayerAddress '02-00-00-00-00-01' -State Permanent -ErrorAction SilentlyContinue | Out-Null
        }
        $fnProc = Start-Process -FilePath $fnExe -ArgumentList ('-l "' + $fnLog + '" -f "' + $fnStop + '"') -WorkingDirectory (Split-Path -Parent $fnExe) -WindowStyle Hidden -PassThru
        $relojFn = [Diagnostics.Stopwatch]::StartNew()
        while ($relojFn.Elapsed.TotalSeconds -lt 60 -and -not $fnProc.HasExited) {
          if ((Test-Path -LiteralPath $fnLog) -and ((Get-Content -LiteralPath $fnLog -Raw -ErrorAction SilentlyContinue) -match 'Diverter')) { break }
          Start-Sleep -Seconds 1
        }
        Start-Sleep -Seconds 3
        if ($fnProc.HasExited) { $fnEntrada.error = 'FakeNet-NG se cerro al arrancar' }
      } else { $fnEntrada.error = 'FakeNet-NG no esta instalado (scripts/lab/herramientas-l4.ps1)' }
    }

    Write-Progreso ('dinamico: FakeNet ' + $(if ($fnProc) { 'arrancado' } else { 'no pedido' }))
    # Process Monitor: captura en un archivo, desde la sesion de escritorio (tarea interactiva, elevada: UAC esta apagado).
    $pml = Join-Path $trabajo 'captura.pml'
    $procmonExe = $null
    if ($rutas) { $procmonExe = $rutas['procmon'] }
    if ($procmonExe -and (Test-Path -LiteralPath $procmonExe)) {
      $accionPm = New-ScheduledTaskAction -Execute $procmonExe -Argument ('/AcceptEula /Quiet /Minimized /BackingFile "' + $pml + '"')
      $principal = New-ScheduledTaskPrincipal -UserId 'lab' -LogonType Interactive -RunLevel Highest
      Register-ScheduledTask -TaskName 'AmatistaProcmon' -Action $accionPm -Principal $principal -Force | Out-Null
      Start-ScheduledTask -TaskName 'AmatistaProcmon'
      Start-Sleep -Seconds 8
    }

    Write-Progreso 'dinamico: Procmon arrancado'
    # La muestra, como usuario estandar, en la sesion de escritorio.
    $carpetaEj = 'C:\lab\ejecutar'
    New-Item -ItemType Directory -Force $carpetaEj | Out-Null
    $ejecutar = Join-Path $carpetaEj $nombre
    Copy-Item -LiteralPath $destino -Destination $ejecutar -Force
    $t0 = (Get-Date).AddSeconds(-2)
    $accion = New-ScheduledTaskAction -Execute 'C:\Windows\System32\runas.exe' -Argument ('/trustlevel:0x20000 "' + $ejecutar + '"')
    $principalM = New-ScheduledTaskPrincipal -UserId 'lab' -LogonType Interactive -RunLevel Limited
    Register-ScheduledTask -TaskName 'AmatistaMuestra' -Action $accion -Principal $principalM -Force | Out-Null
    Start-ScheduledTask -TaskName 'AmatistaMuestra'

    # Ver arrancar la muestra (lista de procesos, hasta 60 s) y seguirla hasta el tope o hasta que su arbol termine solo.
    # Una muestra que termina en menos de un segundo puede no llegar a verse viva: entonces la confirma Sysmon (abajo).
    $conocidos = New-Object 'System.Collections.Generic.HashSet[int]'
    $reloj = [Diagnostics.Stopwatch]::StartNew()
    $vivos = @()
    while ($reloj.Elapsed.TotalSeconds -lt 60 -and $conocidos.Count -eq 0) {
      $vivos = Update-ArbolVivo $ejecutar $conocidos $t0
      if ($conocidos.Count -eq 0) { Start-Sleep -Milliseconds 500 }
    }
    if ($conocidos.Count -eq 0 -and (Get-SysmonArbol $t0 $ejecutar).arbol.pids.Count -eq 0) {
      # runas /trustlevel no estuvo disponible: se corre directo (con los permisos de lab).
      $comoUsuario = 'administrador'
      $accion = New-ScheduledTaskAction -Execute $ejecutar
      Register-ScheduledTask -TaskName 'AmatistaMuestra' -Action $accion -Principal $principalM -Force | Out-Null
      Start-ScheduledTask -TaskName 'AmatistaMuestra'
      $reloj.Restart()
      while ($reloj.Elapsed.TotalSeconds -lt 60 -and $conocidos.Count -eq 0) {
        $vivos = Update-ArbolVivo $ejecutar $conocidos $t0
        if ($conocidos.Count -eq 0) { Start-Sleep -Milliseconds 500 }
      }
    }
    if ($conocidos.Count -gt 0 -or (Get-SysmonArbol $t0 $ejecutar).arbol.pids.Count -gt 0) {
      $ejecutado = $true
      $reloj.Restart()
      while ($reloj.Elapsed.TotalSeconds -lt $segundos) {
        $vivos = Update-ArbolVivo $ejecutar $conocidos $t0
        if ($vivos.Count -eq 0) { $terminoSolo = $true; break }
        Start-Sleep -Seconds 1
      }
      if (-not $terminoSolo) { foreach ($p in $conocidos) { & taskkill.exe /PID $p /T /F 2>&1 | Out-Null } }
      $segundos = [int][Math]::Ceiling($reloj.Elapsed.TotalSeconds)
    } else { $dError = 'la muestra no arranco (ni como usuario estandar ni directo)' }
    Unregister-ScheduledTask -TaskName 'AmatistaMuestra' -Confirm:$false -ErrorAction SilentlyContinue
  } catch {
    $dError = Limit-Text $_.Exception.Message 300
  }

  Write-Progreso ('dinamico: muestra terminada (ejecutado=' + $ejecutado + ', segundos=' + $segundos + ')')
  # L4: parar FakeNet (archivo de parada; si no responde, se corta).
  if ($fnProc -and -not $fnProc.HasExited) {
    try {
      Set-Content -LiteralPath $fnStop -Value 'fin'
      if (-not $fnProc.WaitForExit(60000)) { & taskkill.exe /PID $fnProc.Id /T /F 2>&1 | Out-Null }
    } catch { }
  }

  Write-Progreso 'dinamico: FakeNet parado'
  # Procmon: terminar la captura y resumir lo que hizo el arbol.
  try {
    if ($procmonExe -and (Test-Path -LiteralPath $procmonExe)) {
      $relojPm = [Diagnostics.Stopwatch]::StartNew()
      $procmonEntrada = [ordered]@{ nombre = 'procmon'; version = (Get-ToolVersion 'procmon'); ok = $false; ms = 0; error = $null }
      $pt = Start-Process -FilePath $procmonExe -ArgumentList '/Terminate' -PassThru -WindowStyle Hidden
      [void]$pt.WaitForExit(60000)
      Unregister-ScheduledTask -TaskName 'AmatistaProcmon' -Confirm:$false -ErrorAction SilentlyContinue
      Start-Sleep -Seconds 2
      $csv = Join-Path $trabajo 'captura.csv'
      if (Test-Path -LiteralPath $pml) {
        $pc = Start-Process -FilePath $procmonExe -ArgumentList ('/AcceptEula /Quiet /Minimized /OpenLog "' + $pml + '" /SaveAs "' + $csv + '"') -PassThru -WindowStyle Hidden
        if (-not $pc.WaitForExit(300000)) { try { $pc.Kill() } catch { }; throw 'pasar la captura a CSV se paso del tope de 300 s' }
        # El arbol final (Sysmon, ya completo) mas los PIDs que se vieron vivos (L3, medido: antes se contaba con la lista
        # de la deteccion y daba 0).
        $pidsArbol = New-Object 'System.Collections.Generic.HashSet[int]'
        # Los eventos de Sysmon se leen UNA vez despues de la muestra y se reusan abajo (con la red simulada el registro
        # crece mucho y leerlo es lento con 1 nucleo).
        if ($t0) { $eventosFinales = Get-SysmonArbol $t0 $ejecutar; foreach ($p in $eventosFinales.arbol.pids) { [void]$pidsArbol.Add([int]$p) } }
        if ($conocidos) { foreach ($p in $conocidos) { [void]$pidsArbol.Add([int]$p) } }
        $cuenta = @{ total = 0; archivo = 0; registro = 0; red = 0; proceso = 0 }
        # Con tope de tiempo (L4, medido): con la red simulada la captura tiene muchisima mas actividad (FakeNet, el
        # Diverter, Windows) y leer el CSV entero en PowerShell con 1 nucleo colgaba el ciclo. Pasado el tope, el conteo
        # queda parcial y lo dice el informe.
        $leer = [IO.File]::OpenText($csv)
        $relojCsv = [Diagnostics.Stopwatch]::StartNew()
        $parcial = $false
        try {
          $cabecera = $leer.ReadLine().TrimStart([char]0xFEFF) -split '","'
          $iPid = [Array]::IndexOf($cabecera, 'PID'); $iOp = [Array]::IndexOf($cabecera, 'Operation')
          while ($null -ne ($linea = $leer.ReadLine())) {
            if ($relojCsv.Elapsed.TotalSeconds -gt 120) { $parcial = $true; break }
            $campos = $linea -split '","'
            if ($campos.Count -le [Math]::Max($iPid, $iOp)) { continue }
            $pidL = 0
            if (-not [int]::TryParse(($campos[$iPid] -replace '"', ''), [ref]$pidL) -or -not $pidsArbol.Contains($pidL)) { continue }
            $op = $campos[$iOp] -replace '"', ''
            $cuenta.total++
            if ($op -like 'Reg*') { $cuenta.registro++ } elseif ($op -match '^(TCP|UDP)') { $cuenta.red++ } elseif ($op -match '^(Process|Thread|Load Image)') { $cuenta.proceso++ } else { $cuenta.archivo++ }
          }
        } finally { $leer.Close() }
        $procmonResumen = [ordered]@{ total = $cuenta.total; archivo = $cuenta.archivo; registro = $cuenta.registro; red = $cuenta.red; proceso = $cuenta.proceso }
        $procmonEntrada.ok = $true
        if ($parcial) { $procmonEntrada.error = 'conteo parcial: se paso el tope de 120 s leyendo la captura' }
      } else { throw 'no quedo la captura (captura.pml)' }
    }
  } catch { if ($procmonEntrada) { $procmonEntrada.error = Limit-Text $_.Exception.Message 300 } }
  if ($procmonEntrada) { $procmonEntrada.ms = [int]$relojPm.ElapsedMilliseconds; $dHerramientas.Add($procmonEntrada) }

  Write-Progreso 'dinamico: Procmon resumido'
  # Lo que hizo el arbol, segun Sysmon.
  $procesos = New-Object System.Collections.Generic.List[object]
  $creadosArch = New-Object System.Collections.Generic.List[string]
  $borradosArch = New-Object System.Collections.Generic.List[string]
  $registro = New-Object System.Collections.Generic.List[object]
  $red = New-Object System.Collections.Generic.List[object]
  $dns = New-Object System.Collections.Generic.List[string]
  $persistencia = New-Object System.Collections.Generic.List[object]
  try {
    if ($t0) {
      if (-not $eventosFinales) { Start-Sleep -Seconds 3; $eventosFinales = Get-SysmonArbol $t0 $ejecutar }
      $eventos = $eventosFinales.eventos
      $arbol = $eventosFinales.arbol
      $vistos = New-Object 'System.Collections.Generic.HashSet[string]'
      foreach ($e in $eventos) {
        if (-not $arbol.guids.Contains([string]$e['ProcessGuid'])) { continue }
        switch ([int]$e['_id']) {
          1 { if ($procesos.Count -lt $DLIM.procesos) { $procesos.Add([ordered]@{ imagen = (Limit-Text $e['Image'] 300); lineaComando = (Limit-Text $e['CommandLine'] 300); padre = (Limit-Text $e['ParentImage'] 300) }) } }
          3 { if ($red.Count -lt $DLIM.red) { $puerto = 0; [void][int]::TryParse([string]$e['DestinationPort'], [ref]$puerto); $red.Add([ordered]@{ destino = (Limit-Text ($e['DestinationIp'] + ' ' + $e['DestinationHostname']).Trim() 300); puerto = $puerto; protocolo = (Limit-Text $e['Protocol'] 20) }) } }
          11 { $f = Limit-Text $e['TargetFilename'] 300; if ($creadosArch.Count -lt $DLIM.archivos -and $vistos.Add('c|' + $f)) { $creadosArch.Add($f) } }
          23 { $f = Limit-Text $e['TargetFilename'] 300; if ($borradosArch.Count -lt $DLIM.borrados -and $vistos.Add('b|' + $f)) { $borradosArch.Add($f) } }
          26 { $f = Limit-Text $e['TargetFilename'] 300; if ($borradosArch.Count -lt $DLIM.borrados -and $vistos.Add('b|' + $f)) { $borradosArch.Add($f) } }
          { $_ -in 12, 13, 14 } { $clave = Limit-Text $e['TargetObject'] 300; if ($registro.Count -lt $DLIM.registro -and $vistos.Add('r|' + $clave + '|' + $e['Details'])) { $registro.Add([ordered]@{ clave = $clave; detalle = (Limit-Text (([string]$e['EventType']) + ' ' + ([string]$e['Details'])).Trim() 300) }) } }
          22 { $q = Limit-Text $e['QueryName'] 300; if ($q -and $dns.Count -lt $DLIM.dns -and $vistos.Add('d|' + $q)) { $dns.Add($q) } }
        }
      }
    }
    if ($antes) {
      $despues = Get-Persistencia
      foreach ($x in $despues) {
        if ($antes.Contains($x) -or $persistencia.Count -ge $DLIM.persistencia) { continue }
        $partes = $x.Split('|', 2)
        $persistencia.Add([ordered]@{ tipo = $partes[0]; detalle = (Limit-Text $partes[1] 300) })
      }
    }
  } catch { if (-not $dError) { $dError = 'leer lo que hizo la muestra: ' + (Limit-Text $_.Exception.Message 250) } }

  Write-Progreso 'dinamico: Sysmon leido'
  # L4: lo que contesto FakeNet. DNS: todas las consultas (Windows tambien pregunta); HTTP y conexiones: solo las del
  # arbol de la muestra si se conoce (el Diverter dice el pid de cada conexion y, en su resumen, el de cada pedido HTTP).
  # El arbol: el de Sysmon mas los PIDs que se vieron vivos (Update-ArbolVivo), como en el resumen de Procmon.
  if ($fnEntrada) {
    $simDns = New-Object System.Collections.Generic.List[string]
    $simHttp = New-Object System.Collections.Generic.List[object]
    $simCon = New-Object System.Collections.Generic.List[object]
    try {
      if (-not (Test-Path -LiteralPath $fnLog)) { throw 'FakeNet-NG no dejo su registro' }
      $pidsMuestra = New-Object 'System.Collections.Generic.HashSet[int]'
      if ($arbol) { foreach ($p in $arbol.pids) { [void]$pidsMuestra.Add([int]$p) } }
      if ($conocidos) { foreach ($p in $conocidos) { [void]$pidsMuestra.Add([int]$p) } }
      $leido = Read-FakeNetLog $fnLog $pidsMuestra
      foreach ($x in $leido.dns) { $simDns.Add($x) }
      foreach ($x in $leido.http) { $simHttp.Add($x) }
      foreach ($x in $leido.conexiones) { $simCon.Add($x) }
      $fnEntrada.ok = (-not $fnEntrada.error)
    } catch { $fnEntrada.error = Limit-Text $_.Exception.Message 300 }
    if ($fnProc) { $fnEntrada.ms = [int]((Get-Date) - $fnProc.StartTime).TotalMilliseconds }
    $dHerramientas.Add($fnEntrada)
    $simulada = [ordered]@{ ok = [bool]$fnEntrada.ok; error = $fnEntrada.error; dns = $simDns.ToArray(); http = $simHttp.ToArray(); conexiones = $simCon.ToArray() }
  }

  Write-Progreso 'dinamico: registro de FakeNet leido'
  $dinamico = [ordered]@{
    ejecutado = $ejecutado; comoUsuario = $comoUsuario; segundos = [int]$segundos; terminoSolo = $terminoSolo; error = $dError
    herramientas = $dHerramientas.ToArray(); procesos = $procesos.ToArray()
    archivos = [ordered]@{ creados = $creadosArch.ToArray(); borrados = $borradosArch.ToArray() }
    registro = $registro.ToArray(); red = $red.ToArray(); dns = $dns.ToArray(); persistencia = $persistencia.ToArray(); procmon = $procmonResumen
    simulada = $simulada
  }
  $notas.Add('L3: la muestra se ejecuto en la VM ' + $(if ($simulada) { 'con red simulada (L4)' } else { 'sin red' }) + ' (' + $comoUsuario + ', ' + $segundos + ' s)')
}
if (-not $estatico) { $notas.Add('L1: ciclo vacio; la muestra no se ejecuto ni se analizo') }
if ($sinTiempo.Count -gt 0) { $notas.Add('parcial: el tiempo del ciclo no alcanzo para ' + ($sinTiempo -join ', ') + ' (plazo del agente: ' + $PLAZO + ' s)') }

$informe = [ordered]@{
  version = 1
  muestra = [ordered]@{ sha256 = $sha; nombre = $nombre; tamano = [int64]$tamano; verificada = $verificada }
  entorno = [ordered]@{ windows = [Environment]::OSVersion.VersionString; inicio = $inicio; fin = (Get-Date).ToString('o') }
  estatico = $estatico
  dinamico = $dinamico
  notas = $notas.ToArray()
}
# ConvertTo-Json y no JavaScriptSerializer: los objetos que pasaron por el pipeline de PowerShell vienen envueltos
# (PSObject) y el serializador los ve como referencias circulares.
[IO.File]::WriteAllText((Join-Path $salida 'informe.json'), ($informe | ConvertTo-Json -Depth 12 -Compress), (New-Object System.Text.UTF8Encoding $false))
`
