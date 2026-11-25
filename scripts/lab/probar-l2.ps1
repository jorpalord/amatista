# Banco de pruebas, L2 (docs/_experiments/banco-de-pruebas/L2.md): aceptacion del analisis estatico contra la VM real.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\lab\probar-l2.ps1
#
# Arma cinco muestras con resultado conocido en D:\APLICACIONES\_tmp-claude-tests\lab-l2 y corre tests\lab\l2-estatico.ts
# con Electron y el storage aislado:
#  1. notepad.exe de Windows (copia): PE x64 nativo, firmado por catalogo (no verificable en la VM, otra build).
#  2. un .exe .NET propio (csc) con cadenas sembradas: una URL, una IP de documentacion, la clave Run, un comando y una
#     ruta. No hace nada al ejecutarse (y en L2 no se ejecuta).
#  3. el MSI real de 7-Zip 26.06 (el que se bajo y verifico para las herramientas).
#  4. un .zip propio con dos archivos de texto.
#  5. sigcheck64.exe: firma de Microsoft incrustada (notepad.exe de Windows 11 esta firmado por catalogo).
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$base = 'D:\APLICACIONES\_tmp-claude-tests\lab-l2'
if (Test-Path $base) { Remove-Item -Recurse -Force $base }
New-Item -ItemType Directory -Force $base | Out-Null

$notepad = Join-Path $base 'notepad.exe'
Copy-Item (Join-Path $env:SystemRoot 'System32\notepad.exe') $notepad

$fuente = Join-Path $base 'Sembrado.cs'
@'
// Muestra de prueba del laboratorio de Amatista (L2): cadenas sembradas para el analisis estatico. No hace nada.
public static class Sembrado {
  public const string Url = "http://descargas.ejemplo.invalid/actualizar.bin";
  public const string Ip = "203.0.113.77";
  public const string Run = "Software\\Microsoft\\Windows\\CurrentVersion\\Run";
  public const string Comando = "powershell -NoProfile -WindowStyle Hidden";
  public const string Ruta = "C:\\Users\\Public\\ejemplo\\tarea.exe";
  public static int Main() { return (Url + Ip + Run + Comando + Ruta).Length > 0 ? 0 : 1; }
}
'@ | Set-Content -Path $fuente -Encoding ASCII
$dotnet = Join-Path $base 'sembrado-dotnet.exe'
& (Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe') /nologo /target:exe "/out:$dotnet" $fuente | Out-Host
if (-not (Test-Path $dotnet)) { throw 'No se compilo la muestra .NET.' }

$msi = Join-Path $base '7z2606-x64.msi'
Copy-Item 'D:\AMATISTA\lab\descargas\herramientas\7z2606-x64.msi' $msi
if ((Get-FileHash $msi -Algorithm SHA256).Hash -ne '6DC822569E777D9A3ECD5FFCBC22B55600AF87E6C5D9810A64E8566CF5A4AF9F') { throw 'El MSI de 7-Zip no es el verificado.' }

$zipDir = Join-Path $base 'zip'
New-Item -ItemType Directory -Force (Join-Path $zipDir 'carpeta') | Out-Null
[IO.File]::WriteAllText((Join-Path $zipDir 'leeme.txt'), 'archivo de prueba del zip.')
[IO.File]::WriteAllText((Join-Path $zipDir 'carpeta\datos.csv'), "a,b`r`n1,2`r`n")
$zip = Join-Path $base 'comprimido.zip'
Compress-Archive -Path (Join-Path $zipDir '*') -DestinationPath $zip

# 5. un binario con firma INCRUSTADA de Microsoft: el sigcheck64.exe bajado (y verificado) para las herramientas.
$firmado = Join-Path $base 'sigcheck64.exe'
Expand-Archive -LiteralPath 'D:\AMATISTA\lab\descargas\herramientas\Sigcheck.zip' -DestinationPath (Join-Path $base 'sigcheck-zip')
Copy-Item (Join-Path $base 'sigcheck-zip\sigcheck64.exe') $firmado
$firma = Get-AuthenticodeSignature -LiteralPath $firmado
if ($firma.Status -ne 'Valid' -or $firma.SignerCertificate.Subject -notmatch '^CN=Microsoft Corporation,') { throw 'sigcheck64.exe no tiene la firma valida de Microsoft.' }

$bundle = Join-Path $base 'l2-estatico.cjs'
Push-Location $repo
try {
  & npx.cmd esbuild tests/lab/l2-estatico.ts --bundle --platform=node --format=cjs --external:electron "--outfile=$bundle" --log-level=warning
  if ($LASTEXITCODE -ne 0) { throw 'esbuild fallo' }
  $resultado = Join-Path 'D:\AMATISTA\lab\logs' ("probar-l2-{0}.json" -f (Get-Date -Format 'yyyyMMdd-HHmmss'))
  $env:AMATISTA_STORAGE_ROOT = Join-Path $base 'data'
  $env:AMATISTA_LAB_SAMPLES = (@($notepad, $dotnet, $msi, $zip, $firmado) -join ';')
  $env:AMATISTA_LAB_RESULT = $resultado
  $env:TEMP = 'D:\APLICACIONES\_tmp-claude-tests'; $env:TMP = $env:TEMP
  & (Join-Path $repo 'node_modules\electron\dist\electron.exe') $bundle | Out-Host
  $codigo = $LASTEXITCODE
  Write-Host "Resultado: $resultado (codigo $codigo)"
  exit $codigo
} finally {
  Pop-Location
}
