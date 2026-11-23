# VZ2 — Modo conversación por voz

Fecha: 2026-11-22. Rama `experiment/amatista-cubic`. Diseño: [DISENO_V2_PANELES_Y_XR.md](DISENO_V2_PANELES_Y_XR.md) §4c y §5 (VZ2). Sigue a [VZ1.md](VZ1.md).

**Decisiones del usuario (2026-11-22):**
- Lo que se dice **se manda solo a los 2 s**, y Esc, un click o decir "cancelar" lo frenan.
- Una respuesta larga la resume el **modelo barato** de Configuración; sin él, se lee un extracto local.

## Qué se hizo

### Conversar sin tocar nada

- **Un botón nuevo en el composer** de cada panel y del chat de Q, al lado del micrófono, prende y apaga el modo conversación.
  - Mientras está prendido, el micrófono queda abierto, con el indicador siempre visible: "Conversación · micrófono abierto".
  - Exige lo mismo que Enviar: un modelo listo. Si el chat no está conectado, el envío lo conecta.
  - Mientras dura, el micrófono del dictado de VZ1 queda deshabilitado en ese panel.
- **Cada frase se detecta sola por el nivel del audio:**
  - empieza con voz sostenida, por encima del ruido de fondo, que se aprende;
  - termina con 0,9 s de silencio, con un tope de 30 s;
  - un golpe corto no cuenta, y entre sílabas se toleran huecos de hasta 80 ms.
- **Cada frase se transcribe con el mismo motor local de VZ1:** el WAV de 16 kHz vive en memoria y no se guarda. Mientras se habla se ve la transcripción parcial.
- **Lo dicho entra al composer**, visible y editable. Con el composer vacío, sin adjuntos y sin una aprobación pendiente, empieza una **cuenta de 2 s** ("Se manda en 2 s · Frenar (Esc)") y se manda con **el mismo envío que el botón Enviar**; con un turno en curso, se encola.
- **La cuenta se frena** con Esc, con el botón "Frenar", al escribir en el composer o diciendo "cancelar" (también "cancelá", "esperá" o "no lo mandes"). El texto queda en el composer.
- **Si se vuelve a hablar durante la cuenta, la cuenta espera** ("Te escucho: el envío espera") hasta saber qué se dijo:
  - "cancelar" la frena;
  - más texto se suma y la cuenta vuelve a empezar;
  - si no se entendió nada, la cuenta sigue.
- **No se manda solo:**
  - **Con una aprobación pendiente.** La voz no aprueba: un "sí, aprobalo" queda en el composer, el diálogo sigue ahí y el aviso lo dice.
  - **Con un borrador escrito o con adjuntos.** Lo dicho se suma al borrador y se manda con Enviar.

### Comandos de voz

Un comando es **la frase entera**: "para" sí lo es, "para mañana necesito el informe" no. Se puede decir con el nombre adelante ("Q, detener", "Amatista, salir") y con "por favor".

| Comando | Qué hace |
|---|---|
| "detener", "pará", "basta", "detené el turno"… | Cancela el turno en curso con **el mismo mecanismo que el botón Detener** y corta la lectura. La respuesta cortada no se lee |
| "cancelar", "esperá", "no lo mandes" | Frena el envío de lo dicho; el texto queda en el composer |
| "salir", "terminar la conversación" | Apaga el modo y cierra el micrófono |

Ningún comando aprueba nada, y ninguno se escribe ni se manda como mensaje.

### La respuesta se lee sola

- Al terminar el turno, la respuesta se lee con la voz elegida en VZ1, sin código, diffs, tablas ni URLs.
- **Una respuesta larga** (más de unos 900 caracteres de prosa, aproximadamente un minuto) **se lee resumida**:
  - el resumen lo hace el modelo barato de Configuración (el de la compactación), en 2 o 3 frases, y se lee como "Resumen: … La respuesta completa está en pantalla.";
  - **al modelo barato le llega solo la prosa**, recortada por main aunque el renderer mande el Markdown entero: el código, los diffs, las tablas y las URLs no salen;
  - **sin modelo barato elegido, no se usa otra conexión**: se lee un extracto local ("Es una respuesta larga. Empieza así: … Tiene estas partes: … La respuesta completa está en pantalla."). Pasa lo mismo si el resumen falla o tarda más de 12 s;
  - el consumo del resumen queda registrado aparte, en la ejecución del chat (`aux_usage`, `voice-summary`, como la compactación en E4.1), con precio si la conexión es por API key (E4.3);
  - **el chat de Q no sale a otro modelo** (puede repetir la memoria personal): con Q siempre se lee el extracto.
- **Empezar a hablar corta la lectura** (interrupción), y lo que se dice sigue el camino de siempre. Esc también la corta, sin apagar la conversación.

### El eco de la propia lectura

Con parlantes, el micrófono escucha la lectura. Para que Amatista no se interrumpa sola ni se mande a sí misma lo que lee:
- **mientras lee, el umbral sube** por encima del eco: aprende su nivel en los primeros 0,7 s y después hace falta una voz más fuerte que el pico del eco, sostenida 0,3 s;
- **lo que se escucha mientras se lee (o justo después) y repite lo leído no se usa** ("Parecía la lectura de Amatista: no se usó").

### Un solo micrófono a la vez

> **Cambiado en [VZ3](VZ3.md):** la conversación pasó a ser de la ventana y sigue al chat de frente. Girar ya no la apaga, y el botón de Q le pasa la conversación (no apaga la del panel).

Prender la conversación en un panel apaga la de otro, y un dictado de VZ1 también la apaga ("Conversación terminada: el micrófono pasó al dictado o a otro chat"). Así, lo que se dicta en un panel no lo escucha ni lo manda otro.

La conversación también se apaga, y se cortan las pistas del micrófono:
- si el panel deja de estar de frente en el cubo;
- si se cierra el globo de Q;
- si se dice "salir" o se toca el botón.

### Con Q

Es el mismo modo dentro del globo: se le habla a Q, Q contesta y se lee, y Q delega como en Q2. La mascota pasa a "escuchando" solo mientras se habla o se transcribe, no todo el tiempo que el micrófono está abierto.

## Encontrado y corregido

- **Q1 dejaba salir el chat de Q por la compactación.** El texto de Q puede repetir la memoria personal, que debía llegar solo al modelo de Q. Pero la compactación en segundo plano del chat de Q elegía, como la de cualquier chat:
  - primero el modelo barato de Configuración;
  - si no había, cualquier otra conexión con API key.

  **Ahora el chat de Q se compacta solo con su propia conexión**, si es por API. Con Claude Code (suscripción) no se compacta. La regla está en el motor (`maybeCompactChatInBackground`), no en quien lo llama: no hay forma de olvidarla.
- **Detener no debía leer una respuesta a medias.** Una respuesta cortada con el botón Detener o con "detener" ya no se lee, tampoco con la lectura automática de VZ1.
- **El aviso del cubo con una aprobación de atrás** decía "Aprobacion pendiente", sin tilde. Se corrigió.

## Correcciones durante el desarrollo

- **El botón exigía el chat conectado.** En el globo de Q quedaba deshabilitado hasta el primer mensaje, porque Q se conecta al enviar. Ahora exige lo mismo que Enviar: un modelo listo.
- **"cancelar" competía con el reloj.** Decirlo durante la cuenta llegaba tarde: la frase termina con 0,9 s de silencio, más la transcripción. Ahora la cuenta espera mientras se vuelve a hablar.
- **El habla real tiene huecos entre sílabas.** Exigir voz continua para interrumpir podía fallar, así que el arranque tolera huecos cortos.
- **El aviso al tomar el micrófono decía "otro panel"** aunque fuera el dictado del mismo panel.

## Verificación

| # | Punto | Resultado |
|---|---|---|
| 1 | Reglas y main | `voice-conversation.test.ts`, 17 pruebas: <br>• detección (ruido, golpe corto, pausas, tope, huecos entre sílabas); <br>• interrupción con eco y margen; <br>• comandos solo como frase entera; <br>• eco; <br>• envío automático; <br>• resumen y extracto; <br>• main con un modelo barato falso: solo la prosa, consumo registrado, Q y "sin modelo" no salen, error explicado; <br>• el canal solo desde la ventana principal; <br>• **el hallazgo de Q1** (el chat de Q compacta solo con su conexión; el taller sigue con el modelo barato). <br>**18 mutaciones de las guardas, todas detectadas** (comandos, eco, envío con aprobación o borrador, umbral de eco y margen, golpe corto, piso de ruido, huecos, prosa al modelo barato en shared y en main, extracto, marca de resumen, Q privado, sin respaldo de conexión, consumo, guarda del canal y compactación de Q). La lógica del hook del renderer (`VoiceConversation.tsx`) la cubre la prueba en la app real, no las mutaciones |
| 2 | App real: almacenamiento aislado, sin acceso a cuentas, un modelo falso para el panel, Q y el modelo barato, motor de dictado falso y **micrófono sintético** (la prueba reemplaza `getUserMedia` por audio de WebAudio y "habla" cuando quiere) | **34/34**: <br>• prender abre el micrófono una vez, solo audio, con el indicador; <br>• lo dicho entra al composer y a los 2 s se manda con el envío normal; la respuesta se lee sola; al motor le llega WAV de 16 kHz mono; <br>• Esc, "Frenar", escribir y "cancelar" (con la cuenta en espera mientras se habla) frenan, y nada se manda; <br>• con un borrador, lo dicho se suma sin mandarse; <br>• **con una aprobación pendiente, "sí, aprobalo" no aprueba ni se manda**; rechazada con el botón, no se escribe nada; <br>• **"detener" corta el pedido al modelo** (la ejecución queda `cancelado`) y la respuesta cortada no se lee; <br>• **una respuesta larga se resume y al modelo barato le llega solo la prosa**; se lee "Resumen: …"; **hablar corta la lectura** (en unos 380 ms) y lo dicho se manda; <br>• sin resumen (el modelo falla), se lee el extracto; Esc corta la lectura sin apagar el modo; <br>• un eco bajo no interrumpe, y el eco que repite la lectura no se usa; <br>• "salir" cierra el micrófono; un dictado y la conversación en Q apagan la del panel; <br>• **con Q**: se manda a Q, se lee la respuesta, la mascota escucha, y una respuesta larga de Q no sale al modelo barato; cerrar el globo y girar el cubo apagan la conversación. <br>Después: 2 consumos `voice-summary` (uno bien y uno fallido), ninguno en Q, **ningún archivo de audio en el storage** y nada de Codex ni Claude en el log |
| 3 | No-regresión | Suite **359/359 en 3 de 4 corridas**. En la otra, `run-lifecycle.test.ts` terminó sin correr sus pruebas: es la intermitencia anotada en E4.2 (PENDING); solo pasa 5/5 dos veces y no toca nada de VZ2. Typecheck y build limpios. **Con el build final, en la app real:** VZ2 34/34, VZ1 34/34 (el dictado con el micrófono falso de Chromium pasa por el `openMicrophone` nuevo), Q1 31/31 y Q2 20/20. Ese build es el mismo que pasó las cuatro pruebas (107 archivos, mismo SHA-256) |

Capturas: [la cuenta de 2 s](assets/vz2-conversacion.png) · [conversando con Q](assets/vz2-conversacion-con-q.png).

## No verificado

- **Whisper real y un micrófono físico**: el motor real todavía no está descargado (no autorizado), así que la detección por nivel, los umbrales y la calidad de la transcripción solo se probaron con audio sintético.
- **El eco real con parlantes:**
  - con las voces de Windows, el audio no pasa por la cancelación de eco del navegador;
  - el umbral que sube durante la lectura y el control de lo que repite la lectura son la defensa, probados solo con eco simulado;
  - **una lectura fuerte puede cortarse sola**: en la prueba, un eco fuerte la cortó, pero lo que repetía no se mandó;
  - con auriculares no hay eco.
- **ElevenLabs real** como voz de la conversación.
- **Un modelo barato real** haciendo el resumen: su calidad y su largo.
- **Comandos de voz con Whisper real**: el texto exacto que devuelve para "pará" o "detené".

## Sigue

- **VZ3:** comandos de voz para el cubo, con las mismas intenciones.
- **"Oye Q"** para empezar a hablarle a Q sin tocar nada.
- **Con el permiso del usuario:** instalar el motor real y ajustar los umbrales con su micrófono.
