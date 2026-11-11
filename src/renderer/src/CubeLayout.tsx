// Espacio cubico, K1 (docs/_experiments/cubic-interface/DISENO_V2_PANELES_Y_XR.md): la escena CSS 3D. Los paneles
// abiertos son las caras laterales (D1); arriba y abajo, vistas del chat de frente (D2, por ahora marcadores: K3).
// Las reglas viven en src/shared/spatial-layout.ts (puro, reutilizable en XR); aca solo se dibujan.
//
// La grilla y el cubo comparten la MISMA estructura (escenario > rotor > una ranura por panel > ChatPanel): en la
// grilla, rotor y ranuras usan `display: contents`. Cambiar de vista no vuelve a montar ningun ChatPanel (cada uno
// sigue enganchado a su sesion) -- criterio V11 del diseno.
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent, type ReactNode, type RefObject } from 'react'
import {
  cubeTransform,
  dragOrientation,
  faceTransform,
  frontFace,
  INITIAL_ORIENTATION,
  isDrag,
  isFaceInteractive,
  LATERAL_FACES,
  layoutFaces,
  orientationForFace,
  rotateRing,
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
  stageClassName: string
  stageStyle: CSSProperties | undefined
  stageHandlers: Partial<Record<'onPointerDown' | 'onPointerMove' | 'onPointerUp' | 'onPointerCancel', (event: ReactPointerEvent<HTMLDivElement>) => void>>
  rotorStyle: CSSProperties | undefined
  /** Props de la ranura de un panel (posicion en su cara, y `inert` si no esta de frente). */
  slotProps(index: number): { style?: CSSProperties; inert?: boolean; 'data-face'?: CubeFace }
  /** El panel esta plano y de frente (escala 1:1): su vista nativa del navegador se puede mostrar. */
  isPanelFlat(index: number): boolean
  extraFaces: ReactNode
  controls: ReactNode
}

const ANIMATION_MS = 450
const FACE_MARGIN_X = 88
const FACE_MARGIN_Y = 64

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

function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true
}

export function useCubeView(
  enabled: boolean,
  panels: CubePanel[],
  options: { onAddPanel: () => void; onFrontPanelChange: (panelId: string) => void }
): CubeView {
  const stageRef = useRef<HTMLDivElement | null>(null)
  const stage = useStageSize(stageRef, enabled)
  const [orientation, setOrientation] = useState<CubeOrientation>(INITIAL_ORIENTATION)
  const [overview, setOverview] = useState(false)
  const [animating, setAnimating] = useState(false)
  const [dragging, setDragging] = useState(false)
  const drag = useRef<{ x: number; y: number; start: CubeOrientation; moved: boolean; pointerId: number } | null>(null)
  const suppressClick = useRef(false)
  const reducedMotion = prefersReducedMotion()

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

  // El panel de frente pasa a ser el enfocado de la app (la barra de estado sigue a quien se mira). `options` se lee
  // por referencia: el objeto cambia en cada render y no debe redisparar el aviso.
  const optionsRef = useRef(options)
  optionsRef.current = options
  const frontContent = faces[front]
  const frontPanelId = frontContent.kind === 'panel' ? frontContent.panelId : null
  useEffect(() => {
    if (enabled && !overview && frontPanelId) optionsRef.current.onFrontPanelChange(frontPanelId)
  }, [enabled, overview, frontPanelId])
  // Arriba y abajo muestran el chat del panel lateral sobre el que se inclino el cubo.
  const lateralUnder = faces[frontFace({ yaw: orientation.yaw, pitch: 0 })]
  const derivedFor = lateralUnder.kind === 'panel' ? panels[lateralUnder.slot]?.title ?? '' : ''

  // Escape sale de la vista general (devuelve la cara que estaba de frente).
  useEffect(() => {
    if (!enabled || !overview) return
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') move(orientationForFace(frontFace(orientation), orientation), false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [enabled, overview, orientation, move])

  const selectFace = (face: CubeFace): void => {
    if (suppressClick.current) { suppressClick.current = false; return }
    move(orientationForFace(face, orientation), false)
  }

  if (!enabled) {
    return {
      stageRef, stageClassName: 'panels-grid', stageStyle: undefined, stageHandlers: {}, rotorStyle: undefined,
      slotProps: () => ({}), isPanelFlat: () => true, extraFaces: null, controls: null
    }
  }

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

  // Arrastrar gira solo en la vista general: de frente, el panel se usa normalmente (escribir, seleccionar texto).
  const stageHandlers: CubeView['stageHandlers'] = overview
    ? {
        onPointerDown: event => {
          if (event.button !== 0) return
          drag.current = { x: event.clientX, y: event.clientY, start: orientation, moved: false, pointerId: event.pointerId }
        },
        onPointerMove: event => {
          const current = drag.current
          if (!current) return
          const dx = event.clientX - current.x
          const dy = event.clientY - current.y
          if (!current.moved && !isDrag(dx, dy)) return
          if (!current.moved) {
            current.moved = true
            setDragging(true)
            event.currentTarget.setPointerCapture(current.pointerId)
          }
          setOrientation(dragOrientation(current.start, dx, dy))
        },
        onPointerUp: event => {
          const current = drag.current
          drag.current = null
          if (!current?.moved) return
          suppressClick.current = true // el click que sigue a un arrastre no elige cara
          window.setTimeout(() => { suppressClick.current = false }, 0)
          setDragging(false)
          if (event.currentTarget.hasPointerCapture(current.pointerId)) event.currentTarget.releasePointerCapture(current.pointerId)
        },
        onPointerCancel: () => { drag.current = null; setDragging(false) }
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
          <div key={`empty-${face}`} className="cube-face cube-face-empty" data-face={face} style={faceBox(face)} inert={!isFaceInteractive(face, orientation, overview)}>
            <div className="cube-face-title">Cara {content.slot + 1} · sin panel</div>
            {panels.length < LATERAL_FACES.length && (
              <button className="cube-face-action" onClick={() => optionsRef.current.onAddPanel()}>+ Abrir chat</button>
            )}
            <p className="cube-face-note">Cada panel abierto ocupa una cara lateral (hasta 4).</p>
          </div>
        )
      })}
      {(['top', 'bottom'] as const).map(face => (
        <div key={face} className="cube-face cube-face-info" data-face={face} style={faceBox(face)} inert={!isFaceInteractive(face, orientation, overview)}>
          <div className="cube-face-title">{face === 'top' ? 'Tareas y evidencia' : 'Memoria y sistema'}</div>
          <p className="cube-face-note">Del chat de frente: <strong>{derivedFor || 'sin chat'}</strong>.</p>
          <p className="cube-face-note">Proximo paso del espacio cubico (K3): {face === 'top' ? 'la tarea activa, sus ejecuciones, comprobaciones y Aceptar.' : 'el resumen y las decisiones de la compactacion, la conexion y los permisos.'}</p>
        </div>
      ))}
      {overview && (['front', 'right', 'back', 'left', 'top', 'bottom'] as const).map(face => (
        <button
          key={`cover-${face}`}
          className="cube-face-cover"
          data-face={face}
          aria-label={`Traer al frente: ${frontTitle(faces[face])}`}
          style={{ ...faceBox(face), transform: `${faceTransform(face, width, height, orientation.yaw)} translateZ(1px)` }}
          onClick={() => selectFace(face)}
        />
      ))}
    </>
  )

  const controls: ReactNode = (
    <div className="cube-controls" onPointerDown={event => event.stopPropagation()}>
      <button className="cube-control" title="Panel anterior" onClick={() => move(rotateRing(orientation, -1), false)}>◀</button>
      <button className="cube-control" title="Arriba: tareas y evidencia" onClick={() => move(orientationForFace('top', orientation), false)}>▲</button>
      <span className="cube-front-label" aria-live="polite">{overview ? 'Vista general: arrastra para girar, toca una cara para traerla' : frontTitle()}</span>
      <button className="cube-control" title="Abajo: memoria y sistema" onClick={() => move(orientationForFace('bottom', orientation), false)}>▼</button>
      <button className="cube-control" title="Panel siguiente" onClick={() => move(rotateRing(orientation, 1), false)}>▶</button>
      <button className="cube-control cube-control-wide" onClick={() => move(overview ? orientationForFace(front, orientation) : orientation, !overview)}>
        {overview ? 'Volver (Esc)' : 'Vista general'}
      </button>
    </div>
  )

  return {
    stageRef,
    stageClassName: overview ? 'panels-grid cube-stage cube-overview' : 'panels-grid cube-stage',
    stageStyle: undefined,
    stageHandlers,
    rotorStyle,
    slotProps: index => {
      const face = LATERAL_FACES[index]
      if (!face) return { style: { display: 'none' }, inert: true }
      return { style: faceBox(face), inert: !isFaceInteractive(face, orientation, overview), 'data-face': face }
    },
    isPanelFlat: index => {
      const face = LATERAL_FACES[index]
      return Boolean(face) && !animating && !dragging && isFaceInteractive(face, orientation, overview)
    },
    extraFaces,
    controls
  }
}
