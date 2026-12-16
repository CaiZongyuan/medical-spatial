"""MS-60 Dual-Host Python Notebook SDK Client (Host 2).

Runs inside the isolated `packages/sdk-python/.venv` using ONLY the public
`medical_spatial` SDK (`[numpy]` extra) against the SAME live Core service as
the Chromium Minimal Host (Host 1), with an independent auth principal:

1. Registers a host lease (`POST /v1/hosts/connect`) so Core tracks Host 2.
2. Reads the shared active job (`jobs.get` / `jobs.wait`) submitted on the live Core.
3. Reads the shared Stress-tier volume metadata & segmentation ROI via `to_numpy()`
   and computes an independent SHA-256 + voxel count verification.
4. Verifies strict auth/permission isolation:
   - Unauthorized cross-project read (`forbidden_project_id`) -> HTTP 403 `PERMISSION_DENIED`
   - Unauthorized write (`drafts.create` on read-only principal) -> HTTP 403 `PERMISSION_DENIED`
5. Signals readiness (or waits briefly for parent to sample OS Working Set & `/v1/hosts`),
   then disconnects its host lease (`POST /v1/hosts/disconnect`) and exits cleanly so
   parent can verify lease count drop & OS process memory release while Host 1 continues!
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import sys
import time
from typing import Any

import httpx
import numpy as np

from medical_spatial import MedicalSpatialClient, MedicalSpatialError


def _parse_ref(raw: str) -> tuple[str, int]:
    art_id, rev_str = raw.rsplit("@", 1)
    return art_id, int(rev_str)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base-url", required=True)
    parser.add_argument("--workspace-id", required=True)
    parser.add_argument("--allowed-project-id", required=True)
    parser.add_argument("--forbidden-project-id", required=True)
    parser.add_argument("--volume-ref", required=True)
    parser.add_argument("--seg-ref", required=True)
    parser.add_argument("--segment-id", required=True)
    parser.add_argument("--slice-z", type=int, required=True)
    parser.add_argument("--shared-job-id", required=True)
    parser.add_argument("--hold-file", required=False, default="")
    args = parser.parse_args()

    token = os.environ.get("MS60_NOTEBOOK_TOKEN", "").strip()
    if not token:
        raise RuntimeError("MS60_NOTEBOOK_TOKEN environment variable is required.")

    vol_id, vol_rev = _parse_ref(args.volume_ref)
    seg_id, seg_rev = _parse_ref(args.seg_ref)

    t0 = time.perf_counter()
    report: dict[str, Any] = {
        "pid": os.getpid(),
        "sdkPackage": "medical_spatial",
        "numpyVersion": np.__version__,
        "leaseId": None,
        "sharedJobRead": None,
        "volumeMetaRead": None,
        "maskRoiNumpy": None,
        "unauthorizedCrossProjectProbe": None,
        "unauthorizedWriteProbe": None,
        "disconnected": False,
        "remainingLeaseCountAfterDisconnect": None,
    }

    with MedicalSpatialClient(
        base_url=args.base_url,
        token=token,
        workspace_id=args.workspace_id,
    ) as client:
        # 1. Register independent host lease via public /v1/hosts/connect
        with httpx.Client(base_url=args.base_url, timeout=30.0) as raw_http:
            headers = {"Authorization": f"Bearer {token}"}
            conn_resp = raw_http.post(
                "/v1/hosts/connect",
                headers=headers,
                json={"hostName": "ms60-python-notebook-sdk", "workspaceId": args.workspace_id},
            )
            conn_resp.raise_for_status()
            lease = conn_resp.json()["data"]
            lease_id = str(lease["leaseId"])
            report["leaseId"] = lease_id

            # 2. Read the exact same active job submitted on the shared Core service
            t_job0 = time.perf_counter()
            job_snap = client.jobs.get(args.shared_job_id, workspace_id=args.workspace_id)
            report["sharedJobRead"] = {
                "ok": True,
                "jobId": job_snap.get("jobId"),
                "operationId": job_snap.get("operationId"),
                "statusObserved": job_snap.get("status"),
                "latencyMs": round((time.perf_counter() - t_job0) * 1000.0, 2),
            }

            # 3. Read shared volume revision metadata & segmentation ROI via [numpy] `to_numpy()`
            proj = client.projects.open(args.allowed_project_id, workspace_id=args.workspace_id)
            t_vol0 = time.perf_counter()
            vol_detail = proj.artifacts.get_revision(vol_id, vol_rev)
            vol_grid = (
                vol_detail["revision"]["payload"].get("regularGrid")
                or vol_detail["revision"]["payload"].get("grid")
            )
            report["volumeMetaRead"] = {
                "ok": True,
                "volumeRef": f"{vol_id}@{vol_rev}",
                "dimensionsXYZ": vol_grid["dimensionsXYZ"],
                "dtype": vol_grid["dtype"],
                "latencyMs": round((time.perf_counter() - t_vol0) * 1000.0, 2),
            }

            t_roi0 = time.perf_counter()
            mask_roi = proj.segmentations.read_mask_array(
                {"id": seg_id, "revision": seg_rev},
                segment_id=args.segment_id,
                roi_ijk=[200, 264, 200, 264, args.slice_z, args.slice_z + 1],
            )
            arr = mask_roi.copy_array()
            roi_sha256 = hashlib.sha256(np.ascontiguousarray(arr).tobytes()).hexdigest()
            report["maskRoiNumpy"] = {
                "ok": True,
                "shape": list(arr.shape),
                "dtype": str(arr.dtype),
                "foregroundVoxels": int(np.count_nonzero(arr > 0)),
                "roiSha256": roi_sha256,
                "latencyMs": round((time.perf_counter() - t_roi0) * 1000.0, 2),
            }

            # 4a. Negative Auth Probe 1: Unauthorized cross-project read MUST fail with HTTP 403
            forbidden_proj = client.projects.open(
                args.forbidden_project_id, workspace_id=args.workspace_id
            )
            try:
                forbidden_proj.artifacts.list()
                raise RuntimeError("SECURITY REGRESSION: Unauthorized cross-project read unexpectedly succeeded!")
            except MedicalSpatialError as exc:
                report["unauthorizedCrossProjectProbe"] = {
                    "rejected": True,
                    "httpStatus": exc.http_status,
                    "code": exc.code,
                }
                if exc.http_status != 403 or exc.code != "PERMISSION_DENIED":
                    raise RuntimeError(
                        f"Expected 403 PERMISSION_DENIED on cross-project read, got {exc.http_status} {exc.code}"
                    ) from exc

            # 4b. Negative Auth Probe 2: Unauthorized write on read-only principal MUST fail with HTTP 403
            try:
                proj.drafts.create(
                    base={"id": seg_id, "revision": seg_rev},
                    idempotency_key=f"ms60-notebook-unauth-write-{int(time.time() * 1000)}",
                )
                raise RuntimeError("SECURITY REGRESSION: Unauthorized write unexpectedly succeeded!")
            except MedicalSpatialError as exc:
                report["unauthorizedWriteProbe"] = {
                    "rejected": True,
                    "httpStatus": exc.http_status,
                    "code": exc.code,
                }
                if exc.http_status != 403 or exc.code != "PERMISSION_DENIED":
                    raise RuntimeError(
                        f"Expected 403 PERMISSION_DENIED on unauthorized write, got {exc.http_status} {exc.code}"
                    ) from exc

            # 5. Notify parent that Host 2 is active and holding its lease + numpy arrays,
            #    then wait until parent removes the hold file (so parent can measure live dual-host telemetry)
            ready_line = json.dumps(
                {"event": "HOST2_ACTIVE", "pid": os.getpid(), "leaseId": lease_id}
            )
            sys.stdout.write(ready_line + "\n")
            sys.stdout.flush()

            if args.hold_file:
                deadline = time.monotonic() + 45.0
                while os.path.exists(args.hold_file) and time.monotonic() < deadline:
                    time.sleep(0.05)

            # 6. Cleanly disconnect host lease before process exit
            disc_resp = raw_http.post(
                "/v1/hosts/disconnect",
                headers=headers,
                json={"leaseId": lease_id},
            )
            disc_resp.raise_for_status()
            disc_data = disc_resp.json()["data"]
            report["disconnected"] = bool(disc_data.get("disconnected"))
            report["remainingLeaseCountAfterDisconnect"] = disc_data.get("remainingLeaseCount")
            report["serviceContinuingAfterDisconnect"] = disc_data.get("serviceContinuing")

    report["totalElapsedMs"] = round((time.perf_counter() - t0) * 1000.0, 2)
    sys.stdout.write(json.dumps({"event": "HOST2_DONE", "report": report}) + "\n")
    sys.stdout.flush()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
