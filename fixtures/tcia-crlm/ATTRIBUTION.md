# Attribution, Licensing, and Redistribution — TCIA Colorectal-Liver-Metastases (`CRLM-CT-1005`)

This fixture locks a reproducible public CT + BINARY DICOM SEG pair from **The Cancer Imaging Archive (TCIA)** collection `Colorectal-Liver-Metastases`.

## Source Dataset

- **Collection**: `Colorectal-Liver-Metastases`
- **DOI**: [`10.7937/QXK2-QG03`](https://doi.org/10.7937/QXK2-QG03)
- **DataCite Release Version**: `2` (updated `2023-04-25`)
- **TCIA Release Date**: `2023-03-01` (`MaxSubmissionTimestamp`: `2022-08-08`)
- **Collection Page**: <https://www.cancerimagingarchive.net/collection/colorectal-liver-metastases/>
- **Selected Default Public Case**: `CRLM-CT-1005` (`StudyInstanceUID`: `1.3.6.1.4.1.14519.5.2.1.9203.8273.323837928727839334976709161769`)

## Required Citations

### Dataset Citation

> Simpson, A. L., Peoples, J., Creasy, J. M., Fichtinger, G., Gangai, N., Lasso, A., Keshava Murthy, K. N., Shia, J., D'Angelica, M. I., & Do, R. K. G. (2023). *Preoperative CT and Survival Data for Patients Undergoing Resection of Colorectal Liver Metastases (Colorectal-Liver-Metastases)* (Version 2) [Data set]. The Cancer Imaging Archive. <https://doi.org/10.7937/QXK2-QG03>

### TCIA Repository Citation

> Clark, K., Vendt, B., Smith, K., Freymann, J., Kirby, J., Koppel, P., Moore, S., Phillips, S., Maffitt, D., Pringle, M., Tarbox, L., & Prior, F. (2013). *The Cancer Imaging Archive (TCIA): Maintaining and Operating a Public Information Repository*. Journal of Digital Imaging, 26(6), 1045–1057. <https://doi.org/10.1007/s10278-013-9622-7>

---

## Resource-Specific License, Attribution, Modification, and Redistribution Terms

| Aspect | Original CT Images (`series.ct`) | Original DICOM SEG Labels (`series.seg`) |
| --- | --- | --- |
| **Series UID** | `1.3.6.1.4.1.14519.5.2.1.9203.8273.337637593354161532552899758706` (141 single-frame CT `.dcm` instances, 74,300,964 bytes) | `1.3.6.1.4.1.14519.5.2.1.9203.8273.118955862549854116020933638195` (1 multi-frame `BINARY` SEG `.dcm` instance, 384 frames, 5 segments, 12,811,090 bytes) |
| **Generator / Origin** | GE MEDICAL SYSTEMS `LightSpeed16` (MSKCC, `ThirdPartyAnalysis = NO`) | `QIICR/dcmqi` (`SoftwareVersions = ac7d0fe`, `SegmentAlgorithmType = MANUAL`, `ThirdPartyAnalysis = NO`) |
| **License** | [Creative Commons Attribution 4.0 International (CC BY 4.0)](https://creativecommons.org/licenses/by/4.0/) | [Creative Commons Attribution 4.0 International (CC BY 4.0)](https://creativecommons.org/licenses/by/4.0/) |
| **Attribution** | Dataset citation (`DOI: 10.7937/QXK2-QG03`) + TCIA repository citation | Dataset citation (`DOI: 10.7937/QXK2-QG03`) + TCIA repository citation + `QIICR/dcmqi` origin metadata |
| **Modification Statement** | Raw DICOM instance bytes are fetched unmodified directly from TCIA NBIA API (`v1/getImage`). Only local filenames are normalized to `ct/<SOPInstanceUID>.dcm` on extraction; no DICOM tags, pixel values, or transfer syntaxes are modified. | Raw DICOM SEG bytes are fetched unmodified directly from TCIA NBIA API (`v1/getImage`). Only local filename is normalized to `seg/<SOPInstanceUID>.dcm` on extraction; no segment labels, bit-packed masks, or source SOP references are altered. Downstream conversion (e.g. NIfTI or internal chunked mask) must document the conversion and retain source provenance. |
| **Redistribution Conditions** | Permitted under CC BY 4.0 with full attribution, DOI link, CC BY 4.0 license link, and indication of any changes made. Do not apply additional legal or technological restrictions beyond CC BY 4.0. | Permitted under CC BY 4.0 with full attribution, DOI link, CC BY 4.0 license link, and indication of any changes made. Derived packages and edits must clearly distinguish original reference labels from human or Agent revisions. |

## Repository Storage Policy

- This git repository commits **only** metadata manifests (`manifest.json`), blind-evaluation separation policy (`blind-eval-policy.json`), reproducible fetch/verification scripts (`fetch.py`, `verify.py`), tests, and documentation.
- Raw `.dcm` binaries are excluded via `.gitignore` and fetched on demand into local directories outside version control.
- Prototype cropped derivatives (e.g., `liver-atlas` WebP slices, relative `.mesh`, or pre-cropped `.mask`) are never used in place of raw TCIA DICOM inputs.
