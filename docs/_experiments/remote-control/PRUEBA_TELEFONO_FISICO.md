# Prueba con un teléfono físico (E5.1, y lo nuevo de E5.2 y E5.3)

Fecha: 2026-11-22 (Parte C: 2026-11-23). Es la prueba que el emulador no puede hacer. La hacés vos, con tu teléfono Android (8.0 o más nuevo) y tu PC en la **misma red Wi-Fi**.

- **Parte A (E5.1):** valida el acceso remoto de solo lectura. Sirve tu Amatista instalada de siempre.
- **Parte B (E5.2):** el control desde el teléfono. Necesita la versión de la rama `experiment/amatista-cubic`, porque todavía no está en `master`.
- **Parte C (E5.3):** mandar mensajes desde el teléfono. La misma versión de la rama.

Anotá para cada punto "OK" o lo que viste. Si algo falla, una captura del teléfono ayuda.

## Antes de empezar: instalar la app en el teléfono

El APK de depuración (versión `0.3.0-e53`) está en:

`D:\APLICACIONES\universal-agent-studio-v0.4.4\amatista-cubic\android\remote-viewer\app\build\outputs\apk\debug\app-debug.apk`

Dos formas de instalarlo:
- **Copiándolo al teléfono** (por cable, Drive o correo) y abriéndolo. Android pide permitir "instalar apps de origen desconocido" para esa app: aceptalo solo para esto.
- **Con `adb`**, si tenés la depuración USB activada:

```powershell
& "$env:LOCALAPPDATA\Android\Sdk\platform-tools\adb.exe" install -r "D:\APLICACIONES\universal-agent-studio-v0.4.4\amatista-cubic\android\remote-viewer\app\build\outputs\apk\debug\app-debug.apk"
```

Si ya tenías una versión anterior (`0.1.0-f0` o `0.2.0-e52`), se actualiza y conserva el emparejamiento.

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
| B5 | **Tareas.** Si tenés una tarea creada, tocá **Tareas →** en el teléfono y abrila. | Se ven el objetivo, el estado y los criterios. No aparecen rutas de tu PC ni comandos. Aceptar se sigue haciendo en la PC. |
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

Al terminar, podés borrar la carpeta del perfil de prueba (`D:\AMATISTA-prueba-telefono`).

## Qué se prueba acá y no en el emulador

- La **cámara** (A2).
- El **Keystore en hardware** (A3 y B3). El emulador solo tiene la implementación por software, así que la clave de firma de E5.2 nunca se probó en StrongBox ni en TEE.
- El **firewall** y una conexión **entrante desde otro dispositivo** de la Wi-Fi (A1). El emulador llega por adentro de la propia PC.
- Un **corte de Wi-Fi real** durante un turno real (A5).
- **Detener un turno de un modelo real** (B4). En el emulador se cortó un turno contra un modelo falso.
- **Mandar con un modelo real y un corte de Wi-Fi real** (C3, C5 y C6). En el emulador el corte se simuló sacando el túnel de `adb`, y "la respuesta se perdió" con un modo de depuración.
