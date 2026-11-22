// Q1 (docs/_experiments/cubic-interface/Q1.md): servidor MCP de Q para Claude Code. Solo expone la memoria personal
// (buscar, recordar, olvidar) y, desde Q2, el taller (ver los paneles, delegar); cada llamada la ejecuta Amatista por el pipe de aprobaciones, con el mismo
// ToolRegistry.execute() que por API (rol 'q' tomado del chat vivo, confirmacion del usuario para guardar u olvidar).
// Bundle aparte (out/main/mcp-q-server.cjs) para que el chat de Q no vea ninguna herramienta del taller.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import { connect } from 'node:net'

const panelId = process.env.AMATISTA_PANEL_ID?.trim() ?? ''
const pipePath = process.env.AMATISTA_MCP_PIPE?.trim() ?? ''

interface QToolResponse { ok: boolean; text?: string; error?: string }

function callPipe(name: string, args: Record<string, unknown>): Promise<QToolResponse> {
  if (!pipePath || !panelId) return Promise.resolve({ ok: false, error: 'Este servidor lo lanza Amatista; no se puede usar a mano.' })
  return new Promise(resolve => {
    const socket = connect(pipePath)
    let buffer = ''
    socket.on('connect', () => socket.write(JSON.stringify({ panelId, action: 'qTool', name, args }) + '\n'))
    socket.on('data', chunk => {
      buffer += chunk.toString('utf8')
      const index = buffer.indexOf('\n')
      if (index === -1) return
      socket.end()
      try {
        resolve(JSON.parse(buffer.slice(0, index)) as QToolResponse)
      } catch {
        resolve({ ok: false, error: 'Respuesta ilegible de Amatista.' })
      }
    })
    socket.on('error', error => resolve({ ok: false, error: `No se pudo hablar con Amatista: ${error.message}` }))
  })
}

async function run(name: string, args: Record<string, unknown>): Promise<{ content: Array<{ type: 'text'; text: string }>; isError: boolean }> {
  const result = await callPipe(name, args)
  return { content: [{ type: 'text', text: result.text ?? result.error ?? 'Sin respuesta.' }], isError: !result.ok }
}

const server = new McpServer({ name: 'amatista-q', version: '1.0.0' })

server.tool(
  'q_buscar_memoria',
  'Busca en tu memoria personal del usuario (recuerdos de conversaciones anteriores) y devuelve los mas relevantes con su id. Solo lectura.',
  { consulta: z.string().describe('Palabras clave de lo que buscas.') },
  async ({ consulta }) => run('q_buscar_memoria', { consulta })
)

server.tool(
  'q_recordar',
  'Guarda UN recuerdo en tu memoria personal del usuario (el usuario lo confirma en un dialogo). Una idea por recuerdo, en tercera persona y corta. Nunca contraseñas, keys, tokens, tarjetas ni documentos: se rechazan.',
  {
    texto: z.string().describe('El recuerdo, en una o dos frases (hasta 500 caracteres).'),
    tipo: z.enum(['preferencia', 'dato', 'persona', 'proyecto', 'otro']).optional().describe('Tipo de recuerdo.')
  },
  async ({ texto, tipo }) => run('q_recordar', { texto, ...(tipo ? { tipo } : {}) })
)

server.tool(
  'q_olvidar',
  'Borra un recuerdo por su id (m_...). El usuario confirma el borrado.',
  { id: z.string().describe('Id del recuerdo (m_...).') },
  async ({ id }) => run('q_olvidar', { id })
)

server.tool(
  'q_ver_taller',
  'Lista los paneles abiertos del taller (numerados, con su proyecto, modelo y si estan libres). Solo lectura. Usala antes de q_delegar.',
  {},
  async () => run('q_ver_taller', {})
)

server.tool(
  'q_delegar',
  'Le pasa un pedido a un panel del taller y espera su respuesta. El usuario aprueba cada delegacion viendo el pedido exacto; el panel trabaja con sus propias aprobaciones. Pedido autocontenido, sin credenciales; resumi la respuesta.',
  {
    destino: z.string().describe('Numero del panel segun q_ver_taller, o el titulo exacto de un chat.'),
    pedido: z.string().describe('El pedido completo para el panel, tal como lo va a recibir.')
  },
  async ({ destino, pedido }) => run('q_delegar', { destino, pedido })
)

void server.connect(new StdioServerTransport())
