"""More parser cases: cleaning, splitting limits, text encodings, zip
guards and picture checks. All offline; no model is called."""

import io
import zipfile

import pytest
from PIL import Image

from app.uploads import parser
from app.uploads.parser import (
    MAX_PASSAGE_CHARS,
    MIN_IMAGE_SIDE,
    OCR_IMAGE_MAX_SIDE,
    ParseError,
    UnitImages,
    _check_zip,
    _clean,
    _image_from_bytes,
    _needs_ocr,
    _pieces,
    _prepare_image,
    _split_long,
    file_type_for,
    parse,
)

LONG_ENOUGH = "Caches exploit temporal and spatial locality."


# --- file_type_for -----------------------------------------------------------------


@pytest.mark.parametrize("name, kind", [
    ("a.pdf", "pdf"), ("A.PDF", "pdf"), ("deck.PpTx", "pptx"), ("x.docx", "docx"),
    ("n.txt", "txt"), ("readme.md", "md"), ("archive.tar.md", "md"),
    ("noext", None), ("trailingdot.", None), ("a.doc", None), ("a.ppt", None),
    ("a.pdf.exe", None), ("", None),
])
def test_file_type_for_more_names(name, kind):
    assert file_type_for(name) == kind


# --- _clean ------------------------------------------------------------------------


def test_clean_normalizes_line_endings():
    assert _clean("a\r\nb\rc") == "a\nb\nc"


def test_clean_collapses_spaces_and_tabs_inside_lines():
    assert _clean("a   b\t\tc\f d\v e") == "a b c d e"


def test_clean_strips_each_line_and_the_whole_text():
    assert _clean("  \n  a  \n  b  \n  ") == "a\nb"


def test_clean_removes_null_bytes():
    assert _clean("ca\x00che") == "cache"


def test_clean_keeps_blank_lines_between_paragraphs():
    assert _clean("one\n\n\ntwo") == "one\n\n\ntwo"


def test_clean_of_only_whitespace_is_empty():
    assert _clean(" \t\r\n \n") == ""


def test_needs_ocr_uses_the_cleaned_length():
    assert _needs_ocr("   short   ")
    assert _needs_ocr("x" * 19)
    assert not _needs_ocr("x" * 20)
    assert _needs_ocr(" " * 100)


# --- _pieces and _split_long --------------------------------------------------------


def test_pieces_of_empty_text_is_nothing():
    assert _pieces("", 1) == []
    assert _pieces("  \n\n  ", 1) == []


def test_pieces_carry_unit_and_section():
    [p] = _pieces("Hello world", 3, "Intro")
    assert p.unit == 3 and p.section == "Intro" and p.text == "Hello world"


def test_short_paragraphs_are_joined_into_one_passage():
    [p] = _pieces("one\n\ntwo\n\nthree", None)
    assert p.text == "one\n\ntwo\n\nthree"


def test_paragraphs_are_never_split_when_they_fit():
    a, b = "a" * 1000, "b" * 1000
    pieces = _pieces(f"{a}\n\n{b}", None)
    assert [p.text for p in pieces] == [a, b]


def test_every_piece_is_within_the_limit():
    text = "\n\n".join(("word " * 50).strip() for _ in range(40))
    pieces = _pieces(text, None)
    assert len(pieces) > 1
    assert all(len(p.text) <= MAX_PASSAGE_CHARS for p in pieces)


def test_no_text_is_lost_when_splitting():
    words = [f"w{i}" for i in range(2000)]
    pieces = _pieces(" ".join(words), None)
    rejoined = " ".join(p.text for p in pieces).split()
    assert rejoined == words


def test_split_long_keeps_a_short_paragraph_whole():
    assert _split_long("short") == ["short"]


def test_split_long_breaks_on_line_ends_first():
    # Two 800-character lines do not fit together, so each line is its own
    # piece; shorter lines are packed together.
    line = "x" * 800
    assert _split_long(f"{line}\n{line}\n{line}") == [line, line, line]
    short = "y" * 500
    assert _split_long(f"{short}\n{short}\n{short}\n{short}") == [
        f"{short}\n{short}", f"{short}\n{short}"]


def test_split_long_cuts_a_line_with_no_spaces_hard():
    out = _split_long("z" * (MAX_PASSAGE_CHARS * 2 + 10))
    assert [len(p) for p in out] == [MAX_PASSAGE_CHARS, MAX_PASSAGE_CHARS, 10]


def test_split_long_prefers_to_cut_at_a_space():
    line = "a" * (MAX_PASSAGE_CHARS - 5) + " " + "b" * 50
    out = _split_long(line)
    assert out == ["a" * (MAX_PASSAGE_CHARS - 5), "b" * 50]


# --- Text files -----------------------------------------------------------------------


def test_text_file_with_a_utf8_bom_is_read_without_it():
    result = parse("﻿".encode() + LONG_ENOUGH.encode(), "txt")
    assert result.passages[0].text == LONG_ENOUGH


def test_text_file_keeps_non_ascii_letters():
    text = "Café caches: naïve résumé of the Größe of a TLB, 缓存局部性."
    result = parse(text.encode("utf-8"), "md")
    assert result.passages[0].text == text


def test_text_file_that_is_not_utf8_is_refused_with_a_safe_message():
    data = "Caché déjà vu, numéro un, über alles.".encode("latin-1")
    with pytest.raises(ParseError) as err:
        parse(data, "txt")
    assert "UTF-8" in str(err.value) and "Caché" not in str(err.value)


def test_text_file_has_one_unit_and_no_unit_numbers():
    result = parse(LONG_ENOUGH.encode(), "txt")
    assert result.unit_count == 1
    assert all(p.unit is None for p in result.passages)
    assert result.ocr_units == 0 and result.ocr_skipped == 0


def test_text_files_never_call_the_reader():
    called = []
    parse(LONG_ENOUGH.encode(), "txt", read_images=lambda units: called.append(units) or {})
    assert called == []


def test_unknown_type_given_to_parse_is_refused():
    with pytest.raises(ParseError):
        parse(b"anything at all here", "exe")


def test_too_little_text_messages_differ_with_and_without_a_reader():
    with pytest.raises(ParseError) as without:
        parse(b"tiny", "txt")
    with pytest.raises(ParseError) as with_reader:
        parse(b"tiny", "txt", read_images=lambda units: {})
    assert "not supported" in str(without.value)
    assert "even in its pictures" in str(with_reader.value)


# --- Zip guard (PPTX, DOCX) ----------------------------------------------------------------


def zipped(files):
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
        for name, data in files.items():
            z.writestr(name, data)
    return buf.getvalue()


def test_check_zip_accepts_a_small_zip():
    _check_zip(zipped({"a.xml": b"<a/>"}), "bad", "big")


def test_check_zip_refuses_something_that_is_not_a_zip():
    with pytest.raises(ParseError, match="^bad$"):
        _check_zip(b"PK not really", "bad", "big")


def test_check_zip_refuses_a_zip_bomb(monkeypatch):
    monkeypatch.setattr(parser, "MAX_ZIP_UNZIPPED_BYTES", 1000)
    bomb = zipped({"a.xml": b"0" * 5000})  # compresses to a few bytes
    assert len(bomb) < 1000
    with pytest.raises(ParseError, match="^big$"):
        _check_zip(bomb, "bad", "big")


def test_check_zip_adds_up_every_file(monkeypatch):
    monkeypatch.setattr(parser, "MAX_ZIP_UNZIPPED_BYTES", 1000)
    files = {f"f{i}.xml": b"0" * 300 for i in range(4)}  # 1200 in all
    with pytest.raises(ParseError, match="^big$"):
        _check_zip(zipped(files), "bad", "big")


@pytest.mark.parametrize("file_type", ["pptx", "docx"])
def test_office_types_refuse_random_bytes(file_type):
    with pytest.raises(ParseError):
        parse(b"this is not an office file at all", file_type)


# --- Pictures ----------------------------------------------------------------------


def picture(size, mode="RGB", fmt="PNG"):
    buf = io.BytesIO()
    Image.new(mode, size, "white").save(buf, format=fmt)
    return buf.getvalue()


def test_tiny_pictures_are_dropped():
    assert _image_from_bytes(picture((MIN_IMAGE_SIDE - 1, 500))) is None
    assert _image_from_bytes(picture((500, MIN_IMAGE_SIDE - 1))) is None


def test_a_picture_at_the_minimum_side_is_kept():
    out = _image_from_bytes(picture((MIN_IMAGE_SIDE, MIN_IMAGE_SIDE)))
    assert out is not None and out[:2] == b"\xff\xd8"  # JPEG


def test_large_pictures_are_scaled_down_to_the_max_side():
    out = _image_from_bytes(picture((OCR_IMAGE_MAX_SIDE * 2, 300)))
    with Image.open(io.BytesIO(out)) as img:
        assert max(img.size) == OCR_IMAGE_MAX_SIDE
        assert img.format == "JPEG"


def test_transparent_and_grayscale_pictures_become_rgb_jpeg():
    for mode in ("RGBA", "L", "P"):
        out = _image_from_bytes(picture((200, 200), mode=mode))
        with Image.open(io.BytesIO(out)) as img:
            assert img.mode == "RGB"


def test_too_many_pixels_is_refused(monkeypatch):
    monkeypatch.setattr(parser, "MAX_IMAGE_PIXELS", 100 * 100)
    with Image.new("RGB", (101, 100)) as img:
        assert _prepare_image(img) is None


def test_broken_picture_bytes_are_ignored():
    assert _image_from_bytes(b"\x89PNG\r\n\x1a\n not really a png") is None
    assert _image_from_bytes(b"") is None


def test_unit_images_is_a_plain_record():
    u = UnitImages(unit=None, images=[b"x"])
    assert u.unit is None and u.images == [b"x"]
