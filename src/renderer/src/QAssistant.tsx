// Q1 (docs/_experiments/cubic-interface/Q1.md): la mascota Q como asistente personal. El globo de Q (su chat o su
// memoria), el selector de su modelo y la vista "Memoria de Q", donde el usuario ve, edita, borra, agrega y exporta
// todo lo que Q recuerda. La memoria vive en esta PC (amatista.db); nada de esta vista pasa por un modelo.
import { useCallback, useEffect, useMemo, useState, type ReactElement, type ReactNode } from 'react'
import type { AppSettings, ModelProfile, ProviderProfile } from '../../shared/types'
import { isQRuntimeSupported, MAX_MEMORY_CHARS, Q_MEMORY_KINDS, type QMemoryItem, type QMemoryKind } from '../../shared/q-assistant'

export interface QModelOption {
  provider: ProviderProfile
  model: ModelProfile
}

/** Modelos con los que Q puede pensar: habilitados, con herramientas y con un runtime que Amatista controla. */
export function qEligibleModels(providers: ProviderProfile[]): QModelOption[] {
  return providers
    .filter(provider => provider.enabled)
    .flatMap(provider => provider.models
      .filter(model => model.enabled && model.capabilities.tools && isQRuntimeSupported(model.runtime))
      .map(model => ({ provider, model })))
}

export function qModelLabel(option: QModelOption | undefined): string {
  return option ? `${option.provider.name} · ${option.model.displayName || option.model.model}` : 'sin modelo'
}

export function findQModel(settings: AppSettings): QModelOption | undefined {
  return qEligibleModels(settings.providers).find(option => option.provider.id === settings.qProviderId && option.model.id === settings.qModelId)
}

export function QModelPicker({
  settings,
  mutateSettings
}: {
  settings: AppSettings
  mutateSettings: (updater: (current: AppSettings) => AppSettings, save?: boolean) => void
}): ReactElement {
  const options = useMemo(() => qEligibleModels(settings.providers), [settings.providers])
  const value = settings.qProviderId && settings.qModelId ? `${settings.qProviderId}::${settings.qModelId}` : ''
  if (options.length === 0) {
    return (
      <p className="settings-hint q-hint">
        No hay ningún modelo que Q pueda usar. Q necesita una conexión por API (Anthropic, OpenAI, Gemini, OpenRouter,
        Azure) o Claude Code por suscripción, con herramientas. Codex, Antigravity y DeepSeek PWA traen herramientas
        propias que no se pueden limitar a su memoria.
      </p>
    )
  }
  return (
    <label className="voice-field q-model-field">
      Modelo de Q
      <select
        value={value}
        onChange={event => {
          const [providerId, modelId] = event.target.value.split('::')
          mutateSettings(current => ({ ...current, qProviderId: providerId || undefined, qModelId: modelId || undefined }), true)
        }}
      >
        <option value="">Elegir…</option>
        {options.map(option => (
          <option key={`${option.provider.id}::${option.model.id}`} value={`${option.provider.id}::${option.model.id}`}>
            {qModelLabel(option)}
          </option>
        ))}
      </select>
    </label>
  )
}

const KIND_LABEL: Record<QMemoryKind, string> = {
  preferencia: 'Preferencia',
  dato: 'Dato',
  persona: 'Persona',
  proyecto: 'Proyecto',
  otro: 'Otro'
}

function MemoryRow({ item, onError }: { item: QMemoryItem; onError: (text: string) => void }): ReactElement {
  const [editing, setEditing] = useState(false)
  const [text, setText] = useState(item.text)
  const [kind, setKind] = useState<QMemoryKind>(item.kind)
  useEffect(() => {
    if (!editing) {
      setText(item.text)
      setKind(item.kind)
    }
  }, [editing, item.text, item.kind])

  async function save(): Promise<void> {
    const result = await window.universalAgent.qMemoryUpdate(item.id, text, kind)
    if (!result.ok) onError(result.error)
    else setEditing(false)
  }

  async function remove(): Promise<void> {
    if (!window.confirm(`¿Borrar este recuerdo de Q?\n\n«${item.text}»`)) return
    const result = await window.universalAgent.qMemoryDelete(item.id)
    if (!result.ok) onError(result.error)
  }

  return (
    <li className="q-memory-item" data-memory-id={item.id}>
      {editing ? (
        <>
          <textarea value={text} maxLength={MAX_MEMORY_CHARS} onChange={event => setText(event.target.value)} aria-label="Texto del recuerdo" />
          <div className="q-memory-actions">
            <select value={kind} onChange={event => setKind(event.target.value as QMemoryKind)} aria-label="Tipo de recuerdo">
              {Q_MEMORY_KINDS.map(entry => <option key={entry} value={entry}>{KIND_LABEL[entry]}</option>)}
            </select>
            <button onClick={() => void save()}>Guardar</button>
            <button onClick={() => setEditing(false)}>Cancelar</button>
          </div>
        </>
      ) : (
        <>
          <p className="q-memory-text">{item.text}</p>
          <div className="q-memory-meta">
            <span className="q-memory-kind">{KIND_LABEL[item.kind]}</span>
            <span title={`Creado ${new Date(item.createdAt).toLocaleString('es-CR')}`}>
              {item.lastUsedAt ? `Usado ${new Date(item.lastUsedAt).toLocaleDateString('es-CR')}` : 'Sin usar todavía'}
            </span>
            <button onClick={() => setEditing(true)}>Editar</button>
            <button onClick={() => void remove()}>Borrar</button>
          </div>
        </>
      )}
    </li>
  )
}

export function QMemoryView(): ReactElement {
  const [items, setItems] = useState<QMemoryItem[] | null>(null)
  const [filter, setFilter] = useState('')
  const [draft, setDraft] = useState('')
  const [draftKind, setDraftKind] = useState<QMemoryKind>('preferencia')
  const [notice, setNotice] = useState<string | null>(null)

  const refresh = useCallback((): void => {
    void window.universalAgent.qMemoryList().then(setItems).catch(() => setItems([]))
  }, [])
  useEffect(() => {
    refresh()
    return window.universalAgent.onQMemoryChanged(refresh)
  }, [refresh])

  const visible = useMemo(() => {
    const needle = filter.trim().toLowerCase()
    return (items ?? []).filter(item => !needle || item.text.toLowerCase().includes(needle))
  }, [items, filter])

  async function add(): Promise<void> {
    if (!draft.trim()) return
    const result = await window.universalAgent.qMemoryAdd(draft, draftKind)
    if (!result.ok) setNotice(result.error)
    else {
      setDraft('')
      setNotice(null)
    }
  }

  async function exportAll(): Promise<void> {
    const result = await window.universalAgent.qMemoryExport()
    if (result.ok && result.path) setNotice(`Exportada a ${result.path}`)
  }

  return (
    <div className="q-memory">
      <p className="q-memory-intro">
        Lo que Q recuerda de vos. Vive en esta PC; a su modelo solo le llegan los recuerdos relevantes para cada mensaje.
        Q nunca guarda nada sin preguntarte.
      </p>
      <div className="q-memory-toolbar">
        <input type="search" placeholder="Buscar en la memoria" value={filter} onChange={event => setFilter(event.target.value)} aria-label="Buscar en la memoria" />
        <button onClick={() => void exportAll()} disabled={!items?.length}>Exportar</button>
      </div>
      <div className="q-memory-add">
        <input
          type="text"
          placeholder="Agregar un recuerdo (por ejemplo: Prefiere respuestas cortas)"
          value={draft}
          maxLength={MAX_MEMORY_CHARS}
          onChange={event => setDraft(event.target.value)}
          onKeyDown={event => { if (event.key === 'Enter') void add() }}
          aria-label="Nuevo recuerdo"
        />
        <select value={draftKind} onChange={event => setDraftKind(event.target.value as QMemoryKind)} aria-label="Tipo del nuevo recuerdo">
          {Q_MEMORY_KINDS.map(entry => <option key={entry} value={entry}>{KIND_LABEL[entry]}</option>)}
        </select>
        <button onClick={() => void add()} disabled={!draft.trim()}>Agregar</button>
      </div>
      {notice && <p className="q-memory-notice" role="status">{notice}</p>}
      {items === null ? (
        <p className="q-memory-empty">Cargando…</p>
      ) : visible.length === 0 ? (
        <p className="q-memory-empty">{items.length === 0 ? 'Q todavía no recuerda nada. Decile «acordate que…» en el chat.' : 'Ningún recuerdo coincide.'}</p>
      ) : (
        <ul className="q-memory-list" aria-label="Recuerdos de Q">
          {visible.map(item => <MemoryRow key={item.id} item={item} onError={setNotice} />)}
        </ul>
      )}
      <p className="q-memory-count">{items ? `${items.length} recuerdo${items.length === 1 ? '' : 's'}` : ''}</p>
    </div>
  )
}

/** El globo de Q: encabezado con su modelo, pestañas Chat / Memoria y cerrar. El contenido lo pone App. */
export function QDrawer({
  view,
  onViewChange,
  onClose,
  modelLabel,
  busy,
  children
}: {
  view: 'chat' | 'memory'
  onViewChange: (view: 'chat' | 'memory') => void
  onClose: () => void
  modelLabel: string
  busy: boolean
  children: ReactNode
}): ReactElement {
  return (
    <aside
      className="q-drawer"
      role="dialog"
      aria-label="Q, tu asistente personal"
      aria-modal="false"
      onKeyDown={event => {
        // Escape cierra el globo (si nadie lo uso antes: un dictado en curso lo descarta primero).
        if (event.key === 'Escape' && !event.defaultPrevented) {
          event.preventDefault()
          onClose()
        }
      }}
    >
      <header className="q-drawer-header">
        <div className="q-drawer-title">
          <span className={busy ? 'q-drawer-dot busy' : 'q-drawer-dot'} aria-hidden="true" />
          <strong>Q</strong>
          <span className="q-drawer-model" title="Modelo de Q (Configuración > Q)">{modelLabel}</span>
        </div>
        <div className="q-drawer-tabs" role="tablist">
          <button role="tab" aria-selected={view === 'chat'} className={view === 'chat' ? 'active' : ''} onClick={() => onViewChange('chat')}>Chat</button>
          <button role="tab" aria-selected={view === 'memory'} className={view === 'memory' ? 'active' : ''} onClick={() => onViewChange('memory')}>Memoria</button>
        </div>
        <button className="q-drawer-close" aria-label="Cerrar Q" title="Cerrar" onClick={onClose}>×</button>
      </header>
      <div className="q-drawer-body">{children}</div>
    </aside>
  )
}
