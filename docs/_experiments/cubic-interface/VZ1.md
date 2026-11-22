# VZ1 — Voz en el escritorio: dictado y lectura

Fecha: 2026-11-11. Rama `experiment/amatista-cubic`. Diseño: [DISENO_V2_PANELES_Y_XR.md](DISENO_V2_PANELES_Y_XR.md) §4c y §5 (VZ1).

**Decisión del usuario (2026-11-11):** la transcripción es **local** (Whisper en la PC) y la lectura puede usar **ElevenLabs**. Sin key de ElevenLabs, o sin red, se usan las voces de Windows.

## Qué se hizo

### Dictado (voz a texto)

- **Botón de micrófono en el composer de cada panel**, con dos modos:
  - mantenerlo apretado para hablar y soltarlo para terminar;
  - un toque para abrirlo y otro para cerrarlo.
- Atajos: Ctrl+Shift+Espacio hace lo mismo desde el teclado y **Escape descarta** el dictado.
- **El micrófono está apagado por defecto** y solo se abre mientras se dicta. Al terminar se cortan sus pistas, así que se apaga el indicador de Windows.
- Mientras está abierto se ve siempre un **indicador**: "Micrófono abierto", el reloj, el nivel y cómo terminar o descartar.
- **Transcripción visible y editable:**
  - mientras se habla, cada 2 s aparece una transcripción parcial;
  - al terminar, el texto se inserta en el composer, en la posición del cursor, con los espacios justos.
- **Nunca se envía solo.** El mensaje que se manda es el texto que el usuario confirma con Enviar.
- **El audio no se guarda:**
  - vive en memoria, se reduce a 16 kHz mono y se manda a main como WAV;
  - main lo valida (WAV PCM de 16 bits, 16 kHz, mono, hasta 60,5 s) y lo descarta al terminar;
  - no se escribe ningún archivo.
- **Tope de 60 s:** al llegar se corta y se transcribe lo grabado, avisando. Una grabación casi muda o de menos de 0,3 s no se transcribe.
- **En el cubo:**
  - si el panel deja de estar de frente (girar, la vista general), el dictado en curso se descarta y el micrófono se cierra;
  - Escape con un dictado en curso lo descarta y **no** gira ni reduce el cubo (el teclado del cubo respeta `preventDefault`).
- **Abrir el micrófono corta la lectura en voz alta** que esté sonando.

### Motor local (whisper.cpp)

- **Se instala desde Configuración > Voz**, con el botón "Instalar dictado local":
  - pide confirmación con cada archivo, su tamaño y su origen;
  - el motor es whisper.cpp v1.9.5 para CPU (8,9 MB, release oficial de GitHub);
  - el modelo se elige: `small-q5_1` (190 MB, el recomendado) o `base` (148 MB).
- **Archivos fijados.** URL (build y commit fijos), tamaño y **SHA-256** están escritos en el código:
  - uno distinto, o más grande que lo esperado, se descarta y no queda nada a medias;
  - todo va dentro de la carpeta de datos de Amatista (D:), nunca a C:.
- **El motor corre una vez por dictado:** el WAV le llega por la entrada estándar (`-f -`) y el texto vuelve por la salida estándar.
  - Sin archivos temporales y sin ningún puerto abierto.
  - Se descartó el `whisper-server` de whisper.cpp porque contesta con CORS abierto (`Access-Control-Allow-Origin: *`): cualquier página web podría usarlo, incluso para cargar otro modelo.
- **Un dictado a la vez:** una transcripción parcial nunca frena a la final, porque la final corta a la parcial; abortar mata el proceso.
- **La salida se limpia:** marcas como `[BLANK_AUDIO]` o "(música)", y la frase que Whisper inventa sobre silencio ("Subtítulos realizados por la comunidad de Amara.org").
- Se puede quitar con "Quitar dictado local".

### Lectura en voz alta

- **Botón 🔊 en cada respuesta** (■ mientras lee, para cortarla). Una sola lectura a la vez en toda la ventana.
- **No se leen** bloques de código, diffs, tablas, URLs, emojis ni la sintaxis de Markdown:
  - se avisa una sola vez "Te dejé código en pantalla" y "Te dejé una tabla en pantalla";
  - un bloque de código sin cerrar (una respuesta a medias) tampoco se lee;
  - tope de unos 2500 caracteres; el resto queda en pantalla y se dice.
- **Voces de Windows:** se elige la voz (la primera en español por defecto) y la velocidad. Todo queda en la PC.
- **ElevenLabs:**
  - la API key se carga en Configuración > Voz y se guarda **cifrada**, igual que Tavily;
  - "Cargar voces" trae las voces de la cuenta, y se elige la voz y el modelo (Flash v2.5 por defecto);
  - el pedido sale desde main con la key guardada, nunca desde el renderer ni con una key del pedido;
  - **a ElevenLabs solo le llega el texto que se lee: nunca el código** (cada lectura consume caracteres del plan);
  - los errores se explican (key inválida, voz inexistente, sin créditos) sin repetir el texto.
- **Leer cada respuesta nueva del chat de frente:** opción en Configuración > Voz, **apagada por defecto**. Lee la respuesta que acaba de terminar solo si el panel está enfocado y, en el cubo, de frente.

### Permiso de micrófono de la ventana

La ventana principal solo puede abrir **audio**: un pedido de cámara o de pantalla se rechaza. Ningún otro contenido de la app puede usar los canales de voz. Los demás permisos quedan como estaban.

## Corrección durante la prueba

- **Un `pointerup` perdido.** En una corrida de la prueba con la app real, el botón no recibió el evento de soltar mientras se sacaba una captura por CDP, y el micrófono siguió abierto hasta el siguiente toque.
  - No se repitió y la causa no quedó clara.
  - Por las dudas, si el botón pierde el puntero sin recibir el `pointerup`, ahora cuenta como soltar: un dictado mantenido nunca queda abierto sin nadie manteniéndolo.
- **Las pruebas encontraron dos errores:**
  - un bloque de código sin cerrar se leía en parte: con la bandera `m`, `$` es fin de línea;
  - un WAV de 61 s pasaba el control de tamaño.

  Las dos cosas se corrigieron.

## Verificación

| # | Punto | Resultado |
|---|---|---|
| 1 | Reglas y adaptadores | ✅ `voice.test.ts`, 14 pruebas: <br>• lectura sin código, diffs, tablas ni URL, con tope y bloque sin cerrar; <br>• WAV de ida y vuelta, reducción a 16 kHz, rechazo de lo que no es PCM; <br>• motor por stdin (byte a byte), error con detalle, abortar mata el proceso, límite de tiempo; <br>• instalación contra un servidor local: redirección, SHA-256, tamaño, sin restos, sin repetir descargas; <br>• ElevenLabs contra un servidor falso: encabezado, cuerpo, errores, voces y URL de prueba solo en 127.0.0.1; <br>• canales: solo la ventana principal, audio inválido, un dictado a la vez, la key de main; <br>• permiso de medios; <br>• key cifrada y preferencias que vuelven. <br>**18 mutaciones de las guardas, todas detectadas** |
| 2 | App real, fase A: almacenamiento aislado, **sin acceso a cuentas**, micrófono **falso** de Chromium (un WAV generado con la voz de Windows), motor falso con el contrato de whisper-cli y ElevenLabs falso en 127.0.0.1 | ✅ **34/34**: <br>• arranca sin pedir el micrófono; <br>• mantener abre el micrófono (solo audio) con el indicador; se ve la parcial; al soltar transcribe y el texto queda en el composer, editable, sin enviar; el micrófono se corta; <br>• al motor le llega WAV PCM de 16 kHz, mono y 16 bits, con voz y la duración mantenida; <br>• toque y toque, inserción en el cursor, Ctrl+Shift+Espacio; Escape descarta sin transcribir; <br>• la cámara se rechaza; <br>• lectura con la voz de Windows en español, sin código, tabla ni URL; el botón la corta y el micrófono también; <br>• la key de ElevenLabs se guarda cifrada; las voces se cargan; ElevenLabs recibe la voz, la key y el modelo y solo el texto leído; el audio se reproduce; <br>• en el cubo, girar con el micrófono abierto lo descarta sin transcribir; Escape descarta y no reduce la cara ampliada; <br>• ningún archivo de audio en el storage; nada enviado; 0 ejecuciones |
| 3 | App real, fase B: sin motor | ✅ **6/6**: <br>• el botón avisa "no está instalado" y el micrófono no se abre; <br>• Configuración > Voz muestra "No instalado" e "Instalar dictado local (199 MB)"; <br>• la confirmación lista cada archivo con tamaño y origen; cancelarla no descarga nada |
| 4 | No-regresión | ✅ Suite **322/322 en 3 de 3 corridas**. Typecheck y build limpios |

En las dos fases las voces sonaron con volumen 0: no se usó el micrófono real ni sonó nada. Los logs no muestran ningún intento con Codex ni con Claude.

Captura: [micrófono abierto con la transcripción parcial](assets/vz1-microfono-abierto.png).

## No verificado

- **Whisper real.** El usuario no autorizó todavía la descarga del motor y del modelo, así que no se probó:
  - ni la transcripción real ni su calidad en español;
  - ni la velocidad en su equipo (estimada en 1 a 2 s por frase con `small-q5_1` en un i7-9750H);
  - ni la carga de CPU de las parciales;
  - ni la descarga desde las URLs reales (solo se comprobó que responden y que su SHA-256 publicado es el fijado).
- **ElevenLabs real** (falta la key del usuario): calidad, latencia, consumo de créditos y que el MP3 real se reproduzca.
- **Un micrófono físico** y los permisos de privacidad de Windows (solo se probó el micrófono falso de Chromium).
- **La lectura automática de una respuesta nueva:** necesita un turno real y la prueba no envía nada.
- **El umbral de silencio** con un micrófono real: con el falso siempre hay voz.

## Para la prueba (solo pruebas)

- `AMATISTA_VOICE_TEST_ENGINE` apunta a un script de Node que hace de motor, con el mismo contrato que whisper-cli.
- `AMATISTA_VOICE_TEST_ELEVENLABS_URL` acepta solo `http://127.0.0.1:<puerto>`.

## Sigue

- Con el permiso del usuario: instalar el motor real y probar el dictado con su micrófono.
- **VZ2** (modo conversación: turnos hablados, interrupción, "detener" cancela, resumen hablado de respuestas largas).
