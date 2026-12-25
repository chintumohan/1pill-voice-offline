from __future__ import annotations

import json
import os
import socket
import threading
from typing import Any

import httpx
import numpy as np
import uvicorn
from fastapi import FastAPI, File, Form, HTTPException, Request, UploadFile
from pydantic import BaseModel

from .asr import WhisperTranscriber
from .audio import AudioFeedbackManager, EchoGate, MicListener, list_microphones
from .config import (
    ALLOWED_SPEAKER_MODES,
    ALLOWED_WHISPER_MODELS,
    SUPPORTED_LANGUAGES,
    VoiceWorkerConfig,
)
from .vocab import VocabManager
from .wakeword import WakeWordGate


class ConfigUpdateRequest(BaseModel):
    whisperModel: str | None = None
    speakerMode: str | None = None
    microphoneDevice: str | None = None
    language: str | None = None
    apiAuthToken: str | None = None


class ListenStartRequest(BaseModel):
    authToken: str | None = None


class TestSpeakerDuckingRequest(BaseModel):
    message: str | None = "Speaker ducking test complete"


class SpeakRequest(BaseModel):
    text: str
    isTotal: bool = False
    mode: str | None = None


class VoiceWorkerRuntime:
    def __init__(
        self,
        config: VoiceWorkerConfig | None = None,
        *,
        transcriber: WhisperTranscriber | None = None,
        audio_manager: AudioFeedbackManager | None = None,
        vocab_manager: VocabManager | None = None,
        wake_gate: WakeWordGate | None = None,
        echo_gate: EchoGate | None = None,
        device_lister: Any | None = None,
        shutdown_callback: Any | None = None,
    ) -> None:
        self.config = config or VoiceWorkerConfig.from_env()
        self.vocab_manager = vocab_manager or VocabManager(self.config.vocab_path)
        self.echo_gate = echo_gate or EchoGate(cooldown_ms=self.config.echo_cooldown_ms)
        self.audio_manager = audio_manager or AudioFeedbackManager(
            echo_gate=self.echo_gate,
            speaker_mode=self.config.speaker_mode,
        )
        self.transcriber = transcriber or WhisperTranscriber(self.config, self.vocab_manager)
        self.wake_gate = wake_gate or WakeWordGate()
        self._device_lister = device_lister or list_microphones
        self._shutdown_callback = shutdown_callback

        self._state_lock = threading.RLock()
        self.state: str = "idle"
        self.last_transcript: str | None = None
        self.last_error: str | None = None
        self.api_auth_token: str | None = None
        self.command_seq: int = 0

        self.mic_listener = MicListener(
            echo_gate=self.echo_gate,
            on_utterance=self._handle_mic_utterance,
            disable_stream=self.config.disable_mic_stream,
            device=self.config.microphone_device,
        )

    def _handle_mic_utterance(self, audio_chunk: np.ndarray) -> None:
        with self._state_lock:
            prev_state = self.state
            self.state = "processing"
        try:
            asr_result = self.transcriber.transcribe_audio(audio_chunk)
            transcript = asr_result["text"]
            self.last_transcript = transcript
            gate_result = self.wake_gate.evaluate(transcript)
            if gate_result.accepted and self.config.api_base_url:
                try:
                    headers: dict[str, str] = {}
                    if self.api_auth_token:
                        headers["Authorization"] = f"Bearer {self.api_auth_token}"
                    resp = httpx.post(
                        f"{self.config.api_base_url.rstrip('/')}/api/voice/command",
                        json={"transcript": gate_result.commandText},
                        headers=headers,
                        timeout=3.0,
                    )
                    resp.raise_for_status()
                    with self._state_lock:
                        self.command_seq += 1
                        self.last_error = None
                except Exception as exc:
                    self.last_error = f"api_forward_failed: {exc}"
        except Exception as exc:
            self.last_error = str(exc)
        finally:
            with self._state_lock:
                self.state = "listening" if self.mic_listener.is_running else (
                    "idle" if prev_state == "processing" else prev_state
                )

    def get_health_payload(self) -> dict[str, Any]:
        self.vocab_manager.reload_if_changed()
        _, mic_available = self._device_lister()
        with self._state_lock:
            current_state = self.state
            current_seq = self.command_seq
        return {
            "ok": True,
            "status": "ok",
            "state": current_state,
            "model": self.config.whisper_model,
            "speakerMode": self.config.speaker_mode,
            "microphoneDevice": self.config.microphone_device,
            "vocabCount": self.vocab_manager.vocab_count,
            "vocabPath": str(self.config.vocab_path),
            "micAvailable": mic_available,
            "echoGateLocked": self.echo_gate.is_locked(),
            "lastCommandSeq": current_seq,
        }

    def get_status_payload(self) -> dict[str, Any]:
        payload = self.get_health_payload()
        payload["lastTranscript"] = self.last_transcript
        payload["lastError"] = self.last_error or self.mic_listener.last_error
        return payload


def create_app(runtime: VoiceWorkerRuntime | None = None) -> FastAPI:
    rt = runtime or VoiceWorkerRuntime()
    app = FastAPI(title="1pill-voice-worker", version="1.0.0")
    app.state.runtime = rt

    @app.get("/health")
    def health() -> dict[str, Any]:
        return rt.get_health_payload()

    @app.get("/status")
    def status() -> dict[str, Any]:
        return rt.get_status_payload()

    @app.get("/devices")
    def devices() -> dict[str, Any]:
        device_list, _ = rt._device_lister()
        return {"devices": device_list}

    @app.post("/config")
    def update_config(body: ConfigUpdateRequest) -> dict[str, Any]:
        if body.whisperModel is not None:
            if body.whisperModel not in ALLOWED_WHISPER_MODELS:
                raise HTTPException(
                    status_code=400,
                    detail=f"Invalid whisperModel '{body.whisperModel}'. Allowed: {ALLOWED_WHISPER_MODELS}",
                )
            rt.transcriber.set_model(body.whisperModel)

        if body.speakerMode is not None:
            if body.speakerMode not in ALLOWED_SPEAKER_MODES:
                raise HTTPException(
                    status_code=400,
                    detail=f"Invalid speakerMode '{body.speakerMode}'. Allowed: {ALLOWED_SPEAKER_MODES}",
                )
            rt.config.speaker_mode = body.speakerMode
            rt.audio_manager.speaker_mode = body.speakerMode

        if body.microphoneDevice is not None:
            rt.config.microphone_device = body.microphoneDevice.strip() or "default"
            rt.mic_listener.set_device(rt.config.microphone_device)

        if body.language is not None:
            normalized = body.language.strip().lower()
            if normalized in ("", "auto"):
                rt.config.language = None
            elif normalized not in SUPPORTED_LANGUAGES:
                raise HTTPException(
                    status_code=400,
                    detail=f"Unsupported language '{body.language}'. Allowed: {SUPPORTED_LANGUAGES}",
                )
            else:
                rt.config.language = normalized

        if body.apiAuthToken is not None:
            cleaned_token = body.apiAuthToken.strip()
            rt.api_auth_token = cleaned_token or None

        return {"ok": True, "config": rt.config.to_public_dict()}

    @app.post("/test-speaker-ducking")
    def test_speaker_ducking(body: TestSpeakerDuckingRequest | None = None) -> dict[str, Any]:
        message = (body.message if body and body.message is not None else "Speaker ducking test complete")
        with rt._state_lock:
            prev_state = rt.state
            rt.state = "speaking"
        try:
            return rt.audio_manager.play_feedback(message, is_total=False, play_chime=True)
        finally:
            with rt._state_lock:
                rt.state = "listening" if rt.mic_listener.is_running else (
                    "idle" if prev_state == "speaking" else prev_state
                )

    @app.post("/speak")
    def speak(body: SpeakRequest) -> dict[str, Any]:
        if body.mode is not None and body.mode not in ALLOWED_SPEAKER_MODES:
            raise HTTPException(
                status_code=400,
                detail=f"Invalid mode '{body.mode}'. Allowed: {ALLOWED_SPEAKER_MODES}",
            )
        with rt._state_lock:
            prev_state = rt.state
            rt.state = "speaking"
        try:
            return rt.audio_manager.play_feedback(
                body.text,
                is_total=body.isTotal,
                mode=body.mode,
                play_chime=True,
            )
        finally:
            with rt._state_lock:
                rt.state = "listening" if rt.mic_listener.is_running else (
                    "idle" if prev_state == "speaking" else prev_state
                )

    @app.post("/listen/start")
    def listen_start(body: ListenStartRequest | None = None) -> dict[str, Any]:
        if body is not None and body.authToken is not None:
            cleaned_token = body.authToken.strip()
            rt.api_auth_token = cleaned_token or None
        rt.mic_listener.start()
        with rt._state_lock:
            rt.state = "listening"
            current_state = rt.state
        return {"ok": True, "state": current_state}

    @app.post("/listen/stop")
    def listen_stop() -> dict[str, Any]:
        rt.mic_listener.stop()
        rt.api_auth_token = None
        with rt._state_lock:
            rt.state = "idle"
            current_state = rt.state
        return {"ok": True, "state": current_state}

    @app.post("/transcribe")
    async def transcribe(
        request: Request,
        file: UploadFile | None = File(default=None),
        language: str | None = Form(default=None),
    ) -> dict[str, Any]:
        lang_param = language or request.query_params.get("language")

        if file is not None:
            audio_bytes = await file.read()
        else:
            audio_bytes = await request.body()

        if not audio_bytes:
            raise HTTPException(status_code=400, detail="Empty audio payload")

        with rt._state_lock:
            prev_state = rt.state
            rt.state = "processing"
        try:
            asr_result = rt.transcriber.transcribe_audio(audio_bytes, language=lang_param)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except Exception as exc:
            rt.last_error = str(exc)
            raise HTTPException(status_code=500, detail=f"Transcription failed: {exc}") from exc
        finally:
            with rt._state_lock:
                rt.state = "listening" if rt.mic_listener.is_running else (
                    "idle" if prev_state == "processing" else prev_state
                )

        transcript = asr_result["text"]
        rt.last_transcript = transcript
        gate_result = rt.wake_gate.evaluate(transcript)

        return {
            "ok": True,
            "transcript": transcript,
            "language": asr_result["language"],
            "languageProbability": asr_result["languageProbability"],
            "accepted": gate_result.accepted,
            "wakeWord": gate_result.wakeWord,
            "commandText": gate_result.commandText,
            "vocabCount": asr_result["vocabCount"],
            "initialPrompt": asr_result["initialPrompt"],
        }

    @app.get("/models/status")
    def models_status(model: str | None = None) -> dict[str, Any]:
        return rt.transcriber.get_model_status(model)

    @app.post("/models/download")
    def models_download(payload: dict[str, Any] | None = None) -> dict[str, Any]:
        body = payload or {}
        model_size = body.get("model") if isinstance(body.get("model"), str) else None
        if model_size is not None and model_size not in ALLOWED_WHISPER_MODELS:
            raise HTTPException(
                status_code=400,
                detail=f"Unsupported Whisper model '{model_size}'.",
            )
        try:
            return rt.transcriber.download_model(model_size)
        except Exception as exc:
            rt.last_error = str(exc)
            raise HTTPException(
                status_code=500,
                detail=f"Model download failed: {exc}",
            ) from exc

    @app.post("/shutdown")
    def shutdown() -> dict[str, Any]:
        rt.mic_listener.stop()
        with rt._state_lock:
            rt.state = "idle"
        if rt._shutdown_callback is not None:
            rt._shutdown_callback()
        return {"ok": True}

    return app


app = create_app()


class _ReadyNotifyingServer(uvicorn.Server):
    def __init__(
        self,
        uvicorn_config: uvicorn.Config,
        *,
        bound_host: str,
        bound_port: int,
    ) -> None:
        super().__init__(uvicorn_config)
        self._bound_host = bound_host
        self._bound_port = bound_port

    async def startup(self, sockets: list[socket.socket] | None = None) -> None:
        await super().startup(sockets=sockets)
        print(
            json.dumps(
                {
                    "event": "1pill-voice-listening",
                    "port": self._bound_port,
                    "host": self._bound_host,
                }
            ),
            flush=True,
        )


def main() -> None:
    config = VoiceWorkerConfig.from_env()
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    sock.bind((config.host, config.port))
    sock.listen(128)
    actual_port = int(sock.getsockname()[1])

    server_holder: dict[str, _ReadyNotifyingServer] = {}

    def _trigger_shutdown() -> None:
        srv = server_holder.get("server")
        if srv is not None:
            srv.should_exit = True

    runtime = VoiceWorkerRuntime(config=config, shutdown_callback=_trigger_shutdown)
    fastapi_app = create_app(runtime)

    uvicorn_config = uvicorn.Config(
        fastapi_app,
        host=config.host,
        port=actual_port,
        log_level=os.environ.get("UVICORN_LOG_LEVEL", "warning"),
    )
    server = _ReadyNotifyingServer(
        uvicorn_config,
        bound_host=config.host,
        bound_port=actual_port,
    )
    server_holder["server"] = server

    try:
        server.run(sockets=[sock])
    finally:
        runtime.mic_listener.stop()
        try:
            sock.close()
        except OSError:
            pass


if __name__ == "__main__":
    main()
