# License, Attribution & Content Origin Notice — Default Clinical Case Pack (`CRLM-CT-1005`)

This package defines the reproducible **Alpha 1 Default Clinical Case Pack** (`default-case-crlm-ct-1005`, Pack Version `1.0.0`) for **Medical Spatial**.

## 1. Source Dataset & Legal Attribution

- **Dataset Collection**: `Colorectal-Liver-Metastases` (The Cancer Imaging Archive, TCIA)
- **Public Case ID**: `CRLM-CT-1005`
- **DOI**: [`10.7937/QXK2-QG03`](https://doi.org/10.7937/QXK2-QG03)
- **Release Version**: `2` (DataCite updated `2023-04-25`, TCIA released `2023-03-01`)
- **Collection Page**: <https://www.cancerimagingarchive.net/collection/colorectal-liver-metastases/>
- **License**: [Creative Commons Attribution 4.0 International (CC BY 4.0)](https://creativecommons.org/licenses/by/4.0/)

### Required Dataset Citation

> Simpson, A. L., Peoples, J., Creasy, J. M., Fichtinger, G., Gangai, N., Lasso, A., Keshava Murthy, K. N., Shia, J., D'Angelica, M. I., & Do, R. K. G. (2023). *Preoperative CT and Survival Data for Patients Undergoing Resection of Colorectal Liver Metastases (Colorectal-Liver-Metastases)* (Version 2) [Data set]. The Cancer Imaging Archive. <https://doi.org/10.7937/QXK2-QG03>

### Required Repository Citation

> Clark, K., Vendt, B., Smith, K., Freymann, J., Kirby, J., Koppel, P., Moore, S., Phillips, S., Maffitt, D., Pringle, M., Tarbox, L., & Prior, F. (2013). *The Cancer Imaging Archive (TCIA): Maintaining and Operating a Public Information Repository*. Journal of Digital Imaging, 26(6), 1045–1057. <https://doi.org/10.1007/s10278-013-9622-7>

---

## 2. Explicit Content Origin Classification

To prevent any ambiguity between source imaging, reference annotations, display settings, model predictions, and human edits, this pack strictly classifies every item into one of five origin categories:

| Origin Category | Display Label | Included in Default Pack? | Immutability & Provenance |
| --- | --- | --- | --- |
| `original-imaging` | 原始影像 / Original Imaging | **Yes** (`141` DICOM CT `.dcm` files, `74,300,964` bytes) | Unmodified raw CT DICOM instances fetched from TCIA (`GE MEDICAL SYSTEMS LightSpeed16`, `Explicit VR Little Endian`). Filenames normalized to `ct/<SOPInstanceUID>.dcm`. |
| `reference-segmentation` | 参考分割 / Reference Segmentation | **Yes** (`1` multi-frame DICOM `BINARY` SEG `.dcm` file, `12,811,090` bytes, `5` segments) | Unmodified raw BINARY SEG fetched from TCIA (`QIICR/dcmqi`, `ac7d0fe`, `SegmentAlgorithmType=MANUAL`). Filename normalized to `seg/<SOPInstanceUID>.dcm`. Imported as unapproved reference baseline (`@1`). |
| `initial-display-scene` | 初始显示场景 / Initial Display Scene | **Yes** (`initial-display-scene.json`) | Presentation-only initial viewing parameters (2×2 MPR+3D layout, Liver W/L `150/30`, crosshair on `Tumor_1` interior `[124, 167, 87]`, segment opacity/visibility, 3D orbit camera). Strictly separate from medical revisions. |
| `prediction` | 模型预测 / Model Prediction | **No (`none`)** | Zero model/LLM/AI predictions are shipped in the Alpha 1 offline pack. |
| `manual-human-edit` | 人工编辑草稿 / Manual Human Edit | **Empty initially** | Created only after a user opens an independent personal draft branching from the immutable `@1` reference segmentation. Never overwrites the `@1` reference baseline. |

---

## 3. Modification & Redistribution Terms

1. **Original CT & SEG Bytes**: No DICOM tags, pixel intensities, transfer syntaxes, bit-packed masks, or source SOP references are altered when building the local case pack. Only local paths are organized under `ct/<SOPInstanceUID>.dcm` and `seg/<SOPInstanceUID>.dcm`.
2. **Redistribution**: Permitted under **CC BY 4.0** provided full attribution, DOI link, CC BY 4.0 license link, and a statement of any downstream changes are retained. Do not apply additional legal or technological restrictions beyond CC BY 4.0.
3. **Repository Policy**: This git repository commits only locked metadata manifests, verification scripts, tests, and documentation. Raw `.dcm` binaries are excluded from version control and assembled locally via the public build script.
4. **No Prototype Crops**: Cropped/windowed WebP slices, relative `.mesh` files, or pre-cropped `.mask` derivatives are never substituted for raw TCIA DICOM inputs.
