# Amatista

*(nombre de carpeta histórico: `universal-agent-studio`; el producto real, el `productName` de Electron y el nombre usado en todo `docs/_arch/`, es **Amatista**)*

> Amatista nació de un problema práctico — agotar los límites de mis cuentas de IA — y de un sueño más viejo: tener mi propio Jarvis. Con apenas unos meses de programación e IAs, y después de años sin poder sostener este tipo de proyectos por el TDAH, esta es mi forma de entrar a la comunidad, aunque el aporte sea pequeño. La historia completa está en [ORIGEN.md](ORIGEN.md).

![Amatista con 3 paneles conectados en paralelo a proveedores distintos (Claude, Codex, Antigravity), cada uno con su color de marca real](docs/assets/screenshot.png)

**v0.21.0** — estudio de agentes de escritorio (Windows, Electron + React + TypeScript) con múltiples proveedores de modelo intercambiables, paneles de chat en paralelo, un conjunto de herramientas real (filesystem, LSP, git local, terminal, orquestación multi-panel, documentos, imágenes, web, sistema Windows, control de escritorio opcional, navegador embebido) y persistencia local — sin automatización web ni scraping de ningún proveedor, con **una única excepción experimental y no oficial, con el riesgo aceptado por defecto por decisión del autor: DeepSeek PWA** (ver [más abajo](#deepseek-pwa--la-única-excepción-experimental-no-oficial)).

> Este README describe el estado actual. El historial completo de cada fase/fix, con verificación real y evidencia, vive en `docs/_arch/HISTORY.md`. Los contratos de interfaces/tipos/invariantes vigentes viven en `docs/_arch/CONTRACT.md`. Lo que sigue abierto o descartado explícitamente vive en `docs/_arch/PENDING.md`.

## Proveedores y autenticación

9 tipos de conexión reales (`ProviderType`, incluido el experimental `deepseek-pwa`), más DeepSeek por API (con endpoint propio compatible con la Anthropic Messages API, publicado oficialmente por DeepSeek — o vía su API nativa OpenAI-compatible, como cualquier conexión `openai-compatible`):

| Proveedor | Auth | Runtime |
|---|---|---|
| OpenAI / Codex (ChatGPT) | suscripción (`codex` CLI ya autenticado) | `codex-subscription` |
| OpenAI (API directa) / OpenAI-compatible | API key, endpoint editable | `openai-chat` (Chat Completions) |
| Anthropic (Claude) | suscripción (`claude` CLI) o API key | `claude-cli` / `anthropic-api` |
| Google (Gemini) | API key | `gemini-api` (HTTP directo — `gemini-cli` standalone fue retirado, Google lo discontinuó para cuentas individuales) |
| Antigravity (Google) | suscripción o API key (mismo binario `agy`) | `antigravity-cli` |
| Microsoft Foundry | API key | `foundry` (Azure OpenAI Responses API) |
| OpenRouter | API key, endpoint editable | `openai-chat` (Chat Completions) |
| DeepSeek | API key — dos caminos reales: el endpoint compatible con la Anthropic Messages API que DeepSeek publica oficialmente (`/anthropic`, pensado para integraciones tipo Claude Code), o su API nativa OpenAI-compatible vía una conexión `openai-compatible` genérica (mismo mecanismo que OpenRouter) | `anthropic-api` (endpoint compatible) / `openai-chat` (API nativa) |
| DeepSeek PWA (**experimental, no oficial**) | sesión web real del usuario en `chat.deepseek.com` (login manual una sola vez); riesgo aceptado por defecto (decisión del autor) | `deepseek-pwa` |

No hay automatización web ni scraping de `chatgpt.com`/`claude.ai`/`gemini.google.com` — la estrategia es siempre reusar flujos oficiales de CLI/sesión o API cuando existen. La **única excepción** es DeepSeek PWA:

### DeepSeek PWA — la única excepción (experimental, no oficial)

- **Qué es:** un runtime que usa la sesión web real del usuario en `chat.deepseek.com`, dentro de una vista embebida propia. Escribe los mensajes por el DOM de la página y lee la respuesta del stream de red de la propia página. Las herramientas funcionan con un protocolo de texto (`TOOL_CALL`/`TOOL_RESULT`) y pasan por las **mismas** aprobaciones, sandbox y confinamiento de workspace que cualquier otro runtime.
- **Por qué existe:** es una decisión explícita del autor, para poder usar la sesión web de DeepSeek (sin API key) como un proveedor más dentro de Amatista. Nació como experimento aislado y se integró después de una validación completa (`docs/_experiments/deepseek-pwa/`).
- **Riesgo real, conocido y aceptado conscientemente:** los Términos de Uso oficiales de DeepSeek (vigentes desde el 27-03-2026) **prohíben** capturar o copiar contenido del servicio con medios automatizados (§3.5(3)) y prevén sanciones sobre la cuenta: advertencia, restricción, suspensión o cierre (§8.2). La página tiene anti-bot real (AWS WAF, huella de dispositivo, hCaptcha activable). **Usarlo puede costar la cuenta de DeepSeek**, con un riesgo proporcional al volumen y al ritmo de uso.
- **Salvaguardas:** no se conecta solo: hay que agregar la conexión «DeepSeek PWA». Desde 2026-12-08, por decisión del autor, la advertencia de riesgo viene aceptada por defecto y sigue visible en Configuración. No usa ninguna técnica de evasión (ni user-agent falso, ni anti-fingerprinting, ni resolución de captchas: el login y cualquier captcha los resuelve el usuario a mano). No hace reintentos automáticos de envío. La partición es propia, con todos los permisos denegados.

## Interfaz — hasta 4 paneles en paralelo

- Hasta 4 `<ChatPanel>` simultáneos, cada uno con su propio chat/workspace/proveedor/modelo, independientes entre sí.
- Árbol de sub-chats (`parentChatId`) con sidebar anidado.
- Presets simples (persona + proveedor/modelo preferido).
- "Modo plan" (liviano y variante reforzada con sandbox read-only real).
- Sandbox por conexión: `read-only` / `workspace-write` / `danger-full-access`.
- Nivel de esfuerzo/razonamiento configurable por turno.
- Mascota Q decorativa (Three.js), arrastrable por toda la ventana — sin lógica de negocio, solo acento visual (color del aro según el proveedor activo).

## Orquestación multi-panel

- `list_windows` / `send_to_window`: un panel puede enviarle un turno completo a otro panel y esperar el resultado.
- `parallel_ask`: fan-out/fan-in real con un **plan** — hasta 12 sub-tareas, independientes o con dependencias (sin ciclos) y con rol (análisis y revisión en solo lectura). Main guarda el plan y el humano lo aprueba entero, **eligiendo el modelo de cada sub-tarea** en el diálogo (nunca lo cubre "confiar"); lo que corre es exactamente lo aprobado (hash), una sola vez, también por el pipe de los CLI. Cada sub-tarea corre en un **chat hijo nuevo, en segundo plano**, sin ocupar paneles, en la carpeta del origen y nunca en "Acceso completo", hasta 4 a la vez; una que depende de otras arranca cuando esas terminan bien y recibe sus respuestas. Sus aprobaciones aparecen en el panel de origen (en cola, con el número de la sub-tarea); el pedido y la respuesta quedan en el chat hijo, anidado bajo el origen en la barra lateral (en la rama `experiment/amatista-cubic`, E3.1 y E3.2).
- **Orquestación por suscripción**: `send_to_window`/`parallel_ask` disponibles también como ORIGEN desde paneles conectados por CLI (Claude Code CLI/Antigravity CLI), no solo como destino — vía el mismo servidor MCP propio que ya expone LSP a esos runtimes, con el gate de "panel principal" re-verificado siempre del lado de `main`, nunca confiando en lo que declare el proceso CLI hijo.

## Herramientas del agente

46 tools reales (confirmado por código, `tool-registry.ts`), agrupadas por función:

- **Archivos**: `read_file`, `write_file`, `apply_patch`, `list_dir`, `search_files`, `explore` — con protección TOCTOU real (staleness por hash) contra escrituras concurrentes, incluida la concurrencia genuina que introduce `parallel_ask`.
- **Documentos**: `read_document` — PDF/DOCX/XLSX/HTML, paginado real, con fallback de visión para páginas escaneadas.
- **Código (LSP)**: `get_diagnostics`, `find_definition`, `find_references`, `list_symbols`.
- **Terminal**: `run_command`, `terminal_exec` (terminal persistente por sesión), `git_status`/`git_diff` (atajos de solo lectura equivalentes a `run_command` sobre el `git` real del proyecto, sin diálogo de aprobación).
- **VCS local oculto** (por workspace, un repo `git` propio y separado del `.git` real del proyecto del usuario): `list_file_history`, `revert_file` — cada `write_file`/`apply_patch` queda respaldado automáticamente; cola de ejecución por-repo (una operación lógica completa como unidad atómica, no cada comando `git` suelto) + timeout real.
- **Orquestación**: `list_windows`, `send_to_window`, `parallel_ask`.
- **Multimedia**: `generate_image` (Microsoft Foundry o Gemini/Nano Banana, según la conexión).
- **Web**: `web_search`, `web_fetch` (vía Tavily).
- **Productividad**: `todo_write`, `exit_plan_mode`, `load_skill` (formato Agent Skills, divulgación progresiva).
- **Sistema Windows**: `notify`, `clipboard_get`, `clipboard_set`, `open_url`, `open_folder`, `open_app`, `list_processes`, `system_info`, `volume` — más 3 tools destructivas (`close_app`, `lock_screen`, `power`) con guardia monótona reforzada: piden aprobación explícita SIEMPRE, sin excepción, sin importar el sandbox activo (incluido "Acceso completo") ni una confianza de sesión ya otorgada para otra tool.
- **Control de escritorio** (`screenshot`, `mouse_move`, `mouse_click`, `keyboard_type`) y **navegador embebido** (`browser_navigate`, `browser_click`, `browser_type`, `browser_screenshot`) — ver las 2 secciones dedicadas más abajo.

Todas las llamadas a herramientas MCP y `read_document` tienen timeout real (`guard/`), con higiene de loop por resultado repetido.

## Control de escritorio (computer use)

La feature de mayor riesgo y superficie del proyecto — control real del mouse/teclado y captura de pantalla de la máquina donde corre Amatista, relevante porque la app se entrega públicamente. Apagada por default, con un modelo de seguridad de varias capas independientes:

- **Gate de sesión** (`computerUseActive`): las 4 tools ni siquiera existen para el modelo hasta que el usuario activa el control explícitamente para ese panel — requiere haber reconocido una advertencia dura en Configuración al menos una vez.
- **Aprobación de 2 capas**: además del gate de arriba, cada llamada individual pide aprobación humana incondicional (`requestHardToolApproval()`) — nunca se salta, ni con sandbox "Acceso completo" activo ni con una confianza de sesión ya otorgada para otra tool.
- **Overlay visual** de pantalla completa, visible mientras una acción real está en curso (no solo mientras el control está activado).
- **Panic key global** (`Ctrl+Alt+Shift+Esc`) — cancela el turno completo y desactiva el control de inmediato, sin importar qué panel lo disparó.
- **Cancelación no-cooperativa**: cada movimiento de mouse o tipeo es una secuencia de micro-pasos, chequeados contra cancelación entre cada uno — el panic key o el botón "Detener" interrumpen a mitad de camino, nunca esperan a que termine la acción completa.
- **Resolución primaria por UI Automation, no coordenadas**: un helper propio en C#/.NET (FlaUI), empaquetado como binario self-contained (sin depender de que el usuario tenga el runtime de .NET instalado) junto con la app, resuelve clicks/tipeo por nombre o tipo real de control de Windows — inmune a que una ventana se haya movido entre que el modelo decide el objetivo y la acción corre. Las coordenadas (`x`/`y`) quedan como fallback explícito, para contenido sin semántica real (ej. un canvas de dibujo).

## Navegador embebido

Una `WebContentsView` real por panel (no `BrowserView`, deprecado) — vive dentro del propio panel de chat, aislada con su propio sandbox de Chromium (`contextIsolation`/`sandbox` activos, sin `nodeIntegration`), completamente separada del navegador real del usuario. Interacción primaria por DOM/texto (busca el elemento real por su texto visible o etiqueta, nunca coordenadas de pantalla — inmune a scroll/zoom entre que se calcula el click y se ejecuta); coordenadas quedan como fallback explícito para contenido no-semántico. Mismo modelo de aprobación de 2 capas que el control de escritorio, con un flag de sesión propio e independiente (`browserControlActive`).

## Acceso remoto desde Android (experimental)

Seguir los chats desde el teléfono, en la misma red Wi-Fi, sin servicios de terceros ni certificados públicos. Apagado por default y con doble consentimiento (advertencia + "Entiendo los riesgos" en Configuración, y recién después el interruptor); Amatista arranca siempre con el acceso apagado.

- **Puente en el proceso principal:** HTTPS con un certificado propio autofirmado en la IP de red local (nunca `0.0.0.0` ni una IP pública). Una lista blanca de 5 rutas — emparejamiento, estado del emparejamiento, chats, proyectos y un stream de eventos (SSE) — y cualquier otra cosa devuelve 404. Ningún canal IPC es alcanzable desde la red.
- **Emparejamiento:** QR con un código de un solo uso (en el fragmento `#` de la URL) y el hash de la clave del certificado; los mismos 6 dígitos se confirman **solo en la PC**. El token del dispositivo se guarda como hash; revocar un dispositivo corta su stream en el acto. Indicador visible de dispositivos conectados y registro de auditoría.
- **Datos filtrados:** sin rutas locales ni contenido de adjuntos (solo nombre, tipo y tamaño); de una aprobación pendiente solo viaja el título.
- **App nativa de Android** ([`android/remote-viewer`](android/remote-viewer), Kotlin + Jetpack Compose): fija el certificado en el handshake TLS, guarda el token cifrado con una clave del Android Keystore, sigue los chats con reanudación (`Last-Event-ID`) y avisa cuando termina un turno en la PC.
- **Control desde el teléfono** (E5.2, rama `experiment/amatista-cubic`): un permiso aparte, con un segundo consentimiento en la PC. Cada teléfono lo pide con una clave de firma de su Keystore, que no se puede exportar, y se confirma en la PC con 6 dígitos; cada pedido de control va firmado. Con control, el teléfono puede **detener** el turno en curso (atado a su `runId`), ver las tareas y, desde E5.3, **mandar mensajes** a un chat ya conectado en la PC, con el modelo y el historial de ese chat (el teléfono no los elige). Un corte no repite el envío: cada mensaje lleva un id que el teléfono repite al reintentar. Desde E5.4, el teléfono **revisa una tarea** como la tarjeta de la PC (archivos cambiados, comprobaciones con su salida, errores y consumo), sin rutas locales ni secretos, y con control la puede **aceptar**, solo sobre la versión del trabajo que revisó. Desde E5.5 también **responde aprobaciones**: aprueba solo las blandas de una lista blanca (editar archivos del proyecto, buscar o leer en la web, generar una imagen, aprobar un plan, repartir trabajo entre chats; de Codex, cambiar archivos) y rechaza cualquiera. Comandos, herramientas del sistema, de servidores MCP y acciones duras se aprueban solo en la PC; la confianza de sesión nunca se activa por la red. Desde E5.6 también **inicia procedimientos** que la PC aprobó como remotos: solo editan archivos del proyecto y comprueban el estado de Windows (un proceso, una ventana, el valor de un control, un archivo). "Completado" lo decide la comprobación de después, no haber hecho los pasos, y la corrida se puede aprobar desde el teléfono. Y tiene un **pánico remoto**, con confirmación: detiene todos los turnos en curso y desarma el control de escritorio y el navegador en todos los chats; volver a armarlos es solo en la PC. Vence a los 30 días sin uso; un dispositivo sin conectarse en 30 días se borra.
- **Estado:** verificada en emulador; falta la prueba con un teléfono físico (guía: [`PRUEBA_TELEFONO_FISICO.md`](docs/_experiments/remote-control/PRUEBA_TELEFONO_FISICO.md)). Diseño, verificación y pendientes en [`docs/_experiments/remote-control/`](docs/_experiments/remote-control/CONTRACT.md).

## LSP real — 20 lenguajes

Diagnósticos en vivo + navegación por símbolos (`find_definition`/`find_references`/`list_symbols`) sobre servidores LSP reales (no simulados), config-driven (`LANGUAGE_SERVERS`):

TypeScript, JavaScript, Python, Rust, Go, C, C++, Java, YAML, Bash, Terraform, Lua, Dart, Gleam, Clojure, Typst, Zig, Svelte, Astro, Prisma, y Deno (con detección condicional real por `deno.json`, para no colisionar con TypeScript/JavaScript en el mismo workspace).

Vue quedó descartado tal cual está (`@vue/language-server` sin camino real hoy) y Nix quedó descartado sin camino real — ambos documentados en `PENDING.md`, no pendientes de este README.

## MCP

- Cliente MCP real para los runtimes API (lee `.mcp.json`, mergea el catálogo de tools del servidor con el propio).
- Servidor MCP propio de Amatista para exponer LSP a los 3 runtimes CLI (`claude-cli`/`antigravity-cli`/`codex-subscription`), con pre-aprobación de sus 4 tools.

## Persistencia

- Chats persistidos localmente (SQLite), independientes del workspace activo.
- VCS local oculto por workspace — cada escritura real (`write_file`/`apply_patch`) queda respaldada con historial y `revert_file`, sin usar el `.git` real del proyecto del usuario.
- Todo el almacenamiento (datos, cache, cookies) vive centralizado bajo una carpeta de datos propia, configurable en el instalador (con validación de origen: la carpeta de datos no puede ser `$INSTDIR` ni una subcarpeta suya).

## Visión e imágenes

- Visión real en los 4 runtimes API y en los 2 runtimes CLI.
- Generación de imágenes real (`generate_image`) vía Foundry o Gemini/Nano Banana, según la conexión activa.

## Documentación viva

- [`docs/_arch/CONTRACT.md`](docs/_arch/CONTRACT.md) — contratos de interfaces/tipos/invariantes vigentes, con la verificación real de cada fix/feature.
- [`docs/_arch/HISTORY.md`](docs/_arch/HISTORY.md) — bitácora append-only, una entrada por fase/fix.
- [`docs/_arch/PENDING.md`](docs/_arch/PENDING.md) — lo que sigue abierto, descartado explícitamente, o resuelto (con motivo).
- [`docs/_arch/RUTA_EVOLUCION_AMATISTA.md`](docs/_arch/RUTA_EVOLUCION_AMATISTA.md) — hacia dónde va Amatista: ejecución confiable, tareas con evidencia, trabajo en paralelo aislado, eficiencia medible y asistente remoto.
- [`docs/_arch/evolucion/`](docs/_arch/evolucion/PLAN.md) — contratos de implementación de esa ruta (uno por etapa) y el plan de incrementos. Implementación en curso: bloque 0 y bloque 1 completo, `E1.1` a `E1.8` (ejecuciones registradas, main guarda la salida de los turnos, foto al conectar con eventos numerados, recuperación tras un cierre, pregunta al cerrar con turnos trabajando, y ninguna clave cifrada se pierde en silencio). Bloque 2 (tareas con evidencia) completo, `E2.1` a `E2.7`: la tarea con su pedido y criterios, las ejecuciones unidas a ella con su consumo y las decisiones humanas, la foto del workspace, las comprobaciones que corre Amatista y una tarjeta para auditarla y aceptarla sin leer el chat (botón 📋 en el encabezado de cada panel). Bloque 3: `E3.0` (correcciones previas: orquestar solo desde el chat principal también al ejecutar, corte real de Codex sin noticias, cascada de cancelación en `send_to_window`). Bloque 4: `E4.1` (el consumo de cada ejecución con procedencia, también el del modelo barato de `explore` y de la compactación, aparte del principal) y `E4.2` (cada ejecución que no termina bien guarda su error clasificado: frecuencia, longitud, tope de turnos o de rondas, tiempo, cancelación, autenticación, red, HTTP) y `E4.3` (costo por una tabla de precios versionada, solo para conexiones por API key; la tabla se completa cuando se confirmen los precios).

## Desarrollo

```powershell
npm install
npm run typecheck
npm run dev
```

## Build / instalador

```powershell
npm run build   # typecheck + electron-vite build + bundle del servidor MCP de LSP
npm run dist    # build + instalador NSIS real (Windows)
```
