import { createHash } from "node:crypto"
import { createClient } from "../../../../packages/sdk/dist/index.js"

function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex")
}

async function main() {
  const cfg = JSON.parse(process.argv[2])
  const client = createClient({
    baseUrl: cfg.baseUrl,
    token: cfg.token,
    workspaceId: cfg.workspaceId,
    projectId: cfg.projectId,
  })
  const project = client.projects.open(cfg.projectId)

  const operations = await client.listOperations()
  const projectInspect = await project.inspect()
  const volRev = await client.artifacts.getRevision(
    cfg.volumeRef.id,
    cfg.volumeRef.revision,
    { projectId: cfg.projectId },
  )
  const segRev = await client.artifacts.getRevision(
    cfg.segmentationRef.id,
    cfg.segmentationRef.revision,
    { projectId: cfg.projectId },
  )
  const segInspect = await project.inspectSegmentation(cfg.segmentationRef)

  const volumeRes = await project.computeVolume({
    segmentation: cfg.segmentationRef,
    idempotencyKey: cfg.volumeIdempotencyKey,
  })

  const sliceObs = await project.imageSlice({
    volume: cfg.volumeRef,
    plane: "axial",
    sliceIndex: 5,
    windowWidth: 400,
    windowLevel: 40,
  })
  const slicePng = await client.assets.read(sliceObs.image.assetId, {
    projectId: cfg.projectId,
  })

  const cropObs = await project.imageCrop({
    volume: cfg.volumeRef,
    plane: "axial",
    sliceIndex: 5,
    crop: { uRange: [2, 12], vRange: [2, 10] },
    windowWidth: 400,
    windowLevel: 40,
  })

  const sampleObs = await project.imageSample({
    volume: cfg.volumeRef,
    voxelsIjk: [[6, 6, 5], [0, 0, 0]],
    roiIjk: [4, 14, 3, 11, 2, 8],
  })

  const overlayObs = await project.segmentationOverlay({
    volume: cfg.volumeRef,
    segmentation: cfg.segmentationRef,
    plane: "axial",
    sliceIndex: 5,
    segmentIds: ["seg-1-block", "seg-2-overlap"],
    opacity: 0.5,
    windowWidth: 400,
    windowLevel: 40,
  })

  const commentsList = await project.listComments()
  const commentInspect = await project.inspectComment(cfg.commentId)
  const commentRelocate = await project.relocateComment({
    commentId: cfg.commentId,
  })
  const deliveriesList = await project.listCommentDeliveries()
  const deliveryInspect = await project.inspectCommentDelivery(cfg.deliveryId)

  const fullAsset = await client.assets.read(cfg.volumeAssetId, {
    projectId: cfg.projectId,
  })
  const rangeAsset = await client.assets.read(cfg.volumeAssetId, {
    projectId: cfg.projectId,
    range: { start: 16, end: 79 },
  })

  const result = {
    operations: operations.map((op) => ({
      id: op.id,
      version: op.version,
      mode: op.mode,
      effect: op.effect,
      idempotencyRequired: op.idempotencyRequired,
    })),
    projectInspect: {
      projectId: projectInspect.projectId,
      name: projectInspect.project.name,
      totalArtifactCount: projectInspect.totalArtifactCount,
      availableOperationIds: projectInspect.availableOperationIds,
    },
    volumeRevision: {
      artifactRef: volRev.artifactRef,
      contentSha256: volRev.revision.contentSha256,
      assetSha256: volRev.assets[0]?.sha256 ?? null,
      assetByteLength: volRev.assets[0]?.byteLength ?? null,
    },
    segmentationRevision: {
      artifactRef: segRev.artifactRef,
      contentSha256: segRev.revision.contentSha256,
      segmentIds: segInspect.segments.map((s) => s.segmentId),
    },
    spatialVolume: {
      jobId: volumeRes.jobId,
      status: volumeRes.status,
      replayed: volumeRes.replayed,
      algorithmId: volumeRes.algorithmId,
      algorithmVersion: volumeRes.algorithmVersion,
      definition: volumeRes.definition,
      voxelVolumeMm3: volumeRes.voxelVolumeMm3,
      affineDeterminant: volumeRes.affineDeterminant,
      segments: volumeRes.segments.map((s) => ({
        segmentId: s.segmentId,
        voxelCount: s.voxelCount,
        volumeMm3: s.volumeMm3,
        volumeMl: s.volumeMl,
        isEmpty: s.isEmpty,
        sourceLogicalMaskSha256: s.sourceLogicalMaskSha256,
      })),
    },
    observations: {
      slice: {
        widthPx: sliceObs.widthPx,
        heightPx: sliceObs.heightPx,
        originLPS: sliceObs.originLPS,
        stepULPS: sliceObs.stepULPS,
        stepVLPS: sliceObs.stepVLPS,
        imageSha256: sliceObs.image.sha256,
        pngByteLength: slicePng.byteLength,
        pngComputedSha256: sha256Hex(slicePng.bytes),
      },
      crop: {
        widthPx: cropObs.widthPx,
        heightPx: cropObs.heightPx,
        originLPS: cropObs.originLPS,
        stepULPS: cropObs.stepULPS,
        stepVLPS: cropObs.stepVLPS,
        imageSha256: cropObs.image.sha256,
      },
      sample: {
        unit: sampleObs.unit,
        displayWindowLevelApplied: sampleObs.displayWindowLevelApplied,
        samples: sampleObs.samples.map((s) => ({
          voxelIjk: s.voxelIjk,
          calibratedValue: s.calibratedValue,
          unit: s.unit,
        })),
        roiStats: sampleObs.roiStats
          ? {
              count: sampleObs.roiStats.count,
              min: sampleObs.roiStats.min,
              max: sampleObs.roiStats.max,
              mean: sampleObs.roiStats.mean,
              unit: sampleObs.roiStats.unit,
            }
          : null,
      },
      overlay: {
        widthPx: overlayObs.widthPx,
        heightPx: overlayObs.heightPx,
        imageSha256: overlayObs.image.sha256,
        hitCountsOnSlice: overlayObs.hitCountsOnSlice,
        overlapPixelCount: overlayObs.overlapPixelCount,
      },
    },
    comments: {
      totalCount: commentsList.totalCount,
      commentId: commentInspect.comment.commentId,
      anchorVoxelSetSha256: commentInspect.comment.anchor.voxelSetSha256,
      relocateVoxelParityVerified: commentRelocate.voxelParityVerified,
      relocateVoxelSetSha256: commentRelocate.recomputedVoxelSetSha256,
      deliveriesCount: deliveriesList.totalCount,
      deliveryId: deliveryInspect.delivery.deliveryId,
      deliveryStatus: deliveryInspect.delivery.deliveryStatus,
    },
    assets: {
      fullStatus: fullAsset.status,
      fullByteLength: fullAsset.byteLength,
      fullSha256Header: fullAsset.sha256,
      fullComputedSha256: sha256Hex(fullAsset.bytes),
      rangeStatus: rangeAsset.status,
      rangeByteLength: rangeAsset.byteLength,
      rangeContentRange: rangeAsset.contentRange,
      rangeHex: Buffer.from(rangeAsset.bytes).toString("hex"),
    },
  }

  process.stdout.write(`${JSON.stringify(result)}\n`)
}

main().catch((err) => {
  process.stderr.write(`${err instanceof Error ? err.stack ?? err.message : String(err)}\n`)
  process.exit(1)
})
