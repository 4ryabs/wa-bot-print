import sys
import os
import json
import subprocess
from pathlib import Path
import fitz  # PyMuPDF
from PIL import Image

# Ukuran kertas dalam PDF points (1 inch = 25.4 mm = 72 pt)
PAPER_SIZES = {
    "F4": (215 / 25.4 * 72, 330 / 25.4 * 72),  # 609.45 x 935.43 pt
    "A4": (210 / 25.4 * 72, 297 / 25.4 * 72),  # 595.28 x 841.89 pt
}


def convert_docx_to_pdf(input_path, output_dir, libreoffice_path):
    if not os.path.isfile(libreoffice_path):
        raise FileNotFoundError(
            f"File soffice.exe tidak ditemukan di: {libreoffice_path}. Cek LIBREOFFICE_PATH di .env!"
        )

    profile_dir = os.path.join(output_dir, "lo_profile")
    os.makedirs(profile_dir, exist_ok=True)
    profile_uri = Path(profile_dir).resolve().as_uri()

    cmd = [
        libreoffice_path,
        f"-env:UserInstallation={profile_uri}",
        "--headless",
        "--nologo",
        "--nodefault",
        "--nofirststartwizard",
        "--norestore",
        "--convert-to", "pdf",
        "--outdir", output_dir,
        input_path
    ]
    result = subprocess.run(
        cmd,
        capture_output=True,
        text=True,
        timeout=60,
        stdin=subprocess.DEVNULL
    )
    if result.returncode != 0:
        raise RuntimeError(f"LibreOffice error (code {result.returncode}): {result.stderr or result.stdout}")

    base_name = os.path.splitext(os.path.basename(input_path))[0]
    pdf_path = os.path.join(output_dir, f"{base_name}.pdf")
    if not os.path.exists(pdf_path):
        raise FileNotFoundError(f"Hasil konversi PDF tidak ditemukan: {pdf_path}")
    return pdf_path


def convert_image_to_pdf(input_path, output_dir, target_w, target_h):
    base_name = os.path.splitext(os.path.basename(input_path))[0]
    pdf_path = os.path.join(output_dir, f"{base_name}_img.pdf")

    doc = fitz.open()
    with Image.open(input_path) as img:
        img_w, img_h = img.size
        page_w, page_h = (target_h, target_w) if img_w > img_h else (target_w, target_h)

    page = doc.new_page(width=page_w, height=page_h)
    margin = 18
    rect = fitz.Rect(margin, margin, page_w - margin, page_h - margin)
    page.insert_image(rect, filename=input_path, keep_proportion=True)
    doc.save(pdf_path)
    doc.close()
    return pdf_path


def process_pdf(input_pdf_paths, output_pdf_path, paper_size="F4", layout_mode="normal", page_numbers=None):
    target_w, target_h = PAPER_SIZES.get(paper_size.upper(), PAPER_SIZES["F4"])

    # 1. Gabungkan seluruh PDF sumber
    merged_src = fitz.open()
    for p in input_pdf_paths:
        src = fitz.open(p)
        merged_src.insert_pdf(src)
        src.close()

    # 2. Filter halaman tertentu jika guru meminta rentang/nomor halaman (1-based)
    if page_numbers and len(page_numbers) > 0:
        total_src_pages = len(merged_src)
        invalid_pages = [p for p in page_numbers if p < 1 or p > total_src_pages]
        if invalid_pages:
            merged_src.close()
            raise ValueError(
                f"Halaman {invalid_pages} di luar jangkauan (dokumen hanya memiliki {total_src_pages} halaman)."
            )
        filtered_src = fitz.open()
        for p_num in page_numbers:
            filtered_src.insert_pdf(merged_src, from_page=p_num - 1, to_page=p_num - 1)
        merged_src.close()
        merged_src = filtered_src

    out_doc = fitz.open()
    margin = 14

    if layout_mode == "2-in-1":
        sheet_w, sheet_h = target_h, target_w
        half_w = sheet_w / 2.0
        total_pages = len(merged_src)

        for i in range(0, total_pages, 2):
            new_page = out_doc.new_page(width=sheet_w, height=sheet_h)
            left_rect = fitz.Rect(margin, margin, half_w - (margin / 2), sheet_h - margin)
            new_page.show_pdf_page(left_rect, merged_src, i, keep_proportion=True)

            if i + 1 < total_pages:
                right_rect = fitz.Rect(half_w + (margin / 2), margin, sheet_w - margin, sheet_h - margin)
                new_page.show_pdf_page(right_rect, merged_src, i + 1, keep_proportion=True)

    elif layout_mode == "split":
        for i in range(len(merged_src)):
            src_page = merged_src[i]
            src_rect = src_page.rect
            mid_y = src_rect.height / 2.0

            top_clip = fitz.Rect(0, 0, src_rect.width, mid_y)
            bottom_clip = fitz.Rect(0, mid_y, src_rect.width, src_rect.height)

            for clip_area in (top_clip, bottom_clip):
                new_page = out_doc.new_page(width=target_w, height=target_h)
                dest_rect = fitz.Rect(margin, margin, target_w - margin, target_h - margin)
                new_page.show_pdf_page(dest_rect, merged_src, i, clip=clip_area, keep_proportion=True)
    else:
        for i in range(len(merged_src)):
            src_page = merged_src[i]
            is_landscape = src_page.rect.width > src_page.rect.height
            page_w, page_h = (target_h, target_w) if is_landscape else (target_w, target_h)

            new_page = out_doc.new_page(width=page_w, height=page_h)
            dest_rect = fitz.Rect(margin, margin, page_w - margin, page_h - margin)
            new_page.show_pdf_page(dest_rect, merged_src, i, keep_proportion=True)

    final_page_count = len(out_doc)
    out_doc.save(output_pdf_path, garbage=4, deflate=True)
    out_doc.close()
    merged_src.close()
    return final_page_count


def main():
    try:
        payload = json.loads(sys.argv[1])
        input_files = payload["inputFiles"]
        output_pdf = payload["outputPdf"]
        temp_dir = payload["tempDir"]
        paper_size = payload.get("paperSize", "F4")
        layout_mode = payload.get("layoutMode", "normal")
        page_numbers = payload.get("pageNumbers")
        libreoffice_path = payload.get("libreofficePath", "soffice")

        os.makedirs(temp_dir, exist_ok=True)
        os.makedirs(os.path.dirname(output_pdf), exist_ok=True)

        target_w, target_h = PAPER_SIZES.get(paper_size.upper(), PAPER_SIZES["F4"])
        normalized_pdfs = []

        for file_path in input_files:
            ext = os.path.splitext(file_path)[1].lower()
            if ext == ".pdf":
                normalized_pdfs.append(file_path)
            elif ext == ".docx":
                pdf_converted = convert_docx_to_pdf(file_path, temp_dir, libreoffice_path)
                normalized_pdfs.append(pdf_converted)
            elif ext in (".jpg", ".jpeg", ".png"):
                pdf_converted = convert_image_to_pdf(file_path, temp_dir, target_w, target_h)
                normalized_pdfs.append(pdf_converted)
            else:
                raise ValueError(f"Format tidak didukung: {ext}")

        page_count = process_pdf(normalized_pdfs, output_pdf, paper_size, layout_mode, page_numbers)

        print(json.dumps({
            "success": True,
            "outputPath": output_pdf,
            "pageCount": page_count,
            "paperSize": paper_size,
            "layoutMode": layout_mode
        }))
    except Exception as e:
        print(json.dumps({
            "success": False,
            "error": str(e)
        }))
        sys.exit(1)


if __name__ == "__main__":
    main()