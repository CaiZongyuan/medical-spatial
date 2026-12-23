export interface ViewState {
  sliceIndex: number
  sliceCount: number
}

export type Permission = "read" | "navigate" | "compute"
export interface ViewerPort {
  operate?(action: string): Promise<Record<string, number>>
  view(sliceIndex?: number): Promise<ViewState>
}

/** Bind only the visible study. Tool inputs use the same 1-based numbering as the UI. */
export function createMedicalTools(viewer: ViewerPort, permissions: readonly Permission[]) {
  const navigate = permissions.includes("navigate")
  if (!permissions.includes("read")) return []
  const tools: MedicalTool[] = [{
    name: "medical_view",
    description: navigate ? "Read the active axial slice or go to a 1-based slice." : "Read the active axial slice.",
    sideEffectKind: "read" as const,
    requiresHumanApproval: false,
    idempotent: true,
    parameters: {
      type: "object",
      properties: navigate ? { slice: { type: "integer", minimum: 1 } } : {},
      additionalProperties: false,
    },
    async execute(input: Record<string, unknown>) {
      if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).some(key => key !== "slice")) {
        throw new Error("Invalid view request")
      }
      const { slice } = input
      if (slice !== undefined && (!navigate || typeof slice !== "number" || !Number.isSafeInteger(slice) || slice < 1)) {
        throw new Error("Invalid or unauthorized slice")
      }
      const { sliceIndex, sliceCount } = await viewer.view(typeof slice === "number" ? slice - 1 : undefined)
      if (!Number.isSafeInteger(sliceIndex) || !Number.isSafeInteger(sliceCount) || sliceIndex < 0 || sliceIndex >= sliceCount) {
        throw new Error("Invalid view response")
      }
      return { output: { slice: sliceIndex + 1, sliceCount } }
    },
  }]
  if (viewer.operate && navigate) tools.push(operationTool(viewer.operate, false))
  if (viewer.operate && permissions.includes("compute")) tools.push(operationTool(viewer.operate, true))
  return tools
}

export interface MedicalTool {
  name: string
  description: string
  parameters: Record<string, unknown>
  sideEffectKind: "read" | "compute"
  requiresHumanApproval: boolean
  idempotent: boolean
  execute(input: Record<string, unknown>): Promise<{ output: Record<string, number> }>
}

function operationTool(operate: NonNullable<ViewerPort["operate"]>, compute: boolean): MedicalTool {
  const actions = compute ? ["volume", "reconstruct"] : ["mpr", "axial", "coronal", "sagittal", "abdomen", "liver-narrow", "lung", "bone"]
  return {
    name: compute ? "medical_compute" : "medical_display",
    description: compute ? "Measure or reconstruct the selected segmentation in Studio." : "Choose an MPR plane or CT window preset.",
    parameters: { type: "object", properties: { action: { type: "string", enum: actions } }, required: ["action"], additionalProperties: false },
    sideEffectKind: compute ? "compute" : "read",
    requiresHumanApproval: false,
    idempotent: !compute,
    async execute(input) {
      const action = input?.action
      if (typeof action !== "string" || !actions.includes(action) || Object.keys(input).length !== 1) throw new Error("Invalid action")
      const result = await operate(action)
      const keys = action === "volume" ? ["volumeMl", "voxelCount"] : action === "reconstruct" ? ["triangles", "vertices"] :
        result.applied === 1 ? ["applied"] : ["width", "level"]
      if (!keys.every(key => Number.isFinite(result[key]))) throw new Error("Invalid operation response")
      return { output: Object.fromEntries(keys.map(key => [key, result[key]])) }
    },
  }
}
