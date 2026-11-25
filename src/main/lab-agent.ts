// Banco de pruebas, L1 (docs/_experiments/banco-de-pruebas/L1.md): el agente que corre DENTRO de la VM.
//
// Va como texto en el codigo (asi viaja con la app empaquetada, sin archivos extra). En cada ciclo se copia a
// C:\lab\in con la orden y la muestra cifrada; el snapshot limpio no lo tiene.
//
// Que hace (L1, el ciclo vacio):
//  1. Lee C:\lab\in\orden.json (sha256, nombre, claves en hex) y la borra.
//  2. Comprueba el HMAC de C:\lab\in\muestra.amlab y la descifra (AES-256-CBC, .NET Framework) a C:\lab\in\muestra\.
//     Es el UNICO lugar donde la muestra existe en claro.
//  3. Calcula su SHA-256 y escribe C:\lab\out\informe.json (esquema de src/shared/lab.ts). No ejecuta la muestra.
// Si algo falla, el informe lo dice en "notas" con verificada=false; el ciclo de main lo valida igual.
export const LAB_AGENT_FILE = 'agente.ps1'

export const LAB_AGENT_PS1 = String.raw`# Agente del laboratorio de Amatista (L1). Corre dentro de la VM descartable.
$ErrorActionPreference = 'Stop'
$inicio = (Get-Date).ToString('o')
$notas = New-Object System.Collections.Generic.List[string]
$entrada = 'C:\lab\in'
$salida = 'C:\lab\out'
New-Item -ItemType Directory -Force $salida | Out-Null
$sha = ''; $nombre = 'muestra'; $tamano = 0; $verificada = $false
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
  $notas.Add('L1: ciclo vacio; la muestra no se ejecuto ni se analizo')
} catch {
  $notas.Add('error del agente: ' + $_.Exception.Message)
}
$informe = [ordered]@{
  version = 1
  muestra = [ordered]@{ sha256 = $sha; nombre = $nombre; tamano = [int64]$tamano; verificada = $verificada }
  entorno = [ordered]@{ windows = [Environment]::OSVersion.VersionString; inicio = $inicio; fin = (Get-Date).ToString('o') }
  estatico = $null
  dinamico = $null
  notas = @($notas)
}
[IO.File]::WriteAllText((Join-Path $salida 'informe.json'), ($informe | ConvertTo-Json -Depth 5), (New-Object System.Text.UTF8Encoding $false))
`
