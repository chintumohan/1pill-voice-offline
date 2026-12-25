from __future__ import annotations

import os
import threading
import time
from typing import Any, Callable

import numpy as np

from .config import ALLOWED_SPEAKER_MODES

DEFAULT_DUCK_LEVEL = 0.18


class EchoGate:
    """Thread-safe half-duplex gate locking mic capture during playback + cooldown."""

    def __init__(self, cooldown_ms: int = 200) -> None:
        self._cooldown_ms = max(0, int(cooldown_ms))
        self._lock = threading.RLock()
        self._playing = False
        self._cooldown_until = 0.0

    @property
    def cooldown_ms(self) -> int:
        return self._cooldown_ms

    @cooldown_ms.setter
    def cooldown_ms(self, value: int) -> None:
        with self._lock:
            self._cooldown_ms = max(0, int(value))

    def begin_playback(self) -> None:
        with self._lock:
            self._playing = True

    def end_playback(self) -> None:
        with self._lock:
            self._playing = False
            self._cooldown_until = time.monotonic() + (self._cooldown_ms / 1000.0)

    def is_locked(self) -> bool:
        with self._lock:
            if self._playing:
                return True
            return time.monotonic() < self._cooldown_until

    def remaining_cooldown_ms(self) -> int:
        with self._lock:
            if self._playing:
                return self._cooldown_ms
            remaining = self._cooldown_until - time.monotonic()
            if remaining <= 0:
                return 0
            return int(round(remaining * 1000.0))


def _default_com_init() -> bool:
    try:
        import comtypes

        comtypes.CoInitialize()
        return True
    except Exception:
        return False


def _default_com_uninit() -> None:
    try:
        import comtypes

        comtypes.CoUninitialize()
    except Exception:
        pass


def _default_get_sessions() -> list[Any]:
    from pycaw.pycaw import AudioUtilities

    return list(AudioUtilities.GetAllSessions())


def _extract_volume_interface(session: Any) -> Any:
    simple = getattr(session, "SimpleAudioVolume", None)
    if simple is not None and hasattr(simple, "GetMasterVolume") and hasattr(simple, "SetMasterVolume"):
        return simple

    ctl = getattr(session, "_ctl", None)
    if ctl is not None:
        from pycaw.pycaw import ISimpleAudioVolume

        return ctl.QueryInterface(ISimpleAudioVolume)
    return None


def _extract_session_pid(session: Any) -> int | None:
    pid = getattr(session, "ProcessId", None)
    if isinstance(pid, int):
        return pid
    proc = getattr(session, "Process", None)
    if proc is not None:
        proc_pid = getattr(proc, "pid", None)
        if isinstance(proc_pid, int):
            return proc_pid
    return None


def _default_chime_player() -> bool:
    """Plays a gentle two-tone public-safe chime using sounddevice or winsound fallback."""
    try:
        import sounddevice as sd

        sample_rate = 22050
        t1 = np.linspace(0, 0.065, int(sample_rate * 0.065), endpoint=False)
        t2 = np.linspace(0, 0.085, int(sample_rate * 0.085), endpoint=False)
        env1 = np.sin(np.pi * np.linspace(0, 1, len(t1)))
        env2 = np.sin(np.pi * np.linspace(0, 1, len(t2)))
        tone1 = 0.18 * np.sin(2.0 * np.pi * 880.0 * t1) * env1
        tone2 = 0.18 * np.sin(2.0 * np.pi * 1174.66 * t2) * env2
        waveform = np.concatenate([tone1, tone2]).astype(np.float32)
        sd.play(waveform, samplerate=sample_rate, blocking=True)
        return True
    except Exception:
        try:
            import winsound

            winsound.Beep(880, 65)
            winsound.Beep(1175, 85)
            return True
        except Exception:
            return False


def _default_tts_speaker(text: str) -> bool:
    try:
        import pyttsx3

        engine = pyttsx3.init()
        try:
            engine.setProperty("rate", 178)
            engine.setProperty("volume", 0.95)
            engine.say(text)
            engine.runAndWait()
        finally:
            try:
                engine.stop()
            except Exception:
                pass
        return True
    except Exception:
        return False


def list_microphones() -> tuple[list[dict[str, Any]], bool]:
    """Enumerates input microphones via sounddevice with safe fallback."""
    try:
        import sounddevice as sd

        devices = sd.query_devices()
        default_dev = getattr(sd.default, "device", None)
        default_input_idx = None
        if isinstance(default_dev, (list, tuple)) and len(default_dev) >= 1:
            default_input_idx = default_dev[0]
        elif isinstance(default_dev, int):
            default_input_idx = default_dev

        result: list[dict[str, Any]] = []
        for idx, dev in enumerate(devices):
            max_in = int(dev.get("max_input_channels", 0) or 0)
            if max_in > 0:
                result.append(
                    {
                        "id": str(idx),
                        "name": str(dev.get("name", f"Microphone {idx}")),
                        "isDefault": idx == default_input_idx,
                    }
                )

        if result:
            if not any(item["isDefault"] for item in result):
                result[0]["isDefault"] = True
            return result, True
    except Exception:
        pass

    return [{"id": "default", "name": "System Default", "isDefault": True}], False


class AudioFeedbackManager:
    """Manages Windows WASAPI speaker ducking, chime + pyttsx3 TTS, and EchoGate."""

    def __init__(
        self,
        echo_gate: EchoGate | None = None,
        speaker_mode: str = "VOICE_CHIME",
        duck_level: float = DEFAULT_DUCK_LEVEL,
        session_provider: Callable[[], list[Any]] | None = None,
        chime_player: Callable[[], bool] | None = None,
        tts_speaker: Callable[[str], bool] | None = None,
        com_init: Callable[[], bool] | None = None,
        com_uninit: Callable[[], None] | None = None,
    ) -> None:
        self.echo_gate = echo_gate or EchoGate(cooldown_ms=200)
        self.speaker_mode = speaker_mode if speaker_mode in ALLOWED_SPEAKER_MODES else "VOICE_CHIME"
        self.duck_level = float(duck_level)
        self._session_provider = session_provider or _default_get_sessions
        self._chime_player = chime_player or _default_chime_player
        self._tts_speaker = tts_speaker or _default_tts_speaker
        self._com_init = com_init or _default_com_init
        self._com_uninit = com_uninit or _default_com_uninit
        self._playback_lock = threading.Lock()

    def play_feedback(
        self,
        text: str = "",
        *,
        is_total: bool = False,
        mode: str | None = None,
        play_chime: bool = True,
    ) -> dict[str, Any]:
        effective_mode = mode if mode in ALLOWED_SPEAKER_MODES else self.speaker_mode
        should_speak = bool(text and text.strip()) and (
            effective_mode == "VOICE_CHIME"
            or (effective_mode == "MUTE_TOTALS" and not is_total)
        )

        with self._playback_lock:
            self.echo_gate.begin_playback()
            com_initialized = False
            saved_volumes: list[tuple[Any, float]] = []
            ducked_sessions = 0
            fallback_reason: str | None = None
            chime_played = False
            tts_spoken = False
            restored = True

            try:
                com_initialized = bool(self._com_init())

                try:
                    sessions = list(self._session_provider())
                except (OSError, Exception) as exc:
                    sessions = []
                    fallback_reason = f"audio_session_unavailable: {exc}"

                current_pid = os.getpid()
                for session in sessions:
                    try:
                        pid = _extract_session_pid(session)
                        if pid == current_pid or pid == 0:
                            continue

                        # AudioSessionStateActive == 1; allow mocks without State attribute.
                        state = getattr(session, "State", 1)
                        if state != 1:
                            continue

                        vol_iface = _extract_volume_interface(session)
                        if vol_iface is None:
                            continue

                        original_vol = float(vol_iface.GetMasterVolume())
                        if original_vol > self.duck_level:
                            vol_iface.SetMasterVolume(self.duck_level, None)
                            saved_volumes.append((vol_iface, original_vol))
                            ducked_sessions += 1
                    except (OSError, Exception) as exc:
                        if fallback_reason is None:
                            fallback_reason = f"session_duck_partial_error: {exc}"

                if ducked_sessions == 0 and fallback_reason is None:
                    fallback_reason = "no_active_audio_sessions"

                if play_chime:
                    chime_played = bool(self._chime_player())

                if should_speak:
                    tts_spoken = bool(self._tts_speaker(text.strip()))
            finally:
                restore_ok = True
                for vol_iface, original_vol in saved_volumes:
                    try:
                        vol_iface.SetMasterVolume(original_vol, None)
                    except (OSError, Exception):
                        restore_ok = False
                restored = restore_ok

                if com_initialized:
                    try:
                        self._com_uninit()
                    except Exception:
                        pass

                self.echo_gate.end_playback()

            return {
                "ok": True,
                "ducked": ducked_sessions > 0,
                "duckedSessions": ducked_sessions,
                "duckLevel": self.duck_level,
                "restored": restored,
                "chimePlayed": chime_played,
                "ttsSpoken": tts_spoken,
                "echoCooldownMs": self.echo_gate.cooldown_ms,
                "fallbackReason": fallback_reason,
            }


class MicListener:
    """Background microphone capture loop gated by EchoGate."""

    def __init__(
        self,
        echo_gate: EchoGate,
        on_utterance: Callable[[np.ndarray], None],
        *,
        sample_rate: int = 16000,
        disable_stream: bool = False,
        device: str = "default",
    ) -> None:
        self.echo_gate = echo_gate
        self.on_utterance = on_utterance
        self.sample_rate = sample_rate
        self.disable_stream = disable_stream
        self.device = device
        self._stop_event = threading.Event()
        self._thread: threading.Thread | None = None
        self._lock = threading.Lock()
        self.is_running = False
        self.last_error: str | None = None

    def set_device(self, device: str) -> None:
        self.device = device or "default"

    def start(self) -> bool:
        with self._lock:
            if self.is_running:
                return True
            self._stop_event.clear()
            self.last_error = None
            self.is_running = True

            if self.disable_stream:
                return True

            self._thread = threading.Thread(
                target=self._run_loop,
                name="1pill-mic-listener",
                daemon=True,
            )
            self._thread.start()
            return True

    def stop(self) -> None:
        with self._lock:
            self._stop_event.set()
            thread = self._thread
            self._thread = None
            self.is_running = False

        if thread is not None and thread.is_alive():
            thread.join(timeout=1.5)

    def process_audio_chunk(self, chunk: np.ndarray) -> bool:
        """Processes an audio chunk only if EchoGate is NOT locked. Returns True if forwarded."""
        if self.echo_gate.is_locked():
            return False
        if chunk.size == 0:
            return False
        rms = float(np.sqrt(np.mean(np.square(chunk.astype(np.float32)))))
        if rms < 0.015:
            return False
        self.on_utterance(chunk)
        return True

    def _run_loop(self) -> None:
        try:
            import sounddevice as sd
        except Exception as exc:
            self.last_error = f"sounddevice_unavailable: {exc}"
            return

        block_size = int(self.sample_rate * 0.1)
        device_arg: int | str | None = None
        if self.device and self.device != "default":
            try:
                device_arg = int(self.device)
            except ValueError:
                device_arg = self.device

        buffered: list[np.ndarray] = []
        silence_blocks = 0
        speech_threshold = 0.018

        try:
            with sd.InputStream(
                samplerate=self.sample_rate,
                channels=1,
                dtype="float32",
                blocksize=block_size,
                device=device_arg,
            ) as stream:
                while not self._stop_event.is_set():
                    if self.echo_gate.is_locked():
                        buffered.clear()
                        silence_blocks = 0
                        time.sleep(0.05)
                        continue

                    data, _overflowed = stream.read(block_size)
                    mono = np.asarray(data[:, 0], dtype=np.float32)
                    rms = float(np.sqrt(np.mean(np.square(mono)))) if mono.size else 0.0

                    if rms >= speech_threshold:
                        buffered.append(mono)
                        silence_blocks = 0
                    elif buffered:
                        buffered.append(mono)
                        silence_blocks += 1
                        if silence_blocks >= 6 or len(buffered) >= 60:
                            utterance = np.concatenate(buffered)
                            buffered.clear()
                            silence_blocks = 0
                            if not self.echo_gate.is_locked():
                                try:
                                    self.on_utterance(utterance)
                                except Exception as exc:
                                    self.last_error = str(exc)
        except Exception as exc:
            self.last_error = f"mic_stream_unavailable: {exc}"
        finally:
            self.is_running = False
