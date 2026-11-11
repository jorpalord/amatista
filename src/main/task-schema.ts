// E2.1 (docs/_arch/evolucion/CONTRACT_E2_TAREAS_CON_EVIDENCIA.md §3): esquema de las tareas con evidencia. Separado
// de task-store.ts a proposito: chat-store.ts lo llama al abrir la base, y task-store.ts usa chat-store.ts (sin este
// archivo aparte habria un ciclo de imports).
//
// Mismo mecanismo de migracion que el resto de la base (contrato E2 §3: no se introduce un segundo sistema):
// CREATE TABLE IF NOT EXISTS + ALTER TABLE ... ADD COLUMN. A diferencia de los ALTER en try/catch de chat-store.ts,
// aca cada columna se agrega SOLO si falta (PRAGMA table_info): idempotente sin tragarse errores reales. Todo en una
// transaccion: si algo falla, la base queda como estaba.
//
// Regla: nunca toca las tablas existentes salvo para AGREGAR columnas (nullable, sin valor: las filas existentes no
// cambian): a task_runs las de la etapa 2, y a tasks las que se sumaron despues de crearla (E2.2).
import type { DatabaseSync } from 'node:sqlite'

/** Columnas que la etapa 2 agrega a task_runs (nacida en E1.3). */
export const TASK_RUN_STAGE2_COLUMNS = ['task_id', 'usage_json', 'error_json', 'workspace_before_json', 'workspace_after_json'] as const

/** E2.2: columnas que se sumaron a `tasks` despues de crearla (una base creada con E2.1 no las tiene). */
export const TASK_LATER_COLUMNS = ['active_chat_id', 'accepted_source'] as const

const columnsOf = (database: DatabaseSync, table: string): string[] =>
  (database.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(column => column.name)

export function migrateTaskSchema(database: DatabaseSync): void {
  const columns = columnsOf(database, 'task_runs')
  if (columns.length === 0) throw new Error('migrateTaskSchema: falta la tabla task_runs (la crea la etapa 1 antes).')
  const missing = TASK_RUN_STAGE2_COLUMNS.filter(column => !columns.includes(column))

  database.exec('BEGIN IMMEDIATE')
  try {
    database.exec(`
      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        origin_chat_id TEXT,
        title TEXT NOT NULL,
        contract_json TEXT NOT NULL,
        evidence_state TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        accepted_at TEXT,
        deleted_at TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_tasks_updated ON tasks(updated_at);

      CREATE TABLE IF NOT EXISTS task_checks (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        run_id TEXT,
        criterion_id TEXT NOT NULL,
        procedure_json TEXT NOT NULL,
        status TEXT NOT NULL,
        exit_code INTEGER,
        output_excerpt TEXT,
        started_at TEXT NOT NULL,
        ended_at TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_task_checks_task ON task_checks(task_id, started_at);
    `)
    for (const column of missing) database.exec(`ALTER TABLE task_runs ADD COLUMN ${column} TEXT`)
    database.exec('CREATE INDEX IF NOT EXISTS idx_task_runs_task ON task_runs(task_id)')
    const taskColumns = columnsOf(database, 'tasks')
    for (const column of TASK_LATER_COLUMNS) {
      if (!taskColumns.includes(column)) database.exec(`ALTER TABLE tasks ADD COLUMN ${column} TEXT`)
    }
    database.exec('CREATE INDEX IF NOT EXISTS idx_tasks_active_chat ON tasks(active_chat_id)')
    database.exec('COMMIT')
  } catch (error) {
    database.exec('ROLLBACK')
    throw error
  }
}
