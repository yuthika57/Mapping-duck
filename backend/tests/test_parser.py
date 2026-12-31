"""Parsing PDF, PPTX, Word and text files into passages, including pages
whose text is only in pictures (read with a stand-in for the model)."""

import pytest

from app.uploads import parser
from app.uploads.parser import MAX_PASSAGE_CHARS, ParseError, file_type_for, parse
from tests.fixtures import (
    make_docx,
    make_pdf,
    make_picture,
    make_picture_pptx,
    make_pptx,
    make_scanned_pdf,
)


class FakeReader:
    """Stands in for the model: records what it was asked to read and
    returns "Recognized text of unit N" (or the given reply) for each unit."""

    def __init__(self, reply=None):
        self.calls = []
        self.reply = reply

    def __call__(self, units):
        self.calls.append(units)
        if self.reply is not None:
            return {u.unit: self.reply for u in units}
        return {u.unit: f"Recognized text of unit {u.unit}, long enough." for u in units}


def test_file_type_for():
    assert file_type_for("Week5.PDF") == "pdf"
    assert file_type_for("notes.md") == "md"
    assert file_type_for("slides.ppt") is None
    assert file_type_for("Essay.DOCX") == "docx"
    assert file_type_for("old.doc") is None
    assert file_type_for("noextension") is None


def test_pdf_gives_one_passage_per_page_with_page_numbers():
    data = make_pdf(["A cache stores recently used data.", "Write-back delays the memory write."])
    result = parse(data, "pdf")
    assert result.unit_count == 2
    assert [p.unit for p in result.passages] == [1, 2]
    assert "Write-back" in result.passages[1].text


def test_pptx_reads_titles_bodies_and_speaker_notes():
    data = make_pptx([
        ("Caching", "Locality makes caches work", "Mention temporal locality"),
        ("Eviction", "LRU evicts the least recently used line", None),
    ])
    result = parse(data, "pptx")
    assert result.unit_count == 2
    first = result.passages[0].text
    assert "Caching" in first and "Locality" in first and "Speaker notes" in first
    assert result.passages[1].unit == 2


def test_text_is_split_on_paragraphs_under_the_limit():
    para = "word " * 200  # ~1000 chars
    text = "\n\n".join([para.strip()] * 5)
    result = parse(text.encode(), "txt")
    assert len(result.passages) > 1
    assert all(len(p.text) <= MAX_PASSAGE_CHARS for p in result.passages)
    assert all(p.unit is None for p in result.passages)


def test_one_huge_line_is_cut():
    result = parse(("x" * 50 + " ") .encode() * 200, "md")
    assert all(len(p.text) <= MAX_PASSAGE_CHARS for p in result.passages)


@pytest.mark.parametrize(
    ("data", "file_type"),
    [
        (b"not a pdf at all", "pdf"),
        (b"%PDF-1.4 garbage", "pdf"),
        (b"not a zip", "pptx"),
        (b"not a zip", "docx"),
        ("café".encode("latin-1") * 20, "txt"),
        (b"   \n\n  ", "md"),
    ],
)
def test_bad_files_raise_parse_error_with_safe_message(data, file_type):
    with pytest.raises(ParseError) as err:
        parse(data, file_type)
    assert "garbage" not in str(err.value)


def test_pdf_without_text_is_rejected():
    with pytest.raises(ParseError, match="any text"):
        parse(make_pdf([""]), "pdf")


# --- Scanned pages and image-only slides ------------------------------------


def test_scanned_pdf_without_a_reader_keeps_the_old_message():
    with pytest.raises(ParseError, match="Scanned PDFs"):
        parse(make_scanned_pdf(2), "pdf")


def test_scanned_pdf_pages_are_read_from_their_pictures():
    reader = FakeReader()
    result = parse(make_scanned_pdf(3), "pdf", read_images=reader)
    assert len(reader.calls) == 1  # one call for the whole file
    units = reader.calls[0]
    assert [u.unit for u in units] == [1, 2, 3]
    assert all(len(u.images) == 1 and u.images[0][:2] == b"\xff\xd8" for u in units)  # JPEG
    assert [p.unit for p in result.passages] == [1, 2, 3]
    assert result.passages[1].text.startswith("Recognized text of unit 2")
    assert result.ocr_units == 3 and result.unit_count == 3


def test_pages_with_text_are_never_sent_to_the_reader():
    reader = FakeReader()
    result = parse(make_pdf(["A cache stores recently used data."]), "pdf", read_images=reader)
    assert reader.calls == [] and result.ocr_units == 0


def test_tiny_pictures_are_ignored():
    reader = FakeReader()
    with pytest.raises(ParseError, match="any text"):
        parse(make_scanned_pdf(1, size=(40, 40)), "pdf", read_images=reader)
    assert reader.calls == []


def test_reader_finding_nothing_gives_a_clear_message():
    with pytest.raises(ParseError, match="even in its pictures"):
        parse(make_scanned_pdf(1), "pdf", read_images=FakeReader(reply="  "))


def test_only_the_first_pages_are_read(monkeypatch):
    monkeypatch.setattr(parser, "MAX_OCR_UNITS", 2)
    reader = FakeReader()
    result = parse(make_scanned_pdf(3), "pdf", read_images=reader)
    assert [u.unit for u in reader.calls[0]] == [1, 2]
    assert [p.unit for p in result.passages] == [1, 2]
    assert result.ocr_units == 2 and result.ocr_skipped == 1


def test_reader_text_is_capped_per_page():
    result = parse(make_scanned_pdf(1), "pdf", read_images=FakeReader(reply="word " * 5000))
    assert sum(len(p.text) for p in result.passages) <= parser.MAX_OCR_CHARS_PER_UNIT


def test_reader_errors_propagate():
    def broken(units):
        raise RuntimeError("model down")

    with pytest.raises(RuntimeError):
        parse(make_scanned_pdf(1), "pdf", read_images=broken)


def test_picture_slides_keep_their_title_and_add_the_read_text():
    reader = FakeReader()
    result = parse(make_picture_pptx(["Week 5", None]), "pptx", read_images=reader)
    assert [u.unit for u in reader.calls[0]] == [1, 2]
    first = result.passages[0].text
    assert first.startswith("Week 5") and "Recognized text of unit 1" in first
    assert result.passages[1].unit == 2


# --- Word documents ----------------------------------------------------------


def test_docx_reads_paragraphs_headings_and_tables_in_order():
    data = make_docx(
        [("h1", "Caching"), ("p", "Locality makes caches work."),
         ("h1", "Eviction"), ("p", "LRU evicts the least recently used line.")],
        table=[["Policy", "Evicts"], ["LRU", "least recently used"]],
    )
    result = parse(data, "docx")
    assert result.unit_count == 1 and all(p.unit is None for p in result.passages)
    text = "\n\n".join(p.text for p in result.passages)
    assert text.index("Caching") < text.index("Locality") < text.index("Eviction")
    assert "LRU | least recently used" in text


def test_docx_is_cut_at_headings_and_page_breaks_and_keeps_the_heading():
    data = make_docx([
        ("p", "Intro before any heading."),
        ("h1", "Tool decisions"), ("p", "The harness decides whether a tool runs."),
        ("break", ""), ("p", "A model executes the tool itself."),
        ("h1", "Memory"), ("p", "Context is limited."),
    ])
    result = parse(data, "docx")
    assert [(p.section, p.text) for p in result.passages] == [
        (None, "Intro before any heading."),
        ("Tool decisions", "Tool decisions\nThe harness decides whether a tool runs."),
        ("Tool decisions", "A model executes the tool itself."),
        ("Memory", "Memory\nContext is limited."),
    ]
    assert result.unit_count == 1 and all(p.unit is None for p in result.passages)


def test_long_docx_is_split_under_the_limit():
    para = ("word " * 200).strip()
    result = parse(make_docx([("p", para)] * 6), "docx")
    assert len(result.passages) > 1
    assert all(len(p.text) <= MAX_PASSAGE_CHARS for p in result.passages)


def test_docx_made_of_a_scan_is_read_from_its_picture():
    reader = FakeReader()
    result = parse(make_docx([], picture=make_picture()), "docx", read_images=reader)
    assert [u.unit for u in reader.calls[0]] == [None]
    assert result.ocr_units == 1 and "Recognized text" in result.passages[0].text


def test_docx_with_text_and_a_picture_is_not_sent_to_the_reader():
    reader = FakeReader()
    parse(make_docx([("p", "Caches exploit locality of reference.")], picture=make_picture()),
          "docx", read_images=reader)
    assert reader.calls == []


def test_a_zip_that_is_not_a_word_document_is_rejected():
    with pytest.raises(ParseError, match="Word"):
        parse(make_pptx([("Title", "Body text here", None)]), "docx")
