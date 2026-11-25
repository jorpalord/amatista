"""VZ5: parche de vosk-browser 0.0.8 (dist/vosk.js) para Amatista.

El worker de vosk-browser guarda el modelo extraido en IndexedDB (IDBFS, "/vosk"). Desde una pagina file:// (la app
empaquetada) el worker no tiene IndexedDB y la carga falla ("Failed to sync file system"). Amatista ya guarda el modelo
en disco (D:\\AMATISTA\\data\\voice\\vosk), asi que esa cache no hace falta: el parche saca el montaje de IDBFS y las dos
sincronizaciones, y el modelo se extrae en memoria (MEMFS) en cada carga.

Uso: python -I patch_vosk.py <vosk.js original> <vosk.js parcheado>
Verifica el SHA-256 del original (el del paquete npm vosk-browser 0.0.8) y que cada reemplazo aparezca UNA vez.
"""
import base64
import hashlib
import re
import sys

ORIGINAL_SHA256 = '29504515526e974f4cb053cf08811c4de5fb2a74007c0a5a957db50eaa8d5d0c'  # dist/vosk.js de vosk-browser 0.0.8

src_path, out_path = sys.argv[1], sys.argv[2]
raw = open(src_path, 'rb').read()
digest = hashlib.sha256(raw).hexdigest()
print('sha256 original', digest)
if ORIGINAL_SHA256 and digest != ORIGINAL_SHA256:
    raise SystemExit('No es el vosk.js de vosk-browser 0.0.8: no se parchea')
text = raw.decode('utf-8')

m = re.search(r"createBase64WorkerFactory\('([A-Za-z0-9+/=]+)'", text)
assert m, 'no se encontro el worker embebido'
worker = base64.b64decode(m.group(1)).decode('utf-8')

REPLACEMENTS = [
    (r"this\.Vosk\.FS\.mount\(this\.Vosk\.IDBFS, \{\}, storagePath\);\s*return this\.Vosk\.syncFilesystem\(true\);",
     "/* Amatista: sin IDBFS (el modelo vive en disco en la PC; se extrae en memoria). */ return Promise.resolve();"),
    (r"this\.logger\.verbose\(`Syncing filesystem`\);\s*return this\.Vosk\.syncFilesystem\(false\);",
     "/* Amatista: sin sincronizar (MEMFS). */ return Promise.resolve();"),
]
for pattern, replacement in REPLACEMENTS:
    worker, count = re.subn(pattern, lambda _m: replacement, worker)
    assert count == 1, (pattern[:60], count)

encoded = base64.b64encode(worker.encode('utf-8')).decode('ascii')
patched = text[:m.start(1)] + encoded + text[m.end(1):]
patched = ('/* vosk-browser 0.0.8 (Apache-2.0, https://github.com/ccoreilly/vosk-browser), parcheado por Amatista (VZ5): '
           'sin IDBFS, el modelo se extrae en memoria. Ver PATCH.md. */\n') + patched
open(out_path, 'w', encoding='utf-8', newline='\n').write(patched)
print('sha256 parcheado', hashlib.sha256(patched.encode('utf-8')).hexdigest())
