# VZ5 — «Oye Q»: Q escucha siempre y se despierta con su nombre

Fecha: 2026-11-24/25. Rama `experiment/amatista-cubic`. Diseño: [DISENO_V2_PANELES_Y_XR.md](DISENO_V2_PANELES_Y_XR.md) §4c, §4d y §5 (VZ5). Sigue a [VZ3.md](VZ3.md), que lo había dejado para más adelante. VZ4 (voz en visores) sigue bloqueado por X2.

**Pedido del usuario (2026-11-24):** "que escuche siempre y se despierte con «oye Q»".

**Decisiones del usuario (2026-11-24), las cuatro recomendadas:**
1. **El detector es Vosk, con su modelo chico en español** (`vosk-model-small-es-0.42`, 39,8 MB, licencia Apache-2.0). Corre local, en la PC.
2. **Escucha mientras Amatista está abierta, también minimizada.**
   - Está apagado por defecto y se prende en Configuración > Voz.
   - Un indicador siempre visible lo dice, y un clic en el indicador lo apaga.
   - Con la PC bloqueada no escucha.
3. **Al oír «oye Q»:**
   - suena un aviso;
   - se abre el globo de Q;
   - empieza la conversación por voz de VZ2 con Q.

   Termina con «salir», o sola después de 45 s sin actividad.
4. **Descarga autorizada:** la del detector elegido (el modelo, desde alphacephei.com).

## Cómo se usa

1. En **Configuración > Voz**, instalar dos cosas:
   - **el dictado local** (Whisper), que entiende el pedido;
   - **el detector de «oye Q»**.
2. Marcar la casilla **«Escuchar «oye Q» mientras Amatista está abierta»**.
3. Decir **«oye Q»** y esperar el aviso de dos notas.
4. Pedir lo que se quiera. Lo dicho de un tirón con «oye Q» («oye Q, ¿qué hora es?») no se toma: la conversación empieza a escuchar después del aviso.

## Qué se hizo

### Prenderlo

En **Configuración > Voz** hay un bloque nuevo, «Oye Q», con:
- una explicación: qué hace, que el audio no sale de la PC y que con la PC bloqueada no escucha;
- el estado del detector: «Detector instalado.» o «Detector no instalado.»;
- **«Instalar detector de «oye Q» (38 MB)»**. Antes de descargar, un diálogo dice el archivo, de dónde viene, su licencia y su tamaño. La descarga:
  - se verifica con su SHA-256 y su tamaño; una distinta se descarta;
  - se descomprime en una carpeta temporal y se verifica que tenga la forma de un modelo de Vosk (`am/final.mdl`, `conf/model.conf`);
  - se vuelve a empaquetar como `.tar.gz`, el formato que lee el detector en la ventana;
  - deja solo ese `.tar.gz` y un manifiesto en `data\voice\vosk`. El `.zip` y lo extraído se borran también si algo falla;
- **la casilla «Escuchar «oye Q» mientras Amatista está abierta»**, deshabilitada hasta que el detector esté instalado. Es la preferencia `voice.wakeWord`, apagada por defecto;
- **«Quitar detector de «oye Q»»**, que lo apaga y borra el modelo.

### Escuchar

Con la casilla prendida y el detector instalado:
1. **El modelo se carga una vez en la ventana**, en 1,5 a 1,8 s, y queda en memoria mientras «oye Q» esté prendido.
   - Lo sirve main por una URL fija, `amatista-voice://wake/model/vosk-model-small-es-0.42.tar.gz`.
   - Ese protocolo responde solo esa ruta y solo con el modelo instalado. Todo lo demás, y cualquier método que no sea GET, da 404.
2. **Se abre un micrófono**, el mismo `openMicrophone` del dictado, y el indicador debajo de la mascota pasa a «Escuchando «oye Q»».
3. **Cada tramo de audio:**
   - se reduce a 16 kHz;
   - pasa por **una compuerta de nivel**: en silencio no llega nada al detector y no se procesa nada;
   - con voz, pasa con 400 ms de margen antes (el comienzo de «oye» puede ser bajo) y 900 ms después;
   - entra al detector.

   La frase en curso se guarda **solo en memoria** (hasta 6 s) para la segunda opinión del paso 6, y la siguiente la reemplaza.
4. **Al cerrarse la compuerta**, se le pide al detector el resultado final de la frase. El modelo cierra solo una frase con entre 0,5 y 2 s de silencio, y con la compuerta cerrada no le llega más audio: sin este pedido, «oye Q» no despertaba nunca.
5. **El detector reconoce libre**, sin gramática, y se busca el patrón «oye» seguido de la Q:
   - la Q, como la escribe el modelo: «q», «qu», «cu», «ku», «kiu», «co» o «ceu»;
   - en el resultado final de una frase alcanza con eso;
   - en un resultado parcial (mientras se habla), la palabra después de «oye» todavía puede cambiar («oye co» → «oye cosa»), así que cuenta solo si ya hay otra palabra después de la Q;
   - después de despertar, durante 4 s no cuenta otra detección: la misma frase llega como parcial y como final.
6. **La segunda opinión.** Una Q corta al final de la frase se pierde a menudo, y el reconocimiento libre escribe «oye» solo. Esa frase, y solo esa:
   - pasa entera a **un reconocedor nuevo con la gramática `["oye q", "oye", "[unk]"]`**;
   - despierta solo si la gramática elige «oye q»;
   - un «¡oye!» suelto sale «oye» también en la gramática, y no despierta;
   - si no hay respuesta en 2 s, no despierta.

   La gramática sola no sirve: con ella, «oye Carlos» u «oye, cuidado» salen «oye q». Por eso se usa solo para decidir entre «oye» y «oye q».

### Despertar

Al oír «oye Q»:
1. **suena un aviso** de dos notas (880 y 1320 Hz);
2. **se abre el globo de Q** y la conversación pasa a Q («pasame con Q» de VZ3);
3. **empieza la conversación por voz** de VZ2, con sus reglas:
   - lo dicho se manda a los 2 s;
   - «cancelar» frena el envío;
   - «detener» corta el turno;
   - la respuesta se lee;
   - la voz no aprueba nada.

Mientras dura la conversación, **el micrófono de «oye Q» se cierra**: queda uno solo, el de la conversación. El indicador dice «oye Q» en pausa. El modelo sigue cargado.

**La conversación termina:**
- con «salir» o con el botón, como siempre;
- **sola, después de 45 s sin actividad**, si la empezó «oye Q». Activo quiere decir que alguien habla, se transcribe, Amatista lee o Q está respondiendo. Al terminar, el aviso dice «Q vuelve a esperar «oye Q».».

Al terminar, el detector vuelve a escuchar.

### Con Amatista minimizada

- **El despertar no trae la ventana al frente** ni le quita el foco a otra aplicación. El aviso, la conversación y la lectura son por sonido.
- **Sin freno de temporizadores mientras «oye Q» está prendido.** Chromium frena los temporizadores de una página oculta: uno por segundo y, después de 5 minutos, uno por minuto. La cuenta de 2 s de la conversación o el fin por inactividad podrían tardar hasta un minuto.
  - Con «oye Q» prendido, main le quita ese freno a la ventana (`setBackgroundThrottling(false)`).
  - Al apagarlo, se lo vuelve a poner.

### Cuándo no escucha

**El micrófono de «oye Q» se cierra:**
- mientras hay una conversación por voz, venga de «oye Q» o del botón;
- mientras hay un dictado de VZ1 en cualquier panel o en Q;
- con la PC bloqueada. Main avisa con los eventos `lock-screen` y `unlock-screen` de `powerMonitor`.

**El modelo se descarga de la memoria:**
- al apagar la casilla o hacer clic en el indicador;
- al quitar el detector.

### Por dentro

- **Reglas puras** (`src/shared/voice-wake.ts`):
  - `matchesWake(texto, 'final' | 'partial')`;
  - la segunda opinión: `isLoneOye`, `confirmsWake`, `WAKE_GRAMMAR` y `UtteranceBuffer`, que guarda la última frase;
  - la compuerta `SpeechGate`, que avisa cuándo se abre y cuándo se cierra;
  - las constantes.
- **Main** (`src/main/voice-wake.ts`): la instalación, el estado y el protocolo `amatista-voice`. `ipc-voice.ts` suma:
  - `voice:wakeInstall`, `voice:wakeUninstall` y `voice:screenLocked`;
  - `voice:wakeBackground`, para el freno de la ventana;
  - el evento `voice:screenLock`.
- **Ventana** (`src/renderer/src/WakeWord.tsx`):
  - `useWakeWord({ enabled, paused, onWake })`;
  - `playWakeChime()`;
  - `WakeIndicator`.

  `App` lo conecta con Q y con la conversación de la ventana.
- **El detector** es vosk-browser 0.0.8 (Vosk y Kaldi en WebAssembly), copiado y parcheado en `src/renderer/src/vendor/vosk-browser/`. Se carga en un chunk aparte de 5,8 MB, solo si «oye Q» está prendido.
  - **Copiado y no en `package.json`:** el `node_modules` de esta rama es un enlace al de master.
  - **El parche:** el worker original guardaba el modelo en IndexedDB, que no existe desde `file://`. Ahora lo extrae en memoria.
  - El origen, la licencia, los SHA-256 y cómo rehacer el parche están en [NOTICE.md](../../../src/renderer/src/vendor/vosk-browser/NOTICE.md), con `scripts/patch-vosk-browser.py`.

## Privacidad

- **Apagado por defecto.** Para prenderlo hay que instalar el detector (con su diálogo de descarga) y marcar la casilla.
- **Mientras escucha, el indicador está siempre visible**, y un clic lo apaga.
- **El audio no sale de la PC ni se guarda.** El detector corre en la ventana y a main no le llega audio.
  - La última frase vive en memoria, para la segunda opinión, hasta que la reemplaza la siguiente.
  - Lo único que sale a internet es la descarga del modelo, una vez y con aprobación.
- **Lo reconocido no se guarda ni se registra.** Solo las pruebas leen lo reconocido, si la página de prueba define `window.__amatistaWakeTrace`; la app nunca lo define.
- **Después de «oye Q» rigen las reglas de VZ2 y de Q:** a Q le llega solo el texto que se manda, y la voz no aprueba nada.

## Lo que se midió

Frases dichas por 3 voces de Windows (Helena, Laura y Pablo), **por el mismo camino que la app**:
- el audio a 48 kHz, en tramos de 2048;
- la reducción a 16 kHz y la compuerta;
- el resultado final al cerrar.

Cada frase se probó con 3 alineaciones distintas de los tramos, con reconocedores nuevos y con uno «caliente» que ya había oído todo lo anterior (`.tmp-claude/vz5/spike/spike2.html`).

| Frase | Casos | Solo libre | Libre + segunda opinión |
|---|---|---|---|
| «oye Q» | 12 | 8 | **12** |
| «Oye, Q.» | 12 | 11 | **12** |
| «oye Q», lento | 12 | 12 | **12** |
| «oye Q», rápido | 12 | 1 | **12** |
| «oye cu» | 12 | 11 | 11 |
| «oye Q» y el pedido de un tirón («oye Q, poné música», «oye Q, ¿qué hora es?») | 24 | 14 | 14 |
| 13 frases parecidas: «¡oye!» suelto, «oye Carlos», «oye, ¿cómo estás?», «oye, ¿qué pasó?», «oye, ¿qué tal?», «oye, cuidado», «oye, ¿cuánto cuesta?», «oye, ¿quién es?», «oye, cociná vos hoy», «¿qué hora es?», «o qué sé yo», «hoy es lunes», «la cola del súper» | 156 | 0 falsos | **0 falsos** |

Con el pedido de un tirón, el reconocimiento libre se traga la Q («oye qué hora es»). En la práctica da igual, porque el pedido va después del aviso.

## Correcciones durante el desarrollo

- **El worker de vosk-browser no cargaba el modelo** desde la app empaquetada ("Failed to sync file system"): usa IndexedDB, que desde `file://` no existe. Se parcheó para extraer en memoria.
  - El script del parche usa expresiones regulares porque el worker embebido tiene finales de línea `\r\r\n`.
  - Verifica el SHA-256 del original y que cada reemplazo aparezca una sola vez.
- **«No contiene los archivos del modelo»:** el extractor de vosk-browser necesita las entradas de las carpetas en el `.tar.gz`. El archivo se arma con el `tar.exe` de Windows, que las incluye.
- **Con una gramática cerrada, todo lo que empezaba con «oye» salía como «oye q».** El reconocimiento pasó a ser libre, con el patrón.
- **«Oye Q» no despertaba nunca:** la compuerta cortaba el audio antes del silencio que el modelo necesita para cerrar la frase, y el resultado final no llegaba. Ahora la compuerta avisa cuando se cierra y se pide el resultado final.
- **En el build, el detector no se cargaba** («No se pudo cargar el detector»): Vite envuelve el UMD de vosk-browser como CommonJS y la API sale como export por defecto, no en `globalThis.Vosk`. `loadModel()` acepta las tres formas.
- **La prueba en la app fallaba en el segundo despertar.** Las mutaciones lo mostraron: dos mutaciones que no tocan el despertar «fallaban» ahí. El rastro mostró que la voz Pablo decía «oye Q» y el modelo escribía «oye» solo. Medido con el mismo camino que la app, el reconocimiento libre perdía la Q en una de cada tres frases. De ahí sale **la segunda opinión**.
- **Los audios de prueba con tildes estaban mal.** El script que los generaba (`make_wavs.ps1`) no tenía BOM, y PowerShell 5.1 lo leyó como ANSI. Las voces dijeron caracteres rotos: «¿cómo estás?» se oyó «superíndice tres…». Los negativos con tildes de la primera medición no eran esas frases. Se regeneraron con BOM, se sumaron negativos («¡oye!», «oye, ¿qué pasó?», «oye, cuidado»…) y se midió todo otra vez.
- **Minimizada, la página frena sus temporizadores** (ver arriba). Medido en Electron con 5 temporizadores de 50 ms:
  - con el freno, 4,2 a 5 s;
  - sin el freno, 0,3 s;
  - al volver a ponerlo, otra vez 5 s.

  Con un cliente de depuración (CDP) conectado, `setBackgroundThrottling(true)` no vuelve a aplicar. Por eso la prueba en la app verifica solo que, con «oye Q» prendido, la ventana minimizada no tenga freno (`.tmp-claude/vz5/throttle/`).

## Verificación

| # | Punto | Resultado |
|---|---|---|
| 1 | Reglas | `voice-wake.test.ts`, 9 pruebas: <br>• el patrón con los textos reales del detector, positivos y negativos, y la regla del parcial; <br>• la segunda opinión: la pide solo un «oye» suelto y la confirma solo «oye q»; <br>• la última frase: se reemplaza al abrirse la compuerta y tiene tope; <br>• la compuerta: en silencio no pasa nada, el margen de antes y los avisos de apertura y de cierre, una vez cada uno; <br>• la instalación: descarga verificada, `.tar.gz` con sus carpetas, temporales borrados y quitar; <br>• una descarga distinta, de otro tamaño o sin la forma de un modelo no deja nada; <br>• el protocolo: solo el modelo instalado, en su ruta; lo demás, 404; <br>• el estado en `voice:status`. <br>**20 mutaciones, todas detectadas** |
| 2 | Mutaciones en la app real | **9 mutaciones del lado de la ventana, todas detectadas, cada una por su razón:** <br>• sin pedir el resultado final al cerrar la compuerta: no despierta; <br>• despierta con cualquier frase: «oye Carlos» lo despierta; <br>• no se pausa durante la conversación: dos micrófonos vivos; <br>• la conversación no termina sola: no hay fin por inactividad; <br>• el clic en el indicador no apaga; <br>• al despertar no prende la conversación; <br>• sin segunda opinión: la voz Pablo no despierta; <br>• la segunda opinión no espera la confirmación: «¡oye!» lo despierta; <br>• sin quitar el freno de la ventana minimizada: los temporizadores se frenan |
| 3 | App real: almacenamiento aislado, sin acceso a cuentas, el **modelo real de Vosk**, micrófono sintético con frases dichas por voces de Windows, motor de dictado falso y modelo de Q falso | **15/15**, en 4 de 5 corridas seguidas con el código final, 2 de ellas con el build final: <br>• arranca apagado; Configuración > Voz con el detector instalado; prendido, escucha en ~1,5 s con un solo micrófono; <br>• **«oye Carlos», «oye, ¿cómo estás?», «¡oye!», «oye, ¿qué pasó?», «oye, cuidado», «o qué sé yo» y «hoy es lunes» no lo despiertan**. El «¡oye!» pasa por la segunda opinión, que responde «oye»; <br>• «oye Q» lo despierta en ~1,7 s: el aviso, el globo de Q y la conversación; el detector queda en pausa, con un solo micrófono vivo; <br>• el pedido llega a Q y la respuesta se lee; «salir» vuelve a escuchar; <br>• con otra voz (Pablo) también despierta, a veces por la segunda opinión; en silencio, la conversación termina sola a los 46 s; <br>• **minimizada**: sigue escuchando sin freno de temporizadores (5 de 50 ms en ~0,3 s); «oye Q» la despierta sin restaurar la ventana; el pedido llega y se lee; <br>• un clic en el indicador lo apaga: la preferencia se guarda y el micrófono se corta. <br>La corrida que falló terminó 14/15: al leerse la respuesta con la ventana minimizada, la ventana ya no estaba minimizada. La app no restaura ventanas en ningún lado, y no se repitió en las 4 corridas siguientes, que ahora anotan el estado en cada paso. La causa no se identificó |
| 4 | No-regresión | Con el build final (el mismo SHA-256 antes y después de las pruebas): **VZ3 18/18, VZ2 36/36, VZ1 34/34, Q1 31/31 y Q2 20/20**. Suite **473/473 en 4 de 6 corridas**. En las otras 2 no falló ningún test: en una, `remote-panic.test.js` terminó sin salida y sus 7 tests no corrieron; en la otra, el runner se cayó con `EPERM` al borrar el storage temporal de un archivo. Solos, `remote-panic` y `voice-wake` pasan 5 de 5 y su storage se borra bien. Es del runner con la suite en paralelo (queda en PENDING). Typecheck y build limpios |

Capturas: [escuchando](assets/vz5-escuchando.png) · [despierto, la conversación con Q](assets/vz5-despierto.png).

## No verificado

- **Una voz humana y un micrófono físico.** Las frases las dijeron voces de Windows por un micrófono sintético. Con otra voz, acento o ruido de fondo, el modelo puede escribir la Q de otra forma, que no esté en la lista.
- **La PC bloqueada en la práctica.** Que se cierre el micrófono al recibir el aviso está en el código y en las condiciones de pausa. Bloquear la PC durante la prueba no se hizo.
- **Más de 5 minutos minimizada** en la app. La prueba minimiza la ventana un par de minutos. Que sin el freno no actúe el de 5 minutos se deduce de cómo funciona Chromium, pero no se midió.
- **El consumo de CPU en horas de uso.** En silencio, la compuerta no manda nada al detector. Con voz continua, el detector procesa 1 s de audio en 0,19 s en esta PC. No se midió en una sesión larga.
- **Falsos positivos en una conversación real**, con televisión o con otras personas hablando.
- **vosk-browser 0.0.8 es de 2021** y no tiene versiones nuevas. Funciona con el Electron de la app, pero es una dependencia sin mantenimiento.

## Sigue

- **Si el usuario lo pide:** otra palabra para despertar, o despertar a un panel en vez de a Q.
- **VZ4:** voz en visores y lentes por el puente remoto, después de X2.
