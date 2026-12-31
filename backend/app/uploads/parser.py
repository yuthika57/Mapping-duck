"""Turn an uploaded file into citable passages.

One passage per page (PDF) or slide (PPTX); a long page or slide, and text
and Word files, are split on paragraph breaks into pieces of at most
MAX_PASSAGE_CHARS. A Word file is first cut at each heading and each explicit
page break, and its passages carry the heading they fall under (`section`).
Word has no reliable page numbers (pages reflow with the screen or printer),
so none are claimed. Parsing never runs or follows anything inside the file:
it only reads text and pictures.

Scanned pages and image-only slides: a page, slide or Word file with almost
no text has its pictures handed to `read_images`, if the caller gives one
(the upload route passes one that asks the model to transcribe them). This
module never calls the model itself, so it stays testable offline.

Errors are raised as ParseError with a fixed, user-facing message that never
includes the file's contents.
"""

from __future__ import annotations

import io
import re
import zipfile
from collections.abc import Callable
from dataclasses import dataclass, field

MAX_PASSAGE_CHARS = 1500
MAX_UNITS = 300  # pages or slides per file
MAX_ZIP_UNZIPPED_BYTES = 200 * 1024 * 1024  # zip-bomb guard (PPTX, DOCX)
MIN_TEXT_CHARS_PER_FILE = 20
# A page or slide with less text than this, and a picture, is probably a scan
# or an image of a slide: its pictures are read with `read_images`.
MIN_TEXT_CHARS_PER_UNIT = 20
# Pages or slides read from pictures per file; the rest are counted in
# ParsedFile.ocr_skipped. With ocr.UNITS_PER_CALL that is two model calls,
# which fit nginx's 200 s limit on /api/ even when both are retried.
MAX_OCR_UNITS = 24
MAX_IMAGES_PER_UNIT = 4
MIN_IMAGE_SIDE = 64  # px: smaller pictures are icons and logos
MAX_IMAGE_PIXELS = 50_000_000  # decompression-bomb guard
OCR_IMAGE_MAX_SIDE = 2048  # px sent to the model
MAX_OCR_CHARS_PER_UNIT = 8000
MAX_SECTION_CHARS = 120  # a Word heading kept as a passage's section

FILE_TYPES = ("pdf", "pptx", "docx", "txt", "md")
UNSUPPORTED_TYPE = "This file type is not supported. Use PDF, PPTX, DOCX, TXT or MD."


class ParseError(Exception):
    """The file cannot be used. `str(err)` is safe to show to the user."""


@dataclass(frozen=True)
class ParsedPassage:
    unit: int | None  # page or slide number, 1-based; None for text and Word files
    text: str
    section: str | None = None  # Word: the heading this passage falls under


@dataclass(frozen=True)
class ParsedFile:
    unit_count: int
    passages: list[ParsedPassage]
    ocr_units: int = 0  # pages or slides whose text was read from pictures
    ocr_skipped: int = 0  # picture-only pages past MAX_OCR_UNITS, not read


@dataclass(frozen=True)
class UnitImages:
    """The pictures of one page or slide (unit None: a whole Word file), as JPEG."""

    unit: int | None
    images: list[bytes]


# Given the units to read, returns the text found in each, keyed by unit.
ImageReader = Callable[[list[UnitImages]], dict[int | None, str]]


@dataclass
class _Unit:
    unit: int | None
    text: str
    images: list[bytes] = field(default_factory=list)  # only when text is short
    section: str | None = None  # Word: the heading above this part


def file_type_for(filename: str) -> str | None:
    ext = filename.rsplit(".", 1)[-1].lower() if "." in filename else ""
    return ext if ext in FILE_TYPES else None


def parse(data: bytes, file_type: str, read_images: ImageReader | None = None) -> ParsedFile:
    """`read_images` is called at most once, only if some unit needs it.
    Exceptions it raises (for example the model is unavailable) propagate."""
    want_images = read_images is not None
    if file_type == "pdf":
        unit_count, units = _parse_pdf(data, want_images)
    elif file_type == "pptx":
        unit_count, units = _parse_pptx(data, want_images)
    elif file_type == "docx":
        unit_count, units = _parse_docx(data, want_images)
    elif file_type in ("txt", "md"):
        unit_count, units = _parse_text(data)
    else:
        raise ParseError(UNSUPPORTED_TYPE)

    ocr_text: dict[int | None, str] = {}
    with_images = [u for u in units if u.images]
    to_read = with_images[:MAX_OCR_UNITS]
    if to_read and read_images is not None:
        ocr_text = read_images([UnitImages(u.unit, u.images) for u in to_read])

    passages: list[ParsedPassage] = []
    ocr_units = 0
    for u in units:
        text = u.text
        extra = _clean(ocr_text.get(u.unit, "") if u.images else "")[:MAX_OCR_CHARS_PER_UNIT]
        if extra:
            ocr_units += 1
            text = f"{text}\n\n{extra}" if text.strip() else extra
        passages += _pieces(text, u.unit, u.section)

    if sum(len(p.text) for p in passages) < MIN_TEXT_CHARS_PER_FILE:
        if want_images:
            raise ParseError(
                "We could not find any text in this file, even in its pictures. "
                "Check that the text is clear, or upload a text-based copy."
            )
        raise ParseError(
            "We could not find any text in this file. Scanned PDFs and image-only "
            "slides are not supported; upload a text-based file."
        )
    return ParsedFile(
        unit_count=unit_count, passages=passages, ocr_units=ocr_units,
        ocr_skipped=len(with_images) - len(to_read),
    )


# --- Formats ----------------------------------------------------------------


def _needs_ocr(text: str) -> bool:
    return len(_clean(text)) < MIN_TEXT_CHARS_PER_UNIT


def _parse_pdf(data: bytes, want_images: bool) -> tuple[int, list[_Unit]]:
    from pypdf import PdfReader
    from pypdf.errors import PdfReadError

    if not data.startswith(b"%PDF"):
        raise ParseError("This file is not a valid PDF.")
    try:
        reader = PdfReader(io.BytesIO(data))
        if reader.is_encrypted:
            raise ParseError("This PDF is password-protected. Upload an unlocked copy.")
        pages = reader.pages
        if len(pages) > MAX_UNITS:
            raise ParseError(f"This PDF has more than {MAX_UNITS} pages. Split it and try again.")
        units: list[_Unit] = []
        for number, page in enumerate(pages, start=1):
            text = page.extract_text() or ""
            images = _pdf_page_images(page) if want_images and _needs_ocr(text) else []
            units.append(_Unit(number, text, images))
        return len(pages), units
    except ParseError:
        raise
    except (PdfReadError, ValueError, KeyError, TypeError, OSError) as exc:
        raise ParseError("We could not read this PDF. It may be damaged.") from exc


def _image_errors() -> tuple[type[BaseException], ...]:
    """What a broken or unsupported picture can raise while being decoded:
    a codec Pillow lacks (JBIG2, EMF, ...), a damaged stream, or a bomb."""
    from PIL import Image
    from pypdf.errors import PyPdfError

    return (OSError, ValueError, KeyError, TypeError, AttributeError,
            NotImplementedError, Image.DecompressionBombError, PyPdfError)


def _pdf_page_images(page) -> list[bytes]:
    errors = _image_errors()
    try:
        files = list(page.images)
    except errors:  # an unreadable image dictionary: treat the page as text-only
        return []
    out: list[bytes] = []
    for image_file in files:
        if len(out) >= MAX_IMAGES_PER_UNIT:
            break
        prepared = None
        try:
            prepared = _prepare_image(image_file.image)
        except errors:
            pass  # skip this picture; the page may have others
        if prepared:
            out.append(prepared)
    return out


def _check_zip(data: bytes, not_valid: str, too_large: str) -> None:
    try:
        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            if sum(i.file_size for i in archive.infolist()) > MAX_ZIP_UNZIPPED_BYTES:
                raise ParseError(too_large)
    except zipfile.BadZipFile as exc:
        raise ParseError(not_valid) from exc


def _parse_pptx(data: bytes, want_images: bool) -> tuple[int, list[_Unit]]:
    from pptx import Presentation
    from pptx.exc import PackageNotFoundError

    _check_zip(
        data,
        "This file is not a valid PPTX presentation.",
        "This presentation is too large once unpacked.",
    )
    try:
        deck = Presentation(io.BytesIO(data))
    except (PackageNotFoundError, KeyError, ValueError, zipfile.BadZipFile) as exc:
        raise ParseError("We could not read this presentation. It may be damaged.") from exc

    slides = list(deck.slides)
    if len(slides) > MAX_UNITS:
        raise ParseError(f"This presentation has more than {MAX_UNITS} slides.")
    units: list[_Unit] = []
    for number, slide in enumerate(slides, start=1):
        lines: list[str] = []
        for shape in slide.shapes:
            lines += _shape_text(shape)
        if slide.has_notes_slide:
            notes = slide.notes_slide.notes_text_frame
            if notes is not None and notes.text.strip():
                lines.append("Speaker notes: " + notes.text.strip())
        text = "\n".join(lines)
        images: list[bytes] = []
        if want_images and _needs_ocr(text):
            for shape in slide.shapes:
                images += _shape_images(shape)
        units.append(_Unit(number, text, images[:MAX_IMAGES_PER_UNIT]))
    return len(slides), units


def _shape_images(shape) -> list[bytes]:
    """Pictures in a shape, including grouped shapes and picture placeholders."""
    out: list[bytes] = []
    try:
        blob = shape.image.blob  # raises for shapes that are not pictures
    except (AttributeError, ValueError, KeyError):
        blob = None
    if blob:
        prepared = _image_from_bytes(blob)
        if prepared:
            out.append(prepared)
    for child in getattr(shape, "shapes", []) or []:
        out += _shape_images(child)
    return out


def _parse_docx(data: bytes, want_images: bool) -> tuple[int, list[_Unit]]:
    import docx
    from docx.opc.exceptions import PackageNotFoundError
    from docx.table import Table

    _check_zip(
        data,
        "This file is not a valid Word (.docx) document.",
        "This document is too large once unpacked.",
    )
    try:
        document = docx.Document(io.BytesIO(data))
    except (PackageNotFoundError, KeyError, ValueError, zipfile.BadZipFile) as exc:
        raise ParseError("We could not read this Word document. It may be damaged.") from exc

    # Parts of the document, each (heading above it, its lines). A heading or
    # an explicit page break starts a new part, so it becomes its own passage.
    parts: list[tuple[str | None, list[str]]] = [(None, [])]

    def new_part(heading: str | None) -> None:
        if any(line.strip() for line in parts[-1][1]):
            parts.append((heading, []))
        else:  # nothing in the current part yet: just rename it
            parts[-1] = (heading, [])

    for block in document.iter_inner_content():  # paragraphs and tables, in order
        if isinstance(block, Table):
            lines = parts[-1][1]
            for row in block.rows:
                cells = [c.text.strip() for c in row.cells if c.text.strip()]
                if cells:
                    lines.append(" | ".join(dict.fromkeys(cells)))  # merged cells repeat
            lines.append("")
            continue
        text = block.text.strip()
        style = (block.style.name if block.style is not None else "") or ""
        if block.paragraph_format.page_break_before:
            new_part(parts[-1][0])
        if style.startswith(("Heading", "Title")) and text:
            new_part(text[:MAX_SECTION_CHARS])
        parts[-1][1].append(text)
        if block._p.xpath('.//w:br[@w:type="page"]'):
            new_part(parts[-1][0])  # the page break ends this part
    text = "\n".join("\n".join(lines) for _, lines in parts)

    images: list[bytes] = []
    if want_images and _needs_ocr(text):
        for rel in document.part.rels.values():
            if len(images) >= MAX_IMAGES_PER_UNIT:
                break
            if rel.is_external or not rel.reltype.endswith("/image"):
                continue
            prepared = _image_from_bytes(rel.target_part.blob)
            if prepared:
                images.append(prepared)
    units = [
        _Unit(None, "\n".join(lines), section=heading)
        for heading, lines in parts
        if _clean("\n".join(lines))
    ] or [_Unit(None, "")]
    units[0].images = images  # a scan is read once, for the whole file
    return 1, units


def _parse_text(data: bytes) -> tuple[int, list[_Unit]]:
    try:
        text = data.decode("utf-8-sig")
    except UnicodeDecodeError as exc:
        raise ParseError("This text file is not UTF-8. Save it as UTF-8 and try again.") from exc
    return 1, [_Unit(None, text)]


# --- Pictures --------------------------------------------------------------


def _image_from_bytes(blob: bytes) -> bytes | None:
    from PIL import Image

    try:
        with Image.open(io.BytesIO(blob)) as img:
            return _prepare_image(img)
    except _image_errors():  # not a raster format Pillow reads (EMF, SVG, ...) or broken
        return None


def _prepare_image(img) -> bytes | None:
    """Downscale to at most OCR_IMAGE_MAX_SIDE and encode as JPEG. None for
    pictures too small to hold text, or too large to decode safely."""
    width, height = img.size
    if min(width, height) < MIN_IMAGE_SIDE or width * height > MAX_IMAGE_PIXELS:
        return None
    img = img.convert("RGB")
    img.thumbnail((OCR_IMAGE_MAX_SIDE, OCR_IMAGE_MAX_SIDE))
    buf = io.BytesIO()
    img.save(buf, format="JPEG", quality=88)
    return buf.getvalue()


def _shape_text(shape) -> list[str]:
    """Text of a shape, including tables and grouped shapes."""
    lines: list[str] = []
    if getattr(shape, "has_text_frame", False) and shape.text_frame.text.strip():
        lines.append(shape.text_frame.text.strip())
    if getattr(shape, "has_table", False):
        for row in shape.table.rows:
            cells = [c.text.strip() for c in row.cells if c.text.strip()]
            if cells:
                lines.append(" | ".join(cells))
    for child in getattr(shape, "shapes", []) or []:  # group shapes
        lines += _shape_text(child)
    return lines


# --- Splitting -------------------------------------------------------------

_BLANK_LINES = re.compile(r"\n\s*\n")
_SPACES = re.compile(r"[ \t\f\v]+")


def _clean(text: str) -> str:
    text = text.replace("\r\n", "\n").replace("\r", "\n").replace("\x00", "")
    lines = [_SPACES.sub(" ", line).strip() for line in text.split("\n")]
    return "\n".join(lines).strip()


def _pieces(text: str, unit: int | None, section: str | None = None) -> list[ParsedPassage]:
    """Split one page/slide/file into passages of at most MAX_PASSAGE_CHARS,
    breaking on blank lines first, then on line ends, then hard."""
    text = _clean(text)
    if not text:
        return []
    chunks: list[str] = []
    current = ""
    for para in _BLANK_LINES.split(text):
        para = para.strip()
        if not para:
            continue
        for piece in _split_long(para):
            joined = f"{current}\n\n{piece}" if current else piece
            if len(joined) <= MAX_PASSAGE_CHARS:
                current = joined
            else:
                chunks.append(current)
                current = piece
    if current:
        chunks.append(current)
    return [ParsedPassage(unit=unit, text=c, section=section) for c in chunks]


def _split_long(para: str) -> list[str]:
    if len(para) <= MAX_PASSAGE_CHARS:
        return [para]
    out: list[str] = []
    current = ""
    for line in para.split("\n"):
        while len(line) > MAX_PASSAGE_CHARS:  # one huge line: cut at a space
            cut = line.rfind(" ", 0, MAX_PASSAGE_CHARS)
            cut = cut if cut > 0 else MAX_PASSAGE_CHARS
            if current:
                out.append(current)
                current = ""
            out.append(line[:cut].strip())
            line = line[cut:].strip()
        joined = f"{current}\n{line}" if current else line
        if len(joined) <= MAX_PASSAGE_CHARS:
            current = joined
        else:
            out.append(current)
            current = line
    if current:
        out.append(current)
    return [p for p in out if p]
