// Banco de pruebas, L1 (docs/_experiments/banco-de-pruebas/L1.md): la cuarentena de muestras.
//
// - Una muestra entra SOLO por un archivo que eligio el usuario (dialogo de main; el agente nunca elige la ruta).
// - En la PC se guarda unicamente CIFRADA: nunca se escribe una copia en claro. Se lee el original dos veces (hash y
//   cifrado) y se escribe `<sha256>.amlab`.
// - Formato AMLAB1: "AMLAB1" | IV (16) | AES-256-CBC con PKCS7 | HMAC-SHA256 (32) sobre todo lo anterior (cifrar y
//   despues autenticar). No es AES-GCM porque el PowerShell 5.1 de la VM (.NET Framework) no lo trae.
// - Claves al azar por muestra (32 de cifrado + 32 de HMAC), protegidas con safeStorage (DPAPI del usuario) en el
//   indice. Sin safeStorage no se importa nada (falla cerrado).
// - Solo se descifra dentro de la VM (lab-agent.ts). `decryptSampleBuffer` existe para las pruebas: devuelve memoria,
//   no escribe nada.
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'
import { safeStorage } from 'electron'
import { getAppDataSubdir } from './app-paths'
import { isSha256, MAX_SAMPLE_BYTES, sanitizeSampleName, type LabSample } from '../shared/lab'

export const AMLAB_MAGIC = Buffer.from('AMLAB1', 'ascii')
const IV_BYTES = 16
const MAC_BYTES = 32

export interface SampleKeys {
  enc: Buffer
  mac: Buffer
}

/** Como se protegen las claves en el indice. Por defecto, safeStorage; las pruebas pasan uno propio. */
export interface KeyProtector {
  available(): boolean
  protect(plain: Buffer): Buffer
  unprotect(sealed: Buffer): Buffer
}

export const safeStorageProtector: KeyProtector = {
  available: () => safeStorage.isEncryptionAvailable(),
  protect: plain => safeStorage.encryptString(plain.toString('base64')),
  unprotect: sealed => Buffer.from(safeStorage.decryptString(sealed), 'base64')
}

interface IndexEntry extends LabSample {
  /** enc||mac (64 bytes), protegido con el KeyProtector, en base64. */
  sealedKeys: string
}

interface QuarantineIndex {
  version: 1
  samples: IndexEntry[]
}

export interface QuarantineOptions {
  dir?: string
  protector?: KeyProtector
}

export function quarantineDir(): string {
  return getAppDataSubdir('lab', 'muestras')
}

function indexPath(dir: string): string {
  return path.join(dir, 'muestras.json')
}

export function samplePath(sha256: string, dir = quarantineDir()): string {
  if (!isSha256(sha256)) throw new Error('id de muestra invalido')
  return path.join(dir, `${sha256}.amlab`)
}

function readIndex(dir: string): QuarantineIndex {
  try {
    const parsed = JSON.parse(readFileSync(indexPath(dir), 'utf8')) as QuarantineIndex
    if (parsed.version === 1 && Array.isArray(parsed.samples)) return parsed
  } catch {
    // sin indice todavia
  }
  return { version: 1, samples: [] }
}

function writeIndex(dir: string, index: QuarantineIndex): void {
  const file = indexPath(dir)
  const tmp = `${file}.tmp-${process.pid}`
  writeFileSync(tmp, JSON.stringify(index, null, 2))
  renameSync(tmp, file)
}

async function hashFile(file: string): Promise<string> {
  const hash = createHash('sha256')
  await pipeline(createReadStream(file), hash)
  return hash.digest('hex')
}

/** Cifra `source` en `target` con formato AMLAB1 (en streaming: la muestra nunca queda entera en memoria). */
export async function encryptSampleFile(source: string, target: string, keys: SampleKeys): Promise<void> {
  const iv = randomBytes(IV_BYTES)
  const cipher = createCipheriv('aes-256-cbc', keys.enc, iv)
  const mac = createHmac('sha256', keys.mac)
  const out = createWriteStream(target, { flags: 'wx' })
  const write = (chunk: Buffer): Promise<void> => new Promise((resolve, reject) => out.write(chunk, error => (error ? reject(error) : resolve())))
  try {
    for (const head of [AMLAB_MAGIC, iv]) {
      mac.update(head)
      await write(head)
    }
    for await (const chunk of createReadStream(source)) {
      const encrypted = cipher.update(chunk as Buffer)
      if (encrypted.length > 0) {
        mac.update(encrypted)
        await write(encrypted)
      }
    }
    const last = cipher.final()
    mac.update(last)
    await write(last)
    await write(mac.digest())
    await new Promise<void>((resolve, reject) => out.end((error?: Error | null) => (error ? reject(error) : resolve())))
  } catch (error) {
    out.destroy()
    rmSync(target, { force: true })
    throw error
  }
}

/** Solo para pruebas y verificacion: devuelve la muestra en claro EN MEMORIA, despues de comprobar el HMAC. */
export function decryptSampleBuffer(data: Buffer, keys: SampleKeys): Buffer {
  if (data.length < AMLAB_MAGIC.length + IV_BYTES + MAC_BYTES || !data.subarray(0, AMLAB_MAGIC.length).equals(AMLAB_MAGIC)) {
    throw new Error('no es un archivo AMLAB1')
  }
  const body = data.subarray(0, data.length - MAC_BYTES)
  const expected = createHmac('sha256', keys.mac).update(body).digest()
  if (!timingSafeEqual(expected, data.subarray(data.length - MAC_BYTES))) throw new Error('HMAC invalido: el archivo fue alterado')
  const iv = data.subarray(AMLAB_MAGIC.length, AMLAB_MAGIC.length + IV_BYTES)
  const decipher = createDecipheriv('aes-256-cbc', keys.enc, iv)
  return Buffer.concat([decipher.update(body.subarray(AMLAB_MAGIC.length + IV_BYTES)), decipher.final()])
}

function publicEntry(entry: IndexEntry): LabSample {
  return { sha256: entry.sha256, name: entry.name, size: entry.size, importedAt: entry.importedAt }
}

export function listSamples(options: QuarantineOptions = {}): LabSample[] {
  const dir = options.dir ?? quarantineDir()
  return readIndex(dir).samples.filter(entry => existsSync(samplePath(entry.sha256, dir))).map(publicEntry)
}

export function sampleKeys(sha256: string, options: QuarantineOptions = {}): SampleKeys {
  const dir = options.dir ?? quarantineDir()
  const protector = options.protector ?? safeStorageProtector
  const entry = readIndex(dir).samples.find(item => item.sha256 === sha256)
  if (!entry) throw new Error('la muestra no esta en la cuarentena')
  const keys = protector.unprotect(Buffer.from(entry.sealedKeys, 'base64'))
  if (keys.length !== 64) throw new Error('las claves de la muestra no se pueden leer')
  return { enc: keys.subarray(0, 32), mac: keys.subarray(32) }
}

/** Importa una muestra elegida por el usuario. Si ya estaba (mismo SHA-256), devuelve la existente. */
export async function importSample(source: string, options: QuarantineOptions = {}): Promise<LabSample> {
  const dir = options.dir ?? quarantineDir()
  const protector = options.protector ?? safeStorageProtector
  if (!protector.available()) throw new Error('No hay cifrado del sistema (safeStorage): no se importan muestras.')
  mkdirSync(dir, { recursive: true })
  const info = statSync(source)
  if (!info.isFile()) throw new Error('no es un archivo')
  if (info.size > MAX_SAMPLE_BYTES) throw new Error(`la muestra supera ${MAX_SAMPLE_BYTES} bytes`)
  const sha256 = await hashFile(source)
  const index = readIndex(dir)
  const existing = index.samples.find(entry => entry.sha256 === sha256)
  const target = samplePath(sha256, dir)
  if (existing && existsSync(target)) return publicEntry(existing)
  const enc = randomBytes(32)
  const mac = randomBytes(32)
  const tmp = `${target}.tmp-${process.pid}`
  rmSync(tmp, { force: true })
  await encryptSampleFile(source, tmp, { enc, mac })
  // El original pudo cambiar entre la lectura del hash y la del cifrado: se vuelve a hashear.
  if ((await hashFile(source)) !== sha256) {
    rmSync(tmp, { force: true })
    throw new Error('la muestra cambio mientras se importaba')
  }
  renameSync(tmp, target)
  const entry: IndexEntry = {
    sha256,
    name: sanitizeSampleName(path.basename(source)),
    size: info.size,
    importedAt: new Date().toISOString(),
    sealedKeys: protector.protect(Buffer.concat([enc, mac])).toString('base64')
  }
  writeIndex(dir, { version: 1, samples: [...index.samples.filter(item => item.sha256 !== sha256), entry] })
  return publicEntry(entry)
}

export function removeSample(sha256: string, options: QuarantineOptions = {}): void {
  const dir = options.dir ?? quarantineDir()
  rmSync(samplePath(sha256, dir), { force: true })
  const index = readIndex(dir)
  writeIndex(dir, { version: 1, samples: index.samples.filter(entry => entry.sha256 !== sha256) })
}
