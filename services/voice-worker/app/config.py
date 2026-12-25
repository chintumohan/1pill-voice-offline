from __future__ import annotations

import os
from dataclasses import dataclass, field
from pathlib import Path

ALLOWED_WHISPER_MODELS: tuple[str, ...] = ("base", "small", "medium", "large-v3-turbo")
ALLOWED_SPEAKER_MODES: tuple[str, ...] = ("VOICE_CHIME", "CHIME_ONLY", "MUTE_TOTALS")
SUPPORTED_LANGUAGES: tuple[str, ...] = ("en", "hi", "te", "ta", "mr", "kn", "bn")


def resolve_data_dir() -> Path:
    explicit = os.environ.get("ONEPILL_DATA_DIR") or os.environ.get("DATA_DIR")
    if explicit and explicit.strip():
        return Path(explicit.strip()).expanduser().resolve()

    appdata = os.environ.get("APPDATA")
    if appdata and appdata.strip():
        return (Path(appdata.strip()) / "1pill-voice-offline" / "data").resolve()

    return (Path.home() / "AppData" / "Roaming" / "1pill-voice-offline" / "data").resolve()


def _parse_int_env(name: str, default: int) -> int:
    raw = os.environ.get(name)
    if raw is None or not raw.strip():
        return default
    try:
        return int(raw.strip())
    except ValueError:
        return default


def _parse_bool_env(name: str, default: bool = False) -> bool:
    raw = os.environ.get(name)
    if raw is None:
        return default
    return raw.strip().lower() in ("1", "true", "yes", "on")


@dataclass
class VoiceWorkerConfig:
    host: str = "127.0.0.1"
    port: int = 8765
    data_dir: Path = field(default_factory=resolve_data_dir)
    vocab_path: Path = field(init=False)
    whisper_download_dir: Path = field(init=False)
    api_base_url: str | None = None
    whisper_model: str = "small"
    speaker_mode: str = "VOICE_CHIME"
    microphone_device: str = "default"
    echo_cooldown_ms: int = 200
    language: str | None = None
    disable_mic_stream: bool = False

    def __post_init__(self) -> None:
        self.data_dir = Path(self.data_dir)
        self.vocab_path = self.data_dir / "medicine_vocab.txt"

        dl_override = os.environ.get("ONEPILL_WHISPER_DOWNLOAD_DIR")
        if dl_override and dl_override.strip():
            self.whisper_download_dir = Path(dl_override.strip()).expanduser().resolve()
        else:
            self.whisper_download_dir = self.data_dir / "whisper-models"

        if self.whisper_model not in ALLOWED_WHISPER_MODELS:
            raise ValueError(
                f"Invalid whisper_model '{self.whisper_model}'. Allowed: {ALLOWED_WHISPER_MODELS}"
            )
        if self.speaker_mode not in ALLOWED_SPEAKER_MODES:
            raise ValueError(
                f"Invalid speaker_mode '{self.speaker_mode}'. Allowed: {ALLOWED_SPEAKER_MODES}"
            )
        if self.echo_cooldown_ms < 0:
            raise ValueError("echo_cooldown_ms must be >= 0")
        if self.language is not None:
            normalized_lang = self.language.strip().lower()
            if normalized_lang in ("", "auto"):
                self.language = None
            elif normalized_lang not in SUPPORTED_LANGUAGES:
                raise ValueError(
                    f"Unsupported language '{self.language}'. Allowed: {SUPPORTED_LANGUAGES}"
                )
            else:
                self.language = normalized_lang

    @classmethod
    def from_env(cls) -> VoiceWorkerConfig:
        data_dir = resolve_data_dir()
        host = (os.environ.get("HOST") or "127.0.0.1").strip()
        port = _parse_int_env("PORT", 8765)
        api_base_url_raw = os.environ.get("ONEPILL_API_BASE_URL")
        api_base_url = api_base_url_raw.strip() if api_base_url_raw and api_base_url_raw.strip() else None

        whisper_model = (os.environ.get("ONEPILL_WHISPER_MODEL") or "small").strip()
        if whisper_model not in ALLOWED_WHISPER_MODELS:
            whisper_model = "small"

        speaker_mode = (os.environ.get("ONEPILL_SPEAKER_MODE") or "VOICE_CHIME").strip()
        if speaker_mode not in ALLOWED_SPEAKER_MODES:
            speaker_mode = "VOICE_CHIME"

        mic_device = (os.environ.get("ONEPILL_MICROPHONE_DEVICE") or "default").strip() or "default"
        echo_cooldown_ms = max(0, _parse_int_env("ONEPILL_ECHO_COOLDOWN_MS", 200))

        raw_lang = os.environ.get("ONEPILL_LANGUAGE")
        language: str | None = None
        if raw_lang and raw_lang.strip().lower() not in ("", "auto"):
            candidate = raw_lang.strip().lower()
            if candidate in SUPPORTED_LANGUAGES:
                language = candidate

        disable_mic_stream = _parse_bool_env("ONEPILL_DISABLE_MIC", False)

        return cls(
            host=host,
            port=port,
            data_dir=data_dir,
            api_base_url=api_base_url,
            whisper_model=whisper_model,
            speaker_mode=speaker_mode,
            microphone_device=mic_device,
            echo_cooldown_ms=echo_cooldown_ms,
            language=language,
            disable_mic_stream=disable_mic_stream,
        )

    def to_public_dict(self) -> dict[str, object]:
        return {
            "host": self.host,
            "port": self.port,
            "dataDir": str(self.data_dir),
            "vocabPath": str(self.vocab_path),
            "whisperDownloadDir": str(self.whisper_download_dir),
            "whisperModel": self.whisper_model,
            "speakerMode": self.speaker_mode,
            "microphoneDevice": self.microphone_device,
            "echoCooldownMs": self.echo_cooldown_ms,
            "language": self.language or "auto",
            "supportedLanguages": list(SUPPORTED_LANGUAGES),
        }
