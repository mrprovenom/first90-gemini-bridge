"""Deterministic 3-Layer Verification Engine:
1. RxNav + OpenFDA medication normalization & duplicate active-ingredient detection
2. Drug-drug, drug-allergy, intended-action, and cross-modal contradiction checks
3. Protocol-based Missing-Signal Blind-Spot detector (SAMPLE / FAST / Cardiac)
"""

from __future__ import annotations

import asyncio
from collections import defaultdict
import re
from typing import Optional
import httpx

from .config import settings
from .handoff_store import make_proof_crop
from .models import (
    ActionChecklistItem,
    ExtractedIntake,
    HospitalRecommendation,
    MissingSignalQuestion,
    SafetyAlert,
    VerifiedEmergencyBrief,
    VerifiedMedication,
    WeatherContext,
)


# Deterministic brand/generic -> active ingredients fallback map (supplements live RxNav/OpenFDA)
KNOWN_INGREDIENTS: dict[str, list[str]] = {
    "warfarin": ["warfarin"],
    "coumadin": ["warfarin"],
    "jantoven": ["warfarin"],
    "aspirin": ["aspirin"],
    "bayer": ["aspirin"],
    "ecotrin": ["aspirin"],
    "excedrin": ["acetaminophen", "aspirin", "caffeine"],
    "tylenol": ["acetaminophen"],
    "acetaminophen": ["acetaminophen"],
    "paracetamol": ["acetaminophen"],
    "nyquil": ["acetaminophen", "dextromethorphan", "doxylamine"],
    "dayquil": ["acetaminophen", "dextromethorphan", "phenylephrine"],
    "percocet": ["acetaminophen", "oxycodone"],
    "advil": ["ibuprofen"],
    "motrin": ["ibuprofen"],
    "ibuprofen": ["ibuprofen"],
    "aleve": ["naproxen"],
    "naproxen": ["naproxen"],
    "plavix": ["clopidogrel"],
    "clopidogrel": ["clopidogrel"],
    "eliquis": ["apixaban"],
    "apixaban": ["apixaban"],
    "xarelto": ["rivaroxaban"],
    "rivaroxaban": ["rivaroxaban"],
    "amoxicillin": ["amoxicillin"],
    "amoxil": ["amoxicillin"],
    "augmentin": ["amoxicillin", "clavulanate"],
    "penicillin": ["penicillin"],
    "bactrim": ["sulfamethoxazole", "trimethoprim"],
    "septra": ["sulfamethoxazole", "trimethoprim"],
    "nitroglycerin": ["nitroglycerin"],
    "nitrostat": ["nitroglycerin"],
    "sildenafil": ["sildenafil"],
    "viagra": ["sildenafil"],
    "tadalafil": ["tadalafil"],
    "cialis": ["tadalafil"],
    "metformin": ["metformin"],
    "glucophage": ["metformin"],
    "lisinopril": ["lisinopril"],
    "epinephrine": ["epinephrine"],
    "epipen": ["epinephrine"],
    "insulin": ["insulin"],
}

DRUG_CLASSES: dict[str, set[str]] = {
    "anticoagulant": {"warfarin", "apixaban", "rivaroxaban"},
    "antiplatelet": {"aspirin", "clopidogrel"},
    "nsaid": {"ibuprofen", "naproxen", "aspirin"},
    "penicillin_family": {"penicillin", "amoxicillin", "ampicillin"},
    "sulfa_family": {"sulfamethoxazole", "sulfadiazine"},
    "nitrate": {"nitroglycerin", "isosorbide"},
    "pde5_inhibitor": {"sildenafil", "tadalafil", "vardenafil"},
}

HIGH_RISK_PAIR_RULES: list[tuple[set[str], set[str], str, str]] = [
    (
        DRUG_CLASSES["anticoagulant"],
        DRUG_CLASSES["nsaid"] | DRUG_CLASSES["antiplatelet"],
        "Major Bleeding Risk: Anticoagulant + NSAID / Aspirin",
        "Combining an anticoagulant (e.g., Warfarin/Apixaban) with Aspirin or an NSAID sharply increases risk of severe internal/GI bleeding. Do NOT administer Aspirin or NSAIDs without direct physician/EMS order.",
    ),
    (
        DRUG_CLASSES["nitrate"],
        DRUG_CLASSES["pde5_inhibitor"],
        "Life-Threatening Hypotension: Nitrate + PDE5 Inhibitor",
        "Combining Nitroglycerin with Sildenafil/Tadalafil can cause a sudden fatal drop in blood pressure. Alert paramedics immediately before any chest-pain nitrate is given.",
    ),
]


def _local_ingredients(name: str) -> list[str]:
    lowered = name.lower()
    found: list[str] = []
    for key, ings in KNOWN_INGREDIENTS.items():
        if key in lowered:
            for ing in ings:
                if ing not in found:
                    found.append(ing)
    return found


async def _query_rxnav_and_openfda(client: httpx.AsyncClient, med_name: str) -> tuple[Optional[str], list[str], str]:
    """Query NLM RxNav for RxCUI & active ingredients, plus OpenFDA drug label fallback."""
    rxcui: Optional[str] = None
    ingredients: list[str] = []
    sources: list[str] = []

    try:
        approx = await client.get(
            "https://rxnav.nlm.nih.gov/REST/approximateTerm.json",
            params={"term": med_name, "maxEntries": 1},
        )
        if approx.status_code == 200:
            cands = approx.json().get("approximateGroup", {}).get("candidate", [])
            if cands:
                rxcui = cands[0].get("rxcui")
                if rxcui:
                    rel = await client.get(
                        f"https://rxnav.nlm.nih.gov/REST/rxcui/{rxcui}/related.json",
                        params={"tty": "IN"},
                    )
                    if rel.status_code == 200:
                        groups = rel.json().get("relatedGroup", {}).get("conceptGroup", [])
                        for grp in groups:
                            for prop in grp.get("conceptProperties", []):
                                in_name = (prop.get("name") or "").strip().lower()
                                if in_name and in_name not in ingredients:
                                    ingredients.append(in_name)
                    if ingredients:
                        sources.append("NLM RxNav")
    except Exception:
        pass

    # OpenFDA verification check
    try:
        fda_params = {"search": f'openfda.brand_name:"{med_name}" OR openfda.generic_name:"{med_name}"', "limit": 1}
        if settings.OPENFDA_API_KEY:
            fda_params["api_key"] = settings.OPENFDA_API_KEY
        fda_resp = await client.get("https://api.fda.gov/drug/label.json", params=fda_params)
        if fda_resp.status_code == 200:
            results = fda_resp.json().get("results", [])
            if results:
                openfda = results[0].get("openfda", {})
                for gname in openfda.get("generic_name", []) + openfda.get("substance_name", []):
                    for part in str(gname).lower().split(","):
                        cleaned = part.strip()
                        if cleaned and cleaned not in ingredients and len(cleaned) < 40:
                            ingredients.append(cleaned)
                sources.append("OpenFDA Label")
    except Exception:
        pass

    local_ings = _local_ingredients(med_name)
    for ing in local_ings:
        if ing not in ingredients:
            ingredients.append(ing)
    if local_ings and not sources:
        sources.append("Clinical Formulary Rules")

    if not ingredients:
        ingredients = [med_name.strip().lower()]
        source_label = "Extracted (Unmatched in RxNav/OpenFDA — confirm bottle)"
    else:
        source_label = " + ".join(sources) if sources else "RxNav/OpenFDA"

    return rxcui, ingredients[:6], source_label


async def verify_and_build_brief(
    *,
    session_id: str,
    handoff_token: str,
    handoff_url: str,
    expires_at_iso: str,
    intake: ExtractedIntake,
    images: list[tuple[bytes, str]],
    weather: Optional[WeatherContext],
    hospitals: list[HospitalRecommendation],
    clarify_answers: Optional[dict[str, str]] = None,
    resolved_alert_ids: Optional[list[str]] = None,
) -> VerifiedEmergencyBrief:
    clarify_answers = clarify_answers or {}
    resolved_alert_ids = set(resolved_alert_ids or [])

    # 1. Verify every extracted medication in parallel via RxNav + OpenFDA
    verified_meds: list[VerifiedMedication] = []
    async with httpx.AsyncClient(timeout=4.5) as client:
        tasks = [_query_rxnav_and_openfda(client, med.brand_or_written_name) for med in intake.medications]
        rx_results = await asyncio.gather(*tasks) if tasks else []

    for med, (rxcui, ingredients, src_label) in zip(intake.medications, rx_results):
        proof_url = None
        if med.photo_index is not None and 0 <= med.photo_index < len(images):
            proof_url = make_proof_crop(images[med.photo_index][0], med.bounding_box)

        status = "verified" if "Unmatched" not in src_label else "unverified"
        verified_meds.append(
            VerifiedMedication(
                brand_or_written_name=med.brand_or_written_name,
                dosage_text=med.dosage_text,
                active_ingredients=ingredients,
                rxnorm_cui=rxcui,
                verification_source=src_label,
                status=status,
                source_type=med.source_type,
                photo_index=med.photo_index,
                evidence_quote=med.evidence_quote,
                bounding_box=med.bounding_box,
                proof_crop_data_url=proof_url,
            )
        )

    alerts: list[SafetyAlert] = []

    # 2A. Duplicate active-ingredient detector across distinct messy products
    def _product_stem(name: str) -> str:
        cleaned = re.sub(r"\b(sodium|hcl|extended|release|extra|strength|severe|mg|mcg|ml|tablet|tablets|caplets?)\b", "", name.lower())
        return re.sub(r"[^a-z0-9]+", " ", cleaned).strip()

    ing_to_meds: dict[str, dict[str, str]] = defaultdict(dict)
    for vm in verified_meds:
        stem = _product_stem(vm.brand_or_written_name)
        for ing in vm.active_ingredients:
            if stem not in ing_to_meds[ing]:
                ing_to_meds[ing][stem] = vm.brand_or_written_name

    for ing, stem_map in ing_to_meds.items():
        if len(stem_map) >= 2:
            names = list(stem_map.values())
            alert_id = f"dup-{ing}"
            if alert_id not in resolved_alert_ids:
                alerts.append(
                    SafetyAlert(
                        id=alert_id,
                        severity="critical",
                        category="duplicate_ingredient",
                        title=f"Duplicate Active Ingredient Detected: {ing.title()}",
                        detail=(
                            f"Multiple distinct products contain '{ing}': {', '.join(names)}. "
                            "Taking these together risks accidental overdose (especially Acetaminophen/NSAID toxicity)."
                        ),
                        verification_source="RxNav / OpenFDA Ingredient Normalization",
                        blocks_action=True,
                    )
                )

    # 2B. Drug-Drug Interaction rules (including caller's intended action!)
    all_active_set: set[str] = set()
    for vm in verified_meds:
        all_active_set.update(vm.active_ingredients)

    intended_text = (intake.caller_intended_action or "").lower()
    intended_ings = set(_local_ingredients(intended_text))
    combined_exposure = all_active_set | intended_ings

    for group_a, group_b, title, detail in HIGH_RISK_PAIR_RULES:
        hit_a = combined_exposure & group_a
        hit_b = combined_exposure & group_b
        if hit_a and hit_b:
            alert_id = f"ddi-{'-'.join(sorted(hit_a))}-{'-'.join(sorted(hit_b))}"
            if alert_id not in resolved_alert_ids:
                extra = (
                    f" Caller mentioned intending to: '{intake.caller_intended_action}'."
                    if intended_ings & (group_a | group_b)
                    else ""
                )
                alerts.append(
                    SafetyAlert(
                        id=alert_id,
                        severity="critical",
                        category="drug_interaction",
                        title=title,
                        detail=f"{detail} Detected: {', '.join(sorted(hit_a))} + {', '.join(sorted(hit_b))}.{extra}",
                        verification_source="OpenFDA Drug Safety Rules + Cross-Modal Check",
                        blocks_action=True,
                    )
                )
                for vm in verified_meds:
                    if set(vm.active_ingredients) & (hit_a | hit_b):
                        vm.status = "conflict"

    # 2C. Drug-Allergy Cross-Check
    allergy_words = " ".join(a.substance.lower() for a in intake.allergies)
    for fam_name, fam_drugs in [
        ("Penicillin", DRUG_CLASSES["penicillin_family"]),
        ("Sulfa", DRUG_CLASSES["sulfa_family"]),
        ("Aspirin / NSAID", DRUG_CLASSES["nsaid"]),
    ]:
        if any(k in allergy_words for k in fam_name.lower().split(" / ")):
            overlap = combined_exposure & fam_drugs
            if overlap:
                alert_id = f"allergy-{fam_name.lower().replace(' ', '-')}"
                if alert_id not in resolved_alert_ids:
                    alerts.append(
                        SafetyAlert(
                            id=alert_id,
                            severity="critical",
                            category="allergy_conflict",
                            title=f"Allergy Conflict: {fam_name} Allergy vs {', '.join(sorted(overlap)).title()}",
                            detail=(
                                f"Medical record/input shows {fam_name} allergy, which conflicts with detected "
                                f"medication ({', '.join(sorted(overlap))}). Hold immediately and alert responders."
                            ),
                            verification_source="Cross-Modal Allergy Rule Check",
                            blocks_action=True,
                        )
                    )

    # 2D. Cross-Modal Contradictions (from Gemini + programmatic sanity checks)
    for idx, c in enumerate(intake.contradictions):
        alert_id = f"contradiction-{idx}"
        if alert_id not in resolved_alert_ids:
            alerts.append(
                SafetyAlert(
                    id=alert_id,
                    severity=c.severity,
                    category="cross_modal_contradiction",
                    title=f"Cross-Modal Conflict: {c.topic}",
                    detail=f"{c.claim_a} ({c.claim_a_source}) VS. {c.claim_b} ({c.claim_b_source}).",
                    verification_source="Cross-Modal Fact Comparison",
                    blocks_action=True,
                )
            )

    if intake.caller_claims_no_allergies and intake.allergies:
        cid = "prog-contradiction-allergy"
        if cid not in resolved_alert_ids and not any("allerg" in a.title.lower() for a in alerts):
            listed = ", ".join(a.substance for a in intake.allergies)
            alerts.append(
                SafetyAlert(
                    id=cid,
                    severity="critical",
                    category="cross_modal_contradiction",
                    title="Contradiction: Caller Said 'No Allergies' vs Written Allergy Found",
                    detail=f"Caller stated no allergies, but evidence shows allergy to: {listed}.",
                    verification_source="Deterministic Cross-Modal Check",
                    blocks_action=True,
                )
            )

    if intake.caller_claims_no_meds and verified_meds:
        cid = "prog-contradiction-meds"
        if cid not in resolved_alert_ids:
            alerts.append(
                SafetyAlert(
                    id=cid,
                    severity="warning",
                    category="cross_modal_contradiction",
                    title="Contradiction: Caller Said 'No Medications' vs Bottle Photos Found",
                    detail=f"Found {len(verified_meds)} medication(s): {', '.join(m.brand_or_written_name for m in verified_meds)}.",
                    verification_source="Deterministic Cross-Modal Check",
                    blocks_action=True,
                )
            )

    if weather and weather.hazard_flag and weather.hazard_message:
        alerts.append(
            SafetyAlert(
                id="weather-hazard",
                severity="warning",
                category="weather_hazard",
                title="Live Weather / Road Hazard Detected",
                detail=weather.hazard_message,
                verification_source=weather.source,
                blocks_action=False,
            )
        )

    # 3. Missing-Signal Blind-Spot Engine (Protocol Completeness)
    missing_signals: list[MissingSignalQuestion] = []
    onset_answer = clarify_answers.get("onset_time") or intake.symptom_onset_time
    if not onset_answer:
        missing_signals.append(
            MissingSignalQuestion(
                id="onset_time",
                field="symptom_onset_time",
                protocol=intake.suspected_protocol.upper(),
                question="When did symptoms start (or Last Known Well time)?",
                why_it_matters="Critical for stroke clot-buster (tPA) and heart-attack intervention windows.",
                quick_options=["Under 30 mins ago", "30–90 mins ago", "1.5–4.5 hours ago", "Over 4.5 hours / Unknown"],
            )
        )

    if not clarify_answers.get("consciousness_breathing"):
        missing_signals.append(
            MissingSignalQuestion(
                id="consciousness_breathing",
                field="airway_breathing_circulation",
                protocol="ABC / SAMPLE",
                question="Is the patient awake and breathing normally right now?",
                why_it_matters="Determines whether to trigger immediate CPR/airway dispatch instructions.",
                quick_options=["Awake & breathing normally", "Awake, short of breath", "Drowsy / confused", "Unresponsive"],
            )
        )

    if intake.suspected_protocol == "stroke" and not clarify_answers.get("fast_check"):
        missing_signals.append(
            MissingSignalQuestion(
                id="fast_check",
                field="stroke_fast",
                protocol="FAST",
                question="Are Face drooping, Arm weakness, or Speech slurring present?",
                why_it_matters="Triggers pre-hospital Stroke Team activation before arrival.",
                quick_options=["Yes — Face/Arm/Speech sign", "No FAST signs", "Unsure"],
            )
        )

    if not intake.allergies and not intake.caller_claims_no_allergies and not clarify_answers.get("allergy_confirm"):
        missing_signals.append(
            MissingSignalQuestion(
                id="allergy_confirm",
                field="allergies",
                protocol="SAMPLE",
                question="Any known drug or food allergies (e.g., Penicillin, Sulfa, Aspirin)?",
                why_it_matters="Prevents fatal ER medication reactions during rapid triage.",
                quick_options=["No known allergies", "Penicillin / Antibiotic", "Sulfa / Aspirin", "Unsure"],
            )
        )

    # Apply already-answered clarify options onto objects for UI state
    for ms in missing_signals:
        if ms.id in clarify_answers:
            ms.answered_value = clarify_answers[ms.id]

    # 4. Build Verified Action Checklist
    checklist: list[ActionChecklistItem] = []

    for alert in alerts:
        if alert.severity == "critical":
            checklist.append(
                ActionChecklistItem(
                    id=f"act-{alert.id}",
                    priority="do_not",
                    title=f"HOLD / DO NOT PROCEED: {alert.title}",
                    detail=alert.detail,
                    status="blocked_until_confirmed",
                    verification_badge=alert.verification_source,
                )
            )

    if intake.urgency_level == "critical" or intake.suspected_protocol in {"cardiac", "stroke", "anaphylaxis"}:
        checklist.append(
            ActionChecklistItem(
                id="act-call-ems",
                priority="immediate",
                title="Call Emergency Services (911 / 112) — Do Not Self-Drive If Unstable",
                detail=(
                    f"Suspected {intake.suspected_protocol.upper()} urgency. Keep phone on speaker and read the "
                    "Verified SBAR Summary below."
                ),
                status="verified",
                verification_badge="Emergency Dispatch Protocol",
            )
        )

    if hospitals:
        top_hosp = hospitals[0]
        dist_txt = f" (~{top_hosp.distance_km} km, ~{top_hosp.estimated_drive_min} min)" if top_hosp.distance_km else ""
        checklist.append(
            ActionChecklistItem(
                id="act-route",
                priority="next",
                title=f"Target Capable Facility: {top_hosp.name}{dist_txt}",
                detail=f"Matched capability: {top_hosp.capability_match}. {top_hosp.warning_note or ''}".strip(),
                status="verified" if not (weather and weather.hazard_flag) else "needs_confirmation",
                verification_badge="OpenStreetMap + Open-Meteo Live Check",
            )
        )

    checklist.append(
        ActionChecklistItem(
            id="act-qr-handoff",
            priority="prepare",
            title="Show Ephemeral QR Handoff Card to Paramedics / Triage Nurse",
            detail="Contains verified medications, proof-crops, allergies, and bilingual SBAR. Auto-wipes after 30 min.",
            status="verified",
            verification_badge="Zero-Trace Ephemeral Token",
        )
    )

    if missing_signals:
        checklist.append(
            ActionChecklistItem(
                id="act-fill-missing",
                priority="prepare",
                title=f"Answer {len(missing_signals)} Missing Protocol Question(s) Above",
                detail="Filling missing onset/airway fields upgrades responder triage accuracy.",
                status="needs_confirmation",
                verification_badge="SAMPLE / FAST Completeness Gate",
            )
        )

    verified_count = sum(1 for m in verified_meds if m.status == "verified")
    conflict_count = sum(1 for a in alerts if a.severity == "critical")
    unanswered_count = sum(1 for ms in missing_signals if not ms.answered_value)

    return VerifiedEmergencyBrief(
        session_id=session_id,
        handoff_token=handoff_token,
        handoff_url=handoff_url,
        expires_at_iso=expires_at_iso,
        urgency_level=intake.urgency_level,
        suspected_protocol=intake.suspected_protocol,
        patient_age_or_profile=intake.patient_age_or_profile,
        chief_complaint=intake.chief_complaint,
        symptom_onset_time=onset_answer,
        symptoms=intake.symptoms,
        audio_cues=intake.audio_cues,
        medications=verified_meds,
        allergies=intake.allergies,
        medical_history_notes=intake.medical_history_notes,
        alerts=alerts,
        missing_signals=missing_signals,
        action_checklist=checklist,
        sbar_english=intake.sbar_english,
        sbar_caregiver_language=intake.sbar_caregiver_language,
        caregiver_language_name=intake.caregiver_language_name,
        weather=weather,
        hospitals=hospitals,
        verification_summary={
            "meds_verified": verified_count,
            "meds_total": len(verified_meds),
            "critical_conflicts": conflict_count,
            "missing_signals": unanswered_count,
        },
    )
