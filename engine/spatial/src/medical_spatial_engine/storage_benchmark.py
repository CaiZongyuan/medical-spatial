"""Reusable real-input & synthetic storage benchmark (MS-06 / PERF-01).

Public CLI:
    python -m medical_spatial_engine.storage_benchmark [options]

Measures and verifies:
1. Contiguous little-endian CT storage:
   - Raw DICOM CT decode time (when --ct-dir is supplied)
   - Uncached cold disk read (Win32 FILE_FLAG_NO_BUFFERING or POSIX_FADV_DONTNEED)
   - Warm read-only np.memmap full scan
   - Axial / Coronal / Sagittal slice extraction + contiguous buffer copy (p50/p95 ms)
     with exact per-read value checksum verification
   - Separate process RSS & Python tracemalloc peak memory
2. D05 binary mask checkpoint layout comparison (full-object, 1-, 8-default, 16-slice;
   Zstd level 1 and zlib level 1) against uncompressed uint8, full-grid bit-packed, and
   bbox bit-packed baselines:
   - Total payload bytes, index bytes, encode time, peak decompression memory (KiB),
     random slice read p50/p95 (us) over a shared deterministic trace
   - Bit-exact roundtrip (XOR == 0) and D05 canonical logicalMaskSha256 parity
3. Edge-case, high-noise, and corruption/rejection verification suite.
4. Multi-process independent runs (--runs >= 3) with fixed seed (20261215) and reusable
   deterministic trace export/import (--trace-out / --trace-in).
"""

from __future__ import annotations

import argparse
import ctypes
import datetime
import gc
import hashlib
import json
import os
import pathlib
import platform
import statistics
import subprocess
import sys
import tempfile
import time
import tracemalloc
import zlib
from typing import Any

import numpy as np
import pydicom
import zstandard as zstd

from .dicom_decode import (
    DicomDecodeError,
    _atomic_write_json,
    _read_ct_series,
    _resolve_authorized_path,
    compute_canonical_logical_mask_sha256,
    contains_local_filesystem_path,
    sanitize_public_text,
)
from .geometry import DEFAULT_MAX_ALLOCATION_BYTES, SCHEMA_VERSION
from .mask_codec import (
    DEFAULT_MASK_CHUNK_DEPTH_Z,
    DEFAULT_MASK_CODEC,
    DEFAULT_MASK_COMPRESSION_LEVEL,
    MaskCheckpointReader,
    MaskCodecError,
    decode_full_mask,
    encode_mask_checkpoint,
    read_global_slice,
)

DEFAULT_BENCHMARK_SEED = 20261215
DEFAULT_RUN_COUNT = 3
DEFAULT_CT_READS_PER_PLANE = 128
DEFAULT_MASK_READS_PER_OBJECT = 128

LAYOUT_SPECS: list[tuple[str, str, int, int, bool]] = [
    # (layoutId, codec, level, chunkDepthZ [0 = full], isDefault)
    ("zstd-l1-d1", "zstd", 1, 1, False),
    ("zstd-l1-d8", "zstd", 1, 8, True),
    ("zstd-l1-d16", "zstd", 1, 16, False),
    ("zstd-l1-full", "zstd", 1, 0, False),
    ("zlib-l1-d1", "zlib", 1, 1, False),
    ("zlib-l1-d8", "zlib", 1, 8, False),
    ("zlib-l1-d16", "zlib", 1, 16, False),
    ("zlib-l1-full", "zlib", 1, 0, False),
]


class StorageBenchmarkError(Exception):
    """Structured storage benchmark error with redacted public messages."""

    def __init__(
        self,
        code: str,
        message: str,
        *,
        details: dict[str, Any] | None = None,
        retryable: bool = False,
        suggestions: list[str] | None = None,
    ) -> None:
        safe_message = sanitize_public_text(
            message,
            f"Storage benchmark failed with {code}.",
        )
        super().__init__(safe_message)
        self.code = code
        self.message = safe_message
        self.details = details
        self.retryable = retryable
        self.suggestions = suggestions

    def to_error_dict(self) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "code": self.code,
            "message": self.message,
            "retryable": self.retryable,
        }
        if self.details is not None:
            payload["details"] = self.details
        if self.suggestions is not None:
            payload["suggestions"] = self.suggestions
        return payload


def _assert_no_path_leak(value: Any, prefix: str = "") -> None:
    if isinstance(value, str):
        if contains_local_filesystem_path(value):
            raise StorageBenchmarkError(
                "INTERNAL_ERROR",
                f"Redaction check caught a local filesystem path at '{prefix or '<root>'}'.",
            )
        return
    if isinstance(value, list):
        for idx, item in enumerate(value):
            _assert_no_path_leak(item, f"{prefix}[{idx}]")
        return
    if isinstance(value, dict):
        for k, v in value.items():
            _assert_no_path_leak(v, f"{prefix}.{k}" if prefix else str(k))


def _get_process_rss_mib() -> tuple[float, float]:
    """Return (current_rss_mib, peak_rss_mib) for the current process."""
    if sys.platform == "win32":
        from ctypes import wintypes

        class _PROCESS_MEMORY_COUNTERS(ctypes.Structure):
            _fields_ = [
                ("cb", wintypes.DWORD),
                ("PageFaultCount", wintypes.DWORD),
                ("PeakWorkingSetSize", ctypes.c_size_t),
                ("WorkingSetSize", ctypes.c_size_t),
                ("QuotaPeakPagedPoolUsage", ctypes.c_size_t),
                ("QuotaPagedPoolUsage", ctypes.c_size_t),
                ("QuotaPeakNonPagedPoolUsage", ctypes.c_size_t),
                ("QuotaNonPagedPoolUsage", ctypes.c_size_t),
                ("PagefileUsage", ctypes.c_size_t),
                ("PeakPagefileUsage", ctypes.c_size_t),
            ]

        k32 = ctypes.WinDLL("kernel32", use_last_error=True)
        psapi = ctypes.WinDLL("psapi", use_last_error=True)
        k32.GetCurrentProcess.restype = wintypes.HANDLE
        psapi.GetProcessMemoryInfo.argtypes = [
            wintypes.HANDLE,
            ctypes.POINTER(_PROCESS_MEMORY_COUNTERS),
            wintypes.DWORD,
        ]
        psapi.GetProcessMemoryInfo.restype = wintypes.BOOL
        counters = _PROCESS_MEMORY_COUNTERS()
        counters.cb = ctypes.sizeof(counters)
        if psapi.GetProcessMemoryInfo(k32.GetCurrentProcess(), ctypes.byref(counters), counters.cb):
            return (
                counters.WorkingSetSize / (1024.0 * 1024.0),
                counters.PeakWorkingSetSize / (1024.0 * 1024.0),
            )
        return (0.0, 0.0)

    import resource

    usage = resource.getrusage(resource.RUSAGE_SELF)
    # Linux reports KiB; macOS reports bytes
    divisor = (1024.0 * 1024.0) if sys.platform == "darwin" else 1024.0
    rss_mib = float(usage.ru_maxrss) / divisor
    return (rss_mib, rss_mib)


def _get_cpu_model() -> str:
    if sys.platform == "win32":
        try:
            import winreg

            with winreg.OpenKey(
                winreg.HKEY_LOCAL_MACHINE,
                r"HARDWARE\DESCRIPTION\System\CentralProcessor\0",
            ) as key:
                name, _ = winreg.QueryValueEx(key, "ProcessorNameString")
                cleaned = sanitize_public_text(str(name), "Unknown x86_64 CPU")
                return cleaned
        except OSError:
            pass
    elif pathlib.Path("/proc/cpuinfo").exists():
        try:
            for line in pathlib.Path("/proc/cpuinfo").read_text(encoding="utf-8", errors="ignore").splitlines():
                if line.lower().startswith("model name"):
                    _, val = line.split(":", 1)
                    return sanitize_public_text(val.strip(), "Unknown CPU")
        except OSError:
            pass
    return sanitize_public_text(platform.processor() or platform.machine(), "Unknown CPU")


def _get_total_memory_gib() -> float:
    if sys.platform == "win32":
        from ctypes import wintypes

        class _MEMORYSTATUSEX(ctypes.Structure):
            _fields_ = [
                ("dwLength", wintypes.DWORD),
                ("dwMemoryLoad", wintypes.DWORD),
                ("ullTotalPhys", ctypes.c_uint64),
                ("ullAvailPhys", ctypes.c_uint64),
                ("ullTotalPageFile", ctypes.c_uint64),
                ("ullAvailPageFile", ctypes.c_uint64),
                ("ullTotalVirtual", ctypes.c_uint64),
                ("ullAvailVirtual", ctypes.c_uint64),
                ("ullAvailExtendedVirtual", ctypes.c_uint64),
            ]

        k32 = ctypes.WinDLL("kernel32", use_last_error=True)
        stat = _MEMORYSTATUSEX()
        stat.dwLength = ctypes.sizeof(stat)
        if k32.GlobalMemoryStatusEx(ctypes.byref(stat)):
            return round(stat.ullTotalPhys / float(1024**3), 2)
    elif hasattr(os, "sysconf"):
        try:
            pages = os.sysconf("SC_PHYS_PAGES")
            page_size = os.sysconf("SC_PAGE_SIZE")
            if pages > 0 and page_size > 0:
                return round((pages * page_size) / float(1024**3), 2)
        except (ValueError, OSError):
            pass
    return 16.0


def collect_environment_manifest(*, seed: int, run_count: int) -> dict[str, Any]:
    storage_note = (
        "Local NVMe/SSD storage (Windows FILE_FLAG_NO_BUFFERING uncached read)"
        if sys.platform == "win32"
        else "Local filesystem storage (POSIX fadvise DONTNEED cold read)"
    )
    return {
        "osPlatform": sanitize_public_text(platform.platform(), sys.platform),
        "osRelease": sanitize_public_text(platform.release() or "unknown", "unknown"),
        "cpuModel": _get_cpu_model(),
        "logicalCpuCount": int(os.cpu_count() or 1),
        "totalMemoryGiB": float(_get_total_memory_gib()),
        "storageNote": storage_note,
        "pythonVersion": platform.python_version(),
        "numpyVersion": str(np.__version__),
        "pydicomVersion": str(pydicom.__version__),
        "zstandardVersion": str(zstd.__version__),
        "libzstdVersion": ".".join(str(x) for x in zstd.ZSTD_VERSION),
        "zlibVersion": str(zlib.ZLIB_RUNTIME_VERSION),
        "seed": int(seed),
        "runCount": int(run_count),
        "measurementBoundaryNote": (
            "Local Python Worker CPU and storage microbenchmark covering DICOM decode, "
            "uncached disk read, warm memmap slice copy, and SHA-256-verified D05 mask chunk decode. "
            "Excludes HTTP/IPC transport, browser WebGL upload, and end-to-end UI rendering."
        ),
    }


def _cold_read_file_uncached(path: pathlib.Path, expected_sha256: str) -> dict[str, Any]:
    """Read a binary file bypassing OS page cache where supported and verify SHA-256."""
    file_size = path.stat().st_size
    gc.collect()
    rss_before, _ = _get_process_rss_mib()
    tracemalloc.start()

    if sys.platform == "win32":
        from ctypes import wintypes

        k32 = ctypes.WinDLL("kernel32", use_last_error=True)
        k32.CreateFileW.argtypes = [
            wintypes.LPCWSTR,
            wintypes.DWORD,
            wintypes.DWORD,
            wintypes.LPVOID,
            wintypes.DWORD,
            wintypes.DWORD,
            wintypes.HANDLE,
        ]
        k32.CreateFileW.restype = wintypes.HANDLE
        k32.ReadFile.argtypes = [
            wintypes.HANDLE,
            wintypes.LPVOID,
            wintypes.DWORD,
            ctypes.POINTER(wintypes.DWORD),
            wintypes.LPVOID,
        ]
        k32.ReadFile.restype = wintypes.BOOL
        k32.VirtualAlloc.argtypes = [
            wintypes.LPVOID,
            ctypes.c_size_t,
            wintypes.DWORD,
            wintypes.DWORD,
        ]
        k32.VirtualAlloc.restype = wintypes.LPVOID
        k32.VirtualFree.argtypes = [wintypes.LPVOID, ctypes.c_size_t, wintypes.DWORD]
        k32.VirtualFree.restype = wintypes.BOOL
        k32.CloseHandle.argtypes = [wintypes.HANDLE]
        k32.CloseHandle.restype = wintypes.BOOL

        GENERIC_READ = 0x80000000
        FILE_SHARE_READ = 0x00000001
        OPEN_EXISTING = 3
        FILE_FLAG_NO_BUFFERING = 0x20000000
        FILE_FLAG_SEQUENTIAL_SCAN = 0x08000000
        MEM_COMMIT_RESERVE = 0x3000
        PAGE_READWRITE = 0x04
        MEM_RELEASE = 0x8000
        INVALID_HANDLE_VALUE = ctypes.c_void_p(-1).value

        sector_align = 4096
        aligned_size = ((file_size + sector_align - 1) // sector_align) * sector_align
        chunk_size = 4 * 1024 * 1024
        buf_addr = k32.VirtualAlloc(None, max(aligned_size, sector_align), MEM_COMMIT_RESERVE, PAGE_READWRITE)
        if not buf_addr:
            tracemalloc.stop()
            raise StorageBenchmarkError("INTERNAL_ERROR", "VirtualAlloc failed for uncached cold read.")

        try:
            t0 = time.perf_counter_ns()
            handle = k32.CreateFileW(
                str(path),
                GENERIC_READ,
                FILE_SHARE_READ,
                None,
                OPEN_EXISTING,
                FILE_FLAG_NO_BUFFERING | FILE_FLAG_SEQUENTIAL_SCAN,
                None,
            )
            if handle == INVALID_HANDLE_VALUE:
                err_code = ctypes.get_last_error()
                raise StorageBenchmarkError(
                    "INTERNAL_ERROR",
                    f"CreateFileW(FILE_FLAG_NO_BUFFERING) failed with Win32 error {err_code}.",
                )
            try:
                offset = 0
                read_bytes = wintypes.DWORD(0)
                while offset < file_size:
                    remaining_aligned = aligned_size - offset
                    to_read = min(chunk_size, remaining_aligned)
                    ok = k32.ReadFile(
                        handle,
                        ctypes.c_void_p(buf_addr + offset),
                        to_read,
                        ctypes.byref(read_bytes),
                        None,
                    )
                    if not ok:
                        err_code = ctypes.get_last_error()
                        raise StorageBenchmarkError(
                            "INTERNAL_ERROR",
                            f"ReadFile(FILE_FLAG_NO_BUFFERING) failed with Win32 error {err_code}.",
                        )
                    n = int(read_bytes.value)
                    if n == 0:
                        break
                    offset += n
            finally:
                k32.CloseHandle(handle)
            elapsed_ms = (time.perf_counter_ns() - t0) / 1e6

            # Verify exact SHA-256 over the read bytes (outside disk-read timer)
            raw_view = memoryview((ctypes.c_char * file_size).from_address(buf_addr))
            actual_sha = hashlib.sha256(raw_view).hexdigest()
            rss_after, _ = _get_process_rss_mib()
            _, tm_peak = tracemalloc.get_traced_memory()
            tracemalloc.stop()
            raw_view.release()
        finally:
            k32.VirtualFree(buf_addr, 0, MEM_RELEASE)

        method = "win32-file-flag-no-buffering"
        boundary_note = (
            "Reads directly from local storage via Win32 CreateFileW(FILE_FLAG_NO_BUFFERING | "
            "FILE_FLAG_SEQUENTIAL_SCAN) into a 4 KiB-aligned VirtualAlloc buffer, bypassing the "
            "Windows OS page/standby cache. Hardware NVMe controller DRAM cache cannot be flushed from userspace."
        )
    else:
        buf = bytearray(file_size)
        fd = os.open(str(path), os.O_RDONLY)
        try:
            if hasattr(os, "posix_fadvise") and hasattr(os, "POSIX_FADV_DONTNEED"):
                try:
                    os.posix_fadvise(fd, 0, 0, os.POSIX_FADV_DONTNEED)
                except OSError:
                    pass
            t0 = time.perf_counter_ns()
            with os.fdopen(fd, "rb", buffering=0) as fh:
                fd = -1
                view = memoryview(buf)
                offset = 0
                while offset < file_size:
                    n = fh.readinto(view[offset : min(offset + (4 * 1024 * 1024), file_size)])
                    if not n:
                        break
                    offset += n
            elapsed_ms = (time.perf_counter_ns() - t0) / 1e6
        finally:
            if fd >= 0:
                os.close(fd)
        actual_sha = hashlib.sha256(buf).hexdigest()
        rss_after, _ = _get_process_rss_mib()
        _, tm_peak = tracemalloc.get_traced_memory()
        tracemalloc.stop()
        del buf
        method = "posix-fadvise-dontneed-read"
        boundary_note = (
            "Requests OS page-cache eviction via POSIX_FADV_DONTNEED followed by unbuffered sequential "
            "readinto(). Kernel eviction is advisory and may retain pages under shared host caching."
        )

    if actual_sha != expected_sha256:
        raise StorageBenchmarkError(
            "CORRUPT_ASSET",
            "Cold disk read SHA-256 verification did not match expected CT binary digest.",
        )

    throughput_mib_s = (file_size / float(1024 * 1024)) / max(elapsed_ms / 1000.0, 1e-9)
    return {
        "method": method,
        "pageCacheBoundaryNote": boundary_note,
        "elapsedMs": round(elapsed_ms, 4),
        "throughputMiBPerSec": round(throughput_mib_s, 2),
        "verifiedSha256Match": True,
        "peakRssDeltaMiB": round(max(0.0, rss_after - rss_before), 3),
        "tracemallocPeakMiB": round(tm_peak / float(1024 * 1024), 4),
    }


def _generate_deterministic_trace(
    *,
    seed: int,
    dimensions_xyz: tuple[int, int, int],
    segment_bboxes: dict[int, tuple[int, int, int, int, int, int] | None],
    ct_reads_per_plane: int,
    mask_reads_per_object: int,
) -> dict[str, Any]:
    nx, ny, nz = dimensions_xyz
    rng = np.random.default_rng(seed)
    ct_slices = {
        "axial": [int(v) for v in rng.integers(0, nz, size=ct_reads_per_plane)],
        "coronal": [int(v) for v in rng.integers(0, ny, size=ct_reads_per_plane)],
        "sagittal": [int(v) for v in rng.integers(0, nx, size=ct_reads_per_plane)],
    }
    mask_slices: dict[str, list[int]] = {}
    for seg_num in sorted(segment_bboxes.keys()):
        bbox = segment_bboxes[seg_num]
        if bbox is None:
            mask_slices[str(seg_num)] = []
        else:
            z0, z1 = bbox[4], bbox[5]
            mask_slices[str(seg_num)] = [
                int(v) for v in rng.integers(z0, z1, size=mask_reads_per_object)
            ]

    trace_core = {
        "traceVersion": 1,
        "seed": int(seed),
        "ctDimensionsXYZ": [int(nx), int(ny), int(nz)],
        "ctReadsPerPlane": int(ct_reads_per_plane),
        "maskReadsPerObject": int(mask_reads_per_object),
        "ctSlices": ct_slices,
        "maskSlicesBySegment": mask_slices,
    }
    canonical = json.dumps(trace_core, separators=(",", ":"), sort_keys=True).encode("utf-8")
    trace_core["traceSha256"] = hashlib.sha256(canonical).hexdigest()
    return trace_core


def _build_synthetic_grid(nx: int, ny: int, nz: int) -> dict[str, Any]:
    return {
        "schemaVersion": SCHEMA_VERSION,
        "spatial": {
            "kind": "patient",
            "frameId": "synthetic-storage-bench-frame",
            "coordinateSystem": "LPS",
            "unit": "mm",
        },
        "dimensionsXYZ": [int(nx), int(ny), int(nz)],
        "voxelToWorld": [
            0.75, 0.0, 0.0, -100.0,
            0.0, 0.75, 0.0, -100.0,
            0.0, 0.0, 1.5, -200.0,
            0.0, 0.0, 0.0, 1.0,
        ],
        "voxelConvention": "zero-based-voxel-center",
        "storageOrder": "x-fastest",
        "dtype": "int16",
    }


def _create_synthetic_dataset(
    work_dir: pathlib.Path,
    *,
    seed: int,
) -> tuple[pathlib.Path, dict[str, Any], list[dict[str, Any]]]:
    """Create a deterministic offline synthetic CT + 3 overlapping masks dataset."""
    nx, ny, nz = 64, 64, 32
    rng = np.random.default_rng(seed)
    ct_arr = rng.integers(-1024, 3072, size=(nz, ny, nx), dtype=np.int16).astype("<i2", copy=False)
    ct_bin_path = work_dir / "synthetic_ct.int16.bin"
    raw_bytes = ct_arr.tobytes(order="C")
    ct_bin_path.write_bytes(raw_bytes)
    ct_sha = hashlib.sha256(raw_bytes).hexdigest()

    grid = _build_synthetic_grid(nx, ny, nz)

    # 3 overlapping synthetic objects including non-multiple-of-8 widths and tail chunks
    zz, yy, xx = np.ogrid[:nz, :ny, :nx]
    liver_mask = (
        ((xx - 30) ** 2) / (19.0**2) + ((yy - 32) ** 2) / (17.0**2) + ((zz - 16) ** 2) / (11.0**2)
        <= 1.0
    ).astype(np.uint8)
    remnant_mask = np.zeros((nz, ny, nx), dtype=np.uint8)
    remnant_mask[5:26, 15:48, 12:39] = liver_mask[5:26, 15:48, 12:39]
    tumor_mask = np.zeros((nz, ny, nx), dtype=np.uint8)
    tumor_mask[10:21, 24:37, 25:38] = 1  # lx=13 (non-mult-8), lz=11 (tail chunk=3)

    segments: list[dict[str, Any]] = []
    for seg_num, label, mask in [
        (1, "Synthetic_Liver", liver_mask),
        (2, "Synthetic_Remnant", remnant_mask),
        (3, "Synthetic_Tumor", tumor_mask),
    ]:
        segments.append(
            {
                "segmentNumber": seg_num,
                "segmentLabel": label,
                "mask": mask,
                "referenceLogicalSha256": compute_canonical_logical_mask_sha256(mask),
            }
        )

    ct_meta = {
        "caseId": "synthetic-offline-64x64x32",
        "grid": grid,
        "shapeZYX": [nz, ny, nx],
        "dimensionsXYZ": [nx, ny, nz],
        "dtype": "int16",
        "volumeByteLength": len(raw_bytes),
        "rawBinarySha256": ct_sha,
    }
    return ct_bin_path, ct_meta, segments


def _load_real_decoded_dataset(
    decoded_dir: pathlib.Path,
) -> tuple[pathlib.Path, dict[str, Any], list[dict[str, Any]]]:
    ct_manifest_path = decoded_dir / "ct-manifest.json"
    seg_manifest_path = decoded_dir / "seg-manifest.json"
    if not ct_manifest_path.exists() or not seg_manifest_path.exists():
        raise StorageBenchmarkError(
            "INVALID_ARGUMENT",
            "Decoded directory must contain ct-manifest.json and seg-manifest.json.",
        )

    ct_manifest = json.loads(ct_manifest_path.read_text(encoding="utf-8"))
    seg_manifest = json.loads(seg_manifest_path.read_text(encoding="utf-8"))

    ct_bin_path = decoded_dir / str(ct_manifest["relativeBinaryPath"])
    if not ct_bin_path.exists():
        raise StorageBenchmarkError("RESOURCE_NOT_FOUND", "CT binary file is missing in decoded directory.")

    shape_zyx = [int(v) for v in ct_manifest["arrayDescriptor"]["shapeZYX"]]
    dims_xyz = [int(v) for v in ct_manifest["grid"]["dimensionsXYZ"]]

    ct_meta = {
        "caseId": sanitize_public_text(str(ct_manifest.get("patientId") or "CRLM-CT-1005"), "CRLM-CT-1005"),
        "grid": ct_manifest["grid"],
        "shapeZYX": shape_zyx,
        "dimensionsXYZ": dims_xyz,
        "dtype": str(ct_manifest["arrayDescriptor"]["dtype"]),
        "volumeByteLength": int(ct_manifest["arrayDescriptor"]["byteLength"]),
        "rawBinarySha256": str(ct_manifest["rawBinarySha256"]),
    }

    segments: list[dict[str, Any]] = []
    for seg_entry in seg_manifest["segments"]:
        rel_mask = str(seg_entry["relativeMaskPath"])
        mask_path = decoded_dir / rel_mask
        if not mask_path.exists():
            raise StorageBenchmarkError(
                "RESOURCE_NOT_FOUND",
                f"Mask binary for segment {seg_entry['segmentNumber']} is missing.",
            )
        mask_arr = np.fromfile(mask_path, dtype=np.uint8).reshape(tuple(shape_zyx))
        segments.append(
            {
                "segmentNumber": int(seg_entry["segmentNumber"]),
                "segmentLabel": sanitize_public_text(str(seg_entry["segmentLabel"]), f"Segment_{seg_entry['segmentNumber']}"),
                "mask": mask_arr,
                "referenceLogicalSha256": str(seg_entry["logicalMaskSha256"]),
            }
        )

    return ct_bin_path, ct_meta, segments


def _benchmark_ct_single_run(
    *,
    ct_bin_path: pathlib.Path,
    ct_meta: dict[str, Any],
    ct_dir: pathlib.Path | None,
    trace_ct_slices: dict[str, list[int]],
) -> dict[str, Any]:
    nz, ny, nx = [int(v) for v in ct_meta["shapeZYX"]]
    expected_sha = ct_meta["rawBinarySha256"]
    rss_before_all, _ = _get_process_rss_mib()
    max_tm_peak_mib = 0.0

    # 1. Raw DICOM CT decode (optional; real-crlm mode when --ct-dir is supplied)
    dicom_decode_run: dict[str, Any] | None = None
    if ct_dir is not None:
        gc.collect()
        rss_b, _ = _get_process_rss_mib()
        tracemalloc.start()
        t0 = time.perf_counter_ns()
        ct_raw, ct_summary, *_rest = _read_ct_series(
            ct_dir,
            max_allocation_bytes=DEFAULT_MAX_ALLOCATION_BYTES,
        )
        elapsed_ms = (time.perf_counter_ns() - t0) / 1e6
        rss_a, _ = _get_process_rss_mib()
        _, tm_peak = tracemalloc.get_traced_memory()
        tracemalloc.stop()
        actual_sha = hashlib.sha256(ct_raw.tobytes(order="C")).hexdigest()
        del ct_raw
        gc.collect()
        if actual_sha != expected_sha:
            raise StorageBenchmarkError(
                "CORRUPT_ASSET",
                "Raw DICOM CT decode SHA-256 did not match decoded ct.int16.bin digest.",
            )
        tm_mib = tm_peak / float(1024 * 1024)
        max_tm_peak_mib = max(max_tm_peak_mib, tm_mib)
        dicom_decode_run = {
            "sliceCount": int(ct_summary["sliceCount"]),
            "elapsedMs": round(elapsed_ms, 4),
            "peakRssDeltaMiB": round(max(0.0, rss_a - rss_b), 3),
            "tracemallocPeakMiB": round(tm_mib, 4),
            "verifiedSha256Match": True,
        }

    # 2. Uncached cold disk read
    cold_run = _cold_read_file_uncached(ct_bin_path, expected_sha)
    max_tm_peak_mib = max(max_tm_peak_mib, cold_run["tracemallocPeakMiB"])

    # 3. Warm read-only np.memmap full sequential read into contiguous buffer
    gc.collect()
    rss_b, _ = _get_process_rss_mib()
    tracemalloc.start()
    mapped = np.memmap(ct_bin_path, dtype="<i2", mode="r", shape=(nz, ny, nx))
    # Warm OS page cache before timing warm read and warm plane copies
    _ = int(mapped.sum(dtype=np.int64))
    t0 = time.perf_counter_ns()
    warm_copy = np.array(mapped, copy=True, order="C", subok=False)
    warm_scan_ms = (time.perf_counter_ns() - t0) / 1e6
    rss_a, _ = _get_process_rss_mib()
    _, tm_peak = tracemalloc.get_traced_memory()
    tracemalloc.stop()
    # Verify exact SHA-256 outside the I/O timer (matching coldRead measurement boundary)
    warm_sha = hashlib.sha256(memoryview(warm_copy)).hexdigest()
    del warm_copy
    if warm_sha != expected_sha:
        raise StorageBenchmarkError(
            "CORRUPT_ASSET",
            "Warm memmap scan SHA-256 did not match expected CT binary digest.",
        )
    warm_tm_mib = tm_peak / float(1024 * 1024)
    max_tm_peak_mib = max(max_tm_peak_mib, warm_tm_mib)
    warm_throughput = (ct_meta["volumeByteLength"] / float(1024 * 1024)) / max(warm_scan_ms / 1000.0, 1e-9)

    warm_run = {
        "fullScanMs": round(warm_scan_ms, 4),
        "throughputMiBPerSec": round(warm_throughput, 2),
        "verifiedSha256Match": True,
        "peakRssDeltaMiB": round(max(0.0, rss_a - rss_b), 3),
        "tracemallocPeakMiB": round(warm_tm_mib, 4),
    }

    # 4. Axial / Coronal / Sagittal slice extraction + contiguous buffer copy
    plane_results: list[dict[str, Any]] = []
    for axis, plane_name in enumerate(("axial", "coronal", "sagittal")):
        views = np.moveaxis(mapped, axis, 0)
        indices = trace_ct_slices[plane_name]
        # Precompute reference per-slice digests outside timed loop
        unique_indices = set(indices)
        ref_digests: dict[int, bytes] = {
            idx: hashlib.blake2b(
                np.ascontiguousarray(views[idx]).tobytes(order="C"),
                digest_size=8,
            ).digest()
            for idx in unique_indices
        }

        sample_shape = [int(views.shape[1]), int(views.shape[2])]
        slice_bytes = int(views[0].nbytes)
        times_ns: list[int] = []
        verified_count = 0

        for idx in indices:
            t0 = time.perf_counter_ns()
            frame = np.array(views[idx], copy=True, order="C", subok=False)
            dt_ns = time.perf_counter_ns() - t0
            times_ns.append(dt_ns)

            # Verify exact values on EVERY read outside the timer
            actual_digest = hashlib.blake2b(frame.tobytes(order="C"), digest_size=8).digest()
            if actual_digest != ref_digests[idx] or not frame.flags["C_CONTIGUOUS"]:
                raise StorageBenchmarkError(
                    "CORRUPT_ASSET",
                    f"CT {plane_name} slice checksum verification failed at index {idx}.",
                )
            verified_count += 1

        times_ms = np.array(times_ns, dtype=np.float64) / 1e6
        p50_ms, p95_ms = np.percentile(times_ms, [50, 95])
        plane_results.append(
            {
                "plane": plane_name,
                "sliceShape": sample_shape,
                "sliceByteLength": slice_bytes,
                "sampleCount": len(indices),
                "checksumVerifiedCount": verified_count,
                "p50Ms": round(float(p50_ms), 4),
                "p95Ms": round(float(p95_ms), 4),
                "minMs": round(float(np.min(times_ms)), 4),
                "maxMs": round(float(np.max(times_ms)), 4),
            }
        )

    del mapped
    _, rss_peak_all = _get_process_rss_mib()

    return {
        "rawDicomDecode": dicom_decode_run,
        "coldRead": cold_run,
        "warmMemmapRead": warm_run,
        "planeSliceCopy": plane_results,
        "peakMemory": {
            "processRssBeforeMiB": round(rss_before_all, 3),
            "processRssPeakMiB": round(rss_peak_all, 3),
            "tracemallocPeakMiB": round(max_tm_peak_mib, 4),
        },
    }


def _benchmark_masks_single_run(
    *,
    grid: dict[str, Any],
    segments: list[dict[str, Any]],
    trace_mask_slices: dict[str, list[int]],
) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    uint8_full_bytes = 0
    full_grid_packed_bytes = 0
    bbox_packed_bytes = 0
    total_voxels = 0

    for seg in segments:
        mask = seg["mask"]
        uint8_full_bytes += int(mask.nbytes)
        full_grid_packed_bytes += int(np.packbits(mask, axis=2, bitorder="little").nbytes)
        total_voxels += int(np.count_nonzero(mask))
        # Compute bbox bit-packed baseline size
        z_occ = np.flatnonzero(mask.any(axis=(1, 2)))
        if z_occ.size > 0:
            z0, z1 = int(z_occ[0]), int(z_occ[-1]) + 1
            y_occ = np.flatnonzero(mask[z0:z1].any(axis=(0, 2)))
            y0, y1 = int(y_occ[0]), int(y_occ[-1]) + 1
            x_occ = np.flatnonzero(mask[z0:z1, y0:y1].any(axis=(0, 1)))
            x0, x1 = int(x_occ[0]), int(x_occ[-1]) + 1
            lx, ly, lz = x1 - x0, y1 - y0, z1 - z0
            bbox_packed_bytes += lz * ly * ((lx + 7) // 8)

    baseline = {
        "objectCount": len(segments),
        "totalVoxelCount": total_voxels,
        "uint8FullVolumeBytes": uint8_full_bytes,
        "fullGridBitPackedBytes": full_grid_packed_bytes,
        "bboxBitPackedBytes": bbox_packed_bytes,
    }

    layout_runs: list[dict[str, Any]] = []
    for layout_id, codec, level, chunk_depth_z, is_default in LAYOUT_SPECS:
        total_payload = 0
        total_index = 0
        total_chunks = 0
        total_encode_ms = 0.0
        layout_peak_decompress_kib = 0.0
        layout_read_times_ns: list[int] = []
        all_xor_zero = True
        all_sha_match = True
        per_object: list[dict[str, Any]] = []

        for seg in segments:
            seg_num = seg["segmentNumber"]
            seg_label = seg["segmentLabel"]
            mask = seg["mask"]
            ref_logical_sha = seg["referenceLogicalSha256"]

            t0 = time.perf_counter_ns()
            manifest, payload = encode_mask_checkpoint(
                mask,
                reference_grid=grid,
                segment_number=seg_num,
                segment_label=seg_label,
                codec=codec,
                compression_level=level,
                chunk_depth_z=chunk_depth_z,
            )
            encode_ms = (time.perf_counter_ns() - t0) / 1e6
            total_encode_ms += encode_ms

            sha_match = manifest["logicalMaskSha256"] == ref_logical_sha
            if not sha_match:
                all_sha_match = False

            reader = MaskCheckpointReader(manifest, payload)
            decoded_full = reader.decode_full_mask()
            xor_count = int(np.count_nonzero(decoded_full ^ mask))
            if xor_count != 0:
                all_xor_zero = False
            del decoded_full

            # Measure peak decompression memory (tracemalloc) outside latency timer
            slice_indices = trace_mask_slices.get(str(seg_num), [])
            peak_kib = 0.0
            if slice_indices:
                probe_indices = slice_indices[: min(8, len(slice_indices))]
                gc.collect()
                tracemalloc.start()
                for gz in probe_indices:
                    probe_plane = reader.read_global_slice(gz)
                    del probe_plane
                _, tm_peak = tracemalloc.get_traced_memory()
                tracemalloc.stop()
                peak_kib = tm_peak / 1024.0
            layout_peak_decompress_kib = max(layout_peak_decompress_kib, peak_kib)

            # Time random slice reads with exact bit-level verification on every read
            obj_times_ns: list[int] = []
            for gz in slice_indices:
                t0 = time.perf_counter_ns()
                plane = reader.read_global_slice(gz)
                dt_ns = time.perf_counter_ns() - t0
                obj_times_ns.append(dt_ns)
                layout_read_times_ns.append(dt_ns)
                if not np.array_equal(plane, mask[gz]):
                    raise StorageBenchmarkError(
                        "CORRUPT_ASSET",
                        f"Bit-level slice parity mismatch on segment {seg_num} slice {gz} ({layout_id}).",
                    )

            if obj_times_ns:
                obj_us = np.array(obj_times_ns, dtype=np.float64) / 1e3
                obj_p50, obj_p95 = np.percentile(obj_us, [50, 95])
            else:
                obj_p50 = obj_p95 = 0.0

            lx, _ly, lz = manifest["localDimsXYZ"]
            has_tail = bool(
                (not manifest["empty"])
                and chunk_depth_z > 0
                and (lz % chunk_depth_z != 0)
            )
            non_mult_8 = bool((not manifest["empty"]) and (lx % 8 != 0))

            total_payload += int(manifest["payloadByteLength"])
            total_index += int(manifest["indexByteLength"])
            total_chunks += len(manifest["chunks"])

            per_object.append(
                {
                    "segmentNumber": seg_num,
                    "segmentLabel": seg_label,
                    "voxelCount": int(manifest["voxelCount"]),
                    "bboxXYZ": manifest["bboxXYZ"],
                    "localDimsXYZ": manifest["localDimsXYZ"],
                    "rowStrideBytes": int(manifest["rowStrideBytes"]),
                    "chunkCount": len(manifest["chunks"]),
                    "hasTailChunk": has_tail,
                    "nonMultipleOf8Width": non_mult_8,
                    "payloadByteLength": int(manifest["payloadByteLength"]),
                    "indexByteLength": int(manifest["indexByteLength"]),
                    "encodeMs": round(encode_ms, 4),
                    "peakDecompressKiB": round(peak_kib, 2),
                    "randomSliceP50Us": round(float(obj_p50), 2),
                    "randomSliceP95Us": round(float(obj_p95), 2),
                    "bitExactXorCount": xor_count,
                    "logicalMaskSha256": manifest["logicalMaskSha256"],
                    "matchesReferenceLogicalSha256": sha_match,
                }
            )

        if layout_read_times_ns:
            all_us = np.array(layout_read_times_ns, dtype=np.float64) / 1e3
            lay_p50, lay_p95 = np.percentile(all_us, [50, 95])
        else:
            lay_p50 = lay_p95 = 0.0

        layout_runs.append(
            {
                "layoutId": layout_id,
                "codec": codec,
                "compressionLevel": level,
                "chunkDepthZ": chunk_depth_z,
                "isDefault": is_default,
                "totalPayloadBytes": total_payload,
                "totalIndexBytes": total_index,
                "totalChunkCount": total_chunks,
                "encodeMs": round(total_encode_ms, 4),
                "peakDecompressKiB": round(layout_peak_decompress_kib, 2),
                "p50Us": round(float(lay_p50), 2),
                "p95Us": round(float(lay_p95), 2),
                "totalReads": len(layout_read_times_ns),
                "allBitExactXorZero": all_xor_zero,
                "allLogicalSha256Match": all_sha_match,
                "perObject": per_object,
            }
        )

    return baseline, layout_runs


def run_edge_and_corruption_suite(*, seed: int = DEFAULT_BENCHMARK_SEED) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Run comprehensive edge-case, high-noise, and corruption rejection verification."""
    rng = np.random.default_rng(seed)
    edge_specs: list[tuple[str, str, tuple[int, int, int], np.ndarray]] = []

    # 1. Empty object (0 voxels)
    edge_specs.append(
        (
            "empty_object",
            "All-zero empty mask (metadata-only checkpoint, 0 chunks, 0 payload bytes)",
            (19, 13, 11),
            np.zeros((11, 13, 19), dtype=np.uint8),
        )
    )

    # 2. Non-zero bbox offset + width not divisible by 8 (lx=13) + tail chunk (lz=11 -> 8+3)
    m_off13 = np.zeros((17, 19, 25), dtype=np.uint8)
    m_off13[4:15, 3:14, 5:18] = rng.integers(0, 2, size=(11, 11, 13), dtype=np.uint8)
    # Guarantee bbox hits exact corners [5..17], [3..13], [4..14]
    m_off13[4, 3, 5] = 1
    m_off13[14, 13, 17] = 1
    edge_specs.append(
        (
            "bbox_offset_width13_tail3",
            "Non-zero bbox offset [5,18)x[3,14)x[4,15), width lx=13 (non-mult-8), depth lz=11 (tail chunk=3)",
            (25, 19, 17),
            m_off13,
        )
    )

    # 3. Width 7 (single byte per row with 1 zero-padded trailing bit) + tail chunk of 1 slice (lz=9)
    m_w7 = np.zeros((12, 11, 15), dtype=np.uint8)
    m_w7[2:11, 2:9, 3:10] = 1
    edge_specs.append(
        (
            "width7_tail1",
            "Sub-byte row width lx=7 (trailing zero pad bit) with depth lz=9 (tail chunk=1)",
            (15, 11, 12),
            m_w7,
        )
    )

    # 4. Width 1, single voxel, lz=1
    m_w1 = np.zeros((9, 9, 9), dtype=np.uint8)
    m_w1[6, 4, 7] = 1
    edge_specs.append(
        (
            "width1_single_voxel",
            "Minimal 1x1x1 single-voxel object at offset [7,4,6] (width lx=1, depth lz=1)",
            (9, 9, 9),
            m_w1,
        )
    )

    # 5. Slice-edge pixels on non-multiple-of-8 grid (x=0, nx-1, y=0, ny-1, z=0, nz-1)
    m_edges = np.zeros((17, 29, 37), dtype=np.uint8)
    for cz in (0, 16):
        for cy in (0, 28):
            for cx in (0, 36):
                m_edges[cz, cy, cx] = 1
    m_edges[8, 0, :] = 1
    m_edges[8, :, 36] = 1
    edge_specs.append(
        (
            "slice_edge_pixels",
            "Active voxels on all 8 grid corners and outer slice edges of 37x29x17 grid",
            (37, 29, 17),
            m_edges,
        )
    )

    # 6. Overlapping objects on the same grid (union/intersection check)
    m_ov_a = np.zeros((16, 23, 27), dtype=np.uint8)
    m_ov_b = np.zeros((16, 23, 27), dtype=np.uint8)
    m_ov_a[2:13, 3:18, 4:21] = 1
    m_ov_b[6:15, 8:20, 10:25] = 1
    edge_specs.append(
        (
            "overlapping_pair_a",
            "First overlapping object (lx=17, lz=11) sharing 630+ voxels with overlapping_pair_b",
            (27, 23, 16),
            m_ov_a,
        )
    )
    edge_specs.append(
        (
            "overlapping_pair_b",
            "Second overlapping object (lx=15, lz=9) verifying independent roundtrip overlap preservation",
            (27, 23, 16),
            m_ov_b,
        )
    )

    # 7. High-noise 50% Bernoulli incompressible mask (128x128x32)
    m_noise = rng.integers(0, 2, size=(32, 128, 128), dtype=np.uint8)
    edge_specs.append(
        (
            "high_noise_bernoulli_50pct",
            "High-entropy 50% Bernoulli speckled binary noise mask (128x128x32, incompressible worst case)",
            (128, 128, 32),
            m_noise,
        )
    )

    # 8. High-frequency 3D checkerboard (128x128x32)
    zz, yy, xx = np.indices((32, 128, 128))
    m_checker = ((zz + yy + xx) & 1).astype(np.uint8)
    edge_specs.append(
        (
            "high_noise_checkerboard_3d",
            "High-frequency 3D alternating 1-voxel checkerboard mask (128x128x32)",
            (128, 128, 32),
            m_checker,
        )
    )

    depths_to_test = [1, 8, 16, 0]
    depth_labels = ["zstd-l1-d1", "zstd-l1-d8", "zstd-l1-d16", "zstd-l1-full"]
    edge_results: list[dict[str, Any]] = []
    decoded_overlap: dict[str, np.ndarray] = {}

    for case_id, desc, dims_xyz, mask in edge_specs:
        nx, ny, nz = dims_xyz
        grid = _build_synthetic_grid(nx, ny, nz)
        ref_logical_sha = compute_canonical_logical_mask_sha256(mask)
        all_xor_zero = True
        digests_seen: set[str] = set()
        default_manifest: dict[str, Any] | None = None
        default_payload: bytes = b""
        default_peak_kib = 0.0
        default_p50_us = 0.0
        default_p95_us = 0.0

        for depth in depths_to_test:
            manifest, payload = encode_mask_checkpoint(
                mask,
                reference_grid=grid,
                segment_number=1,
                segment_label=case_id,
                codec=DEFAULT_MASK_CODEC,
                compression_level=DEFAULT_MASK_COMPRESSION_LEVEL,
                chunk_depth_z=depth,
            )
            digests_seen.add(manifest["logicalMaskSha256"])
            reader = MaskCheckpointReader(manifest, payload)
            decoded = reader.decode_full_mask()
            if int(np.count_nonzero(decoded ^ mask)) != 0:
                all_xor_zero = False

            # Check every global slice (including out-of-bbox zero-filled slices!)
            for gz in range(nz):
                sl = reader.read_global_slice(gz)
                if not np.array_equal(sl, mask[gz]):
                    all_xor_zero = False

            if depth == DEFAULT_MASK_CHUNK_DEPTH_Z:
                default_manifest = manifest
                default_payload = payload
                if case_id in ("overlapping_pair_a", "overlapping_pair_b"):
                    decoded_overlap[case_id] = decoded

                # Measure peak decompress & random slice latency on default 8-slice layout
                if not manifest["empty"]:
                    z0, z1 = manifest["bboxXYZ"][4], manifest["bboxXYZ"][5]
                    sample_zs = [int(v) for v in rng.integers(z0, z1, size=64)]
                    gc.collect()
                    tracemalloc.start()
                    for gz in sample_zs[: min(8, len(sample_zs))]:
                        probe_plane = reader.read_global_slice(gz)
                        del probe_plane
                    _, tm_peak = tracemalloc.get_traced_memory()
                    tracemalloc.stop()
                    default_peak_kib = tm_peak / 1024.0

                    t_ns: list[int] = []
                    for gz in sample_zs:
                        t0 = time.perf_counter_ns()
                        sl = reader.read_global_slice(gz)
                        t_ns.append(time.perf_counter_ns() - t0)
                        if not np.array_equal(sl, mask[gz]):
                            all_xor_zero = False
                    arr_us = np.array(t_ns, dtype=np.float64) / 1e3
                    p50_v, p95_v = np.percentile(arr_us, [50, 95])
                    default_p50_us = float(p50_v)
                    default_p95_us = float(p95_v)

        assert default_manifest is not None
        lx, ly, lz = default_manifest["localDimsXYZ"]
        bbox_packed = lz * ly * default_manifest["rowStrideBytes"]
        identical_sha = (len(digests_seen) == 1) and (ref_logical_sha in digests_seen)
        has_tail = bool((not default_manifest["empty"]) and (lz % DEFAULT_MASK_CHUNK_DEPTH_Z != 0))
        non_mult8 = bool((not default_manifest["empty"]) and (lx % 8 != 0))

        edge_results.append(
            {
                "caseId": case_id,
                "description": desc,
                "dimensionsXYZ": [nx, ny, nz],
                "voxelCount": int(default_manifest["voxelCount"]),
                "bboxXYZ": default_manifest["bboxXYZ"],
                "nonMultipleOf8Width": non_mult8,
                "hasTailChunk": has_tail,
                "layoutsTested": depth_labels,
                "allBitExactXorZero": all_xor_zero,
                "allLogicalSha256IdenticalAcrossLayouts": identical_sha,
                "bboxBitPackedBytes": int(bbox_packed),
                "defaultLayoutPayloadBytes": int(len(default_payload)),
                "defaultLayoutIndexBytes": int(default_manifest["indexByteLength"]),
                "defaultLayoutPeakDecompressKiB": round(default_peak_kib, 2),
                "defaultLayoutRandomSliceP50Us": round(default_p50_us, 2),
                "defaultLayoutRandomSliceP95Us": round(default_p95_us, 2),
                "passed": bool(all_xor_zero and identical_sha),
            }
        )

    # Verify overlapping pair exact intersection preserved
    if "overlapping_pair_a" in decoded_overlap and "overlapping_pair_b" in decoded_overlap:
        expected_inter = int(np.count_nonzero(m_ov_a & m_ov_b))
        actual_inter = int(np.count_nonzero(decoded_overlap["overlapping_pair_a"] & decoded_overlap["overlapping_pair_b"]))
        if expected_inter != actual_inter or expected_inter == 0:
            raise StorageBenchmarkError("INTERNAL_ERROR", "Overlapping pair intersection check failed.")

    # Corruption & rejection cases
    base_grid = _build_synthetic_grid(25, 19, 17)
    base_manifest, base_payload = encode_mask_checkpoint(
        m_off13,
        reference_grid=base_grid,
        segment_number=1,
        segment_label="CorruptTarget",
        codec="zstd",
        compression_level=1,
        chunk_depth_z=8,
    )

    def _run_rejection(case_id: str, desc: str, expected_code: str, fn: Any) -> dict[str, Any]:
        actual_code = "NONE"
        rejected = False
        msg_redacted = True
        try:
            fn()
        except MaskCodecError as exc:
            rejected = True
            actual_code = exc.code
            msg_redacted = not contains_local_filesystem_path(exc.message)
        return {
            "caseId": case_id,
            "description": desc,
            "expectedErrorCode": expected_code,
            "actualErrorCode": actual_code,
            "rejected": rejected,
            "messageRedacted": msg_redacted,
            "passed": bool(rejected and actual_code == expected_code and msg_redacted),
        }

    # 1-bit flip in compressed payload
    flipped = bytearray(base_payload)
    flipped[len(flipped) // 2] ^= 0x01
    # Truncated payload
    truncated = base_payload[:-10] if len(base_payload) > 10 else base_payload[:-1]
    # Missing chunk entry (drop tail chunk)
    missing_chunk_manifest = json.loads(json.dumps(base_manifest))
    missing_chunk_manifest["chunks"] = missing_chunk_manifest["chunks"][:-1]
    # Unsupported encodingVersion
    bad_enc_manifest = json.loads(json.dumps(base_manifest))
    bad_enc_manifest["encodingVersion"] = 2
    # Unsupported schemaVersion
    bad_schema_manifest = json.loads(json.dumps(base_manifest))
    bad_schema_manifest["schemaVersion"] = 2
    # Unsupported codec
    bad_codec_manifest = json.loads(json.dumps(base_manifest))
    bad_codec_manifest["codec"] = "lz4"

    corruption_results = [
        _run_rejection(
            "corrupt_1bit_flip",
            "1-bit flip in compressed Zstd chunk payload",
            "CORRUPT_ASSET",
            lambda: decode_full_mask(base_manifest, bytes(flipped)),
        ),
        _run_rejection(
            "truncated_payload",
            "Truncated compressed payload missing trailing bytes",
            "CORRUPT_ASSET",
            lambda: decode_full_mask(base_manifest, truncated),
        ),
        _run_rejection(
            "missing_chunk_entry",
            "Manifest missing tail chunk index entry",
            "CORRUPT_ASSET",
            lambda: decode_full_mask(missing_chunk_manifest, base_payload),
        ),
        _run_rejection(
            "out_of_range_slice_high",
            "Random slice request with global_z == nz (out of bounds)",
            "INVALID_ARGUMENT",
            lambda: read_global_slice(base_manifest, base_payload, 17),
        ),
        _run_rejection(
            "out_of_range_slice_negative",
            "Random slice request with global_z == -1 (negative index)",
            "INVALID_ARGUMENT",
            lambda: read_global_slice(base_manifest, base_payload, -1),
        ),
        _run_rejection(
            "unsupported_encoding_version",
            "Manifest declaring unknown encodingVersion: 2",
            "UNSUPPORTED_FORMAT",
            lambda: decode_full_mask(bad_enc_manifest, base_payload),
        ),
        _run_rejection(
            "unsupported_schema_version",
            "Manifest declaring breaking schemaVersion: 2",
            "UNSUPPORTED_SCHEMA_VERSION",
            lambda: decode_full_mask(bad_schema_manifest, base_payload),
        ),
        _run_rejection(
            "unsupported_codec",
            "Manifest declaring unsupported codec 'lz4'",
            "UNSUPPORTED_FORMAT",
            lambda: decode_full_mask(bad_codec_manifest, base_payload),
        ),
    ]

    return edge_results, corruption_results


def _execute_single_worker_run(
    *,
    mode: str,
    decoded_dir: pathlib.Path | None,
    ct_dir: pathlib.Path | None,
    trace: dict[str, Any],
    seed: int,
) -> dict[str, Any]:
    with tempfile.TemporaryDirectory(prefix="ms06-single-") as tmp_str:
        tmp_dir = pathlib.Path(tmp_str)
        if mode == "real-crlm":
            assert decoded_dir is not None
            ct_bin_path, ct_meta, segments = _load_real_decoded_dataset(decoded_dir)
        else:
            ct_bin_path, ct_meta, segments = _create_synthetic_dataset(tmp_dir, seed=seed)

        ct_run = _benchmark_ct_single_run(
            ct_bin_path=ct_bin_path,
            ct_meta=ct_meta,
            ct_dir=ct_dir,
            trace_ct_slices=trace["ctSlices"],
        )
        baseline, mask_layout_runs = _benchmark_masks_single_run(
            grid=ct_meta["grid"],
            segments=segments,
            trace_mask_slices=trace["maskSlicesBySegment"],
        )

    return {
        "ctMeta": {
            "caseId": ct_meta["caseId"],
            "shapeZYX": ct_meta["shapeZYX"],
            "dimensionsXYZ": ct_meta["dimensionsXYZ"],
            "dtype": ct_meta["dtype"],
            "volumeByteLength": ct_meta["volumeByteLength"],
            "rawBinarySha256": ct_meta["rawBinarySha256"],
        },
        "ctRun": ct_run,
        "maskBaseline": baseline,
        "maskLayoutRuns": mask_layout_runs,
    }


def _aggregate_multi_process_runs(
    *,
    mode: str,
    seed: int,
    trace: dict[str, Any],
    worker_runs: list[dict[str, Any]],
    edge_cases: list[dict[str, Any]],
    corruption_cases: list[dict[str, Any]],
) -> dict[str, Any]:
    run_count = len(worker_runs)
    ct_meta = worker_runs[0]["ctMeta"]
    mask_baseline = worker_runs[0]["maskBaseline"]

    # Aggregate raw DICOM decode if present
    dicom_runs = [r["ctRun"]["rawDicomDecode"] for r in worker_runs if r["ctRun"]["rawDicomDecode"] is not None]
    raw_dicom_agg: dict[str, Any] | None = None
    if dicom_runs:
        per_run_ms = [float(d["elapsedMs"]) for d in dicom_runs]
        raw_dicom_agg = {
            "sliceCount": int(dicom_runs[0]["sliceCount"]),
            "runCount": len(dicom_runs),
            "perRunMs": per_run_ms,
            "medianMs": round(float(statistics.median(per_run_ms)), 4),
            "peakRssDeltaMiB": round(max(float(d["peakRssDeltaMiB"]) for d in dicom_runs), 3),
            "tracemallocPeakMiB": round(max(float(d["tracemallocPeakMiB"]) for d in dicom_runs), 4),
            "verifiedSha256Match": all(bool(d["verifiedSha256Match"]) for d in dicom_runs),
        }

    # Aggregate cold read
    cold_runs = [r["ctRun"]["coldRead"] for r in worker_runs]
    cold_ms = [float(c["elapsedMs"]) for c in cold_runs]
    cold_med_ms = float(statistics.median(cold_ms))
    vol_mib = ct_meta["volumeByteLength"] / float(1024 * 1024)
    cold_agg = {
        "method": cold_runs[0]["method"],
        "pageCacheBoundaryNote": cold_runs[0]["pageCacheBoundaryNote"],
        "runCount": run_count,
        "perRunMs": cold_ms,
        "medianMs": round(cold_med_ms, 4),
        "throughputMiBPerSec": round(vol_mib / max(cold_med_ms / 1000.0, 1e-9), 2),
        "verifiedSha256Match": all(bool(c["verifiedSha256Match"]) for c in cold_runs),
        "peakRssDeltaMiB": round(max(float(c["peakRssDeltaMiB"]) for c in cold_runs), 3),
        "tracemallocPeakMiB": round(max(float(c["tracemallocPeakMiB"]) for c in cold_runs), 4),
    }

    # Aggregate warm memmap read
    warm_runs = [r["ctRun"]["warmMemmapRead"] for r in worker_runs]
    warm_ms = [float(w["fullScanMs"]) for w in warm_runs]
    warm_med_ms = float(statistics.median(warm_ms))
    warm_agg = {
        "runCount": run_count,
        "perRunFullScanMs": warm_ms,
        "medianFullScanMs": round(warm_med_ms, 4),
        "throughputMiBPerSec": round(vol_mib / max(warm_med_ms / 1000.0, 1e-9), 2),
        "verifiedSha256Match": all(bool(w["verifiedSha256Match"]) for w in warm_runs),
        "peakRssDeltaMiB": round(max(float(w["peakRssDeltaMiB"]) for w in warm_runs), 3),
        "tracemallocPeakMiB": round(max(float(w["tracemallocPeakMiB"]) for w in warm_runs), 4),
    }

    # Aggregate plane slice copy
    plane_agg: list[dict[str, Any]] = []
    for plane_idx in range(3):
        samples = [r["ctRun"]["planeSliceCopy"][plane_idx] for r in worker_runs]
        p50s = [float(s["p50Ms"]) for s in samples]
        p95s = [float(s["p95Ms"]) for s in samples]
        plane_agg.append(
            {
                "plane": samples[0]["plane"],
                "sliceShape": samples[0]["sliceShape"],
                "sliceByteLength": int(samples[0]["sliceByteLength"]),
                "sampleCountPerRun": int(samples[0]["sampleCount"]),
                "checksumVerifiedCountPerRun": int(samples[0]["checksumVerifiedCount"]),
                "perRunP50Ms": p50s,
                "perRunP95Ms": p95s,
                "medianOfRunsP50Ms": round(float(statistics.median(p50s)), 4),
                "medianOfRunsP95Ms": round(float(statistics.median(p95s)), 4),
                "minMs": round(min(float(s["minMs"]) for s in samples), 4),
                "maxMs": round(max(float(s["maxMs"]) for s in samples), 4),
            }
        )

    peak_mem_agg = {
        "processRssBeforeMiB": round(
            float(statistics.median(r["ctRun"]["peakMemory"]["processRssBeforeMiB"] for r in worker_runs)),
            3,
        ),
        "processRssPeakMiB": round(
            max(float(r["ctRun"]["peakMemory"]["processRssPeakMiB"]) for r in worker_runs),
            3,
        ),
        "tracemallocPeakMiB": round(
            max(float(r["ctRun"]["peakMemory"]["tracemallocPeakMiB"]) for r in worker_runs),
            4,
        ),
    }

    # Aggregate mask layouts across runs
    layout_count = len(worker_runs[0]["maskLayoutRuns"])
    mask_layouts_agg: list[dict[str, Any]] = []
    for lay_idx in range(layout_count):
        runs_for_lay = [r["maskLayoutRuns"][lay_idx] for r in worker_runs]
        ref_lay = runs_for_lay[0]
        p50s = [float(x["p50Us"]) for x in runs_for_lay]
        p95s = [float(x["p95Us"]) for x in runs_for_lay]
        enc_ms = [float(x["encodeMs"]) for x in runs_for_lay]
        total_payload = int(ref_lay["totalPayloadBytes"])
        ratio_uint8 = (
            mask_baseline["uint8FullVolumeBytes"] / float(total_payload)
            if total_payload > 0
            else 0.0
        )
        ratio_bbox = (
            mask_baseline["bboxBitPackedBytes"] / float(total_payload)
            if total_payload > 0
            else 0.0
        )

        # Aggregate per-object summaries across runs
        obj_count = len(ref_lay["perObject"])
        per_obj_agg: list[dict[str, Any]] = []
        for obj_idx in range(obj_count):
            obj_runs = [x["perObject"][obj_idx] for x in runs_for_lay]
            ref_obj = obj_runs[0]
            per_obj_agg.append(
                {
                    "segmentNumber": int(ref_obj["segmentNumber"]),
                    "segmentLabel": ref_obj["segmentLabel"],
                    "voxelCount": int(ref_obj["voxelCount"]),
                    "bboxXYZ": ref_obj["bboxXYZ"],
                    "localDimsXYZ": ref_obj["localDimsXYZ"],
                    "rowStrideBytes": int(ref_obj["rowStrideBytes"]),
                    "chunkCount": int(ref_obj["chunkCount"]),
                    "hasTailChunk": bool(ref_obj["hasTailChunk"]),
                    "nonMultipleOf8Width": bool(ref_obj["nonMultipleOf8Width"]),
                    "payloadByteLength": int(ref_obj["payloadByteLength"]),
                    "indexByteLength": int(ref_obj["indexByteLength"]),
                    "encodeMedianMs": round(
                        float(statistics.median(o["encodeMs"] for o in obj_runs)), 4
                    ),
                    "peakDecompressKiB": round(
                        max(float(o["peakDecompressKiB"]) for o in obj_runs), 2
                    ),
                    "randomSliceP50Us": round(
                        float(statistics.median(o["randomSliceP50Us"] for o in obj_runs)), 2
                    ),
                    "randomSliceP95Us": round(
                        float(statistics.median(o["randomSliceP95Us"] for o in obj_runs)), 2
                    ),
                    "bitExactXorCount": max(int(o["bitExactXorCount"]) for o in obj_runs),
                    "logicalMaskSha256": ref_obj["logicalMaskSha256"],
                    "matchesReferenceLogicalSha256": all(
                        bool(o["matchesReferenceLogicalSha256"]) for o in obj_runs
                    ),
                }
            )

        mask_layouts_agg.append(
            {
                "layoutId": ref_lay["layoutId"],
                "codec": ref_lay["codec"],
                "compressionLevel": int(ref_lay["compressionLevel"]),
                "chunkDepthZ": int(ref_lay["chunkDepthZ"]),
                "isDefault": bool(ref_lay["isDefault"]),
                "totalPayloadBytes": total_payload,
                "totalIndexBytes": int(ref_lay["totalIndexBytes"]),
                "totalChunkCount": int(ref_lay["totalChunkCount"]),
                "compressionRatioVsUint8": round(ratio_uint8, 2),
                "compressionRatioVsBboxPacked": round(ratio_bbox, 2),
                "encodeMedianMs": round(float(statistics.median(enc_ms)), 4),
                "peakDecompressKiB": round(
                    max(float(x["peakDecompressKiB"]) for x in runs_for_lay), 2
                ),
                "perRunP50Us": p50s,
                "perRunP95Us": p95s,
                "medianOfRunsP50Us": round(float(statistics.median(p50s)), 2),
                "medianOfRunsP95Us": round(float(statistics.median(p95s)), 2),
                "totalReadsPerRun": int(ref_lay["totalReads"]),
                "allBitExactXorZero": all(bool(x["allBitExactXorZero"]) for x in runs_for_lay),
                "allLogicalSha256Match": all(bool(x["allLogicalSha256Match"]) for x in runs_for_lay),
                "perObject": per_obj_agg,
            }
        )

    report = {
        "schemaVersion": SCHEMA_VERSION,
        "status": "ok",
        "mode": mode,
        "generatedAt": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z"),
        "seed": int(seed),
        "runCount": run_count,
        "traceSummary": {
            "traceVersion": 1,
            "seed": int(trace["seed"]),
            "ctReadsPerPlane": int(trace["ctReadsPerPlane"]),
            "maskReadsPerObject": int(trace["maskReadsPerObject"]),
            "traceSha256": str(trace["traceSha256"]),
        },
        "environment": collect_environment_manifest(seed=seed, run_count=run_count),
        "ct": {
            "caseId": ct_meta["caseId"],
            "shapeZYX": ct_meta["shapeZYX"],
            "dimensionsXYZ": ct_meta["dimensionsXYZ"],
            "dtype": ct_meta["dtype"],
            "volumeByteLength": int(ct_meta["volumeByteLength"]),
            "rawBinarySha256": ct_meta["rawBinarySha256"],
            "rawDicomDecode": raw_dicom_agg,
            "coldRead": cold_agg,
            "warmMemmapRead": warm_agg,
            "planeSliceCopy": plane_agg,
            "peakMemory": peak_mem_agg,
        },
        "maskBaseline": mask_baseline,
        "maskLayouts": mask_layouts_agg,
        "edgeCases": edge_cases,
        "corruptionCases": corruption_cases,
    }
    _assert_no_path_leak(report)
    return report


def run_storage_benchmark(
    *,
    mode: str = "synthetic",
    decoded_dir: pathlib.Path | None = None,
    ct_dir: pathlib.Path | None = None,
    runs: int = DEFAULT_RUN_COUNT,
    seed: int = DEFAULT_BENCHMARK_SEED,
    ct_reads_per_plane: int = DEFAULT_CT_READS_PER_PLANE,
    mask_reads_per_object: int = DEFAULT_MASK_READS_PER_OBJECT,
    trace_in: pathlib.Path | None = None,
    trace_out: pathlib.Path | None = None,
    allowed_root: pathlib.Path | None = None,
) -> tuple[dict[str, Any], dict[str, Any]]:
    """Run the full multi-process storage benchmark and return (report, trace)."""
    if mode not in ("real-crlm", "synthetic"):
        raise StorageBenchmarkError("INVALID_ARGUMENT", f"Unsupported benchmark mode '{mode}'.")
    if runs < 1:
        raise StorageBenchmarkError("INVALID_ARGUMENT", "runs must be >= 1.")
    if ct_reads_per_plane < 1 or mask_reads_per_object < 1:
        raise StorageBenchmarkError("INVALID_ARGUMENT", "reads per plane/object must be >= 1.")

    resolved_decoded: pathlib.Path | None = None
    resolved_ct: pathlib.Path | None = None
    resolved_trace_in: pathlib.Path | None = None
    resolved_trace_out: pathlib.Path | None = None

    try:
        if decoded_dir is not None:
            resolved_decoded = _resolve_authorized_path(decoded_dir, allowed_root=allowed_root, label="decodedDir")
        if ct_dir is not None:
            resolved_ct = _resolve_authorized_path(ct_dir, allowed_root=allowed_root, label="ctDir")
        if trace_in is not None:
            resolved_trace_in = _resolve_authorized_path(trace_in, allowed_root=allowed_root, label="traceIn")
        if trace_out is not None:
            resolved_trace_out = _resolve_authorized_path(trace_out, allowed_root=allowed_root, label="traceOut")
    except DicomDecodeError as exc:
        raise StorageBenchmarkError(
            exc.code,
            exc.message,
            details=exc.details,
            retryable=exc.retryable,
            suggestions=exc.suggestions,
        ) from exc

    if mode == "real-crlm" and resolved_decoded is None:
        raise StorageBenchmarkError("INVALID_ARGUMENT", "--decoded-dir is required for mode 'real-crlm'.")

    # Load or generate deterministic slice trace
    if resolved_trace_in is not None:
        trace = json.loads(resolved_trace_in.read_text(encoding="utf-8"))
    else:
        with tempfile.TemporaryDirectory(prefix="ms06-trace-") as tmp_str:
            tmp_dir = pathlib.Path(tmp_str)
            if mode == "real-crlm":
                assert resolved_decoded is not None
                _ct_bin, ct_meta, segments = _load_real_decoded_dataset(resolved_decoded)
            else:
                _ct_bin, ct_meta, segments = _create_synthetic_dataset(tmp_dir, seed=seed)

            bboxes: dict[int, tuple[int, int, int, int, int, int] | None] = {}
            for seg in segments:
                mask = seg["mask"]
                z_occ = np.flatnonzero(mask.any(axis=(1, 2)))
                if z_occ.size == 0:
                    bboxes[seg["segmentNumber"]] = None
                else:
                    z0, z1 = int(z_occ[0]), int(z_occ[-1]) + 1
                    y_occ = np.flatnonzero(mask[z0:z1].any(axis=(0, 2)))
                    y0, y1 = int(y_occ[0]), int(y_occ[-1]) + 1
                    x_occ = np.flatnonzero(mask[z0:z1, y0:y1].any(axis=(0, 1)))
                    x0, x1 = int(x_occ[0]), int(x_occ[-1]) + 1
                    bboxes[seg["segmentNumber"]] = (x0, x1, y0, y1, z0, z1)

            dims = ct_meta["dimensionsXYZ"]
            trace = _generate_deterministic_trace(
                seed=seed,
                dimensions_xyz=(int(dims[0]), int(dims[1]), int(dims[2])),
                segment_bboxes=bboxes,
                ct_reads_per_plane=ct_reads_per_plane,
                mask_reads_per_object=mask_reads_per_object,
            )

    if resolved_trace_out is not None:
        _atomic_write_json(resolved_trace_out, trace)

    # Execute N independent subprocess runs so every run starts with a clean heap & RSS
    worker_runs: list[dict[str, Any]] = []
    trace_json_str = json.dumps(trace, separators=(",", ":"))
    for run_idx in range(runs):
        if runs == 1:
            worker_runs.append(
                _execute_single_worker_run(
                    mode=mode,
                    decoded_dir=resolved_decoded,
                    ct_dir=resolved_ct,
                    trace=trace,
                    seed=seed,
                )
            )
        else:
            cmd = [
                sys.executable,
                "-m",
                "medical_spatial_engine.storage_benchmark",
                "--single-worker-run",
                "--mode",
                mode,
                "--seed",
                str(seed),
            ]
            if resolved_decoded is not None:
                cmd.extend(["--decoded-dir", str(resolved_decoded)])
            if resolved_ct is not None:
                cmd.extend(["--ct-dir", str(resolved_ct)])
            if allowed_root is not None:
                cmd.extend(["--allowed-root", str(allowed_root)])
            proc = subprocess.run(
                cmd,
                input=trace_json_str,
                capture_output=True,
                text=True,
                check=False,
            )
            if proc.returncode != 0 or not proc.stdout.strip():
                raise StorageBenchmarkError(
                    "WORKER_FAILED",
                    f"Independent benchmark subprocess run {run_idx + 1}/{runs} failed with exit code {proc.returncode}.",
                    details={"runIndex": run_idx, "exitCode": proc.returncode},
                )
            worker_runs.append(json.loads(proc.stdout))

    edge_cases, corruption_cases = run_edge_and_corruption_suite(seed=seed)
    report = _aggregate_multi_process_runs(
        mode=mode,
        seed=seed,
        trace=trace,
        worker_runs=worker_runs,
        edge_cases=edge_cases,
        corruption_cases=corruption_cases,
    )
    return report, trace


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="python -m medical_spatial_engine.storage_benchmark",
        description="Run reproducible CT contiguous read & D05 8-slice mask checkpoint storage benchmarks.",
    )
    parser.add_argument(
        "--mode",
        choices=["real-crlm", "synthetic"],
        default=None,
        help="Benchmark mode (defaults to 'real-crlm' if --decoded-dir is given, else 'synthetic').",
    )
    parser.add_argument(
        "--decoded-dir",
        default=None,
        type=pathlib.Path,
        help="Read-only MS-04 decoded directory containing ct.int16.bin, ct-manifest.json, seg-manifest.json, masks/.",
    )
    parser.add_argument(
        "--ct-dir",
        default=None,
        type=pathlib.Path,
        help="Optional read-only raw CT DICOM directory to measure raw DICOM decode time.",
    )
    parser.add_argument(
        "--runs",
        default=DEFAULT_RUN_COUNT,
        type=int,
        help=f"Number of independent process runs (default: {DEFAULT_RUN_COUNT}).",
    )
    parser.add_argument(
        "--seed",
        default=DEFAULT_BENCHMARK_SEED,
        type=int,
        help=f"Fixed RNG seed (default: {DEFAULT_BENCHMARK_SEED}).",
    )
    parser.add_argument(
        "--ct-reads",
        default=DEFAULT_CT_READS_PER_PLANE,
        type=int,
        help=f"Random slice reads per CT orientation per run (default: {DEFAULT_CT_READS_PER_PLANE}).",
    )
    parser.add_argument(
        "--mask-reads",
        default=DEFAULT_MASK_READS_PER_OBJECT,
        type=int,
        help=f"Random slice reads per mask object per layout per run (default: {DEFAULT_MASK_READS_PER_OBJECT}).",
    )
    parser.add_argument(
        "--trace-in",
        default=None,
        type=pathlib.Path,
        help="Optional pre-existing deterministic slice trace JSON to replay.",
    )
    parser.add_argument(
        "--trace-out",
        default=None,
        type=pathlib.Path,
        help="Optional file path to persist the deterministic slice trace JSON.",
    )
    parser.add_argument(
        "--report",
        default=None,
        type=pathlib.Path,
        help="Optional file path to write the aggregated StorageBenchmarkReport JSON.",
    )
    parser.add_argument(
        "--allowed-root",
        default=None,
        type=pathlib.Path,
        help="Optional authorized root directory boundary for path containment.",
    )
    # Internal single-worker flag used by multi-process coordinator
    parser.add_argument("--single-worker-run", action="store_true", help=argparse.SUPPRESS)
    args = parser.parse_args(argv)

    mode = args.mode or ("real-crlm" if args.decoded_dir is not None else "synthetic")
    resolved_report: pathlib.Path | None = None

    try:
        if args.single_worker_run:
            resolved_decoded = (
                _resolve_authorized_path(args.decoded_dir, allowed_root=args.allowed_root, label="decodedDir")
                if args.decoded_dir is not None
                else None
            )
            resolved_ct = (
                _resolve_authorized_path(args.ct_dir, allowed_root=args.allowed_root, label="ctDir")
                if args.ct_dir is not None
                else None
            )
            if args.trace_in is not None:
                resolved_trace_in = _resolve_authorized_path(
                    args.trace_in,
                    allowed_root=args.allowed_root,
                    label="traceIn",
                )
                trace_obj = json.loads(resolved_trace_in.read_text(encoding="utf-8"))
            else:
                raw_stdin = sys.stdin.read()
                if not raw_stdin.strip():
                    raise StorageBenchmarkError(
                        "INVALID_ARGUMENT",
                        "--single-worker-run requires trace JSON via stdin or --trace-in.",
                    )
                trace_obj = json.loads(raw_stdin)
            single_res = _execute_single_worker_run(
                mode=mode,
                decoded_dir=resolved_decoded,
                ct_dir=resolved_ct,
                trace=trace_obj,
                seed=args.seed,
            )
            sys.stdout.write(json.dumps(single_res, separators=(",", ":")) + "\n")
            return 0

        if args.report is not None:
            try:
                resolved_report = _resolve_authorized_path(
                    args.report,
                    allowed_root=args.allowed_root,
                    label="report",
                )
            except DicomDecodeError as exc:
                raise StorageBenchmarkError(
                    exc.code,
                    exc.message,
                    details=exc.details,
                    retryable=exc.retryable,
                    suggestions=exc.suggestions,
                ) from exc

        report, _trace = run_storage_benchmark(
            mode=mode,
            decoded_dir=args.decoded_dir,
            ct_dir=args.ct_dir,
            runs=args.runs,
            seed=args.seed,
            ct_reads_per_plane=args.ct_reads,
            mask_reads_per_object=args.mask_reads,
            trace_in=args.trace_in,
            trace_out=args.trace_out,
            allowed_root=args.allowed_root,
        )
    except (StorageBenchmarkError, MaskCodecError, DicomDecodeError) as exc:
        err_payload: dict[str, Any] = {
            "ok": False,
            "operationId": "storage.benchmark",
            "error": exc.to_error_dict(),
        }
        if resolved_report is not None:
            _atomic_write_json(resolved_report, err_payload)
        sys.stdout.write(json.dumps(err_payload, indent=2, ensure_ascii=False) + "\n")
        return 1
    except Exception:
        err_payload = {
            "ok": False,
            "operationId": "storage.benchmark",
            "error": {
                "code": "WORKER_FAILED",
                "message": "Unexpected error while executing storage benchmark.",
                "retryable": False,
            },
        }
        if resolved_report is not None:
            _atomic_write_json(resolved_report, err_payload)
        sys.stdout.write(json.dumps(err_payload, indent=2, ensure_ascii=False) + "\n")
        return 1

    if resolved_report is not None:
        _atomic_write_json(resolved_report, report)
    sys.stdout.write(json.dumps(report, indent=2, ensure_ascii=False) + "\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
