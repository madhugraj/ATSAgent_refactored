"""Test-only extractors run in the parse child process (see test_parse_isolation).

They live in their own small module because the child imports them by name.
The "document" each receives is a marker directory path (UTF-8 bytes) under the
test's tmp_path, so the tests can see from the parent what the child did.
"""

from __future__ import annotations

import os
import time
from pathlib import Path

SLOW_SECONDS = 1.5


def slow_then_mark(filename: str, content: bytes) -> str:
    """Record the child's pid, sleep, then write a 'finished' marker.

    If the parent stops the child at the time limit, 'finished' never appears.
    """
    markers = Path(content.decode("utf-8"))
    (markers / "started").write_text(str(os.getpid()))
    time.sleep(SLOW_SECONDS)
    (markers / "finished").write_text("done")
    return "slow done"


def crash(filename: str, content: bytes) -> str:
    """Exit the child without answering, as a segfault in a C parser would."""
    os._exit(3)
