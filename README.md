<h1 align="center">Medical Spatial</h1>

<p align="center"><strong>Local-first medical imaging for research</strong></p>

<p align="center">
  <a href="https://github.com/CaiZongyuan/medical-spatial/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/CaiZongyuan/medical-spatial/actions/workflows/ci.yml/badge.svg?branch=main"></a>
  <a href="LICENSE"><img alt="MIT License" src="https://img.shields.io/badge/license-MIT-168477"></a>
  <a href="docs/compatibility-matrix.md"><img alt="Node.js 24" src="https://img.shields.io/badge/Node.js-24-417e38"></a>
  <a href="engine/spatial/"><img alt="Python 3.12" src="https://img.shields.io/badge/Python-3.12-3776ab"></a>
</p>

<p align="center">
  <b>English</b> · <a href="README.zh-CN.md">简体中文</a>　 |　 <a href="#quick-start">Quick start</a> · <a href="#integrations">Integrations</a> · <a href="docs/development.md">Development</a>
</p>

When a liver contour changes, how much did the measured volume change? **Medical Spatial Studio** lets you inspect the CT, edit the mask and rebuild its 3D surface. **Medical Spatial Core** keeps each revision in a local workspace so a Python notebook, a TypeScript app or an agent can repeat the measurement on the same data.

![Studio showing axial, coronal and sagittal CT views with segmentation overlays and a reconstructed liver surface](docs/studio.png)

*Studio displaying TCIA case CRLM-CT-1005. The three planes share a crosshair in patient coordinates. The 3D view shows the liver reconstructed from the reference segmentation.* [Data and attribution](fixtures/default-case-crlm-ct-1005/LICENSE-NOTICE.md)

## Quick start

Install Node.js 24, pnpm 11.22.0 and [uv](https://docs.astral.sh/uv/). uv manages Python 3.12. Use a browser with WebGL 2.

```sh
git clone https://github.com/CaiZongyuan/medical-spatial.git
cd medical-spatial
pnpm start
```

The launcher installs locked dependencies, builds Core and Studio, picks an available loopback port and opens an authenticated tab in your default browser. Your workspace lives in `.scratch/research` by default.

Keep the terminal open. Press **Enter** there to reopen Studio or **Ctrl+C** to stop it. If `medical serve` is already running for this workspace, stop it in its original terminal first.

For live editing, stop the running service and run `pnpm dev:studio` from the repository root. Vite applies React and CSS changes in `apps/studio/src` as you save. Restart the command after editing Core or the Python worker.

### Reproduce the liver view

1. If the sample is missing, [download the public TCIA case](fixtures/default-case-crlm-ct-1005/README.md) with `--out .scratch/data/tcia-crlm --verify`. Git includes the manifest only.
2. Run `pnpm start`. In an empty default workspace the launcher verifies all 141 CT slices and the DICOM SEG file, imports the case and opens the linked views. In an existing project, import the CT and SEG together from Studio.
3. Select **Liver** and click **重建当前对象正式 3D 表面** in the lower-right viewport. Check the surface against the mask in each plane.
4. To review a change, edit a draft with the brush or eraser, save a revision and compare its volume with the reference. Pin a comment to a point or region to show a reviewer where to look.

## Integrations

Core exposes the same operations to Studio, scripts and agents. It maps voxel centers to patient LPS coordinates in millimeters and checks grid alignment before combining images and masks.

| Goal | Start here |
| --- | --- |
| Import DICOM CT, DICOM SEG or NIfTI from a script | [CLI](packages/cli/) · Run `node packages/cli/dist/index.js --help` |
| Analyze a region in NumPy or submit a mask for review | [Python SDK](packages/sdk-python/README.md) |
| Track jobs and stream workspace events | [TypeScript SDK](packages/sdk/) · [API schemas](packages/contracts/) |
| Embed the viewer or the full editor | [Vanilla TypeScript host](integrations/host-example/) · [Studio iframe example](examples/embed-host/README.md) |
| Connect an agent to tools with human approval | [Agent SDK](packages/agent-sdk/README.md) |

<a id="项目进度"></a>

## Development and research

- [Run the services and test suite](docs/development.md) · [Compatibility matrix](docs/compatibility-matrix.md)
- [Project plan](docs/plan.md) · [Glossary](GLOSSARY.md) · [Architecture decisions](docs/adr/)
- [3D Slicer comparison](docs/research/slicer.md) · [Digital pathology](docs/research/pathology.md) · [Volume storage benchmarks](docs/research/volume-performance.md)

<a id="复现存储实验"></a>

<details>
<summary>Reproduce the storage benchmark</summary>

Clone [liver-atlas](https://github.com/CaiZongyuan/liver-atlas) alongside this repository. Run the following from the Medical Spatial root to compare mask layouts and measure slice reads on synthetic volumes.

```sh
uv run --python 3.12 benchmarks/volume_layout.py ../liver-atlas/public/data
```

</details>

<a id="许可"></a>

## License

Original code and documentation are available under the [MIT License](LICENSE). The screenshot uses CT and segmentation data from Simpson et al. (2023), [Colorectal Liver Metastases, version 2](https://doi.org/10.7937/QXK2-QG03), published by TCIA under CC BY 4.0. See the [full attribution](fixtures/default-case-crlm-ct-1005/LICENSE-NOTICE.md) and [benchmark data sources](https://github.com/CaiZongyuan/liver-atlas/blob/main/DATA.md).
