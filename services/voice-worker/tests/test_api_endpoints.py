from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path
from types import SimpleNamespace

import httpx
from fastapi.testclient import TestClient

from app.asr import WhisperTranscriber
from app.audio import AudioFeedbackManager, EchoGate
from app.config import VoiceWorkerConfig
from app.main import VoiceWorkerRuntime, create_app
from app.vocab import VocabManager


class _FakeWhisperModel:
    def __init__(self, model_size: str, **_kwargs: object) -> None:
        self.model_size = model_size
        self.calls: list[dict[str, object]] = []

    def transcribe(
        self,
        audio_input: object,
        *,
        beam_size: int = 5,
        vad_filter: bool = True,
        initial_prompt: str = "",
        language: str | None = None,
    ) -> tuple[list[SimpleNamespace], SimpleNamespace]:
        self.calls.append(
            {
                "audio_input": audio_input,
                "beam_size": beam_size,
                "vad_filter": vad_filter,
                "initial_prompt": initial_prompt,
                "language": language,
            }
        )
        # Return realistic transcript based on configured language or default
        text = "Bill add 2 strips Dolo 650" if language != "hi" else "hello how is the weather"
        segments = [SimpleNamespace(text=text)]
        info = SimpleNamespace(language=language or "en", language_probability=0.98)
        return segments, info


def _build_test_client(tmp_path: Path, *, sessions_provider=None) -> tuple[TestClient, VoiceWorkerRuntime, list[_FakeWhisperModel], dict[str, bool]]:
    vocab_file = tmp_path / "medicine_vocab.txt"
    vocab_file.write_text("Dolo 650, Pan-D, strip, tablet\n", encoding="utf-8")

    config = VoiceWorkerConfig(
        host="127.0.0.1",
        port=0,
        data_dir=tmp_path,
        whisper_model="small",
        speaker_mode="VOICE_CHIME",
        echo_cooldown_ms=120,
        disable_mic_stream=True,
    )
    vocab_manager = VocabManager(vocab_file)
    echo_gate = EchoGate(cooldown_ms=config.echo_cooldown_ms)

    created_models: list[_FakeWhisperModel] = []

    def fake_factory(model_size: str, **kwargs: object) -> _FakeWhisperModel:
        model = _FakeWhisperModel(model_size, **kwargs)
        created_models.append(model)
        return model

    transcriber = WhisperTranscriber(config, vocab_manager, model_factory=fake_factory)
    audio_manager = AudioFeedbackManager(
        echo_gate=echo_gate,
        speaker_mode=config.speaker_mode,
        session_provider=sessions_provider or (lambda: []),
        chime_player=lambda: True,
        tts_speaker=lambda _text: True,
        com_init=lambda: True,
        com_uninit=lambda: None,
    )
    shutdown_flag = {"called": False}
    runtime = VoiceWorkerRuntime(
        config=config,
        transcriber=transcriber,
        audio_manager=audio_manager,
        vocab_manager=vocab_manager,
        echo_gate=echo_gate,
        device_lister=lambda: ([{"id": "0", "name": "Test Mic Array", "isDefault": True}], True),
        shutdown_callback=lambda: shutdown_flag.__setitem__("called", True),
    )
    client = TestClient(create_app(runtime))
    return client, runtime, created_models, shutdown_flag


def test_health_status_devices_and_config_endpoints(tmp_path: Path) -> None:
    client, _rt, _models, _shutdown = _build_test_client(tmp_path)

    health_res = client.get("/health")
    assert health_res.status_code == 200
    health = health_res.json()
    assert health["ok"] is True
    assert health["status"] == "ok"
    assert health["state"] == "idle"
    assert health["model"] == "small"
    assert health["speakerMode"] == "VOICE_CHIME"
    assert health["vocabCount"] == 4
    assert health["micAvailable"] is True

    status_res = client.get("/status")
    assert status_res.status_code == 200
    status = status_res.json()
    assert status["lastTranscript"] is None
    assert status["lastError"] is None

    devices_res = client.get("/devices")
    assert devices_res.status_code == 200
    assert devices_res.json() == {
        "devices": [{"id": "0", "name": "Test Mic Array", "isDefault": True}]
    }

    cfg_res = client.post(
        "/config",
        json={
            "whisperModel": "medium",
            "speakerMode": "MUTE_TOTALS",
            "microphoneDevice": "0",
            "language": "hi",
        },
    )
    assert cfg_res.status_code == 200
    cfg = cfg_res.json()
    assert cfg["ok"] is True
    assert cfg["config"]["whisperModel"] == "medium"
    assert cfg["config"]["speakerMode"] == "MUTE_TOTALS"
    assert cfg["config"]["microphoneDevice"] == "0"
    assert cfg["config"]["language"] == "hi"

    bad_cfg = client.post("/config", json={"whisperModel": "nonexistent-model"})
    assert bad_cfg.status_code == 400


def test_speaker_ducking_speak_and_listen_endpoints(tmp_path: Path) -> None:
    client, _rt, _models, shutdown_flag = _build_test_client(tmp_path)

    duck_res = client.post("/test-speaker-ducking", json={"message": "Testing audio"})
    assert duck_res.status_code == 200
    duck_json = duck_res.json()
    assert duck_json["ok"] is True
    assert duck_json["ducked"] is False
    assert duck_json["duckedSessions"] == 0
    assert duck_json["restored"] is True
    assert duck_json["chimePlayed"] is True
    assert duck_json["ttsSpoken"] is True
    assert duck_json["fallbackReason"] == "no_active_audio_sessions"

    # Switch to MUTE_TOTALS and confirm isTotal skips TTS
    client.post("/config", json={"speakerMode": "MUTE_TOTALS"})
    speak_total = client.post("/speak", json={"text": "Total 500 rupees", "isTotal": True})
    assert speak_total.status_code == 200
    assert speak_total.json()["ttsSpoken"] is False
    assert speak_total.json()["chimePlayed"] is True

    start_res = client.post("/listen/start")
    assert start_res.status_code == 200
    assert start_res.json() == {"ok": True, "state": "listening"}

    stop_res = client.post("/listen/stop")
    assert stop_res.status_code == 200
    assert stop_res.json() == {"ok": True, "state": "idle"}

    shut_res = client.post("/shutdown")
    assert shut_res.status_code == 200
    assert shut_res.json() == {"ok": True}
    assert shutdown_flag["called"] is True


def test_transcribe_endpoint_uses_vocab_prompt_and_wakeword_gate(tmp_path: Path) -> None:
    client, _rt, created_models, _shutdown = _build_test_client(tmp_path)

    # Whisper model is lazy-loaded (0 models before first /transcribe)
    assert len(created_models) == 0

    res = client.post(
        "/transcribe",
        files={"file": ("command.wav", b"RIFF0000WAVEfmt ", "audio/wav")},
        data={"language": "en"},
    )
    assert res.status_code == 200
    body = res.json()
    assert body["ok"] is True
    assert body["transcript"] == "Bill add 2 strips Dolo 650"
    assert body["accepted"] is True
    assert body["wakeWord"] == "bill"
    assert body["commandText"] == "add 2 strips Dolo 650"
    assert body["vocabCount"] == 4
    assert "Dolo 650" in body["initialPrompt"]
    assert len(created_models) == 1
    assert "Dolo 650" in str(created_models[0].calls[0]["initial_prompt"])

    # Chatter without wake word is rejected by WakeWordGate
    chatter_res = client.post(
        "/transcribe",
        files={"file": ("chatter.wav", b"RIFF0000WAVEfmt ", "audio/wav")},
        data={"language": "hi"},
    )
    assert chatter_res.status_code == 200
    chatter_body = chatter_res.json()
    assert chatter_body["transcript"] == "hello how is the weather"
    assert chatter_body["accepted"] is False
    assert chatter_body["wakeWord"] is None
    assert chatter_body["commandText"] == ""

    # Empty audio payload returns 400
    empty_res = client.post("/transcribe", content=b"")
    assert empty_res.status_code == 400


def test_speaker_ducking_endpoint_with_active_session(tmp_path: Path) -> None:
    class _Vol:
        def __init__(self, initial: float) -> None:
            self.level = initial

        def GetMasterVolume(self) -> float:
            return self.level

        def SetMasterVolume(self, val: float, _ctx: object = None) -> None:
            self.level = float(val)

    vol = _Vol(0.8)
    session = SimpleNamespace(ProcessId=44444, State=1, SimpleAudioVolume=vol)
    client, _rt, _models, _shutdown = _build_test_client(
        tmp_path, sessions_provider=lambda: [session]
    )

    res = client.post("/test-speaker-ducking", json={"message": "Check ducking"})
    assert res.status_code == 200
    body = res.json()
    assert body["ok"] is True
    assert body["ducked"] is True
    assert body["duckedSessions"] == 1
    assert body["duckLevel"] == 0.18
    assert body["restored"] is True
    assert body["fallbackReason"] is None
    assert vol.level == 0.8


def test_main_entrypoint_binds_ephemeral_port_and_shuts_down_cleanly(tmp_path: Path) -> None:
    vocab_file = tmp_path / "medicine_vocab.txt"
    vocab_file.write_text("Dolo 650, Pan-D\n", encoding="utf-8")

    service_root = Path(__file__).resolve().parent.parent
    env = os.environ.copy()
    env["HOST"] = "127.0.0.1"
    env["PORT"] = "0"
    env["ONEPILL_DATA_DIR"] = str(tmp_path)
    env["ONEPILL_DISABLE_MIC"] = "1"

    proc = subprocess.Popen(
        [sys.executable, "-m", "app.main"],
        cwd=str(service_root),
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    try:
        assert proc.stdout is not None
        ready_line = proc.stdout.readline().strip()
        ready_payload = json.loads(ready_line)
        assert ready_payload["event"] == "1pill-voice-listening"
        assert ready_payload["host"] == "127.0.0.1"
        port = int(ready_payload["port"])
        assert port > 0

        base_url = f"http://127.0.0.1:{port}"
        health_res = httpx.get(f"{base_url}/health", timeout=5.0)
        assert health_res.status_code == 200
        health_json = health_res.json()
        assert health_json["ok"] is True
        assert health_json["vocabCount"] == 2

        shut_res = httpx.post(f"{base_url}/shutdown", timeout=5.0)
        assert shut_res.status_code == 200
        assert shut_res.json() == {"ok": True}

        exit_code = proc.wait(timeout=10.0)
        assert exit_code == 0
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait(timeout=5.0)


def test_mic_utterance_forwards_bearer_token_tracks_command_seq_and_captures_http_errors(
    tmp_path: Path, monkeypatch
) -> None:
    import numpy as np

    client, rt, _models, _shutdown = _build_test_client(tmp_path)
    rt.config.api_base_url = "http://127.0.0.1:43210"

    # Set authToken via /listen/start and verify token is never leaked in /health or /status
    start_res = client.post("/listen/start", json={"authToken": "secret-jwt-123"})
    assert start_res.status_code == 200
    assert start_res.json() == {"ok": True, "state": "listening"}

    health_json = client.get("/health").json()
    status_json = client.get("/status").json()
    assert health_json["lastCommandSeq"] == 0
    assert status_json["lastCommandSeq"] == 0
    assert "secret-jwt-123" not in json.dumps(health_json)
    assert "secret-jwt-123" not in json.dumps(status_json)
    assert "apiAuthToken" not in health_json
    assert "api_auth_token" not in status_json

    posted_calls: list[dict[str, object]] = []

    def fake_post_ok(url: str, *, json: dict[str, object], headers: dict[str, str], timeout: float):
        posted_calls.append({"url": url, "json": json, "headers": headers, "timeout": timeout})
        return httpx.Response(200, json={"status": "EXECUTED"}, request=httpx.Request("POST", url))

    monkeypatch.setattr(httpx, "post", fake_post_ok)
    rt._handle_mic_utterance(np.zeros(1600, dtype=np.float32))

    assert len(posted_calls) == 1
    assert posted_calls[0]["url"] == "http://127.0.0.1:43210/api/voice/command"
    assert posted_calls[0]["json"] == {"transcript": "add 2 strips Dolo 650"}
    assert posted_calls[0]["headers"] == {"Authorization": "Bearer secret-jwt-123"}

    after_ok = client.get("/status").json()
    assert after_ok["lastCommandSeq"] == 1
    assert after_ok["lastError"] is None
    assert client.get("/health").json()["lastCommandSeq"] == 1

    # /config apiAuthToken updates token without exposing it
    cfg_res = client.post("/config", json={"apiAuthToken": "rotated-jwt-456"})
    assert cfg_res.status_code == 200
    assert "rotated-jwt-456" not in json.dumps(cfg_res.json())

    # Simulate 401 Unauthorized -> raise_for_status captures api_forward_failed in lastError
    def fake_post_401(url: str, *, json: dict[str, object], headers: dict[str, str], timeout: float):
        posted_calls.append({"url": url, "json": json, "headers": headers, "timeout": timeout})
        return httpx.Response(401, json={"error": {"code": "UNAUTHORIZED"}}, request=httpx.Request("POST", url))

    monkeypatch.setattr(httpx, "post", fake_post_401)
    rt._handle_mic_utterance(np.zeros(1600, dtype=np.float32))

    assert posted_calls[1]["headers"] == {"Authorization": "Bearer rotated-jwt-456"}
    after_err = client.get("/status").json()
    assert after_err["lastCommandSeq"] == 1
    assert isinstance(after_err["lastError"], str)
    assert after_err["lastError"].startswith("api_forward_failed:")
    assert "401" in after_err["lastError"]

    # /listen/stop clears token safely
    stop_res = client.post("/listen/stop")
    assert stop_res.status_code == 200
    assert stop_res.json() == {"ok": True, "state": "idle"}
    assert rt.api_auth_token is None



def test_models_status_and_download_endpoints(tmp_path: Path) -> None:
    client, _rt, models, _shutdown_flag = _build_test_client(tmp_path)

    status_before = client.get("/models/status?model=base")
    assert status_before.status_code == 200
    assert status_before.json()["model"] == "base"
    assert status_before.json()["downloaded"] is False

    dl_res = client.post("/models/download", json={"model": "base"})
    assert dl_res.status_code == 200
    assert dl_res.json()["ok"] is True
    assert dl_res.json()["model"] == "base"
    assert dl_res.json()["downloaded"] is True
    assert len(models) == 1

    status_after = client.get("/models/status?model=base")
    assert status_after.status_code == 200
    assert status_after.json()["downloaded"] is True

    bad_res = client.post("/models/download", json={"model": "invalid-size"})
    assert bad_res.status_code == 400
