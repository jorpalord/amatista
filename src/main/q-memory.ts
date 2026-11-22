// Q1 (docs/_experiments/cubic-interface/Q1.md): memoria personal de Q. Vive en la misma base de los chats
// (amatista.db, en D:), con busqueda de texto completo (FTS5, sin tildes). Nada sale de la PC desde aca: solo los
// recuerdos relevantes viajan dentro del contexto de Q, al proveedor que el usuario eligio para Q.
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { getChatDatabase } from './chat-store'
import {
  ftsQuery,
  isQMemoryKind,
  MAX_MEMORIES,
  MAX_MEMORY_CHARS,
  memoryKey,
  RELEVANT_MEMORY_LIMIT,
  secretReason,
  type QMemoryItem,
  type QMemoryKind
} from '../shared/q-assistant'

let schemaReady: DatabaseSync | null = null

function memoryDb(): DatabaseSync {
  const db = getChatDatabase()
  if (schemaReady === db) return db
  db.exec(`
    CREATE TABLE IF NOT EXISTS q_memory (
      id TEXT PRIMARY KEY,
      text TEXT NOT NULL,
      kind TEXT NOT NULL,
      norm_key TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      last_used_at TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS q_memory_norm_key ON q_memory(norm_key);
    CREATE VIRTUAL TABLE IF NOT EXISTS q_memory_fts USING fts5(id UNINDEXED, text, tokenize = 'unicode61 remove_diacritics 2');
  `)
  schemaReady = db
  return db
}

interface MemoryRow {
  id: string
  text: string
  kind: string
  created_at: string
  updated_at: string
  last_used_at: string | null
}

function toItem(row: MemoryRow): QMemoryItem {
  return {
    id: row.id,
    text: row.text,
    kind: isQMemoryKind(row.kind) ? row.kind : 'otro',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastUsedAt: row.last_used_at
  }
}

const COLUMNS = 'id, text, kind, created_at, updated_at, last_used_at'

export class QMemoryError extends Error {}

/** Avisos de cambio (para refrescar la vista de memoria cuando Q guarda u olvida algo). */
const changeListeners = new Set<() => void>()
export function onMemoryChanged(listener: () => void): () => void {
  changeListeners.add(listener)
  return () => changeListeners.delete(listener)
}
function notifyChanged(): void {
  for (const listener of changeListeners) {
    try {
      listener()
    } catch {
      // un oyente roto no frena el guardado
    }
  }
}

/** Valida un texto de recuerdo: no vacio, corto y sin credenciales. Devuelve el texto limpio. */
export function validateMemoryText(raw: unknown): string {
  const text = typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim() : ''
  if (!text) throw new QMemoryError('El recuerdo esta vacio.')
  if (text.length > MAX_MEMORY_CHARS) throw new QMemoryError(`Un recuerdo es una idea corta (hasta ${MAX_MEMORY_CHARS} caracteres).`)
  const secret = secretReason(text)
  if (secret) throw new QMemoryError(`No se guarda: ${secret}. La memoria de Q nunca guarda credenciales ni datos de pago.`)
  return text
}

export function listMemories(): QMemoryItem[] {
  return (memoryDb().prepare(`SELECT ${COLUMNS} FROM q_memory ORDER BY updated_at DESC`).all() as unknown as MemoryRow[]).map(toItem)
}

export function countMemories(): number {
  return Number((memoryDb().prepare('SELECT COUNT(*) AS n FROM q_memory').get() as { n: number }).n)
}

export function getMemory(id: string): QMemoryItem | null {
  const row = memoryDb().prepare(`SELECT ${COLUMNS} FROM q_memory WHERE id = ?`).get(id) as MemoryRow | undefined
  return row ? toItem(row) : null
}

/** Busqueda por relevancia (BM25 de FTS5). Sin terminos utiles, nada. */
export function searchMemories(query: string, limit = RELEVANT_MEMORY_LIMIT): QMemoryItem[] {
  const match = ftsQuery(query)
  if (!match) return []
  const db = memoryDb()
  const rows = db.prepare(`
    SELECT m.id, m.text, m.kind, m.created_at, m.updated_at, m.last_used_at
    FROM q_memory_fts f JOIN q_memory m ON m.id = f.id
    WHERE q_memory_fts MATCH ?
    ORDER BY bm25(q_memory_fts), m.updated_at DESC
    LIMIT ?
  `).all(match, Math.max(1, Math.min(50, limit))) as unknown as MemoryRow[]
  return rows.map(toItem)
}

/**
 * Los recuerdos que se le pasan a Q para un mensaje: los mas relevantes y, si son pocos, completa con los ultimos
 * actualizados (preferencias generales que no comparten palabras con el mensaje). Marca su ultimo uso.
 */
export function relevantMemories(message: string, limit = RELEVANT_MEMORY_LIMIT): QMemoryItem[] {
  const found = searchMemories(message, limit)
  const fill = Math.min(limit, 5) - found.length
  if (fill > 0) {
    const seen = new Set(found.map(item => item.id))
    const recent = (memoryDb().prepare(`SELECT ${COLUMNS} FROM q_memory ORDER BY updated_at DESC LIMIT ?`).all(limit) as unknown as MemoryRow[])
      .map(toItem)
      .filter(item => !seen.has(item.id))
    found.push(...recent.slice(0, fill))
  }
  if (found.length > 0) {
    const now = new Date().toISOString()
    const touch = memoryDb().prepare('UPDATE q_memory SET last_used_at = ? WHERE id = ?')
    for (const item of found) touch.run(now, item.id)
  }
  return found
}

export interface SaveResult {
  item: QMemoryItem
  /** Ya existia un recuerdo igual (sin contar mayusculas, tildes ni puntuacion): no se duplica. */
  duplicate: boolean
}

export function saveMemory(rawText: unknown, rawKind: unknown): SaveResult {
  const text = validateMemoryText(rawText)
  const kind: QMemoryKind = isQMemoryKind(rawKind) ? rawKind : 'otro'
  const key = memoryKey(text)
  const db = memoryDb()
  const existing = db.prepare(`SELECT ${COLUMNS} FROM q_memory WHERE norm_key = ?`).get(key) as MemoryRow | undefined
  if (existing) return { item: toItem(existing), duplicate: true }
  if (countMemories() >= MAX_MEMORIES) throw new QMemoryError(`La memoria de Q llego al tope (${MAX_MEMORIES}). Borra recuerdos viejos antes de agregar mas.`)
  const id = `m_${randomUUID().slice(0, 8)}`
  const now = new Date().toISOString()
  db.exec('BEGIN')
  try {
    db.prepare('INSERT INTO q_memory (id, text, kind, norm_key, created_at, updated_at, last_used_at) VALUES (?, ?, ?, ?, ?, ?, NULL)').run(id, text, kind, key, now, now)
    db.prepare('INSERT INTO q_memory_fts (id, text) VALUES (?, ?)').run(id, text)
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
  notifyChanged()
  return { item: getMemory(id)!, duplicate: false }
}

export function updateMemory(id: string, rawText: unknown, rawKind: unknown): QMemoryItem {
  const current = getMemory(id)
  if (!current) throw new QMemoryError('Ese recuerdo ya no existe.')
  const text = validateMemoryText(rawText)
  const kind: QMemoryKind = isQMemoryKind(rawKind) ? rawKind : current.kind
  const key = memoryKey(text)
  const db = memoryDb()
  const clash = db.prepare('SELECT id FROM q_memory WHERE norm_key = ? AND id <> ?').get(key, id)
  if (clash) throw new QMemoryError('Ya hay otro recuerdo igual.')
  db.exec('BEGIN')
  try {
    db.prepare('UPDATE q_memory SET text = ?, kind = ?, norm_key = ?, updated_at = ? WHERE id = ?').run(text, kind, key, new Date().toISOString(), id)
    db.prepare('DELETE FROM q_memory_fts WHERE id = ?').run(id)
    db.prepare('INSERT INTO q_memory_fts (id, text) VALUES (?, ?)').run(id, text)
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
  notifyChanged()
  return getMemory(id)!
}

export function deleteMemory(id: string): boolean {
  const db = memoryDb()
  db.exec('BEGIN')
  try {
    const removed = Number(db.prepare('DELETE FROM q_memory WHERE id = ?').run(id).changes) > 0
    db.prepare('DELETE FROM q_memory_fts WHERE id = ?').run(id)
    db.exec('COMMIT')
    if (removed) notifyChanged()
    return removed
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}
