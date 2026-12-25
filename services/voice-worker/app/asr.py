from __future__ import annotations

import os
import tempfile
import threading
from pathlib import Path
from typing import Any, Callable

import numpy as np

from .config import SUPPORTED_LANGUAGES, VoiceWorkerConfig
from .vocab import VocabManager


def _default_model_factory(
    model_size: str,
    *,
    device: str,
    compute_type: str,
    download_root: str,
) -> Any:
    from faster_whisper import WhisperModel

    return WhisperModel(
        model_size,
        device=device,
        compute_type=compute_type,
        download_root=download_root,
    )


class WhisperTranscriber:
    """Lazy-loaded offline faster-whisper ASR wrapper with vocab auto-reload."""

    def __init__(
        self,
        config: VoiceWorkerConfig,
        vocab_manager: VocabManager,
        model_factory: Callable[..., Any] | None = None,
    ) -> None:
        self.config = config
        self.vocab_manager = vocab_manager
        self._model_factory = model_factory or _default_model_factory
        self._lock = threading.Lock()
        self._model: Any | None = None
        self._loaded_model_size: str | None = None

    def set_model(self, model_size: str) -> None:
        with self._lock:
            if model_size != self._loaded_model_size:
                self._model = None
                self._loaded_model_size = None
            self.config.whisper_model = model_size

    def get_model_status(self, model_size: str | None = None) -> dict[str, Any]:
        target_size = (model_size or self.config.whisper_model).strip()
        download_dir = Path(self.config.whisper_download_dir)
        cached = False
        if download_dir.exists():
            # Check for HuggingFace/faster-whisper cache folders or explicit model dir
            for entry in download_dir.iterdir():
                if target_size.lower() in entry.name.lower():
                    cached = True
                    break
        return {
            "model": target_size,
            "downloaded": cached or (self._loaded_model_size == target_size and self._model is not None),
            "downloadDir": str(download_dir),
        }

    def download_model(self, model_size: str | None = None) -> dict[str, Any]:
        target_size = (model_size or self.config.whisper_model).strip()
        self.set_model(target_size)
        download_dir = Path(self.config.whisper_download_dir)
        download_dir.mkdir(parents=True, exist_ok=True)
        self._get_or_load_model()
        return {
            "ok": True,
            "model": target_size,
            "downloaded": True,
            "downloadDir": str(download_dir),
        }

    def _get_or_load_model(self) -> Any:
        with self._lock:
            target_size = self.config.whisper_model
            if self._model is not None and self._loaded_model_size == target_size:
                return self._model

            download_dir = Path(self.config.whisper_download_dir)
            download_dir.mkdir(parents=True, exist_ok=True)
            model = self._model_factory(
                target_size,
                device="cpu",
                compute_type="int8",
                download_root=str(download_dir),
            )
            self._model = model
            self._loaded_model_size = target_size
            return model

    def transcribe_audio(
        self,
        audio_input: str | Path | bytes | np.ndarray,
        language: str | None = None,
    ) -> dict[str, Any]:
        selected_language = language if language is not None else self.config.language
        if selected_language is not None:
            normalized = selected_language.strip().lower()
            if normalized in ("", "auto"):
                selected_language = None
            elif normalized not in SUPPORTED_LANGUAGES:
                raise ValueError(
                    f"Unsupported language '{selected_language}'. Allowed: {SUPPORTED_LANGUAGES}"
                )
            else:
                selected_language = normalized

        self.vocab_manager.reload_if_changed()
        initial_prompt = self.vocab_manager.initial_prompt
        vocab_count = self.vocab_manager.vocab_count

        model = self._get_or_load_model()

        temp_file_path: str | None = None
        try:
            if isinstance(audio_input, (bytes, bytearray)):
                fd, temp_file_path = tempfile.mkstemp(suffix=".wav", prefix="1pill-asr-")
                try:
                    os.write(fd, bytes(audio_input))
                finally:
                    os.close(fd)
                model_input: Any = temp_file_path
            elif isinstance(audio_input, Path):
                model_input = str(audio_input)
            else:
                model_input = audio_input

            segments, info = model.transcribe(
                model_input,
                beam_size=5,
                vad_filter=True,
                initial_prompt=initial_prompt,
                language=selected_language,
            )
            transcript = " ".join(
                getattr(seg, "text", "").strip()
                for seg in segments
                if getattr(seg, "text", "").strip()
            ).strip()

            detected_lang = getattr(info, "language", None) or selected_language or "en"
            lang_prob = float(getattr(info, "language_probability", 1.0) or 1.0)

            return {
                "text": transcript,
                "language": detected_lang,
                "languageProbability": lang_prob,
                "initialPrompt": initial_prompt,
                "vocabCount": vocab_count,
                "model": self.config.whisper_model,
            }
        finally:
            if temp_file_path and os.path.exists(temp_file_path):
                try:
                    os.unlink(temp_file_path)
                except OSError:
                    pass
