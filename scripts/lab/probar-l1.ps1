# Banco de pruebas, L1 (docs/_experiments/banco-de-pruebas/L1.md): aceptacion del ciclo vacio contra la VM real.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\lab\probar-l1.ps1
#
# 1. Compila una muestra de prueba PROPIA: un .exe de .NET que no hace nada, con un marcador de texto al azar
#    (csc.exe de .NET Framework, que trae Windows).
# 2. Arma tests\lab\l1-ciclo.ts con esbuild y lo corre con el Electron del proyecto, con el storage aislado en
#    D:\APLICACIONES\_tmp-claude-tests\lab-l1 (no toca D:\AMATISTA\data).
# 3. Deja el resultado en D:\AMATISTA\lab\logs\probar-l1-<fecha>.json. Codigo 0 solo si todo da bien.
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$base = 'D:\APLICACIONES\_tmp-claude-tests\lab-l1'
if (Test-Path $base) { Remove-Item -Recurse -Force $base }
New-Item -ItemType Directory -Force $base | Out-Null

# ---- la muestra de prueba ----
$marcador = 'AMATISTA-L1-' + [guid]::NewGuid().ToString('N')
$fuente = Join-Path $base 'NoHaceNada.cs'
@"
// Muestra de prueba del laboratorio de Amatista (L1): no hace nada.
public static class NoHaceNada {
  public const string Marcador = "$marcador";
  public static int Main() { return Marcador.Length > 0 ? 0 : 1; }
}
"@ | Set-Content -Path $fuente -Encoding ASCII
$csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$muestra = Join-Path $base 'no-hace-nada.exe'
& $csc /nologo /target:exe "/out:$muestra" $fuente | Out-Host
if (-not (Test-Path $muestra)) { throw 'No se compilo la muestra de prueba.' }
Remove-Item $fuente -Force

# ---- la prueba ----
$bundle = Join-Path $base 'l1-ciclo.cjs'
Push-Location $repo
try {
  & npx.cmd esbuild tests/lab/l1-ciclo.ts --bundle --platform=node --format=cjs --external:electron "--outfile=$bundle" --log-level=warning
  if ($LASTEXITCODE -ne 0) { throw 'esbuild fallo' }
  $resultado = Join-Path 'D:\AMATISTA\lab\logs' ("probar-l1-{0}.json" -f (Get-Date -Format 'yyyyMMdd-HHmmss'))
  $env:AMATISTA_STORAGE_ROOT = Join-Path $base 'data'
  $env:AMATISTA_LAB_SAMPLE = $muestra
  $env:AMATISTA_LAB_MARKER = $marcador
  $env:AMATISTA_LAB_RESULT = $resultado
  $env:TEMP = 'D:\APLICACIONES\_tmp-claude-tests'; $env:TMP = $env:TEMP
  & (Join-Path $repo 'node_modules\electron\dist\electron.exe') $bundle | Out-Host
  $codigo = $LASTEXITCODE
  Write-Host "Resultado: $resultado (codigo $codigo)"
  exit $codigo
} finally {
  Pop-Location
}
