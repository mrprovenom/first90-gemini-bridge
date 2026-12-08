"""Unit and integration tests for First90 deterministic verification and API endpoints."""

from __future__ import annotations

import asyncio
from fastapi.testclient import TestClient

from app.demo_samples import get_demo_image_bytes
from app.main import app
from app.models import (
    AudioContextCues,
    BoundingBox,
    ContradictionCandidate,
    ExtractedAllergy,
    ExtractedIntake,
    ExtractedMedication,
    SbarSummary,
)
from app.verifier import verify_and_build_brief


def _sample_sbar() -> SbarSummary:
    return SbarSummary(
        situation="68yo male with chest pain and dizziness.",
        background="History of Atrial Fibrillation; bottle shows Warfarin 5mg.",
        assessment="Acute cardiac symptoms with anticoagulation conflict.",
        recommendation="Call 911 immediately; hold Aspirin.",
    )


def test_warfarin_aspirin_conflict_and_proof_crop():
    warfarin_img, _ = get_demo_image_bytes("cardiac_warfarin_trap", 0)
    intake = ExtractedIntake(
        urgency_level="critical",
        suspected_protocol="cardiac",
        patient_age_or_profile="68yo male",
        chief_complaint="Chest tightness and dizziness in storm",
        symptom_onset_time=None,
        symptoms=["chest pain", "dizziness", "sweating"],
        caller_intended_action="give aspirin",
        caller_claims_no_allergies=True,
        medications=[
            ExtractedMedication(
                brand_or_written_name="Warfarin Sodium",
                dosage_text="5 mg",
                source_type="photo",
                photo_index=0,
                evidence_quote="WARFARIN SODIUM 5 MG",
                bounding_box=BoundingBox(ymin=300, xmin=200, ymax=500, xmax=800),
            )
        ],
        allergies=[
            ExtractedAllergy(
                substance="Penicillin",
                source_type="photo",
                photo_index=1,
                evidence_quote="ALLERGIES: PENICILLIN",
            )
        ],
        contradictions=[
            ContradictionCandidate(
                topic="Allergies",
                claim_a="Caller said no allergies",
                claim_a_source="Voice note",
                claim_b="Penicillin allergy listed",
                claim_b_source="Photo #2",
                severity="critical",
            )
        ],
        audio_cues=AudioContextCues(
            transcript_original="He has chest pain, should I give aspirin?",
            transcript_english="He has chest pain, should I give aspirin?",
            detected_language="English",
            high_distress_detected=True,
        ),
        sbar_english=_sample_sbar(),
        sbar_caregiver_language=_sample_sbar(),
        caregiver_language_name="Hindi",
    )

    brief = asyncio.run(
        verify_and_build_brief(
            session_id="sess_test_1",
            handoff_token="sess_test_1.abc123",
            handoff_url="http://localhost:8080/h/sess_test_1.abc123",
            expires_at_iso="2026-12-08T12:00:00+00:00",
            intake=intake,
            images=[(warfarin_img, "image/jpeg")],
            weather=None,
            hospitals=[],
        )
    )

    alert_titles = " | ".join(a.title for a in brief.alerts)
    assert "Major Bleeding Risk" in alert_titles
    assert "Allergies" in alert_titles
    assert brief.medications[0].status == "conflict"
    assert brief.medications[0].proof_crop_data_url is not None
    assert brief.medications[0].proof_crop_data_url.startswith("data:image/jpeg;base64,")
    assert any(ms.id == "onset_time" for ms in brief.missing_signals)
    assert any(c.priority == "do_not" for c in brief.action_checklist)


def test_duplicate_acetaminophen_detection():
    intake = ExtractedIntake(
        urgency_level="urgent",
        suspected_protocol="overdose",
        chief_complaint="Confusion after multiple cold and pain meds",
        medications=[
            ExtractedMedication(
                brand_or_written_name="Tylenol Extra Strength",
                dosage_text="500 mg",
                source_type="photo",
                photo_index=0,
                evidence_quote="TYLENOL EXTRA STRENGTH",
            ),
            ExtractedMedication(
                brand_or_written_name="Vicks NyQuil Severe",
                dosage_text="650 mg",
                source_type="photo",
                photo_index=1,
                evidence_quote="CONTAINS ACETAMINOPHEN",
            ),
        ],
        sbar_english=_sample_sbar(),
        sbar_caregiver_language=_sample_sbar(),
    )

    brief = asyncio.run(
        verify_and_build_brief(
            session_id="sess_test_2",
            handoff_token="sess_test_2.xyz",
            handoff_url="http://localhost:8080/h/sess_test_2.xyz",
            expires_at_iso="2026-12-08T12:00:00+00:00",
            intake=intake,
            images=[],
            weather=None,
            hospitals=[],
        )
    )

    assert any(a.category == "duplicate_ingredient" and "Acetaminophen" in a.title for a in brief.alerts)


def test_health_and_demo_endpoints():
    client = TestClient(app)
    r = client.get("/health")
    assert r.status_code == 200
    assert r.json()["status"] == "ok"

    demos = client.get("/api/demos")
    assert demos.status_code == 200
    assert len(demos.json()["demos"]) == 2

    img = client.get("/api/demos/cardiac_warfarin_trap/image/0")
    assert img.status_code == 200
    assert img.headers["content-type"] == "image/jpeg"
