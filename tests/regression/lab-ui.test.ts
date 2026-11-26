// Banco de pruebas, L6 (docs/_experiments/banco-de-pruebas/L6.md): la pantalla del laboratorio.
//  - Todo lo que viene de la muestra se muestra como TEXTO: un informe con HTML, URLs y javascript: en sus cadenas,
//    rutas, claves y nombres no produce ni un enlace, ni un elemento inyectado, ni un atributo de evento.
//  - Comparar dos informes muestra solo lo que aparece en uno y no en el otro.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { compareReports, findLabModel, LabDrawer, ReportView } from '../../src/renderer/src/Laboratory'
import type { AppSettings, ModelProfile, ProviderProfile } from '../../src/shared/types'
import { validateLabReport, type LabReport, type LabReportRecord } from '../../src/shared/lab'

const SHA = 'a'.repeat(64)
const EVIL = '<img src=x onerror=alert(1)><a href="javascript:alert(2)">clic</a><script>alert(3)</script>'

function report(extra: { dns?: string[]; capacidad?: string; proceso?: string } = {}): LabReport {
  const raw = {
    version: 1,
    muestra: { nombre: `${EVIL}.exe`, sha256: SHA, tamano: 1234, verificada: true },
    entorno: { windows: `Windows ${EVIL}`, inicio: '2026-11-25T10:00:00Z', fin: '2026-11-25T10:01:00Z' },
    notas: [`nota ${EVIL}`],
    estatico: {
      herramientas: [{ nombre: 'capa', version: '10.0.0', ok: true, error: null, ms: 1000 }],
      tipo: { formato: `PE64 ${EVIL}`, detecciones: [`Compiler: ${EVIL}`] },
      firma: { estado: 'Unsigned', editor: EVIL, empresa: EVIL, producto: EVIL, version: '1.0', descripcion: EVIL },
      pe: {
        maquina: 'AMD64', subsistema: 'GUI', dll: false, dotnet: false, compilado: '2024-01-01T00:00:00Z',
        secciones: [{ nombre: `.t${EVIL}`, tamanoVirtual: 4096, tamanoCrudo: 4096, entropia: 7.9, ejecutable: true }],
        importaciones: [{ dll: `${EVIL}.dll`, funciones: [EVIL] }]
      },
      capacidades: [{ nombre: extra.capacidad ?? `create ${EVIL}`, espacio: EVIL, attack: [EVIL] }],
      cadenas: { total: 3, destacadas: [{ tipo: 'url', texto: 'https://malo.example/x' }, { tipo: 'ruta', texto: `C:\\${EVIL}` }], decodificadas: [EVIL] },
      contenido: [{ ruta: `dir/${EVIL}`, tamano: 10 }]
    },
    dinamico: {
      ejecutado: true, comoUsuario: 'estandar', segundos: 30, terminoSolo: true, error: null,
      herramientas: [{ nombre: 'sysmon', version: '15.22', ok: true, error: null, ms: 10 }],
      procesos: [{ imagen: extra.proceso ?? `C:\\${EVIL}.exe`, lineaComando: EVIL, padre: EVIL }],
      archivos: { creados: [`C:\\${EVIL}`], borrados: [EVIL] },
      registro: [{ clave: `HKCU\\${EVIL}`, detalle: EVIL }],
      red: [{ destino: 'https://malo.example', puerto: 443, protocolo: 'tcp' }],
      dns: extra.dns ?? [`${EVIL}.example`],
      persistencia: [{ tipo: 'run', detalle: EVIL }],
      procmon: { total: 5, archivo: 1, registro: 2, red: 1, proceso: 1 }
    }
  }
  const valid = validateLabReport(raw, SHA)
  assert.ok(valid.ok, `el informe de prueba tiene que pasar la lista blanca (si no, el test no prueba nada): ${valid.ok ? '' : valid.error}`)
  return valid.report
}

function record(r: LabReport, fecha = '2026-11-25T10:00:00.000Z'): LabReportRecord {
  return { version: 1, sha256: SHA, fecha, durationMs: 60000, ejecutado: true, capturas: [], report: r }
}

test('L6: el informe se muestra como texto -- nada de la muestra se vuelve enlace, HTML ni evento', () => {
  const html = renderToStaticMarkup(createElement(ReportView, { record: record(report()), screenshots: [] }))
  assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'), 'el HTML de la muestra tiene que aparecer escapado')
  assert.ok(html.includes('https://malo.example/x'), 'la URL aparece como texto')
  assert.doesNotMatch(html, /<a[\s>]/i, 'ningun enlace')
  assert.doesNotMatch(html, /<script/i, 'ningun script')
  assert.doesNotMatch(html, /<img(?![^>]*alt="Pantalla de la VM)/i, 'ninguna imagen salvo las capturas')
  // El texto de la muestra va escapado (&lt;...); las etiquetas reales son las de la pantalla.
  const tags = html.match(/<[^>]*>/g) ?? []
  assert.ok(tags.length > 50)
  for (const tag of tags) {
    assert.doesNotMatch(tag, /\son[a-z]+=/i, `atributo de evento en ${tag}`)
    assert.doesNotMatch(tag, /\s(href|src|action|formaction)=(?!"data:image\/png)/i, `atributo con URL en ${tag}`)
  }
  for (const section of ['Firma (Sigcheck)', 'Capacidades (capa)', 'Persistencia (antes y despues)', 'Red y DNS', 'Procesos (1)']) {
    assert.ok(html.includes(section), `falta la seccion ${section}`)
  }
})

test('L6: las capturas solo se muestran si son PNG en data URL', () => {
  const png = 'data:image/png;base64,iVBORw0KGgo='
  const html = renderToStaticMarkup(createElement(ReportView, { record: record(report()), screenshots: [png, 'https://malo.example/x.png', 'data:image/svg+xml;base64,PHN2Zz4=', 'javascript:alert(1)'] }))
  assert.equal((html.match(/<img /g) ?? []).length, 1)
  assert.ok(html.includes(`src="${png}"`))
})

test('L6: comparar dos informes muestra solo las diferencias', () => {
  const a = report({ dns: ['uno.example', 'comun.example'], capacidad: 'cifra archivos', proceso: 'C:\\x\\a.exe' })
  const b = report({ dns: ['dos.example', 'comun.example'], capacidad: 'cifra archivos', proceso: 'C:\\x\\b.exe' })
  const diff = compareReports(a, b)
  const dns = diff.find(row => row.seccion === 'DNS')
  assert.deepEqual(dns, { seccion: 'DNS', soloA: ['uno.example'], soloB: ['dos.example'] })
  assert.ok(diff.some(row => row.seccion === 'Procesos'))
  assert.ok(!diff.some(row => row.seccion === 'Capacidades'), 'lo que esta en los dos no es diferencia')
  assert.deepEqual(compareReports(a, a), [])
})

test('L5: el laboratorio abre en Muestras; el analista no se monta hasta su pestaña; pestañas accesibles', () => {
  const html = renderToStaticMarkup(createElement(LabDrawer, { onClose: () => undefined, analyst: createElement('div', { id: 'chat-del-analista' }) }))
  assert.match(html, /role="tablist"/)
  assert.match(html, /<button role="tab" aria-selected="true" class="active">Muestras<\/button>/)
  assert.match(html, /<button role="tab" aria-selected="false">Analista<\/button>/)
  assert.ok(!html.includes('chat-del-analista'), 'el chat del analista no se monta (ni conecta) hasta abrir su pestaña')
})

test('L5: el modelo del analista sale de su propia configuracion y solo de runtimes que Amatista controla', () => {
  const model = (id: string, runtime: string): ModelProfile => ({ id, providerId: 'p', displayName: id, model: id, runtime, enabled: true, capabilities: { tools: true, reasoning: false, vision: false, web: false } }) as ModelProfile
  const provider = { id: 'p', name: 'P', enabled: true, models: [model('api', 'openai-chat'), model('codex', 'codex-api')] } as unknown as ProviderProfile
  const base = { providers: [provider], qProviderId: 'p', qModelId: 'api' } as unknown as AppSettings
  assert.equal(findLabModel(base), undefined, 'el modelo de Q no es el del analista')
  assert.equal(findLabModel({ ...base, labProviderId: 'p', labModelId: 'api' })?.model.id, 'api')
  assert.equal(findLabModel({ ...base, labProviderId: 'p', labModelId: 'codex' }), undefined, 'Codex no')
})
