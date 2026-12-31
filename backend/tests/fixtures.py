"""Tiny test files built in memory (no binary fixtures in the repo)."""

import io


def make_pdf(pages: list[str]) -> bytes:
    """A minimal valid PDF with one line of Helvetica text per page."""
    objects: list[bytes] = []
    n_pages = len(pages)
    # 1: catalog, 2: pages, 3: font, then page/content pairs
    kids = " ".join(f"{4 + 2 * i} 0 R" for i in range(n_pages))
    objects.append(b"<< /Type /Catalog /Pages 2 0 R >>")
    objects.append(f"<< /Type /Pages /Kids [{kids}] /Count {n_pages} >>".encode())
    objects.append(b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>")
    for i, text in enumerate(pages):
        safe = text.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")
        stream = f"BT /F1 12 Tf 72 720 Td ({safe}) Tj ET".encode()
        objects.append(
            f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] "
            f"/Resources << /Font << /F1 3 0 R >> >> /Contents {5 + 2 * i} 0 R >>".encode()
        )
        objects.append(
            b"<< /Length " + str(len(stream)).encode() + b" >>\nstream\n" + stream
            + b"\nendstream"
        )
    out = io.BytesIO()
    out.write(b"%PDF-1.4\n")
    offsets = []
    for number, body in enumerate(objects, start=1):
        offsets.append(out.tell())
        out.write(f"{number} 0 obj\n".encode() + body + b"\nendobj\n")
    xref = out.tell()
    out.write(f"xref\n0 {len(objects) + 1}\n0000000000 65535 f \n".encode())
    for off in offsets:
        out.write(f"{off:010d} 00000 n \n".encode())
    out.write(
        f"trailer\n<< /Size {len(objects) + 1} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n".encode()
    )
    return out.getvalue()


def make_pptx(slides: list[tuple[str, str, str | None]]) -> bytes:
    """(title, body, speaker notes or None) per slide."""
    from pptx import Presentation

    deck = Presentation()
    layout = deck.slide_layouts[1]  # title and content
    for title, body, notes in slides:
        slide = deck.slides.add_slide(layout)
        slide.shapes.title.text = title
        slide.placeholders[1].text = body
        if notes:
            slide.notes_slide.notes_text_frame.text = notes
    buf = io.BytesIO()
    deck.save(buf)
    return buf.getvalue()


def make_picture(size: tuple[int, int] = (800, 450), fmt: str = "PNG") -> bytes:
    """A plain picture (a few boxes, no real text): stands in for a scanned page."""
    from PIL import Image, ImageDraw

    img = Image.new("RGB", size, "white")
    draw = ImageDraw.Draw(img)
    draw.rectangle((20, 20, size[0] - 20, 60), fill="black")
    draw.rectangle((20, 90, size[0] // 2, 110), fill="gray")
    buf = io.BytesIO()
    img.save(buf, format=fmt)
    return buf.getvalue()


def make_scanned_pdf(pages: int, size: tuple[int, int] = (800, 450)) -> bytes:
    """A PDF whose pages are only pictures, with no text layer."""
    from PIL import Image

    images = [Image.open(io.BytesIO(make_picture(size))).convert("RGB") for _ in range(pages)]
    buf = io.BytesIO()
    images[0].save(buf, format="PDF", save_all=True, append_images=images[1:])
    return buf.getvalue()


def make_picture_pptx(titles: list[str | None]) -> bytes:
    """One slide per entry: a full-slide picture, and a title if not None."""
    from pptx import Presentation
    from pptx.util import Inches

    deck = Presentation()
    for title in titles:
        layout = deck.slide_layouts[5 if title else 6]  # title only / blank
        slide = deck.slides.add_slide(layout)
        if title:
            slide.shapes.title.text = title
        slide.shapes.add_picture(io.BytesIO(make_picture()), 0, Inches(1.5), width=Inches(10))
    buf = io.BytesIO()
    deck.save(buf)
    return buf.getvalue()


def make_docx(
    blocks: list[tuple[str, str]], table: list[list[str]] | None = None,
    picture: bytes | None = None,
) -> bytes:
    """(style, text) per paragraph, style "h1" for a heading, "p" for body
    text or "break" for an explicit page break; then an optional table and an
    optional picture."""
    import docx
    from docx.shared import Inches

    document = docx.Document()
    for style, text in blocks:
        if style == "h1":
            document.add_heading(text, level=1)
        elif style == "break":
            document.add_page_break()
        else:
            document.add_paragraph(text)
    if table:
        t = document.add_table(rows=len(table), cols=len(table[0]))
        for r, row in enumerate(table):
            for c, cell in enumerate(row):
                t.cell(r, c).text = cell
    if picture:
        document.add_picture(io.BytesIO(picture), width=Inches(5))
    buf = io.BytesIO()
    document.save(buf)
    return buf.getvalue()
