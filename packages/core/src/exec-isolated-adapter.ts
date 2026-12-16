import { type ChildProcess, spawn, spawnSync } from "node:child_process"
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, isAbsolute, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import {
  type ExecEnvironmentLock,
  type ExecExecutionOutcome,
  SafeRunParamsSchema,
  containsLocalFilesystemPath,
  sanitizePublicMessage,
} from "@medical-spatial/contracts"
import {
  canonicalJsonStringify,
  sha256Bytes,
  sha256CanonicalJson,
} from "./canonical.js"
import { CoreStoreError } from "./errors.js"
import {
  type CollectedResearchMaskCandidate,
  type CollectedResearchMeasurement,
  type CollectedResearchOutput,
  type ExecAdapterResult,
  type ExecDataStageBridge,
  type ExecExecutorAvailabilityResult,
  MockResearchExecutorAdapter,
  type ResearchExecutorAdapter,
  type StagedResearchInputs,
  type ValidatedExecRequest,
} from "./exec-adapter.js"

const MAX_STDIO_CAPTURE_BYTES = 64 * 1024
const DEFAULT_MONITOR_INTERVAL_MS = 50
const DEFAULT_RUNTIME_NAME = "research-python-uv-sandbox"
const LIMIT_MARKER_PREFIX = "__MS_LIMIT_EXCEEDED__:"
const SANDBOX_DENIED_PREFIX = "__MS_SANDBOX_DENIED__:"

export interface IsolatedPythonExecutorOptions {
  /**
   * Directory containing a pre-synced locked `uv` project (`uv.lock` + `.venv/`).
   * Defaults to `MS_RESEARCH_UV_PROJECT_DIR`, then `<repoRoot>/packages/sdk-python`,
   * then `<repoRoot>/engine/spatial`.
   */
  readonly uvProjectDir?: string
  /**
   * Explicit override path to the pre-synced venv Python interpreter.
   */
  readonly pythonExecutable?: string
  /**
   * Explicit override path to the locked `uv.lock` file.
   */
  readonly lockfilePath?: string
  /**
   * Runtime label surfaced in `environmentLock.runtimeName`.
   */
  readonly runtimeName?: string
  /**
   * When true, `checkAvailability()` returns `{ available: false }` unless kernel-level
   * OS network namespaces (`unshare -r -n` on Linux) are actively permitted.
   */
  readonly requireOsNetworkNamespace?: boolean
  /**
   * Force unavailable mode for deterministic testing or administrative disablement.
   */
  readonly forceUnavailableReason?: string
  /**
   * Host watchdog polling interval in milliseconds (default 50ms).
   */
  readonly monitorIntervalMs?: number
  /**
   * Optional test hook invoked immediately after staging and spawning the child process.
   */
  readonly onProcessStarted?: (info: {
    readonly executionId: string
    readonly authorizationId: string
    readonly pid: number
    readonly stagingDir: string
  }) => void | Promise<void>
}

interface ResolvedUvEnvironment {
  readonly uvProjectDir: string
  readonly pythonExecutable: string
  readonly lockfilePath: string
  readonly lockfileSha256: string
  readonly pythonVersion: string
  readonly packagesSummary: readonly string[]
  readonly environmentLock: ExecEnvironmentLock
}

/**
 * Recursively makes a directory tree writable (reversing `0o444`/`0o555` read-only staging)
 * and deletes it completely, retrying briefly on Windows handle-close races.
 */
export function forceRemoveTreeSync(targetDir: string): boolean {
  if (!existsSync(targetDir)) return true

  const makeWritable = (current: string): void => {
    let st
    try {
      st = lstatSync(current)
    } catch {
      return
    }
    if (st.isSymbolicLink()) {
      return
    }
    if (st.isDirectory()) {
      try {
        chmodSync(current, 0o700)
      } catch {
        // ignore chmod errors on restricted entries
      }
      let entries: string[] = []
      try {
        entries = readdirSync(current)
      } catch {
        entries = []
      }
      for (const entry of entries) {
        makeWritable(join(current, entry))
      }
    } else {
      try {
        chmodSync(current, 0o600)
      } catch {
        // ignore chmod errors
      }
    }
  }

  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      makeWritable(targetDir)
      rmSync(targetDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 30 })
      if (!existsSync(targetDir)) {
        return true
      }
    } catch {
      // retry briefly
    }
  }
  return !existsSync(targetDir)
}

function findRepoRoot(): string {
  let current = dirname(fileURLToPath(import.meta.url))
  for (let depth = 0; depth < 8; depth += 1) {
    if (existsSync(resolve(current, "pnpm-workspace.yaml"))) {
      return current
    }
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return process.cwd()
}

function parsePythonVersionFromVenv(uvProjectDir: string, pythonExecutable: string): string {
  const cfgPath = resolve(uvProjectDir, ".venv", "pyvenv.cfg")
  if (existsSync(cfgPath)) {
    try {
      const text = readFileSync(cfgPath, "utf8")
      const match = text.match(/^\s*version(?:_info)?\s*=\s*([0-9]+\.[0-9]+\.[0-9]+)/m)
      if (match?.[1]) {
        return match[1]
      }
    } catch {
      // fall through to interpreter probe
    }
  }
  try {
    const res = spawnSync(
      pythonExecutable,
      ["-I", "-c", "import sys; print('.'.join(map(str, sys.version_info[:3])))"],
      { encoding: "utf8", timeout: 5000, windowsHide: true },
    )
    const ver = res.stdout?.trim()
    if (res.status === 0 && ver && /^[0-9]+\.[0-9]+\.[0-9]+$/.test(ver)) {
      return ver
    }
  } catch {
    // ignore
  }
  return "3.12"
}

function parsePackagesSummaryFromUvLock(lockText: string): string[] {
  const packages: string[] = []
  const blocks = lockText.split(/\[\[package\]\]/)
  for (let i = 1; i < blocks.length; i += 1) {
    const block = blocks[i] ?? ""
    const nameMatch = block.match(/^\s*name\s*=\s*"([^"]+)"/m)
    const versionMatch = block.match(/^\s*version\s*=\s*"([^"]+)"/m)
    if (nameMatch?.[1] && versionMatch?.[1]) {
      packages.push(`${nameMatch[1]}==${versionMatch[1]}`)
    }
  }
  packages.sort()
  return packages.slice(0, 64)
}

function resolveVenvPythonPath(uvProjectDir: string): string {
  return process.platform === "win32"
    ? resolve(uvProjectDir, ".venv", "Scripts", "python.exe")
    : resolve(uvProjectDir, ".venv", "bin", "python")
}

function hasLeakedPathRecursive(value: unknown): boolean {
  if (typeof value === "string") {
    return containsLocalFilesystemPath(value)
  }
  if (Array.isArray(value)) {
    return value.some((item) => hasLeakedPathRecursive(item))
  }
  if (value !== null && typeof value === "object") {
    return Object.values(value as Record<string, unknown>).some((entry) =>
      hasLeakedPathRecursive(entry),
    )
  }
  return false
}

function measureDirectoryBytesNoSymlinks(rootDir: string): {
  readonly totalBytes: number
  readonly fileCount: number
  readonly symlinkDetected: boolean
} {
  if (!existsSync(rootDir)) {
    return { totalBytes: 0, fileCount: 0, symlinkDetected: false }
  }
  let totalBytes = 0
  let fileCount = 0
  let symlinkDetected = false

  const walk = (dir: string): void => {
    let entries: string[]
    try {
      entries = readdirSync(dir)
    } catch {
      return
    }
    for (const entry of entries) {
      const full = join(dir, entry)
      let st
      try {
        st = lstatSync(full)
      } catch {
        continue
      }
      if (st.isSymbolicLink()) {
        symlinkDetected = true
        return
      }
      if (st.isDirectory()) {
        walk(full)
        if (symlinkDetected) return
      } else if (st.isFile()) {
        fileCount += 1
        totalBytes += st.size
      }
    }
  }

  walk(rootDir)
  return { totalBytes, fileCount, symlinkDetected }
}

function readLinuxProcessRssBytes(pid: number): number | null {
  if (process.platform !== "linux" || pid <= 0) return null
  try {
    const statusText = readFileSync(`/proc/${pid}/status`, "utf8")
    const match = statusText.match(/^VmRSS:\s+(\d+)\s+kB/m)
    if (!match?.[1]) return null
    return Number.parseInt(match[1], 10) * 1024
  } catch {
    return null
  }
}

function terminateProcessTree(child: ChildProcess): void {
  const pid = child.pid
  if (!pid || child.exitCode !== null || child.killed) {
    return
  }
  if (process.platform === "win32") {
    try {
      spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
        stdio: "ignore",
        timeout: 3000,
        windowsHide: true,
      })
    } catch {
      // fall back to Node kill
    }
    try {
      child.kill("SIGKILL")
    } catch {
      // already exited
    }
    return
  }

  // POSIX: kill negative PID process group first (detached: true), then direct PID
  try {
    process.kill(-pid, "SIGKILL")
  } catch {
    // ignore if process group already gone
  }
  try {
    child.kill("SIGKILL")
  } catch {
    // ignore if already exited
  }
}

function buildScrubbedChildEnv(params: {
  readonly inputsDir: string
  readonly outputDir: string
  readonly tmpDir: string
  readonly writeIntent: string
  readonly maxOutputBytes: number
  readonly maxCpuCores: number
}): NodeJS.ProcessEnv {
  const threads = String(Math.max(1, Math.min(4, Math.floor(params.maxCpuCores))))
  const env: NodeJS.ProcessEnv = {
    MS_INPUT_DIR: params.inputsDir,
    MS_OUTPUT_DIR: params.outputDir,
    MS_MANIFEST_PATH: join(params.inputsDir, "manifest.json"),
    MS_WRITE_INTENT: params.writeIntent,
    MS_MAX_OUTPUT_BYTES: String(params.maxOutputBytes),
    HOME: params.outputDir,
    USERPROFILE: params.outputDir,
    TMP: params.tmpDir,
    TEMP: params.tmpDir,
    TMPDIR: params.tmpDir,
    UV_OFFLINE: "1",
    PIP_NO_INDEX: "1",
    PIP_DISABLE_PIP_VERSION_CHECK: "1",
    PYTHONDONTWRITEBYTECODE: "1",
    PYTHONNOUSERSITE: "1",
    PYTHONUTF8: "1",
    OPENBLAS_NUM_THREADS: threads,
    OMP_NUM_THREADS: threads,
    MKL_NUM_THREADS: threads,
    NUMEXPR_NUM_THREADS: threads,
    VECLIB_MAXIMUM_THREADS: threads,
  }
  if (process.platform === "win32") {
    if (process.env.SYSTEMROOT) {
      env.SYSTEMROOT = process.env.SYSTEMROOT
    }
    if (process.env.WINDIR) {
      env.WINDIR = process.env.WINDIR
    }
    // Minimal System32 path for Win32 DLL loading only (no user tools / pip / curl / uv)
    const sysRoot = process.env.SYSTEMROOT || "C:\\Windows"
    env.PATH = `${sysRoot}\\System32`
  } else {
    env.PATH = "/usr/bin:/bin"
    env.LANG = "C.UTF-8"
    env.LC_ALL = "C.UTF-8"
  }
  return env
}

/**
 * Self-contained Python sandbox bootstrap executed under `python -I`.
 *
 * Enforces:
 * - Windows Kernel Job Object (`JOB_OBJECT_LIMIT_PROCESS_MEMORY`, `JOB_OBJECT_LIMIT_ACTIVE_PROCESS=1`,
 *   `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`) + `K32GetProcessMemoryInfo` 25ms memory watchdog
 * - POSIX `RLIMIT_CPU` + `RLIMIT_FSIZE` + `/proc/self/status` `VmRSS` 25ms memory watchdog
 * - Permanent CPython `sys.addaudithook` blocking:
 *   - ALL network sockets, DNS, HTTP, SSL, urllib, httpx, requests
 *   - ALL subprocess creation, os.system, os.fork, os.spawn, ctypes, pip, uv
 *   - ALL symlinks/hardlinks
 *   - ALL writes outside `outputDir` and ALL reads/directory listings outside `inputsDir`/`outputDir`/venv
 */
function buildPythonSandboxRunnerSource(): string {
  return `import errno
import json
import math
import os
import pathlib
import sys
import tempfile as _preloaded_tempfile  # noqa: F401
import threading
import time

try:
    import numpy as _preloaded_np  # noqa: F401
except Exception:
    _preloaded_np = None

_LIMIT_MARKER = ${JSON.stringify(LIMIT_MARKER_PREFIX)}
_DENIED_MARKER = ${JSON.stringify(SANDBOX_DENIED_PREFIX)}
_IS_WIN = sys.platform == "win32"


def _norm_path(p):
    return os.path.normcase(os.path.realpath(os.path.abspath(p)))


def _is_within(path_norm, root_norm):
    if path_norm == root_norm:
        return True
    sep = os.sep
    prefix = root_norm if root_norm.endswith(sep) else root_norm + sep
    return path_norm.startswith(prefix)


def _sanitize_text(text, redactions):
    out = str(text)
    for raw, token in redactions:
        if raw and raw in out:
            out = out.replace(raw, token)
    return out


def _install_sandbox(inputs_dir, output_dir, script_path, max_memory_bytes, max_duration_ms, max_cpu_cores, max_output_bytes):
    """
    Applies kernel/OS limits, starts the memory watchdog, and installs the permanent
    CPython audit hook inside an isolated setup frame that is popped BEFORE user code
    executes. All policy collections captured by the audit hook are strictly immutable
    (tuple / frozenset), and zero privileged handles or mutable policy containers leak
    into module globals or ancestor frames.
    """
    mem_query_fn = None
    kept_job_handle = None

    if _IS_WIN:
        import ctypes as _ct
        import ctypes.wintypes as _wt

        _k32 = _ct.WinDLL("kernel32", use_last_error=True)
        _k32.GetCurrentProcess.restype = _wt.HANDLE
        _k32.CreateJobObjectW.argtypes = [_wt.LPVOID, _wt.LPCWSTR]
        _k32.CreateJobObjectW.restype = _wt.HANDLE
        _k32.SetInformationJobObject.argtypes = [_wt.HANDLE, _wt.INT, _wt.LPVOID, _wt.DWORD]
        _k32.SetInformationJobObject.restype = _wt.BOOL
        _k32.AssignProcessToJobObject.argtypes = [_wt.HANDLE, _wt.HANDLE]
        _k32.AssignProcessToJobObject.restype = _wt.BOOL
        _k32.K32GetProcessMemoryInfo.argtypes = [_wt.HANDLE, _wt.LPVOID, _wt.DWORD]
        _k32.K32GetProcessMemoryInfo.restype = _wt.BOOL

        class _JOBOBJECT_BASIC_LIMIT_INFORMATION(_ct.Structure):
            _fields_ = [
                ("PerProcessUserTimeLimit", _ct.c_int64),
                ("PerJobUserTimeLimit", _ct.c_int64),
                ("LimitFlags", _wt.DWORD),
                ("MinimumWorkingSetSize", _ct.c_size_t),
                ("MaximumWorkingSetSize", _ct.c_size_t),
                ("ActiveProcessLimit", _wt.DWORD),
                ("Affinity", _ct.c_size_t),
                ("PriorityClass", _wt.DWORD),
                ("SchedulingClass", _wt.DWORD),
            ]

        class _IO_COUNTERS(_ct.Structure):
            _fields_ = [
                ("ReadOperationCount", _ct.c_uint64),
                ("WriteOperationCount", _ct.c_uint64),
                ("OtherOperationCount", _ct.c_uint64),
                ("ReadTransferCount", _ct.c_uint64),
                ("WriteTransferCount", _ct.c_uint64),
                ("OtherTransferCount", _ct.c_uint64),
            ]

        class _JOBOBJECT_EXTENDED_LIMIT_INFORMATION(_ct.Structure):
            _fields_ = [
                ("BasicLimitInformation", _JOBOBJECT_BASIC_LIMIT_INFORMATION),
                ("IoInfo", _IO_COUNTERS),
                ("ProcessMemoryLimit", _ct.c_size_t),
                ("JobMemoryLimit", _ct.c_size_t),
                ("PeakProcessMemoryUsed", _ct.c_size_t),
                ("PeakJobMemoryUsed", _ct.c_size_t),
            ]

        class _PMC_EX(_ct.Structure):
            _fields_ = [
                ("cb", _wt.DWORD),
                ("PageFaultCount", _wt.DWORD),
                ("PeakWorkingSetSize", _ct.c_size_t),
                ("WorkingSetSize", _ct.c_size_t),
                ("QuotaPeakPagedPoolUsage", _ct.c_size_t),
                ("QuotaPagedPoolUsage", _ct.c_size_t),
                ("QuotaPeakNonPagedPoolUsage", _ct.c_size_t),
                ("QuotaNonPagedPoolUsage", _ct.c_size_t),
                ("PagefileUsage", _ct.c_size_t),
                ("PeakPagefileUsage", _ct.c_size_t),
                ("PrivateUsage", _ct.c_size_t),
            ]

        _current_proc = _k32.GetCurrentProcess()
        try:
            _hjob = _k32.CreateJobObjectW(None, None)
            if _hjob:
                _info = _JOBOBJECT_EXTENDED_LIMIT_INFORMATION()
                # PROCESS_MEMORY (0x100) | ACTIVE_PROCESS (0x08) | KILL_ON_JOB_CLOSE (0x2000)
                _info.BasicLimitInformation.LimitFlags = 0x00000100 | 0x00000008 | 0x00002000
                _info.BasicLimitInformation.ActiveProcessLimit = 1
                _info.ProcessMemoryLimit = int(max_memory_bytes)
                _ok_set = _k32.SetInformationJobObject(_hjob, 9, _ct.byref(_info), _ct.sizeof(_info))
                _ok_ass = _k32.AssignProcessToJobObject(_hjob, _current_proc) if _ok_set else 0
                if _ok_set and _ok_ass:
                    kept_job_handle = _hjob
        except Exception:
            pass

        _byref = _ct.byref
        _sizeof_pmc = _ct.sizeof(_PMC_EX)
        _k32_mem = _k32.K32GetProcessMemoryInfo

        def _query_win_memory_bytes():
            pmc = _PMC_EX()
            pmc.cb = _sizeof_pmc
            if _k32_mem(_current_proc, _byref(pmc), _sizeof_pmc):
                return max(int(pmc.WorkingSetSize), int(pmc.PrivateUsage))
            return 0

        mem_query_fn = _query_win_memory_bytes
    else:
        import resource as _resource
        import signal as _signal

        try:
            cpu_secs = max(1, int(math.ceil((max_duration_ms / 1000.0) * max(1.0, float(max_cpu_cores)))))
            _resource.setrlimit(_resource.RLIMIT_CPU, (cpu_secs, cpu_secs))
        except Exception:
            pass
        try:
            fsize = int(max_output_bytes) + 4096
            _resource.setrlimit(_resource.RLIMIT_FSIZE, (fsize, fsize))
        except Exception:
            pass
        # Ignore SIGXFSZ so oversized write() raises OSError(errno.EFBIG) cleanly for deterministic limit_exceeded mapping
        try:
            if hasattr(_signal, "SIGXFSZ"):
                _signal.signal(_signal.SIGXFSZ, _signal.SIG_IGN)
        except Exception:
            pass

        def _query_posix_memory_bytes():
            try:
                with open("/proc/self/status", "r", encoding="utf-8") as fh:
                    for line in fh:
                        if line.startswith("VmRSS:"):
                            parts = line.split()
                            if len(parts) >= 2:
                                return int(parts[1]) * 1024
            except Exception:
                pass
            return 0

        mem_query_fn = _query_posix_memory_bytes

    if mem_query_fn is not None:
        def _watchdog_loop(_query=mem_query_fn, _limit=max_memory_bytes, _keep=kept_job_handle):
            # Reference _keep so the Windows Job Object handle stays open for the lifetime of the process
            _ = _keep
            while True:
                try:
                    used = _query()
                    if used > _limit:
                        try:
                            sys.stderr.write(
                                f"{_LIMIT_MARKER}MEMORY_LIMIT_EXCEEDED used={used} limit={_limit}\\n"
                            )
                            sys.stderr.flush()
                        except Exception:
                            pass
                        os._exit(137)
                except Exception:
                    pass
                time.sleep(0.025)

        threading.Thread(target=_watchdog_loop, daemon=True).start()

    # Capture C built-in filesystem & runtime primitives BEFORE installing audit hook (B8)
    # Zero live lookups on mutable os / os.path / ntpath / posixpath / builtins dicts inside _audit_hook!
    _isinstance = isinstance
    _len = len
    _str = str
    _bytes = bytes
    _int = int
    _bool = bool
    _PermError = PermissionError
    _OSError = OSError
    _Exception = Exception
    _fspath_builtin = os.fspath
    _getcwd_builtin = os.getcwd
    _sep_char = "\\\\" if _IS_WIN else "/"

    if _IS_WIN:
        import nt as _nt_mod
        _win_getfullpathname = _nt_mod._getfullpathname
        _win_getfinalpathname = getattr(_nt_mod, "_getfinalpathname", None)

        def _strip_win_extended(s):
            if s.startswith("\\\\\\\\?\\\\UNC\\\\"):
                return "\\\\\\\\" + s[8:]
            if s.startswith("\\\\\\\\?\\\\"):
                return s[4:]
            return s

        def _audit_norm_path(p):
            try:
                full = _strip_win_extended(_win_getfullpathname(p)).replace("/", "\\\\")
            except _Exception:
                raise _PermError("Invalid path rejected by sandbox.")
            if _win_getfinalpathname is not None:
                probe = full
                tail = []
                while True:
                    try:
                        resolved = _strip_win_extended(_win_getfinalpathname(probe)).replace("/", "\\\\")
                        if tail:
                            tail.reverse()
                            base = resolved[:-1] if (_len(resolved) > 3 and resolved.endswith("\\\\")) else resolved
                            full = base + "\\\\" + "\\\\".join(tail)
                        else:
                            full = resolved
                        break
                    except _OSError:
                        trimmed = probe[:-1] if (_len(probe) > 3 and probe.endswith("\\\\")) else probe
                        idx = trimmed.rfind("\\\\")
                        if idx <= 2:
                            break
                        tail.append(trimmed[idx + 1:])
                        probe = trimmed[:idx]
            norm = full.lower()
            if _len(norm) > 3 and norm.endswith("\\\\"):
                norm = norm[:-1]
            return norm
    else:
        import posix as _posix_mod
        _posix_getcwd = _posix_mod.getcwd
        _posix_lstat = _posix_mod.lstat
        _posix_readlink = _posix_mod.readlink

        def _audit_norm_path(p):
            if "\\x00" in p:
                raise _PermError("Invalid NUL byte in path rejected by sandbox.")
            raw_path = p if p.startswith("/") else (_posix_getcwd() + "/" + p)
            queue = raw_path.split("/")
            resolved = []
            link_count = 0
            while queue:
                part = queue.pop(0)
                if not part or part == ".":
                    continue
                if part == "..":
                    if resolved:
                        resolved.pop()
                    continue
                cand = "/" + "/".join(resolved + [part])
                try:
                    st = _posix_lstat(cand)
                except _OSError:
                    resolved.append(part)
                    continue
                if (st.st_mode & 0o170000) == 0o120000:
                    link_count += 1
                    if link_count > 40:
                        raise _PermError("Symlink loop rejected by sandbox.")
                    try:
                        target = _posix_readlink(cand)
                    except _OSError:
                        raise _PermError("Unreadable symlink rejected by sandbox.")
                    if target.startswith("/"):
                        resolved = []
                    queue = target.split("/") + queue
                else:
                    resolved.append(part)
            return "/" + "/".join(resolved)

    def _audit_within(path_norm, root_norm):
        if path_norm == root_norm:
            return True
        prefix = root_norm if root_norm.endswith(_sep_char) else (root_norm + _sep_char)
        return path_norm.startswith(prefix)

    # Build strictly IMMUTABLE policy sets/tuples using _audit_norm_path before installing audit hook
    out_dir_norm = _audit_norm_path(output_dir)
    read_prefixes_list = [
        _audit_norm_path(inputs_dir),
        out_dir_norm,
        _audit_norm_path(script_path),
        _audit_norm_path(sys.prefix),
        _audit_norm_path(sys.base_prefix),
        _audit_norm_path(sys.exec_prefix),
        _audit_norm_path(sys.base_exec_prefix),
        _audit_norm_path(os.path.dirname(os.__file__)),
    ]
    for p in sys.path:
        if p:
            try:
                read_prefixes_list.append(_audit_norm_path(p))
            except _Exception:
                pass
    if not _IS_WIN:
        read_prefixes_list.append("/dev/null")
        read_prefixes_list.append("/proc/self/status")

    allowed_read_prefixes = tuple(dict.fromkeys(read_prefixes_list))

    blocked_modules = frozenset((
        "pip",
        "ensurepip",
        "uv",
        "subprocess",
        "_posixsubprocess",
        "socket",
        "_socket",
        "ssl",
        "_ssl",
        "http",
        "urllib",
        "httpx",
        "requests",
        "urllib3",
        "aiohttp",
        "ftplib",
        "smtplib",
        "poplib",
        "imaplib",
        "nntplib",
        "telnetlib",
        "multiprocessing",
        "ctypes",
        "_ctypes",
        "cffi",
        "webbrowser",
        "winreg",
        "_winapi",
        "msvcrt",
        "sqlite3",
        "_sqlite3",
        "dbm",
        "_dbm",
        "_gdbm",
        "shelve",
        "pty",
        "fcntl",
        "termios",
    ))

    blocked_event_prefixes = (
        "socket.",
        "http.",
        "urllib.",
        "ftplib.",
        "smtplib.",
        "poplib.",
        "imaplib.",
        "nntplib.",
        "telnetlib.",
        "ssl.",
        "webbrowser.",
        "winreg.",
        "sqlite3.",
        "ctypes.",
    )

    blocked_events = frozenset((
        "subprocess.Popen",
        "os.system",
        "os.posix_spawn",
        "os.spawn",
        "os.fork",
        "os.forkpty",
        "os.exec",
        "os.startfile",
        "os.symlink",
        "os.link",
        "sys.setprofile",
        "sys._getframe",
        "sys._current_frames",
        "gc.get_objects",
        "gc.get_referents",
        "gc.get_referrers",
        "pty.fork",
    ))

    write_flags = (
        getattr(os, "O_WRONLY", 1)
        | getattr(os, "O_RDWR", 2)
        | getattr(os, "O_CREAT", 64)
        | getattr(os, "O_TRUNC", 512)
        | getattr(os, "O_APPEND", 1024)
    )

    def _is_allowed_read(path_str):
        norm = _audit_norm_path(path_str)
        for prefix in allowed_read_prefixes:
            if _audit_within(norm, prefix):
                return True
        return False

    def _is_allowed_write(path_str):
        return _audit_within(_audit_norm_path(path_str), out_dir_norm)

    def _coerce_path(raw):
        if raw is None or (_isinstance(raw, _int) and not _isinstance(raw, _bool)):
            return None
        if _isinstance(raw, _str):
            return raw
        if _isinstance(raw, _bytes):
            return raw.decode("utf-8", errors="replace")
        try:
            coerced = _fspath_builtin(raw)
        except _Exception:
            raise _PermError("Path coercion failed; access denied by sandbox.")
        if _isinstance(coerced, _str):
            return coerced
        if _isinstance(coerced, _bytes):
            return coerced.decode("utf-8", errors="replace")
        raise _PermError("Unsupported path object; access denied by sandbox.")

    def _audit_hook(event, args):
        if event in blocked_events or event.startswith(blocked_event_prefixes):
            if event in ("os.symlink", "os.link"):
                raise _PermError("Symlinks and hard links are prohibited in the isolated research executor.")
            if event.startswith("sqlite3."):
                raise _PermError("Direct SQLite database access is strictly disabled in the isolated research executor.")
            if event.startswith(("socket.", "http.", "urllib.", "ftplib.", "smtplib.", "poplib.", "imaplib.", "nntplib.", "telnetlib.", "ssl.", "webbrowser.")):
                raise _PermError("Network access is strictly disabled in the isolated research executor.")
            raise _PermError("Subprocess execution, frame introspection, and dynamic native calls are strictly disabled in the isolated research executor.")

        if event == "import":
            mod = args[0] if args else ""
            if _isinstance(mod, _str):
                root_mod = mod.split(".", 1)[0]
                if root_mod in blocked_modules:
                    raise _PermError(
                        f"Module '{root_mod}' is disabled in the isolated research executor (network, subprocess, direct DB, and dynamic installs are prohibited)."
                    )
            return

        if event == "open":
            path_str = _coerce_path(args[0] if _len(args) > 0 else None)
            if path_str is None:
                return
            mode = args[1] if _len(args) > 1 else "r"
            flags = args[2] if _len(args) > 2 else 0
            is_write = False
            if _isinstance(mode, _str) and ("w" in mode or "a" in mode or "x" in mode or "+" in mode):
                is_write = True
            if _isinstance(flags, _int) and (flags & write_flags) != 0:
                is_write = True
            if is_write:
                if not _is_allowed_write(path_str):
                    raise _PermError("Write access is restricted exclusively to the isolated output directory.")
            else:
                if not _is_allowed_read(path_str):
                    raise _PermError("Read access outside authorized read-only inputs is prohibited.")
            return

        if event in ("os.listdir", "os.scandir"):
            path_str = _coerce_path(args[0] if _len(args) > 0 else None)
            if path_str is None:
                path_str = _getcwd_builtin()
            if not _is_allowed_read(path_str):
                raise _PermError("Directory inspection outside authorized directories is prohibited.")
            return

        if event in ("os.remove", "os.unlink", "os.rmdir", "os.mkdir", "os.chmod", "os.chown", "os.truncate"):
            path_str = _coerce_path(args[0] if _len(args) > 0 else None)
            if path_str is not None:
                norm = _audit_norm_path(path_str)
                if not _audit_within(norm, out_dir_norm) or (event in ("os.rmdir", "os.remove", "os.unlink") and norm == out_dir_norm):
                    raise _PermError("Filesystem mutation outside the isolated output directory is prohibited.")
            return

        if event in ("os.rename", "os.replace", "shutil.copyfile", "shutil.move"):
            for idx in (0, 1):
                if idx < _len(args):
                    path_str = _coerce_path(args[idx])
                    if path_str is not None and not _is_allowed_write(path_str):
                        raise _PermError("Filesystem rename/move outside the isolated output directory is prohibited.")
            return

        if event == "shutil.rmtree":
            path_str = _coerce_path(args[0] if _len(args) > 0 else None)
            if path_str is not None:
                norm = _audit_norm_path(path_str)
                if not _audit_within(norm, out_dir_norm) or norm == out_dir_norm:
                    raise _PermError("Recursive delete outside the isolated output directory is prohibited.")
            return

    os.chdir(output_dir)
    # Purge privileged setup modules & any cached native handles from sys.modules before installing the audit hook
    _shutil_mod = sys.modules.get("shutil")
    if _shutil_mod is not None and hasattr(_shutil_mod, "_winapi"):
        setattr(_shutil_mod, "_winapi", None)
    for _mod_name in list(sys.modules.keys()):
        _root = _mod_name.split(".", 1)[0]
        if _root in ("ctypes", "_ctypes", "_winapi", "msvcrt", "resource", "signal"):
            sys.modules.pop(_mod_name, None)
    sys.addaudithook(_audit_hook)


def _exec_user_script(user_code, inputs_dir, output_dir, manifest_data, redactions):
    def load_roi_volume():
        vol_info = manifest_data.get("volumeFile")
        if not vol_info:
            return None
        vol_path = os.path.join(inputs_dir, vol_info["relativePath"])
        if _preloaded_np is None:
            with open(vol_path, "rb") as vf:
                return vf.read()
        dtype_map = {
            "int16": _preloaded_np.int16,
            "uint16": _preloaded_np.uint16,
            "float32": _preloaded_np.float32,
            "uint8": _preloaded_np.uint8,
            "int8": _preloaded_np.int8,
        }
        dt = dtype_map.get(vol_info["dtype"], _preloaded_np.int16)
        arr = _preloaded_np.fromfile(vol_path, dtype=dt)
        shape_zyx = tuple(vol_info["shapeZYX"])
        return arr.reshape(shape_zyx)

    def load_roi_mask(segment_id):
        for seg in manifest_data.get("segments", []):
            if seg.get("segmentId") == segment_id:
                mpath = os.path.join(inputs_dir, seg["maskFile"])
                if _preloaded_np is None:
                    with open(mpath, "rb") as mf:
                        return mf.read()
                arr = _preloaded_np.fromfile(mpath, dtype=_preloaded_np.uint8)
                return arr.reshape(tuple(seg["shapeZYX"]))
        raise KeyError(f"Authorized segment '{segment_id}' not found in staged inputs.")

    script_globals = {
        "__name__": "__main__",
        "__file__": "<research_script>",
        "MS_INPUT_DIR": inputs_dir,
        "MS_OUTPUT_DIR": output_dir,
        "MS_MANIFEST": manifest_data,
        "load_roi_volume": load_roi_volume,
        "load_roi_mask": load_roi_mask,
    }

    try:
        compiled = compile(user_code, "<research_script>", "exec")
        exec(compiled, script_globals, script_globals)
        result_path = os.path.join(output_dir, "result.json")
        if not os.path.exists(result_path) and callable(script_globals.get("run")):
            returned = script_globals["run"]({
                "manifest": manifest_data,
                "input_dir": inputs_dir,
                "output_dir": output_dir,
                "load_roi_volume": load_roi_volume,
                "load_roi_mask": load_roi_mask,
            })
            if isinstance(returned, dict):
                with open(result_path, "w", encoding="utf-8") as rfh:
                    json.dump(returned, rfh)
        return 0
    except MemoryError:
        sys.stderr.write(f"{_LIMIT_MARKER}MEMORY_LIMIT_EXCEEDED\\n")
        sys.stderr.flush()
        return 137
    except PermissionError as exc:
        msg = _sanitize_text(str(exc), redactions)
        sys.stderr.write(f"{_DENIED_MARKER}{msg}\\n")
        sys.stderr.flush()
        return 126
    except OSError as exc:
        if getattr(exc, "errno", None) == getattr(errno, "EFBIG", 27) or "file too large" in str(exc).lower():
            sys.stderr.write(f"{_LIMIT_MARKER}OUTPUT_LIMIT_EXCEEDED\\n")
            sys.stderr.flush()
            return 153
        msg = _sanitize_text(f"{type(exc).__name__}: {exc}", redactions)
        sys.stderr.write(msg + "\\n")
        sys.stderr.flush()
        return 1
    except SystemExit as exc:
        code = exc.code
        if code is None:
            return 0
        if isinstance(code, int):
            return code
        sys.stderr.write(_sanitize_text(str(code), redactions) + "\\n")
        return 1
    except Exception as exc:
        msg = _sanitize_text(f"{type(exc).__name__}: {exc}", redactions)
        sys.stderr.write(msg + "\\n")
        sys.stderr.flush()
        return 1


def main():
    if len(sys.argv) < 2:
        sys.stderr.write("Sandbox runner requires config path.\\n")
        return 2

    config_path = sys.argv[1]
    with open(config_path, "r", encoding="utf-8") as fh:
        cfg = json.load(fh)

    inputs_dir = _norm_path(cfg["inputsDir"])
    output_dir = _norm_path(cfg["outputDir"])
    script_path = _norm_path(cfg["scriptPath"])
    max_memory_bytes = int(cfg["maxMemoryBytes"])
    max_duration_ms = int(cfg["maxDurationMs"])
    max_cpu_cores = float(cfg.get("maxCpuCores", 1))
    max_output_bytes = int(cfg["maxOutputBytes"])

    redactions = (
        (cfg["inputsDir"], "<input_dir>"),
        (cfg["outputDir"], "<output_dir>"),
        (cfg["scriptPath"], "<script>"),
        (inputs_dir, "<input_dir>"),
        (output_dir, "<output_dir>"),
        (script_path, "<script>"),
        (sys.prefix, "<venv>"),
        (sys.base_prefix, "<python_base>"),
    )

    with open(script_path, "r", encoding="utf-8") as sfh:
        user_code = sfh.read()

    manifest_path = os.path.join(inputs_dir, "manifest.json")
    manifest_data = {}
    if os.path.exists(manifest_path):
        with open(manifest_path, "r", encoding="utf-8") as mfh:
            manifest_data = json.load(mfh)

    # Install sandbox in a dedicated frame that returns BEFORE user code executes
    _install_sandbox(
        inputs_dir,
        output_dir,
        script_path,
        max_memory_bytes,
        max_duration_ms,
        max_cpu_cores,
        max_output_bytes,
    )
    # Remove setup helper from module globals before running user code
    globals().pop("_install_sandbox", None)

    return _exec_user_script(user_code, inputs_dir, output_dir, manifest_data, redactions)


if __name__ == "__main__":
    sys.exit(main())
`
}

function stageInputsReadOnly(params: {
  readonly inputsDir: string
  readonly request: ValidatedExecRequest
  readonly inputs: StagedResearchInputs
}): void {
  const { inputsDir, request, inputs } = params
  mkdirSync(inputsDir, { recursive: true })

  let volumeFileMeta: Record<string, unknown> | null = null
  if (
    inputs.volumeRoiBytes &&
    inputs.roiDimensionsXYZ &&
    inputs.volumeDtype
  ) {
    const volPath = join(inputsDir, "roi_volume.bin")
    writeFileSync(volPath, inputs.volumeRoiBytes)
    chmodSync(volPath, 0o444)
    const [rx, ry, rz] = inputs.roiDimensionsXYZ
    volumeFileMeta = {
      relativePath: "roi_volume.bin",
      dtype: inputs.volumeDtype,
      shapeZYX: [rz, ry, rx],
      shapeXYZ: [rx, ry, rz],
      storageOrder: "x-fastest",
      byteLength: inputs.volumeRoiBytes.byteLength,
      sha256: inputs.volumeRoiSha256 ?? sha256Bytes(inputs.volumeRoiBytes),
    }
  }

  const segmentEntries: Array<Record<string, unknown>> = []
  for (const seg of inputs.segments) {
    const safeSegFile = `roi_mask_${seg.segmentId.replaceAll(/[^A-Za-z0-9._-]/g, "_")}.bin`
    const segPath = join(inputsDir, safeSegFile)
    writeFileSync(segPath, seg.maskBytes)
    chmodSync(segPath, 0o444)
    const [rx, ry, rz] = inputs.roiDimensionsXYZ ?? [0, 0, 0]
    segmentEntries.push({
      segmentId: seg.segmentId,
      segmentNumber: seg.segmentNumber,
      label: seg.label,
      maskFile: safeSegFile,
      dtype: "uint8",
      shapeZYX: [rz, ry, rx],
      shapeXYZ: [rx, ry, rz],
      storageOrder: "x-fastest",
      byteLength: seg.maskBytes.byteLength,
      sha256: seg.maskSha256,
      logicalMaskSha256: seg.logicalMaskSha256,
    })
  }

  const manifestObj = {
    schemaVersion: 1,
    executionId: request.executionId,
    authorizationId: request.authorizationId,
    projectId: request.projectId,
    runId: request.runId,
    writeIntent: request.inputScope.writeIntent,
    expectedOutputs: request.expectedOutputs,
    allowedSegments: [...request.inputScope.allowedSegments],
    sourceVolume: inputs.sourceVolume
      ? {
          id: inputs.sourceVolume.id,
          revision: inputs.sourceVolume.revision,
          volumeDigestSha256: inputs.sourceVolumeDigestSha256,
          contentDigestSha256: inputs.sourceVolumeContentSha256,
          dtype: inputs.volumeDtype,
          intensityUnit: inputs.intensityUnit,
          ...(inputs.rescaleSlope !== undefined
            ? { rescaleSlope: inputs.rescaleSlope }
            : {}),
          ...(inputs.rescaleIntercept !== undefined
            ? { rescaleIntercept: inputs.rescaleIntercept }
            : {}),
          regularGrid: inputs.sourceGrid,
        }
      : null,
    sourceSegmentation: inputs.sourceSegmentation
      ? {
          id: inputs.sourceSegmentation.id,
          revision: inputs.sourceSegmentation.revision,
          contentDigestSha256: inputs.sourceSegmentationContentDigestSha256,
        }
      : null,
    roiIjk: inputs.roiIjk,
    roiOffsetIjk: inputs.roiOffsetIjk,
    roiDimensionsXYZ: inputs.roiDimensionsXYZ,
    roiGrid: inputs.roiGrid,
    volumeFile: volumeFileMeta,
    segments: segmentEntries,
    verifiedInputDigestSha256: inputs.verifiedInputDigestSha256,
  }

  const manifestPath = join(inputsDir, "manifest.json")
  writeFileSync(manifestPath, JSON.stringify(manifestObj, null, 2), "utf8")
  chmodSync(manifestPath, 0o444)

  if (process.platform !== "win32") {
    try {
      chmodSync(inputsDir, 0o555)
    } catch {
      // ignore if filesystem does not support POSIX dir mode
    }
  }
}

function parseCollectedOutputFromDir(params: {
  readonly outputDir: string
  readonly maxOutputBytes: number
}):
  | { readonly ok: true; readonly collected: CollectedResearchOutput }
  | {
      readonly ok: false
      readonly outcome: ExecExecutionOutcome
      readonly errorCode: string
      readonly errorMessage: string
      readonly reason: string
      readonly measuredOutputBytes: number
    } {
  const { outputDir, maxOutputBytes } = params
  const stats = measureDirectoryBytesNoSymlinks(outputDir)
  if (stats.symlinkDetected) {
    return {
      ok: false,
      outcome: "validation_rejected",
      errorCode: "PERMISSION_DENIED",
      errorMessage:
        "Symbolic link detected in isolated script output directory; all outputs rejected.",
      reason: "SYMLINK_IN_OUTPUT",
      measuredOutputBytes: stats.totalBytes,
    }
  }
  if (stats.totalBytes > maxOutputBytes) {
    return {
      ok: false,
      outcome: "limit_exceeded",
      errorCode: "LIMIT_EXCEEDED",
      errorMessage: `Script output (${stats.totalBytes} bytes) exceeded authorized maxOutputBytes limit (${maxOutputBytes} bytes).`,
      reason: "OUTPUT_LIMIT_EXCEEDED",
      measuredOutputBytes: stats.totalBytes,
    }
  }

  const resultJsonPath = join(outputDir, "result.json")
  if (!existsSync(resultJsonPath)) {
    return {
      ok: false,
      outcome: "validation_rejected",
      errorCode: "INVALID_ARGUMENT",
      errorMessage:
        "Research script exited 0 without producing output/result.json.",
      reason: "EXEC_MISSING_OUTPUT",
      measuredOutputBytes: stats.totalBytes,
    }
  }

  const rawResultBytes = new Uint8Array(readFileSync(resultJsonPath))
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(rawResultBytes).toString("utf8"))
  } catch {
    return {
      ok: false,
      outcome: "validation_rejected",
      errorCode: "INVALID_ARGUMENT",
      errorMessage: "Research script output/result.json is not valid UTF-8 JSON.",
      reason: "INVALID_OUTPUT_JSON",
      measuredOutputBytes: stats.totalBytes,
    }
  }

  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      ok: false,
      outcome: "validation_rejected",
      errorCode: "INVALID_ARGUMENT",
      errorMessage: "Research script output/result.json must be a JSON object.",
      reason: "INVALID_OUTPUT_JSON_ROOT",
      measuredOutputBytes: stats.totalBytes,
    }
  }

  if (hasLeakedPathRecursive(parsed)) {
    return {
      ok: false,
      outcome: "validation_rejected",
      errorCode: "INVALID_ARGUMENT",
      errorMessage:
        "Research script output/result.json must not contain local host filesystem paths.",
      reason: "LOCAL_PATH_IN_OUTPUT",
      measuredOutputBytes: stats.totalBytes,
    }
  }

  const record = parsed as Record<string, unknown>

  // Optional structured derived measurement
  let measurement: CollectedResearchMeasurement | null = null
  if (record.measurement !== undefined && record.measurement !== null) {
    if (typeof record.measurement !== "object" || Array.isArray(record.measurement)) {
      return {
        ok: false,
        outcome: "validation_rejected",
        errorCode: "INVALID_ARGUMENT",
        errorMessage: "result.json 'measurement' field must be an object.",
        reason: "INVALID_MEASUREMENT_OBJECT",
        measuredOutputBytes: stats.totalBytes,
      }
    }
    const m = record.measurement as Record<string, unknown>
    if (
      typeof m.measurementKind !== "string" ||
      m.measurementKind.trim().length === 0 ||
      m.data === null ||
      typeof m.data !== "object" ||
      Array.isArray(m.data)
    ) {
      return {
        ok: false,
        outcome: "validation_rejected",
        errorCode: "INVALID_ARGUMENT",
        errorMessage:
          "result.json 'measurement' requires non-empty measurementKind and object data.",
        reason: "INVALID_MEASUREMENT_FIELDS",
        measuredOutputBytes: stats.totalBytes,
      }
    }
    measurement = {
      measurementKind: m.measurementKind.trim(),
      ...(typeof m.unit === "string" && m.unit.trim() ? { unit: m.unit.trim() } : {}),
      ...(typeof m.segmentId === "string" && m.segmentId.trim()
        ? { segmentId: m.segmentId.trim() }
        : {}),
      ...(typeof m.name === "string" && m.name.trim() ? { name: m.name.trim() } : {}),
      data: m.data as Record<string, unknown>,
    }
  }

  // Optional bounded ROI binary mask candidate
  let maskCandidate: CollectedResearchMaskCandidate | null = null
  if (record.maskCandidate !== undefined && record.maskCandidate !== null) {
    if (
      typeof record.maskCandidate !== "object" ||
      Array.isArray(record.maskCandidate)
    ) {
      return {
        ok: false,
        outcome: "validation_rejected",
        errorCode: "INVALID_ARGUMENT",
        errorMessage: "result.json 'maskCandidate' field must be an object.",
        reason: "INVALID_MASK_CANDIDATE_OBJECT",
        measuredOutputBytes: stats.totalBytes,
      }
    }
    const mc = record.maskCandidate as Record<string, unknown>
    const maskFile = typeof mc.maskFile === "string" ? mc.maskFile.trim() : ""
    const targetSegmentId =
      typeof mc.targetSegmentId === "string" ? mc.targetSegmentId.trim() : ""
    if (
      !targetSegmentId ||
      !maskFile ||
      maskFile.includes("/") ||
      maskFile.includes("\\") ||
      maskFile.includes("..") ||
      isAbsolute(maskFile)
    ) {
      return {
        ok: false,
        outcome: "validation_rejected",
        errorCode: "INVALID_ARGUMENT",
        errorMessage:
          "maskCandidate requires a valid targetSegmentId and safe relative maskFile inside output/.",
        reason: "INVALID_MASK_CANDIDATE_FIELDS",
        measuredOutputBytes: stats.totalBytes,
      }
    }
    const maskDiskPath = resolve(outputDir, maskFile)
    const rel = relative(outputDir, maskDiskPath)
    if (rel.startsWith("..") || isAbsolute(rel) || !existsSync(maskDiskPath)) {
      return {
        ok: false,
        outcome: "validation_rejected",
        errorCode: "INVALID_ARGUMENT",
        errorMessage: `maskCandidate file "${maskFile}" does not exist inside output/.`,
        reason: "MASK_FILE_NOT_FOUND",
        measuredOutputBytes: stats.totalBytes,
      }
    }
    const lst = lstatSync(maskDiskPath)
    if (lst.isSymbolicLink() || !lst.isFile()) {
      return {
        ok: false,
        outcome: "validation_rejected",
        errorCode: "PERMISSION_DENIED",
        errorMessage: "maskCandidate file must be a regular non-symlink file.",
        reason: "INVALID_MASK_FILE_TYPE",
        measuredOutputBytes: stats.totalBytes,
      }
    }
    const dims = mc.dimensionsXYZ
    if (
      !Array.isArray(dims) ||
      dims.length !== 3 ||
      !dims.every((v) => typeof v === "number" && Number.isInteger(v) && v >= 1)
    ) {
      return {
        ok: false,
        outcome: "validation_rejected",
        errorCode: "INVALID_ARGUMENT",
        errorMessage: "maskCandidate.dimensionsXYZ must be [rx, ry, rz] positive integers.",
        reason: "INVALID_MASK_DIMENSIONS",
        measuredOutputBytes: stats.totalBytes,
      }
    }
    const rawOffset = mc.offsetIjk ?? [0, 0, 0]
    if (
      !Array.isArray(rawOffset) ||
      rawOffset.length !== 3 ||
      !rawOffset.every(
        (v) => typeof v === "number" && Number.isInteger(v) && v >= 0,
      )
    ) {
      return {
        ok: false,
        outcome: "validation_rejected",
        errorCode: "INVALID_ARGUMENT",
        errorMessage: "maskCandidate.offsetIjk must be [ox, oy, oz] non-negative integers.",
        reason: "INVALID_MASK_OFFSET",
        measuredOutputBytes: stats.totalBytes,
      }
    }
    const fmt = mc.format === "bitpacked" ? "bitpacked" : "raw-u8"
    const dtype = mc.dtype === undefined || mc.dtype === "uint8" ? "uint8" : null
    if (!dtype) {
      return {
        ok: false,
        outcome: "validation_rejected",
        errorCode: "INVALID_ARGUMENT",
        errorMessage: `Unsupported maskCandidate.dtype "${String(mc.dtype)}"; binary masks require "uint8".`,
        reason: "UNSUPPORTED_MASK_DTYPE",
        measuredOutputBytes: stats.totalBytes,
      }
    }
    let expectedHead: { id: string; revision: number } | undefined
    if (mc.expectedHead && typeof mc.expectedHead === "object") {
      const eh = mc.expectedHead as { id?: unknown; revision?: unknown }
      if (
        typeof eh.id === "string" &&
        eh.id.trim().length > 0 &&
        typeof eh.revision === "number" &&
        Number.isInteger(eh.revision) &&
        eh.revision >= 1
      ) {
        expectedHead = { id: eh.id.trim(), revision: eh.revision }
      }
    }
    const maskBytes = new Uint8Array(readFileSync(maskDiskPath))
    maskCandidate = {
      targetSegmentId,
      maskBytes,
      maskFileName: maskFile,
      format: fmt,
      dtype: "uint8",
      dimensionsXYZ: [dims[0], dims[1], dims[2]],
      offsetIjk: [rawOffset[0], rawOffset[1], rawOffset[2]],
      ...(typeof mc.draftId === "string" && mc.draftId.trim()
        ? { draftId: mc.draftId.trim() }
        : {}),
      ...(expectedHead ? { expectedHead } : {}),
      ...(typeof mc.targetSegmentNumber === "number" &&
      Number.isInteger(mc.targetSegmentNumber) &&
      mc.targetSegmentNumber >= 1
        ? { targetSegmentNumber: mc.targetSegmentNumber }
        : {}),
      ...(typeof mc.targetSegmentLabel === "string" &&
      mc.targetSegmentLabel.trim()
        ? { targetSegmentLabel: mc.targetSegmentLabel.trim() }
        : {}),
      ...(typeof mc.name === "string" && mc.name.trim()
        ? { name: mc.name.trim() }
        : {}),
    }
  }

  // Extract clean summary record for persistence in research_exec_receipts
  const summarySource =
    record.summary &&
    typeof record.summary === "object" &&
    !Array.isArray(record.summary)
      ? (record.summary as Record<string, unknown>)
      : record.metrics &&
          typeof record.metrics === "object" &&
          !Array.isArray(record.metrics)
        ? (record.metrics as Record<string, unknown>)
        : record

  const cleanSummary: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(summarySource)) {
    if (k === "maskCandidate" || k === "measurement") continue
    cleanSummary[k] = v
  }

  // Validate summary strictly against SafeRunParamsSchema BEFORE returning ok: true
  // so forbidden secret-like keys or invalid structures never crash receipt persistence (B6)
  const safeSummaryParsed = SafeRunParamsSchema.safeParse(cleanSummary)
  if (!safeSummaryParsed.success) {
    return {
      ok: false,
      outcome: "validation_rejected",
      errorCode: "INVALID_ARGUMENT",
      errorMessage:
        "Research script output summary failed safe parameter schema validation (forbidden secret-like key or unsupported value).",
      reason: "INVALID_SUMMARY_SCHEMA",
      measuredOutputBytes: stats.totalBytes,
    }
  }

  return {
    ok: true,
    collected: {
      summary: safeSummaryParsed.data,
      measurement,
      maskCandidate,
      rawResultBytes,
      totalOutputBytes: stats.totalBytes,
    },
  }
}

export class IsolatedPythonResearchExecutorAdapter
  implements ResearchExecutorAdapter
{
  private readonly options: IsolatedPythonExecutorOptions
  private readonly runtimeName: string
  private readonly monitorIntervalMs: number
  private cachedLinuxUnshareNet: boolean | null = null
  private cachedPythonVersionByExe = new Map<string, string>()

  constructor(options?: IsolatedPythonExecutorOptions) {
    this.options = options ?? {}
    this.runtimeName = options?.runtimeName ?? DEFAULT_RUNTIME_NAME
    this.monitorIntervalMs = Math.max(
      15,
      Math.trunc(options?.monitorIntervalMs ?? DEFAULT_MONITOR_INTERVAL_MS),
    )
  }

  private probeLinuxUnshareNet(): boolean {
    if (process.platform !== "linux") return false
    if (this.cachedLinuxUnshareNet !== null) {
      return this.cachedLinuxUnshareNet
    }
    try {
      const res = spawnSync(
        "unshare",
        ["--user", "--map-root-user", "--net", "--", "true"],
        { stdio: "ignore", timeout: 1500 },
      )
      this.cachedLinuxUnshareNet = res.status === 0
    } catch {
      this.cachedLinuxUnshareNet = false
    }
    return this.cachedLinuxUnshareNet
  }

  resolvePreparedUvEnvironment(): ResolvedUvEnvironment | null {
    const repoRoot = findRepoRoot()
    const explicitDir =
      this.options.uvProjectDir ??
      process.env.MS_RESEARCH_UV_PROJECT_DIR?.trim()
    const candidateDirs = explicitDir
      ? [resolve(explicitDir)]
      : [
          resolve(repoRoot, "packages", "sdk-python"),
          resolve(repoRoot, "engine", "spatial"),
        ]

    for (const dir of candidateDirs) {
      const lockfilePath = this.options.lockfilePath
        ? resolve(this.options.lockfilePath)
        : resolve(dir, "uv.lock")
      const pythonExecutable = this.options.pythonExecutable
        ? resolve(this.options.pythonExecutable)
        : resolveVenvPythonPath(dir)

      if (!existsSync(lockfilePath) || !existsSync(pythonExecutable)) {
        continue
      }
      try {
        const lockBytes = readFileSync(lockfilePath)
        const lockfileSha256 = sha256Bytes(lockBytes)
        let pythonVersion = this.cachedPythonVersionByExe.get(pythonExecutable)
        if (!pythonVersion) {
          pythonVersion = parsePythonVersionFromVenv(dir, pythonExecutable)
          this.cachedPythonVersionByExe.set(pythonExecutable, pythonVersion)
        }
        const packagesSummary = parsePackagesSummaryFromUvLock(
          lockBytes.toString("utf8"),
        )
        return {
          uvProjectDir: dir,
          pythonExecutable,
          lockfilePath,
          lockfileSha256,
          pythonVersion,
          packagesSummary,
          environmentLock: {
            runtimeName: this.runtimeName,
            lockfileSha256,
            pythonVersion,
            packagesSummary,
          },
        }
      } catch {
        continue
      }
    }
    return null
  }

  async checkAvailability(): Promise<ExecExecutorAvailabilityResult> {
    await Promise.resolve()
    const platform = process.platform

    if (this.options.forceUnavailableReason) {
      return {
        available: false,
        sandboxKind: "unavailable",
        platform,
        enforcedControls: [],
        unsupportedControls: ["executor-disabled"],
        environmentLock: null,
        reason: sanitizePublicMessage(
          this.options.forceUnavailableReason,
          "Isolated research Python executor is unavailable; only code draft inspection and export are permitted.",
        ),
      }
    }

    const env = this.resolvePreparedUvEnvironment()
    if (!env) {
      return {
        available: false,
        sandboxKind: "unavailable",
        platform,
        enforcedControls: [],
        unsupportedControls: ["uv-locked-env-missing"],
        environmentLock: null,
        reason:
          "Pre-synced locked uv Python research environment (.venv + uv.lock) is not prepared on this host; only code draft viewing and export are permitted.",
      }
    }

    if (platform === "linux") {
      const hasUnshareNet = this.probeLinuxUnshareNet()
      if (this.options.requireOsNetworkNamespace && !hasUnshareNet) {
        return {
          available: false,
          sandboxKind: "unavailable",
          platform,
          enforcedControls: [
            "uv-locked-env-sha256",
            "python-isolated-mode",
            "posix-rlimit-cpu-fsize",
            "readonly-staged-inputs",
            "scrubbed-environment",
            "python-audit-hook-no-network-no-subprocess",
          ],
          unsupportedControls: ["linux-net-namespace-unshare"],
          environmentLock: env.environmentLock,
          reason:
            "OS kernel network namespace (unshare --user --net) is not permitted in this Linux environment; execution is disabled while code draft viewing and export remain available.",
        }
      }

      return {
        available: true,
        sandboxKind: hasUnshareNet
          ? "linux-unshare-uv-sandbox"
          : "linux-rlimit-uv-sandbox",
        platform,
        enforcedControls: [
          "uv-locked-env-sha256",
          "python-isolated-mode",
          ...(hasUnshareNet ? ["linux-net-namespace-unshare"] : []),
          "posix-rlimit-cpu-fsize",
          "host-rss-memory-watchdog",
          "host-wall-clock-timeout",
          "host-output-byte-quota",
          "readonly-staged-inputs",
          "scrubbed-environment",
          "python-audit-hook-no-network-no-subprocess",
          "python-audit-hook-fs-confinement",
          "process-group-tree-kill",
        ],
        unsupportedControls: hasUnshareNet
          ? ["kernel-mount-namespace"]
          : ["linux-net-namespace-unshare", "kernel-mount-namespace"],
        environmentLock: env.environmentLock,
      }
    }

    if (platform === "win32") {
      if (this.options.requireOsNetworkNamespace) {
        return {
          available: false,
          sandboxKind: "unavailable",
          platform,
          enforcedControls: [
            "uv-locked-env-sha256",
            "python-isolated-mode",
            "windows-job-object-memory-and-single-process",
            "readonly-staged-inputs",
            "scrubbed-environment",
            "python-audit-hook-no-network-no-subprocess",
          ],
          unsupportedControls: ["os-network-namespace", "kernel-mount-namespace"],
          environmentLock: env.environmentLock,
          reason:
            "OS kernel network namespace isolation is not available on Windows; strict-namespace mode refuses execution while code draft viewing and export remain available.",
        }
      }

      return {
        available: true,
        sandboxKind: "windows-process-uv-sandbox",
        platform,
        enforcedControls: [
          "uv-locked-env-sha256",
          "python-isolated-mode",
          "windows-job-object-memory-and-single-process",
          "windows-memory-watchdog",
          "host-wall-clock-timeout",
          "host-output-byte-quota",
          "readonly-staged-inputs",
          "scrubbed-environment",
          "python-audit-hook-no-network-no-subprocess",
          "python-audit-hook-fs-confinement",
          "windows-process-tree-kill",
        ],
        unsupportedControls: [
          "os-network-namespace",
          "kernel-mount-namespace",
          "posix-rlimits",
        ],
        environmentLock: env.environmentLock,
      }
    }

    // macOS / other POSIX
    if (this.options.requireOsNetworkNamespace) {
      return {
        available: false,
        sandboxKind: "unavailable",
        platform,
        enforcedControls: [
          "uv-locked-env-sha256",
          "python-isolated-mode",
          "posix-rlimit-cpu-fsize",
          "readonly-staged-inputs",
          "scrubbed-environment",
          "python-audit-hook-no-network-no-subprocess",
        ],
        unsupportedControls: ["os-network-namespace", "kernel-mount-namespace"],
        environmentLock: env.environmentLock,
        reason: `OS kernel network namespace isolation is not available on platform "${platform}"; execution disabled while code draft viewing and export remain available.`,
      }
    }

    return {
      available: true,
      sandboxKind: `${platform}-rlimit-uv-sandbox`,
      platform,
      enforcedControls: [
        "uv-locked-env-sha256",
        "python-isolated-mode",
        "posix-rlimit-cpu-fsize",
        "host-wall-clock-timeout",
        "host-output-byte-quota",
        "readonly-staged-inputs",
        "scrubbed-environment",
        "python-audit-hook-no-network-no-subprocess",
        "python-audit-hook-fs-confinement",
        "process-group-tree-kill",
      ],
      unsupportedControls: ["os-network-namespace", "kernel-mount-namespace"],
      environmentLock: env.environmentLock,
    }
  }

  async execute(
    request: ValidatedExecRequest,
    options?: {
      readonly signal?: AbortSignal
      readonly dataBridge?: ExecDataStageBridge
    },
  ): Promise<ExecAdapterResult> {
    const startMs = Date.now()
    const probe = await this.checkAvailability()
    if (!probe.available) {
      throw new CoreStoreError(
        "WORKER_UNAVAILABLE",
        probe.reason ??
          "Isolated research Python executor is unavailable; execution refused.",
        {
          retryable: true,
          details: {
            reason: "EXEC_EXECUTOR_UNAVAILABLE",
            sandboxKind: probe.sandboxKind,
          },
        },
      )
    }

    const uvEnv = this.resolvePreparedUvEnvironment()
    if (!uvEnv) {
      throw new CoreStoreError(
        "WORKER_UNAVAILABLE",
        "Pre-synced locked uv Python research environment became unavailable.",
        {
          retryable: true,
          details: { reason: "EXEC_EXECUTOR_UNAVAILABLE" },
        },
      )
    }

    // Verify exact uv.lock SHA-256 against cryptographically bound request.environmentLock
    if (request.environmentLock.lockfileSha256 !== uvEnv.lockfileSha256) {
      const summary = {
        outcome: "failed" as const,
        reason: "LOCKFILE_DIGEST_MISMATCH",
        expectedLockfileSha256: uvEnv.lockfileSha256,
        requestedLockfileSha256: request.environmentLock.lockfileSha256,
        tempCleanedUp: true,
      }
      return {
        ok: false,
        outcome: "failed",
        sandboxKind: probe.sandboxKind,
        exitCode: 126,
        durationMs: Math.max(1, Date.now() - startMs),
        outputDigestSha256: null,
        outputByteLength: 0,
        summary,
        outputArtifacts: [],
        errorCode: "PERMISSION_DENIED",
        errorMessage:
          "Requested environmentLock.lockfileSha256 does not match the prepared locked uv.lock digest on this host.",
      }
    }

    if (options?.signal?.aborted) {
      return {
        ok: false,
        outcome: "cancelled",
        sandboxKind: probe.sandboxKind,
        exitCode: 130,
        durationMs: Math.max(1, Date.now() - startMs),
        outputDigestSha256: null,
        outputByteLength: 0,
        summary: {
          outcome: "cancelled",
          reason: "CANCELLED_BEFORE_START",
          tempCleanedUp: true,
        },
        outputArtifacts: [],
        errorCode: "CANCELLED",
        errorMessage: "Research Python execution was cancelled before start.",
      }
    }

    const stagingRoot = options?.dataBridge?.stagingBaseDir ?? tmpdir()
    mkdirSync(stagingRoot, { recursive: true })
    const execDir = resolve(stagingRoot, `exec-${request.executionId}`)
    const inputsDir = join(execDir, "inputs")
    const outputDir = join(execDir, "output")
    const tmpSubDir = join(outputDir, "_tmp")
    const runtimeDir = join(execDir, "runtime")

    let child: ChildProcess | null = null
    const getChild = (): ChildProcess | null => child
    let wallTimer: ReturnType<typeof setTimeout> | null = null
    let monitorTimer: ReturnType<typeof setInterval> | null = null
    let aborted = false
    let timedOut = false
    let limitExceededKind: "output" | "memory" | null = null
    let limitExceededDetail = ""

    const cleanupTimers = (): void => {
      if (wallTimer) {
        clearTimeout(wallTimer)
        wallTimer = null
      }
      if (monitorTimer) {
        clearInterval(monitorTimer)
        monitorTimer = null
      }
    }

    const onAbort = (): void => {
      aborted = true
      if (child) {
        terminateProcessTree(child)
      }
    }
    options?.signal?.addEventListener("abort", onAbort, { once: true })

    try {
      mkdirSync(inputsDir, { recursive: true })
      mkdirSync(outputDir, { recursive: true })
      mkdirSync(tmpSubDir, { recursive: true })
      mkdirSync(runtimeDir, { recursive: true })

      // 1. Stage ONLY authorized ROI inputs strictly read-only via Core data bridge
      let stagedInputs: StagedResearchInputs
      if (options?.dataBridge) {
        stagedInputs = await options.dataBridge.readAuthorizedInputs()
      } else {
        stagedInputs = {
          sourceVolume: null,
          sourceVolumeDigestSha256: null,
          sourceVolumeContentSha256: null,
          sourceGrid: null,
          intensityUnit: null,
          volumeDtype: null,
          sourceSegmentation: null,
          sourceSegmentationContentDigestSha256: null,
          roiIjk: request.inputScope.roiBoundsIjk ?? null,
          roiOffsetIjk: null,
          roiDimensionsXYZ: null,
          roiGrid: null,
          volumeRoiBytes: null,
          volumeRoiSha256: null,
          segments: [],
          verifiedInputDigestSha256: sha256CanonicalJson({
            version: 1,
            inputRevisions: request.inputScope.inputRevisions,
            allowedSegments: request.inputScope.allowedSegments,
          }),
        }
      }

      if (aborted) {
        return {
          ok: false,
          outcome: "cancelled",
          sandboxKind: probe.sandboxKind,
          exitCode: 130,
          durationMs: Math.max(1, Date.now() - startMs),
          outputDigestSha256: null,
          outputByteLength: 0,
          summary: {
            outcome: "cancelled",
            reason: "CANCELLED_DURING_STAGING",
            tempCleanedUp: true,
          },
          outputArtifacts: [],
          errorCode: "CANCELLED",
          errorMessage:
            "Research Python execution was cancelled during input staging.",
        }
      }

      stageInputsReadOnly({
        inputsDir,
        request,
        inputs: stagedInputs,
      })

      // 2. Write read-only sandbox runner, config, and user script
      const runnerPath = join(runtimeDir, "_sandbox_runner.py")
      const userScriptPath = join(runtimeDir, "user_script.py")
      const configPath = join(runtimeDir, "config.json")

      writeFileSync(userScriptPath, request.codeSource, "utf8")
      writeFileSync(runnerPath, buildPythonSandboxRunnerSource(), "utf8")
      writeFileSync(
        configPath,
        JSON.stringify(
          {
            inputsDir: realpathSync(inputsDir),
            outputDir: realpathSync(outputDir),
            scriptPath: realpathSync(userScriptPath),
            maxMemoryBytes: request.resourceBudget.maxMemoryBytes,
            maxDurationMs: request.resourceBudget.maxDurationMs,
            maxCpuCores: request.resourceBudget.maxCpuCores,
            maxOutputBytes: request.resourceBudget.maxOutputBytes,
          },
          null,
          2,
        ),
        "utf8",
      )
      chmodSync(userScriptPath, 0o444)
      chmodSync(runnerPath, 0o444)
      chmodSync(configPath, 0o444)
      if (process.platform !== "win32") {
        try {
          chmodSync(runtimeDir, 0o555)
        } catch {
          // ignore
        }
      }

      // 3. Build command & scrubbed environment
      const useLinuxUnshare =
        process.platform === "linux" &&
        probe.sandboxKind === "linux-unshare-uv-sandbox"
      const spawnCommand = useLinuxUnshare ? "unshare" : uvEnv.pythonExecutable
      const spawnArgs = useLinuxUnshare
        ? [
            "--user",
            "--map-root-user",
            "--net",
            "--",
            uvEnv.pythonExecutable,
            "-I",
            runnerPath,
            configPath,
          ]
        : ["-I", runnerPath, configPath]

      const childEnv = buildScrubbedChildEnv({
        inputsDir: realpathSync(inputsDir),
        outputDir: realpathSync(outputDir),
        tmpDir: realpathSync(tmpSubDir),
        writeIntent: request.inputScope.writeIntent,
        maxOutputBytes: request.resourceBudget.maxOutputBytes,
        maxCpuCores: request.resourceBudget.maxCpuCores,
      })

      // 4. Spawn isolated Python subprocess with wall-clock, output-byte, and RSS watchdogs
      let stderrCaptured = ""
      let stdoutCaptured = ""
      const appendCapped = (buf: string, chunk: Buffer): string => {
        if (buf.length >= MAX_STDIO_CAPTURE_BYTES) return buf
        const next = buf + chunk.toString("utf8")
        return next.length > MAX_STDIO_CAPTURE_BYTES
          ? next.slice(0, MAX_STDIO_CAPTURE_BYTES)
          : next
      }

      const exitResult = await new Promise<{
        readonly code: number | null
        readonly signal: NodeJS.Signals | null
        readonly spawnError: Error | null
      }>((resolveExit) => {
        let settled = false
        const finish = (res: {
          readonly code: number | null
          readonly signal: NodeJS.Signals | null
          readonly spawnError: Error | null
        }): void => {
          if (settled) return
          settled = true
          cleanupTimers()
          resolveExit(res)
        }

        const proc = spawn(spawnCommand, spawnArgs, {
          cwd: outputDir,
          env: childEnv,
          stdio: ["ignore", "pipe", "pipe"],
          detached: process.platform !== "win32",
          windowsHide: true,
        })
        child = proc

        proc.stdout?.on("data", (chunk: Buffer) => {
          stdoutCaptured = appendCapped(stdoutCaptured, chunk)
        })
        proc.stderr?.on("data", (chunk: Buffer) => {
          stderrCaptured = appendCapped(stderrCaptured, chunk)
        })

        proc.on("error", (err) => {
          finish({ code: null, signal: null, spawnError: err })
        })

        proc.on("close", (code, sig) => {
          finish({ code, signal: sig, spawnError: null })
        })

        if (aborted) {
          terminateProcessTree(proc)
          return
        }

        if (proc.pid && this.options.onProcessStarted) {
          void Promise.resolve(
            this.options.onProcessStarted({
              executionId: request.executionId,
              authorizationId: request.authorizationId,
              pid: proc.pid,
              stagingDir: execDir,
            }),
          ).catch(() => {
            // ignore test hook errors
          })
        }

        wallTimer = setTimeout(() => {
          timedOut = true
          terminateProcessTree(proc)
        }, request.resourceBudget.maxDurationMs)

        monitorTimer = setInterval(() => {
          if (settled || aborted || timedOut || limitExceededKind !== null) {
            return
          }
          const dirStats = measureDirectoryBytesNoSymlinks(outputDir)
          if (dirStats.totalBytes > request.resourceBudget.maxOutputBytes) {
            limitExceededKind = "output"
            limitExceededDetail = `Output bytes (${dirStats.totalBytes}) exceeded authorized maxOutputBytes (${request.resourceBudget.maxOutputBytes}).`
            terminateProcessTree(proc)
            return
          }
          if (proc.pid && process.platform === "linux") {
            const rss = readLinuxProcessRssBytes(proc.pid)
            if (rss !== null && rss > request.resourceBudget.maxMemoryBytes) {
              limitExceededKind = "memory"
              limitExceededDetail = `Process RSS memory (${rss} bytes) exceeded authorized maxMemoryBytes (${request.resourceBudget.maxMemoryBytes} bytes).`
              terminateProcessTree(proc)
            }
          }
        }, this.monitorIntervalMs)
      })

      const durationMs = Math.max(1, Date.now() - startMs)

      if (exitResult.spawnError) {
        return {
          ok: false,
          outcome: "failed",
          sandboxKind: probe.sandboxKind,
          exitCode: -1,
          durationMs,
          outputDigestSha256: null,
          outputByteLength: 0,
          summary: {
            outcome: "failed",
            reason: "SPAWN_FAILED",
            tempCleanedUp: true,
          },
          outputArtifacts: [],
          errorCode: "WORKER_FAILED",
          errorMessage: sanitizePublicMessage(
            exitResult.spawnError.message,
            "Failed to spawn isolated Python research process.",
          ),
        }
      }

      // 5. Map deterministic termination states (cancelled, timed_out, limit_exceeded, non-zero exit)
      if (aborted) {
        return {
          ok: false,
          outcome: "cancelled",
          sandboxKind: probe.sandboxKind,
          exitCode: 130,
          durationMs,
          outputDigestSha256: null,
          outputByteLength: 0,
          summary: {
            outcome: "cancelled",
            reason: "CANCELLED_BY_USER",
            verifiedInputDigestSha256: stagedInputs.verifiedInputDigestSha256,
            lockfileSha256: uvEnv.lockfileSha256,
            tempCleanedUp: true,
          },
          outputArtifacts: [],
          errorCode: "CANCELLED",
          errorMessage:
            "Isolated Python research execution was actively stopped before completion; temporary outputs reclaimed.",
        }
      }

      if (timedOut) {
        return {
          ok: false,
          outcome: "timed_out",
          sandboxKind: probe.sandboxKind,
          exitCode: 124,
          durationMs,
          outputDigestSha256: null,
          outputByteLength: 0,
          summary: {
            outcome: "timed_out",
            reason: "WALL_CLOCK_TIMEOUT",
            maxDurationMs: request.resourceBudget.maxDurationMs,
            verifiedInputDigestSha256: stagedInputs.verifiedInputDigestSha256,
            lockfileSha256: uvEnv.lockfileSha256,
            tempCleanedUp: true,
          },
          outputArtifacts: [],
          errorCode: "LIMIT_EXCEEDED",
          errorMessage: `Isolated Python research execution exceeded maxDurationMs (${request.resourceBudget.maxDurationMs} ms) and was terminated; temporary outputs reclaimed.`,
        }
      }

      const isOutputLimitTermination =
        limitExceededKind === "output" ||
        exitResult.signal === "SIGXFSZ" ||
        exitResult.code === 153 ||
        stderrCaptured.includes(`${LIMIT_MARKER_PREFIX}OUTPUT_LIMIT_EXCEEDED`) ||
        stderrCaptured.toLowerCase().includes("file too large") ||
        /\berrno\s+27\b/i.test(stderrCaptured)
      const isCpuLimitTermination =
        exitResult.signal === "SIGXCPU" ||
        exitResult.code === 152 ||
        stderrCaptured.includes(`${LIMIT_MARKER_PREFIX}CPU_LIMIT_EXCEEDED`)
      const isMemoryLimitTermination =
        limitExceededKind === "memory" ||
        exitResult.code === 137 ||
        (exitResult.signal === "SIGKILL" && !aborted && !timedOut) ||
        stderrCaptured.includes(`${LIMIT_MARKER_PREFIX}MEMORY_LIMIT_EXCEEDED`)

      if (
        isOutputLimitTermination ||
        isCpuLimitTermination ||
        isMemoryLimitTermination ||
        stderrCaptured.includes(LIMIT_MARKER_PREFIX)
      ) {
        const kind = isOutputLimitTermination
          ? "output"
          : isCpuLimitTermination
            ? "cpu"
            : "memory"
        const reason =
          kind === "output"
            ? "OUTPUT_LIMIT_EXCEEDED"
            : kind === "cpu"
              ? "CPU_LIMIT_EXCEEDED"
              : "MEMORY_LIMIT_EXCEEDED"
        const msg =
          limitExceededDetail ||
          (kind === "output"
            ? `Isolated Python research execution exceeded maxOutputBytes (${request.resourceBudget.maxOutputBytes} bytes) and was terminated.`
            : kind === "cpu"
              ? "Isolated Python research execution exceeded CPU time limit and was terminated."
              : `Isolated Python research execution exceeded maxMemoryBytes (${request.resourceBudget.maxMemoryBytes} bytes) and was terminated.`)
        return {
          ok: false,
          outcome: "limit_exceeded",
          sandboxKind: probe.sandboxKind,
          exitCode:
            exitResult.code ??
            (kind === "output" ? 153 : kind === "cpu" ? 152 : 137),
          durationMs,
          outputDigestSha256: null,
          outputByteLength: 0,
          summary: {
            outcome: "limit_exceeded",
            reason,
            limitKind: kind,
            verifiedInputDigestSha256: stagedInputs.verifiedInputDigestSha256,
            lockfileSha256: uvEnv.lockfileSha256,
            tempCleanedUp: true,
          },
          outputArtifacts: [],
          errorCode: "LIMIT_EXCEEDED",
          errorMessage: sanitizePublicMessage(
            msg,
            "Isolated Python research execution exceeded authorized resource limits.",
          ),
        }
      }

      if (exitResult.code !== 0) {
        const isSandboxDenied =
          exitResult.code === 126 ||
          stderrCaptured.includes(SANDBOX_DENIED_PREFIX)
        const rawErrLine = stderrCaptured
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean)
          .pop()
        const cleanDetail = rawErrLine
          ? rawErrLine.replace(SANDBOX_DENIED_PREFIX, "").trim()
          : `Python script exited with code ${exitResult.code ?? -1}.`
        const sanitizedErr = sanitizePublicMessage(
          cleanDetail,
          "Isolated Python research script terminated with an error.",
        )
        return {
          ok: false,
          outcome: "failed",
          sandboxKind: probe.sandboxKind,
          exitCode: exitResult.code ?? -1,
          durationMs,
          outputDigestSha256: null,
          outputByteLength: 0,
          summary: {
            outcome: "failed",
            reason: isSandboxDenied ? "SANDBOX_POLICY_DENIED" : "SCRIPT_NON_ZERO_EXIT",
            exitCode: exitResult.code ?? -1,
            verifiedInputDigestSha256: stagedInputs.verifiedInputDigestSha256,
            lockfileSha256: uvEnv.lockfileSha256,
            tempCleanedUp: true,
          },
          outputArtifacts: [],
          errorCode: isSandboxDenied ? "PERMISSION_DENIED" : "WORKER_FAILED",
          errorMessage: sanitizedErr,
        }
      }

      // 6. Clean exit (0): collect, verify output quota & JSON integrity
      const parsedOut = parseCollectedOutputFromDir({
        outputDir,
        maxOutputBytes: request.resourceBudget.maxOutputBytes,
      })
      if (!parsedOut.ok) {
        return {
          ok: false,
          outcome: parsedOut.outcome,
          sandboxKind: probe.sandboxKind,
          exitCode: parsedOut.outcome === "limit_exceeded" ? 137 : 0,
          durationMs,
          outputDigestSha256: null,
          outputByteLength: 0,
          summary: {
            outcome: parsedOut.outcome,
            reason: parsedOut.reason,
            measuredOutputBytes: parsedOut.measuredOutputBytes,
            maxOutputBytes: request.resourceBudget.maxOutputBytes,
            verifiedInputDigestSha256: stagedInputs.verifiedInputDigestSha256,
            lockfileSha256: uvEnv.lockfileSha256,
            tempCleanedUp: true,
          },
          outputArtifacts: [],
          errorCode: parsedOut.errorCode,
          errorMessage: sanitizePublicMessage(
            parsedOut.errorMessage,
            "Research script output failed post-execution validation.",
          ),
        }
      }

      const collected = parsedOut.collected

      // 7. Enforce writeIntent & delegate medical outputs through Core unified validation
      let publishedArtifacts: readonly { id: string; revision: number }[] = []
      let validationSummary: Record<string, unknown> = {
        validated: true,
        writeIntent: request.inputScope.writeIntent,
      }

      if (options?.dataBridge) {
        try {
          const published =
            await options.dataBridge.validateAndPublishOutput(collected)
          publishedArtifacts = published.outputArtifacts
          validationSummary = published.validationSummary
        } catch (err) {
          const coreErr = err instanceof CoreStoreError ? err : null
          const detailsReason =
            coreErr?.details &&
            typeof coreErr.details === "object" &&
            typeof (coreErr.details as { reason?: unknown }).reason === "string"
              ? String((coreErr.details as { reason?: unknown }).reason)
              : "CORE_VALIDATION_REJECTED"
          const sanitizedMsg = sanitizePublicMessage(
            err instanceof Error
              ? err.message
              : "Research output failed Core validation.",
            "Research output failed Core validation.",
          )
          return {
            ok: false,
            outcome: "validation_rejected",
            sandboxKind: probe.sandboxKind,
            exitCode: 0,
            durationMs,
            outputDigestSha256: null,
            outputByteLength: 0,
            summary: {
              outcome: "validation_rejected",
              reason: detailsReason,
              verifiedInputDigestSha256: stagedInputs.verifiedInputDigestSha256,
              lockfileSha256: uvEnv.lockfileSha256,
              tempCleanedUp: true,
            },
            outputArtifacts: [],
            errorCode: coreErr?.code ?? "INVALID_ARGUMENT",
            errorMessage: sanitizedMsg,
          }
        }
      } else if (
        request.inputScope.writeIntent === "read_only_stats" &&
        collected.maskCandidate
      ) {
        return {
          ok: false,
          outcome: "validation_rejected",
          sandboxKind: probe.sandboxKind,
          exitCode: 0,
          durationMs,
          outputDigestSha256: null,
          outputByteLength: 0,
          summary: {
            outcome: "validation_rejected",
            reason: "EXEC_WRITE_INTENT_VIOLATION",
            tempCleanedUp: true,
          },
          outputArtifacts: [],
          errorCode: "PERMISSION_DENIED",
          errorMessage:
            'Execution card has writeIntent="read_only_stats" and cannot emit mask/draft candidate changes.',
        }
      }

      const finalSummary: Record<string, unknown> = {
        ...collected.summary,
        outcome: "succeeded",
        sandboxKind: probe.sandboxKind,
        platform: process.platform,
        lockfileSha256: uvEnv.lockfileSha256,
        verifiedInputDigestSha256: stagedInputs.verifiedInputDigestSha256,
        writeIntent: request.inputScope.writeIntent,
        validation: validationSummary,
        tempCleanedUp: true,
      }

      const outputDigestSha256 = sha256CanonicalJson({
        summary: collected.summary,
        resultBytesSha256: sha256Bytes(collected.rawResultBytes),
        maskBytesSha256: collected.maskCandidate
          ? sha256Bytes(collected.maskCandidate.maskBytes)
          : null,
        outputArtifacts: publishedArtifacts,
      })

      return {
        ok: true,
        outcome: "succeeded",
        sandboxKind: probe.sandboxKind,
        exitCode: 0,
        durationMs,
        outputDigestSha256,
        outputByteLength:
          collected.totalOutputBytes ||
          Buffer.byteLength(canonicalJsonStringify(finalSummary), "utf8"),
        summary: finalSummary,
        outputArtifacts: publishedArtifacts,
      }
    } finally {
      cleanupTimers()
      options?.signal?.removeEventListener("abort", onAbort)
      const activeChild = getChild()
      if (activeChild && activeChild.exitCode === null) {
        terminateProcessTree(activeChild)
      }
      forceRemoveTreeSync(execDir)
    }
  }
}

export function resolveDefaultResearchExecutorAdapter(): ResearchExecutorAdapter {
  const envMode = process.env.MS_RESEARCH_EXECUTOR_MODE?.trim().toLowerCase()
  if (envMode === "mock") {
    return new MockResearchExecutorAdapter({ mode: "accept" })
  }
  if (envMode === "unavailable") {
    return new IsolatedPythonResearchExecutorAdapter({
      forceUnavailableReason:
        "Isolated research Python executor is disabled via MS_RESEARCH_EXECUTOR_MODE=unavailable; only code draft viewing and export are permitted.",
    })
  }
  if (envMode === "fail_execution") {
    return new MockResearchExecutorAdapter({ mode: "fail_execution" })
  }
  if (envMode === "strict_namespace") {
    return new IsolatedPythonResearchExecutorAdapter({
      requireOsNetworkNamespace: true,
    })
  }
  return new IsolatedPythonResearchExecutorAdapter()
}
