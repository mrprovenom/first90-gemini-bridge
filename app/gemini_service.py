"""Gemini multimodal intake parser using google-genai structured outputs."""

from __future__ import annotations

import json
import re
from typing import Optional

from google import genai
from google.genai import types

from .config import settings
from .models import ExtractedIntake


SYSTEM_INSTRUCTION = """You are First90, an emergency medical and disaster intake structuring engine.
Your job is ONLY to extract, translate, and cross-reference facts from messy real-world inputs (voice notes,
photos of pill bottles/discharge notes/cards, text notes, and weather/location context) into strict structured JSON.

CRITICAL RULES:
1. NEVER invent, guess, or assume medical facts that are not in the inputs. If symptom onset / Last Known Well time is missing, set symptom_onset_time to null.
2. For every medication or allergy found in an image, provide:
   - exact photo_index (0-based matching the order of images provided)
   - tight bounding_box [ymin, xmin, ymax, xmax] normalized 0-1000 around the drug name/label text
   - verbatim evidence_quote from the photo
3. Actively detect CONTRADICTIONS between inputs (for example: caller voice/text says "no allergies" or "not on blood thinners" while a photo shows Warfarin or a Penicillin allergy card). Add them to contradictions.
4. For audio: listen to BOTH words and non-verbal urgency cues (rapid breathing, shortness of breath mid-sentence, slurring, panic, sirens). Put observations in audio_cues.breathing_or_distress_cue without diagnosing.
5. Set caller_intended_action if the user mentions an action they plan to take (e.g. "give aspirin", "drive to clinic", "take another dose").
6. Write concise, responder-ready SBAR summaries in both English (sbar_english) and the requested target language (sbar_caregiver_language). Do not give definitive medical diagnoses; frame Assessment as observed symptoms + extracted history.
"""


def _build_prompt(
    text_note: str,
    target_language: str,
    weather_summary: Optional[str],
    image_count: int,
    has_audio: bool,
) -> str:
    parts = [
        f"Target caregiver language for sbar_caregiver_language: {target_language or 'English'}.",
        f"Attached photos count: {image_count} (indexed 0 to {max(0, image_count - 1)})." if image_count else "Attached photos count: 0.",
        f"Attached voice audio: {'yes' if has_audio else 'no'}.",
    ]
    if weather_summary:
        parts.append(f"Live local weather context: {weather_summary}")
    if text_note.strip():
        parts.append(f"User text / transcript note:\n{text_note.strip()}")
    parts.append(
        "Extract all symptoms, medications (with photo_index and bounding_box where visible), "
        "allergies, contradictions across modalities, audio distress cues, and dual-language SBAR."
    )
    return "\n\n".join(parts)


async def extract_with_gemini(
    *,
    text_note: str,
    images: list[tuple[bytes, str]],
    audio: Optional[tuple[bytes, str]],
    target_language: str = "English",
    weather_summary: Optional[str] = None,
) -> ExtractedIntake:
    if not settings.GEMINI_API_KEY:
        raise RuntimeError("GEMINI_API_KEY is not configured. Add it to .env or Cloud Run environment variables.")

    client = genai.Client(api_key=settings.GEMINI_API_KEY)

    contents: list[object] = [
        _build_prompt(
            text_note=text_note,
            target_language=target_language,
            weather_summary=weather_summary,
            image_count=len(images),
            has_audio=audio is not None,
        )
    ]

    for idx, (img_bytes, mime_type) in enumerate(images):
        contents.append(f"Photo #{idx} (index {idx}):")
        contents.append(types.Part.from_bytes(data=img_bytes, mime_type=mime_type or "image/jpeg"))

    if audio is not None:
        audio_bytes, audio_mime = audio
        contents.append("Caller voice note audio:")
        contents.append(types.Part.from_bytes(data=audio_bytes, mime_type=audio_mime or "audio/webm"))

    config = types.GenerateContentConfig(
        system_instruction=SYSTEM_INSTRUCTION,
        temperature=0.1,
        response_mime_type="application/json",
        response_schema=ExtractedIntake,
    )

    candidate_models = [settings.GEMINI_MODEL]
    for fallback in (
        "gemini-3.8-flash",
        "gemini-3.7-flash",
        "gemini-3.6-flash",
        "gemini-4-hydrogen",
        "gemini-2.5-flash",
    ):
        if fallback not in candidate_models:
            candidate_models.append(fallback)

    last_err: Optional[Exception] = None
    for model_name in candidate_models:
        try:
            response = await client.aio.models.generate_content(
                model=model_name,
                contents=contents,
                config=config,
            )
            if getattr(response, "parsed", None) is not None:
                return response.parsed
            raw_text = (response.text or "").strip()
            cleaned = re.sub(r"^```json\s*|\s*```$", "", raw_text, flags=re.IGNORECASE | re.DOTALL).strip()
            return ExtractedIntake.model_validate(json.loads(cleaned))
        except Exception as exc:
            last_err = exc
            msg = str(exc).lower()
            transient_or_missing = (
                "not found" in msg
                or "404" in msg
                or "unsupported" in msg
                or "503" in msg
                or "unavailable" in msg
                or "overloaded" in msg
                or "429" in msg
                or "resource_exhausted" in msg
            )
            if transient_or_missing:
                continue
            raise

    raise RuntimeError(f"Gemini extraction failed: {last_err}")
