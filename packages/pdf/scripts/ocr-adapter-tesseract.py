#!/usr/bin/env python3
"""External OCR adapter: PyMuPDF raster + system tesseract TSV.

!! DEV / LOCAL TEST ONLY !!
PyMuPDF is AGPL-3.0 (or commercial). Do NOT ship this file or its venv in a
commercial WorkStudio release. A commercial build must use host OCR
(Windows.Media.Ocr / macOS Vision) or an approved permissive rasterizer
(PDF.js/PDFium + permissive canvas), with Tesseract Apache-2.0 and cleared
traineddata licenses.

Reads the WorkStudio PDF OCR protocol on stdin:
  {pdfPath, page, widthPt, heightPt, langs, password?}
Writes {engine, version?, modelVersion?, render?, lines:[{text, confidence, box:[x,y,w,h]}]} on stdout.
Optional metadata fields are backward-compatible protocol extensions.
box is normalized 0-1, bottom-left origin.

Usage:
  set WORKSTUDIO_PDF_OCR_CMD=["C:\\path\\python.exe","D:\\...\\ocr-adapter-tesseract.py"]
  set WORKSTUDIO_PDF_OCR_TESSERACT=C:\\Program Files\\Tesseract-OCR\\tesseract.exe
  set WORKSTUDIO_PDF_OCR_TESSDATA=D:\\...\\ocr-tessdata
"""
import csv
import io
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

import pymupdf


def tesseract_exe() -> str:
    return os.environ.get(
        "WORKSTUDIO_PDF_OCR_TESSERACT",
        r"C:\Program Files\Tesseract-OCR\tesseract.exe",
    )


def tessdata_dir() -> str | None:
    value = os.environ.get("WORKSTUDIO_PDF_OCR_TESSDATA")
    return value if value and Path(value).is_dir() else None


def render_pdf(pdf_path: str, page_no: int, password: str | None, out_png: str) -> tuple[int, int]:
    doc = pymupdf.open(pdf_path)
    try:
        if password and doc.needs_pass:
            doc.authenticate(password)
        page = doc.load_page(max(0, page_no - 1))
        pix = page.get_pixmap(matrix=pymupdf.Matrix(3, 3), alpha=False)
        pix.save(out_png)
        return pix.width, pix.height
    finally:
        doc.close()


def parse_tsv(tsv: str, width: int, height: int) -> list[dict]:
    reader = csv.reader(io.StringIO(tsv), delimiter="\t")
    groups: dict[str, list[tuple[str, float, int, int, int, int]]] = {}
    for row in reader:
        if len(row) < 12 or row[0] != "5":
            continue
        text = "\t".join(row[11:]).strip()
        if not text:
            continue
        try:
            conf = max(0.0, min(1.0, float(row[10]) / 100.0))
            left, top, w, h = int(row[6]), int(row[7]), int(row[8]), int(row[9])
        except ValueError:
            continue
        key = f"{row[2]}:{row[3]}:{row[4]}"
        groups.setdefault(key, []).append((text, conf, left, top, w, h))

    lines: list[dict] = []
    for words in groups.values():
        words.sort(key=lambda item: item[2])
        text = " ".join(item[0] for item in words)
        weight = sum(len(item[0]) for item in words) or 1
        confidence = sum(item[1] * len(item[0]) for item in words) / weight
        x1 = min(item[2] for item in words)
        x2 = max(item[2] + item[4] for item in words)
        y1 = min(item[3] for item in words)
        y2 = max(item[3] + item[5] for item in words)
        lines.append(
            {
                "text": text,
                "confidence": confidence,
                "box": [
                    x1 / width,
                    (height - y2) / height,
                    (x2 - x1) / width,
                    (y2 - y1) / height,
                ],
            }
        )
    return lines


def main() -> int:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    request = json.load(sys.stdin)
    pdf_path = request["pdfPath"]
    page_no = int(request.get("page", 1))
    password = request.get("password")
    langs = request.get("langs") or ["chi_sim", "eng"]
    lang_arg = "+".join(langs) if isinstance(langs, list) else str(langs)

    exe = tesseract_exe()
    if not Path(exe).is_file():
        raise SystemExit(f"tesseract not found: {exe}")

    with tempfile.TemporaryDirectory(prefix="ws-ocr-") as tmp:
        png = str(Path(tmp) / "page.png")
        width, height = render_pdf(pdf_path, page_no, password, png)
        args = [exe, png, "stdout", "-l", lang_arg, "--psm", "3", "tsv"]
        data_dir = tessdata_dir()
        if data_dir:
            args.extend(["--tessdata-dir", data_dir])
        proc = subprocess.run(
            args,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=120,
        )
        if proc.returncode != 0:
            raise SystemExit(proc.stderr.strip() or f"tesseract exit {proc.returncode}")
        lines = parse_tsv(proc.stdout, width, height)

    json.dump(
        {
            "engine": "tesseract+pymupdf",
            "render": {"scale": 3, "dpi": 216, "preprocess": "pymupdf-matrix-3"},
            "lines": lines,
        },
        sys.stdout,
        ensure_ascii=False,
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
