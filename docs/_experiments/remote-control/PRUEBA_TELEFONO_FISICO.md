# Prueba con un teléfono físico (E5.1, y lo nuevo de E5.2 a E5.7)

Fecha: 2026-11-22 (Partes C a G: 2026-11-23). Es la prueba que el emulador no puede hacer. La hacés vos, con tu teléfono Android (8.0 o más nuevo) y tu PC en la **misma red Wi-Fi**.

- **Parte A (E5.1):** valida el acceso remoto de solo lectura. Sirve tu Amatista instalada de siempre.
- **Parte B (E5.2):** el control desde el teléfono. Necesita la versión de la rama `experiment/amatista-cubic`, porque todavía no está en `master`.
- **Parte C (E5.3):** mandar mensajes desde el teléfono. La misma versión de la rama.
- **Parte D (E5.4):** revisar una tarea desde el teléfono y aceptarla. La misma versión de la rama.
- **Parte E (E5.5):** responder aprobaciones desde el teléfono. La misma versión de la rama.
- **Parte F (E5.6):** iniciar procedimientos desde el teléfono. La misma versión de la rama.
- **Parte G (E5.7):** el pánico remoto. La misma versión de la rama.

Anotá para cada punto "OK" o lo que viste. Si algo falla, una captura del teléfono ayuda.

## Antes de empezar: instalar la app en el teléfono

El APK de depuración (versión `0.7.0-panico`) está en:

`D:\APLICACIONES\universal-agent-studio-v0.4.4\amatista-cubic\android\remote-viewer\app\build\outputs\apk\debug\app-debug.apk`

Dos formas de instalarlo:
- **Copiándolo al teléfono** (por cable, Drive o correo) y abriéndolo. Android pide permitir "instalar apps de origen desconocido" para esa app: aceptalo solo para esto.
- **Con `adb`**, si tenés la depuración USB activada:

```powershell
& "$env:LOCALAPPDATA\Android\Sdk\platform-tools\adb.exe" install -r "D:\APLICACIONES\universal-agent-studio-v0.4.4\amatista-cubic\android\remote-viewer\app\build\outputs\apk\debug\app-debug.apk"
```

Si ya tenías una versión anterior (`0.1.0-f0`, `0.2.0-e52`, `0.3.0-e53`, `0.4.0-e54`, `0.5.0-e55` o `0.6.0-e56`), se actualiza y conserva el emparejamiento.

## Parte A — E5.1: el acceso remoto de solo lectura en un teléfono real

En la PC: Configuración → Acceso remoto → "Entiendo los riesgos" (si no lo habías aceptado) → **Encender acceso remoto** → **Emparejar teléfono**.

| # | Qué hacer | Qué tiene que pasar |
|---|---|---|
| A1 | **Firewall de Windows.** Al encender, Windows puede preguntar si Amatista puede usar la red. | Permitilo **solo en redes privadas**. Si no pregunta y el teléfono no conecta, ese es el primer sospechoso. |
| A2 | **Escanear con la cámara.** En el teléfono: "Escanear el QR de Amatista" y apuntá al QR de la PC. | El teléfono muestra 6 dígitos y la PC los mismos. Confirmá en la PC. |
| A3 | **Keystore en hardware.** Mirá la línea de arriba de la lista de chats. | Dice "token en Keystore: **StrongBox** …" o "**TEE** …". Si dice "software", anotalo: el teléfono no tiene hardware seguro para la clave. |
| A4 | **Ver los chats.** Abrí un chat. | Se ven los mensajes. Los adjuntos aparecen solo por nombre, sin rutas. |
| A5 | **Corte real.** Mandá un mensaje en la PC que tarde (una respuesta larga). Con el chat abierto en el teléfono, apagá su Wi-Fi unos 10 s y volvé a prenderla. | El teléfono dice "Reconectando…" y después sigue. El texto queda completo, sin pedazos repetidos ni faltantes. Al terminar llega la notificación "Terminó en la PC". |

## Parte B — E5.2: control desde el teléfono

**Cómo correr esta versión sin tocar tus datos.** La rama trae cambios que todavía no están en tu Amatista instalada. Para no mezclarla con tus chats reales, abrila con un **perfil de prueba aparte**. Primero cerrá tu Amatista instalada, porque las dos usarían el mismo puerto.

```powershell
$env:AMATISTA_STORAGE_ROOT = 'D:\AMATISTA-prueba-telefono'; Set-Location 'D:\APLICACIONES\universal-agent-studio-v0.4.4\amatista-cubic'; & '.\node_modules\electron\dist\electron.exe' 'out\main\index.js'
```

En ese perfil vas a tener que agregar una conexión a un modelo para poder correr un turno, y emparejar el teléfono de nuevo (Parte A, pasos A2 y A3). Windows puede volver a preguntar por el firewall: es otro programa, el Electron de la rama.

| # | Qué hacer | Qué tiene que pasar |
|---|---|---|
| B1 | **Sin permiso, no hay control.** Recién emparejado, mirá la lista de chats. | Dice "Amatista · solo lectura" y "Control: la PC no lo permite…". No aparece "Pedir control". |
| B2 | **Segundo consentimiento.** En la PC: Configuración → Acceso remoto → "Control desde el teléfono" → **Entiendo los riesgos del control remoto**. En el teléfono, tocá **Actualizar**. | Aparece **Pedir control**. |
| B3 | **Pedir control.** Tocá "Pedir control". | El teléfono muestra 6 dígitos. La PC muestra "¿Dar control a «…»?" con **los mismos 6 dígitos** y "Clave de firma: StrongBox o TEE (según el teléfono)". Tocá **Dar control** en la PC. El teléfono pasa a "Amatista · con control" y "Control activo". |
| B4 | **Detener un turno real.** Mandá en la PC un pedido que tarde. En el teléfono, abrí ese chat. | Aparece **Detener en la PC**. Al tocarlo, el turno se corta en la PC igual que con el botón Detener. El teléfono dice "Detenido en la PC" y la PC muestra "📱 «…» detuvo el turno de «…»". Con Codex, el teléfono avisa que hay que reconectarlo en la PC. |
| B5 | **Tareas.** Si tenés una tarea creada, tocá **Tareas →** en el teléfono y abrila. | Se ven el objetivo, el estado y los criterios. No aparecen rutas de tu PC. (Lo que suma E5.4 está en la Parte D.) |
| B6 | **Quitar control.** En la PC, en la lista de dispositivos: **Quitar control**. En el teléfono: **Actualizar**. | El teléfono vuelve a "solo lectura" y "Detener en la PC" desaparece. |
| B7 | **Revocar.** En la PC: **Revocar**. | El teléfono dice que la PC revocó el acceso y borra sus credenciales. |

## Parte C — E5.3: mandar mensajes desde el teléfono

Con el mismo perfil de prueba y el teléfono **con control** (B3). Hacela antes de B7 (Revocar), o volvé a emparejar y a pedir control.

| # | Qué hacer | Qué tiene que pasar |
|---|---|---|
| C1 | **Chat sin conectar.** En el teléfono, abrí un chat que en la PC todavía no esté conectado. | Dice "Este chat no está conectado en la PC…" y **Enviar** no se puede usar. |
| C2 | **Conectar en la PC.** Conectá ese chat en la PC (elegí el modelo y tocá Conectar). En el teléfono, tocá **Actualizar**. | El aviso desaparece y se puede escribir. |
| C3 | **Mandar.** Escribí algo en "Mensaje para la PC" y tocá **Enviar**. Mejor una pregunta que dependa de lo que ya se habló en ese chat. | En la PC el mensaje aparece en el chat marcado "📱 <tu teléfono>" y la respuesta tiene en cuenta lo anterior (el teléfono no elige el modelo ni el historial). La PC muestra "📱 «…» mandó un mensaje a «…»". En el teléfono se ven tu mensaje ("Vos · desde el teléfono") y la respuesta. |
| C4 | **Mientras trabaja.** Mandá desde el teléfono un pedido que tarde. | En la PC el panel muestra **Detener**, como en un turno escrito ahí. El teléfono dice "Trabajando en la PC" y no deja escribir hasta que termina. |
| C5 | **Sin red.** Apagá el Wi-Fi del teléfono, escribí un mensaje y tocá **Enviar**. | Queda "Pendiente: se manda solo al volver la conexión". Prendé el Wi-Fi: se manda **una sola vez** (miralo en la PC). |
| C6 | **Corte justo después de enviar.** Tocá **Enviar** y apagá el Wi-Fi enseguida; prendelo a los 10 s. | El mensaje aparece **una sola vez** en la PC. Si la PC ya lo tenía, el teléfono dice "La PC ya lo había recibido: no se mandó dos veces". |

## Parte D — E5.4: revisar una tarea desde el teléfono y aceptarla

Con el mismo perfil de prueba y el teléfono **con control** (B3). Antes, en la PC, creá una tarea en un chat (botón **Tarea** del panel → **Nueva tarea**) con un criterio obligatorio de tipo **Comando** que falle, por ejemplo `npm test` en una carpeta sin pruebas, y otro **Manual**. Mandá un turno en ese chat que cambie algún archivo y tocá **Correr comprobaciones**.

| # | Qué hacer | Qué tiene que pasar |
|---|---|---|
| D1 | **Abrir la tarea.** En el teléfono: **Tareas →** y la tarea. | Se ven el estado, "Workspace: <solo el nombre de la carpeta>", cada criterio con su comprobación ("Comando: …") y las ejecuciones y comprobaciones. |
| D2 | **Cambios.** Tocá una ejecución. | Se ven el modelo, los tokens, "Archivos cambiados" con rutas **relativas** a la carpeta de la tarea (por ejemplo `src/app.ts`), los errores y las notas. Ningún `C:\…` ni `D:\…`. |
| D3 | **Salida de una comprobación.** Tocá la que falló. | Se ve su salida. Las rutas de la carpeta de la tarea aparecen relativas; cualquier otra ruta de tu PC aparece como `[ruta local]/<archivo>`, y una clave o una contraseña como `[secreto omitido]`. Compará con la misma salida en la PC: ahí se ve entera. |
| D4 | **Aceptar sin comprobar.** Tocá **Aceptar la tarea**. | Pregunta "¿Aceptarla igual?" y dice qué falta. Al aceptar: "Aceptada. Queda registrada desde este teléfono.". En la PC, el botón de la tarea pasa a "Aceptada" sin abrir nada, aparece "📱 «…» aceptó la tarea «…»" y la tarjeta dice "Aceptada el … desde el teléfono". |
| D5 | **El trabajo cambia mientras mirás.** En otra tarea, abrila en el teléfono; en la PC, cambiá algo (otro turno que toque un archivo, o corré de nuevo sus comprobaciones). Recién ahí tocá **Aceptar** en el teléfono. | Dice que el trabajo o su estado cambiaron, **no la acepta** y la vuelve a cargar. |
| D6 | **Corte justo al aceptar.** Tocá **Aceptar** y apagá el Wi-Fi enseguida; prendelo a los 10 s y tocá **Actualizar**. | Si llegó, se ve aceptada **una sola vez** (en la PC, una sola nota "Aceptada desde el telefono «…»"). Si no llegó, sigue sin aceptar y se puede volver a intentar. |

## Parte E — E5.5: responder aprobaciones desde el teléfono

Con el mismo perfil de prueba y el teléfono **con control** (B3), en un chat conectado con un modelo que use herramientas y el modo de permisos de siempre (no "Acceso completo", que aprueba solo, ni "Solo lectura", que rechaza solo).

| # | Qué hacer | Qué tiene que pasar |
|---|---|---|
| E1 | **Una blanda.** Desde el teléfono (o la PC), pedí algo que escriba un archivo del proyecto ("creá notas.txt con…"). | La PC muestra su diálogo de siempre. En el teléfono, en ese chat, aparece "Pide aprobación" con el título ("Escribir archivo: …"), **Aprobar** y **Rechazar**; "Ver detalle" muestra el cambio, sin rutas de tu PC ni claves. |
| E2 | **Aprobar desde el teléfono.** Tocá **Aprobar**. | El diálogo de la PC **se cierra solo**, el archivo se escribe y el agente sigue. La PC muestra "📱 «…» aprobó «…» en «…»". La confianza de sesión no se activa (la PC no deja de preguntar). |
| E3 | **Un comando.** Pedí algo que corra un comando ("corré npm test"). | En el teléfono la tarjeta dice "Comandos, herramientas del sistema y de servidores MCP: se aprueban solo en la PC" y **no** hay **Aprobar**; solo **Rechazar**. |
| E4 | **Rechazar desde el teléfono.** Tocá **Rechazar**. | El diálogo de la PC se cierra, el comando **no** corre y el agente recibe el rechazo. |
| E5 | **La responde la PC.** Con una aprobación pendiente en los dos, respondela en la PC. | En el teléfono la tarjeta desaparece sola. |
| E6 | **Corte justo al responder.** Tocá **Aprobar** y apagá el Wi-Fi enseguida; prendelo a los 10 s. | Queda respondida **una sola vez**. Si tocás de nuevo, el teléfono dice que ya estaba respondida. |

## Parte F — E5.6: iniciar procedimientos desde el teléfono

Con el mismo perfil de prueba y el teléfono **con control** (B3). Un procedimiento se crea en la PC: en un chat con un modelo por API, pedile *"creá un procedimiento remoto que escriba nota.txt con el texto que le pase y que compruebe que el archivo existe"*. La PC muestra el diálogo duro "Nuevo procedimiento: composed__…": tiene que decir las comprobaciones y "Se puede iniciar desde el teléfono: SI". Aprobalo.

| # | Qué hacer | Qué tiene que pasar |
|---|---|---|
| F1 | **Verlo.** En el teléfono, en ese chat: **Procedimientos**. | Aparece con "Queda completado si: existe el archivo …" y un campo para el texto. Una receta común o un procedimiento que no es remoto **no** aparecen. Ninguna ruta de tu PC. |
| F2 | **Iniciarlo.** Escribí un texto y tocá **Iniciar en la PC**. | En la PC, el chat se pone a trabajar (con **Detener**) y pide "Correr herramienta: …". En el teléfono, la misma aprobación con **Aprobar** (es un procedimiento remoto que solo edita archivos). |
| F3 | **Aprobar desde el teléfono.** | El diálogo de la PC se cierra solo, el archivo se escribe y el resultado dice **Completado**. En la PC, el chat muestra "📱 «…» inició el procedimiento «…»" y cómo terminó, y la línea "📱 … inició el procedimiento …". |
| F4 | **Una comprobación que no se cumple.** Borrá a mano el archivo en la PC antes de que termine, o pedile al modelo uno que compruebe otro archivo. | El resultado dice **Fallido** ("una comprobación de después no se cumple"), aunque la acción se hizo. |
| F5 | **Corte justo al iniciar.** Tocá **Iniciar en la PC** y apagá el Wi-Fi enseguida; prendelo a los 10 s. | Aparece **Reintentar «…»**. Al tocarlo, si ya había llegado, dice "La PC ya lo tenía: no se inició dos veces" y en la PC hay **un solo** aviso de inicio. |
| F6 | **Detener.** Iniciá uno que tarde en comprobar y tocá **Detener en la PC**. | Si las acciones ya se hicieron, queda **Pendiente de comprobar**, nunca "Completado". |

## Parte G — E5.7: el pánico remoto

Con el mismo perfil de prueba y el teléfono **con control** (B3). En la PC, en un chat, tildá **Control de escritorio** en la fila del compositor (si no aparece: Configuración → Control de escritorio → aceptar el aviso). Pedí algo largo ("contame una historia larga").

| # | Qué hacer | Qué tiene que pasar |
|---|---|---|
| G1 | **El botón.** En el teléfono, en la lista de chats. | Debajo de "Control activo…" está el botón rojo **Pánico: detener todo en la PC**. |
| G2 | **Confirmar.** Tocalo. | Pregunta "¿Detener todo en la PC?" y explica que detiene todos los turnos y desarma el control de escritorio y el navegador. **Cancelar** no hace nada. |
| G3 | **Detener todo.** Tocalo otra vez y confirmá con **Detener todo**. | En la PC, el turno se detiene y **Control de escritorio** queda destildado. El chat muestra "📱 «…» activó el pánico remoto: este turno se detuvo", aparece la línea "📱 … activó el pánico remoto: …" y un aviso de Windows "AMATISTA — pánico remoto". El teléfono dice "Hecho: se detuvieron 1 turno(s)…". |
| G4 | **Volver a armar.** | Solo desde la PC: tildalo de nuevo. El teléfono no tiene forma de armarlo. |
| G5 | **Corte justo al apretarlo.** Confirmá el pánico y apagá el Wi-Fi enseguida; prendelo a los 10 s. Mientras tanto, empezá otro turno en la PC. Tocá **Reintentar el pánico**. | Si el primero había llegado, dice "La PC ya lo había hecho (no se repitió)" y el turno nuevo **sigue**. |

Al terminar, podés borrar la carpeta del perfil de prueba (`D:\AMATISTA-prueba-telefono`).

## Qué se prueba acá y no en el emulador

- La **cámara** (A2).
- El **Keystore en hardware** (A3 y B3). El emulador solo tiene la implementación por software, así que la clave de firma de E5.2 nunca se probó en StrongBox ni en TEE.
- El **firewall** y una conexión **entrante desde otro dispositivo** de la Wi-Fi (A1). El emulador llega por adentro de la propia PC.
- Un **corte de Wi-Fi real** durante un turno real (A5).
- **Detener un turno de un modelo real** (B4). En el emulador se cortó un turno contra un modelo falso.
- **Mandar con un modelo real y un corte de Wi-Fi real** (C3, C5 y C6). En el emulador el corte se simuló sacando el túnel de `adb`, y "la respuesta se perdió" con un modo de depuración.
- **Revisar las salidas de tus propias comprobaciones** (D3): en el emulador se revisaron salidas preparadas, con rutas y secretos sembrados. Si en tu salida ves una ruta de tu PC o algo que parece una clave, anotalo con una captura.
- **Aceptar con un corte de Wi-Fi real** (D6). En el emulador, "la respuesta se perdió" con un modo de depuración.
- **Responder aprobaciones de un modelo real** (E1 a E6): en el emulador las pidió un modelo falso con herramientas reales. Una aprobación de **Codex** no se probó con Codex de verdad.
- **Un procedimiento que creó un modelo real** (F1 a F6): en el emulador los procedimientos los sembró la prueba, firmados como los firma la app.
- **El aviso de Windows del pánico** (G3): el emulador no ve el escritorio de la PC.
