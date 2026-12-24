from __future__ import annotations

import hashlib
import json
import os
import tempfile
import time
import uuid
from collections.abc import Callable, Mapping, Sequence
from pathlib import Path
from typing import Any
from urllib.parse import quote, urlencode

import httpx

from .arrays import (
    AlgorithmRoiArrays,
    LocalMaskRoi,
    decode_algorithm_roi_arrays,
    decode_read_mask_roi,
    pack_binary_mask_lsb,
    validate_binary_mask_array,
)
from .contracts import (
    SCHEMA_VERSION,
    SERVICE_PROTOCOL_VERSION,
    TERMINAL_JOB_STATUSES,
    ArtifactRef,
    AssetReadResult,
    ServiceDiscovery,
    assert_grids_match,
    validate_regular_grid,
    validate_roi_ijk,
)
from .discovery import _is_loopback_url, discover_service
from .exceptions import (
    MedicalSpatialError,
    NetworkTimeoutError,
    ServiceUnreachableError,
    ValidationError,
    build_error,
    error_from_api_payload,
)

_UNSET: Any = object()


def _format_range_header(
    *,
    range_start: int | None = None,
    range_end: int | None = None,
    byte_range: str | None = None,
) -> str | None:
    if byte_range is not None and (range_start is not None or range_end is not None):
        raise ValidationError(
            'Specify either "byte_range" or ("range_start"/"range_end"), not both.',
            code="INVALID_ARGUMENT",
            operation_id="asset.read",
        )
    if byte_range is not None:
        trimmed = byte_range.strip()
        if not trimmed:
            raise ValidationError(
                "byte_range must be a non-empty string.",
                code="INVALID_ARGUMENT",
                operation_id="asset.read",
            )
        return trimmed if trimmed.lower().startswith("bytes=") else f"bytes={trimmed}"

    if range_start is None and range_end is None:
        return None

    if range_start is None:
        # Suffix byte range: bytes=-<length>
        if isinstance(range_end, bool) or not isinstance(range_end, int) or range_end < 1:
            raise ValidationError(
                "Suffix range_end must be a positive integer when range_start is omitted.",
                code="INVALID_ARGUMENT",
                operation_id="asset.read",
            )
        return f"bytes=-{range_end}"

    if isinstance(range_start, bool) or not isinstance(range_start, int) or range_start < 0:
        raise ValidationError(
            "range_start must be a non-negative integer.",
            code="INVALID_ARGUMENT",
            operation_id="asset.read",
        )
    if range_end is None:
        return f"bytes={range_start}-"

    if isinstance(range_end, bool) or not isinstance(range_end, int) or range_end < range_start:
        raise ValidationError(
            "range_end must be an integer >= range_start.",
            code="INVALID_ARGUMENT",
            operation_id="asset.read",
        )
    return f"bytes={range_start}-{range_end}"


def _job_failure_to_error(job: Mapping[str, Any], *, fallback_operation_id: str | None = None) -> MedicalSpatialError:
    status = str(job.get("status") or "failed")
    job_id = str(job.get("jobId") or "")
    op_id = str(job.get("operationId") or fallback_operation_id or "") or None
    err = job.get("error") if isinstance(job.get("error"), Mapping) else {}
    raw_code = err.get("code")
    if status == "cancelled":
        code = "CANCELLED"
    elif isinstance(raw_code, str) and raw_code:
        code = raw_code
    else:
        code = "WORKER_FAILED"

    message = (
        str(err.get("message"))
        if isinstance(err.get("message"), str) and err.get("message")
        else f'Job "{job_id}" terminated with status "{status}".'
    )
    details = dict(err["details"]) if isinstance(err.get("details"), Mapping) else {}
    if job_id and "jobId" not in details:
        details["jobId"] = job_id
    details.setdefault("status", status)
    suggestions = (
        [str(s) for s in err["suggestions"] if isinstance(s, str) and s]
        if isinstance(err.get("suggestions"), list)
        else []
    )
    retryable = bool(err.get("retryable", False))
    if code == "PERMISSION_DENIED":
        http_status = 403
    elif code in {"REVISION_CONFLICT", "IDEMPOTENCY_CONFLICT", "CANCELLED"}:
        http_status = 409
    elif code == "INVALID_ARGUMENT":
        http_status = 400
    elif code == "RESOURCE_NOT_FOUND":
        http_status = 404
    elif code in {"SPATIAL_MISMATCH", "LIMIT_EXCEEDED", "UNSUPPORTED_FORMAT", "CORRUPT_ASSET"}:
        http_status = 422
    else:
        http_status = 502
    return build_error(
        code=code,
        message=message,
        http_status=http_status,
        retryable=retryable,
        details=details,
        suggestions=suggestions,
        operation_id=op_id,
    )


def _format_volume_result(job: Mapping[str, Any], *, replayed: bool) -> dict[str, Any]:
    if job.get("status") != "succeeded" or not isinstance(job.get("result"), Mapping):
        raise _job_failure_to_error(job, fallback_operation_id="spatial.volume")
    output = dict(job["result"])
    return {
        "jobId": job["jobId"],
        "status": job["status"],
        "replayed": replayed,
        "job": dict(job),
        "receipt": job.get("receipt"),
        "output": output,
        "measurement": output["measurement"],
        "measurementAsset": output["measurementAsset"],
        "sourceSegmentation": output["sourceSegmentation"],
        "grid": output["grid"],
        "algorithmId": output["algorithmId"],
        "algorithmVersion": output["algorithmVersion"],
        "definition": output["definition"],
        "toleranceMm3": output["toleranceMm3"],
        "affineDeterminant": output["affineDeterminant"],
        "voxelVolumeMm3": output["voxelVolumeMm3"],
        "segments": output["segments"],
        "totalMeasuredSegments": output["totalMeasuredSegments"],
        "computedAt": output["computedAt"],
    }


class JobHandle:
    """Handle to an asynchronous Core job that supports polling, waiting, and cancellation."""

    def __init__(
        self,
        client: MedicalSpatialClient,
        *,
        job_id: str,
        workspace_id: str | None = None,
        operation_id: str | None = None,
        status: str = "queued",
        replayed: bool = False,
    ) -> None:
        self._client = client
        self.job_id = job_id
        self.workspace_id = workspace_id
        self.operation_id = operation_id
        self.status = status
        self.replayed = replayed

    def get(self, *, timeout_s: float | None = None) -> dict[str, Any]:
        job = self._client.jobs.get(
            self.job_id,
            workspace_id=self.workspace_id,
            timeout_s=timeout_s,
        )
        self.status = str(job.get("status", self.status))
        return job

    def cancel(self, *, timeout_s: float | None = None) -> dict[str, Any]:
        job = self._client.jobs.cancel(
            self.job_id,
            workspace_id=self.workspace_id,
            timeout_s=timeout_s,
        )
        self.status = str(job.get("status", self.status))
        return job

    def wait(
        self,
        *,
        poll_interval_s: float = 0.05,
        timeout_s: float = 60.0,
        request_timeout_s: float | None = None,
        on_progress: Callable[[dict[str, Any]], None] | None = None,
        raise_on_failure: bool = False,
    ) -> dict[str, Any]:
        job = self._client.jobs.wait(
            self.job_id,
            workspace_id=self.workspace_id,
            poll_interval_s=poll_interval_s,
            timeout_s=timeout_s,
            request_timeout_s=request_timeout_s,
            on_progress=on_progress,
            raise_on_failure=raise_on_failure,
        )
        self.status = str(job.get("status", self.status))
        return job

    def result(
        self,
        *,
        poll_interval_s: float = 0.05,
        timeout_s: float = 60.0,
        request_timeout_s: float | None = None,
        on_progress: Callable[[dict[str, Any]], None] | None = None,
    ) -> dict[str, Any]:
        job = self.wait(
            poll_interval_s=poll_interval_s,
            timeout_s=timeout_s,
            request_timeout_s=request_timeout_s,
            on_progress=on_progress,
            raise_on_failure=True,
        )
        return job


class AiPrepareWeightsJobHandle(JobHandle):
    """Typed handle for an asynchronous `ai.prepareWeights` job."""

    def result(
        self,
        *,
        poll_interval_s: float = 0.05,
        timeout_s: float = 600.0,
        request_timeout_s: float | None = None,
        on_progress: Callable[[dict[str, Any]], None] | None = None,
    ) -> dict[str, Any]:
        job = self.wait(
            poll_interval_s=poll_interval_s,
            timeout_s=timeout_s,
            request_timeout_s=request_timeout_s,
            on_progress=on_progress,
            raise_on_failure=False,
        )
        if job.get("status") != "succeeded" or not isinstance(job.get("result"), Mapping):
            raise _job_failure_to_error(job, fallback_operation_id="ai.prepareWeights")
        return {
            "jobId": job["jobId"],
            "status": job["status"],
            "replayed": self.replayed,
            "job": dict(job),
            "receipt": job.get("receipt"),
            "output": dict(job["result"]),
        }


class AiRunSegmentationJobHandle(JobHandle):
    """Typed handle for an asynchronous `ai.runSegmentation` job."""

    def result(
        self,
        *,
        poll_interval_s: float = 0.05,
        timeout_s: float = 600.0,
        request_timeout_s: float | None = None,
        on_progress: Callable[[dict[str, Any]], None] | None = None,
    ) -> dict[str, Any]:
        job = self.wait(
            poll_interval_s=poll_interval_s,
            timeout_s=timeout_s,
            request_timeout_s=request_timeout_s,
            on_progress=on_progress,
            raise_on_failure=False,
        )
        if job.get("status") != "succeeded" or not isinstance(job.get("result"), Mapping):
            raise _job_failure_to_error(job, fallback_operation_id="ai.runSegmentation")
        return {
            "jobId": job["jobId"],
            "status": job["status"],
            "replayed": self.replayed,
            "job": dict(job),
            "receipt": job.get("receipt"),
            "output": dict(job["result"]),
        }


class AiAPI:
    """Core-governed specialized medical AI operations (`ai.*`)."""

    def __init__(
        self,
        client: MedicalSpatialClient,
        *,
        workspace_id: str | None = None,
        project_id: str | None = None,
    ) -> None:
        self._client = client
        self._workspace_id = workspace_id
        self._project_id = project_id

    def list_models(
        self,
        *,
        config_key: str = "default",
        include_disabled: bool = True,
        workspace_id: str | None = None,
        timeout_s: float | None = None,
    ) -> dict[str, Any]:
        res = self._client.execute_operation(
            "ai.listModels",
            {
                "configKey": config_key,
                "includeDisabled": include_disabled,
            },
            workspace_id=workspace_id or self._workspace_id,
            project_id=None,
            timeout_s=timeout_s,
        )
        return self._client._require_sync_data(res, "ai.listModels")

    def configure_models(
        self,
        *,
        config_key: str = "default",
        default_model_id: str | None = None,
        backend: str | None = None,
        device: str | None = None,
        gpu_concurrency_limit: int | None = None,
        auto_reconstruct_3d: bool | None = None,
        model_endpoint: str | None = None,
        model_presets: Mapping[str, Mapping[str, Any] | None] | None = None,
        backend_labels: Mapping[str, str | None] | None = None,
        idempotency_key: str | None = None,
        workspace_id: str | None = None,
        timeout_s: float | None = None,
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {"configKey": config_key}
        if default_model_id is not None:
            payload["defaultModelId"] = default_model_id
        if backend is not None:
            payload["backend"] = backend
        if device is not None:
            payload["device"] = device
        if gpu_concurrency_limit is not None:
            payload["gpuConcurrencyLimit"] = int(gpu_concurrency_limit)
        if auto_reconstruct_3d is not None:
            payload["autoReconstruct3d"] = bool(auto_reconstruct_3d)
        if model_endpoint is not None:
            payload["modelEndpoint"] = model_endpoint
        if model_presets is not None:
            payload["modelPresets"] = {
                str(k): (dict(v) if isinstance(v, Mapping) else None)
                for k, v in model_presets.items()
            }
        if backend_labels is not None:
            payload["backendLabels"] = {
                str(k): (str(v) if v is not None else None)
                for k, v in backend_labels.items()
            }
        idem = idempotency_key or f"py-ai-cfg-{uuid.uuid4().hex[:16]}"
        res = self._client.execute_operation(
            "ai.configureModels",
            payload,
            workspace_id=workspace_id or self._workspace_id,
            project_id=None,
            idempotency_key=idem,
            timeout_s=timeout_s,
        )
        return {
            "data": self._client._require_sync_data(res, "ai.configureModels"),
            "receipt": res.get("receipt"),
            "replayed": bool(res.get("replayed", False)),
        }

    def prepare_weights(
        self,
        model_id: str,
        *,
        verify_only: bool = False,
        config_key: str = "default",
        idempotency_key: str | None = None,
        workspace_id: str | None = None,
        timeout_s: float | None = None,
    ) -> AiPrepareWeightsJobHandle:
        resolved_ws = self._client._resolve_required_workspace_id(
            workspace_id or self._workspace_id,
            operation_id="ai.prepareWeights",
        )
        idem = idempotency_key or f"py-ai-prep-{uuid.uuid4().hex[:16]}"
        res = self._client.execute_operation(
            "ai.prepareWeights",
            {
                "modelId": model_id,
                "verifyOnly": bool(verify_only),
                "configKey": config_key,
            },
            workspace_id=resolved_ws,
            project_id=None,
            idempotency_key=idem,
            timeout_s=timeout_s,
        )
        if not isinstance(res.get("jobId"), str):
            raise MedicalSpatialError(
                "Expected asynchronous job response from ai.prepareWeights.",
                code="INTERNAL_ERROR",
                http_status=200,
                operation_id="ai.prepareWeights",
            )
        return AiPrepareWeightsJobHandle(
            self._client,
            job_id=str(res["jobId"]),
            workspace_id=resolved_ws,
            operation_id="ai.prepareWeights",
            status=str(res.get("status", "queued")),
            replayed=bool(res.get("replayed", False)),
        )

    def run_segmentation(
        self,
        volume: ArtifactRef | Mapping[str, Any] | str,
        *,
        model_id: str | None = None,
        backend: str | None = None,
        device: str | None = None,
        fallback_to_cpu: bool = True,
        result_mode: str = "derived-segmentation-set",
        auto_reconstruct_3d: bool | None = None,
        name: str | None = None,
        run_id: str | None = None,
        draft_id: str | None = None,
        expected_head: ArtifactRef | Mapping[str, Any] | str | None = None,
        target_segment_id: str | None = None,
        authorized_roi_ijk: Sequence[int] | None = None,
        prompts: Sequence[Mapping[str, Any]] | None = None,
        config_key: str = "default",
        idempotency_key: str | None = None,
        workspace_id: str | None = None,
        project_id: str | None = None,
        timeout_s: float | None = None,
    ) -> AiRunSegmentationJobHandle:
        resolved_ws = self._client._resolve_required_workspace_id(
            workspace_id or self._workspace_id,
            operation_id="ai.runSegmentation",
        )
        resolved_proj = self._client._resolve_project_id(
            project_id if project_id is not None else (self._project_id if self._project_id is not None else _UNSET)
        )
        if not resolved_proj:
            raise ValidationError(
                "project_id is required for ai.runSegmentation.",
                code="INVALID_ARGUMENT",
                details={"field": "projectId"},
                operation_id="ai.runSegmentation",
            )
        vol_ref = ArtifactRef.parse(volume).to_dict()
        payload: dict[str, Any] = {
            "volume": vol_ref,
            "fallbackToCpu": bool(fallback_to_cpu),
            "resultMode": result_mode,
            "configKey": config_key,
        }
        if model_id is not None:
            payload["modelId"] = model_id
        if backend is not None:
            payload["backend"] = backend
        if device is not None:
            payload["device"] = device
        if auto_reconstruct_3d is not None:
            payload["autoReconstruct3d"] = bool(auto_reconstruct_3d)
        if name is not None:
            payload["name"] = name
        if run_id is not None:
            payload["runId"] = run_id
        if draft_id is not None:
            payload["draftId"] = draft_id
        if expected_head is not None:
            payload["expectedHead"] = ArtifactRef.parse(expected_head).to_dict()
        if target_segment_id is not None:
            payload["targetSegmentId"] = target_segment_id
        if authorized_roi_ijk is not None:
            payload["authorizedRoiIjk"] = list(validate_roi_ijk(authorized_roi_ijk))
        if prompts is not None:
            payload["prompts"] = [dict(p) for p in prompts]

        idem = idempotency_key or f"py-ai-run-{uuid.uuid4().hex[:16]}"
        res = self._client.execute_operation(
            "ai.runSegmentation",
            payload,
            workspace_id=resolved_ws,
            project_id=resolved_proj,
            idempotency_key=idem,
            timeout_s=timeout_s,
        )
        if not isinstance(res.get("jobId"), str):
            raise MedicalSpatialError(
                "Expected asynchronous job response from ai.runSegmentation.",
                code="INTERNAL_ERROR",
                http_status=200,
                operation_id="ai.runSegmentation",
            )
        return AiRunSegmentationJobHandle(
            self._client,
            job_id=str(res["jobId"]),
            workspace_id=resolved_ws,
            operation_id="ai.runSegmentation",
            status=str(res.get("status", "queued")),
            replayed=bool(res.get("replayed", False)),
        )


class VolumeJobHandle(JobHandle):
    """Typed handle for an asynchronous `spatial.volume` job."""

    def result(
        self,
        *,
        poll_interval_s: float = 0.05,
        timeout_s: float = 120.0,
        request_timeout_s: float | None = None,
        on_progress: Callable[[dict[str, Any]], None] | None = None,
    ) -> dict[str, Any]:
        job = self.wait(
            poll_interval_s=poll_interval_s,
            timeout_s=timeout_s,
            request_timeout_s=request_timeout_s,
            on_progress=on_progress,
            raise_on_failure=False,
        )
        return _format_volume_result(job, replayed=self.replayed)


def _format_algorithm_submit_result(job: Mapping[str, Any], *, replayed: bool) -> dict[str, Any]:
    if job.get("status") != "succeeded" or not isinstance(job.get("result"), Mapping):
        raise _job_failure_to_error(job, fallback_operation_id="algorithm.submitResult")
    output = dict(job["result"])
    return {
        "jobId": job["jobId"],
        "status": job["status"],
        "replayed": replayed,
        "job": dict(job),
        "receipt": job.get("receipt"),
        "data": output,
        "resultType": output.get("resultType"),
        "publishedArtifact": output.get("publishedArtifact"),
        "publishedArtifactKind": output.get("publishedArtifactKind"),
        "draft": output.get("draft"),
        "segmentation": output.get("segmentation"),
        "measurement": output.get("measurement"),
        "targetGrid": output.get("targetGrid"),
        "maskDelta": output.get("maskDelta"),
        "measurementSummary": output.get("measurementSummary"),
        "externalAlgorithmProvenance": output.get("externalAlgorithmProvenance"),
    }


class AlgorithmSubmitJobHandle(JobHandle):
    """Typed handle for an asynchronous `algorithm.submitResult` job."""

    def result(
        self,
        *,
        poll_interval_s: float = 0.05,
        timeout_s: float = 120.0,
        request_timeout_s: float | None = None,
        on_progress: Callable[[dict[str, Any]], None] | None = None,
    ) -> dict[str, Any]:
        job = self.wait(
            poll_interval_s=poll_interval_s,
            timeout_s=timeout_s,
            request_timeout_s=request_timeout_s,
            on_progress=on_progress,
            raise_on_failure=False,
        )
        return _format_algorithm_submit_result(job, replayed=self.replayed)


def _extract_volume_nifti_metadata(
    output: Mapping[str, Any],
) -> tuple[str | None, str | None, dict[str, Any] | None]:
    """Extract `(nifti_version, compression, regular_grid)` from Core's `ExportVolumeNiftiOutput`."""
    manifest = output.get("manifest") if isinstance(output.get("manifest"), Mapping) else {}
    nifti_file = (
        manifest.get("niftiFile") if isinstance(manifest.get("niftiFile"), Mapping) else {}
    )
    nifti_version = nifti_file.get("niftiVersion") or output.get("niftiVersion")
    compression = nifti_file.get("compression") or output.get("compression")

    regular_grid: dict[str, Any] | None = None
    spatial = output.get("spatial") if isinstance(output.get("spatial"), Mapping) else None
    if (
        spatial is not None
        and isinstance(spatial.get("dimensionsXYZ"), list)
        and isinstance(spatial.get("voxelToWorld"), list)
        and isinstance(spatial.get("frameId"), str)
        and isinstance(manifest.get("dtype"), str)
    ):
        spatial_ref: dict[str, Any] = {
            "schemaVersion": SCHEMA_VERSION,
            "kind": "patient",
            "frameId": spatial["frameId"],
            "coordinateSystem": str(spatial.get("coordinateSystem") or "LPS"),
            "unit": str(spatial.get("unit") or "mm"),
        }
        if isinstance(spatial.get("dicomFrameOfReferenceUID"), str):
            spatial_ref["dicomFrameOfReferenceUID"] = spatial["dicomFrameOfReferenceUID"]
        regular_grid = {
            "schemaVersion": SCHEMA_VERSION,
            "spatial": spatial_ref,
            "dimensionsXYZ": [int(v) for v in spatial["dimensionsXYZ"]],
            "voxelToWorld": [float(v) for v in spatial["voxelToWorld"]],
            "voxelConvention": "zero-based-voxel-center",
            "storageOrder": "x-fastest",
            "dtype": manifest["dtype"],
        }
    elif isinstance(output.get("regularGrid"), Mapping):
        regular_grid = dict(output["regularGrid"])

    return (
        str(nifti_version) if isinstance(nifti_version, str) else None,
        str(compression) if isinstance(compression, str) else None,
        regular_grid,
    )


class ExportVolumeNiftiJobHandle(JobHandle):
    """Typed handle for an asynchronous `export.volumeNifti` job."""

    def result(
        self,
        *,
        poll_interval_s: float = 0.05,
        timeout_s: float = 180.0,
        request_timeout_s: float | None = None,
        on_progress: Callable[[dict[str, Any]], None] | None = None,
    ) -> dict[str, Any]:
        job = self.wait(
            poll_interval_s=poll_interval_s,
            timeout_s=timeout_s,
            request_timeout_s=request_timeout_s,
            on_progress=on_progress,
            raise_on_failure=False,
        )
        if job.get("status") != "succeeded" or not isinstance(job.get("result"), Mapping):
            raise _job_failure_to_error(job, fallback_operation_id="export.volumeNifti")
        output = dict(job["result"])
        nifti_version, compression, regular_grid = _extract_volume_nifti_metadata(output)
        return {
            "jobId": job["jobId"],
            "status": job["status"],
            "replayed": self.replayed,
            "job": dict(job),
            "receipt": job.get("receipt"),
            "output": output,
            "exportId": output.get("exportId"),
            "files": output.get("files", []),
            "niftiVersion": nifti_version,
            "compression": compression,
            "sourceVolume": output.get("sourceVolume"),
            "regularGrid": regular_grid,
        }


class _ScopedNamespace:
    def __init__(
        self,
        client: MedicalSpatialClient,
        *,
        workspace_id: str | None = None,
        project_id: str | None = None,
    ) -> None:
        self._client = client
        self._bound_workspace_id = workspace_id
        self._bound_project_id = project_id

    def _ws(self, workspace_id: str | None) -> str | None:
        return workspace_id if workspace_id is not None else self._bound_workspace_id

    def _proj(self, project_id: Any) -> Any:
        if project_id is not _UNSET:
            return project_id
        if self._bound_project_id is not None:
            return self._bound_project_id
        return _UNSET


class ExportsAPI(_ScopedNamespace):
    """Lossless export operations (`export.*`) and streaming SHA-256-verified NIfTI download."""

    def submit_volume_nifti(
        self,
        volume: ArtifactRef | Mapping[str, Any] | str,
        *,
        compression: str = "gzip",
        nifti_version: str = "nifti-1",
        export_id: str | None = None,
        idempotency_key: str | None = None,
        workspace_id: str | None = None,
        project_id: Any = _UNSET,
        timeout_s: float | None = None,
    ) -> ExportVolumeNiftiJobHandle:
        ref = ArtifactRef.parse(volume)
        key = (
            idempotency_key.strip()
            if isinstance(idempotency_key, str) and idempotency_key.strip()
            else f"py-export-vol-nifti-{uuid.uuid4().hex[:12]}"
        )
        payload: dict[str, Any] = {
            "schemaVersion": SCHEMA_VERSION,
            "volume": ref.to_dict(),
            "compression": compression,
            "niftiVersion": nifti_version,
        }
        if export_id is not None:
            payload["exportId"] = export_id

        resolved_ws = self._client._resolve_required_workspace_id(
            self._ws(workspace_id),
            operation_id="export.volumeNifti",
        )
        res = self._client.execute_operation(
            "export.volumeNifti",
            payload,
            workspace_id=resolved_ws,
            project_id=self._proj(project_id),
            idempotency_key=key,
            timeout_s=timeout_s,
        )
        if not isinstance(res.get("jobId"), str):
            raise MedicalSpatialError(
                "Expected asynchronous job response from export.volumeNifti.",
                code="INTERNAL_ERROR",
                http_status=200,
                operation_id="export.volumeNifti",
            )
        return ExportVolumeNiftiJobHandle(
            self._client,
            job_id=res["jobId"],
            workspace_id=resolved_ws,
            operation_id="export.volumeNifti",
            status=str(res.get("status", "queued")),
            replayed=bool(res.get("replayed", False)),
        )

    def volume_nifti(
        self,
        volume: ArtifactRef | Mapping[str, Any] | str,
        *,
        compression: str = "gzip",
        nifti_version: str = "nifti-1",
        export_id: str | None = None,
        idempotency_key: str | None = None,
        wait: bool = True,
        poll_interval_s: float = 0.05,
        wait_timeout_s: float = 180.0,
        on_progress: Callable[[dict[str, Any]], None] | None = None,
        workspace_id: str | None = None,
        project_id: Any = _UNSET,
        timeout_s: float | None = None,
    ) -> dict[str, Any] | ExportVolumeNiftiJobHandle:
        handle = self.submit_volume_nifti(
            volume,
            compression=compression,
            nifti_version=nifti_version,
            export_id=export_id,
            idempotency_key=idempotency_key,
            workspace_id=workspace_id,
            project_id=project_id,
            timeout_s=timeout_s,
        )
        if not wait:
            return handle
        return handle.result(
            poll_interval_s=poll_interval_s,
            timeout_s=wait_timeout_s,
            request_timeout_s=timeout_s,
            on_progress=on_progress,
        )

    def inspect(
        self,
        export_id: str,
        *,
        workspace_id: str | None = None,
        project_id: Any = _UNSET,
        timeout_s: float | None = None,
    ) -> dict[str, Any]:
        res = self._client.execute_operation(
            "export.inspect",
            {"schemaVersion": SCHEMA_VERSION, "exportId": export_id},
            workspace_id=self._ws(workspace_id),
            project_id=self._proj(project_id),
            timeout_s=timeout_s,
        )
        return self._client._require_sync_data(res, "export.inspect")

    def download_nifti(
        self,
        volume: ArtifactRef | Mapping[str, Any] | str,
        dest_path: str | os.PathLike[str],
        *,
        compression: str | None = None,
        nifti_version: str = "nifti-1",
        export_id: str | None = None,
        idempotency_key: str | None = None,
        poll_interval_s: float = 0.05,
        wait_timeout_s: float = 180.0,
        chunk_size: int = 262_144,
        on_progress: Callable[[dict[str, Any]], None] | None = None,
        workspace_id: str | None = None,
        project_id: Any = _UNSET,
        timeout_s: float | None = None,
    ) -> dict[str, Any]:
        """
        Export a pinned scalar volume via `export.volumeNifti` and stream the resulting
        lossless NIfTI asset directly to `dest_path` while verifying exact SHA-256 & byte length.
        Zero numpy / SimpleITK / VTK imports required.
        """
        dest = Path(dest_path)
        resolved_compression = compression
        if resolved_compression is None:
            resolved_compression = (
                "none" if dest.name.lower().endswith(".nii") else "gzip"
            )

        export_res = self.volume_nifti(
            volume,
            compression=resolved_compression,
            nifti_version=nifti_version,
            export_id=export_id,
            idempotency_key=idempotency_key,
            wait=True,
            poll_interval_s=poll_interval_s,
            wait_timeout_s=wait_timeout_s,
            on_progress=on_progress,
            workspace_id=workspace_id,
            project_id=project_id,
            timeout_s=timeout_s,
        )
        assert isinstance(export_res, dict)
        output = export_res["output"]
        files = output.get("files") if isinstance(output.get("files"), list) else []
        primary = next(
            (
                f
                for f in files
                if isinstance(f, Mapping) and f.get("role") == "nifti-volume"
            ),
            None,
        )
        if primary is None or not isinstance(primary.get("asset"), Mapping):
            raise MedicalSpatialError(
                "export.volumeNifti succeeded without a primary nifti-volume file entry.",
                code="INTERNAL_ERROR",
                http_status=500,
                operation_id="export.volumeNifti",
            )

        asset = primary["asset"]
        asset_id = str(asset["assetId"])
        expected_sha256 = str(asset["sha256"]).lower()
        expected_byte_length = int(asset["byteLength"])

        resolved_ws = self._client._resolve_required_workspace_id(
            self._ws(workspace_id),
            operation_id="asset.read",
        )
        resolved_proj = self._client._resolve_project_id(self._proj(project_id))
        params: dict[str, str] = {"workspaceId": resolved_ws}
        if resolved_proj:
            params["projectId"] = resolved_proj
        url_path = f"/v1/assets/{quote(asset_id, safe='')}?{urlencode(params)}"
        effective_timeout = self._client.timeout_s if timeout_s is None else float(timeout_s)
        req_headers = self._client._build_headers()

        dest.parent.mkdir(parents=True, exist_ok=True)
        tmp_fd, tmp_name = tempfile.mkstemp(
            prefix=".ms-nifti-",
            suffix=".part",
            dir=str(dest.parent),
        )
        tmp_path = Path(tmp_name)
        hasher = hashlib.sha256()
        total_bytes = 0
        try:
            with os.fdopen(tmp_fd, "wb") as out_fh:
                try:
                    with self._client._http.stream(
                        "GET",
                        url_path,
                        headers=req_headers,
                        timeout=httpx.Timeout(effective_timeout),
                    ) as response:
                        if response.status_code >= 400:
                            response.read()
                            try:
                                err_payload = response.json()
                            except ValueError:
                                err_payload = None
                            raise error_from_api_payload(
                                response.status_code,
                                err_payload,
                                fallback_operation_id="asset.read",
                            )
                        for chunk in response.iter_bytes(chunk_size=max(1024, int(chunk_size))):
                            if not chunk:
                                continue
                            out_fh.write(chunk)
                            hasher.update(chunk)
                            total_bytes += len(chunk)
                except httpx.TimeoutException as exc:
                    raise NetworkTimeoutError(
                        f"Streaming download timed out after {effective_timeout}s.",
                        code="NETWORK_TIMEOUT",
                        retryable=True,
                        operation_id="export.volumeNifti",
                    ) from exc
                except httpx.HTTPError as exc:
                    raise ServiceUnreachableError(
                        f"Failed to stream exported NIfTI asset ({type(exc).__name__}).",
                        code="SERVICE_UNREACHABLE",
                        retryable=True,
                        operation_id="export.volumeNifti",
                    ) from exc

            computed_sha256 = hasher.hexdigest().lower()
            if computed_sha256 != expected_sha256 or total_bytes != expected_byte_length:
                raise ValidationError(
                    f'SHA-256 verification failed for downloaded NIfTI asset "{asset_id}".',
                    code="CORRUPT_ASSET",
                    http_status=422,
                    retryable=False,
                    details={
                        "assetId": asset_id,
                        "expectedSha256": expected_sha256,
                        "computedSha256": computed_sha256,
                        "expectedByteLength": expected_byte_length,
                        "receivedByteLength": total_bytes,
                    },
                    operation_id="export.volumeNifti",
                )
            os.replace(tmp_path, dest)
        except BaseException:
            try:
                tmp_path.unlink(missing_ok=True)
            except OSError:
                pass
            raise

        nifti_version_out, compression_out, regular_grid_out = (
            _extract_volume_nifti_metadata(output)
        )
        return {
            "exportId": output["exportId"],
            "fileName": primary["fileName"],
            "assetId": asset_id,
            "sha256": computed_sha256,
            "byteLength": total_bytes,
            "sha256Verified": True,
            "compression": compression_out,
            "niftiVersion": nifti_version_out,
            "sourceVolume": output.get("sourceVolume"),
            "regularGrid": regular_grid_out,
            "output": output,
        }


class ProjectsAPI(_ScopedNamespace):
    """Project creation, listing, inspection, and scoped ProjectClient binding."""

    def list(
        self,
        *,
        workspace_id: str | None = None,
        limit: int | None = None,
        cursor: str | None = None,
        timeout_s: float | None = None,
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {}
        if limit is not None:
            payload["limit"] = limit
        if cursor is not None:
            payload["cursor"] = cursor
        res = self._client.execute_operation(
            "project.list",
            payload,
            workspace_id=self._ws(workspace_id),
            project_id=None,
            timeout_s=timeout_s,
        )
        return self._client._require_sync_data(res, "project.list")

    def create(
        self,
        name: str,
        *,
        project_id: str | None = None,
        idempotency_key: str | None = None,
        workspace_id: str | None = None,
        timeout_s: float | None = None,
    ) -> dict[str, Any]:
        key = idempotency_key.strip() if isinstance(idempotency_key, str) and idempotency_key.strip() else f"py-project-create-{uuid.uuid4().hex[:12]}"
        payload: dict[str, Any] = {"name": name}
        if project_id is not None:
            payload["projectId"] = project_id
        res = self._client.execute_operation(
            "project.create",
            payload,
            workspace_id=self._ws(workspace_id),
            project_id=None,
            idempotency_key=key,
            timeout_s=timeout_s,
        )
        data = self._client._require_sync_data(res, "project.create")
        receipt = res.get("receipt")
        if not isinstance(receipt, dict):
            raise MedicalSpatialError(
                "Missing operation receipt from project.create.",
                code="INTERNAL_ERROR",
                http_status=200,
                operation_id="project.create",
            )
        return {
            "workspaceId": data["workspaceId"],
            "projectId": data["projectId"],
            "project": data["project"],
            "receipt": receipt,
            "replayed": bool(res.get("replayed", False)),
        }

    def inspect(
        self,
        project_id: str | None = None,
        *,
        workspace_id: str | None = None,
        kind: str | None = None,
        limit: int | None = None,
        cursor: str | None = None,
        timeout_s: float | None = None,
    ) -> dict[str, Any]:
        resolved_project_id = project_id if project_id is not None else self._bound_project_id
        payload: dict[str, Any] = {}
        if kind is not None:
            payload["kind"] = kind
        if limit is not None:
            payload["limit"] = limit
        if cursor is not None:
            payload["cursor"] = cursor
        res = self._client.execute_operation(
            "project.inspect",
            payload,
            workspace_id=self._ws(workspace_id),
            project_id=resolved_project_id if resolved_project_id is not None else _UNSET,
            timeout_s=timeout_s,
        )
        return self._client._require_sync_data(res, "project.inspect")

    def open(
        self,
        project_id: str,
        *,
        workspace_id: str | None = None,
    ) -> ProjectClient:
        resolved_ws = self._client._resolve_required_workspace_id(
            self._ws(workspace_id),
            operation_id="project.open",
        )
        trimmed = project_id.strip() if isinstance(project_id, str) else ""
        if not trimmed:
            raise ValidationError(
                "project_id must be a non-empty string.",
                code="INVALID_ARGUMENT",
                http_status=400,
                operation_id="project.open",
            )
        return ProjectClient(self._client, workspace_id=resolved_ws, project_id=trimmed)


class ArtifactsAPI(_ScopedNamespace):
    """Artifact catalog listing and pinned immutable revision inspection."""

    def list(
        self,
        *,
        workspace_id: str | None = None,
        project_id: Any = _UNSET,
        kind: str | None = None,
        limit: int | None = None,
        cursor: str | None = None,
        timeout_s: float | None = None,
    ) -> dict[str, Any]:
        resolved_ws = self._client._resolve_required_workspace_id(
            self._ws(workspace_id),
            operation_id="artifacts.list",
        )
        resolved_proj = self._client._resolve_project_id(self._proj(project_id))
        params: dict[str, str] = {"workspaceId": resolved_ws}
        if resolved_proj:
            params["projectId"] = resolved_proj
        if kind is not None:
            params["kind"] = kind
        if limit is not None:
            params["limit"] = str(limit)
        if cursor is not None:
            params["cursor"] = cursor

        _, body = self._client._request_json(
            "GET",
            f"/v1/artifacts?{urlencode(params)}",
            operation_id="artifacts.list",
            timeout_s=timeout_s,
        )
        return dict(body["data"])

    def get_revision(
        self,
        artifact_id: str,
        revision: int,
        *,
        workspace_id: str | None = None,
        project_id: Any = _UNSET,
        timeout_s: float | None = None,
    ) -> dict[str, Any]:
        ref = ArtifactRef(id=artifact_id, revision=revision)
        resolved_ws = self._client._resolve_required_workspace_id(
            self._ws(workspace_id),
            operation_id="artifacts.getRevision",
        )
        resolved_proj = self._client._resolve_project_id(self._proj(project_id))
        params: dict[str, str] = {"workspaceId": resolved_ws}
        if resolved_proj:
            params["projectId"] = resolved_proj

        _, body = self._client._request_json(
            "GET",
            f"/v1/artifacts/{quote(ref.id, safe='')}/revisions/{ref.revision}?{urlencode(params)}",
            operation_id="artifacts.getRevision",
            timeout_s=timeout_s,
        )
        return dict(body["data"])

    def inspect(
        self,
        ref_or_id: ArtifactRef | Mapping[str, Any] | str,
        revision: int | None = None,
        *,
        workspace_id: str | None = None,
        project_id: Any = _UNSET,
        timeout_s: float | None = None,
    ) -> dict[str, Any]:
        """Inspect a pinned artifact revision by ArtifactRef, '<id>@<rev>', dict, or (id, revision)."""
        if revision is not None:
            if not isinstance(ref_or_id, str):
                raise ValidationError(
                    "When revision is supplied separately, ref_or_id must be an artifact ID string.",
                    code="INVALID_ARGUMENT",
                    operation_id="artifacts.getRevision",
                )
            ref = ArtifactRef(id=ref_or_id, revision=revision)
        else:
            ref = ArtifactRef.parse(ref_or_id)
        return self.get_revision(
            ref.id,
            ref.revision,
            workspace_id=workspace_id,
            project_id=project_id,
            timeout_s=timeout_s,
        )


class SegmentationsAPI(_ScopedNamespace):
    """Segmentation revision metadata inspection, local ROI mask reads, and validated patch writeback."""

    def inspect(
        self,
        segmentation: ArtifactRef | Mapping[str, Any] | str,
        *,
        workspace_id: str | None = None,
        project_id: Any = _UNSET,
        timeout_s: float | None = None,
    ) -> dict[str, Any]:
        ref = ArtifactRef.parse(segmentation)
        res = self._client.execute_operation(
            "segmentation.inspect",
            {"segmentation": ref.to_dict()},
            workspace_id=self._ws(workspace_id),
            project_id=self._proj(project_id),
            timeout_s=timeout_s,
        )
        return self._client._require_sync_data(res, "segmentation.inspect")

    def read_mask(
        self,
        segmentation: ArtifactRef | Mapping[str, Any] | str,
        *,
        segment_id: str | None = None,
        segment_number: int | None = None,
        z_slice: int | None = None,
        z_range: Sequence[int] | None = None,
        bbox2d: Sequence[int] | None = None,
        roi_ijk: Sequence[int] | None = None,
        encoding: str = "packed-lsb",
        workspace_id: str | None = None,
        project_id: Any = _UNSET,
        timeout_s: float | None = None,
    ) -> dict[str, Any]:
        """Read a local mask bitmap slice or ROI (pure Python, zero NumPy; requires explicit segment target)."""
        if (segment_id is None or not str(segment_id).strip()) and segment_number is None:
            raise ValidationError(
                'Specify an explicit "segment_id" (or "segment_number") when reading a segmentation mask; multi-object segmentations never silently default to segment 0.',
                code="INVALID_ARGUMENT",
                http_status=400,
                details={"field": "segment_id", "reason": "EXPLICIT_SEGMENT_REQUIRED"},
                operation_id="segmentation.readMask",
            )
        ref = ArtifactRef.parse(segmentation)
        payload: dict[str, Any] = {
            "segmentation": ref.to_dict(),
            "encoding": encoding,
        }
        if segment_id is not None:
            payload["segmentId"] = segment_id.strip()
        if segment_number is not None:
            payload["segmentNumber"] = segment_number
        if z_slice is not None:
            payload["zSlice"] = z_slice
        if z_range is not None:
            payload["zRange"] = list(z_range)
        if bbox2d is not None:
            payload["bbox2d"] = list(bbox2d)
        if roi_ijk is not None:
            payload["roiIjk"] = list(roi_ijk)

        res = self._client.execute_operation(
            "segmentation.readMask",
            payload,
            workspace_id=self._ws(workspace_id),
            project_id=self._proj(project_id),
            timeout_s=timeout_s,
        )
        return self._client._require_sync_data(res, "segmentation.readMask")

    def read_mask_array(
        self,
        segmentation: ArtifactRef | Mapping[str, Any] | str,
        *,
        segment_id: str | None = None,
        roi_ijk: Sequence[int] | None = None,
        z_slice: int | None = None,
        z_range: Sequence[int] | None = None,
        bbox2d: Sequence[int] | None = None,
        encoding: str = "u8-base64",
        workspace_id: str | None = None,
        project_id: Any = _UNSET,
        timeout_s: float | None = None,
    ) -> LocalMaskRoi:
        """
        Explicitly allocate a local binary `uint8` ZYX NumPy array for one named segment.

        Requires optional `medical-spatial[numpy]`. Never defaults to segment 0.
        """
        if segment_id is None or not isinstance(segment_id, str) or not segment_id.strip():
            raise ValidationError(
                'Explicit "segment_id" is required to read a mask array; multi-object segmentations never silently guess segment 0.',
                code="INVALID_ARGUMENT",
                http_status=400,
                details={"field": "segment_id", "reason": "EXPLICIT_SEGMENT_REQUIRED"},
                operation_id="segmentation.readMask",
            )
        # Validate optional numpy availability before issuing network roundtrips.
        from .arrays import require_numpy  # noqa: PLC0415

        require_numpy("segmentations.read_mask_array")

        seg_detail = self.inspect(
            segmentation,
            workspace_id=workspace_id,
            project_id=project_id,
            timeout_s=timeout_s,
        )
        source_grid = seg_detail["regularGrid"]
        target_seg_id = segment_id.strip()
        seg_meta = next(
            (s for s in seg_detail.get("segments", []) if s.get("segmentId") == target_seg_id),
            None,
        )
        effective_roi = roi_ijk
        if effective_roi is None and z_slice is None and z_range is None:
            nx, ny, nz = (int(v) for v in source_grid["dimensionsXYZ"])
            effective_roi = [0, nx, 0, ny, 0, nz]

        read_out = self.read_mask(
            segmentation,
            segment_id=target_seg_id,
            z_slice=z_slice,
            z_range=z_range,
            bbox2d=bbox2d,
            roi_ijk=effective_roi,
            encoding=encoding,
            workspace_id=workspace_id,
            project_id=project_id,
            timeout_s=timeout_s,
        )
        return decode_read_mask_roi(
            read_out,
            source_grid=source_grid,
            source_volume=ArtifactRef.parse(seg_detail["targetVolume"]) if seg_detail.get("targetVolume") else None,
            source_segmentation_content_digest_sha256=seg_detail.get("contentDigestSha256"),
            source_segment_logical_mask_sha256=seg_meta.get("logicalMaskSha256") if isinstance(seg_meta, Mapping) else None,
            operation_id="segmentation.readMask",
        )

    def apply_patch(
        self,
        draft_id: str,
        expected_head: ArtifactRef | Mapping[str, Any] | str,
        *,
        segment_id: str | None = None,
        bbox_ijk: Sequence[int] | None = None,
        expected_before_digest_sha256: str | None = None,
        expected_before_bits_base64: str | None = None,
        patch_encoding: str | None = None,
        payload_base64: str | None = None,
        xor_bits_base64: str | None = None,
        patch_asset_id: str | None = None,
        segment_patches: Sequence[Mapping[str, Any]] | None = None,
        inverse_of_patch_revision: int | None = None,
        expected_grid: Mapping[str, Any] | None = None,
        expected_frame_id: str | None = None,
        expected_grid_digest_sha256: str | None = None,
        roi_ijk: Sequence[int] | None = None,
        allowed_segment_ids: Sequence[str] | None = None,
        comment_grant_id: str | None = None,
        partition_policy: Mapping[str, Any] | None = None,
        display_state: Mapping[str, Any] | None = None,
        command_id: str | None = None,
        idempotency_key: str | None = None,
        workspace_id: str | None = None,
        project_id: Any = _UNSET,
        timeout_s: float | None = None,
    ) -> dict[str, Any]:
        """Apply an explicit validated local binary XOR patch (or inverse patch) to an open draft."""
        head_ref = ArtifactRef.parse(expected_head)
        key = (
            idempotency_key.strip()
            if isinstance(idempotency_key, str) and idempotency_key.strip()
            else f"py-apply-patch-{uuid.uuid4().hex[:12]}"
        )
        payload: dict[str, Any] = {
            "draftId": draft_id,
            "expectedHead": head_ref.to_dict(),
        }
        if command_id is not None:
            payload["commandId"] = command_id
        if segment_id is not None:
            payload["segmentId"] = segment_id
        if bbox_ijk is not None:
            payload["bboxIjk"] = [int(v) for v in bbox_ijk]
        if expected_before_digest_sha256 is not None:
            payload["expectedBeforeDigestSha256"] = expected_before_digest_sha256
        if expected_before_bits_base64 is not None:
            payload["expectedBeforeBitsBase64"] = expected_before_bits_base64
        if patch_encoding is not None:
            payload["patchEncoding"] = patch_encoding
        if payload_base64 is not None:
            payload["payloadBase64"] = payload_base64
        if xor_bits_base64 is not None:
            payload["xorBitsBase64"] = xor_bits_base64
        if patch_asset_id is not None:
            payload["patchAssetId"] = patch_asset_id
        if segment_patches is not None:
            payload["segmentPatches"] = [dict(p) for p in segment_patches]
        if inverse_of_patch_revision is not None:
            payload["inverseOfPatchRevision"] = inverse_of_patch_revision
        if expected_grid is not None:
            payload["expectedGrid"] = dict(expected_grid)
        if expected_frame_id is not None:
            payload["expectedFrameId"] = expected_frame_id
        if expected_grid_digest_sha256 is not None:
            payload["expectedGridDigestSha256"] = expected_grid_digest_sha256
        if roi_ijk is not None:
            payload["roiIjk"] = [int(v) for v in roi_ijk]
        if allowed_segment_ids is not None:
            payload["allowedSegmentIds"] = list(allowed_segment_ids)
        if comment_grant_id is not None:
            payload["commentGrantId"] = comment_grant_id
        if partition_policy is not None:
            payload["partitionPolicy"] = dict(partition_policy)
        if display_state is not None:
            payload["displayState"] = dict(display_state)

        res = self._client.execute_operation(
            "segmentation.applyPatch",
            payload,
            workspace_id=self._ws(workspace_id),
            project_id=self._proj(project_id),
            idempotency_key=key,
            timeout_s=timeout_s,
        )
        data = self._client._require_sync_data(res, "segmentation.applyPatch")
        receipt = res.get("receipt")
        if not isinstance(receipt, dict):
            raise MedicalSpatialError(
                "Missing operation receipt from segmentation.applyPatch.",
                code="INTERNAL_ERROR",
                http_status=200,
                operation_id="segmentation.applyPatch",
            )
        return {
            **data,
            "receipt": receipt,
            "replayed": bool(res.get("replayed", False)),
        }

    def apply_mask_array(
        self,
        draft_id: str,
        expected_head: ArtifactRef | Mapping[str, Any] | str,
        *,
        roi: LocalMaskRoi,
        updated_array: Any | None = None,
        segment_id: str | None = None,
        expected_grid: Mapping[str, Any] | None = None,
        roi_ijk: Sequence[int] | None = None,
        allowed_segment_ids: Sequence[str] | None = None,
        comment_grant_id: str | None = None,
        partition_policy: Mapping[str, Any] | None = None,
        display_state: Mapping[str, Any] | None = None,
        command_id: str | None = None,
        idempotency_key: str | None = None,
        workspace_id: str | None = None,
        project_id: Any = _UNSET,
        timeout_s: float | None = None,
    ) -> dict[str, Any]:
        """
        Explicitly validate and write back a modified local NumPy ROI mask array into an open draft
        via `segmentation.applyPatch`.

        Validates target `segment_id`, grid/affine match, ZYX shape, `uint8` `{0, 1}` values,
        pre-value digest, and authorized ROI bounds before advancing the draft. Untouched segments
        and overlapping regions are preserved by Core.
        """
        if not isinstance(roi, LocalMaskRoi):
            raise ValidationError(
                "roi must be a LocalMaskRoi instance returned by read_mask_array() or read_roi_arrays().",
                code="INVALID_ARGUMENT",
                http_status=400,
                operation_id="segmentation.applyPatch",
            )
        target_seg = segment_id.strip() if isinstance(segment_id, str) and segment_id.strip() else roi.segment_id
        if not target_seg:
            raise ValidationError(
                'Explicit "segment_id" is required when applying a mask array.',
                code="INVALID_ARGUMENT",
                http_status=400,
                details={"field": "segment_id", "reason": "EXPLICIT_SEGMENT_REQUIRED"},
                operation_id="segmentation.applyPatch",
            )
        if segment_id is not None and target_seg != roi.segment_id:
            raise ValidationError(
                f'Target segment_id "{target_seg}" does not match LocalMaskRoi.segment_id "{roi.segment_id}".',
                code="INVALID_ARGUMENT",
                http_status=400,
                details={
                    "reason": "SEGMENT_ID_MISMATCH",
                    "requestedSegmentId": target_seg,
                    "roiSegmentId": roi.segment_id,
                },
                operation_id="segmentation.applyPatch",
            )

        effective_grid = roi.source_grid
        if expected_grid is not None:
            assert_grids_match(
                roi.source_grid,
                expected_grid,
                operation_id="segmentation.applyPatch",
            )
            effective_grid = dict(expected_grid)

        patch_spec = roi.build_bitmap_xor_patch(
            updated_array,
            operation_id="segmentation.applyPatch",
        )
        return self.apply_patch(
            draft_id=draft_id,
            expected_head=expected_head,
            segment_id=target_seg,
            bbox_ijk=patch_spec["bboxIjk"],
            expected_before_digest_sha256=patch_spec["expectedBeforeDigestSha256"],
            patch_encoding=patch_spec["patchEncoding"],
            payload_base64=patch_spec["payloadBase64"],
            expected_grid=effective_grid,
            roi_ijk=roi_ijk,
            allowed_segment_ids=allowed_segment_ids,
            comment_grant_id=comment_grant_id,
            partition_policy=partition_policy,
            display_state=display_state,
            command_id=command_id,
            idempotency_key=idempotency_key,
            workspace_id=workspace_id,
            project_id=project_id,
            timeout_s=timeout_s,
        )


class UploadsAPI(_ScopedNamespace):
    """Scoped expiring upload session staging for external algorithm results and imports."""

    def create_session(
        self,
        *,
        ttl_seconds: int | None = None,
        workspace_id: str | None = None,
        project_id: Any = _UNSET,
        timeout_s: float | None = None,
    ) -> dict[str, Any]:
        resolved_ws = self._client._resolve_required_workspace_id(
            self._ws(workspace_id),
            operation_id="uploads.createSession",
        )
        resolved_proj = self._client._resolve_project_id(self._proj(project_id))
        if not resolved_proj:
            raise ValidationError(
                "project_id is required to create a scoped upload session.",
                code="INVALID_ARGUMENT",
                http_status=400,
                operation_id="uploads.createSession",
            )
        body: dict[str, Any] = {
            "workspaceId": resolved_ws,
            "projectId": resolved_proj,
        }
        if ttl_seconds is not None:
            body["ttlSeconds"] = int(ttl_seconds)
        _, payload = self._client._request_json(
            "POST",
            "/v1/uploads",
            json_body=body,
            operation_id="uploads.createSession",
            timeout_s=timeout_s,
        )
        return dict(payload["data"])

    def stage_file(
        self,
        upload_session_id: str,
        file_name: str,
        data: bytes | bytearray | memoryview,
        *,
        media_type: str = "application/octet-stream",
        workspace_id: str | None = None,
        project_id: Any = _UNSET,
        timeout_s: float | None = None,
    ) -> dict[str, Any]:
        resolved_ws = self._ws(workspace_id) or self._client.workspace_id
        resolved_proj = self._client._resolve_project_id(self._proj(project_id))
        params: dict[str, str] = {"fileName": file_name}
        headers: dict[str, str] = {
            "Accept": "application/json",
            "Content-Type": media_type,
            "X-MS-File-Name": file_name,
        }
        if resolved_ws:
            params["workspaceId"] = resolved_ws
            headers["X-MS-Workspace-Id"] = resolved_ws
        if resolved_proj:
            params["projectId"] = resolved_proj
            headers["X-MS-Project-Id"] = resolved_proj

        raw_bytes = bytes(data)
        response = self._client._send(
            "POST",
            f"/v1/uploads/{quote(upload_session_id, safe='')}/files?{urlencode(params)}",
            content=raw_bytes,
            headers=headers,
            operation_id="uploads.stageFile",
            timeout_s=timeout_s,
        )
        try:
            payload = response.json()
        except ValueError as exc:
            raise MedicalSpatialError(
                f"Service returned non-JSON response for uploads.stageFile (HTTP {response.status_code}).",
                code="INTERNAL_ERROR",
                http_status=response.status_code,
                operation_id="uploads.stageFile",
            ) from exc
        if not isinstance(payload, dict) or not isinstance(payload.get("data"), Mapping):
            raise MedicalSpatialError(
                "Malformed uploads.stageFile response from service.",
                code="INTERNAL_ERROR",
                http_status=response.status_code,
                operation_id="uploads.stageFile",
            )
        return dict(payload["data"])

    def get_session(
        self,
        upload_session_id: str,
        *,
        workspace_id: str | None = None,
        project_id: Any = _UNSET,
        timeout_s: float | None = None,
    ) -> dict[str, Any]:
        resolved_ws = self._ws(workspace_id) or self._client.workspace_id
        resolved_proj = self._client._resolve_project_id(self._proj(project_id))
        params: dict[str, str] = {}
        if resolved_ws:
            params["workspaceId"] = resolved_ws
        if resolved_proj:
            params["projectId"] = resolved_proj
        qs = f"?{urlencode(params)}" if params else ""
        _, payload = self._client._request_json(
            "GET",
            f"/v1/uploads/{quote(upload_session_id, safe='')}{qs}",
            operation_id="uploads.getSession",
            timeout_s=timeout_s,
        )
        return dict(payload["data"])


class DraftsAPI(_ScopedNamespace):
    """Independent draft creation, inspection, listing, and review submission."""

    def create(
        self,
        base: ArtifactRef | Mapping[str, Any] | str,
        *,
        draft_id: str | None = None,
        adopted_from_review_id: str | None = None,
        adopted_segment_ids: Sequence[str] | None = None,
        adoption_note: str | None = None,
        comment_grant_id: str | None = None,
        idempotency_key: str | None = None,
        workspace_id: str | None = None,
        project_id: Any = _UNSET,
        timeout_s: float | None = None,
    ) -> dict[str, Any]:
        base_ref = ArtifactRef.parse(base)
        key = (
            idempotency_key.strip()
            if isinstance(idempotency_key, str) and idempotency_key.strip()
            else f"py-draft-create-{uuid.uuid4().hex[:12]}"
        )
        payload: dict[str, Any] = {"base": base_ref.to_dict()}
        if draft_id is not None:
            payload["draftId"] = draft_id
        if adopted_from_review_id is not None:
            payload["adoptedFromReviewId"] = adopted_from_review_id
        if adopted_segment_ids is not None:
            payload["adoptedSegmentIds"] = list(adopted_segment_ids)
        if adoption_note is not None:
            payload["adoptionNote"] = adoption_note
        if comment_grant_id is not None:
            payload["commentGrantId"] = comment_grant_id

        res = self._client.execute_operation(
            "draft.create",
            payload,
            workspace_id=self._ws(workspace_id),
            project_id=self._proj(project_id),
            idempotency_key=key,
            timeout_s=timeout_s,
        )
        data = self._client._require_sync_data(res, "draft.create")
        receipt = res.get("receipt")
        if not isinstance(receipt, dict):
            raise MedicalSpatialError(
                "Missing operation receipt from draft.create.",
                code="INTERNAL_ERROR",
                http_status=200,
                operation_id="draft.create",
            )
        return {
            **data,
            "receipt": receipt,
            "replayed": bool(res.get("replayed", False)),
        }

    def inspect(
        self,
        draft_id: str,
        *,
        workspace_id: str | None = None,
        project_id: Any = _UNSET,
        timeout_s: float | None = None,
    ) -> dict[str, Any]:
        res = self._client.execute_operation(
            "draft.inspect",
            {"draftId": draft_id},
            workspace_id=self._ws(workspace_id),
            project_id=self._proj(project_id),
            timeout_s=timeout_s,
        )
        return self._client._require_sync_data(res, "draft.inspect")

    def list(
        self,
        *,
        artifact_id: str | None = None,
        status: str | None = None,
        workspace_id: str | None = None,
        project_id: Any = _UNSET,
        timeout_s: float | None = None,
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {}
        if artifact_id is not None:
            payload["artifactId"] = artifact_id
        if status is not None:
            payload["status"] = status
        res = self._client.execute_operation(
            "draft.list",
            payload,
            workspace_id=self._ws(workspace_id),
            project_id=self._proj(project_id),
            timeout_s=timeout_s,
        )
        return self._client._require_sync_data(res, "draft.list")

    def submit_review(
        self,
        draft_id: str,
        expected_candidate: ArtifactRef | Mapping[str, Any] | str,
        *,
        validation_id: str | None = None,
        expected_content_hash: str | None = None,
        review_id: str | None = None,
        note: str | None = None,
        comment_grant_id: str | None = None,
        idempotency_key: str | None = None,
        workspace_id: str | None = None,
        project_id: Any = _UNSET,
        timeout_s: float | None = None,
    ) -> dict[str, Any]:
        cand_ref = ArtifactRef.parse(expected_candidate)
        key = (
            idempotency_key.strip()
            if isinstance(idempotency_key, str) and idempotency_key.strip()
            else f"py-submit-review-{uuid.uuid4().hex[:12]}"
        )
        payload: dict[str, Any] = {
            "draftId": draft_id,
            "expectedCandidate": cand_ref.to_dict(),
        }
        if validation_id is not None:
            payload["validationId"] = validation_id
        if expected_content_hash is not None:
            payload["expectedContentHash"] = expected_content_hash
        if review_id is not None:
            payload["reviewId"] = review_id
        if note is not None:
            payload["note"] = note
        if comment_grant_id is not None:
            payload["commentGrantId"] = comment_grant_id

        res = self._client.execute_operation(
            "draft.submitReview",
            payload,
            workspace_id=self._ws(workspace_id),
            project_id=self._proj(project_id),
            idempotency_key=key,
            timeout_s=timeout_s,
        )
        data = self._client._require_sync_data(res, "draft.submitReview")
        receipt = res.get("receipt")
        if not isinstance(receipt, dict):
            raise MedicalSpatialError(
                "Missing operation receipt from draft.submitReview.",
                code="INTERNAL_ERROR",
                http_status=200,
                operation_id="draft.submitReview",
            )
        return {
            **data,
            "receipt": receipt,
            "replayed": bool(res.get("replayed", False)),
        }


class ReviewsAPI(_ScopedNamespace):
    """Independent candidate validation, review inspection, listing, and approved-head queries."""

    def validate_candidate(
        self,
        candidate: ArtifactRef | Mapping[str, Any] | str,
        *,
        draft_id: str | None = None,
        workspace_id: str | None = None,
        project_id: Any = _UNSET,
        timeout_s: float | None = None,
    ) -> dict[str, Any]:
        cand_ref = ArtifactRef.parse(candidate)
        payload: dict[str, Any] = {"candidate": cand_ref.to_dict()}
        if draft_id is not None:
            payload["draftId"] = draft_id
        res = self._client.execute_operation(
            "review.validateCandidate",
            payload,
            workspace_id=self._ws(workspace_id),
            project_id=self._proj(project_id),
            timeout_s=timeout_s,
        )
        return self._client._require_sync_data(res, "review.validateCandidate")

    def inspect(
        self,
        review_id: str,
        *,
        include_slice_breakdown: bool | None = None,
        workspace_id: str | None = None,
        project_id: Any = _UNSET,
        timeout_s: float | None = None,
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {"reviewId": review_id}
        if include_slice_breakdown is not None:
            payload["includeSliceBreakdown"] = include_slice_breakdown
        res = self._client.execute_operation(
            "review.inspect",
            payload,
            workspace_id=self._ws(workspace_id),
            project_id=self._proj(project_id),
            timeout_s=timeout_s,
        )
        return self._client._require_sync_data(res, "review.inspect")

    def list(
        self,
        *,
        status: str | None = None,
        artifact_id: str | None = None,
        draft_id: str | None = None,
        workspace_id: str | None = None,
        project_id: Any = _UNSET,
        timeout_s: float | None = None,
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {}
        if status is not None:
            payload["status"] = status
        if artifact_id is not None:
            payload["artifactId"] = artifact_id
        if draft_id is not None:
            payload["draftId"] = draft_id
        res = self._client.execute_operation(
            "review.list",
            payload,
            workspace_id=self._ws(workspace_id),
            project_id=self._proj(project_id),
            timeout_s=timeout_s,
        )
        return self._client._require_sync_data(res, "review.list")

    def get_approved_head(
        self,
        artifact_id: str,
        *,
        workspace_id: str | None = None,
        project_id: Any = _UNSET,
        timeout_s: float | None = None,
    ) -> dict[str, Any]:
        res = self._client.execute_operation(
            "review.getApprovedHead",
            {"artifactId": artifact_id},
            workspace_id=self._ws(workspace_id),
            project_id=self._proj(project_id),
            timeout_s=timeout_s,
        )
        return self._client._require_sync_data(res, "review.getApprovedHead")


class AlgorithmAPI(_ScopedNamespace):
    """External algorithm gateway operations (§8.4 / MS-57) with optional NumPy ROI exchange."""

    def read_roi_input(
        self,
        source_volume: ArtifactRef | Mapping[str, Any] | str,
        *,
        roi_ijk: Sequence[int],
        source_segmentation: ArtifactRef | Mapping[str, Any] | str | None = None,
        segment_id: str | None = None,
        include_volume_data: bool = True,
        mask_encoding: str = "u8-base64",
        workspace_id: str | None = None,
        project_id: Any = _UNSET,
        timeout_s: float | None = None,
    ) -> dict[str, Any]:
        """Read authorized ROI subvolume + optional mask input (pure Python, zero NumPy)."""
        vol_ref = ArtifactRef.parse(source_volume)
        if source_segmentation is not None and (segment_id is None or not str(segment_id).strip()):
            raise ValidationError(
                'Explicit "segment_id" is required when "source_segmentation" is provided to algorithm.readRoiInput.',
                code="INVALID_ARGUMENT",
                http_status=400,
                details={"field": "segment_id", "reason": "EXPLICIT_SEGMENT_REQUIRED"},
                operation_id="algorithm.readRoiInput",
            )
        if source_segmentation is None and segment_id is not None:
            raise ValidationError(
                '"source_segmentation" must be provided when "segment_id" is specified.',
                code="INVALID_ARGUMENT",
                http_status=400,
                details={"field": "source_segmentation"},
                operation_id="algorithm.readRoiInput",
            )
        payload: dict[str, Any] = {
            "sourceVolume": vol_ref.to_dict(),
            "roiIjk": [int(v) for v in roi_ijk],
            "includeVolumeData": bool(include_volume_data),
            "maskEncoding": mask_encoding,
        }
        if source_segmentation is not None:
            payload["sourceSegmentation"] = ArtifactRef.parse(source_segmentation).to_dict()
            payload["segmentId"] = str(segment_id).strip()

        res = self._client.execute_operation(
            "algorithm.readRoiInput",
            payload,
            workspace_id=self._ws(workspace_id),
            project_id=self._proj(project_id),
            timeout_s=timeout_s,
        )
        return self._client._require_sync_data(res, "algorithm.readRoiInput")

    def read_roi_arrays(
        self,
        source_volume: ArtifactRef | Mapping[str, Any] | str,
        *,
        roi_ijk: Sequence[int],
        source_segmentation: ArtifactRef | Mapping[str, Any] | str | None = None,
        segment_id: str | None = None,
        include_volume_data: bool = True,
        mask_encoding: str = "u8-base64",
        workspace_id: str | None = None,
        project_id: Any = _UNSET,
        timeout_s: float | None = None,
    ) -> AlgorithmRoiArrays:
        """
        Read authorized ROI inputs and explicitly allocate NumPy ZYX arrays (`LocalVolumeRoi`
        and optional `LocalMaskRoi`) with verified affine, local origin, offset, and SHA-256 digests.

        Requires optional `medical-spatial[numpy]`.
        """
        from .arrays import require_numpy  # noqa: PLC0415

        require_numpy("algorithm.read_roi_arrays")
        raw = self.read_roi_input(
            source_volume,
            roi_ijk=roi_ijk,
            source_segmentation=source_segmentation,
            segment_id=segment_id,
            include_volume_data=include_volume_data,
            mask_encoding=mask_encoding,
            workspace_id=workspace_id,
            project_id=project_id,
            timeout_s=timeout_s,
        )
        return decode_algorithm_roi_arrays(raw, operation_id="algorithm.readRoiInput")

    def upload_mask_array(
        self,
        mask_zyx: Any,
        *,
        file_name: str = "mask_roi.bin",
        mask_format: str = "raw-u8",
        expected_roi_dimensions_xyz: Sequence[int] | None = None,
        upload_session_id: str | None = None,
        ttl_seconds: int | None = None,
        workspace_id: str | None = None,
        project_id: Any = _UNSET,
        timeout_s: float | None = None,
    ) -> dict[str, Any]:
        """
        Validate a 3D binary ZYX `uint8` mask array, stage its bytes into a scoped upload session,
        and return the `AlgorithmSubmitUploadRef` dictionary reusable across idempotent retries.
        """
        if mask_format not in ("raw-u8", "packed-lsb"):
            raise ValidationError(
                f"Unsupported mask_format {mask_format!r}; expected 'raw-u8' or 'packed-lsb'.",
                code="INVALID_ARGUMENT",
                http_status=400,
                details={"field": "mask_format"},
                operation_id="algorithm.submitResult",
            )
        arr = validate_binary_mask_array(
            mask_zyx,
            expected_dimensions_xyz=expected_roi_dimensions_xyz,
            operation_id="algorithm.submitResult",
        )
        raw_bytes = (
            arr.tobytes(order="C")
            if mask_format == "raw-u8"
            else pack_binary_mask_lsb(arr, operation_id="algorithm.submitResult")
        )
        digest = hashlib.sha256(raw_bytes).hexdigest()

        session_id = upload_session_id
        if not session_id:
            session = self._client.uploads.create_session(
                ttl_seconds=ttl_seconds,
                workspace_id=self._ws(workspace_id),
                project_id=self._proj(project_id),
                timeout_s=timeout_s,
            )
            session_id = str(session["uploadSessionId"])

        staged = self._client.uploads.stage_file(
            session_id,
            file_name,
            raw_bytes,
            media_type="application/octet-stream",
            workspace_id=self._ws(workspace_id),
            project_id=self._proj(project_id),
            timeout_s=timeout_s,
        )
        staged_file = staged.get("file") if isinstance(staged.get("file"), Mapping) else staged
        return {
            "uploadSessionId": session_id,
            "fileName": str(staged_file.get("fileName", file_name)),
            "expectedSha256": digest,
            "expectedByteLength": len(raw_bytes),
        }

    def submit_result(
        self,
        upload: Mapping[str, Any],
        *,
        result_type: str,
        declared_algorithm: Mapping[str, Any],
        declared_inputs: Mapping[str, Any],
        target_grid: Mapping[str, Any],
        authorized_roi_ijk: Sequence[int] | None = None,
        mask_payload: Mapping[str, Any] | None = None,
        measurement_payload: Mapping[str, Any] | None = None,
        name: str | None = None,
        idempotency_key: str | None = None,
        expected_latest_revision: int | None = None,
        wait: bool = True,
        poll_interval_s: float = 0.05,
        wait_timeout_s: float = 120.0,
        on_progress: Callable[[dict[str, Any]], None] | None = None,
        workspace_id: str | None = None,
        project_id: Any = _UNSET,
        timeout_s: float | None = None,
    ) -> dict[str, Any] | AlgorithmSubmitJobHandle:
        """Submit an uploaded external algorithm result (pure Python; async job with handle/wait)."""
        key = (
            idempotency_key.strip()
            if isinstance(idempotency_key, str) and idempotency_key.strip()
            else f"py-alg-submit-{uuid.uuid4().hex[:12]}"
        )
        payload: dict[str, Any] = {
            "upload": dict(upload),
            "resultType": result_type,
            "declaredAlgorithm": dict(declared_algorithm),
            "declaredInputs": dict(declared_inputs),
            "targetGrid": dict(target_grid),
        }
        if authorized_roi_ijk is not None:
            payload["authorizedRoiIjk"] = [int(v) for v in authorized_roi_ijk]
        if mask_payload is not None:
            payload["maskPayload"] = dict(mask_payload)
        if measurement_payload is not None:
            payload["measurementPayload"] = dict(measurement_payload)
        if name is not None:
            payload["name"] = name

        resolved_ws = self._client._resolve_required_workspace_id(
            self._ws(workspace_id),
            operation_id="algorithm.submitResult",
        )
        res = self._client.execute_operation(
            "algorithm.submitResult",
            payload,
            workspace_id=resolved_ws,
            project_id=self._proj(project_id),
            idempotency_key=key,
            expected_latest_revision=expected_latest_revision,
            timeout_s=timeout_s,
        )
        if not isinstance(res.get("jobId"), str):
            raise MedicalSpatialError(
                "Expected asynchronous job response from algorithm.submitResult.",
                code="INTERNAL_ERROR",
                http_status=200,
                operation_id="algorithm.submitResult",
            )
        handle = AlgorithmSubmitJobHandle(
            self._client,
            job_id=res["jobId"],
            workspace_id=resolved_ws,
            operation_id="algorithm.submitResult",
            status=str(res.get("status", "queued")),
            replayed=bool(res.get("replayed", False)),
        )
        if not wait:
            return handle
        return handle.result(
            poll_interval_s=poll_interval_s,
            timeout_s=wait_timeout_s,
            request_timeout_s=timeout_s,
            on_progress=on_progress,
        )

    def submit_mask_array(
        self,
        mask_zyx: Any,
        *,
        result_type: str,
        target_grid: Mapping[str, Any],
        target_segment_id: str | None,
        declared_algorithm: Mapping[str, Any],
        declared_inputs: Mapping[str, Any],
        offset_ijk: Sequence[int] = (0, 0, 0),
        draft_id: str | None = None,
        expected_head: ArtifactRef | Mapping[str, Any] | str | None = None,
        authorized_roi_ijk: Sequence[int] | None = None,
        mask_format: str = "raw-u8",
        file_name: str = "mask_roi.bin",
        target_segment_label: str | None = None,
        target_segment_number: int | None = None,
        segmentation_artifact_id: str | None = None,
        name: str | None = None,
        expected_roi_dimensions_xyz: Sequence[int] | None = None,
        upload: Mapping[str, Any] | None = None,
        idempotency_key: str | None = None,
        expected_latest_revision: int | None = None,
        wait: bool = True,
        poll_interval_s: float = 0.05,
        wait_timeout_s: float = 120.0,
        on_progress: Callable[[dict[str, Any]], None] | None = None,
        workspace_id: str | None = None,
        project_id: Any = _UNSET,
        timeout_s: float | None = None,
    ) -> dict[str, Any] | AlgorithmSubmitJobHandle:
        """
        Validate a local ZYX `uint8` `{0, 1}` mask array, upload it to Core's expiring staging
        storage (unless an existing `upload` ref is passed for idempotent retry), and publish it
        via `algorithm.submitResult` with separated caller-declared vs Core-measured provenance.
        """
        if target_segment_id is None or not isinstance(target_segment_id, str) or not target_segment_id.strip():
            raise ValidationError(
                'Explicit "target_segment_id" is required when submitting a mask array.',
                code="INVALID_ARGUMENT",
                http_status=400,
                details={"field": "target_segment_id", "reason": "EXPLICIT_SEGMENT_REQUIRED"},
                operation_id="algorithm.submitResult",
            )
        validated_grid = validate_regular_grid(target_grid)
        arr = validate_binary_mask_array(
            mask_zyx,
            expected_dimensions_xyz=expected_roi_dimensions_xyz,
            operation_id="algorithm.submitResult",
        )
        rz, ry, rx = (int(v) for v in arr.shape)
        if (
            not isinstance(offset_ijk, (list, tuple))
            or len(offset_ijk) != 3
            or not all(isinstance(v, int) and not isinstance(v, bool) for v in offset_ijk)
        ):
            raise ValidationError(
                "offset_ijk must be a 3-element non-negative integer sequence [x0, y0, z0].",
                code="INVALID_ARGUMENT",
                http_status=400,
                details={"field": "offset_ijk"},
                operation_id="algorithm.submitResult",
            )
        ox, oy, oz = (int(v) for v in offset_ijk)
        if ox < 0 or oy < 0 or oz < 0:
            raise ValidationError(
                "offset_ijk entries must be non-negative integers.",
                code="INVALID_ARGUMENT",
                http_status=400,
                details={"field": "offset_ijk", "offsetIjk": [ox, oy, oz]},
                operation_id="algorithm.submitResult",
            )
        # Validate submitted box lies within targetGrid
        validate_roi_ijk(
            [ox, ox + rx, oy, oy + ry, oz, oz + rz],
            validated_grid["dimensionsXYZ"],
            field_name="submittedRoiIjk",
        )

        upload_ref = (
            dict(upload)
            if upload is not None
            else self.upload_mask_array(
                arr,
                file_name=file_name,
                mask_format=mask_format,
                expected_roi_dimensions_xyz=(rx, ry, rz),
                workspace_id=workspace_id,
                project_id=project_id,
                timeout_s=timeout_s,
            )
        )

        mask_payload: dict[str, Any] = {
            "format": mask_format,
            "dtype": "uint8",
            "dimensionsXYZ": [rx, ry, rz],
            "offsetIjk": [ox, oy, oz],
            "storageOrder": "x-fastest",
            "targetSegmentId": target_segment_id.strip(),
        }
        if target_segment_label is not None:
            mask_payload["targetSegmentLabel"] = target_segment_label
        if target_segment_number is not None:
            mask_payload["targetSegmentNumber"] = int(target_segment_number)
        if draft_id is not None:
            mask_payload["draftId"] = draft_id
        if expected_head is not None:
            mask_payload["expectedHead"] = ArtifactRef.parse(expected_head).to_dict()
        if segmentation_artifact_id is not None:
            mask_payload["segmentationArtifactId"] = segmentation_artifact_id

        return self.submit_result(
            upload_ref,
            result_type=result_type,
            declared_algorithm=declared_algorithm,
            declared_inputs=declared_inputs,
            target_grid=validated_grid,
            authorized_roi_ijk=authorized_roi_ijk,
            mask_payload=mask_payload,
            name=name,
            idempotency_key=idempotency_key,
            expected_latest_revision=expected_latest_revision,
            wait=wait,
            poll_interval_s=poll_interval_s,
            wait_timeout_s=wait_timeout_s,
            on_progress=on_progress,
            workspace_id=workspace_id,
            project_id=project_id,
            timeout_s=timeout_s,
        )

    def inspect_result(
        self,
        artifact: ArtifactRef | Mapping[str, Any] | str,
        *,
        workspace_id: str | None = None,
        project_id: Any = _UNSET,
        timeout_s: float | None = None,
    ) -> dict[str, Any]:
        """Inspect a published external algorithm result and its separated provenance."""
        ref = ArtifactRef.parse(artifact)
        res = self._client.execute_operation(
            "algorithm.inspectResult",
            {"artifact": ref.to_dict()},
            workspace_id=self._ws(workspace_id),
            project_id=self._proj(project_id),
            timeout_s=timeout_s,
        )
        return self._client._require_sync_data(res, "algorithm.inspectResult")


class ObservationsAPI(_ScopedNamespace):
    """Headless observation operations: slice, crop, sample, and overlay."""

    def slice(
        self,
        volume: ArtifactRef | Mapping[str, Any] | str,
        *,
        plane: str = "axial",
        slice_index: int = 0,
        window_width: float | None = None,
        window_level: float | None = None,
        rotate_deg: int | None = None,
        flip_horizontal: bool | None = None,
        flip_vertical: bool | None = None,
        scale_factor: float | None = None,
        allow_missing_frame: bool | None = None,
        workspace_id: str | None = None,
        project_id: Any = _UNSET,
        timeout_s: float | None = None,
    ) -> dict[str, Any]:
        ref = ArtifactRef.parse(volume)
        payload: dict[str, Any] = {
            "volume": ref.to_dict(),
            "plane": plane,
            "sliceIndex": slice_index,
        }
        if window_width is not None:
            payload["windowWidth"] = window_width
        if window_level is not None:
            payload["windowLevel"] = window_level
        if rotate_deg is not None:
            payload["rotateDeg"] = rotate_deg
        if flip_horizontal is not None:
            payload["flipHorizontal"] = flip_horizontal
        if flip_vertical is not None:
            payload["flipVertical"] = flip_vertical
        if scale_factor is not None:
            payload["scaleFactor"] = scale_factor
        if allow_missing_frame is not None:
            payload["allowMissingFrame"] = allow_missing_frame

        res = self._client.execute_operation(
            "image.slice",
            payload,
            workspace_id=self._ws(workspace_id),
            project_id=self._proj(project_id),
            timeout_s=timeout_s,
        )
        return self._client._require_sync_data(res, "image.slice")

    def crop(
        self,
        volume: ArtifactRef | Mapping[str, Any] | str,
        *,
        plane: str = "axial",
        slice_index: int | None = None,
        crop: Mapping[str, Any] | None = None,
        center_lps: Sequence[float] | None = None,
        size_px: Sequence[int] | None = None,
        extent_mm: Sequence[float] | None = None,
        window_width: float | None = None,
        window_level: float | None = None,
        rotate_deg: int | None = None,
        flip_horizontal: bool | None = None,
        flip_vertical: bool | None = None,
        scale_factor: float | None = None,
        allow_missing_frame: bool | None = None,
        workspace_id: str | None = None,
        project_id: Any = _UNSET,
        timeout_s: float | None = None,
    ) -> dict[str, Any]:
        ref = ArtifactRef.parse(volume)
        payload: dict[str, Any] = {
            "volume": ref.to_dict(),
            "plane": plane,
        }
        if slice_index is not None:
            payload["sliceIndex"] = slice_index
        if crop is not None:
            payload["crop"] = dict(crop)
        if center_lps is not None:
            payload["centerLPS"] = list(center_lps)
        if size_px is not None:
            payload["sizePx"] = list(size_px)
        if extent_mm is not None:
            payload["extentMm"] = list(extent_mm)
        if window_width is not None:
            payload["windowWidth"] = window_width
        if window_level is not None:
            payload["windowLevel"] = window_level
        if rotate_deg is not None:
            payload["rotateDeg"] = rotate_deg
        if flip_horizontal is not None:
            payload["flipHorizontal"] = flip_horizontal
        if flip_vertical is not None:
            payload["flipVertical"] = flip_vertical
        if scale_factor is not None:
            payload["scaleFactor"] = scale_factor
        if allow_missing_frame is not None:
            payload["allowMissingFrame"] = allow_missing_frame

        res = self._client.execute_operation(
            "image.crop",
            payload,
            workspace_id=self._ws(workspace_id),
            project_id=self._proj(project_id),
            timeout_s=timeout_s,
        )
        return self._client._require_sync_data(res, "image.crop")

    def sample(
        self,
        volume: ArtifactRef | Mapping[str, Any] | str,
        *,
        points_lps: Sequence[Sequence[float]] | None = None,
        voxels_ijk: Sequence[Sequence[float]] | None = None,
        roi_ijk: Sequence[int] | None = None,
        workspace_id: str | None = None,
        project_id: Any = _UNSET,
        timeout_s: float | None = None,
    ) -> dict[str, Any]:
        ref = ArtifactRef.parse(volume)
        payload: dict[str, Any] = {"volume": ref.to_dict()}
        if points_lps is not None:
            payload["pointsLPS"] = [list(p) for p in points_lps]
        if voxels_ijk is not None:
            payload["voxelsIjk"] = [list(v) for v in voxels_ijk]
        if roi_ijk is not None:
            payload["roiIjk"] = list(roi_ijk)

        res = self._client.execute_operation(
            "image.sample",
            payload,
            workspace_id=self._ws(workspace_id),
            project_id=self._proj(project_id),
            timeout_s=timeout_s,
        )
        return self._client._require_sync_data(res, "image.sample")

    def overlay(
        self,
        volume: ArtifactRef | Mapping[str, Any] | str,
        segmentation: ArtifactRef | Mapping[str, Any] | str,
        *,
        plane: str = "axial",
        slice_index: int | None = None,
        crop: Mapping[str, Any] | None = None,
        center_lps: Sequence[float] | None = None,
        size_px: Sequence[int] | None = None,
        extent_mm: Sequence[float] | None = None,
        segment_ids: Sequence[str] | None = None,
        segment_colors: Mapping[str, Sequence[int]] | None = None,
        opacity: float | None = None,
        window_width: float | None = None,
        window_level: float | None = None,
        rotate_deg: int | None = None,
        flip_horizontal: bool | None = None,
        flip_vertical: bool | None = None,
        scale_factor: float | None = None,
        allow_missing_frame: bool | None = None,
        workspace_id: str | None = None,
        project_id: Any = _UNSET,
        timeout_s: float | None = None,
    ) -> dict[str, Any]:
        vol_ref = ArtifactRef.parse(volume)
        seg_ref = ArtifactRef.parse(segmentation)
        payload: dict[str, Any] = {
            "volume": vol_ref.to_dict(),
            "segmentation": seg_ref.to_dict(),
            "plane": plane,
        }
        if slice_index is not None:
            payload["sliceIndex"] = slice_index
        if crop is not None:
            payload["crop"] = dict(crop)
        if center_lps is not None:
            payload["centerLPS"] = list(center_lps)
        if size_px is not None:
            payload["sizePx"] = list(size_px)
        if extent_mm is not None:
            payload["extentMm"] = list(extent_mm)
        if segment_ids is not None:
            payload["segmentIds"] = list(segment_ids)
        if segment_colors is not None:
            payload["segmentColors"] = {k: list(v) for k, v in segment_colors.items()}
        if opacity is not None:
            payload["opacity"] = opacity
        if window_width is not None:
            payload["windowWidth"] = window_width
        if window_level is not None:
            payload["windowLevel"] = window_level
        if rotate_deg is not None:
            payload["rotateDeg"] = rotate_deg
        if flip_horizontal is not None:
            payload["flipHorizontal"] = flip_horizontal
        if flip_vertical is not None:
            payload["flipVertical"] = flip_vertical
        if scale_factor is not None:
            payload["scaleFactor"] = scale_factor
        if allow_missing_frame is not None:
            payload["allowMissingFrame"] = allow_missing_frame

        res = self._client.execute_operation(
            "segmentation.overlay",
            payload,
            workspace_id=self._ws(workspace_id),
            project_id=self._proj(project_id),
            timeout_s=timeout_s,
        )
        return self._client._require_sync_data(res, "segmentation.overlay")


class SpatialAPI(_ScopedNamespace):
    """Spatial computation operations backed by Core's managed spatial worker."""

    def submit_volume(
        self,
        segmentation: ArtifactRef | Mapping[str, Any] | str,
        *,
        segment_id: str | None = None,
        segment_ids: Sequence[str] | None = None,
        name: str | None = None,
        measurement_artifact_id: str | None = None,
        idempotency_key: str | None = None,
        expected_latest_revision: int | None = None,
        workspace_id: str | None = None,
        project_id: Any = _UNSET,
        timeout_s: float | None = None,
    ) -> VolumeJobHandle:
        ref = ArtifactRef.parse(segmentation)
        key = (
            idempotency_key.strip()
            if isinstance(idempotency_key, str) and idempotency_key.strip()
            else f"py-spatial-volume-{uuid.uuid4().hex[:12]}"
        )
        payload: dict[str, Any] = {
            "schemaVersion": SCHEMA_VERSION,
            "segmentation": ref.to_dict(),
        }
        if segment_id is not None:
            payload["segmentId"] = segment_id
        if segment_ids is not None:
            payload["segmentIds"] = list(segment_ids)
        if name is not None:
            payload["name"] = name
        if measurement_artifact_id is not None:
            payload["measurementArtifactId"] = measurement_artifact_id

        resolved_ws = self._client._resolve_required_workspace_id(
            self._ws(workspace_id),
            operation_id="spatial.volume",
        )
        res = self._client.execute_operation(
            "spatial.volume",
            payload,
            workspace_id=resolved_ws,
            project_id=self._proj(project_id),
            idempotency_key=key,
            expected_latest_revision=expected_latest_revision,
            timeout_s=timeout_s,
        )
        if not isinstance(res.get("jobId"), str):
            raise MedicalSpatialError(
                "Expected asynchronous job response from spatial.volume.",
                code="INTERNAL_ERROR",
                http_status=200,
                operation_id="spatial.volume",
            )
        return VolumeJobHandle(
            self._client,
            job_id=res["jobId"],
            workspace_id=resolved_ws,
            operation_id="spatial.volume",
            status=str(res.get("status", "queued")),
            replayed=bool(res.get("replayed", False)),
        )

    def volume(
        self,
        segmentation: ArtifactRef | Mapping[str, Any] | str,
        *,
        segment_id: str | None = None,
        segment_ids: Sequence[str] | None = None,
        name: str | None = None,
        measurement_artifact_id: str | None = None,
        idempotency_key: str | None = None,
        expected_latest_revision: int | None = None,
        wait: bool = True,
        poll_interval_s: float = 0.05,
        wait_timeout_s: float = 120.0,
        on_progress: Callable[[dict[str, Any]], None] | None = None,
        workspace_id: str | None = None,
        project_id: Any = _UNSET,
        timeout_s: float | None = None,
    ) -> dict[str, Any] | VolumeJobHandle:
        handle = self.submit_volume(
            segmentation,
            segment_id=segment_id,
            segment_ids=segment_ids,
            name=name,
            measurement_artifact_id=measurement_artifact_id,
            idempotency_key=idempotency_key,
            expected_latest_revision=expected_latest_revision,
            workspace_id=workspace_id,
            project_id=project_id,
            timeout_s=timeout_s,
        )
        if not wait:
            return handle
        return handle.result(
            poll_interval_s=poll_interval_s,
            timeout_s=wait_timeout_s,
            request_timeout_s=timeout_s,
            on_progress=on_progress,
        )

    def compare_grids(
        self,
        left: ArtifactRef | Mapping[str, Any] | str,
        right: ArtifactRef | Mapping[str, Any] | str,
        *,
        workspace_id: str | None = None,
        project_id: Any = _UNSET,
        timeout_s: float | None = None,
    ) -> dict[str, Any]:
        left_ref = ArtifactRef.parse(left)
        right_ref = ArtifactRef.parse(right)
        res = self._client.execute_operation(
            "spatial.compareGrids",
            {"left": left_ref.to_dict(), "right": right_ref.to_dict()},
            workspace_id=self._ws(workspace_id),
            project_id=self._proj(project_id),
            timeout_s=timeout_s,
        )
        return self._client._require_sync_data(res, "spatial.compareGrids")

    def import_flirt_registration(
        self,
        fixed_volume: ArtifactRef | Mapping[str, Any] | str,
        moving_volume: ArtifactRef | Mapping[str, Any] | str,
        *,
        flirt_matrix: Sequence[float] | None = None,
        flirt_matrix_text: str | None = None,
        matrix_path: str | os.PathLike[str] | None = None,
        transform_type: str = "affine",
        name: str | None = None,
        registration_artifact_id: str | None = None,
        idempotency_key: str | None = None,
        expected_latest_revision: int | None = None,
        workspace_id: str | None = None,
        project_id: Any = _UNSET,
        timeout_s: float | None = None,
    ) -> dict[str, Any]:
        """
        Convert an FSL FLIRT 4x4 matrix to patient-LPS mm (handling individual volume
        radiological/neurological handedness) and persist an immutable `'registration'` artifact.
        Reads `matrix_path` locally and sends only the matrix text — never local filesystem paths.
        """
        if matrix_path is not None:
            if flirt_matrix is not None or flirt_matrix_text is not None:
                raise ValidationError(
                    'Specify only one of "flirt_matrix", "flirt_matrix_text", or "matrix_path".',
                    code="INVALID_ARGUMENT",
                    http_status=400,
                    operation_id="spatial.importFlirtRegistration",
                )
            flirt_matrix_text = Path(matrix_path).read_text(encoding="utf-8")

        if flirt_matrix is None and flirt_matrix_text is None:
            raise ValidationError(
                'Provide one of "flirt_matrix", "flirt_matrix_text", or "matrix_path".',
                code="INVALID_ARGUMENT",
                http_status=400,
                operation_id="spatial.importFlirtRegistration",
            )

        fixed_ref = ArtifactRef.parse(fixed_volume)
        moving_ref = ArtifactRef.parse(moving_volume)
        key = (
            idempotency_key.strip()
            if isinstance(idempotency_key, str) and idempotency_key.strip()
            else f"py-spatial-flirt-{uuid.uuid4().hex[:12]}"
        )
        payload: dict[str, Any] = {
            "schemaVersion": SCHEMA_VERSION,
            "fixedVolume": fixed_ref.to_dict(),
            "movingVolume": moving_ref.to_dict(),
            "transformType": transform_type,
        }
        if flirt_matrix is not None:
            payload["flirtMatrix"] = [float(v) for v in flirt_matrix]
        if flirt_matrix_text is not None:
            payload["flirtMatrixText"] = flirt_matrix_text
        if name is not None:
            payload["name"] = name
        if registration_artifact_id is not None:
            payload["registrationArtifactId"] = registration_artifact_id

        res = self._client.execute_operation(
            "spatial.importFlirtRegistration",
            payload,
            workspace_id=self._ws(workspace_id),
            project_id=self._proj(project_id),
            idempotency_key=key,
            expected_latest_revision=expected_latest_revision,
            timeout_s=timeout_s,
        )
        data = self._client._require_sync_data(res, "spatial.importFlirtRegistration")
        return {
            **data,
            "receipt": res.get("receipt"),
            "replayed": bool(res.get("replayed", False)),
        }

    def transform_point(
        self,
        points_lps: Sequence[Sequence[float]],
        *,
        registration: ArtifactRef | Mapping[str, Any] | str | None = None,
        source_artifact: ArtifactRef | Mapping[str, Any] | str | None = None,
        target_artifact: ArtifactRef | Mapping[str, Any] | str | None = None,
        source_frame_id: str | None = None,
        target_frame_id: str | None = None,
        direction: str = "source-to-target",
        transforms: Sequence[Mapping[str, Any]] | None = None,
        verify_inverse: bool = True,
        workspace_id: str | None = None,
        project_id: Any = _UNSET,
        timeout_s: float | None = None,
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "schemaVersion": SCHEMA_VERSION,
            "points": [[float(c) for c in pt] for pt in points_lps],
            "direction": direction,
            "verifyInverse": bool(verify_inverse),
        }
        if registration is not None:
            payload["registration"] = ArtifactRef.parse(registration).to_dict()
        if source_artifact is not None:
            payload["sourceArtifact"] = ArtifactRef.parse(source_artifact).to_dict()
        if target_artifact is not None:
            payload["targetArtifact"] = ArtifactRef.parse(target_artifact).to_dict()
        if source_frame_id is not None:
            payload["sourceFrameId"] = source_frame_id
        if target_frame_id is not None:
            payload["targetFrameId"] = target_frame_id
        if transforms is not None:
            payload["transforms"] = [dict(t) for t in transforms]

        res = self._client.execute_operation(
            "spatial.transformPoint",
            payload,
            workspace_id=self._ws(workspace_id),
            project_id=self._proj(project_id),
            timeout_s=timeout_s,
        )
        return self._client._require_sync_data(res, "spatial.transformPoint")


class JobsAPI(_ScopedNamespace):
    """Persistent job status querying, waiting, cancellation, and cross-process recovery."""

    def get(
        self,
        job_id: str,
        *,
        workspace_id: str | None = None,
        timeout_s: float | None = None,
    ) -> dict[str, Any]:
        resolved_ws = self._ws(workspace_id) or self._client.workspace_id
        qs = f"?{urlencode({'workspaceId': resolved_ws})}" if resolved_ws else ""
        _, body = self._client._request_json(
            "GET",
            f"/v1/jobs/{quote(job_id, safe='')}{qs}",
            operation_id="jobs.get",
            timeout_s=timeout_s,
        )
        return dict(body["data"])

    def cancel(
        self,
        job_id: str,
        *,
        workspace_id: str | None = None,
        timeout_s: float | None = None,
    ) -> dict[str, Any]:
        resolved_ws = self._ws(workspace_id) or self._client.workspace_id
        qs = f"?{urlencode({'workspaceId': resolved_ws})}" if resolved_ws else ""
        _, body = self._client._request_json(
            "POST",
            f"/v1/jobs/{quote(job_id, safe='')}/cancel{qs}",
            json_body={"workspaceId": resolved_ws} if resolved_ws else {},
            operation_id="jobs.cancel",
            timeout_s=timeout_s,
        )
        return dict(body["data"])

    def wait(
        self,
        job_id: str,
        *,
        workspace_id: str | None = None,
        poll_interval_s: float = 0.05,
        timeout_s: float = 30.0,
        request_timeout_s: float | None = None,
        on_progress: Callable[[dict[str, Any]], None] | None = None,
        raise_on_failure: bool = False,
    ) -> dict[str, Any]:
        deadline = time.monotonic() + timeout_s
        last_progress_key = ""

        while True:
            job = self.get(
                job_id,
                workspace_id=workspace_id,
                timeout_s=request_timeout_s,
            )
            progress = job.get("progress") if isinstance(job.get("progress"), Mapping) else {}
            progress_key = f"{job.get('status')}:{progress.get('percent', -1)}:{progress.get('phase', '')}"
            if progress_key != last_progress_key:
                last_progress_key = progress_key
                if on_progress is not None:
                    on_progress(job)

            status = str(job.get("status", ""))
            if status in TERMINAL_JOB_STATUSES:
                if raise_on_failure and status != "succeeded":
                    raise _job_failure_to_error(job)
                return job

            if time.monotonic() >= deadline:
                raise NetworkTimeoutError(
                    f'Timed out waiting for job "{job_id}" to finish (last status: {status}).',
                    code="NETWORK_TIMEOUT",
                    http_status=504,
                    retryable=True,
                    details={
                        "jobId": job_id,
                        "lastStatus": status,
                        "timeoutSeconds": timeout_s,
                    },
                    suggestions=[
                        f'Reattach to job "{job_id}" via client.jobs.resume("{job_id}") or poll client.jobs.get("{job_id}").',
                    ],
                    operation_id=str(job.get("operationId") or "jobs.wait"),
                )

            remaining = max(0.0, deadline - time.monotonic())
            time.sleep(min(poll_interval_s, remaining))

    def resume(
        self,
        job_id: str,
        *,
        workspace_id: str | None = None,
        wait: bool = True,
        poll_interval_s: float = 0.05,
        timeout_s: float = 60.0,
        request_timeout_s: float | None = None,
        on_progress: Callable[[dict[str, Any]], None] | None = None,
    ) -> dict[str, Any] | JobHandle:
        """
        Reattach to an existing persistent Core job by `job_id` (e.g. after client process restart).

        When `wait=True`, waits until terminal state and returns the succeeded JobRecord
        (raising `JobCancelledError` if cancelled or `MedicalSpatialError` if failed).
        When `wait=False`, returns a `JobHandle` bound to the fetched job metadata.
        """
        resolved_ws = self._ws(workspace_id) or self._client.workspace_id
        job = self.get(job_id, workspace_id=resolved_ws, timeout_s=request_timeout_s)
        op_id = str(job.get("operationId") or "") or None
        if not wait:
            if op_id == "spatial.volume":
                handle_cls: type[JobHandle] = VolumeJobHandle
            elif op_id == "algorithm.submitResult":
                handle_cls = AlgorithmSubmitJobHandle
            else:
                handle_cls = JobHandle
            return handle_cls(
                self._client,
                job_id=job_id,
                workspace_id=resolved_ws or str(job.get("workspaceId") or "") or None,
                operation_id=op_id,
                status=str(job.get("status", "queued")),
                replayed=False,
            )

        status = str(job.get("status", ""))
        if status not in TERMINAL_JOB_STATUSES:
            job = self.wait(
                job_id,
                workspace_id=resolved_ws,
                poll_interval_s=poll_interval_s,
                timeout_s=timeout_s,
                request_timeout_s=request_timeout_s,
                on_progress=on_progress,
                raise_on_failure=False,
            )
            status = str(job.get("status", ""))

        if status != "succeeded":
            raise _job_failure_to_error(job, fallback_operation_id=op_id)
        return job


class CommentsAPI(_ScopedNamespace):
    """Spatial comment and delivery query operations."""

    def list(
        self,
        *,
        volume_id: str | None = None,
        target_id: str | None = None,
        segment_id: str | None = None,
        intent: str | None = None,
        status: str | None = None,
        workspace_id: str | None = None,
        project_id: Any = _UNSET,
        timeout_s: float | None = None,
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {}
        if volume_id is not None:
            payload["volumeId"] = volume_id
        if target_id is not None:
            payload["targetId"] = target_id
        if segment_id is not None:
            payload["segmentId"] = segment_id
        if intent is not None:
            payload["intent"] = intent
        if status is not None:
            payload["status"] = status
        res = self._client.execute_operation(
            "comment.list",
            payload,
            workspace_id=self._ws(workspace_id),
            project_id=self._proj(project_id),
            timeout_s=timeout_s,
        )
        return self._client._require_sync_data(res, "comment.list")

    def inspect(
        self,
        comment_id: str,
        *,
        include_replies: bool | None = None,
        include_grants: bool | None = None,
        workspace_id: str | None = None,
        project_id: Any = _UNSET,
        timeout_s: float | None = None,
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {"commentId": comment_id}
        if include_replies is not None:
            payload["includeReplies"] = include_replies
        if include_grants is not None:
            payload["includeGrants"] = include_grants
        res = self._client.execute_operation(
            "comment.inspect",
            payload,
            workspace_id=self._ws(workspace_id),
            project_id=self._proj(project_id),
            timeout_s=timeout_s,
        )
        return self._client._require_sync_data(res, "comment.inspect")

    def relocate(
        self,
        comment_id: str,
        *,
        observation: Mapping[str, Any] | None = None,
        workspace_id: str | None = None,
        project_id: Any = _UNSET,
        timeout_s: float | None = None,
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {"commentId": comment_id}
        if observation is not None:
            payload["observation"] = dict(observation)
        res = self._client.execute_operation(
            "comment.relocate",
            payload,
            workspace_id=self._ws(workspace_id),
            project_id=self._proj(project_id),
            timeout_s=timeout_s,
        )
        return self._client._require_sync_data(res, "comment.relocate")

    def list_deliveries(
        self,
        *,
        comment_id: str | None = None,
        delivery_status: str | None = None,
        target_session_id: str | None = None,
        claimed_by_session_id: str | None = None,
        unassigned_only: bool | None = None,
        intent: str | None = None,
        workspace_id: str | None = None,
        project_id: Any = _UNSET,
        timeout_s: float | None = None,
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {}
        if comment_id is not None:
            payload["commentId"] = comment_id
        if delivery_status is not None:
            payload["deliveryStatus"] = delivery_status
        if target_session_id is not None:
            payload["targetSessionId"] = target_session_id
        if claimed_by_session_id is not None:
            payload["claimedBySessionId"] = claimed_by_session_id
        if unassigned_only is not None:
            payload["unassignedOnly"] = unassigned_only
        if intent is not None:
            payload["intent"] = intent
        res = self._client.execute_operation(
            "comment.listDeliveries",
            payload,
            workspace_id=self._ws(workspace_id),
            project_id=self._proj(project_id),
            timeout_s=timeout_s,
        )
        return self._client._require_sync_data(res, "comment.listDeliveries")

    def inspect_delivery(
        self,
        delivery_id: str,
        *,
        include_comment: bool | None = None,
        include_replies: bool | None = None,
        workspace_id: str | None = None,
        project_id: Any = _UNSET,
        timeout_s: float | None = None,
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {"deliveryId": delivery_id}
        if include_comment is not None:
            payload["includeComment"] = include_comment
        if include_replies is not None:
            payload["includeReplies"] = include_replies
        res = self._client.execute_operation(
            "comment.inspectDelivery",
            payload,
            workspace_id=self._ws(workspace_id),
            project_id=self._proj(project_id),
            timeout_s=timeout_s,
        )
        return self._client._require_sync_data(res, "comment.inspectDelivery")


class AssetsAPI(_ScopedNamespace):
    """Authorized binary asset reads supporting RFC 9110 Range and SHA-256 verification."""

    def read(
        self,
        asset_id: str,
        *,
        range_start: int | None = None,
        range_end: int | None = None,
        byte_range: str | None = None,
        verify_sha256: bool = True,
        workspace_id: str | None = None,
        project_id: Any = _UNSET,
        timeout_s: float | None = None,
    ) -> AssetReadResult:
        resolved_ws = self._client._resolve_required_workspace_id(
            self._ws(workspace_id),
            operation_id="asset.read",
        )
        resolved_proj = self._client._resolve_project_id(self._proj(project_id))
        range_header = _format_range_header(
            range_start=range_start,
            range_end=range_end,
            byte_range=byte_range,
        )
        params: dict[str, str] = {"workspaceId": resolved_ws}
        if resolved_proj:
            params["projectId"] = resolved_proj

        extra_headers: dict[str, str] = {}
        if range_header is not None:
            extra_headers["Range"] = range_header

        response = self._client._send(
            "GET",
            f"/v1/assets/{quote(asset_id, safe='')}?{urlencode(params)}",
            headers=extra_headers,
            operation_id="asset.read",
            timeout_s=timeout_s,
        )
        data = response.content
        computed_sha256 = hashlib.sha256(data).hexdigest()
        header_sha256 = response.headers.get("x-ms-asset-sha256")
        sha256_verified: bool | None = None

        if response.status_code == 200 and header_sha256:
            sha256_verified = computed_sha256 == header_sha256.lower()
            if verify_sha256 and not sha256_verified:
                raise ValidationError(
                    f'SHA-256 verification failed for asset "{asset_id}".',
                    code="CORRUPT_ASSET",
                    http_status=422,
                    retryable=False,
                    details={
                        "assetId": asset_id,
                        "expectedSha256": header_sha256,
                        "computedSha256": computed_sha256,
                    },
                    operation_id="asset.read",
                )

        return AssetReadResult(
            asset_id=asset_id,
            workspace_id=resolved_ws,
            project_id=resolved_proj,
            status=response.status_code,
            media_type=response.headers.get("content-type", "application/octet-stream"),
            byte_length=len(data),
            data=data,
            sha256=header_sha256,
            computed_sha256=computed_sha256,
            sha256_verified=sha256_verified,
            cache_status=response.headers.get("x-ms-cache"),
            content_range=response.headers.get("content-range"),
            accept_ranges=response.headers.get("accept-ranges"),
        )


class EventsAPI(_ScopedNamespace):
    """Non-blocking workspace/project SSE event snapshot reader."""

    def read_snapshot(
        self,
        *,
        workspace_id: str | None = None,
        project_id: Any = _UNSET,
        after_seq: int | None = None,
        last_event_id: int | None = None,
        max_events: int | None = None,
        timeout_s: float | None = None,
    ) -> dict[str, Any]:
        resolved_ws = self._client._resolve_required_workspace_id(
            self._ws(workspace_id),
            operation_id="events.stream",
        )
        resolved_proj = self._client._resolve_project_id(self._proj(project_id))
        params: dict[str, str] = {"workspaceId": resolved_ws, "follow": "0"}
        if resolved_proj:
            params["projectId"] = resolved_proj
        if max_events is not None:
            params["maxEvents"] = str(max_events)
        if last_event_id is None and after_seq is not None:
            params["afterSeq"] = str(after_seq)

        extra_headers = {"Accept": "text/event-stream"}
        if last_event_id is not None:
            extra_headers["Last-Event-ID"] = str(last_event_id)

        response = self._client._send(
            "GET",
            f"/v1/events?{urlencode(params)}",
            headers=extra_headers,
            operation_id="events.stream",
            timeout_s=timeout_s,
        )

        events: list[dict[str, Any]] = []
        resyncs: list[dict[str, Any]] = []
        cursor_id: int | None = None

        raw_text = response.text.replace("\r\n", "\n")
        for block in raw_text.split("\n\n"):
            if not block.strip():
                continue
            event_name = "message"
            frame_id: str | None = None
            data_lines: list[str] = []
            for line in block.split("\n"):
                if not line or line.startswith(":"):
                    continue
                if line.startswith("event:"):
                    event_name = line[6:].strip()
                elif line.startswith("id:"):
                    frame_id = line[3:].strip()
                elif line.startswith("data:"):
                    data_lines.append(line[5:].lstrip())
            if not data_lines:
                continue
            try:
                parsed = json.loads("\n".join(data_lines))
            except ValueError as exc:
                raise MedicalSpatialError(
                    "Service emitted malformed JSON payload in SSE events stream.",
                    code="INTERNAL_ERROR",
                    http_status=response.status_code,
                    retryable=False,
                    details={"eventName": event_name},
                    operation_id="events.stream",
                ) from exc
            if not isinstance(parsed, dict):
                raise MedicalSpatialError(
                    "Service emitted unexpected non-object JSON payload in SSE events stream.",
                    code="INTERNAL_ERROR",
                    http_status=response.status_code,
                    retryable=False,
                    details={"eventName": event_name},
                    operation_id="events.stream",
                )
            try:
                if event_name == "resync":
                    resyncs.append(parsed)
                    cursor_id = int(frame_id) if frame_id is not None else int(parsed.get("latestSeq", 0))
                else:
                    events.append(parsed)
                    cursor_id = int(frame_id) if frame_id is not None else int(parsed.get("sequence", 0))
            except (TypeError, ValueError) as exc:
                raise MedicalSpatialError(
                    "Service emitted invalid event sequence identifier in SSE events stream.",
                    code="INTERNAL_ERROR",
                    http_status=response.status_code,
                    retryable=False,
                    details={"eventName": event_name},
                    operation_id="events.stream",
                ) from exc

        return {
            "events": events,
            "resyncs": resyncs,
            "lastEventId": cursor_id,
        }


class ProjectClient:
    """Client handle scoped to a specific `(workspace_id, project_id)` pair."""

    def __init__(
        self,
        client: MedicalSpatialClient,
        *,
        workspace_id: str,
        project_id: str,
    ) -> None:
        self.client = client
        self.workspace_id = workspace_id
        self.project_id = project_id
        self.artifacts = ArtifactsAPI(client, workspace_id=workspace_id, project_id=project_id)
        self.segmentations = SegmentationsAPI(client, workspace_id=workspace_id, project_id=project_id)
        self.uploads = UploadsAPI(client, workspace_id=workspace_id, project_id=project_id)
        self.drafts = DraftsAPI(client, workspace_id=workspace_id, project_id=project_id)
        self.reviews = ReviewsAPI(client, workspace_id=workspace_id, project_id=project_id)
        self.algorithm = AlgorithmAPI(client, workspace_id=workspace_id, project_id=project_id)
        self.observations = ObservationsAPI(client, workspace_id=workspace_id, project_id=project_id)
        self.spatial = SpatialAPI(client, workspace_id=workspace_id, project_id=project_id)
        self.exports = ExportsAPI(client, workspace_id=workspace_id, project_id=project_id)
        self.jobs = JobsAPI(client, workspace_id=workspace_id, project_id=project_id)
        self.comments = CommentsAPI(client, workspace_id=workspace_id, project_id=project_id)
        self.assets = AssetsAPI(client, workspace_id=workspace_id, project_id=project_id)
        self.events = EventsAPI(client, workspace_id=workspace_id, project_id=project_id)
        self.ai = AiAPI(client, workspace_id=workspace_id, project_id=project_id)

    def inspect(
        self,
        *,
        kind: str | None = None,
        limit: int | None = None,
        cursor: str | None = None,
        timeout_s: float | None = None,
    ) -> dict[str, Any]:
        return self.client.projects.inspect(
            self.project_id,
            workspace_id=self.workspace_id,
            kind=kind,
            limit=limit,
            cursor=cursor,
            timeout_s=timeout_s,
        )

    def execute_operation(
        self,
        operation_id: str,
        input_data: Any = None,
        *,
        idempotency_key: str | None = None,
        expected_latest_revision: int | None = None,
        timeout_s: float | None = None,
    ) -> dict[str, Any]:
        return self.client.execute_operation(
            operation_id,
            input_data,
            workspace_id=self.workspace_id,
            project_id=self.project_id,
            idempotency_key=idempotency_key,
            expected_latest_revision=expected_latest_revision,
            timeout_s=timeout_s,
        )

    def export_volume_nifti(
        self,
        volume: ArtifactRef | Mapping[str, Any] | str,
        **kwargs: Any,
    ) -> dict[str, Any] | ExportVolumeNiftiJobHandle:
        return self.exports.volume_nifti(volume, **kwargs)

    def download_nifti(
        self,
        volume: ArtifactRef | Mapping[str, Any] | str,
        dest_path: str | os.PathLike[str],
        **kwargs: Any,
    ) -> dict[str, Any]:
        return self.exports.download_nifti(volume, dest_path, **kwargs)

    def import_flirt_registration(
        self,
        fixed_volume: ArtifactRef | Mapping[str, Any] | str,
        moving_volume: ArtifactRef | Mapping[str, Any] | str,
        **kwargs: Any,
    ) -> dict[str, Any]:
        return self.spatial.import_flirt_registration(
            fixed_volume,
            moving_volume,
            **kwargs,
        )


class MedicalSpatialClient:
    """Lightweight pure-Python HTTP client for Medical Spatial Core (zero VTK/SimpleITK/NumPy)."""

    def __init__(
        self,
        base_url: str,
        *,
        token: str | None = None,
        session_token: str | None = None,
        origin: str | None = None,
        workspace_id: str | None = None,
        project_id: str | None = None,
        protocol_version: int | str = SERVICE_PROTOCOL_VERSION,
        schema_version: int | str | None = SCHEMA_VERSION,
        timeout_s: float = 30.0,
        headers: Mapping[str, str] | None = None,
        transport: httpx.BaseTransport | None = None,
        discovery: ServiceDiscovery | None = None,
    ) -> None:
        normalized_url = base_url.strip().rstrip("/")
        if not normalized_url:
            raise ValidationError(
                "base_url must be a non-empty URL string.",
                code="INVALID_ARGUMENT",
                details={"field": "base_url"},
            )
        self.base_url = normalized_url
        self._token = token.strip() if isinstance(token, str) and token.strip() else None
        self._session_token = (
            session_token.strip() if isinstance(session_token, str) and session_token.strip() else None
        )
        self._origin = origin.strip() if isinstance(origin, str) and origin.strip() else None
        self.workspace_id = workspace_id.strip() if isinstance(workspace_id, str) and workspace_id.strip() else None
        self.project_id = project_id.strip() if isinstance(project_id, str) and project_id.strip() else None
        self.protocol_version = str(protocol_version)
        self.schema_version = str(schema_version) if schema_version is not None else None
        self.timeout_s = float(timeout_s)
        self._extra_headers = dict(headers) if headers else {}
        self.discovery = discovery

        # Bypass system HTTP(S)_PROXY for local loopback Core connections to prevent proxy hijacking.
        trust_env = not _is_loopback_url(self.base_url)
        self._http = httpx.Client(
            base_url=self.base_url,
            timeout=httpx.Timeout(self.timeout_s),
            transport=transport,
            trust_env=trust_env,
        )

        self.projects = ProjectsAPI(self)
        self.artifacts = ArtifactsAPI(self)
        self.segmentations = SegmentationsAPI(self)
        self.uploads = UploadsAPI(self)
        self.drafts = DraftsAPI(self)
        self.reviews = ReviewsAPI(self)
        self.algorithm = AlgorithmAPI(self)
        self.observations = ObservationsAPI(self)
        self.spatial = SpatialAPI(self)
        self.exports = ExportsAPI(self)
        self.jobs = JobsAPI(self)
        self.comments = CommentsAPI(self)
        self.assets = AssetsAPI(self)
        self.events = EventsAPI(self)
        self.ai = AiAPI(self)

    @classmethod
    def connect(
        cls,
        *,
        workspace_dir: str | os.PathLike[str] | None = None,
        base_url: str | None = None,
        token: str | None = None,
        session_token: str | None = None,
        origin: str | None = None,
        workspace_id: str | None = None,
        project_id: str | None = None,
        protocol_version: int = SERVICE_PROTOCOL_VERSION,
        schema_version: int | None = SCHEMA_VERSION,
        timeout_s: float = 30.0,
        discovery_timeout_s: float = 5.0,
        verify_health: bool = True,
        headers: Mapping[str, str] | None = None,
        transport: httpx.BaseTransport | None = None,
    ) -> MedicalSpatialClient:
        """Discover a local Medical Spatial Core service (or connect to explicit URL) and return a client."""
        discovered = discover_service(
            workspace_dir=workspace_dir,
            base_url=base_url,
            expected_protocol_version=protocol_version,
            timeout_s=discovery_timeout_s,
            verify_health=verify_health,
            transport=transport,
        )
        resolved_token = token if token is not None else os.environ.get("MS_TOKEN")
        resolved_workspace = (
            workspace_id
            or discovered.workspace_id
            or os.environ.get("MS_WORKSPACE_ID")
            or None
        )
        resolved_project = project_id or os.environ.get("MS_PROJECT_ID") or None
        return cls(
            base_url=discovered.base_url,
            token=resolved_token,
            session_token=session_token,
            origin=origin,
            workspace_id=resolved_workspace,
            project_id=resolved_project,
            protocol_version=protocol_version,
            schema_version=schema_version,
            timeout_s=timeout_s,
            headers=headers,
            transport=transport,
            discovery=discovered,
        )

    def __enter__(self) -> MedicalSpatialClient:
        return self

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        self.close()

    def close(self) -> None:
        self._http.close()

    def set_token(self, token: str | None) -> None:
        """Explicitly update or clear the Bearer token (used for 401/403 re-authentication recovery)."""
        self._token = token.strip() if isinstance(token, str) and token.strip() else None

    def set_session_token(self, session_token: str | None, *, origin: str | None = None) -> None:
        """Explicitly update or clear browser-style session token authentication."""
        self._session_token = (
            session_token.strip() if isinstance(session_token, str) and session_token.strip() else None
        )
        if origin is not None:
            self._origin = origin.strip() or None

    def _resolve_required_workspace_id(
        self,
        explicit_workspace_id: str | None,
        *,
        operation_id: str,
    ) -> str:
        ws = explicit_workspace_id if explicit_workspace_id is not None else self.workspace_id
        if not ws:
            raise ValidationError(
                "workspace_id must be provided either in client options or call options.",
                code="INVALID_ARGUMENT",
                http_status=400,
                operation_id=operation_id,
            )
        return ws

    def _resolve_project_id(self, explicit_project_id: Any) -> str | None:
        if explicit_project_id is _UNSET:
            return self.project_id
        return explicit_project_id

    def _build_headers(self, additional: Mapping[str, str] | None = None) -> dict[str, str]:
        headers: dict[str, str] = {
            "X-MS-Protocol-Version": self.protocol_version,
            **self._extra_headers,
        }
        if self.schema_version is not None:
            headers["X-MS-Schema-Version"] = self.schema_version
        if self._token:
            headers["Authorization"] = f"Bearer {self._token}"
        elif self._session_token:
            headers["X-MS-Session"] = self._session_token
            if self._origin:
                headers["Origin"] = self._origin
        if additional:
            for key, value in additional.items():
                headers[key] = value
        return headers

    def _send(
        self,
        method: str,
        path: str,
        *,
        json_body: Any = None,
        content: bytes | None = None,
        headers: Mapping[str, str] | None = None,
        operation_id: str | None = None,
        timeout_s: float | None = None,
    ) -> httpx.Response:
        effective_timeout = self.timeout_s if timeout_s is None else float(timeout_s)
        req_headers = self._build_headers(headers)
        try:
            req_kwargs: dict[str, Any] = {
                "headers": req_headers,
                "timeout": httpx.Timeout(effective_timeout),
            }
            if content is not None:
                req_kwargs["content"] = content
            elif json_body is not None:
                req_kwargs["json"] = json_body
            response = self._http.request(
                method,
                path,
                **req_kwargs,
            )
        except httpx.TimeoutException as exc:
            raise NetworkTimeoutError(
                f"Request timed out after {effective_timeout}s ({method} {path}).",
                code="NETWORK_TIMEOUT",
                retryable=True,
                details={
                    "timeoutSeconds": effective_timeout,
                    "method": method,
                    "path": path.split("?")[0],
                },
                suggestions=[
                    "Retry the operation with the same idempotency_key (for write/derive operations) or increase timeout_s.",
                ],
                operation_id=operation_id,
            ) from exc
        except httpx.HTTPError as exc:
            raise ServiceUnreachableError(
                f"Failed to communicate with Medical Spatial Core ({type(exc).__name__}).",
                code="SERVICE_UNREACHABLE",
                retryable=True,
                details={"reason": type(exc).__name__},
                suggestions=[
                    "Verify the Medical Spatial Core service is running and reachable on loopback.",
                ],
                operation_id=operation_id,
            ) from exc

        if response.status_code >= 400:
            try:
                err_payload = response.json()
            except ValueError:
                err_payload = None
            raise error_from_api_payload(
                response.status_code,
                err_payload,
                fallback_operation_id=operation_id,
            )
        return response

    def _request_json(
        self,
        method: str,
        path: str,
        *,
        json_body: Any = None,
        headers: Mapping[str, str] | None = None,
        operation_id: str | None = None,
        timeout_s: float | None = None,
    ) -> tuple[int, dict[str, Any]]:
        req_headers = {"Accept": "application/json"}
        if headers:
            req_headers.update(headers)
        response = self._send(
            method,
            path,
            json_body=json_body,
            headers=req_headers,
            operation_id=operation_id,
            timeout_s=timeout_s,
        )
        try:
            payload = response.json()
        except ValueError as exc:
            raise MedicalSpatialError(
                f"Service returned non-JSON response for HTTP {response.status_code}.",
                code="INTERNAL_ERROR",
                http_status=response.status_code,
                retryable=False,
                operation_id=operation_id,
            ) from exc
        if not isinstance(payload, dict):
            raise MedicalSpatialError(
                "Service returned unexpected non-object JSON payload.",
                code="INTERNAL_ERROR",
                http_status=response.status_code,
                retryable=False,
                operation_id=operation_id,
            )
        return response.status_code, payload

    @staticmethod
    def _require_sync_data(res: Mapping[str, Any], operation_id: str) -> dict[str, Any]:
        if isinstance(res.get("jobId"), str):
            raise MedicalSpatialError(
                f'Expected synchronous response for "{operation_id}", received async job "{res["jobId"]}".',
                code="INTERNAL_ERROR",
                http_status=202,
                operation_id=operation_id,
            )
        data = res.get("data")
        if not isinstance(data, Mapping):
            raise MedicalSpatialError(
                f'Malformed response data for "{operation_id}".',
                code="INTERNAL_ERROR",
                http_status=200,
                operation_id=operation_id,
            )
        return dict(data)

    # --- Public Top-Level Operations ---

    def health(
        self,
        *,
        verify_imports: bool = False,
        timeout_s: float | None = None,
    ) -> dict[str, Any]:
        query = "?verifyImports=1" if verify_imports else ""
        _, body = self._request_json(
            "GET",
            f"/v1/health{query}",
            operation_id="system.health",
            timeout_s=timeout_s,
        )
        return body

    def get_schemas(self, *, timeout_s: float | None = None) -> dict[str, Any]:
        _, body = self._request_json(
            "GET",
            "/v1/schemas",
            operation_id="system.schemas",
            timeout_s=timeout_s,
        )
        return dict(body["data"])

    def list_operations(self, *, timeout_s: float | None = None) -> list[dict[str, Any]]:
        _, body = self._request_json(
            "GET",
            "/v1/operations",
            operation_id="operations.list",
            timeout_s=timeout_s,
        )
        data = body.get("data")
        ops = data.get("operations") if isinstance(data, Mapping) else None
        if not isinstance(ops, list):
            raise MedicalSpatialError(
                "Malformed operations list response from service.",
                code="INTERNAL_ERROR",
                http_status=200,
                operation_id="operations.list",
            )
        return list(ops)

    def describe_operation(
        self,
        operation_id: str,
        *,
        timeout_s: float | None = None,
    ) -> dict[str, Any]:
        _, body = self._request_json(
            "GET",
            f"/v1/operations/{quote(operation_id, safe='')}",
            operation_id=operation_id,
            timeout_s=timeout_s,
        )
        return dict(body["data"])

    def workspace_inspect(
        self,
        *,
        workspace_id: str | None = None,
        include_jobs: bool | None = None,
        project_limit: int | None = None,
        project_cursor: str | None = None,
        timeout_s: float | None = None,
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {}
        if include_jobs is not None:
            payload["includeJobs"] = include_jobs
        if project_limit is not None:
            payload["projectLimit"] = project_limit
        if project_cursor is not None:
            payload["projectCursor"] = project_cursor
        res = self.execute_operation(
            "workspace.inspect",
            payload,
            workspace_id=workspace_id,
            project_id=None,
            timeout_s=timeout_s,
        )
        return self._require_sync_data(res, "workspace.inspect")

    def export_volume_nifti(
        self,
        volume: ArtifactRef | Mapping[str, Any] | str,
        **kwargs: Any,
    ) -> dict[str, Any] | ExportVolumeNiftiJobHandle:
        return self.exports.volume_nifti(volume, **kwargs)

    def download_nifti(
        self,
        volume: ArtifactRef | Mapping[str, Any] | str,
        dest_path: str | os.PathLike[str],
        **kwargs: Any,
    ) -> dict[str, Any]:
        return self.exports.download_nifti(volume, dest_path, **kwargs)

    def import_flirt_registration(
        self,
        fixed_volume: ArtifactRef | Mapping[str, Any] | str,
        moving_volume: ArtifactRef | Mapping[str, Any] | str,
        **kwargs: Any,
    ) -> dict[str, Any]:
        return self.spatial.import_flirt_registration(
            fixed_volume,
            moving_volume,
            **kwargs,
        )

    def execute_operation(
        self,
        operation_id: str,
        input_data: Any = None,
        *,
        workspace_id: str | None = None,
        project_id: Any = _UNSET,
        idempotency_key: str | None = None,
        expected_latest_revision: int | None = None,
        timeout_s: float | None = None,
    ) -> dict[str, Any]:
        resolved_ws = self._resolve_required_workspace_id(
            workspace_id,
            operation_id=operation_id,
        )
        resolved_proj = self._resolve_project_id(project_id)

        body: dict[str, Any] = {
            "workspaceId": resolved_ws,
            "input": {} if input_data is None else input_data,
        }
        if resolved_proj is not None:
            body["projectId"] = resolved_proj
        if idempotency_key is not None:
            body["idempotencyKey"] = idempotency_key
        if expected_latest_revision is not None:
            body["expectedLatestRevision"] = expected_latest_revision

        extra_headers = {"Idempotency-Key": idempotency_key} if idempotency_key else None
        _, payload = self._request_json(
            "POST",
            f"/v1/operations/{quote(operation_id, safe='')}",
            json_body=body,
            headers=extra_headers,
            operation_id=operation_id,
            timeout_s=timeout_s,
        )
        return payload


Client = MedicalSpatialClient
