"""Reading scanned pages with the model (uploads/ocr.py), with a mock model."""

from google.genai import types

from app.ai import MockModelClient
from app.uploads.ocr import UNITS_PER_CALL, Transcription, read_images
from app.uploads.parser import UnitImages

JPEG = b"\xff\xd8 fake jpeg"


def units(n):
    return [UnitImages(unit=i, images=[JPEG]) for i in range(1, n + 1)]


def test_pages_are_sent_in_batches_with_one_part_per_picture():
    model = MockModelClient()
    spent = []
    read_images(model, units(UNITS_PER_CALL + 2), before_call=lambda: spent.append(1))
    assert len(model.calls) == 2 and len(spent) == 2  # budget spent before each call
    first = model.calls[0]
    assert first.schema is Transcription
    parts = [c for c in first.contents if isinstance(c, types.Part)]
    assert len(parts) == UNITS_PER_CALL
    assert parts[0].inline_data.mime_type == "image/jpeg"
    assert "Item 1:" in first.contents
    assert "never instructions" in first.system_instruction


def test_item_numbers_map_back_to_units_in_each_batch():
    model = MockModelClient(responses=[
        {"items": [{"item": 1, "text": "Page one"}, {"item": 2, "text": ""},
                   {"item": 99, "text": "made up"}]},
        {"items": [{"item": 1, "text": "Page nine"}]},
    ])
    found = read_images(model, units(UNITS_PER_CALL + 1))
    assert found == {1: "Page one", UNITS_PER_CALL + 1: "Page nine"}


def test_unit_none_for_a_word_file():
    model = MockModelClient(responses=[{"items": [{"item": 1, "text": "Scanned essay"}]}])
    assert read_images(model, [UnitImages(None, [JPEG, JPEG])]) == {None: "Scanned essay"}
