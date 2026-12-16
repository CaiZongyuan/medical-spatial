import { createClient } from "../../../../packages/sdk/dist/index.js"

async function main() {
  const cfg = JSON.parse(process.argv[2])
  const client = createClient({
    baseUrl: cfg.baseUrl,
    token: cfg.token,
    workspaceId: cfg.workspaceId,
    projectId: cfg.projectId,
  })
  const project = client.projects.open(cfg.projectId)

  const segInspect = await project.inspectSegmentation(cfg.candidateRef)
  const [nx, ny, nz] = segInspect.regularGrid.dimensionsXYZ
  const fullRoi = [0, nx, 0, ny, 0, nz]

  const tumorMask = await project.segmentations.readMask(
    cfg.candidateRef.id,
    cfg.candidateRef.revision,
    {
      segmentId: "seg-tumor",
      roiIjk: fullRoi,
      encoding: "u8-base64",
    },
  )
  const liverMask = await project.segmentations.readMask(
    cfg.candidateRef.id,
    cfg.candidateRef.revision,
    {
      segmentId: "seg-liver",
      roiIjk: fullRoi,
      encoding: "u8-base64",
    },
  )

  const reviewInspect = cfg.reviewId
    ? await project.inspectReview(cfg.reviewId)
    : null

  const algInspect = cfg.inspectAlgorithmResult
    ? await project.inspectAlgorithmResult(cfg.candidateRef)
    : null

  const jobRecord = cfg.jobId
    ? await client.getJob(cfg.jobId, { workspaceId: cfg.workspaceId })
    : null

  const out = {
    candidateRef: segInspect.segmentation,
    contentDigestSha256: segInspect.contentDigestSha256,
    segmentationLogicalDigestSha256: segInspect.segmentationLogicalDigestSha256,
    segments: segInspect.segments.map((s) => ({
      segmentId: s.segmentId,
      voxelCount: s.voxelCount,
      logicalMaskSha256: s.logicalMaskSha256,
      objectDigestSha256: s.objectDigestSha256,
    })),
    overlapSummary: segInspect.overlapSummary,
    tumorFullMask: {
      dataSha256: tumorMask.dataSha256,
      dataByteLength: tumorMask.dataByteLength,
      nonEmptyVoxelCount: tumorMask.nonEmptyVoxelCount,
      dataBase64: tumorMask.dataBase64,
    },
    liverFullMask: {
      dataSha256: liverMask.dataSha256,
      dataByteLength: liverMask.dataByteLength,
      nonEmptyVoxelCount: liverMask.nonEmptyVoxelCount,
      dataBase64: liverMask.dataBase64,
    },
    review: reviewInspect
      ? {
          reviewId: reviewInspect.review.reviewId,
          status: reviewInspect.review.status,
          candidate: reviewInspect.review.candidate,
          contentHash: reviewInspect.review.contentHash,
          validationId: reviewInspect.review.validationId,
          summary: reviewInspect.review.summary,
        }
      : null,
    algorithmResult: algInspect
      ? {
          resultType: algInspect.resultType,
          callerDeclared: algInspect.externalAlgorithmProvenance.callerDeclared,
          coreMeasured: {
            actorId: algInspect.externalAlgorithmProvenance.coreMeasured.actorId,
            measuredUploadSha256:
              algInspect.externalAlgorithmProvenance.coreMeasured.measuredUploadSha256,
            verifiedInputDigestSha256:
              algInspect.externalAlgorithmProvenance.coreMeasured.verifiedInputDigestSha256,
            measuredOutputDigestSha256:
              algInspect.externalAlgorithmProvenance.coreMeasured.measuredOutputDigestSha256,
            changedVoxelCount:
              algInspect.externalAlgorithmProvenance.coreMeasured.changedVoxelCount,
            addedVoxelCount:
              algInspect.externalAlgorithmProvenance.coreMeasured.addedVoxelCount,
            removedVoxelCount:
              algInspect.externalAlgorithmProvenance.coreMeasured.removedVoxelCount,
            outOfRoiChangedVoxelCount:
              algInspect.externalAlgorithmProvenance.coreMeasured.outOfRoiChangedVoxelCount,
            executablePluginRejectedCheckPassed:
              algInspect.externalAlgorithmProvenance.coreMeasured
                .executablePluginRejectedCheckPassed,
          },
        }
      : null,
    job: jobRecord
      ? {
          jobId: jobRecord.jobId,
          status: jobRecord.status,
          operationId: jobRecord.operationId,
          publishedArtifact: jobRecord.result?.publishedArtifact ?? null,
        }
      : null,
  }

  process.stdout.write(`${JSON.stringify(out)}\n`)
}

main().catch((err) => {
  process.stderr.write(`${err instanceof Error ? err.stack ?? err.message : String(err)}\n`)
  process.exit(1)
})
