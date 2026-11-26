# Banco de pruebas, L4 (docs/_experiments/banco-de-pruebas/L4.md): aceptacion de la red simulada contra la VM real.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\lab\probar-l4.ps1
#
# Compila una muestra PROPIA (csc de .NET Framework) en D:\APLICACIONES\_tmp-claude-tests\lab-l4. En la PC no se
# ejecuta: solo dentro de la VM del laboratorio.
#  red.exe: resuelve descargas.ejemplo.invalid y hace GET http://descargas.ejemplo.invalid/actualizar.bin. Si recibe
#  respuesta (la de FakeNet), deja el codigo HTTP en C:\Users\Public\amatista-l4-respuesta.txt. Sin red no deja nada.
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$base = 'D:\APLICACIONES\_tmp-claude-tests\lab-l4'
if (Test-Path $base) { Remove-Item -Recurse -Force $base }
New-Item -ItemType Directory -Force $base | Out-Null
$csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'

$redCs = Join-Path $base 'Red.cs'
@'
// Muestra de prueba del laboratorio de Amatista (L4): un dominio y un GET, a nombres de prueba.
using System;
using System.IO;
using System.Net;
public static class Red {
  public static int Main() {
    try { Dns.GetHostAddresses("descargas.ejemplo.invalid"); } catch { }
    try {
      HttpWebRequest pedido = (HttpWebRequest)WebRequest.Create("http://descargas.ejemplo.invalid/actualizar.bin");
      pedido.Timeout = 15000;
      pedido.Proxy = null;
      using (HttpWebResponse respuesta = (HttpWebResponse)pedido.GetResponse()) {
        File.WriteAllText(@"C:\Users\Public\amatista-l4-respuesta.txt", "HTTP " + (int)respuesta.StatusCode);
      }
    } catch (WebException e) {
      HttpWebResponse r = e.Response as HttpWebResponse;
      if (r != null) File.WriteAllText(@"C:\Users\Public\amatista-l4-respuesta.txt", "HTTP " + (int)r.StatusCode);
    } catch { }
    return 0;
  }
}
'@ | Set-Content -Path $redCs -Encoding ASCII
$red = Join-Path $base 'red.exe'
& $csc /nologo /target:exe "/out:$red" $redCs | Out-Host
if (-not (Test-Path $red)) { throw 'No se compilo red.exe.' }

$bundle = Join-Path $base 'l4-red.cjs'
Push-Location $repo
try {
  & npx.cmd esbuild tests/lab/l4-red.ts --bundle --platform=node --format=cjs --external:electron "--outfile=$bundle" --log-level=warning
  if ($LASTEXITCODE -ne 0) { throw 'esbuild fallo' }
  $resultado = Join-Path 'D:\AMATISTA\lab\logs' ("probar-l4-{0}.json" -f (Get-Date -Format 'yyyyMMdd-HHmmss'))
  $env:AMATISTA_STORAGE_ROOT = Join-Path $base 'data'
  $env:AMATISTA_LAB_SAMPLES = $red
  $env:AMATISTA_LAB_RESULT = $resultado
  $env:TEMP = 'D:\APLICACIONES\_tmp-claude-tests'; $env:TMP = $env:TEMP
  & (Join-Path $repo 'node_modules\electron\dist\electron.exe') $bundle | Out-Host
  $codigo = $LASTEXITCODE
  Write-Host "Resultado: $resultado (codigo $codigo)"
  exit $codigo
} finally {
  Pop-Location
}
