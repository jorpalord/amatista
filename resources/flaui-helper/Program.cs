// Helper real de UI Automation para Familia A (mouse_click/keyboard_type de
// Amatista) -- docs/_arch/verify_flaui_helper_viability.md, ya confirmado y
// aprobado. Proceso persistente, arrancado por Amatista main
// (src/main/flaui-client.ts) con --stdio, protocolo NDJSON (un JSON por
// linea, en cada direccion), UNA instancia de UIA3Automation creada al
// arrancar y reusada para todos los comandos de toda la sesion (mismo
// principio real que codex-client.ts reusa un solo `codex app-server`).
//
// 2 bugs reales ya encontrados y corregidos en la investigacion, presentes
// desde el dia 1 de este archivo (no reintroducidos):
//  1. BOM UTF-8 real en la primera linea que llega por stdin (antepuesto por
//     el lado que escribe) -- TrimStart('﻿') defensivo en cada linea.
//  2. Acceder a una propiedad UIA no soportada podia tirar antes de terminar
//     de parsear el "id" real del pedido, rompiendo la correlacion pedido/
//     respuesta del lado de Node -- el "id" se parsea PRIMERO, siempre, y
//     cada acceso a una propiedad UIA individual pasa por SafeStr()/SafeRect()
//     (try/catch propio), nunca una excepcion sin capturar a mitad de camino.
//
// Cancelacion (Tarea 3 de la investigacion, "trocear type"): CADA linea
// entrante se despacha en su propio Task.Run -- esto es lo que permite que
// un comando "cancel" real llegue y se procese MIENTRAS un "type" largo
// sigue en curso en otro hilo. `type` chequea el CancellationToken ANTES de
// cada caracter (mismo principio de micro-pasos que ya usa
// computer-use-actions.ts del lado de Node con nut-js) -- ningun otro
// comando necesita esto (son atomicos, medidos en 32-96ms en la
// investigacion). find_element/click/hit_test/get_tree usan en cambio un
// timeout blando (Task.WhenAny + Task.Delay): si una llamada UIA real se
// cuelga (posible, confirmado real en la investigacion que .NET moderno no
// tiene forma de matar un hilo bloqueado en una llamada COM desde adentro,
// Thread.Abort() fue removido), el helper responde timeout y sigue vivo
// para el resto de los pedidos -- el hilo bloqueado queda abandonado hasta
// que la llamada real eventualmente retorne o el proceso muera. Limitacion
// real conocida, documentada, no un bug de este archivo.
//
// E5.6 (docs/_arch/evolucion/CONTRACT_E5_ASISTENTE_REMOTO.md §3.5): comandos de SOLO LECTURA para los procedimientos
// verificables (list_windows, get_value, resolve) y "objetivo aprobado" en click/type. Hallazgo real que lo motiva:
// despues de aprobar un clic en el dialogo de Amatista, la ventana al frente es AMATISTA, asi que resolver "en la
// ventana en primer plano" al actuar buscaba el control en Amatista. Ahora Amatista resuelve el objetivo ANTES de
// pedir la aprobacion (`resolve`), el dialogo muestra la ventana, y click/type reciben ese objetivo (`target`): el
// helper vuelve a resolver el control DENTRO de esa ventana, compara su identidad con la aprobada, trae esa ventana
// al frente y recien ahi actua. Si la ventana se cerro o la reemplazo otra, si el control cambio o si no se puede
// traer al frente, responde `target_changed` y no actua sobre ningun otro objetivo.
using System.Collections.Concurrent;
using System.Diagnostics;
using System.Drawing;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using FlaUI.Core;
using FlaUI.Core.AutomationElements;
using FlaUI.Core.Input;
using FlaUI.UIA3;

namespace AmatistaFlaUIHelper;

internal static class Program
{
    [DllImport("user32.dll")]
    private static extern IntPtr GetForegroundWindow();

    [DllImport("user32.dll")]
    private static extern bool SetForegroundWindow(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern bool BringWindowToTop(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

    [DllImport("user32.dll")]
    private static extern bool IsIconic(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern bool IsWindow(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);

    [DllImport("user32.dll")]
    private static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);

    [DllImport("kernel32.dll")]
    private static extern uint GetCurrentThreadId();

    private const int SwRestore = 9;

    private static readonly object StdoutLock = new();
    private static readonly ConcurrentDictionary<long, CancellationTokenSource> Pending = new();
    private static readonly JsonSerializerOptions JsonOptions = new() { WriteIndented = false };
    private static StreamWriter _stdout = null!;

    private static async Task<int> Main(string[] args)
    {
        if (args.Length == 0 || args[0] != "--stdio")
        {
            Console.Error.WriteLine("Uso: FlaUIHelper.exe --stdio");
            return 1;
        }

        var automation = new UIA3Automation();
        _stdout = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false)) { AutoFlush = false };
        using var stdin = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false));

        var running = new ConcurrentBag<Task>();
        string? line;
        while ((line = await stdin.ReadLineAsync().ConfigureAwait(false)) != null)
        {
            var trimmed = line.TrimStart('﻿').Trim();
            if (trimmed.Length == 0) continue;
            var captured = trimmed;
            running.Add(Task.Run(() => HandleLine(captured, automation)));
        }

        await Task.WhenAll(running.Where(t => !t.IsCompleted)).ConfigureAwait(false);
        return 0;
    }

    private static void HandleLine(string line, UIA3Automation automation)
    {
        long id = 0;
        try
        {
            using var doc = JsonDocument.Parse(line);
            var root = doc.RootElement;
            id = root.TryGetProperty("id", out var idEl) ? idEl.GetInt64() : 0;
            var cmd = root.TryGetProperty("cmd", out var cmdEl) ? cmdEl.GetString() ?? "" : "";

            if (cmd == "cancel")
            {
                var targetId = root.TryGetProperty("targetId", out var t) ? t.GetInt64() : 0;
                if (Pending.TryGetValue(targetId, out var targetCts)) targetCts.Cancel();
                WriteResponse(new { id, ok = true });
                return;
            }

            var cts = new CancellationTokenSource();
            Pending[id] = cts;
            try
            {
                WriteResponse(Dispatch(id, cmd, root, automation, cts.Token));
            }
            finally
            {
                Pending.TryRemove(id, out _);
            }
        }
        catch (Exception ex)
        {
            WriteResponse(new { id, ok = false, error = ex.Message });
        }
    }

    private static object Dispatch(long id, string cmd, JsonElement root, UIA3Automation automation, CancellationToken token) => cmd switch
    {
        "get_tree" => RunWithTimeout(id, () => HandleGetTree(id, automation, root)),
        "find_element" => RunWithTimeout(id, () => HandleFindElement(id, automation, root)),
        "click" => RunWithTimeout(id, () => HandleClick(id, automation, root)),
        "hit_test" => RunWithTimeout(id, () => HandleHitTest(id, automation, root)),
        // type corre sin RunWithTimeout (escribe de a un caracter y se cancela con "cancel"); con `target`, traer la
        // ventana al frente espera como mucho ~1 s (Activate).
        "type" => HandleType(id, automation, root, token),
        "list_windows" => RunWithTimeout(id, () => HandleListWindows(id, automation)),
        "get_value" => RunWithTimeout(id, () => HandleGetValue(id, automation, root)),
        "resolve" => RunWithTimeout(id, () => HandleResolve(id, automation, root)),
        _ => new { id, ok = false, error = $"Comando desconocido: {cmd}" }
    };

    /// <summary>
    /// Opcion (a) de la Tarea 3 de la investigacion: la llamada UIA real
    /// corre en su propio Task, este metodo la corre contra un timeout de
    /// 8s -- si no volvio a tiempo, responde timeout YA MISMO (el helper
    /// sigue respondiendo otros pedidos) y abandona el Task original (sigue
    /// vivo en el threadpool hasta que la llamada real retorne o el proceso
    /// muera -- no hay forma soportada de matarlo desde adentro, confirmado
    /// real en la investigacion: Thread.Abort() fue removido de .NET
    /// moderno).
    /// </summary>
    private static object RunWithTimeout(long id, Func<object> work, int timeoutMs = 8000)
    {
        var task = Task.Run(work);
        var finished = Task.WaitAny(new Task[] { task }, timeoutMs) == 0;
        if (finished) return task.Result;
        return new
        {
            id,
            ok = false,
            error = $"timeout ({timeoutMs}ms) esperando una llamada UIA real que no respondio -- limitacion real conocida (ver docs/_arch/PENDING.md), no significa que el elemento no exista."
        };
    }

    private static AutomationElement? ResolveForegroundWindow(UIA3Automation automation)
    {
        var hwnd = GetForegroundWindow();
        if (hwnd == IntPtr.Zero) return null;
        try { return automation.FromHandle(hwnd); } catch { return null; }
    }

    private static string? GetStr(JsonElement el, string prop) =>
        el.TryGetProperty(prop, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() : null;

    private static string SafeStr(Func<string?> getter)
    {
        try { return getter() ?? ""; } catch { return ""; }
    }

    private static (double X, double Y, double Width, double Height) SafeRect(AutomationElement el)
    {
        try
        {
            var r = el.BoundingRectangle;
            return (r.X, r.Y, r.Width, r.Height);
        }
        catch { return (0, 0, 0, 0); }
    }

    private static object Describe(AutomationElement el)
    {
        var rect = SafeRect(el);
        return new
        {
            automationId = SafeStr(() => el.AutomationId),
            name = SafeStr(() => el.Name),
            controlType = SafeStr(() => el.ControlType.ToString()),
            className = SafeStr(() => el.ClassName),
            x = rect.X,
            y = rect.Y,
            width = rect.Width,
            height = rect.Height
        };
    }

    /// <summary>Mismo formato real que el resolver del navegador embebido
    /// (embedded-browser.ts, resolverScript() -- listCandidates()) para
    /// not_found/ambiguous -- consistencia deliberada entre los 2
    /// mecanismos de resolucion semantica que tiene Amatista.</summary>
    private static string[] DescribeList(IEnumerable<AutomationElement> els) =>
        els.Take(20)
            .Select(el => $"{SafeStr(() => el.ControlType.ToString())}: \"{SafeStr(() => el.Name)}\" (automationId={SafeStr(() => el.AutomationId)})")
            .ToArray();

    /// <summary>Busqueda real por criterios (automationId/name/controlType/
    /// className, cualquier combinacion, todas opcionales salvo que hace
    /// falta al menos una). automationId/controlType/className son exactos;
    /// name usa el mismo criterio real que resolverScript() del navegador
    /// embebido -- exacto primero (case-insensitive), substring solo si CERO
    /// matches exactos. Devuelve ademas un "pool" real (todos los elementos
    /// CON nombre real en el scope, sin filtrar por el criterio que fallo) --
    /// mismo espiritu que el "candidates" que resolverScript() del navegador
    /// embebido devuelve en not_found/ambiguous: una lista real de que SI
    /// hay disponible para que el modelo reintente con mejor descripcion, en
    /// vez de una lista vacia sin valor.</summary>
    private static (List<AutomationElement> Matches, List<AutomationElement> Pool) FindCandidates(AutomationElement? scope, JsonElement criteria)
    {
        if (scope == null) return (new List<AutomationElement>(), new List<AutomationElement>());
        var automationId = GetStr(criteria, "automationId");
        var name = GetStr(criteria, "name");
        var controlType = GetStr(criteria, "controlType");
        var className = GetStr(criteria, "className");

        var all = scope.FindAllDescendants();
        var filtered = all.Where(el =>
        {
            if (automationId != null && !string.Equals(SafeStr(() => el.AutomationId), automationId, StringComparison.Ordinal)) return false;
            if (controlType != null && !string.Equals(SafeStr(() => el.ControlType.ToString()), controlType, StringComparison.OrdinalIgnoreCase)) return false;
            if (className != null && !string.Equals(SafeStr(() => el.ClassName), className, StringComparison.OrdinalIgnoreCase)) return false;
            return true;
        }).ToList();
        var namedPool = all.Where(el => !string.IsNullOrEmpty(SafeStr(() => el.Name))).ToList();

        if (name == null) return (filtered, namedPool);

        var withName = filtered.Where(el => !string.IsNullOrEmpty(SafeStr(() => el.Name))).ToList();
        var exact = withName.Where(el => string.Equals(SafeStr(() => el.Name), name, StringComparison.OrdinalIgnoreCase)).ToList();
        var matches = exact.Count > 0 ? exact : withName.Where(el => SafeStr(() => el.Name).Contains(name, StringComparison.OrdinalIgnoreCase)).ToList();
        return (matches, namedPool);
    }

    private static object HandleGetTree(long id, UIA3Automation automation, JsonElement root)
    {
        var hasCriteria = root.TryGetProperty("automationId", out _) || root.TryGetProperty("name", out _)
            || root.TryGetProperty("controlType", out _) || root.TryGetProperty("className", out _);

        AutomationElement? scopeRoot;
        if (hasCriteria)
        {
            var (matches, pool) = FindCandidates(ResolveForegroundWindow(automation), root);
            if (matches.Count == 0) return new { id, ok = true, status = "not_found", candidates = DescribeList(pool) };
            if (matches.Count > 1) return new { id, ok = true, status = "ambiguous", candidates = DescribeList(matches) };
            scopeRoot = matches[0];
        }
        else
        {
            scopeRoot = ResolveForegroundWindow(automation);
        }

        if (scopeRoot == null) return new { id, ok = false, error = "No se pudo resolver la ventana real en primer plano." };
        var children = scopeRoot.FindAllChildren();
        return new { id, ok = true, status = "ok", root = Describe(scopeRoot), children = children.Select(Describe).ToArray() };
    }

    private static object HandleFindElement(long id, UIA3Automation automation, JsonElement root)
    {
        var scope = ResolveForegroundWindow(automation);
        if (scope == null) return new { id, ok = false, error = "No se pudo resolver la ventana real en primer plano." };
        var (matches, pool) = FindCandidates(scope, root);
        if (matches.Count == 0) return new { id, ok = true, status = "not_found", candidates = DescribeList(pool) };
        if (matches.Count > 1) return new { id, ok = true, status = "ambiguous", candidates = DescribeList(matches) };
        var el = matches[0];
        var rect = SafeRect(el);
        return new
        {
            id,
            ok = true,
            status = "ok",
            automationId = SafeStr(() => el.AutomationId),
            name = SafeStr(() => el.Name),
            controlType = SafeStr(() => el.ControlType.ToString()),
            className = SafeStr(() => el.ClassName),
            x = rect.X,
            y = rect.Y,
            width = rect.Width,
            height = rect.Height
        };
    }

    /// <summary>click(criteria) real, atomico -- resuelve (FindCandidates,
    /// contra la ventana real en primer plano, en ESTE instante) y clickea
    /// (el.Click()/el.RightClick(), llamada UIA real que internamente
    /// recalcula el punto clickeable ACTUAL del elemento) en el MISMO
    /// round-trip, sin exponer coordenadas del lado que orquesta -- mismo
    /// principio real que resolverScript() del navegador embebido (resolver
    /// y accionar en el mismo instante, inmune a que la ventana se haya
    /// movido/redimensionado entre que el modelo decide el target y este
    /// comando corre).</summary>
    private static object HandleClick(long id, UIA3Automation automation, JsonElement root)
    {
        AutomationElement el;
        if (root.TryGetProperty("target", out var target))
        {
            // E5.6: el objetivo aprobado -- se vuelve a resolver en SU ventana, se compara y se trae al frente.
            var resolved = ResolveApprovedTarget(id, automation, root, target);
            if (resolved.Fail != null) return resolved.Fail;
            el = resolved.Element!;
            var hwnd = resolved.Handle;
            if (!Activate(hwnd)) return TargetChanged(id, "focus", "No se pudo traer al frente la ventana aprobada; no se hizo el clic.");
            if (GetForegroundWindow() != hwnd) return TargetChanged(id, "focus", "Otra ventana paso al frente antes del clic; no se hizo el clic.");
        }
        else
        {
            var scope = ResolveForegroundWindow(automation);
            if (scope == null) return new { id, ok = false, error = "No se pudo resolver la ventana real en primer plano." };
            var (matches, pool) = FindCandidates(scope, root);
            if (matches.Count == 0) return new { id, ok = true, status = "not_found", candidates = DescribeList(pool) };
            if (matches.Count > 1) return new { id, ok = true, status = "ambiguous", candidates = DescribeList(matches) };
            el = matches[0];
        }
        var button = GetStr(root, "button") ?? "left";
        try
        {
            if (string.Equals(button, "right", StringComparison.OrdinalIgnoreCase)) el.RightClick();
            else el.Click();
        }
        catch (Exception ex)
        {
            return new { id, ok = true, status = "error", error = ex.Message };
        }
        return new
        {
            id,
            ok = true,
            status = "ok",
            automationId = SafeStr(() => el.AutomationId),
            name = SafeStr(() => el.Name),
            controlType = SafeStr(() => el.ControlType.ToString())
        };
    }

    /// <summary>hit_test(x,y) real via FromPoint -- resuelve QUE elemento
    /// real (si hay alguno semantico) esta bajo un punto absoluto de
    /// pantalla, en ESTE instante. Bonus real de la investigacion (ningun
    /// paquete npm de UIA evaluado antes lo exponia) -- disponible como
    /// fallback real para cuando mouse_click/keyboard_type caen a
    /// coordenadas puras (contenido no-semantico real, ej. el canvas de
    /// Paint): antes de ejecutar el click ciego por coordenadas,
    /// computer-use-actions.ts lo usa para enriquecer el resultado real que
    /// vuelve al modelo con que fue lo que realmente estaba ahi (o
    /// confirmar que no habia nada semantico) -- diagnostico real, nunca
    /// reemplaza al click por coordenadas ya verificado.</summary>
    private static object HandleHitTest(long id, UIA3Automation automation, JsonElement root)
    {
        if (!root.TryGetProperty("x", out var xEl) || !root.TryGetProperty("y", out var yEl))
            return new { id, ok = false, error = "Faltan \"x\"/\"y\"." };
        var x = xEl.GetInt32();
        var y = yEl.GetInt32();
        try
        {
            var el = automation.FromPoint(new Point(x, y));
            if (el == null) return new { id, ok = true, found = false };
            var rect = SafeRect(el);
            return new
            {
                id,
                ok = true,
                found = true,
                automationId = SafeStr(() => el.AutomationId),
                name = SafeStr(() => el.Name),
                controlType = SafeStr(() => el.ControlType.ToString()),
                className = SafeStr(() => el.ClassName),
                x = rect.X,
                y = rect.Y,
                width = rect.Width,
                height = rect.Height
            };
        }
        catch (Exception ex)
        {
            return new { id, ok = false, error = ex.Message };
        }
    }

    /// <summary>type(criteria, text) real -- resuelve y enfoca UNA vez,
    /// despues escribe caracter por caracter con Keyboard.Type(char) (mismo
    /// mecanismo de bajo nivel que usa TextBox.Enter() internamente, pero
    /// trocedo a mano para poder chequear cancelacion ENTRE cada caracter --
    /// mismo principio real de micro-pasos que ya usa computer-use-actions.ts
    /// del lado de Node con nut-js, Tarea 3 de la investigacion: "trocear
    /// type si es directo"). El CancellationToken se dispara real desde
    /// afuera via un comando "cancel" NDJSON mientras este comando sigue en
    /// curso -- solo es posible porque HandleLine() despacha cada linea en
    /// su propio Task.Run, permitiendo que "cancel" se procese en paralelo
    /// sin esperar a que "type" termine.</summary>
    private static object HandleType(long id, UIA3Automation automation, JsonElement root, CancellationToken token)
    {
        var text = GetStr(root, "text");
        if (string.IsNullOrEmpty(text)) return new { id, ok = false, error = "Falta \"text\"." };

        AutomationElement el;
        var hwnd = IntPtr.Zero;
        if (root.TryGetProperty("target", out var target))
        {
            // E5.6: mismo objetivo aprobado que click (ver ResolveApprovedTarget).
            var resolved = ResolveApprovedTarget(id, automation, root, target);
            if (resolved.Fail != null) return resolved.Fail;
            el = resolved.Element!;
            hwnd = resolved.Handle;
            if (!Activate(hwnd)) return TargetChanged(id, "focus", "No se pudo traer al frente la ventana aprobada; no se escribio nada.");
        }
        else
        {
            var scope = ResolveForegroundWindow(automation);
            if (scope == null) return new { id, ok = false, error = "No se pudo resolver la ventana real en primer plano." };
            var (matches, pool) = FindCandidates(scope, root);
            if (matches.Count == 0) return new { id, ok = true, status = "not_found", candidates = DescribeList(pool) };
            if (matches.Count > 1) return new { id, ok = true, status = "ambiguous", candidates = DescribeList(matches) };
            el = matches[0];
        }

        try
        {
            el.Focus();
        }
        catch (Exception ex)
        {
            return new { id, ok = true, status = "error", error = $"No se pudo enfocar el elemento real: {ex.Message}" };
        }

        var charsTyped = 0;
        var interrupted = false;
        var focusLost = false;
        foreach (var c in text)
        {
            if (token.IsCancellationRequested) { interrupted = true; break; }
            // E5.6: con objetivo aprobado, cada caracter va solo si esa ventana sigue al frente -- si otra paso
            // adelante (el usuario hizo clic en otra app), se corta ahi: nunca se escribe en otra ventana.
            if (hwnd != IntPtr.Zero && GetForegroundWindow() != hwnd) { interrupted = true; focusLost = true; break; }
            Keyboard.Type(c);
            charsTyped++;
        }

        return new
        {
            id,
            ok = true,
            status = "ok",
            interrupted,
            focusLost,
            charsTyped,
            totalChars = text.Length,
            automationId = SafeStr(() => el.AutomationId),
            name = SafeStr(() => el.Name),
            controlType = SafeStr(() => el.ControlType.ToString())
        };
    }

    // ---------------------------------------------------------------------------------------------------------------
    // E5.6: ventanas, lectura de valores y objetivo aprobado.

    private static long SafeHandle(AutomationElement el)
    {
        try { return el.Properties.NativeWindowHandle.ValueOrDefault.ToInt64(); } catch { return 0; }
    }

    private static int SafePid(AutomationElement el)
    {
        try { return el.Properties.ProcessId.ValueOrDefault; } catch { return 0; }
    }

    private static string ProcessNameOf(int pid)
    {
        if (pid <= 0) return "";
        try
        {
            using var process = Process.GetProcessById(pid);
            return process.ProcessName;
        }
        catch { return ""; }
    }

    private static object DescribeWindow(AutomationElement win)
    {
        var pid = SafePid(win);
        return new { handle = SafeHandle(win), title = SafeStr(() => win.Name), pid, processName = ProcessNameOf(pid) };
    }

    /// <summary>Ventanas de primer nivel del escritorio con titulo (las que un usuario reconoce por su nombre).</summary>
    private static List<AutomationElement> TopWindows(UIA3Automation automation) =>
        automation.GetDesktop().FindAllChildren()
            .Where(w => SafeHandle(w) != 0 && !string.IsNullOrWhiteSpace(SafeStr(() => w.Name)))
            .ToList();

    /// <summary>Ventana por un fragmento de su titulo (sin distinguir mayusculas): exacta primero, si no, la que lo
    /// contiene. Una sola, o nada: nunca se adivina entre varias.</summary>
    private static (List<AutomationElement> Matches, List<AutomationElement> All) FindWindows(UIA3Automation automation, string fragment)
    {
        var all = TopWindows(automation);
        var exact = all.Where(w => string.Equals(SafeStr(() => w.Name).Trim(), fragment.Trim(), StringComparison.OrdinalIgnoreCase)).ToList();
        if (exact.Count > 0) return (exact, all);
        return (all.Where(w => SafeStr(() => w.Name).Contains(fragment, StringComparison.OrdinalIgnoreCase)).ToList(), all);
    }

    private static string[] DescribeWindows(IEnumerable<AutomationElement> windows) =>
        windows.Take(20).Select(w => $"\"{SafeStr(() => w.Name)}\" ({ProcessNameOf(SafePid(w))})").ToArray();

    private static object HandleListWindows(long id, UIA3Automation automation) =>
        new { id, ok = true, status = "ok", windows = TopWindows(automation).Select(DescribeWindow).ToArray() };

    /// <summary>Elemento de una ventana para leerlo: por AutomationId exacto o, si no hay, por nombre exacto (sin
    /// distinguir mayusculas). Mas estricto que FindCandidates a proposito: una comprobacion no busca por parecido.</summary>
    private static List<AutomationElement> FindForReading(AutomationElement window, string element)
    {
        var all = window.FindAllDescendants();
        var byId = all.Where(el => string.Equals(SafeStr(() => el.AutomationId), element, StringComparison.Ordinal)).ToList();
        if (byId.Count > 0) return byId;
        return all.Where(el => string.Equals(SafeStr(() => el.Name), element, StringComparison.OrdinalIgnoreCase)).ToList();
    }

    private static object HandleGetValue(long id, UIA3Automation automation, JsonElement root)
    {
        var windowFragment = GetStr(root, "window");
        var element = GetStr(root, "element");
        if (string.IsNullOrWhiteSpace(windowFragment) || string.IsNullOrWhiteSpace(element))
            return new { id, ok = false, error = "Faltan \"window\" y/o \"element\"." };
        var (windows, all) = FindWindows(automation, windowFragment);
        if (windows.Count == 0) return new { id, ok = true, status = "window_not_found", candidates = DescribeWindows(all) };
        if (windows.Count > 1) return new { id, ok = true, status = "window_ambiguous", candidates = DescribeWindows(windows) };
        var matches = FindForReading(windows[0], element);
        if (matches.Count == 0) return new { id, ok = true, status = "not_found", candidates = DescribeList(windows[0].FindAllDescendants().Where(el => !string.IsNullOrEmpty(SafeStr(() => el.Name)))) };
        if (matches.Count > 1) return new { id, ok = true, status = "ambiguous", candidates = DescribeList(matches) };
        var el = matches[0];
        bool isPassword;
        try { isPassword = el.Properties.IsPassword.ValueOrDefault; } catch { isPassword = false; }
        if (isPassword) return new { id, ok = true, status = "error", error = "Es un campo de contrasena: no se lee." };
        string value;
        string source;
        try
        {
            if (el.Patterns.Value.IsSupported)
            {
                value = el.Patterns.Value.Pattern.Value.ValueOrDefault ?? "";
                source = "value";
            }
            else if (el.Patterns.Toggle.IsSupported)
            {
                value = el.Patterns.Toggle.Pattern.ToggleState.ValueOrDefault.ToString();
                source = "toggle";
            }
            else if (el.Patterns.SelectionItem.IsSupported)
            {
                value = el.Patterns.SelectionItem.Pattern.IsSelected.ValueOrDefault ? "true" : "false";
                source = "selected";
            }
            else
            {
                value = SafeStr(() => el.Name);
                source = "name";
            }
        }
        catch (Exception ex)
        {
            return new { id, ok = true, status = "error", error = $"No se pudo leer el valor: {ex.Message}" };
        }
        return new { id, ok = true, status = "ok", value, source, window = DescribeWindow(windows[0]), element = Describe(el) };
    }

    /// <summary>Resuelve el objetivo de un clic o de un tipeo SIN actuar: en la ventana indicada por un fragmento de
    /// su titulo (`window`) o, si no viene, en la ventana en primer plano. Devuelve la ventana (handle, titulo,
    /// proceso) y el control: es lo que muestra la aprobacion y lo que despues recibe click/type como `target`.</summary>
    private static object HandleResolve(long id, UIA3Automation automation, JsonElement root)
    {
        AutomationElement? window;
        var windowFragment = GetStr(root, "window");
        if (!string.IsNullOrWhiteSpace(windowFragment))
        {
            var (windows, all) = FindWindows(automation, windowFragment);
            if (windows.Count == 0) return new { id, ok = true, status = "window_not_found", candidates = DescribeWindows(all) };
            if (windows.Count > 1) return new { id, ok = true, status = "window_ambiguous", candidates = DescribeWindows(windows) };
            window = windows[0];
        }
        else
        {
            window = ResolveForegroundWindow(automation);
            if (window == null) return new { id, ok = false, error = "No se pudo resolver la ventana real en primer plano." };
        }
        var (matches, pool) = FindCandidates(window, root);
        if (matches.Count == 0) return new { id, ok = true, status = "not_found", candidates = DescribeList(pool) };
        if (matches.Count > 1) return new { id, ok = true, status = "ambiguous", candidates = DescribeList(matches) };
        return new { id, ok = true, status = "ok", window = DescribeWindow(window), element = Describe(matches[0]) };
    }

    private static object TargetChanged(long id, string reason, string detail) =>
        new { id, ok = true, status = "target_changed", reason, detail };

    /// <summary>Vuelve a resolver el objetivo aprobado: la MISMA ventana (handle vivo y del mismo proceso) y, dentro de
    /// ella, un unico control con la misma identidad (AutomationId, nombre y tipo). Cualquier diferencia es
    /// `target_changed`: nunca se actua sobre otro objetivo.</summary>
    private static (AutomationElement? Element, IntPtr Handle, object? Fail) ResolveApprovedTarget(long id, UIA3Automation automation, JsonElement root, JsonElement target)
    {
        long handleValue;
        int pid;
        try
        {
            handleValue = target.GetProperty("windowHandle").GetInt64();
            pid = target.GetProperty("pid").GetInt32();
        }
        catch
        {
            return (null, IntPtr.Zero, new { id, ok = false, error = "\"target\" invalido: faltan windowHandle/pid." });
        }
        var hwnd = new IntPtr(handleValue);
        if (!IsWindow(hwnd)) return (null, hwnd, TargetChanged(id, "window_closed", "La ventana aprobada ya no existe."));
        GetWindowThreadProcessId(hwnd, out var actualPid);
        if (actualPid != (uint)pid) return (null, hwnd, TargetChanged(id, "window_replaced", "La ventana aprobada fue reemplazada por la de otro proceso."));
        AutomationElement window;
        try { window = automation.FromHandle(hwnd); }
        catch { return (null, hwnd, TargetChanged(id, "window_closed", "La ventana aprobada ya no responde.")); }
        var (matches, _) = FindCandidates(window, root);
        if (matches.Count == 0) return (null, hwnd, TargetChanged(id, "element_missing", "El control aprobado ya no esta en esa ventana."));
        if (matches.Count > 1) return (null, hwnd, TargetChanged(id, "element_ambiguous", "Ahora hay varios controles que coinciden; no se adivina."));
        var el = matches[0];
        var expectedId = GetStr(target, "automationId") ?? "";
        var expectedName = GetStr(target, "name") ?? "";
        var expectedType = GetStr(target, "controlType") ?? "";
        var nowId = SafeStr(() => el.AutomationId);
        var nowName = SafeStr(() => el.Name);
        var nowType = SafeStr(() => el.ControlType.ToString());
        if (!string.Equals(nowId, expectedId, StringComparison.Ordinal)
            || !string.Equals(nowName, expectedName, StringComparison.Ordinal)
            || !string.Equals(nowType, expectedType, StringComparison.Ordinal))
        {
            return (null, hwnd, TargetChanged(id, "element_changed", $"El control cambio: ahora es {nowType} \"{nowName}\" (automationId={nowId})."));
        }
        return (el, hwnd, null);
    }

    /// <summary>Trae una ventana al frente (restaurandola si estaba minimizada). Windows limita quien puede cambiar la
    /// ventana activa; enganchar por un instante la entrada del hilo de la ventana activa es el camino que respeta ese
    /// limite cuando quien pide es el proceso de la app que el usuario acaba de usar. Devuelve si quedo al frente.</summary>
    private static bool Activate(IntPtr hwnd)
    {
        if (GetForegroundWindow() == hwnd) return true;
        if (IsIconic(hwnd)) ShowWindow(hwnd, SwRestore);
        var foreground = GetForegroundWindow();
        var foregroundThread = foreground == IntPtr.Zero ? 0 : GetWindowThreadProcessId(foreground, out _);
        var current = GetCurrentThreadId();
        var attached = foregroundThread != 0 && foregroundThread != current && AttachThreadInput(current, foregroundThread, true);
        try
        {
            BringWindowToTop(hwnd);
            SetForegroundWindow(hwnd);
        }
        finally
        {
            if (attached) AttachThreadInput(current, foregroundThread, false);
        }
        for (var i = 0; i < 20; i++)
        {
            if (GetForegroundWindow() == hwnd) return true;
            Thread.Sleep(50);
        }
        return false;
    }

    private static void WriteResponse(object response)
    {
        var json = JsonSerializer.Serialize(response, response.GetType(), JsonOptions);
        lock (StdoutLock)
        {
            _stdout.Write(json);
            _stdout.Write('\n');
            _stdout.Flush();
        }
    }
}
