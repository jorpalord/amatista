// Banco de pruebas, L6 (docs/_experiments/banco-de-pruebas/L6.md): la pantalla del laboratorio.
//
// - La muestra se agrega con un dialogo de main (aca no se pasan rutas). Analizar es el ciclo estatico; "Ejecutar en
//   la VM" y "Abrir la VM" piden la aprobacion dura en main (dialogo nativo), no aca.
// - TODO lo que viene de la muestra (nombres, cadenas, rutas, URLs, claves) es DATO NO CONFIABLE: se muestra como
//   texto, nunca como HTML ni como enlace.
import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement, type ReactNode } from 'react'
import type { LabCycleResult, LabReport, LabReportRecord, LabReportSummary, LabSample, LabStatus } from '../../shared/lab'
import type { AppSettings } from '../../shared/types'
import { qEligibleModels, type QModelOption } from './QAssistant'

const api = (): Window['universalAgent'] => window.universalAgent

function bytes(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / 1024 / 1024).toFixed(1)} MB`
}

function when(iso: string): string {
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString()
}

function Section({ title, children, empty }: { title: string; children?: ReactNode; empty?: boolean }): ReactElement {
  return (
    <section className="lab-section">
      <h4>{title}</h4>
      {empty ? <p className="lab-muted">Sin datos.</p> : children}
    </section>
  )
}

function List({ items, max = 30 }: { items: string[]; max?: number }): ReactElement {
  const [all, setAll] = useState(false)
  const shown = all ? items : items.slice(0, max)
  return (
    <>
      <ul className="lab-list">{shown.map((item, i) => <li key={i}><code>{item}</code></li>)}</ul>
      {items.length > max && !all && <button className="lab-link" onClick={() => setAll(true)}>Ver los {items.length}</button>}
    </>
  )
}

const PNG_DATA_URL = /^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/

export function ReportView({ record, screenshots: given }: { record: LabReportRecord; screenshots: string[] }): ReactElement {
  // Las capturas ya vienen validadas de main (PNG, <= 2 MB); igual aca solo se acepta una data URL PNG.
  const screenshots = given.filter(src => PNG_DATA_URL.test(src))
  const r: LabReport = record.report
  const s = r.estatico
  const d = r.dinamico
  return (
    <div className="lab-report">
      <Section title="Muestra">
        <dl className="lab-dl">
          <dt>Nombre</dt><dd>{r.muestra.nombre}</dd>
          <dt>SHA-256</dt><dd><code>{r.muestra.sha256}</code></dd>
          <dt>Tamano</dt><dd>{bytes(r.muestra.tamano)}</dd>
          <dt>Llego entera</dt><dd>{r.muestra.verificada ? 'si (SHA-256 verificado en la VM)' : 'NO'}</dd>
          <dt>Analizada</dt><dd>{when(record.fecha)} · {Math.round(record.durationMs / 1000)} s · {r.entorno.windows}</dd>
        </dl>
      </Section>
      {s && (
        <>
          <Section title="Tipo (Detect It Easy)" empty={!s.tipo}>
            {s.tipo && <><p><strong>{s.tipo.formato}</strong></p><List items={s.tipo.detecciones} /></>}
          </Section>
          <Section title="Firma (Sigcheck)" empty={!s.firma}>
            {s.firma && (
              <dl className="lab-dl">
                <dt>Estado</dt><dd>{s.firma.estado}</dd>
                <dt>Editor</dt><dd>{s.firma.editor}</dd>
                <dt>Empresa</dt><dd>{s.firma.empresa}</dd>
                <dt>Producto</dt><dd>{s.firma.producto} {s.firma.version}</dd>
                <dt>Descripcion</dt><dd>{s.firma.descripcion}</dd>
              </dl>
            )}
          </Section>
          <Section title="Ejecutable (PE)" empty={!s.pe}>
            {s.pe && (
              <>
                <p>{s.pe.maquina} · {s.pe.subsistema} · {s.pe.dll ? 'DLL' : 'EXE'}{s.pe.dotnet ? ' · .NET' : ''}{s.pe.compilado ? ` · compilado ${when(s.pe.compilado)}` : ''}</p>
                <table className="lab-table">
                  <thead><tr><th>Seccion</th><th>Virtual</th><th>En disco</th><th>Entropia</th><th>Ejecutable</th></tr></thead>
                  <tbody>{s.pe.secciones.map((sec, i) => (
                    <tr key={i} className={sec.entropia > 7.2 ? 'lab-high' : undefined}><td><code>{sec.nombre}</code></td><td>{bytes(sec.tamanoVirtual)}</td><td>{bytes(sec.tamanoCrudo)}</td><td>{sec.entropia.toFixed(2)}</td><td>{sec.ejecutable ? 'si' : ''}</td></tr>
                  ))}</tbody>
                </table>
                <details><summary>Importaciones ({s.pe.importaciones.length} DLL)</summary>
                  <ul className="lab-list">{s.pe.importaciones.map((imp, i) => <li key={i}><code>{imp.dll}</code>: {imp.funciones.join(', ')}</li>)}</ul>
                </details>
              </>
            )}
          </Section>
          <Section title="Capacidades (capa)" empty={!s.capacidades || s.capacidades.length === 0}>
            <ul className="lab-list">{(s.capacidades ?? []).map((c, i) => <li key={i}>{c.nombre} <span className="lab-muted">{c.espacio}</span>{c.attack.length > 0 && <span className="lab-tag">{c.attack.join(' · ')}</span>}</li>)}</ul>
          </Section>
          <Section title="Cadenas (FLOSS)" empty={!s.cadenas}>
            {s.cadenas && (
              <>
                <p>{s.cadenas.total} cadenas. Destacadas:</p>
                <ul className="lab-list">{s.cadenas.destacadas.map((x, i) => <li key={i}><span className="lab-tag">{x.tipo}</span> <code>{x.texto}</code></li>)}</ul>
                {s.cadenas.decodificadas.length > 0 && <><p>Decodificadas:</p><List items={s.cadenas.decodificadas} /></>}
              </>
            )}
          </Section>
          {s.contenido && <Section title={`Contenido (${s.contenido.length})`}><List items={s.contenido.map(c => `${c.ruta}  (${bytes(c.tamano)})`)} /></Section>}
        </>
      )}
      {d && (
        <>
          <Section title="Ejecucion">
            <p>{d.ejecutado ? `Se ejecuto ${d.segundos} s como ${d.comoUsuario === 'estandar' ? 'usuario estandar' : 'administrador'}; ${d.terminoSolo ? 'termino sola' : 'se corto al tope'}.` : 'No se pudo ejecutar.'}{d.error ? ` ${d.error}` : ''}</p>
            {d.procmon && <p className="lab-muted">Process Monitor: {d.procmon.total} operaciones ({d.procmon.archivo} de archivos, {d.procmon.registro} de registro, {d.procmon.red} de red, {d.procmon.proceso} de procesos).</p>}
          </Section>
          <Section title={`Procesos (${d.procesos.length})`} empty={d.procesos.length === 0}><List items={d.procesos.map(p => `${p.imagen}   <- ${p.padre}   ${p.lineaComando}`)} /></Section>
          <Section title="Persistencia (antes y despues)" empty={d.persistencia.length === 0}>
            <ul className="lab-list">{d.persistencia.map((p, i) => <li key={i} className="lab-high"><span className="lab-tag">{p.tipo}</span> <code>{p.detalle}</code></li>)}</ul>
          </Section>
          <Section title={`Archivos creados (${d.archivos.creados.length}) y borrados (${d.archivos.borrados.length})`} empty={d.archivos.creados.length + d.archivos.borrados.length === 0}>
            <List items={[...d.archivos.creados.map(f => `+ ${f}`), ...d.archivos.borrados.map(f => `- ${f}`)]} />
          </Section>
          <Section title={`Registro (${d.registro.length})`} empty={d.registro.length === 0}><List items={d.registro.map(x => `${x.clave}  ${x.detalle}`)} /></Section>
          {d.simulada && (
            <Section title="Red simulada (FakeNet-NG)">
              {!d.simulada.ok && <p className="lab-high">FakeNet no pudo registrar los intentos: {d.simulada.error ?? ''}</p>}
              <List items={[
                ...d.simulada.dns.map(q => `DNS ${q}`),
                ...d.simulada.http.map(h => `${h.proceso ?? 'sin proceso'} -> ${h.metodo} ${h.host || '?'}${h.ruta} (puerto ${h.puerto})`),
                ...d.simulada.conexiones.map(c => `${c.proceso} -> ${c.destino}`)
              ]} />
            </Section>
          )}
          <Section title="Red y DNS" empty={d.red.length + d.dns.length === 0}>
            <List items={[...d.dns.map(q => `DNS ${q}`), ...d.red.map(x => `${x.protocolo} ${x.destino}:${x.puerto}`)]} />
          </Section>
        </>
      )}
      {record.red && (
        <Section title="Red simulada (lo que vio la PC en la placa de la VM)">
          <p className={record.red.fuera > 0 || record.red.ilegible ? 'lab-high' : undefined}>
            {record.red.ilegible
              ? 'La captura no se pudo leer entera: no prueba que nada haya salido.'
              : record.red.fuera === 0
                ? `Nada salio de la red simulada: ${record.red.total} paquetes (${record.red.arp} ARP, ${record.red.interna} internos, ${record.red.difusion} de difusion o multicast).`
                : `ATENCION: ${record.red.fuera} paquetes con destino de afuera de la red simulada (no tenian ruta: la red interna no tiene salida).`}
          </p>
          {record.red.destinosFuera.length > 0 && <List items={record.red.destinosFuera} />}
        </Section>
      )}
      {screenshots.length > 0 && (
        <Section title={`Capturas (${screenshots.length})`}>
          <div className="lab-shots">{screenshots.map((src, i) => <img key={i} src={src} alt={`Pantalla de la VM, captura ${i + 1}`} />)}</div>
        </Section>
      )}
      <Section title="Herramientas y notas">
        <List items={[...(s?.herramientas ?? []), ...(d?.herramientas ?? [])].map(t => `${t.nombre} ${t.version}: ${t.ok ? 'ok' : `NO (${t.error ?? ''})`} ${Math.round(t.ms / 1000)} s`)} />
        <List items={r.notas} />
      </Section>
    </div>
  )
}

/** L6: diferencias entre dos informes (lo que aparece solo en uno de los dos). */
export function compareReports(a: LabReport, b: LabReport): Array<{ seccion: string; soloA: string[]; soloB: string[] }> {
  const pick = (r: LabReport): Record<string, string[]> => ({
    Capacidades: (r.estatico?.capacidades ?? []).map(c => c.nombre),
    'Cadenas destacadas': (r.estatico?.cadenas?.destacadas ?? []).map(x => `${x.tipo} ${x.texto}`),
    Importaciones: (r.estatico?.pe?.importaciones ?? []).map(i => i.dll.toLowerCase()),
    Procesos: (r.dinamico?.procesos ?? []).map(p => p.imagen.toLowerCase()),
    Persistencia: (r.dinamico?.persistencia ?? []).map(p => `${p.tipo} ${p.detalle}`),
    DNS: r.dinamico?.dns ?? []
  })
  const pa = pick(a)
  const pb = pick(b)
  return Object.keys(pa).map(seccion => {
    const setA = new Set(pa[seccion])
    const setB = new Set(pb[seccion])
    return { seccion, soloA: [...setA].filter(x => !setB.has(x)), soloB: [...setB].filter(x => !setA.has(x)) }
  }).filter(row => row.soloA.length + row.soloB.length > 0)
}

/** L5: el modelo del analista (los mismos que puede usar Q: runtimes que Amatista controla herramienta por herramienta). */
export function findLabModel(settings: AppSettings): QModelOption | undefined {
  return qEligibleModels(settings.providers).find(option => option.provider.id === settings.labProviderId && option.model.id === settings.labModelId)
}

export function LabModelPicker({ settings, mutateSettings }: {
  settings: AppSettings
  mutateSettings: (updater: (current: AppSettings) => AppSettings, save?: boolean) => void
}): ReactElement {
  const options = useMemo(() => qEligibleModels(settings.providers), [settings.providers])
  const value = settings.labProviderId && settings.labModelId ? `${settings.labProviderId}::${settings.labModelId}` : ''
  if (options.length === 0) {
    return <p className="lab-muted">No hay ningún modelo que el analista pueda usar: necesita una conexión por API o Claude Code (suscripción), con herramientas.</p>
  }
  return (
    <label className="lab-model">
      Modelo del analista
      <select value={value} onChange={event => {
        const [providerId, modelId] = event.target.value.split('::')
        mutateSettings(current => ({ ...current, labProviderId: providerId || undefined, labModelId: modelId || undefined }), true)
      }}>
        <option value="">Elegir…</option>
        {options.map(option => (
          <option key={`${option.provider.id}::${option.model.id}`} value={`${option.provider.id}::${option.model.id}`}>
            {option.provider.name} · {option.model.displayName || option.model.model}
          </option>
        ))}
      </select>
    </label>
  )
}

export function LabDrawer({ onClose, analyst }: {
  onClose: () => void
  /** L5: el chat del analista (lo arma App con su ChatPanel); se muestra en la pestaña "Analista". */
  analyst?: ReactNode
}): ReactElement {
  const [tab, setTab] = useState<'muestras' | 'analista'>('muestras')
  const [status, setStatus] = useState<LabStatus | null>(null)
  const [samples, setSamples] = useState<LabSample[]>([])
  const [reports, setReports] = useState<LabReportSummary[]>([])
  const [selected, setSelected] = useState<LabSample | null>(null)
  const [record, setRecord] = useState<LabReportRecord | null>(null)
  const [shots, setShots] = useState<string[]>([])
  const [compareWith, setCompareWith] = useState<LabReportRecord | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [seconds, setSeconds] = useState(60)
  // L4: ejecutar con la red simulada (FakeNet, sin salida). La aprobacion dura la pide main.
  const [simulatedNet, setSimulatedNet] = useState(false)
  const root = useRef<HTMLElement>(null)

  const refresh = useCallback(async () => {
    const [st, list] = await Promise.all([api().labStatus(), api().labSamples()])
    setStatus(st)
    setSamples(list)
  }, [])

  useEffect(() => {
    void refresh()
    root.current?.focus()
  }, [refresh])

  useEffect(() => {
    if (!selected) { setReports([]); return }
    void api().labReports(selected.sha256).then(setReports)
  }, [selected])

  const openReport = async (id: string): Promise<void> => {
    const rec = await api().labReport(id)
    setRecord(rec)
    setCompareWith(null)
    setShots(rec ? (await Promise.all(rec.capturas.map(name => api().labScreenshot(name)))).filter((x): x is string => Boolean(x)) : [])
  }

  const afterRun = async (result: LabCycleResult): Promise<void> => {
    setNotice(result.status === 'ok'
      ? `Listo en ${Math.round(result.durationMs / 1000)} s. ${result.restored ? 'La VM volvio a su estado limpio.' : 'ATENCION: la VM no pudo volver a su estado limpio.'}`
      : `${result.status}: ${result.error ?? ''}${result.restored ? '' : ' (la VM no volvio a su estado limpio)'}`)
    await refresh()
    if (selected) {
      const list = await api().labReports(selected.sha256)
      setReports(list)
      if (result.status === 'ok' && list[0]) await openReport(list[0].id)
    }
  }

  const run = async (execute: boolean): Promise<void> => {
    if (!selected) return
    setBusy(execute ? `Ejecutando ${selected.name} en la VM (unos minutos)...` : `Analizando ${selected.name} (unos minutos)...`)
    setNotice(null)
    try {
      await afterRun(await api().labRun(selected.sha256, execute ? { ejecutar: true, segundos: seconds, redSimulada: simulatedNet } : undefined))
    } catch (error) {
      setNotice(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(null)
    }
  }

  const importSample = async (): Promise<void> => {
    const result = await api().labImportSample()
    if (result.ok) {
      setNotice(`Agregada a la cuarentena (cifrada): ${result.sample.name}`)
      await refresh()
      setSelected(result.sample)
    } else if (!result.cancelled) setNotice(`No se pudo agregar: ${result.error ?? ''}`)
  }

  const manual = async (): Promise<void> => {
    if (!selected) return
    const result = await api().labManual(selected.sha256)
    if (result.ok) setNotice('La VM se abrio con la muestra en C:\\lab\\in\\muestra. Al apagarla vuelve sola a su estado limpio.')
    else if (!result.cancelled) setNotice(`No se pudo abrir: ${result.error ?? ''}`)
    await refresh()
  }

  const diff = useMemo(() => (record && compareWith ? compareReports(record.report, compareWith.report) : null), [record, compareWith])
  const ready = Boolean(status?.vboxInstalled && status.vmExists && status.cleanSnapshot)

  return (
    <aside
      className="lab-drawer"
      role="dialog"
      aria-label="Laboratorio: banco de pruebas en una VM descartable"
      aria-modal="false"
      tabIndex={-1}
      ref={root}
      onKeyDown={event => { if (event.key === 'Escape' && !event.defaultPrevented) { event.preventDefault(); onClose() } }}
    >
      <header className="lab-header">
        <strong>Laboratorio</strong>
        <span className={`lab-state ${ready ? 'ok' : 'bad'}`}>
          {!status ? 'Consultando...' : !status.vboxInstalled ? 'VirtualBox no esta instalado' : !status.vmExists ? 'No hay VM (scripts\\lab\\crear-vm.ps1)' : `VM ${status.vmState}${status.cleanSnapshot ? ', snapshot limpio' : ', SIN snapshot limpio'}${status.busy ? ' · ocupada' : ''}`}
        </span>
        <div className="lab-tabs" role="tablist" aria-label="Secciones del laboratorio">
          <button role="tab" aria-selected={tab === 'muestras'} className={tab === 'muestras' ? 'active' : undefined} onClick={() => setTab('muestras')}>Muestras</button>
          <button role="tab" aria-selected={tab === 'analista'} className={tab === 'analista' ? 'active' : undefined} onClick={() => setTab('analista')}>Analista</button>
        </div>
        <button className="lab-close" aria-label="Cerrar el laboratorio" onClick={onClose}>×</button>
      </header>
      {tab === 'analista' ? <div className="lab-analyst" role="tabpanel" aria-label="Analista del laboratorio">{analyst}</div> : (
      <div className="lab-body" role="tabpanel" aria-label="Muestras">
        <nav className="lab-samples" aria-label="Muestras en cuarentena">
          <button className="lab-add" disabled={Boolean(busy)} onClick={() => void importSample()}>Agregar muestra...</button>
          <p className="lab-muted">Se guardan cifradas; en esta PC no se abren ni se ejecutan.</p>
          <ul>{samples.map(sample => (
            <li key={sample.sha256}>
              <button className={selected?.sha256 === sample.sha256 ? 'active' : undefined} onClick={() => { setSelected(sample); setRecord(null) }}>
                <span>{sample.name}</span><span className="lab-muted">{bytes(sample.size)} · {sample.sha256.slice(0, 12)}</span>
              </button>
            </li>
          ))}</ul>
        </nav>
        <main className="lab-main">
          {busy && <p className="lab-busy" role="status">{busy}</p>}
          {notice && <p className="lab-notice" role="status">{notice}</p>}
          {!selected ? <p className="lab-muted">Elegi o agrega una muestra.</p> : (
            <>
              <div className="lab-actions">
                <button disabled={!ready || Boolean(busy)} onClick={() => void run(false)}>Analizar (sin ejecutar)</button>
                <label>Segundos <input type="number" min={5} max={600} value={seconds} onChange={event => setSeconds(Math.max(5, Math.min(600, Number(event.target.value) || 60)))} /></label>
                <label title="Red interna sin salida: FakeNet-NG contesta DNS, HTTP y HTTPS con respuestas falsas"><input type="checkbox" checked={simulatedNet} onChange={event => setSimulatedNet(event.target.checked)} /> Red simulada</label>
                <button className="lab-danger" disabled={!ready || Boolean(busy)} onClick={() => void run(true)}>Ejecutar en la VM...</button>
                <button disabled={!ready || Boolean(busy)} onClick={() => void manual()}>Abrir la VM...</button>
                <button disabled={Boolean(busy)} onClick={() => { void api().labRemoveSample(selected.sha256).then(refresh); setSelected(null); setRecord(null) }}>Quitar</button>
              </div>
              <div className="lab-reports">
                <span>Informes:</span>
                {reports.length === 0 && <span className="lab-muted">ninguno todavia</span>}
                {reports.map(rep => (
                  <span key={rep.id} className="lab-report-pick">
                    <button className={record && rep.id.startsWith(record.sha256) && record.fecha === rep.fecha ? 'active' : undefined} onClick={() => void openReport(rep.id)}>{when(rep.fecha)}{rep.ejecutado ? ' · ejecutada' : ''}</button>
                    {record && record.fecha !== rep.fecha && <button className="lab-link" onClick={() => void api().labReport(rep.id).then(setCompareWith)}>comparar</button>}
                  </span>
                ))}
              </div>
              {diff && compareWith && (
                <Section title={`Diferencias con el informe del ${when(compareWith.fecha)}`} empty={diff.length === 0}>
                  {diff.map(row => <div key={row.seccion}><strong>{row.seccion}</strong><List items={[...row.soloA.map(x => `solo en este: ${x}`), ...row.soloB.map(x => `solo en el otro: ${x}`)]} /></div>)}
                </Section>
              )}
              {record && <ReportView record={record} screenshots={shots} />}
            </>
          )}
        </main>
      </div>
      )}
    </aside>
  )
}
