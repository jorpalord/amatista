// Tipos de vosk-browser 0.0.8 que usa Amatista (VZ5, WakeWord.tsx). El archivo vosk.js es UMD: el build de la app lo
// envuelve como CommonJS (la API sale como export por defecto); cargado como ESM deja `Vosk` en globalThis. Ver
// NOTICE.md y loadModel() en WakeWord.tsx.
export interface VoskApi {
  createModel(modelUrl: string, logLevel?: number): Promise<VoskModel>
}
declare const vosk: VoskApi
export default vosk
export declare function createModel(modelUrl: string, logLevel?: number): Promise<VoskModel>

declare global {
  interface VoskRecognizerResultMessage {
    event: 'result'
    recognizerId: string
    result: { text: string; result?: Array<{ conf: number; start: number; end: number; word: string }> }
  }
  interface VoskRecognizerPartialMessage {
    event: 'partialresult'
    recognizerId: string
    result: { partial: string }
  }
  interface VoskRecognizerErrorMessage {
    event: 'error'
    recognizerId?: string
    error: string
  }
  type VoskRecognizerMessage = VoskRecognizerResultMessage | VoskRecognizerPartialMessage | VoskRecognizerErrorMessage

  interface VoskKaldiRecognizer {
    id: string
    on(event: 'result' | 'partialresult' | 'error', listener: (message: VoskRecognizerMessage) => void): void
    acceptWaveformFloat(buffer: Float32Array, sampleRate: number): void
    retrieveFinalResult(): void
    remove(): void
  }

  interface VoskModel {
    readonly ready: boolean
    KaldiRecognizer: new (sampleRate: number, grammar?: string) => VoskKaldiRecognizer
    on(event: 'load' | 'error', listener: (message: { event: string; result?: boolean; error?: string }) => void): void
    terminate(): void
  }

  // eslint-disable-next-line no-var
  var Vosk: VoskApi | undefined
}
