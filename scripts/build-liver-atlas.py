"""Build display-only local volumes and reference surfaces from the public Liver Atlas release."""
import argparse
import gzip
import hashlib
import json
from pathlib import Path
import struct
import subprocess

import numpy as np
import vtk
from vtk.util.numpy_support import numpy_to_vtk, vtk_to_numpy
from medical_spatial_engine.surface_reconstruct import pack_surface_binary_geometry

REVISION = '0e9ebb48c0f45a85a7ee653179534204e9d1d259'


def surface(mask, spacing):
    # Zero border closes surfaces at the crop boundary. Origin stays crop-local.
    field = np.pad(mask.astype(np.uint8), 1)
    volume = vtk.vtkImageData()
    volume.SetDimensions(*field.shape[::-1])
    volume.SetSpacing(*spacing)
    volume.SetOrigin(*(-v for v in spacing))
    volume.GetPointData().SetScalars(numpy_to_vtk(field.ravel(), deep=True))
    contour = vtk.vtkFlyingEdges3D()
    contour.SetInputData(volume)
    contour.SetValue(0, 0.5)
    contour.ComputeNormalsOff()
    contour.Update()
    mesh = contour.GetOutput()
    if not mesh.GetNumberOfPolys():
        return b''
    smooth = vtk.vtkWindowedSincPolyDataFilter()
    smooth.SetInputData(mesh)
    smooth.SetNumberOfIterations(12)
    smooth.SetPassBand(0.08)
    smooth.NormalizeCoordinatesOn()
    decimate = vtk.vtkQuadricDecimation()
    decimate.SetInputConnection(smooth.GetOutputPort())
    decimate.SetTargetReduction(max(0, 1 - 42000 / mesh.GetNumberOfPolys()))
    normals = vtk.vtkPolyDataNormals()
    normals.SetInputConnection(decimate.GetOutputPort())
    normals.SplittingOff()
    normals.Update()
    result = normals.GetOutput()
    return pack_surface_binary_geometry(
        vtk_to_numpy(result.GetPoints().GetData()),
        vtk_to_numpy(result.GetPointData().GetNormals()),
        vtk_to_numpy(result.GetPolys().GetConnectivityArray()),
    )


def build(repo, dest):
    def read(name):
        return subprocess.check_output(['git', '-C', str(repo), 'show', f'{REVISION}:public/data/{name}'])

    cases = json.loads(read('cases.json'))
    dest.mkdir(parents=True, exist_ok=True)
    entries = []
    for i in range(1, 11):
        key = f'case{i:02d}'
        case = cases[key]
        spacing = case['sp'][::-1]
        labels = np.frombuffer(gzip.decompress(read(key + '.mask')), '<u2').reshape(case['shape'])
        if np.count_nonzero(labels & 1) != case['liver'] or np.count_nonzero(labels & 8) != case['target']:
            raise ValueError(f'Unexpected label count for {key}')
        # Drop predictions and retain independent liver, portal, hepatic and lesion bits.
        parts = [read(key + '.webp'), (labels & 15).astype(np.uint8).tobytes()]
        parts.extend(surface((labels & bit) != 0, spacing) for bit in [1, 2, 4, 8])
        payload = struct.pack('<6I', *map(len, parts)) + b''.join(parts)
        packed = gzip.compress(payload, compresslevel=2, mtime=0)
        digest = hashlib.sha256(packed).hexdigest()
        (dest / f'{digest}.gz').write_bytes(packed)
        entries.append(dict(id=key, shape=case['shape'], spacing=spacing, cols=case['cols'],
                            focalSlice=case['tumor']['z'], sha256=digest))
        print(key, case['shape'][0], 'slices,', sum(bool(p) for p in parts[2:]), 'surfaces', flush=True)
    (dest / 'catalog.json').write_text(json.dumps(entries), encoding='utf8')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('atlas', type=Path)
    parser.add_argument('output', type=Path)
    args = parser.parse_args()
    build(args.atlas, args.output)
