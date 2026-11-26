// Voz, VZ2 (docs/_experiments/cubic-interface/VZ2.md): resumen hablado de una respuesta larga.
//
// - Lo hace el modelo barato elegido en Configuracion (el de compactacion), sin ningun otro respaldo: si no hay uno,
//   el renderer lee un extracto local. Nunca se elige otra conexion por su cuenta.
// - Al modelo le llega solo la prosa de la respuesta, con tope: el codigo, los diffs, las tablas y las URLs no salen.
//   main lo recorta otra vez aunque el renderer mande el Markdown entero.
// - El chat de Q no sale a otro modelo (su texto puede repetir la memoria personal): siempre extracto local.
// - El consumo queda registrado aparte (aux_usage, `voice-summary`) en la ultima ejecucion del chat, como la
//   compactacion (E4.1), y con precio si la conexion es por API key (E4.3).
import { callCompactionModel, resolveConfiguredCompactionModel, type CompactionSettings } from './compaction-engine'
import type { UsageBreakdown } from './api-agent-runtime'
import { listRunsForChat, recordOnStoredRun } from './run-store'
import { usageFromAuxiliaryCalls } from './usage'
import { priceUsage } from './price-table'
import { isQChat } from '../shared/q-assistant'
import { isLabChat } from '../shared/lab-assistant'
import { SUMMARY_SYSTEM_PROMPT, summaryRequestText, type VoiceSummaryResult } from '../shared/voice-conversation'

export async function summarizeForSpeech(params: { chatId: string; markdown: string; settings: CompactionSettings }): Promise<VoiceSummaryResult> {
  if (isQChat(params.chatId)) return { ok: false, code: 'private', error: 'El chat de Q no sale a otro modelo.' }
  if (isLabChat(params.chatId)) return { ok: false, code: 'private', error: 'El chat del analista del laboratorio no sale a otro modelo.' }
  const text = summaryRequestText(params.markdown)
  if (!text) return { ok: false, code: 'empty', error: 'No hay texto para resumir.' }
  const target = resolveConfiguredCompactionModel(params.settings)
  if (!target) return { ok: false, code: 'no-model', error: 'No hay un modelo barato elegido en Configuración.' }
  const { provider, model } = target
  const started = Date.now()
  const responses: Array<UsageBreakdown | undefined> = []
  let kind: string = model.runtime
  let failed = false
  try {
    const summary = await callCompactionModel(provider, model, SUMMARY_SYSTEM_PROMPT, text, (apiKind, usage) => {
      kind = apiKind
      responses.push(usage)
    })
    return { ok: true, summary, providerName: provider.name }
  } catch (error) {
    failed = true
    return { ok: false, code: 'failed', error: `El resumen falló: ${error instanceof Error ? error.message : String(error)}` }
  } finally {
    const runId = listRunsForChat(params.chatId).at(-1)?.id
    if (runId) {
      recordOnStoredRun(runId, 'aux_usage', {
        purpose: 'voice-summary',
        providerId: provider.id,
        modelId: model.id,
        runtime: model.runtime,
        responses: responses.length,
        durationMs: Date.now() - started,
        ...(failed ? { failed: true } : {}),
        usage: priceUsage(usageFromAuxiliaryCalls('voice-summary', kind, responses), {
          authMode: provider.authMode, providerType: provider.type, runtime: model.runtime, model: model.model
        })
      })
    }
  }
}
