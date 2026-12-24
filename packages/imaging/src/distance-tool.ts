import {
  eventTarget,
  getEnabledElementByViewportId,
  type Types as CoreTypes,
} from "@cornerstonejs/core"
import {
  Enums as ToolsEnums,
  LengthTool,
  ToolGroupManager,
  addTool,
  annotation,
  cancelActiveManipulations,
  init as initCornerstoneTools,
  utilities as csToolsUtilities,
} from "@cornerstonejs/tools"
import type { ArtifactRef, Vec3 } from "@medical-spatial/contracts"
import type {
  CoreDistanceMeasurementInput,
  DistanceCommitRequest,
  DistanceToolCommitHook,
  ViewerDistanceMeasurementRecord,
  ViewerInteractionMode,
} from "./viewer-types.js"

interface CoreMeasurementAnnotationMeta {
  readonly status: "preview" | "committed"
  readonly measurementRef?: ArtifactRef | null
  readonly distanceMm: number
  readonly unit: "mm"
  readonly frameId: string
  readonly labelA?: string
  readonly labelB?: string
}

export type DistanceValidationErrorCode = "INVALID_ARGUMENT" | "SPATIAL_MISMATCH"

export class DistanceValidationError extends Error {
  readonly code: DistanceValidationErrorCode

  constructor(code: DistanceValidationErrorCode, message: string) {
    super(message)
    this.name = "DistanceValidationError"
    this.code = code
  }
}

export type TeardownStepName =
  | "1:cancel-active"
  | "2:remove-annotations"
  | "3:remove-listeners"
  | "4:remove-viewports"
  | "5:destroy-tool-group"

export interface CornerstoneDistanceToolManagerOptions {
  readonly ownerId: string
  readonly getFrameId: () => string | null
  readonly getVolumeRef: () => ArtifactRef | null
  readonly getViewportElements: () => readonly HTMLDivElement[]
  readonly getViewportIds: () => readonly string[]
  readonly getRenderingEngineId: () => string | null
  readonly assertCanMeasure3D: () => void
  readonly onCommitDistance?: DistanceToolCommitHook
  readonly onStateChange: () => void
}

let csToolsBootstrapped = false
let nextToolGroupSeq = 1
let nextFallbackUidSeq = 1

function ensureCornerstoneToolsBootstrapped(): void {
  if (!csToolsBootstrapped) {
    try {
      initCornerstoneTools()
    } catch {
      // Safe if host initialized @cornerstonejs/tools earlier
    }
    csToolsBootstrapped = true
  }
  try {
    addTool(LengthTool)
  } catch {
    // LengthTool is already registered globally
  }
}

function isFiniteVec3(pt: unknown): pt is Vec3 {
  return (
    Array.isArray(pt) &&
    pt.length === 3 &&
    typeof pt[0] === "number" &&
    Number.isFinite(pt[0]) &&
    typeof pt[1] === "number" &&
    Number.isFinite(pt[1]) &&
    typeof pt[2] === "number" &&
    Number.isFinite(pt[2])
  )
}

export function computeEuclideanDistanceLPSMm(a: Vec3, b: Vec3): number {
  return Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2])
}

export function getGlobalCornerstoneToolGroupCount(): number {
  return ToolGroupManager.getAllToolGroups().length
}

export function getGlobalCornerstoneAnnotationCount(): number {
  return annotation.state.getAllAnnotations().length
}

/**
 * Custom `LengthTool` `getTextLines` callback separating ephemeral interactive
 * `Preview` measurements from authoritative persisted `Core [meas@rev]` results.
 */
export function formatDistanceToolTextLines(
  data: Record<string, unknown>,
  targetId?: string,
): string[] {
  const coreMeta = data.coreMeasurement as CoreMeasurementAnnotationMeta | undefined
  if (coreMeta) {
    const unit = coreMeta.unit ?? "mm"
    const valueText = `${coreMeta.distanceMm.toFixed(2)} ${unit}`
    if (coreMeta.status === "committed" && coreMeta.measurementRef) {
      return [
        `Core [${coreMeta.measurementRef.id}@${coreMeta.measurementRef.revision}]`,
        valueText,
      ]
    }
    return ["Preview", valueText]
  }

  let length: number | null = null
  let unit = "mm"
  const cachedStats = data.cachedStats as
    | Record<string, { length?: number; unit?: string }>
    | undefined
  if (cachedStats && targetId && cachedStats[targetId]) {
    const stat = cachedStats[targetId]
    if (typeof stat.length === "number" && Number.isFinite(stat.length)) {
      length = stat.length
      if (typeof stat.unit === "string" && stat.unit.length > 0) {
        unit = stat.unit
      }
    }
  }
  if (length === null) {
    const handles = data.handles as { points?: unknown[] } | undefined
    const pts = handles?.points
    if (Array.isArray(pts) && pts.length >= 2 && isFiniteVec3(pts[0]) && isFiniteVec3(pts[1])) {
      length = computeEuclideanDistanceLPSMm(pts[0], pts[1])
    }
  }
  if (length === null || !Number.isFinite(length)) {
    return ["Preview"]
  }
  return ["Preview", `${length.toFixed(2)} ${unit}`]
}

/**
 * Per-viewer-instance manager for `@cornerstonejs/tools@5.29.5` `LengthTool`.
 *
 * Enforces:
 * - Bootstrapping `initCornerstoneTools()` + `addTool(LengthTool)` strictly BEFORE
 *   `renderingEngine.setViewports(...)` so `ELEMENT_ENABLED` creates SVG layers.
 * - Multi-instance isolation via unique `toolGroupId`, `ANNOTATION_ADDED` UID ownership
 *   tracking (matching real `@cornerstonejs/tools@5.29.5` `{ annotation }` completion events),
 *   and zero global `csTools.destroy()` calls.
 * - Strict separation between interactive `Preview` and locked Core-committed `Core [meas@rev]`.
 * - Fail-closed `MISSING_3D_GEOMETRY` and `SPATIAL_MISMATCH` / `INVALID_ARGUMENT` gating.
 * - Strict 5-step teardown order strictly BEFORE `renderingEngine.destroy()`.
 */
export class CornerstoneDistanceToolManager {
  readonly toolGroupId: string

  private readonly options: CornerstoneDistanceToolManagerOptions
  private readonly ownedAnnotationUids = new Set<string>()
  private readonly recordsByUid = new Map<string, ViewerDistanceMeasurementRecord>()
  private readonly attachedViewportKeys = new Set<string>()
  private readonly registeredListeners: Array<{
    readonly event: string
    readonly handler: EventListener
  }> = []

  private preservedCommittedForRebuild: CoreDistanceMeasurementInput[] = []
  private interactionMode: ViewerInteractionMode = "crosshair"
  private pendingFallbackStartLPS: Vec3 | null = null
  private tearingDown = false
  private commitGeneration = 0

  private readonly onAnnotationAdded: EventListener = (evt: Event) => {
    this.handleAnnotationAddedEvent(evt as CustomEvent)
  }

  private readonly onAnnotationCompleted: EventListener = (evt: Event) => {
    this.handleAnnotationCompletedEvent(evt as CustomEvent)
  }

  constructor(options: CornerstoneDistanceToolManagerOptions) {
    this.options = options
    this.toolGroupId = `ms-dist-tg-${options.ownerId}-${nextToolGroupSeq++}`
  }

  /**
   * Must be invoked BEFORE `renderingEngine.setViewports(...)` so Cornerstone Tools
   * intercepts `ELEMENT_ENABLED`, attaches `<svg class="svg-layer">`, and binds
   * mouse tool dispatchers on newly enabled WebGL2 viewports.
   */
  ensureBootstrapped(): void {
    ensureCornerstoneToolsBootstrapped()
  }

  getInteractionMode(): ViewerInteractionMode {
    return this.interactionMode
  }

  resetInteractionModeToCrosshair(): void {
    this.interactionMode = "crosshair"
    this.pendingFallbackStartLPS = null
    this.applyToolModeToGroup()
  }

  getPendingFallbackStartLPS(): Vec3 | null {
    return this.pendingFallbackStartLPS ? [...this.pendingFallbackStartLPS] : null
  }

  getMeasurements(): readonly ViewerDistanceMeasurementRecord[] {
    return [...this.recordsByUid.values()]
  }

  getActiveListenerCount(): number {
    return this.registeredListeners.length
  }

  getActiveToolGroupCount(): number {
    return ToolGroupManager.getToolGroup(this.toolGroupId) ? 1 : 0
  }

  getActiveAnnotationCount(): number {
    let count = 0
    for (const uid of this.ownedAnnotationUids) {
      if (annotation.state.getAnnotation(uid)) {
        count += 1
      }
    }
    return count
  }

  ensureToolGroup(): void {
    this.ensureBootstrapped()
    let toolGroup = ToolGroupManager.getToolGroup(this.toolGroupId)
    if (!toolGroup) {
      toolGroup = ToolGroupManager.createToolGroup(this.toolGroupId)
    }
    if (!toolGroup) return

    if (!toolGroup.hasTool(LengthTool.toolName)) {
      toolGroup.addTool(LengthTool.toolName, {
        getTextLines: formatDistanceToolTextLines,
      })
    }

    this.ensureEventListenersAttached()
    this.applyToolModeToGroup()
  }

  attachCornerstoneViewports(
    renderingEngineId: string,
    viewportIds: readonly string[],
  ): void {
    this.ensureToolGroup()
    const toolGroup = ToolGroupManager.getToolGroup(this.toolGroupId)
    if (!toolGroup) return

    for (const viewportId of viewportIds) {
      const key = `${renderingEngineId}::${viewportId}`
      if (this.attachedViewportKeys.has(key)) continue
      try {
        toolGroup.addViewport(viewportId, renderingEngineId)
        this.attachedViewportKeys.add(key)
      } catch {
        // Viewport may not yet be registered if engine is mid-teardown
      }
    }
    this.applyToolModeToGroup()

    // Re-hydrate any committed measurements preserved across a same-volume engine rebuild
    if (this.preservedCommittedForRebuild.length > 0) {
      const toRestore = this.preservedCommittedForRebuild
      this.preservedCommittedForRebuild = []
      try {
        this.hydrateCoreMeasurements(toRestore)
      } catch {
        // Ignore if volume became invalid mid-rebuild
      }
    } else if (this.recordsByUid.size > 0) {
      this.triggerSvgAnnotationRender()
    }
  }

  setInteractionMode(mode: ViewerInteractionMode): void {
    if (mode === "length") {
      // Fail-closed: reject length mode when volume lacks 3D geometry / verified frames
      this.options.assertCanMeasure3D()
    }
    if (this.interactionMode === mode) return
    this.interactionMode = mode
    if (mode === "crosshair") {
      this.pendingFallbackStartLPS = null
    } else {
      this.ensureToolGroup()
    }
    this.applyToolModeToGroup()
    this.options.onStateChange()
  }

  cancelPendingPick(): void {
    this.pendingFallbackStartLPS = null
    this.tearingDown = true
    try {
      const cancelledUids = this.cancelActiveManipulationsOnViewports()
      // Remove any mid-draw annotation returned by cancel() OR added via ANNOTATION_ADDED
      // that has not yet been registered as a completed preview/committed record.
      for (const uid of [...this.ownedAnnotationUids]) {
        if (!this.recordsByUid.has(uid)) {
          cancelledUids.add(uid)
        }
      }
      for (const uid of cancelledUids) {
        this.removeSingleAnnotation(uid)
        this.ownedAnnotationUids.delete(uid)
        this.recordsByUid.delete(uid)
      }
    } finally {
      this.tearingDown = false
    }
    this.triggerSvgAnnotationRender()
    this.options.onStateChange()
  }

  /**
   * Canvas2D fallback 2-point interactive picking in `"length"` mode so headless
   * or non-WebGL2 environments execute the exact same preview -> Core commit
   * lifecycle and `@cornerstonejs/tools` annotation state updates.
   */
  handleFallbackPointPick(worldLPS: Vec3): void {
    if (this.interactionMode !== "length") return
    try {
      this.options.assertCanMeasure3D()
    } catch {
      this.pendingFallbackStartLPS = null
      return
    }

    if (!this.pendingFallbackStartLPS) {
      this.pendingFallbackStartLPS = [...worldLPS]
      this.options.onStateChange()
      return
    }

    const pointA: Vec3 = [...this.pendingFallbackStartLPS]
    const pointB: Vec3 = [...worldLPS]
    this.pendingFallbackStartLPS = null

    const frameId = this.options.getFrameId()
    if (!frameId) return

    this.ensureToolGroup()
    const uid = `ms-preview-${this.toolGroupId}-${nextFallbackUidSeq++}`
    const distanceMm = computeEuclideanDistanceLPSMm(pointA, pointB)
    const csAnnotation = this.buildCornerstoneLengthAnnotation({
      uid,
      pointA,
      pointB,
      frameId,
      locked: false,
      coreMeta: {
        status: "preview",
        distanceMm,
        unit: "mm",
        frameId,
        measurementRef: null,
      },
    })
    annotation.state.addAnnotation(csAnnotation as never, frameId)
    this.registerPreviewAndCommit(uid, pointA, pointB, frameId)
  }

  /**
   * Projects pre-existing authoritative Core distance measurements (from CLI /
   * TS SDK / Python SDK / Agent / Studio) into `@cornerstonejs/tools` state.
   *
   * Validates ALL inputs fail-closed (3D geometry capability, finite LPS coords,
   * active `frameId` match) BEFORE mutating Cornerstone annotation state, locks
   * every committed annotation so Passive mode cannot drag immutable Core handles,
   * and triggers immediate WebGL2 SVG re-rendering.
   */
  hydrateCoreMeasurements(
    measurements: readonly CoreDistanceMeasurementInput[],
  ): readonly ViewerDistanceMeasurementRecord[] {
    // 1. Fail closed if active volume lacks valid 3D geometry (throws ViewerCapabilityError)
    this.options.assertCanMeasure3D()
    const activeFrameId = this.options.getFrameId()

    // 2. Atomic fail-closed validation across all items before adding any annotation
    for (const item of measurements) {
      if (
        !isFiniteVec3(item.pointALps) ||
        !isFiniteVec3(item.pointBLps) ||
        !Number.isFinite(item.distanceMm) ||
        item.distanceMm < 0
      ) {
        throw new DistanceValidationError(
          "INVALID_ARGUMENT",
          `Core distance measurement "${item.measurementRef?.id ?? "unknown"}" contains non-finite LPS coordinates or invalid distanceMm.`,
        )
      }
      if (!item.frameId || (activeFrameId && item.frameId !== activeFrameId)) {
        throw new DistanceValidationError(
          "SPATIAL_MISMATCH",
          `Core distance measurement "${item.measurementRef.id}@${item.measurementRef.revision}" frameId "${item.frameId}" does not match active volume frameId "${activeFrameId ?? "none"}".`,
        )
      }
    }

    this.ensureToolGroup()

    const targetViewportId = this.options.getViewportIds()[0] ?? null
    const hydratedRecords: ViewerDistanceMeasurementRecord[] = []

    for (const item of measurements) {
      const uid = `ms-core-${this.toolGroupId}-${item.measurementRef.id}@${item.measurementRef.revision}`
      const pointA: Vec3 = [...item.pointALps]
      const pointB: Vec3 = [...item.pointBLps]
      const frameId = item.frameId
      const unit: "mm" = item.unit ?? "mm"
      const coreMeta: CoreMeasurementAnnotationMeta = {
        status: "committed",
        measurementRef: { ...item.measurementRef },
        distanceMm: item.distanceMm,
        unit,
        frameId,
        labelA: item.labelA,
        labelB: item.labelB,
      }

      // Remove existing annotation with same UID before re-hydrating cleanly
      this.removeSingleAnnotation(uid)

      let hydratedViaCornerstone = false
      if (targetViewportId && getEnabledElementByViewportId(targetViewportId)) {
        try {
          LengthTool.hydrate(
            targetViewportId,
            [pointA as CoreTypes.Point3, pointB as CoreTypes.Point3],
            { annotationUID: uid },
          )
          const existing = annotation.state.getAnnotation(uid)
          if (existing) {
            const data = existing.data as Record<string, unknown>
            data.coreMeasurement = coreMeta
            data.cachedStats = {
              ...(typeof data.cachedStats === "object" && data.cachedStats !== null
                ? (data.cachedStats as Record<string, unknown>)
                : {}),
              core: { length: item.distanceMm, unit },
            }
            this.lockCommittedAnnotation(uid, existing)
            hydratedViaCornerstone = true
          }
        } catch {
          hydratedViaCornerstone = false
        }
      }

      if (!hydratedViaCornerstone) {
        const csAnnotation = this.buildCornerstoneLengthAnnotation({
          uid,
          pointA,
          pointB,
          frameId,
          locked: true,
          coreMeta,
        })
        annotation.state.addAnnotation(csAnnotation as never, frameId)
        this.lockCommittedAnnotation(uid, csAnnotation)
      }

      this.ownedAnnotationUids.add(uid)
      const record: ViewerDistanceMeasurementRecord = {
        uid,
        status: "committed",
        pointALps: pointA,
        pointBLps: pointB,
        distanceMm: item.distanceMm,
        unit,
        frameId,
        measurementRef: { ...item.measurementRef },
        ...(item.labelA ? { labelA: item.labelA } : {}),
        ...(item.labelB ? { labelB: item.labelB } : {}),
      }
      this.recordsByUid.set(uid, record)
      hydratedRecords.push(record)
    }

    this.triggerSvgAnnotationRender()
    this.options.onStateChange()
    return hydratedRecords
  }

  /**
   * Detaches old Cornerstone viewports and destroys the old ToolGroup strictly BEFORE
   * `renderingEngine.destroy()` during a same-volume engine rebuild (Stage 1 -> Stage 2
   * MPR promotion or Low-VRAM Step 4 fallback), while preserving committed measurements
   * so they survive seamlessly on Canvas2D fallback or re-attach onto the new engine.
   */
  detachEngineForRebuild(options?: {
    readonly keepFallbackAnnotations?: boolean
  }): void {
    const committedSnapshot: CoreDistanceMeasurementInput[] = []
    for (const rec of this.recordsByUid.values()) {
      if (rec.status === "committed" && rec.measurementRef) {
        committedSnapshot.push({
          measurementRef: { ...rec.measurementRef },
          pointALps: [...rec.pointALps],
          pointBLps: [...rec.pointBLps],
          distanceMm: rec.distanceMm,
          unit: rec.unit,
          frameId: rec.frameId,
          ...(rec.labelA ? { labelA: rec.labelA } : {}),
          ...(rec.labelB ? { labelB: rec.labelB } : {}),
        })
      }
    }

    this.teardownInternal({ clearPreserved: false })
    this.preservedCommittedForRebuild = committedSnapshot

    if (options?.keepFallbackAnnotations && committedSnapshot.length > 0) {
      try {
        this.hydrateCoreMeasurements(committedSnapshot)
      } catch {
        // Keep preserved list intact for next attach if temporarily blocked
      }
    }
  }

  /**
   * Strict 5-step multi-instance-safe teardown. MUST run BEFORE `renderingEngine.destroy()`.
   *   1. Cancel active tool drawing (and collect any cancelled UIDs)
   *   2. Remove all owned & cancelled tool annotations from Cornerstone `annotation.state`
   *   3. Remove all registered Cornerstone event listeners
   *   4. `toolGroup.removeViewports(...)`
   *   5. `ToolGroupManager.destroyToolGroup(toolGroupId)`
   */
  teardown(opts?: {
    readonly onStep?: (step: TeardownStepName) => void
  }): TeardownStepName[] {
    return this.teardownInternal({ onStep: opts?.onStep, clearPreserved: true })
  }

  private teardownInternal(opts: {
    readonly onStep?: (step: TeardownStepName) => void
    readonly clearPreserved: boolean
  }): TeardownStepName[] {
    const executed: TeardownStepName[] = []
    this.tearingDown = true
    this.commitGeneration += 1
    this.pendingFallbackStartLPS = null
    if (opts.clearPreserved) {
      this.preservedCommittedForRebuild = []
    }

    try {
      // Step 1: Cancel active tool drawing / manipulations and capture cancelled UIDs
      executed.push("1:cancel-active")
      opts.onStep?.("1:cancel-active")
      const cancelledUids = this.cancelActiveManipulationsOnViewports()
      for (const uid of cancelledUids) {
        this.ownedAnnotationUids.add(uid)
      }

      // Step 2: Remove all owned & cancelled annotations from global Cornerstone annotation.state
      executed.push("2:remove-annotations")
      opts.onStep?.("2:remove-annotations")
      for (const uid of [...this.ownedAnnotationUids]) {
        this.removeSingleAnnotation(uid)
      }
      this.ownedAnnotationUids.clear()
      this.recordsByUid.clear()

      // Step 3: Remove all registered Cornerstone eventTarget listeners
      executed.push("3:remove-listeners")
      opts.onStep?.("3:remove-listeners")
      while (this.registeredListeners.length > 0) {
        const entry = this.registeredListeners.pop()!
        eventTarget.removeEventListener(entry.event, entry.handler)
      }

      // Step 4: Remove viewports from this instance's ToolGroup
      executed.push("4:remove-viewports")
      opts.onStep?.("4:remove-viewports")
      const toolGroup = ToolGroupManager.getToolGroup(this.toolGroupId)
      if (toolGroup) {
        const engineIds = new Set<string>()
        const activeEngineId = this.options.getRenderingEngineId()
        if (activeEngineId) engineIds.add(activeEngineId)
        for (const key of this.attachedViewportKeys) {
          const [engId] = key.split("::")
          if (engId) engineIds.add(engId)
        }
        for (const engId of engineIds) {
          try {
            toolGroup.removeViewports(engId)
          } catch {
            // Engine or viewport already removed
          }
        }
      }
      this.attachedViewportKeys.clear()

      // Step 5: Destroy ONLY this instance's ToolGroup (multi-instance safe!)
      executed.push("5:destroy-tool-group")
      opts.onStep?.("5:destroy-tool-group")
      if (ToolGroupManager.getToolGroup(this.toolGroupId)) {
        try {
          ToolGroupManager.destroyToolGroup(this.toolGroupId)
        } catch {
          // Best-effort cleanup
        }
      }
    } finally {
      this.tearingDown = false
    }

    return executed
  }

  private ensureEventListenersAttached(): void {
    if (this.registeredListeners.length > 0) return
    const entries: Array<{ readonly event: string; readonly handler: EventListener }> = [
      {
        event: ToolsEnums.Events.ANNOTATION_ADDED,
        handler: this.onAnnotationAdded,
      },
      {
        event: ToolsEnums.Events.ANNOTATION_COMPLETED,
        handler: this.onAnnotationCompleted,
      },
    ]
    for (const entry of entries) {
      eventTarget.addEventListener(entry.event, entry.handler)
      this.registeredListeners.push(entry)
    }
  }

  private cancelActiveManipulationsOnViewports(): Set<string> {
    const cancelledUids = new Set<string>()
    const toolGroup = ToolGroupManager.getToolGroup(this.toolGroupId)
    const lengthInstance = toolGroup?.getToolInstance(LengthTool.toolName) as
      | { cancel?: (el: HTMLDivElement) => unknown }
      | undefined
    for (const el of this.options.getViewportElements()) {
      try {
        const uid = cancelActiveManipulations(el)
        if (typeof uid === "string" && uid.length > 0) {
          cancelledUids.add(uid)
        }
      } catch {
        // Element may not have an active enabled viewport
      }
      try {
        const uid = lengthInstance?.cancel?.(el)
        if (typeof uid === "string" && uid.length > 0) {
          cancelledUids.add(uid)
        }
      } catch {
        // Best-effort active draw cancellation
      }
    }
    return cancelledUids
  }

  private removeSingleAnnotation(uid: string): void {
    try {
      if (annotation.state.getAnnotation(uid)) {
        annotation.locking.setAnnotationLocked(uid, false)
        annotation.state.removeAnnotation(uid)
      }
    } catch {
      try {
        if (annotation.state.getAnnotation(uid)) {
          annotation.state.removeAnnotation(uid)
        }
      } catch {
        // Already removed
      }
    }
  }

  private lockCommittedAnnotation(uid: string, ann: { isLocked?: boolean }): void {
    ann.isLocked = true
    try {
      annotation.locking.setAnnotationLocked(uid, true)
    } catch {
      // Fallback when annotation locking registry is unavailable
    }
  }

  private triggerSvgAnnotationRender(): void {
    const enabledIds = this.options
      .getViewportIds()
      .filter((id) => Boolean(getEnabledElementByViewportId(id)))
    if (enabledIds.length === 0) return
    try {
      csToolsUtilities.triggerAnnotationRenderForViewportIds(enabledIds)
    } catch {
      // Best-effort SVG re-render
    }
  }

  private applyToolModeToGroup(): void {
    const toolGroup = ToolGroupManager.getToolGroup(this.toolGroupId)
    if (!toolGroup || !toolGroup.hasTool(LengthTool.toolName)) return
    try {
      if (this.interactionMode === "length") {
        toolGroup.setToolActive(LengthTool.toolName, {
          bindings: [{ mouseButton: ToolsEnums.MouseBindings.Primary }],
        })
      } else {
        toolGroup.setToolPassive(LengthTool.toolName)
      }
    } catch {
      // Ignore if viewports are not yet enabled in headless fallback
    }
  }

  private buildCornerstoneLengthAnnotation(params: {
    readonly uid: string
    readonly pointA: Vec3
    readonly pointB: Vec3
    readonly frameId: string
    readonly locked: boolean
    readonly coreMeta: CoreMeasurementAnnotationMeta
  }) {
    return {
      annotationUID: params.uid,
      highlighted: false,
      autoGenerated: false,
      invalidated: false,
      isLocked: params.locked,
      isVisible: true,
      metadata: {
        toolName: LengthTool.toolName,
        FrameOfReferenceUID: params.frameId,
      },
      data: {
        handles: {
          points: [[...params.pointA], [...params.pointB]],
          activeHandleIndex: null,
          textBox: { hasMoved: false },
        },
        cachedStats: {
          core: {
            length: params.coreMeta.distanceMm,
            unit: params.coreMeta.unit,
          },
        },
        coreMeasurement: params.coreMeta,
      },
    }
  }

  private handleAnnotationAddedEvent(evt: CustomEvent): void {
    if (this.tearingDown) return
    const detail = evt.detail as
      | {
          readonly annotation?: {
            readonly annotationUID?: string
            readonly metadata?: { readonly toolName?: string }
          }
          readonly viewportId?: string
          readonly renderingEngineId?: string
        }
      | undefined
    const ann = detail?.annotation
    if (!ann?.annotationUID || ann.metadata?.toolName !== LengthTool.toolName) {
      return
    }
    const myViewportIds = this.options.getViewportIds()
    const myEngineId = this.options.getRenderingEngineId()
    const matchesViewport =
      typeof detail?.viewportId === "string" &&
      myViewportIds.includes(detail.viewportId)
    const matchesEngine =
      typeof detail?.renderingEngineId === "string" &&
      myEngineId !== null &&
      detail.renderingEngineId === myEngineId
    if (!matchesViewport && !matchesEngine) return

    this.ownedAnnotationUids.add(ann.annotationUID)
  }

  private handleAnnotationCompletedEvent(evt: CustomEvent): void {
    if (this.tearingDown) return
    const detail = evt.detail as
      | {
          readonly annotation?: {
            readonly annotationUID?: string
            readonly metadata?: {
              readonly toolName?: string
              readonly FrameOfReferenceUID?: string
            }
            readonly data?: {
              readonly handles?: { readonly points?: unknown[] }
              coreMeasurement?: CoreMeasurementAnnotationMeta
              cachedStats?: Record<string, unknown>
            }
          }
          readonly element?: HTMLElement
          readonly viewportId?: string
          readonly renderingEngineId?: string
        }
      | undefined
    const ann = detail?.annotation
    if (!ann || !ann.annotationUID) return
    if (ann.metadata?.toolName !== LengthTool.toolName) return

    const uid = ann.annotationUID
    // Real @cornerstonejs/tools@5.29.5 `triggerAnnotationCompleted` emits `{ annotation }` only
    // (no `element`/`viewportId`), so ownership is tracked via `ANNOTATION_ADDED` in `ownedAnnotationUids`.
    // Keep optional `element`/`viewportId`/`renderingEngineId` fallback only for synthetic events.
    const isOwnedViaAdded = this.ownedAnnotationUids.has(uid)
    const matchesSyntheticElement =
      detail?.element !== undefined &&
      this.options.getViewportElements().includes(detail.element as HTMLDivElement)
    const matchesSyntheticViewport =
      typeof detail?.viewportId === "string" &&
      this.options.getViewportIds().includes(detail.viewportId)
    const myEngineId = this.options.getRenderingEngineId()
    const matchesSyntheticEngine =
      typeof detail?.renderingEngineId === "string" &&
      myEngineId !== null &&
      detail.renderingEngineId === myEngineId

    if (
      !isOwnedViaAdded &&
      !matchesSyntheticElement &&
      !matchesSyntheticViewport &&
      !matchesSyntheticEngine
    ) {
      return
    }

    const pts = ann.data?.handles?.points
    if (!Array.isArray(pts) || pts.length < 2 || !isFiniteVec3(pts[0]) || !isFiniteVec3(pts[1])) {
      return
    }

    // Fail-closed 2D-only / invalid-geometry guard: NEVER emit fake mm measurements
    try {
      this.options.assertCanMeasure3D()
    } catch {
      this.removeSingleAnnotation(uid)
      this.ownedAnnotationUids.delete(uid)
      return
    }

    const frameId =
      this.options.getFrameId() ??
      ann.metadata?.FrameOfReferenceUID ??
      "unknown-frame"
    const pointA: Vec3 = [...pts[0]]
    const pointB: Vec3 = [...pts[1]]
    const previewDist = computeEuclideanDistanceLPSMm(pointA, pointB)
    if (ann.data) {
      ann.data.coreMeasurement = {
        status: "preview",
        measurementRef: null,
        distanceMm: previewDist,
        unit: "mm",
        frameId,
      }
    }

    this.registerPreviewAndCommit(uid, pointA, pointB, frameId)
  }

  private registerPreviewAndCommit(
    uid: string,
    pointA: Vec3,
    pointB: Vec3,
    frameId: string,
  ): void {
    const previewDistanceMm = computeEuclideanDistanceLPSMm(pointA, pointB)
    this.ownedAnnotationUids.add(uid)
    this.recordsByUid.set(uid, {
      uid,
      status: "preview",
      pointALps: pointA,
      pointBLps: pointB,
      distanceMm: previewDistanceMm,
      unit: "mm",
      frameId,
      measurementRef: null,
    })
    this.triggerSvgAnnotationRender()
    this.options.onStateChange()

    const volumeRef = this.options.getVolumeRef()
    const commitHook = this.options.onCommitDistance
    if (!commitHook || !volumeRef) return

    const reqGen = this.commitGeneration
    const req: DistanceCommitRequest = {
      previewUid: uid,
      pointALps: [...pointA],
      pointBLps: [...pointB],
      previewDistanceMm,
      frameId,
      volumeRef: { ...volumeRef },
    }

    void Promise.resolve(commitHook(req))
      .then((committed) => {
        if (!committed || this.tearingDown || reqGen !== this.commitGeneration) {
          return
        }
        if (!this.ownedAnnotationUids.has(uid)) return

        const unit: "mm" = committed.unit ?? "mm"
        const nextRecord: ViewerDistanceMeasurementRecord = {
          uid,
          status: "committed",
          pointALps: [...committed.pointALps],
          pointBLps: [...committed.pointBLps],
          distanceMm: committed.distanceMm,
          unit,
          frameId: committed.frameId,
          measurementRef: { ...committed.measurementRef },
          ...(committed.labelA ? { labelA: committed.labelA } : {}),
          ...(committed.labelB ? { labelB: committed.labelB } : {}),
        }
        this.recordsByUid.set(uid, nextRecord)

        const csAnn = annotation.state.getAnnotation(uid)
        if (csAnn && csAnn.data) {
          const data = csAnn.data as Record<string, unknown>
          const handles = data.handles as { points?: Vec3[] } | undefined
          if (handles) {
            handles.points = [[...committed.pointALps], [...committed.pointBLps]]
          }
          data.coreMeasurement = {
            status: "committed",
            measurementRef: { ...committed.measurementRef },
            distanceMm: committed.distanceMm,
            unit,
            frameId: committed.frameId,
            labelA: committed.labelA,
            labelB: committed.labelB,
          } satisfies CoreMeasurementAnnotationMeta
          data.cachedStats = {
            ...(typeof data.cachedStats === "object" && data.cachedStats !== null
              ? (data.cachedStats as Record<string, unknown>)
              : {}),
            core: { length: committed.distanceMm, unit },
          }
          this.lockCommittedAnnotation(uid, csAnn)
        }
        this.triggerSvgAnnotationRender()
        this.options.onStateChange()
      })
      .catch(() => {
        // Keep preview intact if commit rejected; host handles error feedback
      })
  }
}
