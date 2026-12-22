export interface ViewState {
  sliceIndex: number
  sliceCount: number
}

export interface ViewerPort {
  view(sliceIndex?: number): Promise<ViewState>
}

/** Bind only the visible study. Tool inputs use the same 1-based numbering as the UI. */
export function createMedicalTools(viewer: ViewerPort, permissions: readonly ("read" | "navigate")[]) {
  const navigate = permissions.includes("navigate")
  if (!permissions.includes("read")) return []
  return [{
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
}
export type MedicalTool = ReturnType<typeof createMedicalTools>[number]
