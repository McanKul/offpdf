"""Validate the labeled corpus against independent Poppler word geometry."""

from collections import Counter
from copy import deepcopy
import json
from pathlib import Path
import re
import subprocess
import unittest
import xml.etree.ElementTree as ET

ROOT = Path(__file__).resolve().parent


class LayoutError(ValueError):
    """A fixture disagrees with its manifest."""


def validate(case):
    path = ROOT / case["file"]
    info = subprocess.check_output(["pdfinfo", str(path)], text=True)
    rotation = int(re.search(r"^Page rot:\s+(\d+)$", info, re.MULTILINE)[1])
    if rotation != case["rotation"]:
        raise LayoutError("wrong page rotation")
    xml = subprocess.check_output(["pdftotext", "-bbox", str(path), "-"])
    pages = ET.fromstring(xml).findall(".//{*}page")
    index = case["page"]
    if not 0 <= index < len(pages):
        raise LayoutError("page does not exist")
    page = pages[index]
    size = [float(page.attrib[name]) for name in ("width", "height")]
    if rotation in (90, 270):
        size.reverse()
    if size != case["display_size"]:
        raise LayoutError("wrong display size")
    words = []
    for word in page.findall(".//{*}word"):
        box = tuple(float(word.attrib[key]) for key in ("xMin", "yMin", "xMax", "yMax"))
        words.append((box, word.text or ""))
    matched = Counter()
    groups = {}
    for line in case["lines"]:
        group, role = line["group"], line["role"]
        if not group or groups.setdefault(group, role) != role:
            raise LayoutError("invalid group")
        x0, y0, x1, y1 = line["bbox"]
        if not (0 <= x0 < x1 <= size[0] and 0 <= y0 < y1 <= size[1]):
            raise LayoutError("invalid line bounds")
        found = []
        for i, ((wx0, wy0, wx1, wy1), text) in enumerate(words):
            if x0 <= wx0 <= wx1 <= x1 and y0 <= wy0 <= wy1 <= y1:
                matched[i] += 1
                found.append((wy0 if rotation in (90, 270) else wx0, text))
        observed = " ".join(text for _, text in sorted(found))
        if observed != line["text"]:
            raise LayoutError(f"line text mismatch in group {group}")
    if len(matched) != len(words) or set(matched.values()) != {1}:
        raise LayoutError("each word must belong to exactly one labeled line")
    order = case["reading_order"]
    if case["ambiguous"]:
        if order is not None:
            raise LayoutError("ambiguous case must not claim a reading order")
    elif order is None or list(groups) != order:
        raise LayoutError("reading order disagrees with the labeled groups")


class ParagraphLayoutTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        doc = json.loads((ROOT / "manifest.json").read_text(encoding="utf-8"))
        cls.fixtures = doc["fixtures"]

    def test_corpus_has_four_independently_checkable_layouts(self):
        self.assertGreaterEqual(len(self.fixtures), 4)
        self.assertTrue(any(case["ambiguous"] for case in self.fixtures))
        for case in self.fixtures:
            with self.subTest(file=case["file"]):
                validate(case)

    def test_rejects_nonexistent_page(self):
        case = deepcopy(self.fixtures[0])
        case["page"] = 1
        with self.assertRaisesRegex(LayoutError, "page does not exist"):
            validate(case)

    def test_rejects_out_of_page_box(self):
        case = deepcopy(self.fixtures[0])
        case["lines"][0]["bbox"][0] = -1
        with self.assertRaisesRegex(LayoutError, "invalid line bounds"):
            validate(case)

    def test_rejects_mismatched_text(self):
        case = deepcopy(self.fixtures[0])
        case["lines"][1]["text"] = "Wrong label"
        with self.assertRaisesRegex(LayoutError, "line text mismatch"):
            validate(case)

    def test_rejects_asserted_order_for_ambiguous_layout(self):
        case = deepcopy(next(case for case in self.fixtures if case["ambiguous"]))
        case["reading_order"] = ["north", "south"]
        with self.assertRaisesRegex(LayoutError, "must not claim a reading order"):
            validate(case)


if __name__ == "__main__":
    unittest.main()
