"""Document text extraction — the Python shadow of the TS parser's engine.

Parity target: ATSAgent ``src/lib/cv-text.server.ts`` ``extractTextLocal``
(PDF via pdf.js with hidden-text classification, DOCX via unzip + XML run
stripping, everything else as UTF-8 text). Constants and marker semantics
live in ``app.hidden_text``.

PDF engine: pdfminer.six with a small interpreter/aggregator subclass that
restores the two facts pdfminer's layout does not carry by itself:

- render mode (``Tr``): ``do_Tr`` is registered on the interpreter (pdfminer
  dispatches any operator with a ``do_<name>`` method) and stamped onto every
  ``LTChar`` the aggregator creates from then on (render_char override);
- what was painted before each character, in stream order: the aggregator
  keeps two running page flags, as the TS classifier (``classifyRuns`` in
  ``packages/security/src/shared/document-hidden-text.ts``) does at each
  show-text op, and stamps them onto every character when it is drawn:
  - ``painted_background``: a non-white (or unknown-colour) filled shape or
    an image was drawn earlier on the page. White text is visible only then
    (a scanned CV's white OCR layer over its page image stays);
  - ``painted_image``: an image was drawn earlier on the page. Invisible
    render-mode text (Tr 3/7) is visible only then (the OCR layer of a scan);
    a filled shape does not make invisible text visible.
  Text drawn before the shape or image stays hidden, as in pdf.js.
- off-page text: a glyph whose origin is outside the page box is dropped
  with no marker (pdf.js leaves it out of the text content); one more than
  5 points outside counts as hidden (TS ``pdfPageVisibleText``).
"""

from __future__ import annotations

import io
import re
import zipfile
from collections.abc import Callable, Iterable, Sequence
from typing import Any

from pdfminer.converter import PDFPageAggregator
from pdfminer.layout import LAParams, LTChar, LTTextLine
from pdfminer.pdfcolor import PDFColorSpace
from pdfminer.pdffont import PDFFont
from pdfminer.pdfinterp import (
    PDFGraphicState,
    PDFPageInterpreter,
    PDFResourceManager,
    PDFStackT,
)
from pdfminer.pdfpage import PDFPage
from pdfminer.pdftypes import PDFStream
from pdfminer.psparser import PSLiteral
from pdfminer.utils import Matrix, PathSegment

from app.hidden_text import (
    NEAR_WHITE,
    TINY_FONT_PT,
    with_hidden_marker,
)
from app.hidden_text import (
    strip_hidden_docx_runs as _strip_hidden_docx_runs,
)

MAX_PAGES = 30
# Text whose origin lies further than this outside the page box is off the page (TS: 5).
OFF_PAGE_PT = 5
MAX_DOCX_XML_BYTES = 20_000_000
_WS = re.compile(r"\s+")


def extract_text(filename: str, content: bytes) -> str:
    """Dispatch on the file name — same rules as extractTextLocal."""
    name = filename.lower()
    if name.endswith(".pdf"):
        return _pdf_text(content)
    if name.endswith(".docx"):
        return _docx_text(content)
    return content.decode("utf-8", errors="replace").strip()


# --------------------------------------------------------------------- DOCX


def _docx_text(content: bytes) -> str:
    """Unzip word/document.xml, strip hidden runs, decode entities — the exact
    regex pipeline of the TS extractor."""
    try:
        with zipfile.ZipFile(io.BytesIO(content)) as zf:
            xml_bytes = zf.read("word/document.xml")
    except (zipfile.BadZipFile, KeyError):
        return ""
    if len(xml_bytes) > MAX_DOCX_XML_BYTES:
        return ""
    xml = xml_bytes.decode("utf-8", errors="replace")
    visible_xml, hidden = _strip_hidden_docx_runs(xml)
    text = visible_xml.replace("</w:p>", "\n").strip()
    text = re.sub(r"<[^>]+>", " ", text)
    for entity, char in (("&amp;", "&"), ("&lt;", "<"), ("&gt;", ">")):
        text = text.replace(entity, char)
    text = re.sub(r"[ \t]+", " ", text).strip()
    return with_hidden_marker(text, hidden)


# ---------------------------------------------------------------------- PDF


class _ShadowLTChar(LTChar):
    """LTChar plus the render mode (Tr) active when it was drawn, and what had
    been painted on the page before it (stream order)."""

    rendermode: int = 0
    after_background: bool = False
    after_image: bool = False


class ShadowPageAggregator(PDFPageAggregator):
    """PDFPageAggregator whose characters remember their render mode."""

    def __init__(self, rsrcmgr: PDFResourceManager, laparams: LAParams | None = None) -> None:
        super().__init__(rsrcmgr, laparams=laparams)
        self._rendermode = 0
        # Running page flags, in stream order (reset per page by the caller).
        self.painted_background = False
        self.painted_image = False

    def set_rendermode(self, rendermode: int) -> None:
        self._rendermode = rendermode

    def paint_path(
        self,
        gstate: PDFGraphicState,
        stroke: bool,
        fill: bool,
        evenodd: bool,
        path: Sequence[PathSegment],
    ) -> None:
        super().paint_path(gstate, stroke, fill, evenodd, path)
        # A filled shape that is not white makes white text drawn after it
        # visible. An unknown fill colour counts, as in TS (fill === null).
        if fill:
            lum = _color_luminance(gstate.ncolor)
            if lum is None or lum < NEAR_WHITE:
                self.painted_background = True

    def render_image(self, name: str, stream: PDFStream) -> None:
        self.painted_image = True
        self.painted_background = True
        super().render_image(name, stream)

    def render_char(
        self,
        matrix: Matrix,
        font: PDFFont,
        fontsize: float,
        scaling: float,
        rise: float,
        cid: int,
        ncs: PDFColorSpace,
        graphicstate: PDFGraphicState,
    ) -> float:
        try:
            text = font.to_unichr(cid)
            assert isinstance(text, str)
        except Exception:  # noqa: BLE001 — undefined cid: same placeholder as base
            text = f"(cid:{cid})"
        textwidth = font.char_width(cid)
        textdisp = font.char_disp(cid)
        item = _ShadowLTChar(
            matrix,
            font,
            fontsize,
            scaling,
            rise,
            text,
            textwidth,
            textdisp,
            ncs,
            graphicstate,
        )
        item.rendermode = self._rendermode
        item.after_background = self.painted_background
        item.after_image = self.painted_image
        self.cur_item.add(item)
        return item.adv


class ShadowInterpreter(PDFPageInterpreter):
    """PDFPageInterpreter with the Tr operator registered (pdfminer dispatches
    any operator with a do_<name> method)."""

    def do_Tr(self, mode: PDFStackT) -> None:
        value = mode[0] if isinstance(mode, list) else mode
        try:
            rendermode = int(value)  # type: ignore[arg-type]
        except (TypeError, ValueError):
            return
        device = self.device
        if hasattr(device, "set_rendermode"):
            device.set_rendermode(rendermode)


def _color_luminance(color: Any) -> float | None:
    """Luminance of a pdfminer colour (1/3/4-component tuple or ColorSpace-less)."""
    if color is None or isinstance(color, PSLiteral):
        return None
    try:
        values = [float(v) for v in color]
    except (TypeError, ValueError):
        return None
    if not values:
        return None
    if len(values) == 1:
        r = g = b = float(values[0])
    elif len(values) == 3:
        r, g, b = (float(v) for v in values)
    elif len(values) == 4:
        c, m, y, k = (float(v) for v in values)
        r, g, b = (1 - min(1, c + k), 1 - min(1, m + k), 1 - min(1, y + k))
    else:
        return None
    return 0.2126 * r + 0.7152 * g + 0.0722 * b


def _walk_lines(obj: Any, visit: Callable[[LTTextLine], None]) -> None:
    """Visit every LTTextLine in the layout tree."""

    if isinstance(obj, LTTextLine):
        visit(obj)
        return
    try:
        children: Iterable[object] = iter(obj)
    except TypeError:
        return
    for child in children:
        _walk_lines(child, visit)


def _page_lines(page: object) -> dict[LTTextLine, list[_ShadowLTChar]]:
    """Each text line on the page with its characters, in layout order."""
    lines: dict[LTTextLine, list[_ShadowLTChar]] = {}

    def visit(line: LTTextLine) -> None:
        chars: list[_ShadowLTChar] = []

        def walk(obj: Any) -> None:
            try:
                children: Iterable[object] = iter(obj)
            except TypeError:
                return
            for child in children:
                if isinstance(child, _ShadowLTChar):
                    chars.append(child)
                walk(child)

        walk(line)
        lines[line] = chars

    _walk_lines(page, visit)
    return lines


def _pdf_text(content: bytes) -> str:
    """Per-line classification with the TS thresholds, then the same
    whitespace collapse and marker semantics. Raises ValueError when the
    document cannot be parsed at all (the worker answers 422)."""
    if not content:
        return ""
    hidden: list[str] = []
    pages: list[str] = []
    page_count = 0
    try:
        rsrcmgr = PDFResourceManager()
        laparams = LAParams()
        device = ShadowPageAggregator(rsrcmgr, laparams=laparams)
        interpreter = ShadowInterpreter(rsrcmgr, device)
        for page in PDFPage.get_pages(io.BytesIO(content)):
            page_count += 1
            if page_count > MAX_PAGES:
                return ""
            device.set_rendermode(0)
            device.painted_background = False
            device.painted_image = False
            interpreter.process_page(page)
            layout = device.get_result()
            lines = _page_lines(layout)
            # The page box in the layout's own space (pdfminer moves the box
            # origin to 0,0 and applies the page rotation to text and box alike).
            bx0, by0, bx1, by1 = layout.bbox
            visible_lines: list[str] = []
            for line, chars in lines.items():
                if not chars:
                    continue
                visible_chars: list[str] = []
                line_hidden: list[str] = []
                for ch in chars:
                    text = ch.get_text()
                    if not text.strip():
                        continue
                    # Judged per character from the flags stamped when it was
                    # drawn (pdf.js: at each show-text op, in stream order).
                    invisible = ch.rendermode in (3, 7) and not ch.after_image
                    lum = _color_luminance(ch.graphicstate.ncolor if ch.graphicstate else None)
                    white = lum is not None and lum >= NEAR_WHITE and not ch.after_background
                    tiny = float(ch.size) < TINY_FONT_PT
                    ox, oy = ch.matrix[4], ch.matrix[5]
                    # pdf.js leaves a glyph out of the text content altogether
                    # when its origin is outside the page box (on the left, the
                    # whole glyph): no text and no marker. Same here.
                    if ox + (ch.x1 - ch.x0) < bx0 or ox > bx1 or oy < by0 or oy > by1:
                        continue
                    # TS then drops what lies more than 5 points outside the box
                    # as hidden (pdfPageVisibleText, at the item's origin).
                    off_page = (
                        ox < bx0 - OFF_PAGE_PT
                        or ox > bx1 + OFF_PAGE_PT
                        or oy < by0 - OFF_PAGE_PT
                        or oy > by1 + OFF_PAGE_PT
                    )
                    if invisible or white or tiny or off_page:
                        line_hidden.append(text)
                    else:
                        visible_chars.append(text)
                if visible_chars and not line_hidden:
                    visible_lines.append(line.get_text())
                elif visible_chars:
                    visible_lines.append("".join(visible_chars))
                hidden.extend(line_hidden)
            pages.append(_WS.sub(" ", "\n".join(visible_lines)).strip())
            # kept for parity with the TS marker semantics
    except Exception as e:  # noqa: BLE001 — unparseable documents are a 422
        raise ValueError("could not parse") from e
    text = _WS.sub(" ", " ".join(pages)).strip()
    return with_hidden_marker(text, hidden)
