"""FastAPI backend for First90 — From Chaos to Verified Life-Saving Action."""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
from typing import AsyncGenerator, Optional

from fastapi import FastAPI, File, Form, HTTPException, Request, UploadFile
from fastapi.responses import HTMLResponse, JSONResponse, Response, StreamingResponse
from fastapi.staticfiles import StaticFiles

from .config import BASE_DIR, settings
from .context_service import fetch_capable_hospitals, fetch_live_weather
from .demo_samples import DEMO_SCENARIOS, get_demo_image_bytes, get_demo_metadata
from .gemini_service import extract_with_gemini
from .handoff_store import generate_qr_png, handoff_store
from .models import ClarifyRequest, VerifiedEmergencyBrief
from .verifier import verify_and_build_brief

STATIC_DIR = BASE_DIR / "static"
STATIC_DIR.mkdir(parents=True, exist_ok=True)

app = FastAPI(title=settings.APP_NAME, version="1.0.0")
app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")


def _sse(payload: dict) -> str:
    return f"data: {json.dumps(payload)}\n\n"


def _build_handoff_url(request: Request, token: str) -> str:
    base = str(request.base_url).rstrip("/")
    # Cloud Run terminates TLS at load balancer; upgrade scheme if x-forwarded-proto is https
    if request.headers.get("x-forwarded-proto") == "https" and base.startswith("http://"):
        base = "https://" + base[len("http://"):]
    return f"{base}/h/{token}"


async def _run_pipeline(
    *,
    request: Request,
    text_note: str,
    images: list[tuple[bytes, str]],
    audio: Optional[tuple[bytes, str]],
    lat: Optional[float],
    lon: Optional[float],
    target_language: str,
) -> VerifiedEmergencyBrief:
    weather = None
    if lat is not None and lon is not None:
        weather = await fetch_live_weather(lat, lon)

    intake = await extract_with_gemini(
        text_note=text_note,
        images=images,
        audio=audio,
        target_language=target_language,
        weather_summary=weather.summary if weather else None,
    )

    hospitals = []
    if lat is not None and lon is not None:
        hospitals = await fetch_capable_hospitals(
            lat=lat,
            lon=lon,
            suspected_protocol=intake.suspected_protocol,
            urgency_level=intake.urgency_level,
            weather=weather,
        )

    session_id, token, expires_at_iso = handoff_store.generate_ids()
    handoff_url = _build_handoff_url(request, token)

    brief = await verify_and_build_brief(
        session_id=session_id,
        handoff_token=token,
        handoff_url=handoff_url,
        expires_at_iso=expires_at_iso,
        intake=intake,
        images=images,
        weather=weather,
        hospitals=hospitals,
    )
    handoff_store.save(session_id=session_id, token=token, brief=brief, raw_intake=intake)
    return brief


@app.get("/", response_class=HTMLResponse)
async def serve_home() -> HTMLResponse:
    index_path = STATIC_DIR / "index.html"
    if not index_path.exists():
        return HTMLResponse("<h1>First90 API Running</h1>")
    return HTMLResponse(index_path.read_text(encoding="utf-8"))


@app.get("/h/{token}", response_class=HTMLResponse)
async def serve_handoff_page(token: str) -> HTMLResponse:
    index_path = STATIC_DIR / "index.html"
    if not index_path.exists():
        return HTMLResponse(f"<h1>Handoff {token}</h1>")
    return HTMLResponse(index_path.read_text(encoding="utf-8"))


@app.get("/health")
async def health() -> dict:
    return {
        "status": "ok",
        "service": settings.APP_NAME,
        "gemini_configured": bool(settings.GEMINI_API_KEY),
        "model": settings.GEMINI_MODEL,
        "active_ephemeral_sessions": handoff_store.active_count(),
    }


@app.get("/api/demos")
async def list_demos() -> dict:
    return {"demos": get_demo_metadata()}


@app.get("/api/demos/{scenario_id}/image/{idx}")
async def demo_image(scenario_id: str, idx: int) -> Response:
    if scenario_id not in DEMO_SCENARIOS:
        raise HTTPException(status_code=404, detail="Demo scenario not found")
    imgs = DEMO_SCENARIOS[scenario_id]["images"]
    if idx < 0 or idx >= len(imgs):
        raise HTTPException(status_code=404, detail="Image index out of range")
    raw, filename = get_demo_image_bytes(scenario_id, idx)
    return Response(
        content=raw,
        media_type="image/jpeg",
        headers={"Content-Disposition": f'inline; filename="{filename}"'},
    )


async def _read_uploads(
    photos: list[UploadFile],
    audio_file: Optional[UploadFile],
) -> tuple[list[tuple[bytes, str]], Optional[tuple[bytes, str]]]:
    images: list[tuple[bytes, str]] = []
    for p in photos[:6]:
        raw = await p.read()
        if raw:
            images.append((raw, p.content_type or "image/jpeg"))

    audio_tuple: Optional[tuple[bytes, str]] = None
    if audio_file is not None:
        raw_audio = await audio_file.read()
        if raw_audio:
            audio_tuple = (raw_audio, audio_file.content_type or "audio/webm")
    return images, audio_tuple


@app.post("/api/analyze", response_model=VerifiedEmergencyBrief)
async def analyze(
    request: Request,
    text_note: str = Form(""),
    lat: Optional[float] = Form(None),
    lon: Optional[float] = Form(None),
    target_language: str = Form("English"),
    photos: list[UploadFile] = File(default=[]),
    audio: Optional[UploadFile] = File(default=None),
) -> VerifiedEmergencyBrief:
    images, audio_tuple = await _read_uploads(photos, audio)
    if not text_note.strip() and not images and audio_tuple is None:
        raise HTTPException(status_code=400, detail="Provide at least one messy input (voice, photo, or text).")
    try:
        return await _run_pipeline(
            request=request,
            text_note=text_note,
            images=images,
            audio=audio_tuple,
            lat=lat,
            lon=lon,
            target_language=target_language,
        )
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc))


@app.post("/api/analyze/stream")
async def analyze_stream(
    request: Request,
    text_note: str = Form(""),
    lat: Optional[float] = Form(None),
    lon: Optional[float] = Form(None),
    target_language: str = Form("English"),
    photos: list[UploadFile] = File(default=[]),
    audio: Optional[UploadFile] = File(default=None),
) -> StreamingResponse:
    images, audio_tuple = await _read_uploads(photos, audio)

    async def event_gen() -> AsyncGenerator[str, None]:
        if not text_note.strip() and not images and audio_tuple is None:
            yield _sse({"type": "error", "message": "Please record voice, snap/upload a photo, or enter a note."})
            return

        try:
            yield _sse({"type": "step", "step": 1, "message": "Fetching live local weather & road hazard context..."})
            weather = await fetch_live_weather(lat, lon) if (lat is not None and lon is not None) else None

            yield _sse({
                "type": "step",
                "step": 2,
                "message": "Gemini multimodal parsing (voice cues, pill bottles, notes & bounding boxes)...",
            })
            intake = await extract_with_gemini(
                text_note=text_note,
                images=images,
                audio=audio_tuple,
                target_language=target_language,
                weather_summary=weather.summary if weather else None,
            )

            yield _sse({
                "type": "step",
                "step": 3,
                "message": "Verifying medications via NLM RxNav & OpenFDA + checking cross-modal conflicts...",
            })
            hospitals_task = (
                fetch_capable_hospitals(
                    lat=lat,
                    lon=lon,
                    suspected_protocol=intake.suspected_protocol,
                    urgency_level=intake.urgency_level,
                    weather=weather,
                )
                if (lat is not None and lon is not None)
                else asyncio.sleep(0, result=[])
            )
            hospitals = await hospitals_task

            yield _sse({
                "type": "step",
                "step": 4,
                "message": "Running protocol blind-spot check & generating zero-trace QR handoff...",
            })
            session_id, token, expires_at_iso = handoff_store.generate_ids()
            handoff_url = _build_handoff_url(request, token)
            brief = await verify_and_build_brief(
                session_id=session_id,
                handoff_token=token,
                handoff_url=handoff_url,
                expires_at_iso=expires_at_iso,
                intake=intake,
                images=images,
                weather=weather,
                hospitals=hospitals,
            )
            handoff_store.save(session_id=session_id, token=token, brief=brief, raw_intake=intake)
            yield _sse({"type": "result", "data": brief.model_dump()})
        except Exception as exc:
            yield _sse({"type": "error", "message": str(exc)})

    return StreamingResponse(event_gen(), media_type="text/event-stream")


@app.post("/api/clarify", response_model=VerifiedEmergencyBrief)
async def clarify_missing_signals(req: ClarifyRequest) -> VerifiedEmergencyBrief:
    record = handoff_store.get_by_session(req.session_id)
    if not record:
        raise HTTPException(status_code=404, detail="Session expired or wiped from memory.")

    updated_brief = await verify_and_build_brief(
        session_id=record.session_id,
        handoff_token=record.token,
        handoff_url=record.brief.handoff_url,
        expires_at_iso=record.brief.expires_at_iso,
        intake=record.raw_intake,
        images=[],  # Preserve existing proof_crop_data_url below
        weather=record.brief.weather,
        hospitals=record.brief.hospitals,
        clarify_answers=req.answers,
        resolved_alert_ids=req.resolved_alert_ids,
    )
    # Re-attach any proof crops already generated in volatile memory
    old_crops = {m.brand_or_written_name: m.proof_crop_data_url for m in record.brief.medications}
    for m in updated_brief.medications:
        if not m.proof_crop_data_url and m.brand_or_written_name in old_crops:
            m.proof_crop_data_url = old_crops[m.brand_or_written_name]

    handoff_store.save(
        session_id=record.session_id,
        token=record.token,
        brief=updated_brief,
        raw_intake=record.raw_intake,
    )
    return updated_brief


@app.get("/api/handoff/{token}", response_model=VerifiedEmergencyBrief)
async def get_handoff(token: str) -> VerifiedEmergencyBrief:
    record = handoff_store.get_by_token(token)
    if not record:
        raise HTTPException(status_code=404, detail="Handoff card expired or wiped.")
    return record.brief


@app.get("/api/handoff/{token}/qr")
async def get_handoff_qr(request: Request, token: str) -> Response:
    record = handoff_store.get_by_token(token)
    if not record:
        raise HTTPException(status_code=404, detail="Handoff card expired or wiped.")
    png_bytes = generate_qr_png(record.brief.handoff_url)
    return Response(content=png_bytes, media_type="image/png")


@app.delete("/api/handoff/{token}")
async def wipe_handoff(token: str) -> JSONResponse:
    wiped = handoff_store.wipe_by_token(token)
    return JSONResponse({"wiped": wiped, "message": "Session wiped from volatile memory."})
