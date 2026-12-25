from __future__ import annotations

import os
import time
from pathlib import Path

from app.vocab import DEFAULT_INITIAL_PROMPT, VocabManager
from app.wakeword import WakeWordGate


def test_wake_word_gate_accepts_bill_and_add_and_rejects_chatter() -> None:
    gate = WakeWordGate()

    res1 = gate.evaluate("Bill add 2 strips Dolo 650")
    assert res1.accepted is True
    assert res1.wakeWord == "bill"
    assert res1.commandText == "add 2 strips Dolo 650"

    res2 = gate.evaluate("Add Pan-D")
    assert res2.accepted is True
    assert res2.wakeWord == "add"
    assert res2.commandText == "Add Pan-D"

    res3 = gate.evaluate("Hey bill, hold bill")
    assert res3.accepted is True
    assert res3.wakeWord == "bill"
    assert res3.commandText == "hold bill"

    chatter = gate.evaluate("hello how is the weather")
    assert chatter.accepted is False
    assert chatter.wakeWord is None
    assert chatter.commandText == ""

    empty_bill = gate.evaluate("bill")
    assert empty_bill.accepted is False

    blank = gate.evaluate("   ")
    assert blank.accepted is False


def test_vocab_manager_loads_and_reloads_on_mtime_edit(tmp_path: Path) -> None:
    vocab_file = tmp_path / "medicine_vocab.txt"
    manager = VocabManager(vocab_file)

    assert manager.vocab_count == 0
    assert manager.initial_prompt == DEFAULT_INITIAL_PROMPT

    vocab_file.write_text("Dolo 650, Pan-D, strip, tablet\n", encoding="utf-8")
    assert manager.reload_if_changed() is True
    assert manager.vocab_count == 4
    assert "Dolo 650" in manager.initial_prompt
    assert "Pan-D" in manager.initial_prompt

    # Calling again without modification should not trigger reload
    assert manager.reload_if_changed() is False

    # Simulate file edit with updated content & explicitly bumped mtime
    vocab_file.write_text("Dolo 650, Pan-D, Augmentin 625 Duo, Telma 40, strip, tablet\n", encoding="utf-8")
    stat = vocab_file.stat()
    os.utime(vocab_file, ns=(stat.st_atime_ns, stat.st_mtime_ns + 1_000_000_000))

    assert manager.vocab_count == 6
    assert "Augmentin 625 Duo" in manager.initial_prompt
    assert "Telma 40" in manager.initial_prompt

    # Deleting vocab file resets gracefully
    vocab_file.unlink()
    assert manager.vocab_count == 0
    assert manager.initial_prompt == DEFAULT_INITIAL_PROMPT
