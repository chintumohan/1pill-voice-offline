from __future__ import annotations

import re
from dataclasses import dataclass

DEFAULT_WAKE_WORDS: tuple[str, ...] = ("bill", "add")


@dataclass(frozen=True)
class WakeWordResult:
    accepted: bool
    wakeWord: str | None
    commandText: str

    def to_dict(self) -> dict[str, object]:
        return {
            "accepted": self.accepted,
            "wakeWord": self.wakeWord,
            "commandText": self.commandText,
        }


class WakeWordGate:
    """Lightweight local wake-word / command gate ('bill', 'add')."""

    def __init__(self, wake_words: tuple[str, ...] = DEFAULT_WAKE_WORDS) -> None:
        self.wake_words = tuple(w.strip().lower() for w in wake_words if w.strip())
        escaped = "|".join(re.escape(w) for w in self.wake_words)
        self._pattern = re.compile(
            rf"^(?:(?:hey|ok|okay|hi)[\s,.:;!-]+)?({escaped})\b[\s,.:;!-]*(.*)$",
            flags=re.IGNORECASE,
        )

    def evaluate(self, transcript: str | None) -> WakeWordResult:
        cleaned = re.sub(r"\s+", " ", (transcript or "").strip())
        if not cleaned:
            return WakeWordResult(accepted=False, wakeWord=None, commandText="")

        match = self._pattern.match(cleaned)
        if not match:
            return WakeWordResult(accepted=False, wakeWord=None, commandText="")

        wake_word = match.group(1).lower()
        rest = match.group(2).strip()
        if not rest:
            return WakeWordResult(accepted=False, wakeWord=None, commandText="")

        if wake_word == "bill":
            return WakeWordResult(accepted=True, wakeWord="bill", commandText=rest)

        # For command-verb wake words like "add", preserve the verb so downstream parser
        # receives e.g. "Add Pan-D" intact.
        original_trigger = cleaned[match.start(1) : match.end(1)]
        return WakeWordResult(
            accepted=True,
            wakeWord=wake_word,
            commandText=f"{original_trigger} {rest}",
        )
