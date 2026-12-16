from __future__ import annotations

import hashlib
import json
import os
import time
import uuid
from collections.abc import Callable, Mapping, Sequence
from typing import Any
from urllib.parse import quote, urlencode

import httpx

from .contracts import (
    SCHEMA_VERSION,
    SERVICE_PROTOCOL_VERSION,
    TERMINAL_JOB_STATUSES,
    ArtifactRef,
    AssetReadResult,
    ServiceDiscovery,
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
    return build_error(
        code=code,
        message=message,
        http_status=409 if code == "CANCELLED" else 422,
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
    """Segmentation revision metadata inspection."""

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
            handle_cls: type[JobHandle] = VolumeJobHandle if op_id == "spatial.volume" else JobHandle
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
            parsed = json.loads("\n".join(data_lines))
            if event_name == "resync":
                resyncs.append(parsed)
                cursor_id = int(frame_id) if frame_id is not None else int(parsed.get("latestSeq", 0))
            else:
                events.append(parsed)
                cursor_id = int(frame_id) if frame_id is not None else int(parsed.get("sequence", 0))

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
        self.observations = ObservationsAPI(client, workspace_id=workspace_id, project_id=project_id)
        self.spatial = SpatialAPI(client, workspace_id=workspace_id, project_id=project_id)
        self.jobs = JobsAPI(client, workspace_id=workspace_id, project_id=project_id)
        self.comments = CommentsAPI(client, workspace_id=workspace_id, project_id=project_id)
        self.assets = AssetsAPI(client, workspace_id=workspace_id, project_id=project_id)
        self.events = EventsAPI(client, workspace_id=workspace_id, project_id=project_id)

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
        self.observations = ObservationsAPI(self)
        self.spatial = SpatialAPI(self)
        self.jobs = JobsAPI(self)
        self.comments = CommentsAPI(self)
        self.assets = AssetsAPI(self)
        self.events = EventsAPI(self)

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
        headers: Mapping[str, str] | None = None,
        operation_id: str | None = None,
        timeout_s: float | None = None,
    ) -> httpx.Response:
        effective_timeout = self.timeout_s if timeout_s is None else float(timeout_s)
        req_headers = self._build_headers(headers)
        try:
            response = self._http.request(
                method,
                path,
                json=json_body,
                headers=req_headers,
                timeout=httpx.Timeout(effective_timeout),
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
