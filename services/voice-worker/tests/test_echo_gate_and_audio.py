from __future__ import annotations

import os
import time
from types import SimpleNamespace

import numpy as np

from app.audio import AudioFeedbackManager, EchoGate, MicListener


class _FakeVolumeControl:
    def __init__(self, initial_volume: float) -> None:
        self.volume = initial_volume
        self.history: list[float] = []

    def GetMasterVolume(self) -> float:
        return self.volume

    def SetMasterVolume(self, level: float, _event_context: object = None) -> None:
        self.volume = float(level)
        self.history.append(self.volume)


def test_echo_gate_locks_during_playback_and_cooldown_window() -> None:
    gate = EchoGate(cooldown_ms=200)
    assert gate.is_locked() is False
    assert gate.remaining_cooldown_ms() == 0

    gate.begin_playback()
    assert gate.is_locked() is True
    assert gate.remaining_cooldown_ms() == 200

    time.sleep(0.03)
    assert gate.is_locked() is True

    gate.end_playback()
    assert gate.is_locked() is True
    assert gate.remaining_cooldown_ms() > 0

    # Still locked midway through the 200 ms cooldown
    time.sleep(0.07)
    assert gate.is_locked() is True

    # Unlocked after the ~200 ms cooldown finishes
    time.sleep(0.16)
    assert gate.is_locked() is False
    assert gate.remaining_cooldown_ms() == 0


def test_mic_listener_skips_audio_while_echo_gate_locked() -> None:
    gate = EchoGate(cooldown_ms=150)
    captured: list[np.ndarray] = []
    listener = MicListener(
        echo_gate=gate,
        on_utterance=lambda chunk: captured.append(chunk),
        disable_stream=True,
    )
    speech_chunk = np.full(1600, 0.25, dtype=np.float32)

    gate.begin_playback()
    assert listener.process_audio_chunk(speech_chunk) is False
    assert len(captured) == 0

    gate.end_playback()
    assert listener.process_audio_chunk(speech_chunk) is False
    assert len(captured) == 0

    time.sleep(0.18)
    assert listener.process_audio_chunk(speech_chunk) is True
    assert len(captured) == 1


def test_pycaw_music_ducking_and_volume_restore() -> None:
    music_vol = _FakeVolumeControl(0.85)
    browser_vol = _FakeVolumeControl(0.70)
    self_vol = _FakeVolumeControl(0.90)
    inactive_vol = _FakeVolumeControl(0.80)

    sessions = [
        SimpleNamespace(Process=SimpleNamespace(pid=99901), State=1, SimpleAudioVolume=music_vol),
        SimpleNamespace(ProcessId=99902, State=1, SimpleAudioVolume=browser_vol),
        SimpleNamespace(ProcessId=os.getpid(), State=1, SimpleAudioVolume=self_vol),
        SimpleNamespace(ProcessId=99903, State=0, SimpleAudioVolume=inactive_vol),
    ]

    observed_volumes_during_tts: list[float] = []

    def fake_tts(_text: str) -> bool:
        observed_volumes_during_tts.extend([music_vol.volume, browser_vol.volume])
        return True

    gate = EchoGate(cooldown_ms=120)
    manager = AudioFeedbackManager(
        echo_gate=gate,
        speaker_mode="VOICE_CHIME",
        duck_level=0.18,
        session_provider=lambda: sessions,
        chime_player=lambda: True,
        tts_speaker=fake_tts,
        com_init=lambda: True,
        com_uninit=lambda: None,
    )

    result = manager.play_feedback("Added Dolo 650", is_total=False)

    assert result["ok"] is True
    assert result["ducked"] is True
    assert result["duckedSessions"] == 2
    assert result["duckLevel"] == 0.18
    assert result["restored"] is True
    assert result["chimePlayed"] is True
    assert result["ttsSpoken"] is True
    assert result["fallbackReason"] is None

    # During TTS playback, active non-self sessions were ducked to 0.18
    assert observed_volumes_during_tts == [0.18, 0.18]

    # After playback finishes, original volumes are restored and self/inactive untouched
    assert music_vol.volume == 0.85
    assert browser_vol.volume == 0.70
    assert self_vol.volume == 0.90
    assert self_vol.history == []
    assert inactive_vol.volume == 0.80
    assert inactive_vol.history == []

    # Echo gate remains locked for cooldown after playback
    assert gate.is_locked() is True


def test_pycaw_fallback_when_zero_sessions_or_os_error() -> None:
    gate = EchoGate(cooldown_ms=50)
    no_session_manager = AudioFeedbackManager(
        echo_gate=gate,
        session_provider=lambda: [],
        chime_player=lambda: True,
        tts_speaker=lambda _text: True,
        com_init=lambda: True,
        com_uninit=lambda: None,
    )

    res_empty = no_session_manager.play_feedback("Test")
    assert res_empty["ok"] is True
    assert res_empty["ducked"] is False
    assert res_empty["duckedSessions"] == 0
    assert res_empty["restored"] is True
    assert res_empty["fallbackReason"] == "no_active_audio_sessions"

    def raise_os_error() -> list[object]:
        raise OSError("Audio endpoint unavailable")

    error_manager = AudioFeedbackManager(
        echo_gate=EchoGate(cooldown_ms=50),
        session_provider=raise_os_error,
        chime_player=lambda: False,
        tts_speaker=lambda _text: False,
        com_init=lambda: False,
        com_uninit=lambda: None,
    )

    res_err = error_manager.play_feedback("Test")
    assert res_err["ok"] is True
    assert res_err["ducked"] is False
    assert res_err["duckedSessions"] == 0
    assert res_err["restored"] is True
    assert "audio_session_unavailable" in str(res_err["fallbackReason"])


def test_speaker_modes_respect_chime_only_and_mute_totals() -> None:
    spoken_messages: list[str] = []
    manager = AudioFeedbackManager(
        echo_gate=EchoGate(cooldown_ms=10),
        speaker_mode="MUTE_TOTALS",
        session_provider=lambda: [],
        chime_player=lambda: True,
        tts_speaker=lambda text: spoken_messages.append(text) or True,
        com_init=lambda: True,
        com_uninit=lambda: None,
    )

    # Total announcement muted in MUTE_TOTALS mode
    res_total = manager.play_feedback("Total is 240 rupees", is_total=True)
    assert res_total["chimePlayed"] is True
    assert res_total["ttsSpoken"] is False
    assert spoken_messages == []

    # Line item announcement still speaks in MUTE_TOTALS mode
    res_item = manager.play_feedback("Added 1 strip Dolo 650", is_total=False)
    assert res_item["chimePlayed"] is True
    assert res_item["ttsSpoken"] is True
    assert spoken_messages == ["Added 1 strip Dolo 650"]

    # CHIME_ONLY suppresses all TTS
    res_chime_only = manager.play_feedback("Added Pan-D", is_total=False, mode="CHIME_ONLY")
    assert res_chime_only["chimePlayed"] is True
    assert res_chime_only["ttsSpoken"] is False
    assert len(spoken_messages) == 1
