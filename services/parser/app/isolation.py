"""Run one extraction in a child process that can be stopped (9c B.7).

Before this module, ``/parse`` answered 504 at ``PARSE_LIMIT_MS`` but the
extraction thread kept running in the background: a hostile or pathological
document could keep a CPU busy long after its request had ended. Python
threads cannot be killed, so each parse now runs in its own child process,
and the child is terminated (then killed) when the limit is reached.

Design notes:

- Start method ``spawn``: a fresh interpreter per parse, never a fork of the
  multi-threaded web process (forking with threads running can copy a held
  lock into the child). ``forkserver`` would start faster but binds a Unix
  socket under the temp directory, which a read-only root filesystem refuses
  (plan §9 rule 7: no disk writes). A spawned child costs roughly 0.1-0.2 s of
  start-up (interpreter plus the pdfminer import), small next to the limit.
- Document bytes reach the child through the spawn pipe and the text comes
  back over a ``multiprocessing`` pipe: nothing is written to disk.
- The function run in the child must be importable at module level (it is
  pickled by reference); this module imports nothing heavy so the child's own
  start-up stays cheap.
- ``InFlightLimit`` caps how many parses run at once; the caller answers 503
  above the cap instead of queueing.
"""

from __future__ import annotations

import multiprocessing
import threading
import time
from collections.abc import Callable
from multiprocessing.connection import Connection
from multiprocessing.process import BaseProcess

Extractor = Callable[[str, bytes], str]

# Seconds a terminated child gets to exit before it is killed outright.
_TERMINATE_GRACE_S = 1.0

_CTX = multiprocessing.get_context("spawn")


class ParseTimeout(Exception):
    """The child did not finish within the limit; it has been stopped."""


class ParseFailed(Exception):
    """The child raised, crashed or returned something unusable."""


class InFlightLimit:
    """A non-blocking counter of parses in progress, safe across threads."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._in_flight = 0

    def try_acquire(self, cap: int) -> bool:
        with self._lock:
            if self._in_flight >= cap:
                return False
            self._in_flight += 1
            return True

    def release(self) -> None:
        with self._lock:
            self._in_flight = max(0, self._in_flight - 1)

    @property
    def in_flight(self) -> int:
        with self._lock:
            return self._in_flight


def _child_main(conn: Connection, extractor: Extractor, filename: str, content: bytes) -> None:
    """Child entry point: run the extractor and send back ("ok", text) or ("err", "")."""
    try:
        text = extractor(filename, content)
        if not isinstance(text, str):
            raise TypeError("extractor returned a non-string")
        conn.send(("ok", text))
    except BaseException:  # noqa: BLE001 — the reason never leaves the child
        conn.send(("err", ""))
    finally:
        conn.close()


def _stop(process: BaseProcess) -> None:
    """Terminate the child, kill it if it lingers, and reap it."""
    if process.pid is None:  # never started
        return
    if process.is_alive():
        process.terminate()
        process.join(_TERMINATE_GRACE_S)
    if process.is_alive():
        process.kill()
    process.join()


def run_extraction(extractor: Extractor, filename: str, content: bytes, timeout_s: float) -> str:
    """Run ``extractor(filename, content)`` in a child process, blocking.

    Returns the text, raises ``ParseTimeout`` when ``timeout_s`` elapses (the
    child is stopped before this returns) or ``ParseFailed`` for any other
    failure. Call it from a worker thread, not the event loop.
    """
    deadline = time.monotonic() + timeout_s
    receiver, sender = _CTX.Pipe(duplex=False)
    process = _CTX.Process(
        target=_child_main,
        args=(sender, extractor, filename, content),
        daemon=True,
    )
    try:
        process.start()
        # The parent keeps only the receiving end, so EOF is seen if the child dies.
        sender.close()
        remaining = max(0.0, deadline - time.monotonic())
        if not receiver.poll(remaining):
            raise ParseTimeout
        try:
            status, text = receiver.recv()
        except (EOFError, OSError) as exc:  # the child died without answering
            raise ParseFailed from exc
        if status != "ok" or not isinstance(text, str):
            raise ParseFailed
        # The child exits right after sending; give it a moment before _stop.
        process.join(_TERMINATE_GRACE_S)
        return text
    finally:
        _stop(process)
        receiver.close()
        sender.close()
