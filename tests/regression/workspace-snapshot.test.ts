// E2.5 (docs/_arch/evolucion/CONTRACT_E2_TAREAS_CON_EVIDENCIA.md §4.3, §6): Amatista mide los cambios de una ejecucion.
// Criterio de cierre: los cambios de un CLI o de Codex (que editan SIN pasar por las tools de Amatista) quedan en la
// evidencia. Repos Git reales en carpetas temporales (identidad de git solo con -c, nunca la configuracion global);
// runTurnForWindow real con un CLI simulado que escribe, borra y commitea directo en disco.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { runTurnForWindow } from '../../src/main/ipc-agent'
import { getSession, sessionRegistry } from '../../src/main/runtime-state'
import { ensureChatSession } from '../../src/main/chat-store'
import { listRunEvents, listRunsForChat } from '../../src/main/run-store'
import { createTask, getTask, setActiveTaskForChat } from '../../src/main/task-store'
import { describeWorkspaceChange, parsePorcelainZ, takeWorkspaceSnapshot } from '../../src/main/workspace-snapshot'
import type { ModelProfile, TaskContract, WorkspaceChange } from '../../src/shared/types'

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'amatista-workspace-snapshot-'))
after(() => fs.rmSync(temp, { recursive: true, force: true }))
const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))
const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-c', 'user.name=Prueba', '-c', 'user.email=prueba@example.invalid', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8' })

/** Repo con README.md, a-borrar.txt y ya-modificado.txt commiteados; ya-modificado.txt y sin-tocar.txt sucios antes. */
function makeRepo(name: string): string {
  const repo = path.join(temp, name)
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true })
  git(repo, 'init', '-q')
  fs.writeFileSync(path.join(repo, 'README.md'), '# Proyecto\n')
  fs.writeFileSync(path.join(repo, 'a-borrar.txt'), 'borrame\n')
  fs.writeFileSync(path.join(repo, 'ya-modificado.txt'), 'version 1\n')
  fs.writeFileSync(path.join(repo, 'sin-tocar.txt'), 'commiteado\n')
  git(repo, 'add', '-A')
  git(repo, 'commit', '-q', '-m', 'inicial')
  fs.writeFileSync(path.join(repo, 'ya-modificado.txt'), 'version 2 (cambio previo, de antes de la ejecucion)\n')
  fs.writeFileSync(path.join(repo, 'sin-tocar.txt'), 'cambio previo que la ejecucion no toca\n')
  return repo
}

const contract = (workspace: string): TaskContract => ({
  objective: 'Agregar el modulo nuevo',
  constraints: [],
  authorizedResources: { workspaces: [workspace] },
  acceptance: [{ id: 'tests', text: 'Los tests pasan', required: true, check: { kind: 'command', command: 'npm test', cwd: 'workspace', timeoutMs: 60_000, expectExitCode: 0 } }],
  evidenceRequired: ['diff']
})

/** Lo que deja agent:connect para un CLI cuyo turno ejecuta `work` en el workspace (edita directo en disco). */
function connectCli(chatId: string, workspace: string, work: () => void | Promise<void>) {
  ensureChatSession({ id: chatId, title: chatId, workspacePath: workspace, workspaceName: path.basename(workspace) })
  const session = getSession(chatId)
  session.activeChatId = chatId
  session.activeWorkspace = workspace
  session.sandbox = 'workspace-write'
  session.eventLog = []
  session.activeRuntime = 'claude'
  session.provider = { id: 'claude', name: 'Claude', type: 'anthropic', authMode: 'subscription', enabled: true, models: [] }
  session.model = { id: 'claude', providerId: 'claude', displayName: 'Claude', model: 'claude', runtime: 'claude-cli', enabled: true, capabilities: { tools: true, reasoning: false, vision: false, web: false } } as ModelProfile
  session.cliRuntime = { send: async () => { await work(); return { text: 'Hecho.' } }, updateMaxTurns() {}, cancelTurn() {}, stop() {} } as unknown as typeof session.cliRuntime
}
const turn = (chatId: string) => runTurnForWindow(chatId, { text: 'hacelo', providerId: 'claude', modelId: 'claude', sandbox: 'workspace-write' })
const changeOf = (chatId: string): WorkspaceChange | undefined =>
  listRunEvents(listRunsForChat(chatId).at(-1)!.id).find(event => event.kind === 'workspace_change')?.payload as unknown as WorkspaceChange | undefined

// ---------------------------------------------------------------------------------------------------------------
test('un CLI edita sin pasar por las tools: los archivos que cambio aparecen en la evidencia, y la tarea queda implementada', async (t) => {
  const chatId = 'chat-e25-cli'
  t.after(() => sessionRegistry.delete(chatId))
  const repo = makeRepo('repo-cli')
  const task = createTask({ title: 'Modulo nuevo', contract: contract(repo) })
  setActiveTaskForChat(chatId, task.id)
  connectCli(chatId, repo, () => {
    fs.writeFileSync(path.join(repo, 'src', 'nuevo.ts'), 'export const x = 1\n')
    fs.appendFileSync(path.join(repo, 'README.md'), '\nNueva seccion.\n')
    fs.writeFileSync(path.join(repo, 'ya-modificado.txt'), 'version 3 (la ejecucion lo vuelve a tocar)\n')
    fs.rmSync(path.join(repo, 'a-borrar.txt'))
  })
  await turn(chatId)

  assert.deepEqual(changeOf(chatId), {
    measured: true,
    changed: true,
    paths: ['README.md', 'a-borrar.txt', 'src/nuevo.ts', 'ya-modificado.txt'],
    headMoved: false,
    partial: false,
    ambiguous: false
  }, 'sin-tocar.txt ya estaba modificado y no se toco: no cuenta; ya-modificado.txt si (cambio su contenido)')
  const [run] = listRunsForChat(chatId)
  assert.equal(run.workspaceBefore?.kind, 'git')
  assert.equal(run.workspaceAfter?.kind, 'git')
  assert.equal(getTask(task.id)!.evidenceState, 'implementado', 'el cambio medido cuenta como trabajo hecho')
  assert.equal(listRunEvents(run.id).filter(event => event.kind === 'file_change').length, 0, 'ninguna tool informo nada: lo vio la medicion')
})

test('un CLI que commitea: HEAD se mueve y los archivos del commit quedan en la evidencia', async (t) => {
  const chatId = 'chat-e25-commit'
  t.after(() => sessionRegistry.delete(chatId))
  const repo = makeRepo('repo-commit')
  setActiveTaskForChat(chatId, createTask({ title: 'Commit', contract: contract(repo) }).id)
  connectCli(chatId, repo, () => {
    fs.writeFileSync(path.join(repo, 'src', 'commiteado.ts'), 'export const y = 2\n')
    git(repo, 'add', 'src/commiteado.ts')
    git(repo, 'commit', '-q', '-m', 'agrega y')
  })
  await turn(chatId)
  const change = changeOf(chatId)!
  assert.equal(change.headMoved, true)
  assert.deepEqual(change.commitPaths, ['src/commiteado.ts'])
  assert.deepEqual(change.paths, ['src/commiteado.ts'], 'el archivo ya no figura en git status (quedo commiteado), pero si en la evidencia')
})

test('un workspace que no es Git: la medicion queda parcial (no medida), sin romper el turno', async (t) => {
  const chatId = 'chat-e25-sin-git'
  t.after(() => sessionRegistry.delete(chatId))
  const folder = path.join(temp, 'sin-git')
  fs.mkdirSync(folder, { recursive: true })
  setActiveTaskForChat(chatId, createTask({ title: 'Sin git', contract: contract(folder) }).id)
  connectCli(chatId, folder, () => { fs.writeFileSync(path.join(folder, 'algo.txt'), 'x') })
  const result = await turn(chatId)
  assert.equal(result.success, true)
  assert.deepEqual(changeOf(chatId), { measured: false, changed: false, paths: [], headMoved: false, partial: true, ambiguous: false })
  assert.equal(listRunsForChat(chatId)[0].workspaceBefore?.kind, 'not-git')
})

test('dos ejecuciones a la vez en el mismo workspace: las dos quedan ambiguas', async (t) => {
  const chats = ['chat-e25-a', 'chat-e25-b']
  t.after(() => { for (const chatId of chats) sessionRegistry.delete(chatId) })
  const repo = makeRepo('repo-concurrente')
  for (const chatId of chats) {
    setActiveTaskForChat(chatId, createTask({ title: chatId, contract: contract(repo) }).id)
    connectCli(chatId, repo, async () => {
      await sleep(200)
      fs.writeFileSync(path.join(repo, `${chatId}.txt`), chatId)
    })
  }
  await Promise.all(chats.map(turn))
  for (const chatId of chats) assert.equal(changeOf(chatId)!.ambiguous, true, `${chatId}: la atribucion no es segura`)

  // Despues, una sola: deja de ser ambigua.
  connectCli('chat-e25-a', repo, () => { fs.writeFileSync(path.join(repo, 'solo.txt'), 'x') })
  await turn('chat-e25-a')
  assert.equal(changeOf('chat-e25-a')!.ambiguous, false)
})

test('un turno sin tarea no se mide (costo): sin fotos ni workspace_change', async (t) => {
  const chatId = 'chat-e25-sin-tarea'
  t.after(() => sessionRegistry.delete(chatId))
  const repo = makeRepo('repo-sin-tarea')
  connectCli(chatId, repo, () => { fs.writeFileSync(path.join(repo, 'x.txt'), 'x') })
  await turn(chatId)
  const [run] = listRunsForChat(chatId)
  assert.equal(run.workspaceBefore, undefined)
  assert.equal(changeOf(chatId), undefined)
})

test('la foto y la comparacion: renombres, nombres con espacios, repo sin commits y archivos sin seguimiento', async () => {
  assert.deepEqual(parsePorcelainZ('R  nuevo nombre.txt\0viejo.txt\0?? carpeta/con espacio.md\0 M src/a.ts\0'), [
    { status: 'R ', path: 'nuevo nombre.txt' },
    { status: '??', path: 'carpeta/con espacio.md' },
    { status: ' M', path: 'src/a.ts' }
  ])

  const empty = path.join(temp, 'repo-vacio')
  fs.mkdirSync(empty, { recursive: true })
  git(empty, 'init', '-q')
  const before = await takeWorkspaceSnapshot(empty)
  assert.equal(before.kind, 'git')
  assert.equal(before.head, null, 'repo sin commits')
  fs.writeFileSync(path.join(empty, 'primero.txt'), 'hola')
  git(empty, 'add', '-A')
  git(empty, 'commit', '-q', '-m', 'primero')
  const afterCommit = await takeWorkspaceSnapshot(empty)
  const change = await describeWorkspaceChange(before, afterCommit, empty, false)
  assert.equal(change.headMoved, true)
  assert.deepEqual(change.commitPaths, ['primero.txt'], 'el primer commit de un repo vacio')

  const same = await describeWorkspaceChange(afterCommit, await takeWorkspaceSnapshot(empty), empty, false)
  assert.equal(same.changed, false, 'sin cambios entre dos fotos: nada')
})
