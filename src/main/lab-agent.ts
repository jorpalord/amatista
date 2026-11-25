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
//     capa (capacidades y ATT&CK), FLOSS (cadenas), y 7-Zip o lessmsi (contenido de instaladores y comprimidos).
//     Cada herramienta tiene su tope de tiempo; si falla o se pasa, el informe lo dice y se sigue con la siguiente.
//  5. Escribe C:\lab\out\informe.json (esquema de src/shared/lab.ts), con los topes de STATIC_LIMITS.
// Nota: el texto va en una plantilla de TypeScript; por eso el PowerShell no usa el acento grave ni la secuencia
// dolar-llave.
export const LAB_AGENT_FILE = 'agente.ps1'

export const LAB_AGENT_PS1 = String.raw`# Agente del laboratorio de Amatista (L1 y L2). Corre dentro de la VM descartable.
$ErrorActionPreference = 'Stop'
$inicio = (Get-Date).ToString('o')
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
$herramientas = New-Object System.Collections.Generic.List[object]
$versiones = $null
$rutas = $null

<# Corre una herramienta con tope de tiempo. Devuelve la salida (texto) o $null; anota el resultado en $herramientas. #>
function Invoke-Tool([string]$clave, [string]$argumentos, [int]$topeSeg) {
  $exe = $null
  if ($rutas) { $exe = $rutas[$clave] }
  $version = ''
  if ($versiones -and $versiones.ContainsKey($clave)) { $version = Limit-Text $versiones[$clave] $LIM.nombre }
  $reloj = [Diagnostics.Stopwatch]::StartNew()
  $entradaLista = [ordered]@{ nombre = $clave; version = $version; ok = $false; ms = 0; error = $null }
  try {
    if (-not $exe -or -not (Test-Path -LiteralPath $exe)) { throw 'la herramienta no esta en la VM' }
    $out = Join-Path $trabajo ($clave + '.out')
    $err = Join-Path $trabajo ($clave + '.err')
    $p = Start-Process -FilePath $exe -ArgumentList $argumentos -NoNewWindow -PassThru -RedirectStandardOutput $out -RedirectStandardError $err -WorkingDirectory $trabajo
    if (-not $p.WaitForExit($topeSeg * 1000)) {
      try { $p.Kill() } catch { }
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

if ($verificada -and $destino) {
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
    } elseif (-not $pe -or $esInstalador) {
      $t = Invoke-Tool '7z' ('l -slt ' + $q) 180
      if ($t) {
        $tipoArchivo = ''
        if ($t -match '(?m)^Type = (.+)$') { $tipoArchivo = $Matches[1].Trim() }
        if ($tipoArchivo -and $tipoArchivo -notmatch '^(?i)(PE|COFF|ELF|MachO|TE)$') {
          $lista = New-Object System.Collections.Generic.List[object]
          $partes = $t -split '(?m)^----------\s*$'
          $cuerpo = ''
          if ($partes.Count -gt 1) { $cuerpo = $partes[1] }
          foreach ($bloque in ($cuerpo -split '(\r?\n){2,}')) {
            if ($lista.Count -ge $LIM.contenido) { break }
            if ($bloque -match '(?m)^Path = (.+)$') {
              $ruta = $Matches[1].Trim()
              $tam = 0L
              if ($bloque -match '(?m)^Size = (\d+)') { $tam = [int64]$Matches[1] }
              $lista.Add([ordered]@{ ruta = (Limit-Text $ruta $LIM.nombre); tamano = $tam })
            }
          }
          $contenido = $lista.ToArray()
        }
      }
    }
  } catch { Add-ErrorSeccion 'el contenido (7-Zip o lessmsi)' $_ }

  $estatico = [ordered]@{ herramientas = $herramientas.GetRange(0, [Math]::Min($herramientas.Count, $LIM.herramientas)).ToArray(); tipo = $tipo; firma = $firma; pe = $pe; capacidades = $capacidades; cadenas = $cadenas; contenido = $contenido }
  $notas.Add('L2: analisis estatico; la muestra no se ejecuto')
}
if (-not $estatico) { $notas.Add('L1: ciclo vacio; la muestra no se ejecuto ni se analizo') }

$informe = [ordered]@{
  version = 1
  muestra = [ordered]@{ sha256 = $sha; nombre = $nombre; tamano = [int64]$tamano; verificada = $verificada }
  entorno = [ordered]@{ windows = [Environment]::OSVersion.VersionString; inicio = $inicio; fin = (Get-Date).ToString('o') }
  estatico = $estatico
  dinamico = $null
  notas = $notas.ToArray()
}
# ConvertTo-Json y no JavaScriptSerializer: los objetos que pasaron por el pipeline de PowerShell vienen envueltos
# (PSObject) y el serializador los ve como referencias circulares.
[IO.File]::WriteAllText((Join-Path $salida 'informe.json'), ($informe | ConvertTo-Json -Depth 12 -Compress), (New-Object System.Text.UTF8Encoding $false))
`
