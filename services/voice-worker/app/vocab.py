from __future__ import annotations

import re
import threading
from pathlib import Path

DEFAULT_INITIAL_PROMPT = "Pharmacy billing commands and Indian medicine names."


class VocabManager:
    """Loads medicine_vocab.txt and auto-reloads whenever file mtime or size changes."""

    def __init__(self, vocab_path: Path | str) -> None:
        self.vocab_path = Path(vocab_path)
        self._lock = threading.RLock()
        self._last_mtime_ns: int | None = None
        self._last_size: int | None = None
        self._terms: list[str] = []
        self.reload_if_changed()

    def reload_if_changed(self) -> bool:
        with self._lock:
            if not self.vocab_path.exists() or not self.vocab_path.is_file():
                had_terms = bool(self._terms) or self._last_mtime_ns is not None
                self._terms = []
                self._last_mtime_ns = None
                self._last_size = None
                return had_terms

            stat = self.vocab_path.stat()
            if (
                self._last_mtime_ns == stat.st_mtime_ns
                and self._last_size == stat.st_size
            ):
                return False

            raw = self.vocab_path.read_text(encoding="utf-8", errors="replace")
            parsed: list[str] = []
            seen: set[str] = set()
            for token in re.split(r"[,\r\n]+", raw):
                term = token.strip()
                if term and term not in seen:
                    seen.add(term)
                    parsed.append(term)

            self._terms = parsed
            self._last_mtime_ns = stat.st_mtime_ns
            self._last_size = stat.st_size
            return True

    def get_terms(self) -> list[str]:
        with self._lock:
            self.reload_if_changed()
            return list(self._terms)

    @property
    def vocab_count(self) -> int:
        with self._lock:
            self.reload_if_changed()
            return len(self._terms)

    @property
    def initial_prompt(self) -> str:
        with self._lock:
            self.reload_if_changed()
            if not self._terms:
                return DEFAULT_INITIAL_PROMPT
            return f"Pharmacy medicines and terms: {', '.join(self._terms)}"
