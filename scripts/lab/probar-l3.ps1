# Banco de pruebas, L3 (docs/_experiments/banco-de-pruebas/L3.md): aceptacion del analisis dinamico contra la VM real.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\lab\probar-l3.ps1
#
# Compila dos muestras PROPIAS (csc de .NET Framework) en D:\APLICACIONES\_tmp-claude-tests\lab-l3. En la PC no se
# ejecutan: solo dentro de la VM del laboratorio.
#  1. actua.exe: deja rastros conocidos y termina. Crea un archivo en %TEMP% (y lo borra) y otro en C:\Users\Public,
#     escribe un valor en HKCU\...\Run, crea una tarea programada, lanza cmd.exe, consulta ejemplo.invalid por DNS e
#     intenta conectarse a 203.0.113.77:443 (una IP de documentacion). Todo apunta a nombres de prueba.
#  2. dormilon.exe: duerme 10 minutos (para el tope de tiempo).
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$base = 'D:\APLICACIONES\_tmp-claude-tests\lab-l3'
if (Test-Path $base) { Remove-Item -Recurse -Force $base }
New-Item -ItemType Directory -Force $base | Out-Null
$csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'

$actuaCs = Join-Path $base 'Actua.cs'
@'
// Muestra de prueba del laboratorio de Amatista (L3). Deja rastros conocidos dentro de la VM y termina.
using System;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Net.Sockets;
using Microsoft.Win32;
public static class Actua {
  static void Probar(Action a) { try { a(); } catch { } }
  public static int Main() {
    string temp = Path.Combine(Path.GetTempPath(), "amatista-l3-temp.txt");
    Probar(() => File.WriteAllText(temp, "prueba L3"));
    Probar(() => File.WriteAllText(@"C:\Users\Public\amatista-l3-public.txt", "prueba L3"));
    Probar(() => { using (RegistryKey k = Registry.CurrentUser.CreateSubKey(@"Software\Microsoft\Windows\CurrentVersion\Run")) { k.SetValue("AmatistaPruebaL3", @"C:\Users\Public\amatista-l3-public.txt"); } });
    Probar(() => { Process p = Process.Start(new ProcessStartInfo("schtasks.exe", "/create /f /tn AmatistaPruebaL3 /tr \"cmd.exe /c echo L3\" /sc daily /st 09:00") { UseShellExecute = false, CreateNoWindow = true }); p.WaitForExit(30000); });
    Probar(() => { Process p = Process.Start(new ProcessStartInfo("cmd.exe", "/c echo hola L3") { UseShellExecute = false, CreateNoWindow = true }); p.WaitForExit(30000); });
    Probar(() => Dns.GetHostAddresses("ejemplo.invalid"));
    Probar(() => { using (TcpClient c = new TcpClient()) { IAsyncResult r = c.BeginConnect("203.0.113.77", 443, null, null); r.AsyncWaitHandle.WaitOne(3000); } });
    Probar(() => File.Delete(temp));
    return 0;
  }
}
'@ | Set-Content -Path $actuaCs -Encoding ASCII
$actua = Join-Path $base 'actua.exe'
& $csc /nologo /target:exe "/out:$actua" $actuaCs | Out-Host
if (-not (Test-Path $actua)) { throw 'No se compilo actua.exe.' }

$dormilonCs = Join-Path $base 'Dormilon.cs'
@'
// Muestra de prueba del laboratorio de Amatista (L3): duerme 10 minutos.
public static class Dormilon { public static int Main() { System.Threading.Thread.Sleep(600000); return 0; } }
'@ | Set-Content -Path $dormilonCs -Encoding ASCII
$dormilon = Join-Path $base 'dormilon.exe'
& $csc /nologo /target:exe "/out:$dormilon" $dormilonCs | Out-Host
if (-not (Test-Path $dormilon)) { throw 'No se compilo dormilon.exe.' }

$bundle = Join-Path $base 'l3-dinamico.cjs'
Push-Location $repo
try {
  & npx.cmd esbuild tests/lab/l3-dinamico.ts --bundle --platform=node --format=cjs --external:electron "--outfile=$bundle" --log-level=warning
  if ($LASTEXITCODE -ne 0) { throw 'esbuild fallo' }
  $resultado = Join-Path 'D:\AMATISTA\lab\logs' ("probar-l3-{0}.json" -f (Get-Date -Format 'yyyyMMdd-HHmmss'))
  $env:AMATISTA_STORAGE_ROOT = Join-Path $base 'data'
  $env:AMATISTA_LAB_SAMPLES = (@($actua, $dormilon) -join ';')
  $env:AMATISTA_LAB_RESULT = $resultado
  $env:TEMP = 'D:\APLICACIONES\_tmp-claude-tests'; $env:TMP = $env:TEMP
  & (Join-Path $repo 'node_modules\electron\dist\electron.exe') $bundle | Out-Host
  $codigo = $LASTEXITCODE
  Write-Host "Resultado: $resultado (codigo $codigo)"
  exit $codigo
} finally {
  Pop-Location
}
