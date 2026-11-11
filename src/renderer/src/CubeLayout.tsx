// Espacio cubico, K1 (docs/_experiments/cubic-interface/DISENO_V2_PANELES_Y_XR.md): la escena CSS 3D. Los paneles
// abiertos son las caras laterales (D1); arriba y abajo, vistas del chat de frente (D2): su contenido lo dibuja quien
// usa el cubo (K3, renderInfoFace), el cubo solo dice de que chat son y si estan de frente.
// Las reglas viven en src/shared/spatial-layout.ts (puro, reutilizable en XR); aca solo se dibujan.
//
// La grilla y el cubo comparten la MISMA estructura (escenario > rotor > una ranura por panel > ChatPanel): en la
// grilla, rotor y ranuras usan `display: contents`. Cambiar de vista no vuelve a montar ningun ChatPanel (cada uno
// sigue enganchado a su sesion) -- criterio V11 del diseno.
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent, type ReactNode, type RefObject } from 'react'
import {
  cubeTransform,
  dragOrientation,
  escapeOrientation,
  faceForShortcut,
  faceTransform,
  frontFace,
  INITIAL_ORIENTATION,
  isCubeKeyAllowed,
  isDrag,
  isFaceInteractive,
  LATERAL_FACES,
  layoutFaces,
  orientationForFace,
  reconcileFrontAndFocus,
  rotateRing,
  SHORTCUT_FACES,
  type CubeFace,
  type CubeOrientation
} from '../../shared/spatial-layout'

export interface CubePanel {
  panelId: string
  chatId: string
  title: string
}

export interface CubeView {
  stageRef: RefObject<HTMLDivElement | null>
  /** K4: el rotor, para mover el cubo directo en el DOM mientras se arrastra (sin volver a dibujar React). */
  rotorRef: RefObject<HTMLDivElement | null>
  /** K4: nombre accesible del escenario (en la grilla, nada). */
  stageAria: { role?: 'region'; 'aria-label'?: string }
  stageClassName: string
  stageStyle: CSSProperties | undefined
  stageHandlers: Partial<Record<'onPointerDown' | 'onPointerMove' | 'onPointerUp' | 'onPointerCancel', (event: ReactPointerEvent<HTMLDivElement>) => void>>
  rotorStyle: CSSProperties | undefined
  /** Props de la ranura de un panel (posicion en su cara, y `inert` si no esta de frente). */
  slotProps(index: number): { style?: CSSProperties; inert?: boolean; 'data-face'?: CubeFace; tabIndex?: number; role?: 'group'; 'aria-label'?: string }
  /** El panel esta plano y de frente (escala 1:1): su vista nativa del navegador se puede mostrar. */
  isPanelFlat(index: number): boolean
  /** K2 (D3): el panel esta en la cara de frente, alineada y fuera de la vista general (aunque todavia este girando
   *  hacia ahi). Es lo que main toma como "mirado"; los demas se tratan como desenganchados. En la grilla, todos. */
  isPanelInteractive(index: number): boolean
  /** K2: gira el cubo hasta dejar ese panel de frente (sale de la vista general). */
  bringPanelToFront(panelId: string): void
  extraFaces: ReactNode
  controls: ReactNode
}

const ANIMATION_MS = 450
const FACE_MARGIN_X = 88
const FACE_MARGIN_Y = 64
/** K4 (C5): con cualquiera de estos abiertos, los atajos del cubo no actuan. */
const MODAL_SELECTOR = '.approval-overlay, .task-overlay, .settings-panel, .image-viewer, .context-menu, [aria-modal="true"]'
const SHORTCUTS_HINT_ID = 'cube-shortcuts-hint'

function useStageSize(ref: RefObject<HTMLDivElement | null>, enabled: boolean): { width: number; height: number } {
  const [size, setSize] = useState({ width: 0, height: 0 })
  useEffect(() => {
    const el = ref.current
    if (!enabled || !el) return
    const update = (): void => setSize({ width: el.clientWidth, height: el.clientHeight })
    update()
    const observer = new ResizeObserver(update)
    observer.observe(el)
    return () => observer.disconnect()
  }, [ref, enabled])
  return size
}

/** Movimiento reducido del sistema, y sus cambios mientras la app esta abierta (K4). */
function useReducedMotion(): boolean {
  const query = useMemo(() => (typeof window !== 'undefined' ? window.matchMedia?.('(prefers-reduced-motion: reduce)') ?? null : null), [])
  const [reduced, setReduced] = useState(() => query?.matches === true)
  useEffect(() => {
    if (!query) return
    const onChange = (): void => setReduced(query.matches)
    query.addEventListener('change', onChange)
    return () => query.removeEventListener('change', onChange)
  }, [query])
  return reduced
}

export interface CubeViewOptions {
  onAddPanel: () => void
  onFrontPanelChange: (panelId: string) => void
  /** K2: el panel enfocado de la app. Si cambia desde afuera (abrir un chat, agregar un panel, la lista de segundo
   *  plano), el cubo lo trae al frente; si el cubo gira, el de frente pasa a ser el enfocado. */
  focusedPanelId: string | null
  /** K2: paneles con una aprobacion pendiente. Si alguno no esta de frente, aparece un aviso para traerlo. */
  attentionPanelIds: string[]
  /** K3: contenido de arriba (tareas y evidencia) y abajo (memoria y sistema). `chatId`/`title`: el chat del panel
   *  sobre el que se inclino el cubo (null si ahi no hay panel). `live`: esa cara esta de frente. */
  renderInfoFace: (face: 'top' | 'bottom', context: { chatId: string | null; title: string; live: boolean }) => ReactNode
}

export function useCubeView(enabled: boolean, panels: CubePanel[], options: CubeViewOptions): CubeView {
  const stageRef = useRef<HTMLDivElement | null>(null)
  const stage = useStageSize(stageRef, enabled)
  const [orientation, setOrientation] = useState<CubeOrientation>(INITIAL_ORIENTATION)
  const [overview, setOverview] = useState(false)
  const [animating, setAnimating] = useState(false)
  const [dragging, setDragging] = useState(false)
  // K4 (C6): el arrastre no pasa por React. Cada movimiento guarda la orientacion (`latest`) y, una vez por cuadro, se
  // aplica directo al DOM; React se entera una sola vez, al soltar. Antes cada movimiento volvia a dibujar la app entera
  // (con sus paneles): con la CPU frenada x4 el arrastre caia a 13 cuadros por segundo.
  const drag = useRef<{ x: number; y: number; start: CubeOrientation; moved: boolean; pointerId: number; latest: CubeOrientation; frame: number | null } | null>(null)
  const rotorRef = useRef<HTMLDivElement | null>(null)
  const suppressClick = useRef(false)
  const reducedMotion = useReducedMotion()

  const width = Math.max(360, stage.width - FACE_MARGIN_X * 2)
  const height = Math.max(320, stage.height - FACE_MARGIN_Y * 2)
  const faces = useMemo(() => layoutFaces(panels.map(panel => panel.panelId)), [panels])
  const front = frontFace(orientation)

  // Cada cambio de orientacion o de vista anima (salvo movimiento reducido o arrastre): mientras dura, ninguna cara
  // esta plana (la vista nativa del navegador se oculta).
  const move = useCallback((next: CubeOrientation, nextOverview: boolean): void => {
    setOrientation(next)
    setOverview(nextOverview)
    if (!reducedMotion) setAnimating(true)
  }, [reducedMotion])
  useEffect(() => {
    if (!animating) return
    const timer = window.setTimeout(() => setAnimating(false), ANIMATION_MS + 30)
    return () => window.clearTimeout(timer)
  }, [animating, orientation, overview])

  // El panel de frente y el enfocado de la app son el mismo (la barra de estado sigue a quien se mira). K2: en las dos
  // direcciones, con la regla de reconcileFrontAndFocus() (spatial-layout.ts). `options` se lee por referencia: el
  // objeto cambia en cada render y no debe redisparar nada.
  const optionsRef = useRef(options)
  optionsRef.current = options
  const orientationRef = useRef(orientation)
  orientationRef.current = orientation
  const overviewRef = useRef(overview)
  overviewRef.current = overview
  const frontContent = faces[front]
  const frontPanelId = frontContent.kind === 'panel' ? frontContent.panelId : null
  const focusedPanelId = options.focusedPanelId
  const bringPanelToFront = useCallback((panelId: string): boolean => {
    const face = LATERAL_FACES[panels.findIndex(panel => panel.panelId === panelId)]
    if (!face) return false
    move(orientationForFace(face, orientationRef.current), false)
    return true
  }, [panels, move])
  const previousSync = useRef<{ enabled: boolean; focus: string | null }>({ enabled: false, focus: null })
  useEffect(() => {
    const previous = previousSync.current
    previousSync.current = { enabled, focus: focusedPanelId }
    if (!enabled) return
    const action = reconcileFrontAndFocus({
      panelIds: panels.map(panel => panel.panelId),
      focusedPanelId,
      frontPanelId,
      overview,
      focusMoved: !previous.enabled || previous.focus !== focusedPanelId
    })
    if (action?.kind === 'bring') bringPanelToFront(action.panelId)
    else if (action?.kind === 'focus') optionsRef.current.onFrontPanelChange(action.panelId)
  }, [enabled, overview, frontPanelId, focusedPanelId, panels, bringPanelToFront])
  // Arriba y abajo muestran el chat del panel lateral sobre el que se inclino el cubo.
  const lateralUnder = faces[frontFace({ yaw: orientation.yaw, pitch: 0 })]
  const derivedFor = lateralUnder.kind === 'panel' ? panels[lateralUnder.slot]?.title ?? '' : ''
  const derivedChatId = lateralUnder.kind === 'panel' ? panels[lateralUnder.slot]?.chatId ?? null : null

  // K4 (C5): teclado. 1 a 4, los paneles; 5 arriba; 6 abajo (mismo orden que las tapas de la vista general). Escape
  // sale de la vista general o de arriba/abajo. Nunca mientras se escribe, con un dialogo abierto o con modificadores.
  useEffect(() => {
    if (!enabled) return
    const onKey = (event: KeyboardEvent): void => {
      const target = event.target instanceof HTMLElement ? event.target : null
      const editing = Boolean(target && (target.isContentEditable || target.closest('input, textarea, select')))
      const modalOpen = Boolean(document.querySelector(MODAL_SELECTOR))
      if (!isCubeKeyAllowed({ ctrlKey: event.ctrlKey, altKey: event.altKey, metaKey: event.metaKey, editing, modalOpen, defaultPrevented: event.defaultPrevented })) return
      const current = orientationRef.current
      if (event.key === 'Escape') {
        const next = escapeOrientation(current, overviewRef.current)
        if (next) { event.preventDefault(); move(next, false) }
        return
      }
      const face = faceForShortcut(event.key)
      if (face && !event.repeat) { event.preventDefault(); move(orientationForFace(face, current), false) }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [enabled, move])

  // K4: si el elemento con foco quedo en una cara que ya no esta de frente (inert) o desaparecio (las tapas de la vista
  // general, el aviso de una aprobacion), el foco pasa a la cara de frente: el teclado nunca queda en algo que no se ve.
  useEffect(() => {
    if (!enabled) return
    const active = document.activeElement
    const lost = !active || active === document.body || Boolean(active.closest('[inert]'))
    if (!lost) return
    stageRef.current?.querySelector<HTMLElement>(`[data-face="${front}"]:not(.cube-face-cover):not([inert])`)?.focus({ preventScroll: true })
  }, [enabled, orientation, overview, front])

  const selectFace = (face: CubeFace): void => {
    if (suppressClick.current) { suppressClick.current = false; return }
    move(orientationForFace(face, orientation), false)
  }

  if (!enabled) {
    return {
      stageRef, rotorRef, stageAria: {}, stageClassName: 'panels-grid', stageStyle: undefined, stageHandlers: {}, rotorStyle: undefined,
      slotProps: () => ({}), isPanelFlat: () => true, isPanelInteractive: () => true, bringPanelToFront: () => {},
      extraFaces: null, controls: null
    }
  }

  const isPanelInteractive = (index: number): boolean => {
    const face = LATERAL_FACES[index]
    return Boolean(face) && isFaceInteractive(face, orientation, overview)
  }
  // K2: una aprobacion de un panel que no esta de frente no se muestra encima de todo (se responderia sin ver el
  // panel) ni queda escondida: aparece este aviso, y tocarlo trae el panel al frente. Nunca se aprueba sola.
  const waiting = options.attentionPanelIds
    .map(panelId => panels.findIndex(panel => panel.panelId === panelId))
    .filter(index => index >= 0 && !isPanelInteractive(index))
    .sort((a, b) => a - b)

  const faceBox = (face: CubeFace): CSSProperties => {
    const lateral = face !== 'top' && face !== 'bottom'
    const w = width
    const h = lateral ? height : width
    const box: CSSProperties = { width: w, height: h, left: -w / 2, top: -h / 2, transform: faceTransform(face, width, height, orientation.yaw) }
    if (lateral) return box
    // Arriba y abajo miden ancho x ancho (el techo del prisma) y de frente son mas altas que el escenario: el
    // contenido va en la franja central del alto de una cara lateral, la que se ve.
    const band = Math.max(28, (width - height) / 2 + 28)
    return { ...box, paddingTop: band, paddingBottom: band }
  }

  // Mientras se arrastra: el rotor y el techo y el piso (compensan el giro, ver faceTransform) se mueven en el DOM.
  const paintDrag = (next: CubeOrientation): void => {
    const rotor = rotorRef.current
    if (!rotor) return
    rotor.style.transform = cubeTransform(next, width, height, true)
    rotor.querySelectorAll<HTMLElement>('[data-face="top"], [data-face="bottom"]').forEach(element => {
      const face = element.dataset.face as CubeFace
      element.style.transform = `${faceTransform(face, width, height, next.yaw)}${element.classList.contains('cube-face-cover') ? ' translateZ(1px)' : ''}`
    })
  }
  const endDrag = (commit: boolean): boolean => {
    const current = drag.current
    drag.current = null
    if (!current?.moved) return false
    if (current.frame !== null) window.cancelAnimationFrame(current.frame)
    if (commit) setOrientation(current.latest)
    setDragging(false)
    return true
  }

  // Arrastrar gira solo en la vista general: de frente, el panel se usa normalmente (escribir, seleccionar texto).
  const stageHandlers: CubeView['stageHandlers'] = overview
    ? {
        onPointerDown: event => {
          if (event.button !== 0) return
          drag.current = { x: event.clientX, y: event.clientY, start: orientation, moved: false, pointerId: event.pointerId, latest: orientation, frame: null }
        },
        onPointerMove: event => {
          const current = drag.current
          if (!current) return
          const dx = event.clientX - current.x
          const dy = event.clientY - current.y
          if (!current.moved && !isDrag(dx, dy)) return
          if (!current.moved) {
            current.moved = true
            setDragging(true) // un solo render: sin transicion mientras dura el arrastre
            event.currentTarget.setPointerCapture(current.pointerId)
          }
          current.latest = dragOrientation(current.start, dx, dy)
          if (current.frame === null) {
            current.frame = window.requestAnimationFrame(() => { current.frame = null; paintDrag(current.latest) })
          }
        },
        onPointerUp: event => {
          const pointerId = drag.current?.pointerId
          if (!endDrag(true)) return
          suppressClick.current = true // el click que sigue a un arrastre no elige cara
          window.setTimeout(() => { suppressClick.current = false }, 0)
          if (pointerId !== undefined && event.currentTarget.hasPointerCapture(pointerId)) event.currentTarget.releasePointerCapture(pointerId)
        },
        onPointerCancel: () => { endDrag(true) }
      }
    : {}

  const rotorStyle: CSSProperties = {
    transform: cubeTransform(orientation, width, height, overview),
    transition: dragging || reducedMotion ? 'none' : `transform ${ANIMATION_MS}ms cubic-bezier(.2,.7,.2,1)`
  }

  const frontTitle = (content = frontContent): string => {
    if (content.kind === 'panel') return `Panel ${content.slot + 1} · ${panels[content.slot]?.title ?? ''}`
    if (content.kind === 'empty') return `Cara ${content.slot + 1} · sin panel`
    if (content.kind === 'tasks') return 'Arriba · tareas y evidencia'
    return 'Abajo · memoria y sistema'
  }
  const extraFaces: ReactNode = (
    <>
      {(['front', 'right', 'back', 'left'] as const).map(face => {
        const content = faces[face]
        if (content.kind !== 'empty') return null
        return (
          <div key={`empty-${face}`} className="cube-face cube-face-empty" data-face={face} style={faceBox(face)} inert={!isFaceInteractive(face, orientation, overview)} tabIndex={-1} role="group" aria-label={`Cara ${content.slot + 1}, sin panel`}>
            <div className="cube-face-title">Cara {content.slot + 1} · sin panel</div>
            {panels.length < LATERAL_FACES.length && (
              <button className="cube-face-action" onClick={() => optionsRef.current.onAddPanel()}>+ Abrir chat</button>
            )}
            <p className="cube-face-note">Cada panel abierto ocupa una cara lateral (hasta 4).</p>
          </div>
        )
      })}
      {(['top', 'bottom'] as const).map(face => {
        const live = isFaceInteractive(face, orientation, overview)
        return (
          <div key={face} className="cube-face cube-face-info" data-face={face} style={faceBox(face)} inert={!live} tabIndex={-1} role="group" aria-label={face === 'top' ? 'Arriba: tareas y evidencia' : 'Abajo: memoria y sistema'}>
            {options.renderInfoFace(face, { chatId: derivedChatId, title: derivedFor, live })}
          </div>
        )
      })}
      {overview && (['front', 'right', 'back', 'left', 'top', 'bottom'] as const).map(face => (
        <button
          key={`cover-${face}`}
          className="cube-face-cover"
          data-face={face}
          aria-label={`Traer al frente: ${frontTitle(faces[face])}`}
          aria-keyshortcuts={String(SHORTCUT_FACES.indexOf(face) + 1)}
          style={{ ...faceBox(face), transform: `${faceTransform(face, width, height, orientation.yaw)} translateZ(1px)` }}
          onClick={() => selectFace(face)}
        />
      ))}
    </>
  )

  const controls: ReactNode = (
    <>
    {waiting.length > 0 && (
      <div className="cube-attention" role="alert" onPointerDown={event => event.stopPropagation()}>
        <span>
          Aprobacion pendiente en Panel {waiting[0] + 1} · {panels[waiting[0]]?.title ?? ''}
          {waiting.length > 1 ? ` (y ${waiting.length - 1} mas)` : ''}
        </span>
        <button className="cube-attention-action" onClick={() => bringPanelToFront(panels[waiting[0]].panelId)}>Traer al frente</button>
      </div>
    )}
    <div className="cube-controls" role="toolbar" aria-label="Navegación del cubo" aria-describedby={SHORTCUTS_HINT_ID} onPointerDown={event => event.stopPropagation()}>
      <button className="cube-control" title="Panel anterior" aria-label="Panel anterior" onClick={() => move(rotateRing(orientation, -1), false)}>◀</button>
      <button className="cube-control" title="Arriba: tareas y evidencia" aria-label="Arriba: tareas y evidencia" aria-keyshortcuts="5" onClick={() => move(orientationForFace('top', orientation), false)}>▲</button>
      <span className="cube-front-label" aria-live="polite">{overview ? 'Vista general: arrastra para girar, toca una cara para traerla' : frontTitle()}</span>
      <button className="cube-control" title="Abajo: memoria y sistema" aria-label="Abajo: memoria y sistema" aria-keyshortcuts="6" onClick={() => move(orientationForFace('bottom', orientation), false)}>▼</button>
      <button className="cube-control" title="Panel siguiente" aria-label="Panel siguiente" onClick={() => move(rotateRing(orientation, 1), false)}>▶</button>
      <button className="cube-control cube-control-wide" aria-keyshortcuts={overview ? 'Escape' : undefined} onClick={() => move(overview ? orientationForFace(front, orientation) : orientation, !overview)}>
        {overview ? 'Volver (Esc)' : 'Vista general'}
      </button>
      <span id={SHORTCUTS_HINT_ID} className="cube-sr-only">
        Atajos, fuera de los campos de texto: 1 a 4 traen cada panel, 5 arriba, 6 abajo. Escape sale de la vista general y de arriba o abajo.
      </span>
    </div>
    </>
  )

  return {
    stageRef,
    rotorRef,
    stageAria: { role: 'region', 'aria-label': 'Espacio cúbico de paneles' },
    stageClassName: overview ? 'panels-grid cube-stage cube-overview' : 'panels-grid cube-stage',
    stageStyle: undefined,
    stageHandlers,
    rotorStyle,
    slotProps: index => {
      const face = LATERAL_FACES[index]
      if (!face) return { style: { display: 'none' }, inert: true }
      return {
        style: faceBox(face),
        inert: !isFaceInteractive(face, orientation, overview),
        'data-face': face,
        tabIndex: -1, // K4: recibe el foco cuando el que lo tenia quedo en una cara que no se ve
        role: 'group',
        'aria-label': `Panel ${index + 1} · ${panels[index]?.title ?? ''}`
      }
    },
    isPanelFlat: index => !animating && !dragging && isPanelInteractive(index),
    isPanelInteractive,
    bringPanelToFront: panelId => { bringPanelToFront(panelId) },
    extraFaces,
    controls
  }
}
