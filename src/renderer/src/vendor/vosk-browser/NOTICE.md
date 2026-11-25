# vosk-browser 0.0.8 (parcheado)

- **Qué es:** Vosk (reconocimiento de voz de Kaldi) compilado a WebAssembly para el navegador. Amatista lo usa para el detector local de "oye Q" (VZ5, `src/renderer/src/WakeWord.tsx`).
- **Origen:** paquete npm `vosk-browser@0.0.8` (`https://registry.npmjs.org/vosk-browser/-/vosk-browser-0.0.8.tgz`, integridad `sha512-df9MuChirUGKxP/+4k8tBV6hJOic8IRdJXv64+ET0Ue5CddOzLZINiHOWCka765gBzHJWNtQKgaYakS0FXZIJA==`), repositorio https://github.com/ccoreilly/vosk-browser. Incluye Vosk (https://github.com/alphacep/vosk-api) y Kaldi.
- **Licencia:** Apache License 2.0 (https://www.apache.org/licenses/LICENSE-2.0), la del paquete y la de Vosk.
- **Por qué está copiado acá y no en `package.json`:** el `node_modules` de la rama cúbica es el mismo que el de master (un enlace). Instalar un paquete desde la rama reconciliaría ese árbol con el lockfile de la rama y podría cambiarle paquetes a master.

## El parche

`dist/vosk.js` original: SHA-256 `29504515526e974f4cb053cf08811c4de5fb2a74007c0a5a957db50eaa8d5d0c`.
`vosk.js` de esta carpeta (parcheado): SHA-256 `8c41bc621c8006295c6de91305cc4dd979fd7fb3180bc683734cb1a142c07200`. Tiene finales de linea mezclados (los del original): en git va como `-text` (`.gitattributes`) para que un checkout lo deje byte a byte y de el mismo SHA-256.

El worker de vosk-browser (embebido en base64 dentro de `vosk.js`) guarda el modelo extraído en IndexedDB (IDBFS, en `/vosk`). Desde una página `file://` (la app empaquetada) ese worker no tiene IndexedDB y la carga falla ("Failed to sync file system"). Amatista ya guarda el modelo en disco (`D:\AMATISTA\data\voice\vosk`), así que esa caché no hace falta. El parche saca el montaje de IDBFS y las dos sincronizaciones: el modelo se extrae en memoria (MEMFS) en cada carga (~1,3 s con el modelo chico en español).

Para rehacerlo desde el paquete original:

```
python -I scripts/patch-vosk-browser.py <ruta al dist/vosk.js original> src/renderer/src/vendor/vosk-browser/vosk.js
```

El script verifica el SHA-256 del original y que cada reemplazo aparezca exactamente una vez.
