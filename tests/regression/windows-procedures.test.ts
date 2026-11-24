// E5.6 (docs/_arch/evolucion/CONTRACT_E5_ASISTENTE_REMOTO.md §3.5, §4): procedimientos de Windows verificables.
// Pruebas del contrato: un procedimiento cuyo `verify` falla queda sin completar; un cambio de ventana entre la
// aprobacion y la accion provoca una nueva resolucion y, si no coincide, no se actua.
// Corren las herramientas REALES (toolRegistry.execute) con un contexto armado a mano; el helper de UI Automation es
// uno FALSO con el mismo protocolo (tests/regression/_support/fake-flaui-helper.cjs) sobre ventanas simuladas que la
// prueba cambia mientras el dialogo de aprobacion esta abierto. tasklist es el real (solo lectura).
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { safeStorage } from 'electron'
import { ensureChatSession } from '../../src/main/chat-store'
import { toolRegistry } from '../../src/main/runtime-state'
import type { ExecuteContext, ToolExecutionResult } from '../../src/main/tool-registry'
import { getAppDataRoot } from '../../src/main/app-paths'
import { flaUiClient } from '../../src/main/flaui-client'
import {
  listComposedToolDefinitions, loadStoredRecipe, recipesDir, resetRecipeSigningKeyCacheForTests, UNREADABLE_KEY_MESSAGE
} from '../../src/main/composed-tools'
import { beginRun, endRun, listRunEvents } from '../../src/main/run-store'
import type { EngineIdentity } from '../../src/shared/types'

const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'amatista-procedures-'))
const stateFile = path.join(os.tmpdir(), `amatista-fake-flaui-${process.pid}.json`)
process.env.AMATISTA_FLAUI_HELPER = path.join(process.cwd(), 'tests', 'regression', '_support', 'fake-flaui-helper.cjs')
process.env.FAKE_FLAUI_STATE = stateFile
const CHAT = 'chat-procedimientos'
const configDir = (): string => path.join(getAppDataRoot(), 'config')

interface FakeElement { automationId?: string; name: string; controlType: string; value?: string; onClick?: { automationId: string; value: string } }
interface FakeWindow { handle: number; title: string; pid: number; processName: string; elements: FakeElement[] }
interface FakeState {
  foreground: number
  windows: FakeWindow[]
  clicks: Array<{ handle: number; name: string }>
  typed: Array<{ handle: number; name: string; text: string }>
  blockActivation?: boolean
  stealFocusAfterChars?: number
  stealFocusTo?: number
}
const bloc = (handle = 101, pid = 4242): FakeWindow => ({
  handle,
  title: 'Sin titulo: Bloc E56',
  pid,
  processName: 'notepad',
  elements: [
    { automationId: 'btnGuardar', name: 'Guardar', controlType: 'Button', onClick: { automationId: 'estado', value: 'Guardado' } },
    { automationId: 'estado', name: 'Estado', controlType: 'Text', value: 'Sin guardar' },
    { automationId: 'campo', name: 'Nombre', controlType: 'Edit', value: '' }
  ]
})
const otra = (): FakeWindow => ({ handle: 202, title: 'Otra app E56', pid: 5353, processName: 'otraapp', elements: [{ automationId: 'btnGuardar', name: 'Guardar', controlType: 'Button' }] })
function setState(patch: Partial<FakeState> = {}): void {
  fs.writeFileSync(stateFile, JSON.stringify({ foreground: 101, windows: [bloc(), otra()], clicks: [], typed: [], ...patch }))
}
const readState = (): FakeState => JSON.parse(fs.readFileSync(stateFile, 'utf8')) as FakeState
function mutate(change: (state: FakeState) => void): void {
  const state = readState()
  change(state)
  fs.writeFileSync(stateFile, JSON.stringify(state))
}

interface Calls {
  hard: Array<{ title: string; detail: string }>
  run: Array<{ title: string; detail: string; options?: unknown }>
  confirm: Array<{ title: string; detail: string }>
}
function makeCtx(opts: { onHard?: () => void; approveHard?: boolean; onRun?: () => void; approveRun?: boolean; approveConfirm?: boolean } = {}): { ctx: ExecuteContext; calls: Calls } {
  const calls: Calls = { hard: [], run: [], confirm: [] }
  const ctx: ExecuteContext = {
    workspace,
    sessionId: CHAT,
    sandbox: 'workspace-write',
    confirm: async (title, detail) => { calls.confirm.push({ title, detail }); return opts.approveConfirm ?? true },
    hardConfirm: async (title, detail) => { calls.hard.push({ title, detail }); opts.onHard?.(); return opts.approveHard ?? true },
    confirmRecipeRun: async (title, detail, options) => { calls.run.push({ title, detail, options }); opts.onRun?.(); return opts.approveRun ?? true },
    computerUseActive: true,
    computerUseBegin: () => undefined,
    computerUseEnd: () => undefined
  }
  return { ctx, calls }
}

interface Proposal { name: string; inputs?: unknown[]; discover?: unknown[]; apply?: unknown[]; procedure?: unknown }
function propose(ctx: ExecuteContext, recipe: Proposal): Promise<ToolExecutionResult> {
  return toolRegistry.execute('propose_composed_tool', {
    name: recipe.name,
    description: `Prueba ${recipe.name}`,
    inputs: JSON.stringify(recipe.inputs ?? []),
    discover: JSON.stringify(recipe.discover ?? []),
    apply: JSON.stringify(recipe.apply ?? []),
    ...(recipe.procedure !== undefined ? { procedure: JSON.stringify(recipe.procedure) } : {})
  }, ctx)
}
const stored = (name: string): string => path.join(recipesDir(workspace), `${name}.json`)
const fileCheck = (p: string, expect?: boolean): Record<string, unknown> => ({ kind: 'file-exists', path: p, ...(expect === undefined ? {} : { expect }) })
const writeStep = (p: string, content = 'hola E56'): Record<string, unknown> => ({ id: 'escribir', tool: 'write_file', args: { path: p, content } })

before(() => {
  setState()
  ensureChatSession({ id: CHAT, title: CHAT, workspacePath: workspace, workspaceName: 'ws' })
})
after(() => {
  flaUiClient.stop()
  fs.rmSync(workspace, { recursive: true, force: true })
  fs.rmSync(stateFile, { force: true })
})

test('formato: sin verify, remoto con comandos, coordenadas, mouse_move, una app fuera del alcance, otra plantilla o anidado: se rechaza y no se guarda nada', async () => {
  const { ctx, calls } = makeCtx()
  const cases: Array<[Proposal, RegExp]> = [
    [{ name: 'sin_verify', apply: [writeStep('a.txt')], procedure: { scope: { apps: [] }, verify: [] } }, /procedure\.verify: lista de 1 a 10/],
    [{ name: 'remoto_comando', apply: [{ id: 'c', tool: 'run_command', args: { command: 'echo hola' } }], procedure: { scope: { apps: [] }, verify: [fileCheck('a.txt')], remote: true } }, /solo edita archivos del workspace/],
    [{ name: 'con_coordenadas', apply: [{ id: 'k', tool: 'mouse_click', args: { x: '10', y: '10' } }], procedure: { scope: { apps: ['notepad'] }, verify: [fileCheck('a.txt')] } }, /nunca por coordenadas/],
    [{ name: 'nombre_y_coordenadas', apply: [{ id: 'k', tool: 'mouse_click', args: { description: 'Guardar', x: '10', y: '10' } }], procedure: { scope: { apps: ['notepad'] }, verify: [fileCheck('a.txt')] } }, /mouse_click no usa coordenadas/],
    [{ name: 'con_mouse_move', apply: [{ id: 'm', tool: 'mouse_move', args: { x: '10', y: '10' } }], procedure: { scope: { apps: ['notepad'] }, verify: [fileCheck('a.txt')] } }, /no se usa mouse_move/],
    [{ name: 'app_afuera', apply: [{ id: 'o', tool: 'open_app', args: { name: 'calc' } }], procedure: { scope: { apps: ['notepad'] }, verify: [fileCheck('a.txt')] } }, /"calc" no esta en procedure\.scope\.apps/],
    [{ name: 'clic_sin_apps', apply: [{ id: 'k', tool: 'mouse_click', args: { description: 'Guardar' } }], procedure: { scope: { apps: [] }, verify: [fileCheck('a.txt')] } }, /declara cuales en procedure\.scope\.apps/],
    [{ name: 'otra_plantilla', discover: [{ id: 'l', tool: 'list_dir', args: { path: '.' } }], procedure: { scope: { apps: [] }, verify: [fileCheck('{{steps.l.output}}')] } }, /solo se usa \{\{input\.X\}\}/],
    [{ name: 'tipo_raro', procedure: { scope: { apps: [] }, verify: [{ kind: 'registry-key', path: 'x' }] } }, /\.kind: uno de/]
  ]
  for (const [proposal, expected] of cases) {
    const result = await propose(ctx, proposal)
    assert.equal(result.ok, false, proposal.name)
    assert.match(result.output, expected, proposal.name)
    assert.equal(fs.existsSync(stored(proposal.name)), false, `${proposal.name}: no se guardo`)
  }
  assert.equal(calls.hard.length, 0, 'ninguna propuesta invalida llego al dialogo')
  // Un procedimiento nunca se anida (sus comprobaciones no correrian).
  assert.equal((await propose(ctx, { name: 'proc_hija', apply: [writeStep('h.txt')], procedure: { scope: { apps: [] }, verify: [fileCheck('h.txt')] } })).ok, true)
  const nested = await propose(ctx, { name: 'usa_hija', apply: [{ id: 'h', tool: 'composed__proc_hija', args: {} }] })
  assert.equal(nested.ok, false)
  assert.match(nested.output, /es un procedimiento: no se usa dentro de otra receta/)
})

test('crear: el dialogo duro muestra precondiciones, alcance, comprobaciones y si se inicia desde el telefono; se guarda firmado; editarlo a mano lo invalida', async () => {
  const { ctx, calls } = makeCtx()
  const created = await propose(ctx, {
    name: 'guardar_nota',
    inputs: [{ name: 'archivo', description: 'Archivo a escribir' }],
    apply: [writeStep('{{input.archivo}}')],
    procedure: { preconditions: [{ kind: 'process-running', name: 'node' }], scope: { apps: [] }, verify: [fileCheck('{{input.archivo}}')], remote: true }
  })
  assert.equal(created.ok, true, created.output)
  assert.equal(calls.hard.length, 1)
  assert.equal(calls.hard[0].title, 'Nuevo procedimiento: composed__guardar_nota')
  for (const piece of ['PROCEDIMIENTO verificable', 'Esta corriendo el proceso "node"', 'existe el archivo "{{input.archivo}}"', 'Se puede iniciar desde el telefono: SI']) {
    assert.ok(calls.hard[0].detail.includes(piece), piece)
  }
  const raw = fs.readFileSync(stored('guardar_nota'), 'utf8')
  const json = JSON.parse(raw) as { procedure: { verifyWaitSeconds: number; remote: boolean; verify: Array<{ expect: boolean }> } }
  assert.equal(json.procedure.verifyWaitSeconds, 10, 'el valor por defecto queda explicito (y firmado)')
  assert.equal(json.procedure.remote, true)
  assert.equal(json.procedure.verify[0].expect, true)
  assert.equal(loadStoredRecipe(workspace, 'guardar_nota').ok, true)
  // El procedimiento entra en la firma: marcarlo a mano como no remoto (o cualquier otro cambio) lo invalida.
  fs.writeFileSync(stored('guardar_nota'), raw.replace('"remote": true', '"remote": false'))
  const tampered = loadStoredRecipe(workspace, 'guardar_nota')
  assert.equal(tampered.ok, false)
  assert.match(tampered.ok ? '' : tampered.error, /modificada fuera del flujo/)
  assert.ok(!listComposedToolDefinitions(workspace).some(def => def.name === 'composed__guardar_nota'), 'fuera del catalogo')
  fs.writeFileSync(stored('guardar_nota'), raw)
  assert.ok(listComposedToolDefinitions(workspace).some(def => def.name === 'composed__guardar_nota' && def.description.startsWith('Procedimiento verificable')))
})

test('prueba del contrato: un procedimiento cuyo verify falla queda FALLIDO aunque la accion se hizo; si se cumple, COMPLETADO', async () => {
  const { ctx, calls } = makeCtx()
  assert.equal((await propose(ctx, {
    name: 'escribe_y_comprueba',
    inputs: [{ name: 'comprobar', description: 'Archivo que debe existir despues' }],
    apply: [writeStep('salida-e56.txt')],
    procedure: { scope: { apps: [] }, verify: [fileCheck('{{input.comprobar}}')], verifyWaitSeconds: 1 }
  })).ok, true)
  const engine = { providerId: 'p', providerType: 'anthropic', modelId: 'm', modelString: 'm', runtime: 'api', sandbox: 'workspace-write', planMode: { active: false, enforced: false } } as unknown as EngineIdentity
  const run = beginRun(CHAT, engine, null)
  const failed = await toolRegistry.execute('composed__escribe_y_comprueba', { comprobar: 'no-existe-e56.txt' }, ctx)
  endRun(run, 'terminado')
  assert.equal(failed.ok, false)
  assert.equal(failed.procedure?.status, 'fallido')
  assert.match(failed.output, /FALLIDO: una comprobacion de despues no se cumple/)
  assert.equal(fs.existsSync(path.join(workspace, 'salida-e56.txt')), true, 'la accion SI se hizo: no alcanza para "completado"')
  assert.equal(calls.run.length, 1, 'una sola aprobacion de corrida')
  assert.deepEqual(failed.procedure?.checks.map(check => [check.phase, check.outcome]), [['verify', 'fail']])
  const events = listRunEvents(run.runId).filter(event => event.kind === 'procedure_result')
  assert.equal(events.length, 1, 'el resultado queda en el registro de la ejecucion')
  assert.equal(events[0].payload.status, 'fallido')

  const done = await toolRegistry.execute('composed__escribe_y_comprueba', { comprobar: 'salida-e56.txt' }, makeCtx().ctx)
  assert.equal(done.ok, true, done.output)
  assert.equal(done.procedure?.status, 'completado')
  assert.match(done.output, /COMPLETADO/)
})

test('verify espera: lo que aparece despues de actuar se comprueba dentro de verifyWaitSeconds', async () => {
  const later = path.join(workspace, 'tarde-e56.txt')
  const { ctx } = makeCtx({ onRun: () => { setTimeout(() => fs.writeFileSync(later, 'x'), 800) } })
  assert.equal((await propose(ctx, {
    name: 'espera_archivo',
    apply: [writeStep('disparo-e56.txt')],
    procedure: { scope: { apps: [] }, verify: [fileCheck('tarde-e56.txt')], verifyWaitSeconds: 5 }
  })).ok, true)
  const result = await toolRegistry.execute('composed__espera_archivo', {}, ctx)
  assert.equal(result.procedure?.status, 'completado', result.output)
  assert.match(result.output, /Despues de actuar \(([2-9]|\d{2,}) intento\(s\)\)/, 'hizo falta reintentar')
})

test('precondiciones: si no se cumplen no se pide nada ni se hace nada (NO INICIADO); con node corriendo, si', async () => {
  const { ctx, calls } = makeCtx()
  assert.equal((await propose(ctx, {
    name: 'con_precondicion',
    inputs: [{ name: 'proceso', description: 'Proceso que tiene que estar corriendo' }],
    apply: [writeStep('no-debe-e56.txt')],
    procedure: {
      preconditions: [{ kind: 'process-running', name: '{{input.proceso}}' }, { kind: 'process-running', name: 'proceso-inexistente-e56', expect: false }],
      scope: { apps: [] },
      verify: [fileCheck('no-debe-e56.txt')],
      verifyWaitSeconds: 0
    }
  })).ok, true)
  const blocked = await toolRegistry.execute('composed__con_precondicion', { proceso: 'proceso-inexistente-e56' }, ctx)
  assert.equal(blocked.procedure?.status, 'no_iniciado')
  assert.match(blocked.output, /NO INICIADO/)
  assert.equal(calls.run.length, 0, 'ni siquiera se pidio la aprobacion')
  assert.equal(fs.existsSync(path.join(workspace, 'no-debe-e56.txt')), false)
  assert.deepEqual(blocked.procedure?.checks.map(check => check.outcome), ['fail', 'ok'])
  const ran = await toolRegistry.execute('composed__con_precondicion', { proceso: 'node' }, ctx)
  assert.equal(ran.procedure?.status, 'completado', ran.output)
})

test('no se puede comprobar: una comprobacion ambigua deja el procedimiento PENDIENTE DE COMPROBAR, nunca completado', async () => {
  setState({ windows: [bloc(), { ...bloc(104), title: 'Sin titulo: Bloc E56 (2)' }, otra()] })
  const { ctx } = makeCtx()
  assert.equal((await propose(ctx, {
    name: 'comprobacion_ambigua',
    apply: [writeStep('ambigua-e56.txt')],
    procedure: { scope: { apps: [] }, verify: [{ kind: 'uia-value', window: 'Bloc E56', element: 'estado', expect: 'Guardado' }], verifyWaitSeconds: 0 }
  })).ok, true)
  const result = await toolRegistry.execute('composed__comprobacion_ambigua', {}, ctx)
  assert.equal(result.ok, false)
  assert.equal(result.procedure?.status, 'pendiente_de_comprobar')
  assert.match(result.output, /hay varias ventanas con ese titulo/)
  setState()
})

test('objetivo aprobado (prueba del contrato): si la ventana o el control cambian entre la aprobacion y el clic, se vuelve a resolver, no coincide y no se hace nada', async () => {
  const click = (onHard: () => void): Promise<{ result: ToolExecutionResult; calls: Calls }> => {
    const { ctx, calls } = makeCtx({ onHard })
    return toolRegistry.execute('mouse_click', { description: 'Guardar', window: 'Bloc E56' }, ctx).then(result => ({ result, calls }))
  }
  const scenarios: Array<[string, (state: FakeState) => void, RegExp]> = [
    ['ventana cerrada y reabierta', state => { state.windows[0] = bloc(103) }, /La ventana aprobada ya no existe/],
    ['ventana de otro proceso con el mismo handle', state => { state.windows[0].pid = 9999 }, /reemplazada por la de otro proceso/],
    ['control cambiado', state => { state.windows[0].elements[0].name = 'Guardar como' }, /El control cambio/],
    ['control que ya no esta', state => { state.windows[0].elements = state.windows[0].elements.slice(1) }, /ya no esta en esa ventana/],
    ['no se puede traer al frente', state => { state.blockActivation = true }, /No se pudo traer al frente/]
  ]
  for (const [label, change, expected] of scenarios) {
    setState()
    const { result, calls } = await click(() => mutate(change))
    assert.equal(calls.hard.length, 1, label)
    assert.ok(calls.hard[0].detail.includes('en la ventana "Sin titulo: Bloc E56" (notepad)'), `${label}: la aprobacion muestra la ventana`)
    assert.equal(result.ok, false, label)
    assert.match(result.output, /^No se hizo el click: /, label)
    assert.match(result.output, expected, label)
    assert.equal(readState().clicks.length, 0, `${label}: no se toco nada`)
  }
  // Otra ventana al frente (lo normal: al aprobar, el frente es Amatista): se trae la aprobada y se hace el clic AHI.
  setState()
  const { result } = await click(() => mutate(state => { state.foreground = 202 }))
  assert.equal(result.ok, true, result.output)
  assert.deepEqual(readState().clicks, [{ handle: 101, name: 'Guardar' }])
  assert.match(result.output, /"Guardar" en la ventana "Sin titulo: Bloc E56" \(notepad\)/)
})

test('objetivo aprobado: sin un objetivo unico no se pregunta nada; nunca una ventana de Amatista', async () => {
  setState()
  const { ctx, calls } = makeCtx()
  const missing = await toolRegistry.execute('mouse_click', { description: 'Inexistente', window: 'Bloc E56' }, ctx)
  assert.match(missing.output, /No se encontro ningun control real de Windows con esa descripcion en la ventana "Bloc E56"/)
  const noWindow = await toolRegistry.execute('mouse_click', { description: 'Guardar', window: 'Ventana que no hay' }, ctx)
  assert.match(noWindow.output, /No hay ninguna ventana con "Ventana que no hay"/)
  setState({ windows: [bloc(), otra(), { handle: 303, title: 'Amatista E56', pid: process.pid, processName: 'electron', elements: [{ name: 'Guardar', controlType: 'Button' }] }], foreground: 303 })
  const own = await toolRegistry.execute('mouse_click', { description: 'Guardar' }, ctx)
  assert.match(own.output, /La ventana al frente es la de Amatista/)
  assert.equal(calls.hard.length, 0, 'ninguna aprobacion')
  assert.equal(readState().clicks.length, 0)
  setState()
})

test('keyboard_type: escribe solo en el campo aprobado; si otra ventana pasa al frente a mitad, se corta y no escribe en otra', async () => {
  setState({ stealFocusAfterChars: 2, stealFocusTo: 202 })
  const { ctx, calls } = makeCtx()
  const result = await toolRegistry.execute('keyboard_type', { description: 'Nombre', window: 'Bloc E56', text: 'abcdef' }, ctx)
  assert.ok(calls.hard[0].detail.includes('Objetivo: <Edit> "Nombre" en la ventana "Sin titulo: Bloc E56" (notepad)'))
  assert.equal(result.ok, false)
  assert.match(result.output, /Tipeo cortado: otra ventana paso al frente -- 2\/6/)
  assert.deepEqual(readState().typed, [{ handle: 101, name: 'Nombre', text: 'ab' }])
  setState()
})

test('procedimiento con Windows: precondicion de ventana, clic dentro del alcance y verify por el valor de un control -> COMPLETADO; fuera del alcance falla antes de pedir nada', async () => {
  setState()
  const { ctx, calls } = makeCtx()
  assert.equal((await propose(ctx, {
    name: 'guardar_en_bloc',
    apply: [{ id: 'guardar', tool: 'mouse_click', args: { description: 'Guardar' } }],
    procedure: {
      preconditions: [{ kind: 'window-exists', title: 'Bloc E56' }],
      scope: { apps: ['notepad'], windows: ['Bloc E56'] },
      verify: [{ kind: 'uia-value', window: 'Bloc E56', element: 'estado', expect: 'Guardado' }],
      verifyWaitSeconds: 2
    }
  })).ok, true)
  const done = await toolRegistry.execute('composed__guardar_en_bloc', {}, ctx)
  assert.equal(done.procedure?.status, 'completado', done.output)
  assert.equal(calls.hard.filter(call => call.title === 'Click del mouse').length, 1, 'el clic pregunto aparte (duro), con su objetivo')
  assert.deepEqual(readState().clicks, [{ handle: 101, name: 'Guardar' }])
  assert.deepEqual(done.procedure?.checks.map(check => `${check.phase}:${check.outcome}`), ['pre:ok', 'verify:ok'])

  // Fuera del alcance: se corta ANTES de pedir ninguna aprobacion. (Ninguna prueba corre open_app con una app
  // DENTRO del alcance: abriria esa app de verdad en el escritorio. Y este contexto NIEGA toda aprobacion blanda: si
  // el control del alcance faltara, open_app pediria la suya, se le negaria y no se abriria nada.)
  setState()
  const other = makeCtx({ approveConfirm: false })
  assert.equal((await propose(other.ctx, {
    name: 'abrir_fuera',
    inputs: [{ name: 'app', description: 'App a abrir' }],
    apply: [{ id: 'abrir', tool: 'open_app', args: { name: '{{input.app}}' } }],
    procedure: { scope: { apps: ['notepad'] }, verify: [fileCheck('nunca-e56.txt')], verifyWaitSeconds: 0 }
  })).ok, true)
  const outsideApp = await toolRegistry.execute('composed__abrir_fuera', { app: 'calc' }, other.ctx)
  assert.equal(outsideApp.procedure?.status, 'fallido')
  assert.match(outsideApp.output, /"calc" no esta en el alcance del procedimiento/)
  assert.equal((await propose(other.ctx, {
    name: 'clic_fuera',
    apply: [{ id: 'guardar', tool: 'mouse_click', args: { description: 'Guardar', window: 'Otra app E56' } }],
    procedure: { scope: { apps: ['notepad'] }, verify: [fileCheck('nunca-e56.txt')], verifyWaitSeconds: 0 }
  })).ok, true)
  const outsideWindow = await toolRegistry.execute('composed__clic_fuera', {}, other.ctx)
  assert.equal(outsideWindow.procedure?.status, 'fallido')
  assert.match(outsideWindow.output, /el control esta en "otraapp", que no esta en el alcance del procedimiento/)
  assert.equal(other.calls.hard.filter(call => call.title !== 'Nuevo procedimiento: composed__abrir_fuera' && call.title !== 'Nuevo procedimiento: composed__clic_fuera').length, 0, 'ninguna aprobacion para lo de afuera')
  assert.equal(other.calls.confirm.length, 0)
  assert.equal(readState().clicks.length, 0, 'nada fuera del alcance se toco')
})

test('clave de firma (decision 5): la de texto plano se migra a safeStorage sin invalidar las recetas; una cifrada ilegible no verifica ninguna; proponer otra la aparta', async () => {
  const stub = safeStorage as unknown as { isEncryptionAvailable: () => boolean; encryptString: (s: string) => Buffer; decryptString: (b: Buffer) => string }
  const original = { ...stub }
  const flip = (s: string): string => [...s].reverse().join('')
  stub.isEncryptionAvailable = () => true
  stub.encryptString = s => Buffer.from(`ENC:${flip(s)}`, 'utf8')
  stub.decryptString = b => {
    const text = b.toString('utf8')
    if (!text.startsWith('ENC:')) throw new Error('no se puede descifrar')
    return flip(text.slice(4))
  }
  const legacy = path.join(configDir(), 'composed-tools.key')
  const encrypted = path.join(configDir(), 'composed-tools.key.enc')
  const localState = path.join(os.tmpdir(), `amatista-local-state-${process.pid}.json`)
  try {
    assert.ok(fs.existsSync(legacy), 'hasta aca la clave estaba en texto plano (el stub no cifraba)')
    const hex = fs.readFileSync(legacy, 'utf8').trim()
    // 1) Sin la clave maestra de safeStorage en disco (perfil nuevo): no se migra todavia.
    process.env.AMATISTA_LOCAL_STATE_FILE = localState
    resetRecipeSigningKeyCacheForTests()
    assert.equal(loadStoredRecipe(workspace, 'escribe_y_comprueba').ok, true)
    assert.equal(fs.existsSync(encrypted), false)
    assert.equal(fs.existsSync(legacy), true)
    // 2) Con la clave maestra en disco: se migra; las recetas siguen valiendo y el texto plano desaparece.
    fs.writeFileSync(localState, JSON.stringify({ os_crypt: { encrypted_key: 'RFBBUEkBAAAA' } }))
    resetRecipeSigningKeyCacheForTests()
    assert.equal(loadStoredRecipe(workspace, 'escribe_y_comprueba').ok, true)
    assert.equal(fs.existsSync(encrypted), true)
    assert.equal(fs.existsSync(legacy), false, 'la copia en texto plano se borro')
    assert.ok(!fs.readFileSync(encrypted, 'utf8').includes(hex), 'el archivo no tiene la clave en claro')
    // 3) Una clave cifrada que no se puede descifrar: ninguna receta se verifica (falla cerrada).
    fs.writeFileSync(encrypted, 'basura que no es de este usuario')
    resetRecipeSigningKeyCacheForTests()
    const unreadable = loadStoredRecipe(workspace, 'escribe_y_comprueba')
    assert.equal(unreadable.ok, false)
    assert.equal(unreadable.ok ? '' : unreadable.error, UNREADABLE_KEY_MESSAGE)
    assert.deepEqual(listComposedToolDefinitions(workspace), [])
    // 4) Proponer una nueva aparta la ilegible (nunca la borra) y crea otra; las viejas siguen sin valer.
    const { ctx } = makeCtx()
    const fresh = await propose(ctx, { name: 'nueva_clave', apply: [writeStep('nueva-e56.txt')] })
    assert.equal(fresh.ok, true, fresh.output)
    assert.ok(fs.readdirSync(configDir()).some(entry => entry.startsWith('composed-tools.key.enc.ilegible-')))
    assert.equal(loadStoredRecipe(workspace, 'nueva_clave').ok, true)
    assert.equal(loadStoredRecipe(workspace, 'escribe_y_comprueba').ok, false)
  } finally {
    Object.assign(stub, original)
    delete process.env.AMATISTA_LOCAL_STATE_FILE
    fs.rmSync(localState, { force: true })
    resetRecipeSigningKeyCacheForTests()
  }
})
