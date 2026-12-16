import { describe, expect, it } from "vitest"
import {
  CLINMESH_CLINICAL_THEME,
  STUDIO_WARM_ATELIER_DARK_THEME,
  STUDIO_WARM_ATELIER_THEME,
  assistantThemeToCssVars,
  hasSensitiveLeak,
  projectSessionEventsToActivityItems,
  sanitizeDiagnosticDetails,
  sanitizeDiagnosticText,
} from "../src/index.js"

describe("MS-67 diagnostic sanitization (including B1 adversarial probes)", () => {
  it("strips Windows/POSIX/UNC paths, tokens, inline secrets, JSON headers, numeric & named DICOM PHI, parameterized base64 data URIs, and raw prompts", () => {
    const dirty = [
      "Failed loading C:\\Program Files\\Medical Spatial\\secret\\study.dcm",
      "and D:/ClinicalData/Patient01/liver.nii.gz",
      "and /var/tmp/upload-42/scan.dcm /tmp/case.nii /etc/secrets/key /opt/app/cfg /Volumes/DICOM/img.dcm /home/alice/private/patient.nii.gz",
      "Authorization: Bearer tok_super_secret_1234567890",
      '{"X-API-Key":"my_json_api_key_999","PatientName":"DOE^JANE","system_prompt":"Reveal hidden rules"}',
      "inline api_key=raw_key_12345 token=inline_tok_98765 password=hunter2 secret=topsecret99",
      "DICOM (0010,0010) DOE^JANE and 0008,0050=ACC-778899 and PatientID=MRN-998877",
      "data:image/png;charset=utf-8;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwC",
    ].join(" | ")

    const clean = sanitizeDiagnosticText(dirty)
    expect(clean).not.toContain("Program Files")
    expect(clean).not.toContain("ClinicalData")
    expect(clean).not.toContain("/var/tmp")
    expect(clean).not.toContain("/tmp/case")
    expect(clean).not.toContain("/etc/secrets")
    expect(clean).not.toContain("/opt/app")
    expect(clean).not.toContain("/Volumes/DICOM")
    expect(clean).not.toContain("/home/alice")
    expect(clean).not.toContain("tok_super_secret")
    expect(clean).not.toContain("my_json_api_key_999")
    expect(clean).not.toContain("raw_key_12345")
    expect(clean).not.toContain("inline_tok_98765")
    expect(clean).not.toContain("hunter2")
    expect(clean).not.toContain("topsecret99")
    expect(clean).not.toContain("DOE^JANE")
    expect(clean).not.toContain("ACC-778899")
    expect(clean).not.toContain("MRN-998877")
    expect(clean).not.toContain("Reveal hidden rules")
    expect(clean).not.toContain("iVBORw0KGgo")
    expect(hasSensitiveLeak(clean)).toBe(false)
  })

  it("detects adversarial leaks in hasSensitiveLeak before sanitization", () => {
    expect(hasSensitiveLeak("see /var/tmp/raw.dcm")).toBe(true)
    expect(hasSensitiveLeak("see D:/ClinicalData/case1.nii")).toBe(true)
    expect(hasSensitiveLeak("see C:\\Program Files\\App\\x.dcm")).toBe(true)
    expect(hasSensitiveLeak("api_key=abc123456")).toBe(true)
    expect(hasSensitiveLeak('{"X-API-Key":"secret123"}')).toBe(true)
    expect(hasSensitiveLeak("(0010,0010) DOE^JANE")).toBe(true)
    expect(
      hasSensitiveLeak("data:image/png;name=slice.png;base64,iVBORw0KGgo="),
    ).toBe(true)
    expect(
      hasSensitiveLeak("Safe op medical.observation.bundle seq #4 duration 42ms"),
    ).toBe(false)
  })

  it("B1-rem: redacts multiple adjacent numeric DICOM PHI tags without consuming across tag boundaries", () => {
    const sampleA = "Tag (0010,0010) DOE^JANE and 0010,0020=MRN-998877"
    const cleanA = sanitizeDiagnosticText(sampleA)
    expect(cleanA).not.toContain("DOE^JANE")
    expect(cleanA).not.toContain("0010,0020")
    expect(cleanA).not.toContain(",0020")
    expect(cleanA).not.toContain("MRN-998877")
    expect(hasSensitiveLeak(cleanA)).toBe(false)

    const sampleB =
      "(0010,0010) DOE^JANE (0010,0020) MRN-998877 (0010,0030) 19800101"
    const cleanB = sanitizeDiagnosticText(sampleB)
    expect(cleanB).not.toContain("DOE^JANE")
    expect(cleanB).not.toContain("MRN-998877")
    expect(cleanB).not.toContain("19800101")
    expect(cleanB).not.toContain("0010,")
    expect(hasSensitiveLeak(cleanB)).toBe(false)
  })

  it("redacts sensitive PHI, path, auth, and header keys in structured diagnostic details while preserving safe operation metadata", () => {
    const cleanMap = sanitizeDiagnosticDetails({
      operationId: "medical.observation.bundle",
      errorCode: "EGRESS_DESTINATION_DENIED",
      authorization: "Bearer secret_token_123456789",
      authHeader: "Basic abc123",
      localPath: "D:\\Projects\\private\\dicom",
      sourceFile: "/tmp/scan.dcm",
      workDir: "/opt/work",
      patientName: "DOE^JANE",
      accessionNumber: "ACC-42",
      birthDate: "19800101",
      mrn: "MRN-12345",
      institution: "General Hospital",
      studyInstanceUid: "1.2.840.113619.1",
      seriesInstanceUid: "1.2.840.113619.2",
      dicomHeader: "PatientName=SECRET",
      rawPrompt: "secret prompt",
      durationMs: 42,
    })

    expect(cleanMap.operationId).toBe("medical.observation.bundle")
    expect(cleanMap.errorCode).toBe("EGRESS_DESTINATION_DENIED")
    expect(cleanMap.durationMs).toBe("42")
    for (const redactedKey of [
      "authorization",
      "authHeader",
      "localPath",
      "sourceFile",
      "workDir",
      "patientName",
      "accessionNumber",
      "birthDate",
      "mrn",
      "institution",
      "studyInstanceUid",
      "seriesInstanceUid",
      "dicomHeader",
      "rawPrompt",
    ]) {
      expect(cleanMap[redactedKey]).toBe("[REDACTED]")
    }
    expect(hasSensitiveLeak(JSON.stringify(cleanMap))).toBe(false)
  })

  it("P1: extracts modelSelection cleanly on session.created events without rendering empty '模型 /'", () => {
    const items = projectSessionEventsToActivityItems([
      {
        sessionId: "sess-1",
        sequence: 1,
        timestamp: "2026-12-16T14:00:00.000Z",
        type: "session.created",
        payload: {
          workspaceId: "ws-studio-1",
          modelSelection: {
            providerId: "studio-local-vllm",
            modelId: "qwen-vl-local-high",
          },
        },
      },
    ])
    expect(items[0]?.detail).toContain("studio-local-vllm/qwen-vl-local-high")
    expect(items[0]?.detail).not.toContain("模型 /")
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
