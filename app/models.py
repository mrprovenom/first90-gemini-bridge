"""Structured Pydantic models for Gemini extraction and deterministic verification."""

from __future__ import annotations

from typing import Literal, Optional
from pydantic import BaseModel, Field


class BoundingBox(BaseModel):
    """Normalized [ymin, xmin, ymax, xmax] coordinates on a 0-1000 scale."""

    ymin: int = Field(0, ge=0, le=1000)
    xmin: int = Field(0, ge=0, le=1000)
    ymax: int = Field(1000, ge=0, le=1000)
    xmax: int = Field(1000, ge=0, le=1000)


class ExtractedMedication(BaseModel):
    brand_or_written_name: str = Field(..., description="Exact medication name seen or heard")
    dosage_text: Optional[str] = Field(None, description="Strength/dosage if visible, e.g. '5 mg' or '500 mg'")
    frequency_or_note: Optional[str] = Field(None, description="Instructions or what caller said about taking it")
    source_type: Literal["photo", "voice", "text"] = "photo"
    photo_index: Optional[int] = Field(None, description="0-based index of the uploaded photo if from an image")
    evidence_quote: str = Field(..., description="Verbatim snippet from photo label or voice transcript")
    bounding_box: Optional[BoundingBox] = Field(
        None, description="Tight bounding box around the medication name on the photo (0-1000 scale)"
    )


class ExtractedAllergy(BaseModel):
    substance: str
    reaction: Optional[str] = None
    source_type: Literal["photo", "voice", "text"] = "photo"
    photo_index: Optional[int] = None
    evidence_quote: str
    bounding_box: Optional[BoundingBox] = None


class ContradictionCandidate(BaseModel):
    topic: str = Field(..., description="What conflicts (e.g., Allergies, Blood Thinner Use, Dosage)")
    claim_a: str
    claim_a_source: str
    claim_b: str
    claim_b_source: str
    severity: Literal["critical", "warning"] = "critical"


class AudioContextCues(BaseModel):
    transcript_original: str = ""
    transcript_english: str = ""
    detected_language: str = "English"
    breathing_or_distress_cue: Optional[str] = Field(
        None, description="Observed non-verbal cues like rapid breathing, slurring, background sirens, or none"
    )
    high_distress_detected: bool = False


class SbarSummary(BaseModel):
    situation: str
    background: str
    assessment: str
    recommendation: str


class ExtractedIntake(BaseModel):
    """Schema enforced on Gemini multimodal output."""

    urgency_level: Literal["critical", "urgent", "standard"] = "urgent"
    suspected_protocol: Literal["cardiac", "stroke", "anaphylaxis", "trauma", "overdose", "general"] = "general"
    patient_age_or_profile: Optional[str] = None
    chief_complaint: str
    symptom_onset_time: Optional[str] = Field(
        None, description="When symptoms started or Last Known Well time, null if NOT stated"
    )
    symptoms: list[str] = Field(default_factory=list)
    caller_intended_action: Optional[str] = Field(
        None, description="Any action the caller says they are about to take, e.g. 'give aspirin'"
    )
    caller_claims_no_allergies: bool = False
    caller_claims_no_meds: bool = False
    medications: list[ExtractedMedication] = Field(default_factory=list)
    allergies: list[ExtractedAllergy] = Field(default_factory=list)
    medical_history_notes: list[str] = Field(default_factory=list)
    contradictions: list[ContradictionCandidate] = Field(default_factory=list)
    audio_cues: AudioContextCues = Field(default_factory=AudioContextCues)
    sbar_english: SbarSummary
    sbar_caregiver_language: SbarSummary
    caregiver_language_name: str = "English"


class VerifiedMedication(BaseModel):
    brand_or_written_name: str
    dosage_text: Optional[str] = None
    active_ingredients: list[str] = Field(default_factory=list)
    rxnorm_cui: Optional[str] = None
    verification_source: str
    status: Literal["verified", "unverified", "conflict"] = "verified"
    source_type: Literal["photo", "voice", "text"] = "photo"
    photo_index: Optional[int] = None
    evidence_quote: str
    bounding_box: Optional[BoundingBox] = None
    proof_crop_data_url: Optional[str] = None


class SafetyAlert(BaseModel):
    id: str
    severity: Literal["critical", "warning", "info"]
    category: Literal[
        "drug_interaction",
        "duplicate_ingredient",
        "allergy_conflict",
        "cross_modal_contradiction",
        "weather_hazard",
    ]
    title: str
    detail: str
    verification_source: str
    blocks_action: bool = False


class MissingSignalQuestion(BaseModel):
    id: str
    field: str
    protocol: str
    question: str
    why_it_matters: str
    quick_options: list[str]
    answered_value: Optional[str] = None


class ActionChecklistItem(BaseModel):
    id: str
    priority: Literal["do_not", "immediate", "next", "prepare"]
    title: str
    detail: str
    status: Literal["verified", "blocked_until_confirmed", "needs_confirmation"]
    verification_badge: str


class HospitalRecommendation(BaseModel):
    name: str
    facility_type: str
    capability_match: str
    distance_km: Optional[float] = None
    estimated_drive_min: Optional[int] = None
    address: Optional[str] = None
    warning_note: Optional[str] = None
    maps_url: str
    lat: Optional[float] = None
    lon: Optional[float] = None


class WeatherContext(BaseModel):
    summary: str
    temperature_c: Optional[float] = None
    wind_kmh: Optional[float] = None
    precipitation_mm: Optional[float] = None
    hazard_flag: bool = False
    hazard_message: Optional[str] = None
    source: str = "Open-Meteo Live API"
    lat: Optional[float] = None
    lon: Optional[float] = None


class VerifiedEmergencyBrief(BaseModel):
    session_id: str
    handoff_token: str
    handoff_url: str
    expires_at_iso: str
    urgency_level: Literal["critical", "urgent", "standard"]
    suspected_protocol: str
    patient_age_or_profile: Optional[str] = None
    chief_complaint: str
    symptom_onset_time: Optional[str] = None
    symptoms: list[str] = Field(default_factory=list)
    audio_cues: AudioContextCues
    medications: list[VerifiedMedication] = Field(default_factory=list)
    allergies: list[ExtractedAllergy] = Field(default_factory=list)
    medical_history_notes: list[str] = Field(default_factory=list)
    alerts: list[SafetyAlert] = Field(default_factory=list)
    missing_signals: list[MissingSignalQuestion] = Field(default_factory=list)
    action_checklist: list[ActionChecklistItem] = Field(default_factory=list)
    sbar_english: SbarSummary
    sbar_caregiver_language: SbarSummary
    caregiver_language_name: str
    weather: Optional[WeatherContext] = None
    hospitals: list[HospitalRecommendation] = Field(default_factory=list)
    verification_summary: dict[str, int] = Field(default_factory=dict)
    disclaimer: str = (
        "First90 structures and cross-verifies emergency information against OpenFDA/RxNav and live hazard data "
        "to assist caregivers and first responders. It does not replace emergency medical dispatch (call 911 / 112)."
    )


class ClarifyRequest(BaseModel):
    session_id: str
    answers: dict[str, str] = Field(default_factory=dict)
    resolved_alert_ids: list[str] = Field(default_factory=list)
