# VZ3 — Comandos de voz para el cubo, y Q por voz

Fecha: 2026-11-22. Rama `experiment/amatista-cubic`. Diseño: [DISENO_V2_PANELES_Y_XR.md](DISENO_V2_PANELES_Y_XR.md) §4.1, §4c y §5 (VZ3). Sigue a [VZ2.md](VZ2.md).

**Decisiones del usuario (2026-11-22):**
1. Al navegar por voz, **la conversación sigue al panel que queda de frente**; no se corta.
2. Mirando arriba (tareas), abajo (memoria) o la vista general, **solo valen comandos**: lo demás no se manda a ningún chat.
3. **Q por voz entra en VZ3:** "pasame con Q" y "volvé al taller".
4. **"Oye Q" queda para más adelante.** Exige un micrófono que escuche siempre y un detector de palabra clave local que hoy no está instalado. *(Hecho en [VZ5](VZ5.md), 2026-11-24.)*

## Qué se hizo

### La conversación es de la ventana y le habla al chat de frente

En VZ2, la conversación era de un panel y se cortaba si ese panel dejaba de estar de frente. Ahora:
- **Hay una sola conversación para toda la ventana**, con un solo micrófono, y le habla a un chat por vez:
  - **en el cubo**, al panel de frente;
  - **en la grilla**, al panel enfocado;
  - **a Q**, si se le pasó la conversación y su globo está abierto.
- **Navegar no la corta**, ni por voz ni con botones o teclas: sigue con el panel que queda de frente, sin reabrir el micrófono.
- **Arriba, abajo, la vista general o una cara sin panel:**
  - el indicador queda flotando sobre el cubo ("Solo comandos: «volvé», «panel 2», «detener», «salir»");
  - lo que no es un comando no se manda ("Mirá un panel para hablarle: no se mandó nada").
- **El botón de conversación** de cada composer:
  - la prende con ese chat;
  - si le hablaba a otro, se la pasa a este;
  - si ya le hablaba a este, la apaga.
- **Si la conversación cambia de chat durante la cuenta de 2 s**, lo dicho no se manda: queda en el composer del chat donde se dijo ("Envío frenado: lo dicho quedó en el composer de «…»").
- **"detener"** corta el turno del chat de frente. Mirando arriba o abajo, corta el del panel cuyos datos se ven.
- **Se lee la respuesta del chat de frente.** Si la conversación pasó a otro chat, la respuesta del anterior queda en pantalla.
- **La conversación se apaga:**
  - con "salir" o con el botón;
  - si un dictado de VZ1 toma el micrófono;
  - si se cierra el globo de Q con un click mientras se le hablaba ("Cerraste Q: conversación terminada").

  Por voz, "volvé al taller" sí la pasa al panel de frente.

### Los comandos

Como en VZ2, un comando es **la frase entera**, con el nombre adelante ("Q, …", "Amatista, …") y "por favor" opcionales.
- Una palabra común suelta no navega, porque podría ser un mensaje: "siguiente", "tareas", "memoria".
- **Ningún comando envía, aprueba ni cierra un panel.** Los comandos producen las mismas intenciones que los botones y las teclas del cubo (§4.1).

| Se dice | Qué hace |
|---|---|
| "siguiente panel", "panel siguiente", "girá a la derecha", "derecha" | El panel siguiente (en la grilla, el foco) |
| "panel anterior", "girá a la izquierda", "izquierda" | El panel anterior |
| "panel 2", "panel dos", "traé el panel tres", "mostrame el panel 4", "andá al panel uno", "segundo panel" | Ese panel (1 a 4) |
| "arriba", "mostrame las tareas", "mostrame la evidencia" | Arriba: tareas y evidencia (solo comandos) |
| "abajo", "mostrame la memoria", "mostrame el sistema" | Abajo: memoria y sistema (solo comandos) |
| "vista general", "mostrame todo" | La vista general (solo comandos) |
| "enfocá", "ampliá", "agrandá" | Amplía la cara de frente |
| "volvé", "atrás", "reducí" | Lo mismo que Escape: reduce, y si no hay nada que reducir sale de arriba, de abajo o de la vista general. Hablándole a Q, vuelve al taller |
| "volvé al cubo" | En el cubo, lo mismo que "volvé"; en la grilla, pasa al cubo |
| "vista de cubo", "vista de grilla" | Cambia la vista (la misma preferencia que el interruptor) |
| "pasame con Q", "quiero hablar con Q", "abrí Q", "llamá a Q" | Abre el globo de Q y la conversación le habla a Q. Whisper escribe el nombre como "Q", "Cu" o "Kiu" |
| "volvé al taller", "pasame al taller", "cerrá Q" | Cierra el globo y la conversación vuelve al panel de frente |

Los de VZ2 siguen igual: "detener", "cancelar" y "salir".

### Por dentro

- **Las intenciones del cubo como datos** (`spatial-layout.ts`): `CubeIntent` y `applyCubeIntent(intención, estado, cantidad de paneles)`.
  - Es una función pura, con las mismas reglas que los botones: girar sale de la vista general, la vista general reduce, y "volver" es `escapeAction`.
  - Devuelve `null` si no cambia nada: no hay ese panel, ya está en la vista general o no hay de dónde volver.
  - El cubo la aplica con `CubeView.applyIntent`, y expone `frontPanelId` (el panel de frente si se puede usar) y `derivedPanelId` (el de arriba o abajo).
- **Los comandos** (`voice-conversation.ts`): `parseVoiceNavigation(texto)` y `voiceTargetPanel(estado)`, a quién le habla la conversación.
- **La conversación** (`useConversation`) vive en `App`. Cada `ChatPanel` registra su chat como destino posible, con sus funciones al día: envío, Detener, composer y aprobación pendiente.
- **La mascota** escucha solo mientras se le habla a Q.

## Correcciones durante el desarrollo

- **El indicador flotante tapaba la barra de controles del cubo** (los dos abajo, en el centro): quien usa el mouse no veía ◀ ▲ ▼ ▶ para volver. Ahora flota justo encima de la barra.

- **El motor falso de la prueba tomaba una transcripción parcial por final** cuando se pedía con 0,8 s de silencio, y consumía el texto de la frase siguiente. Una final real termina con al menos 0,9 s de silencio, así que ahora el motor falso usa 0,89 s.
- **Un chequeo de la prueba daba un falso positivo**: buscaba las palabras de los comandos en todo el pedido al modelo, descripciones de herramientas incluidas. Ahora revisa los mensajes del usuario que de verdad se mandaron y los que se ven en cada chat.

## Verificación

| # | Punto | Resultado |
|---|---|---|
| 1 | Reglas | `voice-navigation.test.ts`, 7 pruebas: <br>• cada comando con sus variantes, con números y palabras; <br>• Q con el nombre como lo escribe Whisper; <br>• solo la frase entera y nunca una palabra común suelta; <br>• no se pisan con los de VZ2 y ninguno aprueba; <br>• `applyCubeIntent` (anillo, paneles, arriba, abajo, vista general, ampliar y volver); <br>• a quién le habla la conversación. <br>**9 mutaciones, todas detectadas.** <br>La lógica de `App` y del hook (seguir al chat de frente, frenar la cuenta al cambiar de chat, solo comandos fuera de un panel) la cubre la prueba en la app real, no las mutaciones |
| 2 | App real: almacenamiento aislado, sin acceso a cuentas, 3 paneles en el cubo, modelo falso, motor falso y micrófono sintético | **18/18**: <br>• "siguiente panel" gira y la conversación sigue con el panel 2, sin reabrir el micrófono; <br>• lo dicho va al panel 2 y no al 1; <br>• "traé el panel tres"; <br>• **navegar durante la cuenta frena el envío** y el texto queda en el composer del panel 3; <br>• "mostrame las tareas": indicador flotante, solo comandos, y **lo que no es un comando no se manda**; <br>• **"detener" mirando arriba corta el turno del panel de debajo**; <br>• "volvé", "vista general", "enfocá" y "volvé" otra vez; <br>• **"pasame con Q"**: lo dicho va a Q, se lee su respuesta y la mascota escucha; <br>• **"volvé al taller"** cierra Q y la conversación sigue; <br>• en la grilla, "panel 2" enfoca y la conversación lo sigue; <br>• **ningún comando se mandó como mensaje**; <br>• "salir" cierra el micrófono |
| 3 | No-regresión | La prueba de VZ2, ajustada a lo que cambia VZ3 (el botón de Q le pasa la conversación sin reabrir el micrófono; girar a una cara sin panel deja "solo comandos" y volver le habla otra vez), da **36/36**. Con el build final, en la app real: **VZ1 34/34, Q1 31/31 y Q2 20/20**; ese build es el mismo que pasó las cinco pruebas (107 archivos, mismo SHA-256). Suite **371/371 en 3 de 3 corridas**. Typecheck y build limpios. Ningún log con Codex ni Claude |

Capturas: [siguiente panel](assets/vz3-siguiente-panel.png) · [arriba, solo comandos](assets/vz3-arriba-solo-comandos.png) · [con Q](assets/vz3-con-q.png).

## No verificado

- **Whisper real:** el texto exacto que devuelve para cada comando. Por ejemplo, si escribe "Panel dos." o "Panel 2.", "Pasame con Q" o "Pasame con Cú"; las variantes se cubrieron con texto armado a mano.
- **Un micrófono físico y el eco real**, como en VZ2.
- **Comandos durante una aprobación pendiente en otra cara.** Navegar hasta el panel con el aviso "Traer al frente" no aprueba nada, pero no se probó por voz.

## Sigue

- ~~**"Oye Q"**~~ hecho en [VZ5](VZ5.md) (2026-11-24): detector local Vosk, apagado por defecto, con su descarga aprobada.
- **VZ4:** voz en visores y lentes por el puente remoto, después de X2.
