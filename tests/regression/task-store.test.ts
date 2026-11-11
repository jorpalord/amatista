// E2.1 (docs/_arch/evolucion/CONTRACT_E2_TAREAS_CON_EVIDENCIA.md §3, §4.1, §6): tareas con evidencia. Protege:
// (1) las transiciones del estado de evidencia, incluida la invalidacion por un cambio posterior (comprobaciones y
// aceptacion obsoletas), y que `comprobado` nunca sea vacio; (2) la validacion del pedido; (3) la migracion: sobre
// una base existente con datos agrega lo de la etapa 2 sin tocar nada de lo que habia, y correrla otra vez no cambia
// nada; (4) alta y lectura de tareas por el camino real de chat-store.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { migrateTaskSchema, TASK_RUN_STAGE2_COLUMNS } from '../../src/main/task-schema'
import {
  checkCanRunInSandbox,
  createTask,
  deriveEvidence,
  getTask,
  listTasks,
  MAX_CHECK_TIMEOUT_MS,
  validateTaskContract,
  type EvidenceFacts
} from '../../src/main/task-store'
import { getChatDatabase } from '../../src/main/chat-store'
import type { AcceptanceCriterion, TaskContract } from '../../src/shared/types'

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'amatista-task-store-'))
after(() => fs.rmSync(temp, { recursive: true, force: true }))

// ---- hechos de prueba ----
const T = (minute: number): string => new Date(Date.UTC(2026, 10, 11, 12, minute)).toISOString()
const criteria: AcceptanceCriterion[] = [
  { id: 'tests', text: 'Los tests pasan', required: true, check: { kind: 'command', command: 'npm test', cwd: 'workspace', timeoutMs: 60_000, expectExitCode: 0 } },
  { id: 'revision', text: 'El texto se lee bien', required: true, check: { kind: 'manual', instructions: 'Leer el README' } },
  { id: 'lint', text: 'Sin avisos de lint', required: false, check: { kind: 'command', command: 'npm run lint', cwd: 'workspace', timeoutMs: 60_000, expectExitCode: 0 } },
  { id: 'gusto', text: 'Me gusta como quedo', required: true }
]
const facts = (over: Partial<EvidenceFacts> = {}): EvidenceFacts => ({
  criteria,
  runs: [{ lifecycle: 'terminado', hadChangesOrActions: true }],
  lastChangeAt: T(10),
  checks: [],
  sandbox: 'workspace-write',
  acceptedAt: null,
  ...over
})

// ---------------------------------------------------------------------------------------------------------------
test('propuesto: sin una ejecucion terminada que haya cambiado o hecho algo', () => {
  assert.equal(deriveEvidence(facts({ runs: [], lastChangeAt: null })).state, 'propuesto')
  assert.equal(deriveEvidence(facts({ runs: [{ lifecycle: 'terminado', hadChangesOrActions: false }] })).state, 'propuesto', 'termino sin hacer nada')
  for (const lifecycle of ['fallido', 'cancelado', 'interrumpido', 'ejecutando'] as const) {
    assert.equal(deriveEvidence(facts({ runs: [{ lifecycle, hadChangesOrActions: true }] })).state, 'propuesto', `${lifecycle} no cuenta como implementado`)
  }
})

test('implementado -> pendiente_de_comprobar -> comprobado, y lo que falta para cada criterio obligatorio', () => {
  const fresh = deriveEvidence(facts())
  assert.equal(fresh.state, 'implementado', 'hay trabajo y todavia no se comprobo nada')
  assert.deepEqual(fresh.gaps, [{ criterionId: 'tests', reason: 'sin_resultado' }, { criterionId: 'revision', reason: 'sin_resultado' }])

  const failed = deriveEvidence(facts({ checks: [{ criterionId: 'tests', status: 'failed', at: T(11) }] }))
  assert.equal(failed.state, 'pendiente_de_comprobar')
  assert.deepEqual(failed.gaps, [{ criterionId: 'tests', reason: 'fallo' }, { criterionId: 'revision', reason: 'sin_resultado' }])

  const partial = deriveEvidence(facts({ checks: [{ criterionId: 'tests', status: 'passed', at: T(11) }] }))
  assert.equal(partial.state, 'pendiente_de_comprobar')
  assert.deepEqual(partial.gaps, [{ criterionId: 'revision', reason: 'sin_resultado' }])

  const done = deriveEvidence(facts({ checks: [
    { criterionId: 'tests', status: 'passed', at: T(11) },
    { criterionId: 'revision', status: 'passed', at: T(12) },
    { criterionId: 'lint', status: 'failed', at: T(12) } // opcional: no bloquea
  ] }))
  assert.equal(done.state, 'comprobado')
  assert.deepEqual(done.gaps, [])
})

test('la ultima comprobacion de cada criterio manda; inconcluso y omitido no cuentan como pasado', () => {
  const later = (first: 'passed' | 'failed', second: 'passed' | 'failed' | 'inconclusive' | 'skipped') => deriveEvidence(facts({ checks: [
    { criterionId: 'tests', status: first, at: T(11) },
    { criterionId: 'tests', status: second, at: T(13) },
    { criterionId: 'revision', status: 'passed', at: T(12) }
  ] }))
  assert.equal(later('failed', 'passed').state, 'comprobado', 'fallo y despues paso')
  assert.deepEqual(later('passed', 'failed').gaps, [{ criterionId: 'tests', reason: 'fallo' }], 'paso y despues fallo')
  assert.deepEqual(later('passed', 'inconclusive').gaps, [{ criterionId: 'tests', reason: 'inconcluso' }])
  assert.deepEqual(later('passed', 'skipped').gaps, [{ criterionId: 'tests', reason: 'omitido' }])
})

test('un cambio posterior a las comprobaciones las deja obsoletas y la tarea vuelve a implementado', () => {
  const checks = [{ criterionId: 'tests', status: 'passed' as const, at: T(11) }, { criterionId: 'revision', status: 'passed' as const, at: T(12) }]
  assert.equal(deriveEvidence(facts({ checks })).state, 'comprobado')
  const changedAgain = deriveEvidence(facts({ checks, lastChangeAt: T(20) }))
  assert.equal(changedAgain.state, 'implementado')
  assert.equal(changedAgain.obsoleteChecks, 2, 'siguen en el historial, pero no valen para esta version')
  assert.deepEqual(changedAgain.gaps.map(g => g.reason), ['sin_resultado', 'sin_resultado'])
  const checkedAgain = deriveEvidence(facts({ checks: [...checks, { criterionId: 'tests', status: 'passed', at: T(21) }, { criterionId: 'revision', status: 'passed', at: T(22) }], lastChangeAt: T(20) }))
  assert.equal(checkedAgain.state, 'comprobado', 'comprobada de nuevo sobre la version nueva')
  assert.equal(checkedAgain.obsoleteChecks, 2)
  // Una comprobacion a la misma hora que el cambio no prueba nada sobre ese cambio.
  assert.equal(deriveEvidence(facts({ checks, lastChangeAt: T(12) })).gaps.find(g => g.criterionId === 'revision')?.reason, 'sin_resultado')
})

test('sin acceso para comprobar (sandbox de solo lectura y un comando): pendiente, aunque no haya corrido nada', () => {
  const blocked = deriveEvidence(facts({ sandbox: 'read-only' }))
  assert.equal(blocked.state, 'pendiente_de_comprobar')
  assert.deepEqual(blocked.gaps, [{ criterionId: 'tests', reason: 'sin_acceso' }, { criterionId: 'revision', reason: 'sin_resultado' }])
  assert.equal(checkCanRunInSandbox({ kind: 'diagnostics', paths: ['src'], maxErrors: 0 }, 'read-only'), true)
  assert.equal(checkCanRunInSandbox({ kind: 'manual', instructions: 'x' }, 'read-only'), true)
  assert.equal(checkCanRunInSandbox({ kind: 'command', command: 'x', cwd: 'workspace', timeoutMs: 1, expectExitCode: 0 }, 'danger-full-access'), true)
})

test('comprobado nunca es vacio: sin criterios obligatorios con comprobacion, queda implementado (solo revision humana)', () => {
  const onlyHuman = deriveEvidence(facts({ criteria: [criteria[2], criteria[3]] }))
  assert.equal(onlyHuman.state, 'implementado')
  assert.deepEqual(onlyHuman.gaps, [])
})

test('aceptado solo con la aceptacion humana, y un cambio posterior la deja obsoleta', () => {
  const accepted = deriveEvidence(facts({ acceptedAt: T(30), lastChangeAt: T(10) }))
  assert.equal(accepted.state, 'aceptado')
  assert.deepEqual(accepted.gaps.map(g => g.criterionId), ['tests', 'revision'], 'lo que faltaba sigue a la vista')
  assert.equal(deriveEvidence(facts({ runs: [], lastChangeAt: null, acceptedAt: T(30) })).state, 'aceptado', 'la decision humana manda')

  const stale = deriveEvidence(facts({ acceptedAt: T(30), lastChangeAt: T(40) }))
  assert.equal(stale.state, 'implementado')
  assert.equal(stale.acceptanceStale, true)
  assert.equal(deriveEvidence(facts({ checks: [{ criterionId: 'tests', status: 'passed', at: T(11) }, { criterionId: 'revision', status: 'passed', at: T(12) }] })).state, 'comprobado', 'comprobar nunca acepta')
})

test('monotona salvo invalidacion: agregar resultados que pasan nunca retrocede; solo un cambio posterior vuelve atras', () => {
  const order = ['propuesto', 'implementado', 'pendiente_de_comprobar', 'comprobado', 'aceptado']
  let current = facts({ runs: [], lastChangeAt: null })
  const steps: Array<[string, (f: EvidenceFacts) => EvidenceFacts]> = [
    ['ejecucion con cambios', f => ({ ...f, runs: [{ lifecycle: 'terminado', hadChangesOrActions: true }], lastChangeAt: T(10) })],
    ['pasa tests', f => ({ ...f, checks: [...f.checks, { criterionId: 'tests', status: 'passed', at: T(11) }] })],
    ['pasa revision', f => ({ ...f, checks: [...f.checks, { criterionId: 'revision', status: 'passed', at: T(12) }] })],
    ['otra ejecucion sin cambios', f => ({ ...f, runs: [...f.runs, { lifecycle: 'terminado', hadChangesOrActions: false }] })]
  ]
  let rank = order.indexOf(deriveEvidence(current).state)
  for (const [name, step] of steps) {
    current = step(current)
    const next = order.indexOf(deriveEvidence(current).state)
    assert.ok(next >= rank, `${name}: no retrocede`)
    rank = next
  }
  assert.equal(deriveEvidence({ ...current, lastChangeAt: T(50) }).state, 'implementado', 'el cambio posterior invalida')

  // Pura: mismo resultado, y no toca lo que recibe.
  const frozen = Object.freeze({ ...current, checks: Object.freeze([...current.checks]) }) as EvidenceFacts
  assert.deepEqual(deriveEvidence(frozen), deriveEvidence(frozen))
})

// ---------------------------------------------------------------------------------------------------------------
const valid = (): TaskContract => ({
  objective: 'Agregar el boton de exportar',
  constraints: ['No tocar la API publica'],
  authorizedResources: { workspaces: ['D:/proyecto'] },
  acceptance: criteria,
  evidenceRequired: ['diff', 'checks', 'human-review']
})

test('validacion del pedido: uno valido pasa; cada error se informa con un mensaje claro', () => {
  assert.deepEqual(validateTaskContract(valid()), [])
  const errorsOf = (change: (c: TaskContract) => void): string[] => {
    const contract = JSON.parse(JSON.stringify(valid())) as TaskContract
    change(contract)
    return validateTaskContract(contract)
  }
  assert.match(errorsOf(c => { c.objective = '  ' }).join(), /Falta el objetivo/)
  assert.match(errorsOf(c => { c.acceptance[1].id = 'tests' }).join(), /id esta repetido/)
  assert.match(errorsOf(c => { c.acceptance[0].check = { kind: 'command', command: '', cwd: 'workspace', timeoutMs: 1000, expectExitCode: 0 } }).join(), /comando esta vacio/)
  assert.match(errorsOf(c => { c.acceptance[0].check = { kind: 'command', command: 'x', cwd: 'workspace', timeoutMs: 0, expectExitCode: 0 } }).join(), /tiempo maximo/)
  assert.match(errorsOf(c => { c.acceptance[0].check = { kind: 'command', command: 'x', cwd: 'workspace', timeoutMs: MAX_CHECK_TIMEOUT_MS + 1, expectExitCode: 0 } }).join(), /tiempo maximo/)
  assert.match(errorsOf(c => { c.acceptance[0].check = { kind: 'command', command: 'x', cwd: 'workspace', timeoutMs: 1000, expectExitCode: 0.5 } }).join(), /codigo de salida/)
  assert.match(errorsOf(c => { c.acceptance[0].check = { kind: 'diagnostics', paths: [], maxErrors: 0 } }).join(), /al menos una ruta/)
  assert.match(errorsOf(c => { c.acceptance[1].check = { kind: 'manual', instructions: '' } }).join(), /necesita instrucciones/)
  assert.match(errorsOf(c => { c.authorizedResources.workspaces = [] }).join(), /al menos un workspace/)
  assert.match(errorsOf(c => { c.acceptance = [criteria[3]] }).join(), /ningun criterio tiene una comprobacion/)
  assert.match(errorsOf(c => { c.evidenceRequired = ['diff', 'diff'] }).join(), /repetido/)
  assert.match(errorsOf(c => { (c.evidenceRequired as string[]) = ['video'] }).join(), /desconocido/)
})

// ---------------------------------------------------------------------------------------------------------------
/** Esquema + contenido de cada tabla (huella), para comparar antes/despues. */
function fingerprint(database: DatabaseSync): Record<string, { sql: string; rows: number; hash: string }> {
  const tables = database.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{ name: string; sql: string }>
  return Object.fromEntries(tables.map(table => {
    const rows = database.prepare(`SELECT * FROM "${table.name}" ORDER BY rowid`).all()
    return [table.name, { sql: table.sql, rows: rows.length, hash: createHash('sha256').update(JSON.stringify(rows)).digest('hex') }]
  }))
}

test('migracion sobre una base existente con datos: agrega lo de la etapa 2 sin tocar nada de lo que habia, y correrla otra vez no cambia nada', () => {
  const file = path.join(temp, 'existente.db')
  const database = new DatabaseSync(file)
  try {
    database.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE chat_sessions (id TEXT PRIMARY KEY, title TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE chat_messages (id TEXT PRIMARY KEY, chat_id TEXT NOT NULL, role TEXT NOT NULL, text TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE task_runs (id TEXT PRIMARY KEY, chat_id TEXT NOT NULL, engine_json TEXT NOT NULL, lifecycle TEXT NOT NULL, started_at TEXT NOT NULL, ended_at TEXT);
      CREATE TABLE run_events (run_id TEXT NOT NULL, seq INTEGER NOT NULL, at TEXT NOT NULL, kind TEXT NOT NULL, payload_json TEXT NOT NULL, PRIMARY KEY (run_id, seq));
      INSERT INTO chat_sessions VALUES ('c1', 'Chat', '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z');
      INSERT INTO chat_messages VALUES ('m1', 'c1', 'user', 'hola', '2026-11-01T00:00:01.000Z'), ('m2', 'c1', 'assistant', 'que tal', '2026-11-01T00:00:02.000Z');
      INSERT INTO task_runs VALUES ('run_1', 'c1', '{"runtime":"x"}', 'terminado', '2026-11-01T00:00:01.000Z', '2026-11-01T00:00:03.000Z');
      INSERT INTO run_events VALUES ('run_1', 1, '2026-11-01T00:00:01.000Z', 'run_started', '{}');
    `)
    const before = fingerprint(database)

    migrateTaskSchema(database)
    const first = fingerprint(database)
    for (const table of ['chat_sessions', 'chat_messages', 'run_events']) {
      assert.deepEqual(first[table], before[table], `${table}: esquema y contenido intactos`)
    }
    const columns = (database.prepare('PRAGMA table_info(task_runs)').all() as Array<{ name: string }>).map(c => c.name)
    assert.deepEqual(columns, ['id', 'chat_id', 'engine_json', 'lifecycle', 'started_at', 'ended_at', ...TASK_RUN_STAGE2_COLUMNS])
    assert.deepEqual(database.prepare('SELECT * FROM task_runs').all().map(row => ({ ...row })), [{
      id: 'run_1', chat_id: 'c1', engine_json: '{"runtime":"x"}', lifecycle: 'terminado', started_at: '2026-11-01T00:00:01.000Z', ended_at: '2026-11-01T00:00:03.000Z',
      task_id: null, usage_json: null, error_json: null, workspace_before_json: null, workspace_after_json: null
    }], 'la fila existente queda igual; las columnas nuevas, vacias')
    assert.ok(first.tasks && first.task_checks, 'tablas nuevas creadas')

    migrateTaskSchema(database)
    assert.deepEqual(fingerprint(database), first, 'idempotente: la segunda vez no cambia nada')
  } finally {
    database.close()
  }

  const empty = new DatabaseSync(path.join(temp, 'sin-ejecuciones.db'))
  try {
    assert.throws(() => migrateTaskSchema(empty), /falta la tabla task_runs/)
    assert.equal((empty.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name = 'tasks'").get() as { n: number }).n, 0, 'no dejo nada a medias')
  } finally {
    empty.close()
  }
})

test('alta y lectura por el camino real (chat-store abre la base y migra): valida antes de guardar', () => {
  assert.ok(fingerprint(getChatDatabase()).tasks, 'la base de la app ya tiene la tabla tasks')
  const task = createTask({ title: '  Exportar  ', contract: valid(), originChatId: 'chat-1' })
  assert.match(task.id, /^task_[0-9a-f-]{36}$/)
  assert.equal(task.title, 'Exportar')
  assert.equal(task.evidenceState, 'propuesto')
  assert.deepEqual(task.contract, valid(), 'el pedido vuelve tal cual')
  assert.equal(task.originChatId, 'chat-1')
  assert.deepEqual(getTask(task.id), task)

  const before = listTasks().length
  assert.throws(() => createTask({ title: '', contract: { ...valid(), objective: '' } }), /Falta el titulo[\s\S]*Falta el objetivo/)
  assert.equal(listTasks().length, before, 'una tarea invalida no se guarda')
  const second = createTask({ title: 'Otra', contract: valid() })
  assert.deepEqual(listTasks().map(t => t.id).slice(0, 2), [second.id, task.id], 'la mas reciente primero')
  assert.equal(getTask('task_inexistente'), null)
})
