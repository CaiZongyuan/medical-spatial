"""FastAPI microservice exposing AI prediction, live case/model management, VTK 3D reconstruction, and liver analysis.

Designed specifically for clean third-party software integration (ClinMesh, Electron apps, web portals,
or Medical Spatial Studio):
- External hosts never import PyTorch, TotalSegmentator, VTK, or Medical Spatial internals.
- Hosts can download & prepare public cases on demand (`GET /v1/catalog`, `POST /v1/catalog/{id}/prepare`),
  configure/download models live (`GET /v1/models`, `POST /v1/models/config`, `POST /v1/models/download`),
  upload raw NIfTI CT (`POST /v1/predict/raw`), run prediction on an existing Core volume (`POST /v1/core/predict`),
  or embed the zero-dependency WebGL2 3D viewer (`/viewer?case=<id>&embed=1`) via iframe + postMessage.
"""

from __future__ import annotations

import json
import tempfile
import uuid
from pathlib import Path
from typing import Any

import numpy as np
from fastapi import FastAPI, File, HTTPException, Query, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse
from medical_spatial import MedicalSpatialClient
from pydantic import BaseModel, Field

from .atlas_io import read_nifti_as_zyx
from .bundle import list_review_bundles, window_ct_hu_to_u8, write_review_bundle
from .case_runner import get_case_script_source, list_case_directory, run_case_script
from .catalog import (
    JobTracker,
    download_totalseg_weights,
    get_public_catalog,
    inspect_models_status,
    load_workbench_config,
    prepare_catalog_case,
    save_workbench_config,
)
from .core_bridge import (
    DEFAULT_REPO_ROOT,
    SurfaceStylePreset,
    fetch_volume_as_nifti,
    import_masks_to_core,
    reconstruct_segmentation_surfaces,
)
from .models import create_predictor
from .spatial_analysis import run_full_liver_analysis

STATIC_DIR = Path(__file__).resolve().parent / "static"


class CorePredictRequest(BaseModel):
    coreBaseUrl: str = Field(..., description="Running Medical Spatial Core loopback URL")
    token: str = Field(..., description="Authorized Bearer token for Medical Spatial Core")
    workspaceId: str = Field(..., description="Authorized Core workspaceId")
    projectId: str = Field(..., description="Authorized Core projectId")
    volumeRef: str = Field(..., description="Pinned CT volume ArtifactRef, e.g. 'vol-001@1'")
    referenceSegmentationRef: str | None = Field(
        default=None,
        description="Optional pinned reference segmentation ref for prediction vs reference audit",
    )
    backend: str | None = Field(
        default=None,
        description="Predictor backend: totalsegmentator | heuristic-smoke | http (defaults to live config)",
    )
    task: str | None = Field(
        default=None,
        description="Task: liver_vessels | liver_fast | liver_segments | liver_and_lesions | liver_full",
    )
    device: str | None = Field(default=None, description="Inference device: auto | gpu | cpu")
    modelEndpoint: str | None = Field(default=None, description="Endpoint URL when backend='http'")
    reconstruct3D: bool = Field(default=True, description="Batch-reconstruct predicted 3D MSBG surfaces via Core VTK")
    caseId: str | None = Field(default=None, description="Optional bundle caseId for /viewer")


class ModelConfigPatch(BaseModel):
    backend: str | None = None
    task: str | None = None
    device: str | None = None
    modelEndpoint: str | None = None
    atlasDir: str | None = None
    weightsDir: str | None = None


class ModelDownloadRequest(BaseModel):
    modelId: str = Field(..., description="liver_vessels | liver_fast | liver_segments")


class CatalogPrepareRequest(BaseModel):
    runAi: bool = Field(default=False, description="Also run the configured AI model after importing the case")


class RunCaseScriptRequest(BaseModel):
    params: dict[str, Any] = Field(default_factory=dict, description="Typed parameter map declared by the case script")


def create_app(
    *,
    bundles_dir: str | Path,
    workspace_dir: str | Path | None = None,
    allowed_origins: list[str] | None = None,
) -> FastAPI:
    bundles_root = Path(bundles_dir).expanduser().resolve()
    bundles_root.mkdir(parents=True, exist_ok=True)
    ws_root = (
        Path(workspace_dir).expanduser().resolve()
        if workspace_dir
        else (DEFAULT_REPO_ROOT / ".scratch" / "liver-ai-workspace").resolve()
    )
    raw_pred_cache = bundles_root / "_raw_predictions"
    raw_pred_cache.mkdir(parents=True, exist_ok=True)
    jobs = JobTracker()

    app = FastAPI(
        title="Medical Spatial · Liver AI & 3D Workbench Service",
        version="0.1.0",
        description=(
            "Decoupled uv-managed AI inference, live case/model manager, multi-structure VTK 3D reconstruction, "
            "and liver spatial analysis microservice for third-party software integration."
        ),
    )

    app.add_middleware(
        CORSMiddleware,
        allow_origins=allowed_origins or ["*"],
        allow_credentials=False,
        allow_methods=["GET", "POST", "OPTIONS"],
        allow_headers=["*"],
    )

    @app.get("/health")
    def health() -> dict[str, Any]:
        status = inspect_models_status(bundles_root)
        rt = status["runtime"]
        return {
            "status": "ok",
            "service": "liver-ai-workbench",
            "version": "0.1.0",
            "totalsegmentatorInstalled": rt["totalsegmentatorInstalled"],
            "cudaAvailable": rt["cudaAvailable"],
            "gpuName": rt["gpuName"],
            "bundleCount": len(list_review_bundles(bundles_root)),
            "activeBackend": status["config"]["backend"],
        }

    @app.get("/", response_class=HTMLResponse)
    @app.get("/viewer", response_class=HTMLResponse)
    def viewer_page() -> FileResponse:
        index_html = STATIC_DIR / "index.html"
        if not index_html.is_file():
            raise HTTPException(status_code=500, detail="Viewer static index.html is missing.")
        return FileResponse(index_html, media_type="text/html; charset=utf-8")

    # --- Declarative Case Directory & Runnable uv Scripts ---

    @app.get("/v1/case-directory")
    def get_case_directory() -> dict[str, Any]:
        return {"cases": list_case_directory(bundles_root)}

    @app.get("/v1/case-directory/{case_id}/scripts/{script_id}/source")
    def read_case_script_source(case_id: str, script_id: str) -> dict[str, Any]:
        try:
            return get_case_script_source(case_id, script_id)
        except KeyError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except (ValueError, FileNotFoundError) as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @app.post("/v1/case-directory/{case_id}/scripts/{script_id}/run")
    def trigger_case_script(case_id: str, script_id: str, body: RunCaseScriptRequest | None = None) -> dict[str, Any]:
        params = dict(body.params) if body is not None else {}
        try:
            # Verify case/script exist before launching background job
            get_case_script_source(case_id, script_id)
        except KeyError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except (ValueError, FileNotFoundError) as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

        job = jobs.create(
            "case-script",
            f"{case_id}:{script_id}",
            message=f"Running uv script {case_id}/{script_id}...",
        )
        jobs.launch(
            job,
            lambda report: run_case_script(
                case_id,
                script_id,
                params=params,
                bundles_root=bundles_root,
                workspace_dir=ws_root,
                report=report,
                on_log=lambda line: jobs.append_log(job.job_id, line),
            ),
        )
        return {"jobId": job.job_id, "status": job.status}

    # --- Live Public Case Catalog & On-Demand Preparation ---

    @app.get("/v1/catalog")
    def list_catalog() -> dict[str, Any]:
        return {"cases": get_public_catalog(bundles_root)}

    @app.post("/v1/catalog/{case_id}/prepare")
    def trigger_prepare_case(case_id: str, body: CatalogPrepareRequest | None = None) -> dict[str, Any]:
        run_ai = bool(body.runAi) if body is not None else False
        job = jobs.create(
            "prepare-case",
            case_id,
            message=f"Preparing {case_id}{' + AI prediction' if run_ai else ''}...",
        )
        jobs.launch(
            job,
            lambda report: prepare_catalog_case(
                case_id,
                bundles_root=bundles_root,
                workspace_dir=ws_root,
                run_ai=run_ai,
                report=report,
            ),
        )
        return {"jobId": job.job_id, "status": job.status}

    # --- Live Model Configuration & Real-time Weight Download ---

    @app.get("/v1/models")
    def get_models() -> dict[str, Any]:
        return inspect_models_status(bundles_root)

    @app.post("/v1/models/config")
    def update_models_config(patch: ModelConfigPatch) -> dict[str, Any]:
        saved = save_workbench_config(bundles_root, patch.model_dump(exclude_none=True))
        return {"config": saved, **inspect_models_status(bundles_root)}

    @app.post("/v1/models/download")
    def trigger_download_model(req: ModelDownloadRequest) -> dict[str, Any]:
        job = jobs.create("download-model", req.modelId, message=f"Downloading weights for {req.modelId}...")
        jobs.launch(
            job,
            lambda report: download_totalseg_weights(
                req.modelId,
                bundles_root=bundles_root,
                report=report,
            ),
        )
        return {"jobId": job.job_id, "status": job.status}

    @app.get("/v1/jobs")
    def list_jobs() -> dict[str, Any]:
        return {"jobs": jobs.list_recent(25)}

    @app.get("/v1/jobs/{job_id}")
    def get_job(job_id: str) -> dict[str, Any]:
        info = jobs.get(job_id)
        if info is None:
            raise HTTPException(status_code=404, detail=f"Job '{job_id}' not found.")
        return info

    # --- Bundle Serving ---

    @app.get("/v1/cases")
    def get_cases() -> dict[str, Any]:
        return {"cases": list_review_bundles(bundles_root)}

    @app.get("/v1/cases/{case_id}/manifest.json")
    def get_case_manifest(case_id: str) -> JSONResponse:
        target = _safe_bundle_child(bundles_root, case_id, "manifest.json")
        return JSONResponse(json.loads(target.read_text(encoding="utf-8")))

    @app.get("/v1/cases/{case_id}/meshes/{mesh_name}")
    def get_case_mesh(case_id: str, mesh_name: str) -> FileResponse:
        target = _safe_bundle_child(bundles_root, case_id, f"meshes/{mesh_name}")
        return FileResponse(target, media_type="application/octet-stream")

    @app.get("/v1/cases/{case_id}/slices.webp")
    def get_case_slices(case_id: str) -> FileResponse:
        target = _safe_bundle_child(bundles_root, case_id, "slices.webp")
        return FileResponse(target, media_type="image/webp")

    # --- Inference Endpoints ---

    @app.post("/v1/predict/raw")
    async def predict_raw_nifti(
        ct: UploadFile = File(...),
        backend: str | None = Query(default=None),
        task: str | None = Query(default=None),
        device: str | None = Query(default=None),
    ) -> dict[str, Any]:
        """Minimal HTTP model-server endpoint: accepts a CT .nii.gz and returns downloadable calibrated mask URLs."""
        cfg = load_workbench_config(bundles_root)
        resolved_backend = backend or cfg["backend"]
        resolved_task = task or cfg["task"]
        resolved_device = device or cfg["device"]

        run_id = f"pred-{uuid.uuid4().hex[:10]}"
        run_dir = raw_pred_cache / run_id
        run_dir.mkdir(parents=True, exist_ok=True)
        ct_path = run_dir / "input_ct.nii.gz"
        ct_path.write_bytes(await ct.read())

        try:
            predictor = create_predictor(
                resolved_backend,
                endpoint_url=cfg.get("modelEndpoint") or None,
            )
            result = predictor.predict(ct_path, run_dir / "masks", task=resolved_task, device=resolved_device)
        except Exception as exc:
            raise HTTPException(status_code=500, detail=str(exc)) from exc

        return {
            "runId": run_id,
            "modelName": result.model_name,
            "modelVersion": result.model_version,
            "task": result.task,
            "device": result.device,
            "elapsedSeconds": result.elapsed_seconds,
            "masks": [
                {
                    "segmentId": m.segment_id,
                    "segmentNumber": m.segment_number,
                    "label": m.label,
                    "role": m.role,
                    "colorRgb": list(m.color_rgb),
                    "defaultOpacity3D": m.default_opacity_3d,
                    "defaultVisible3D": m.default_visible_3d,
                    "voxelCount": m.voxel_count,
                    "downloadUrl": f"/v1/predict/raw/{run_id}/{m.nifti_path.name}",
                }
                for m in result.masks
            ],
        }

    @app.get("/v1/predict/raw/{run_id}/{file_name}")
    def download_raw_mask(run_id: str, file_name: str) -> FileResponse:
        target = _safe_bundle_child(raw_pred_cache, run_id, f"masks/{file_name}")
        return FileResponse(target, media_type="application/gzip")

    @app.post("/v1/core/predict")
    def predict_core_volume(req: CorePredictRequest) -> dict[str, Any]:
        """Full end-to-end Core workflow: pull CT -> run model -> import predicted masks -> VTK 3D -> review bundle."""
        cfg = load_workbench_config(bundles_root)
        resolved_backend = req.backend or cfg["backend"]
        resolved_task = req.task or cfg["task"]
        resolved_device = req.device or cfg["device"]
        resolved_endpoint = req.modelEndpoint or cfg.get("modelEndpoint") or None

        bundle_id = req.caseId or f"pred-{uuid.uuid4().hex[:8]}"
        with tempfile.TemporaryDirectory(prefix="liver_ai_core_pred_") as tmp:
            tmp_dir = Path(tmp)
            with MedicalSpatialClient(
                req.coreBaseUrl,
                token=req.token,
                workspace_id=req.workspaceId,
                project_id=req.projectId,
                timeout_s=180.0,
            ) as client:
                project = client.projects.open(req.projectId)
                ct_path, ct_hu_zyx, affine_lps = fetch_volume_as_nifti(
                    project,
                    req.volumeRef,
                    tmp_dir / "source_ct.nii.gz",
                )
                vol_rev = project.artifacts.inspect(req.volumeRef)
                volume_ref_dict = dict(vol_rev["artifactRef"])

                predictor = create_predictor(resolved_backend, endpoint_url=resolved_endpoint)
                pred_res = predictor.predict(
                    ct_path,
                    tmp_dir / "pred_masks",
                    task=resolved_task,
                    device=resolved_device,
                )

                imported = import_masks_to_core(
                    project,
                    volume_ref_dict,
                    pred_res.masks,
                    name=f"{pred_res.model_name} ({pred_res.task})",
                )
                pred_seg_ref = dict(imported["segmentation"])

                presets = {
                    m.segment_id: SurfaceStylePreset(
                        segment_id=m.segment_id,
                        label=m.label,
                        group="couinaud" if m.role == "couinaud" else "prediction",
                        role=m.role,
                        color_rgb=m.color_rgb,
                        opacity_3d=m.default_opacity_3d,
                        visible_3d=m.default_visible_3d,
                        couinaud_index=(
                            int(m.segment_id.removeprefix("pred-s"))
                            if m.role == "couinaud" and m.segment_id.startswith("pred-s")
                            else None
                        ),
                    )
                    for m in pred_res.masks
                }

                surfaces = (
                    reconstruct_segmentation_surfaces(project, pred_seg_ref, presets, key_prefix="pred_")
                    if req.reconstruct3D
                    else []
                )

                liver_mask = np.zeros(ct_hu_zyx.shape, dtype=bool)
                tumor_mask = None
                vessel_mask = None
                couinaud_arr = np.zeros(ct_hu_zyx.shape, dtype=np.uint8)
                for m in pred_res.masks:
                    arr_zyx, _ = read_nifti_as_zyx(m.nifti_path)
                    bmask = arr_zyx > 0
                    if m.role == "liver":
                        liver_mask = bmask
                    elif m.role == "tumor":
                        tumor_mask = bmask
                    elif m.role == "vessels":
                        vessel_mask = bmask
                    elif m.role == "couinaud" and m.segment_id.startswith("pred-s"):
                        couinaud_arr[bmask] = int(m.segment_id.removeprefix("pred-s"))

                lesions_for_analysis = [("AI_Tumor", tumor_mask)] if tumor_mask is not None else []
                analysis = run_full_liver_analysis(
                    voxel_to_world_lps=affine_lps,
                    liver_mask_zyx=liver_mask,
                    lesions=lesions_for_analysis,
                    predicted_tumor_zyx=tumor_mask,
                    portal_mask_zyx=vessel_mask,
                    predicted_vessels_zyx=vessel_mask,
                    couinaud_segments_zyx=couinaud_arr if couinaud_arr.any() else None,
                )

                manifest = write_review_bundle(
                    bundles_root / bundle_id,
                    case_id=bundle_id,
                    title=f"{req.volumeRef} · {pred_res.model_name}",
                    shape_zyx=ct_hu_zyx.shape,
                    voxel_to_world_lps=affine_lps,
                    surfaces=surfaces,
                    analysis=analysis,
                    core_refs={
                        "workspaceId": req.workspaceId,
                        "projectId": req.projectId,
                        "volume": volume_ref_dict,
                        "predictedSegmentation": pred_seg_ref,
                    },
                    model_info={
                        "name": pred_res.model_name,
                        "version": pred_res.model_version,
                        "task": pred_res.task,
                        "device": pred_res.device,
                        "elapsedSeconds": pred_res.elapsed_seconds,
                    },
                    ct_preview_u8_zyx=window_ct_hu_to_u8(ct_hu_zyx),
                )

        return {
            "caseId": bundle_id,
            "viewerUrl": f"/viewer?case={bundle_id}",
            "embedUrl": f"/viewer?case={bundle_id}&embed=1",
            "predictedSegmentation": pred_seg_ref,
            "surfaceCount": len(manifest["surfaces"]),
            "model": manifest["model"],
            "analysis": manifest["analysis"],
        }

    return app


def _safe_bundle_child(root: Path, case_id: str, rel_subpath: str) -> Path:
    if not case_id or "/" in case_id or "\\" in case_id or ".." in case_id:
        raise HTTPException(status_code=400, detail="Invalid case identifier.")
    candidate = (root / case_id / rel_subpath).resolve()
    root_resolved = root.resolve()
    try:
        candidate.relative_to(root_resolved)
    except ValueError as exc:
        raise HTTPException(status_code=403, detail="Path outside bundle root.") from exc
    if not candidate.is_file():
        raise HTTPException(status_code=404, detail="Requested bundle resource not found.")
    return candidate
