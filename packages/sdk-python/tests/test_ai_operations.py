from __future__ import annotations

import json

import httpx
import pytest

from medical_spatial import (
    AiPrepareWeightsJobHandle,
    AiRunSegmentationJobHandle,
    MedicalSpatialClient,
    ValidationError,
)

MOCK_TIME = "2026-12-24T05:00:00.000Z"


def test_python_sdk_ai_namespace_operations_roundtrip() -> None:
    seen: list[tuple[str, str, dict[str, object] | None]] = []

    def handler(req: httpx.Request) -> httpx.Response:
        body = json.loads(req.content.decode("utf-8")) if req.content else None
        seen.append((req.method, req.url.path, body))

        if req.url.path == "/v1/operations/ai.listModels":
            return httpx.Response(
                200,
                json={
                    "ok": True,
                    "operationId": "ai.listModels",
                    "operationVersion": "1.0.0",
                    "data": {
                        "schemaVersion": 1,
                        "workspaceId": "ws-py-ai",
                        "models": [
                            {"id": "liver_lesions", "taskId": 591, "weightsReady": True},
                        ],
                    },
                },
            )
        if req.url.path == "/v1/operations/ai.configureModels":
            return httpx.Response(
                200,
                json={
                    "ok": True,
                    "operationId": "ai.configureModels",
                    "operationVersion": "1.0.0",
                    "data": {
                        "schemaVersion": 1,
                        "workspaceId": "ws-py-ai",
                        "config": {
                            "defaultModelId": "liver_lesions",
                            "gpuConcurrencyLimit": 2,
                        },
                    },
                    "replayed": False,
                },
            )
        if req.url.path == "/v1/operations/ai.prepareWeights":
            return httpx.Response(
                202,
                json={
                    "ok": True,
                    "operationId": "ai.prepareWeights",
                    "operationVersion": "1.0.0",
                    "jobId": "job-py-prep-1",
                    "status": "queued",
                    "replayed": False,
                },
            )
        if req.url.path == "/v1/jobs/job-py-prep-1":
            return httpx.Response(
                200,
                json={
                    "ok": True,
                    "data": {
                        "schemaVersion": 1,
                        "jobId": "job-py-prep-1",
                        "workspaceId": "ws-py-ai",
                        "projectId": None,
                        "actorId": "py-user",
                        "operationId": "ai.prepareWeights",
                        "operationName": "ai.prepareWeights",
                        "operationVersion": "1.0.0",
                        "status": "succeeded",
                        "result": {
                            "modelId": "liver_lesions",
                            "ready": True,
                            "weightsSha256": "a" * 64,
                            "datasets": [],
                        },
                        "createdAt": MOCK_TIME,
                        "updatedAt": MOCK_TIME,
                        "completedAt": MOCK_TIME,
                    },
                },
            )
        if req.url.path == "/v1/operations/ai.runSegmentation":
            return httpx.Response(
                202,
                json={
                    "ok": True,
                    "operationId": "ai.runSegmentation",
                    "operationVersion": "1.0.0",
                    "jobId": "job-py-seg-1",
                    "status": "queued",
                    "replayed": False,
                },
            )
        if req.url.path == "/v1/jobs/job-py-seg-1":
            return httpx.Response(
                200,
                json={
                    "ok": True,
                    "data": {
                        "schemaVersion": 1,
                        "jobId": "job-py-seg-1",
                        "workspaceId": "ws-py-ai",
                        "projectId": "proj-py-1",
                        "actorId": "py-user",
                        "operationId": "ai.runSegmentation",
                        "operationName": "ai.runSegmentation",
                        "operationVersion": "1.0.0",
                        "status": "succeeded",
                        "result": {
                            "modelId": "liver_lesions",
                            "predictionStatus": "empty",
                            "segmentation": {"id": "seg-py-1", "revision": 1},
                            "segments": [],
                        },
                        "createdAt": MOCK_TIME,
                        "updatedAt": MOCK_TIME,
                        "completedAt": MOCK_TIME,
                    },
                },
            )
        return httpx.Response(404, json={"ok": False})

    with MedicalSpatialClient(
        "http://127.0.0.1:45829",
        token="tok-py",
        workspace_id="ws-py-ai",
        project_id="proj-py-1",
        transport=httpx.MockTransport(handler),
    ) as client:
        listed = client.ai.list_models()
        assert listed["models"][0]["id"] == "liver_lesions"

        cfg = client.ai.configure_models(
            default_model_id="liver_lesions",
            gpu_concurrency_limit=2,
            idempotency_key="k-py-cfg-1",
        )
        assert cfg["data"]["config"]["defaultModelId"] == "liver_lesions"

        prep_handle = client.ai.prepare_weights(
            "liver_lesions",
            verify_only=True,
            idempotency_key="k-py-prep-1",
        )
        assert isinstance(prep_handle, AiPrepareWeightsJobHandle)
        prep_done = prep_handle.result(poll_interval_s=0.01)
        assert prep_done["output"]["ready"] is True
        assert prep_done["output"]["weightsSha256"] == "a" * 64

        seg_handle = client.ai.run_segmentation(
            "vol-ct@1",
            model_id="liver_lesions",
            backend="heuristic-smoke",
            idempotency_key="k-py-seg-1",
        )
        assert isinstance(seg_handle, AiRunSegmentationJobHandle)
        seg_done = seg_handle.result(poll_interval_s=0.01)
        assert seg_done["output"]["predictionStatus"] == "empty"
        assert seg_done["output"]["segmentation"] == {"id": "seg-py-1", "revision": 1}

    # Verify project_id required validation when absent on client
    with MedicalSpatialClient(
        "http://127.0.0.1:45829",
        token="tok-py",
        workspace_id="ws-py-ai",
        transport=httpx.MockTransport(handler),
    ) as no_proj_client:
        with pytest.raises(ValidationError):
            no_proj_client.ai.run_segmentation("vol-ct@1", model_id="liver_lesions")
