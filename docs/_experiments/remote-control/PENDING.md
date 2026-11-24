# PENDING.md — Remote Control (experimento)

## HECHO — Parte 2: la app nativa de Android (verificada en emulador)

`android/remote-viewer/`, ver `CONTRACT.md` §9: emparejamiento real de punta a punta, pinning contra un impostor, reconexión con `Last-Event-ID` sin pérdida, e interfaz con datos reales. Commits `5a1430c` y `634a52e` (v0.16.0).

## ABIERTO — Prueba con un teléfono físico

Lo que el emulador no puede probar (`CONTRACT.md` §9.6):
1. **Escanear con la cámara** el QR de la pantalla de la PC.
2. **Keystore respaldado por hardware:** en la pantalla de chats tiene que decir StrongBox o TEE, no "software".
3. **Firewall de Windows:** una conexión entrante desde otro dispositivo de la Wi-Fi. La primera vez que Amatista escucha en la red local, Windows puede pedir permiso para `Amatista.exe` en redes **privadas**; si no aparece o se rechazó, el teléfono no llega.
4. **Corte real:** apagar la Wi-Fi del teléfono en medio de un turno real de un modelo y volver.

> **E5.1 (2026-11-22):** la guía paso a paso es [PRUEBA_TELEFONO_FISICO.md](PRUEBA_TELEFONO_FISICO.md). Suma lo nuevo de E5.2 (pedir control, Detener y las tareas) y, desde el 2026-11-23, de E5.3 (mandar mensajes), E5.4 (revisar y aceptar tareas), E5.5 (responder aprobaciones), E5.6 (iniciar procedimientos) y E5.7 (pánico remoto), con el APK `0.7.0-panico`.

Cómo instalar el APK de depuración: `android/remote-viewer/app/build/outputs/apk/debug/app-debug.apk`, con `adb install` o copiándolo al teléfono (requiere permitir apps de origen desconocido).

## ABIERTO — Decisiones del usuario

Ver `CONTRACT.md` §6 (revisado con §1.4). Estado tras la Parte 2:
1. **Transporte:** primer paso **resuelto**, la misma Wi-Fi con HTTPS propio (decisión del usuario). Tailscale sin `serve` queda como opción posterior e intercambiable (`bindAddress` en `remote-access.json`).
2. **Cliente del teléfono:** **resuelto**, app nativa en Kotlin + Compose, sin WebView (Parte 2, `CONTRACT.md` §9.1).
3. **Credencial:** token hasheado en F0. ¿Clave no extraíble en el Keystore para F1? **Resuelto en E5.2 (2026-11-22):** el token sigue para leer; el control exige además una clave de firma EC P-256 del Keystore, no exportable.
4. **Aprobaciones pendientes en el teléfono:** **resuelto**, título completo (decisión del usuario).
5. **Apagado automático:** implementado de forma conservadora, **arranca apagado en cada inicio** (solo se recuerda el consentimiento). Confirmar o pedir otra política.
6. **Adjuntos en F0:** sin miniaturas (solo nombre, tipo y tamaño).
7. **Historial "en vuelo":** **resuelto**, copia del `eventLog` + anillo con secuencia. Mover el guardado al motor sigue fuera de alcance.

## RESUELTO — `safeStorage` y `Local State`: una instalación nueva que se cierra de golpe pierde la clave maestra

> **Resuelto (2026-11-11), `E1.8` de la ruta de evolución:** antes de cifrar la clave del certificado (y cualquier API key nueva), dentro de la ventana del primer arranque se espera a que la clave maestra esté en `Local State`; verificado con el código real dentro de Electron y DPAPI (perfil nuevo muerto a los 300 ms de cifrar: 3/3 se descifra). Si aun así la clave guardada no se puede leer, el estado del acceso remoto lo informa (`identityReplaced`) y la interfaz pide revocar y volver a emparejar. Ver `docs/_arch/CONTRACT.md` → "E1.8".

Encontrado en el E2E de la Parte 1 (`CONTRACT.md` §8.2). Chromium guarda la clave maestra de `safeStorage` en `Local State` recién al cerrar ordenadamente. Si un perfil **nuevo** se mata antes (`taskkill /F`, un corte de luz), lo cifrado en esa sesión ya no se puede descifrar:
- la clave del certificado del acceso remoto, que **falla cerrado**: identidad nueva y hay que volver a emparejar;
- **y, desde antes de este experimento, las API keys**.

Posible mitigación: forzar la escritura de `Local State` apenas se cifra algo por primera vez. Hay que investigarlo aparte.

> **Investigado (2026-11-11, `E1.7` de la ruta de evolución, contrato E1 §3.8):** la clave se crea **al arrancar** y Chromium la escribe sola en `Local State` a los ~10 s; pasada esa ventana del primer arranque, un cierre abrupto no pierde nada (por eso el E2E, que mataba un perfil recién creado, lo encontró). Forzar la escritura de la sesión no sirve; un reinicio ordenado sí, pero no hace falta. Mitigación decidida: guardia del primer cifrado + detectar sin destruir y avisar (incremento `E1.8`, pendiente de aprobación). Para el acceso remoto, el código ya falla cerrado (aparta el archivo como `.ilegible`); `E1.8` agrega el aviso de volver a emparejar.

## ABIERTO — Hueco de historial: los mensajes los guarda la interfaz, no el motor

Encontrado al diseñar F0 (`CONTRACT.md` §2.4). La Parte 1 lo cubre con la copia del `eventLog` y el anillo. Cerrarlo de raíz (guardar en el proceso principal) es un cambio del flujo central de sesiones, a decidir aparte.

## Fases posteriores (fuera de F0)

- **F1 — control:** mandar, cancelar y responder; aprobaciones blandas desde el teléfono; subir adjuntos (`attachments:fromDataUrl`); clave no extraíble obligatoria. **Cancelar y la clave no extraíble: hechos en E5.2** (ruta de evolución, 2026-11-22). **Mandar y responder: hechos en E5.3** (2026-11-23; responder = mandar un mensaje al mismo chat). **Aprobaciones blandas: hechas en E5.5** (2026-11-23). **Iniciar procedimientos: hecho en E5.6** (2026-11-23). **Pánico remoto: hecho en E5.7** (2026-11-23, decisión 12): detener todo y desarmar el control de escritorio y el navegador. Subir adjuntos sigue pendiente.
- **Mejoras:**
  - ~~vencimiento automático de dispositivos por inactividad (30 días, §4.3)~~ hecho en E5.2;
  - redescubrir la IP de la PC cuando cambia (hoy hay que volver a escanear el QR);
  - seguir en vivo más de los 50 chats más recientes (límite actual del stream en la app);
  - notificaciones con la app cerrada del todo (hoy las da el servicio en primer plano mientras está conectada);
  - build de release firmado de la app;
  - transporte fuera de casa (Tailscale sin `serve`, o WireGuard directo).
