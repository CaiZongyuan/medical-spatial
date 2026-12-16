import { describe, expect, it } from "vitest"
import {
  CLINMESH_CLINICAL_THEME,
  STUDIO_WARM_ATELIER_DARK_THEME,
  STUDIO_WARM_ATELIER_THEME,
  assistantThemeToCssVars,
  hasSensitiveLeak,
  sanitizeDiagnosticDetails,
  sanitizeDiagnosticText,
} from "../src/index.js"

describe("MS-67 diagnostic sanitization", () => {
  it("strips local paths, tokens, headers, DICOM PHI tags, base64 payloads, and raw prompts", () => {
    const dirty = [
      "Failed loading C:\\Users\\clinician\\secret\\study.dcm",
      "and /home/alice/private/patient.nii.gz",
      "Authorization: Bearer tok_super_secret_1234567890",
      "X-API-Key: sk-proj-abcdef1234567890",
      "PatientName=DOE^JANE",
      "PatientID=MRN-998877",
      "raw_prompt=Dump full patient history",
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwC",
    ].join(" | ")

    const clean = sanitizeDiagnosticText(dirty)
    expect(clean).not.toContain("C:\\Users")
    expect(clean).not.toContain("/home/alice")
    expect(clean).not.toContain("tok_super_secret")
    expect(clean).not.toContain("sk-proj-abcdef")
    expect(clean).not.toContain("DOE^JANE")
    expect(clean).not.toContain("MRN-998877")
    expect(clean).not.toContain("iVBORw0KGgo")
    expect(clean).toContain("[PATH_REDACTED]")
    expect(clean).toContain("[REDACTED]")
    expect(clean).toContain("[DICOM_REDACTED]")
    expect(hasSensitiveLeak(clean)).toBe(false)
  })

  it("redacts sensitive keys in structured diagnostic details while preserving safe operation metadata", () => {
    const cleanMap = sanitizeDiagnosticDetails({
      operationId: "medical.observation.bundle",
      errorCode: "EGRESS_DESTINATION_DENIED",
      authorization: "Bearer secret_token_123456789",
      localPath: "D:\\Projects\\private\\dicom",
      dicomHeader: "PatientName=SECRET",
      rawPrompt: "secret prompt",
      durationMs: 42,
    })

    expect(cleanMap.operationId).toBe("medical.observation.bundle")
    expect(cleanMap.errorCode).toBe("EGRESS_DESTINATION_DENIED")
    expect(cleanMap.durationMs).toBe("42")
    expect(cleanMap.authorization).toBe("[REDACTED]")
    expect(cleanMap.localPath).toBe("[REDACTED]")
    expect(cleanMap.dicomHeader).toBe("[REDACTED]")
    expect(cleanMap.rawPrompt).toBe("[REDACTED]")
    expect(hasSensitiveLeak(JSON.stringify(cleanMap))).toBe(false)
  })
})

describe("MS-67 dual-host theme token contracts", () => {
  it("maps Studio warm-atelier (clay) and ClinMesh clinical themes to distinct CSS variables", () => {
    const studioVars = assistantThemeToCssVars(
      STUDIO_WARM_ATELIER_THEME,
    ) as Record<string, string>
    const studioDarkVars = assistantThemeToCssVars(
      STUDIO_WARM_ATELIER_DARK_THEME,
    ) as Record<string, string>
    const clinmeshVars = assistantThemeToCssVars(
      CLINMESH_CLINICAL_THEME,
    ) as Record<string, string>

    expect(studioVars["--ms-asst-accent"]).toBe("#d97757")
    expect(studioVars["--ms-asst-accent-soft"]).toBe("#fff0eb")
    expect(studioDarkVars.colorScheme).toBe("dark")
    expect(clinmeshVars["--ms-asst-accent"]).toBe("#0f766e")
    expect(clinmeshVars["--ms-asst-accent-soft"]).toBe("#f0fdfa")
    expect(studioVars["--ms-asst-accent"]).not.toBe(
      clinmeshVars["--ms-asst-accent"],
    )
  })
})
