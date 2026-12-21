"""Build the small, synthetic paragraph fixtures without a runtime dependency."""

from pathlib import Path

ROOT = Path(__file__).resolve().parent
WIDTH, HEIGHT = 360, 480


def emit_pdf(path, lines, rotate=0):
    # Use the standard Type 1 font dictionaries and Tj text used by the
    # source-edit corpus. No font files, external images or private text.
    statements = []
    for x, y, font, size, text in lines:
        literal = text.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")
        statements.append(f"BT /{font} {size} Tf {x} {y} Td ({literal}) Tj ET\n")
    content = "".join(statements).encode("ascii")
    objects = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        (f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 {WIDTH} {HEIGHT}] /Rotate {rotate} "
         "/Contents 6 0 R /Resources << /Font << /F1 4 0 R /F2 5 0 R >> >> >>").encode(),
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Times-Bold >>",
        f"<< /Length {len(content)} >>\nstream\n".encode() + content + b"endstream",
    ]
    output = bytearray(b"%PDF-1.7\n")
    offsets = [0]
    for i, obj in enumerate(objects, 1):
        offsets.append(len(output))
        output += f"{i} 0 obj\n".encode() + obj + b"\nendobj\n"
    start = len(output)
    output += f"xref\n0 {len(offsets)}\n0000000000 65535 f \n".encode()
    for offset in offsets[1:]:
        output += f"{offset:010} 00000 n \n".encode()
    output += f"trailer\n<< /Size {len(offsets)} /Root 1 0 R >>\nstartxref\n{start}\n%%EOF\n".encode()
    path.write_bytes(output)


def main():
    emit_pdf(ROOT / "single-column.pdf", [
        (36, 448, "F1", 9, "Field notes"),
        (36, 402, "F1", 12, "The stone path follows the river-"),
        (36, 387, "F1", 12, "bank toward a quiet garden."),
        (36, 345, "F1", 12, "A second trail crosses the meadow."),
        (36, 330, "F1", 12, "It returns to the wooden bridge."),
        (36, 30, "F1", 9, "Synthetic page footer"),
    ])
    emit_pdf(ROOT / "two-columns.pdf", [
        (36, 402, "F1", 11, "Map of the western trail"),
        (193, 402, "F1", 11, "Notes for the eastern trail"),
        (36, 388, "F1", 11, "The path crosses a field."),
        (193, 388, "F1", 11, "The path follows the wall."),
    ])
    emit_pdf(ROOT / "list-mixed-fonts.pdf", [
        (36, 420, "F2", 15, "Packing list"),
        (36, 385, "F1", 11, "1. Carry"),
        (78, 385, "F2", 11, "a map"),
        (114, 385, "F1", 11, "in the top pocket."),
        (49, 371, "F1", 11, "Keep it dry in rain."),
        (36, 343, "F1", 11, "2. Bring a bottle."),
    ])
    emit_pdf(ROOT / "rotated-ambiguous.pdf", [
        (36, 340, "F1", 12, "North note"),
        (36, 324, "F1", 12, "First line in this box."),
        (196, 340, "F1", 12, "South note"),
        (196, 324, "F1", 12, "First line in this box."),
    ], rotate=90)


if __name__ == "__main__":
    main()
