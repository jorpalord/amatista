// Q2 (docs/_experiments/cubic-interface/Q2.md): Q delega al taller.
// Protege:
// (1) ver el taller: solo paneles abiertos, nunca Q, numerados; un numero se resuelve contra lo que Q vio;
// (2) delegar pide el dialogo duro con el destino y el pedido EXACTO; sin aprobacion no sale nada; nunca credenciales;
//     un panel ocupado, vacio o inexistente se rechaza sin preguntar;
// (3) lo que vuelve a Q tiene tope y le pide resumir; un fallo se explica;
// (4) sin el taller en el contexto (o fuera del chat de Q) falla cerrado;
// (5) de punta a punta (main real, destino falso): el panel recibe el pedido exacto marcado como de Q, el chat de Q
//     recibe una tarjeta con el enlace al panel (no la respuesta completa) y Q recibe la respuesta; Q no se delega a
//     si mismo ni delega sin estar conectado.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { BrowserWindow } from 'electron'
import { attachPanelToChat, getSession, sessionRegistry, setMainWindow, toolRegistry } from '../../src/main/runtime-state'
import { delegateFromQ } from '../../src/main/cross-window-messaging'
import { buildSessionToolContext } from '../../src/main/ipc-agent'
import { ensureChatSession, getChatDatabase, loadChatMessages } from '../../src/main/chat-store'
import { executeQTool, type QWorkshopAccess } from '../../src/main/q-assistant'
import { MAX_DELEGATION_RESULT_CHARS, Q_CHAT_ID, type QWorkshopEntry } from '../../src/shared/q-assistant'
import type { DeepSeekTurnOutcome } from '../../src/main/deepseek-pwa-stream'
import type { ExecuteContext } from '../../src/main/tool-registry'
import type { ModelProfile, ProviderProfile } from '../../src/shared/types'

const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'amatista-q2-'))
process.env.AMATISTA_DEEPSEEK_PWA_THERMOMETER_FILE = path.join(workspace, 'termometro.json')
after(() => fs.rmSync(workspace, { recursive: true, force: true }))

const delivered: Array<{ channel: string; payload: Record<string, unknown> }> = []
setMainWindow({
  isDestroyed: () => false,
  webContents: { isDestroyed: () => false, send: (channel: string, payload: Record<string, unknown>) => { delivered.push({ channel, payload }) } }
} as unknown as BrowserWindow)

// ---- taller falso para las reglas de las herramientas ----
function fakeWorkshop(entries: QWorkshopEntry[], reply: { ok: true; text: string; title: string } | { ok: false; error: string } = { ok: true, text: 'Hecho.', title: 'Proyecto A' }) {
  const calls: Array<{ chatId: string; message: string }> = []
  const access: QWorkshopAccess = {
    list: () => entries.map(entry => ({ ...entry })),
    delegate: async (chatId, message) => {
      calls.push({ chatId, message })
      return reply
    }
  }
  return { access, calls }
}
const entry = (number: number, chatId: string, title: string, extra: Partial<QWorkshopEntry> = {}): QWorkshopEntry =>
  ({ number, chatId, title, workspaceName: 'ws', modelName: 'Modelo X', connected: true, busy: false, ...extra })

function confirmer(answers: boolean[]) {
  const seen: Array<{ title: string; detail: string }> = []
  return { seen, confirm: async (title: string, detail: string) => { seen.push({ title, detail }); return answers.shift() ?? false } }
}

test('ver el taller: paneles numerados con proyecto, modelo y estado', async () => {
  const { access } = fakeWorkshop([entry(1, 'chat-a', 'Proyecto A'), entry(2, 'chat-b', 'Proyecto B', { busy: true, modelName: undefined }), entry(3, 'chat-c', 'Sin conectar', { connected: false, workspaceName: undefined, modelName: undefined })])
  const result = await executeQTool('q_ver_taller', {}, async () => false, access)
  assert.equal(result.ok, true)
  assert.equal(result.output, [
    'Paneles del taller:',
    '1. «Proyecto A» (proyecto ws · Modelo X · libre)',
    '2. «Proyecto B» (proyecto ws · OCUPADO)',
    '3. «Sin conectar» (sin conectar)'
  ].join('\n'))
  const empty = await executeQTool('q_ver_taller', {}, async () => false, fakeWorkshop([]).access)
  assert.match(empty.output, /No hay paneles abiertos/)
})

test('delegar: dialogo duro con destino y pedido exacto; rechazar no envia nada; aprobar envia ese texto', async () => {
  const shop = fakeWorkshop([entry(1, 'chat-a', 'Proyecto A'), entry(2, 'chat-b', 'Proyecto B')], { ok: true, text: 'Hay 3 archivos.', title: 'Proyecto B' })
  await executeQTool('q_ver_taller', {}, async () => false, shop.access)
  const pedido = 'Contá los archivos del proyecto y decime cuáles son.'
  const declined = confirmer([false])
  const no = await executeQTool('q_delegar', { destino: '2', pedido }, declined.confirm, shop.access)
  assert.equal(no.ok, false)
  assert.match(no.output, /no aprobo la delegacion/)
  assert.equal(shop.calls.length, 0, 'sin aprobacion no sale nada')
  assert.equal(declined.seen[0].title, 'Q quiere delegar en «Proyecto B»')
  assert.ok(declined.seen[0].detail.startsWith(`Pedido (asi lo va a recibir el panel):\n\n${pedido}\n\n`))
  assert.match(declined.seen[0].detail, /Q no aprueba nada por vos/)

  const approved = confirmer([true])
  const yes = await executeQTool('q_delegar', { destino: 'Panel 2', pedido: `  ${pedido}  ` }, approved.confirm, shop.access)
  assert.equal(yes.ok, true)
  assert.deepEqual(shop.calls, [{ chatId: 'chat-b', message: pedido }])
  assert.equal(yes.output, 'Respuesta de «Proyecto B» (la completa quedo en ese panel; resumila en pocas lineas):\n\nHay 3 archivos.')
})

test('delegar: inexistente, vacio, demasiado largo, con credenciales u ocupado se rechazan sin preguntar', async () => {
  const shop = fakeWorkshop([entry(1, 'chat-a', 'Proyecto A'), entry(2, 'chat-b', 'Proyecto B', { busy: true })])
  await executeQTool('q_ver_taller', {}, async () => false, shop.access)
  const asked = confirmer([true, true, true, true, true, true])
  const cases: Array<[Record<string, unknown>, RegExp]> = [
    [{ destino: '7', pedido: 'algo' }, /No encontre ese panel/],
    [{ destino: 'Q', pedido: 'algo' }, /No encontre ese panel/],
    [{ destino: '1', pedido: '   ' }, /vacio/],
    [{ destino: '1', pedido: 'x'.repeat(8001) }, /demasiado largo/],
    [{ destino: '1', pedido: 'Usa la key sk-abcdefghijklmnopqrstuvwx para entrar' }, /No se delega: el pedido parece una API key/],
    [{ destino: '2', pedido: 'algo' }, /esta ocupado/]
  ]
  for (const [args, expected] of cases) {
    const result = await executeQTool('q_delegar', args, asked.confirm, shop.access)
    assert.equal(result.ok, false, JSON.stringify(args).slice(0, 60))
    assert.match(result.output, expected)
  }
  assert.equal(asked.seen.length, 0, 'ninguno llega a preguntar')
  assert.equal(shop.calls.length, 0)
})

test('delegar: lo que vuelve a Q tiene tope; un fallo se explica', async () => {
  const long = fakeWorkshop([entry(1, 'chat-a', 'Proyecto A')], { ok: true, text: 'z'.repeat(MAX_DELEGATION_RESULT_CHARS + 500), title: 'Proyecto A' })
  await executeQTool('q_ver_taller', {}, async () => false, long.access)
  const result = await executeQTool('q_delegar', { destino: '1', pedido: 'algo largo' }, confirmer([true]).confirm, long.access)
  assert.ok(result.output.endsWith('\n[...]'))
  assert.ok(result.output.length < MAX_DELEGATION_RESULT_CHARS + 200)
  const failing = fakeWorkshop([entry(1, 'chat-a', 'Proyecto A')], { ok: false, error: 'el panel no respondio' })
  await executeQTool('q_ver_taller', {}, async () => false, failing.access)
  const failed = await executeQTool('q_delegar', { destino: '1', pedido: 'algo' }, confirmer([true]).confirm, failing.access)
  assert.equal(failed.ok, false)
  assert.equal(failed.output, 'La delegacion fallo: el panel no respondio')
})

test('guarda: sin el taller en el contexto, o fuera del chat de Q, falla cerrado', async () => {
  const noShop = await executeQTool('q_delegar', { destino: '1', pedido: 'x' }, async () => true)
  assert.match(noShop.output, /El taller no esta disponible/)
  const base = { workspace, sandbox: 'read-only', sessionId: 'chat-x', confirm: async () => true, hardConfirm: async () => true } as unknown as ExecuteContext
  const notQ = await toolRegistry.execute('q_delegar', { destino: '1', pedido: 'x' }, base)
  assert.match(notQ.output, /solo de Q/)
  const qWithoutShop = await toolRegistry.execute('q_ver_taller', {}, { ...base, assistantRole: 'q' } as ExecuteContext)
  assert.match(qWithoutShop.output, /El taller no esta disponible/)
})

// ---------------------------------------------------------------------------------------------------------------
function outcome(responseText: string): DeepSeekTurnOutcome {
  return { httpStatus: 200, status: 'FINISHED', responseText, thinkText: '', recognized: true, errors: [], networkError: null, cancelledByUser: false, inactivityTimeout: false, unrecognizedSamples: [] }
}
const pwaProvider: ProviderProfile = { id: 'pwa', name: 'DeepSeek PWA (prueba)', type: 'deepseek-pwa', authMode: 'subscription', enabled: true, models: [] }
const pwaModel: ModelProfile = { id: 'pwa-m', providerId: 'pwa', displayName: 'DeepSeek (prueba)', model: 'deepseek-web', runtime: 'deepseek-pwa', enabled: true, capabilities: { tools: true, reasoning: false, vision: false, web: false } }

function connectFakeDestination(chatId: string, reply: string) {
  const sent: string[] = []
  const session = getSession(chatId)
  session.activeRuntime = 'deepseek-pwa'
  session.activeChatId = chatId
  session.activeWorkspace = workspace
  session.sandbox = 'workspace-write'
  session.provider = pwaProvider
  session.model = pwaModel
  session.eventLog = []
  session.pwaRuntime = {
    hasRemoteConversation: () => true,
    async send(text: string, options: { onResponse: (t: string) => void }) {
      sent.push(text)
      options.onResponse(reply)
      return { outcome: outcome(reply), remoteSessionId: '11111111-2222-3333-4444-555555555555', title: null, thinkingEnabledConfirmed: null }
    },
    async cancelTurn() {},
    stop() {},
    setPlacement() {}
  } as unknown as typeof session.pwaRuntime
  return { session, sent }
}

test('de punta a punta: el panel recibe el pedido exacto de Q; Q recibe la respuesta; su chat, una tarjeta con enlace', async () => {
  ensureChatSession({ id: Q_CHAT_ID, title: 'Q', workspacePath: workspace, workspaceName: 'Q' })
  ensureChatSession({ id: 'chat-taller-a', title: 'Proyecto A', workspacePath: workspace, workspaceName: 'ws', providerId: 'pwa', modelId: 'pwa-m', runtime: 'deepseek-pwa' })
  const notConnected = await delegateFromQ({ destinationChatId: 'chat-taller-a', message: 'x' })
  assert.deepEqual(notConnected, { ok: false, error: 'Q no esta conectado.' })

  const q = getSession(Q_CHAT_ID)
  q.activeRuntime = 'openai-chat'
  q.activeChatId = Q_CHAT_ID
  q.activeWorkspace = workspace
  const destination = connectFakeDestination('chat-taller-a', 'El proyecto tiene 3 archivos: a.ts, b.ts y README.md.')
  attachPanelToChat('panel-taller-a', 'chat-taller-a')

  // El taller visto desde Q: el panel abierto, nunca Q (aunque Q tambien tenga panel).
  attachPanelToChat('panel-q', Q_CHAT_ID)
  const listing = buildSessionToolContext(Q_CHAT_ID, q).qWorkshop!.list()
  assert.deepEqual(listing.map(item => [item.number, item.chatId, item.title, item.modelName, item.connected, item.busy]), [[1, 'chat-taller-a', 'Proyecto A', 'DeepSeek (prueba)', true, false]])
  assert.equal(buildSessionToolContext('chat-taller-a', destination.session).qWorkshop, undefined, 'un panel del taller no ve el taller como Q')

  assert.deepEqual(await delegateFromQ({ destinationChatId: Q_CHAT_ID, message: 'x' }), { ok: false, error: 'Q no se delega a si mismo.' })

  delivered.length = 0
  const pedido = 'Contá los archivos del proyecto.'
  const result = await delegateFromQ({ destinationChatId: 'chat-taller-a', message: pedido })
  assert.deepEqual(result, { ok: true, text: 'El proyecto tiene 3 archivos: a.ts, b.ts y README.md.', title: 'Proyecto A' })
  assert.equal(destination.sent.length, 1)
  assert.ok(destination.sent[0].includes(pedido), 'el panel recibe el pedido exacto')

  const db = getChatDatabase()
  const injected = db.prepare("SELECT text FROM chat_messages WHERE chat_id = 'chat-taller-a' AND role = 'user'").all() as Array<{ text: string }>
  assert.ok(injected.some(row => row.text.includes(pedido)), 'queda en el chat del panel, como cualquier pedido')
  const card = db.prepare(`SELECT text, cross_window FROM chat_messages WHERE chat_id = '${Q_CHAT_ID}' AND role = 'assistant'`).all() as Array<{ text: string; cross_window: string }>
  assert.equal(card.length, 1)
  assert.equal(card[0].text, 'Respuesta completa en «Proyecto A».', 'al chat de Q le llega una tarjeta, no la respuesta completa')
  assert.deepEqual(JSON.parse(card[0].cross_window), { direction: 'received', windowLabel: 'Proyecto A', providerType: 'deepseek-pwa', chatId: 'chat-taller-a' })
  assert.ok(delivered.some(event => event.channel === 'chat:incomingMessage'), 'la tarjeta se le manda al panel de Q en vivo')
  const reloaded = loadChatMessages(Q_CHAT_ID).find(message => message.role === 'assistant')
  assert.equal(reloaded?.crossWindow?.chatId, 'chat-taller-a', 'al recargar la app, la tarjeta conserva el enlace al panel')

  // Por la herramienta, con el taller real de main: mismo resultado.
  const ctx = { ...buildSessionToolContext(Q_CHAT_ID, q), hardConfirm: async () => true }
  await toolRegistry.execute('q_ver_taller', {}, ctx)
  const viaTool = await toolRegistry.execute('q_delegar', { destino: '1', pedido: 'Y los tests?' }, ctx)
  assert.equal(viaTool.ok, true, viaTool.output)
  assert.equal(destination.sent.length, 2)
  sessionRegistry.delete('chat-taller-a')
  q.activeRuntime = null
})
