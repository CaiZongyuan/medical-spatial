# /// script
# requires-python = ">=3.12"
# dependencies = ["numpy==2.5.5", "zstandard==0.26.0"]
# ///
"""Compare local mask checkpoints and warm, plane-wise reads of a synthetic CT."""

import argparse
import gzip
import json
import platform
import tempfile
import time
import zlib
from pathlib import Path

import numpy as np
import zstandard as zstd


def bounds(mask):
    axes = []
    for axis in range(3):
        others = tuple(i for i in range(3) if i != axis)
        occupied = np.flatnonzero(mask.any(axis=others))
        axes.append(slice(occupied[0], occupied[-1] + 1))
    return tuple(axes)


def report(name, byte_count, samples):
    median, p95 = np.percentile(samples, [50, 95]) / 1e3
    print(f"{name:22} {byte_count / 2**20:9.3f} MiB  {len(samples):5} reads  "
          f"p50 {median:8.2f} us  p95 {p95:8.2f} us")


def mask_benchmark(data):
    cases = json.loads((data / 'cases.json').read_text(encoding='utf-8'))
    compressor = zstd.ZstdCompressor(level=1)
    codecs = {
        'zlib1': (lambda block: zlib.compress(block, 1), zlib.decompress),
        'zstd1': (compressor.compress, zstd.ZstdDecompressor().decompress),
    }
    layouts = [(name, depth) for name in codecs for depth in (1, 8, 16, None)]
    sizes = dict.fromkeys(layouts, 0)
    samples = {key: [] for key in layouts}
    raw_bytes = packed_bytes = cropped_bytes = objects = 0
    random = np.random.default_rng(20261215)
    for case_id, case in sorted(cases.items()):
        raw = gzip.decompress((data / f'{case_id}.mask').read_bytes())
        labels = np.frombuffer(raw, dtype='<u2').reshape(case['shape'])
        # liver-atlas DATA.md: reference liver, portal, hepatic, tumor and remnant.
        for bit in range(5):
            mask = (labels & (1 << bit)) != 0
            if not mask.any():
                continue
            objects += 1
            raw_bytes += mask.nbytes
            packed_bytes += np.packbits(mask, axis=2).nbytes
            crop = mask[bounds(mask)]
            packed = np.packbits(crop, axis=2, bitorder='little')
            cropped_bytes += packed.nbytes
            rows, width = crop.shape[1:]
            stride = packed[0].nbytes
            planes = random.integers(0, len(crop), size=32)
            for key in layouts:
                name, depth = key
                encode, decode = codecs[name]
                step = depth or len(crop)
                blocks = []
                for start in range(0, len(crop), step):
                    block = packed[start:start + step]
                    payload = encode(block)
                    if decode(payload) != block.tobytes():
                        raise ValueError(f'Round trip failed: {case_id}, bit {bit}, {key}')
                    blocks.append(payload)
                    sizes[key] += len(payload)
                for z in planes:
                    index, offset = divmod(int(z), step)
                    begin = time.perf_counter_ns()
                    decoded = decode(blocks[index])
                    plane = np.frombuffer(decoded, np.uint8, stride, offset * stride)
                    result = np.unpackbits(plane.reshape(rows, -1), axis=1,
                                           count=width, bitorder='little')
                    samples[key].append(time.perf_counter_ns() - begin)
                    np.testing.assert_array_equal(result, crop[z])
    print(f'{len(cases)} cases, {objects} nonempty objects, payload sizes without metadata')
    for name, size in [('uint8', raw_bytes), ('packed', packed_bytes), ('crop+packed', cropped_bytes)]:
        print(f'{name:22} {size / 2**20:9.3f} MiB')
    for key in layouts:
        report(f'{key[0]} depth={key[1] or "all"}', sizes[key], samples[key])


def plane_benchmark(directory):
    shape = (600, 512, 512)
    path = directory / 'synthetic.npy'
    volume = np.lib.format.open_memmap(path, mode='w+', dtype='<i2', shape=shape)
    random = np.random.default_rng(20261215)
    for plane in volume:
        plane[:] = random.integers(-1024, 3072, shape[1:], dtype=np.int16)
    volume.flush()
    del plane, volume
    mapped = np.load(path, mmap_mode='r', allow_pickle=False)
    mapped.sum()  # Fault pages in before measuring. The benchmark excludes cold storage.
    for axis, name in enumerate(('axial', 'coronal', 'sagittal')):
        views = np.moveaxis(mapped, axis, 0)
        times = []
        for index in random.integers(0, len(views), size=128):
            start = time.perf_counter_ns()
            frame = np.array(views[index], copy=True, order='C', subok=False)
            times.append(time.perf_counter_ns() - start)
            np.testing.assert_array_equal(frame, views[index])
        report(f'mmap {name}', views[0].nbytes, times)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('data', type=Path, help='liver-atlas/public/data directory')
    args = parser.parse_args()
    print(platform.platform(), platform.python_version(), np.__version__, zlib.ZLIB_RUNTIME_VERSION,
          zstd.__version__, zstd.ZSTD_VERSION)
    mask_benchmark(args.data)
    with tempfile.TemporaryDirectory(prefix='medical-spatial-') as temp:
        plane_benchmark(Path(temp))
