"""1-Click Realistic Demo Scenario Generator (in-memory Pillow images + messy transcripts)."""

from __future__ import annotations

import io
from PIL import Image, ImageDraw, ImageFont


def _draw_pill_bottle_image(title: str, subtitle: str, rx_lines: list[str], bg_tint: tuple[int, int, int]) -> bytes:
    img = Image.new("RGB", (680, 440), (242, 240, 234))
    draw = ImageDraw.Draw(img)

    # Amber/tinted prescription bottle body
    draw.rounded_rectangle([120, 40, 560, 400], radius=26, fill=bg_tint, outline=(80, 60, 40), width=4)
    # White cap
    draw.rounded_rectangle([150, 12, 530, 64], radius=12, fill=(248, 250, 252), outline=(148, 163, 184), width=3)
    # White pharmacy label
    draw.rounded_rectangle([148, 92, 532, 368], radius=10, fill=(255, 255, 255), outline=(203, 213, 225), width=2)

    font_lg = ImageFont.load_default(size=30)
    font_md = ImageFont.load_default(size=20)
    font_sm = ImageFont.load_default(size=17)

    draw.rectangle([148, 92, 532, 134], fill=(220, 38, 38))
    draw.text((168, 102), "COMMUNITY PHARMACY - RX LABEL", fill=(255, 255, 255), font=font_sm)
    draw.text((168, 152), title, fill=(15, 23, 42), font=font_lg)
    draw.text((168, 194), subtitle, fill=(71, 85, 105), font=font_md)

    y = 236
    for line in rx_lines:
        draw.text((168, y), line, fill=(30, 41, 59), font=font_sm)
        y += 28

    buf = io.BytesIO()
    img.save(buf, format="JPEG", quality=88)
    return buf.getvalue()


def _draw_medical_card_image(lines: list[str]) -> bytes:
    img = Image.new("RGB", (680, 420), (245, 243, 235))
    draw = ImageDraw.Draw(img)
    draw.rounded_rectangle([40, 40, 640, 380], radius=16, fill=(255, 251, 235), outline=(180, 83, 9), width=4)

    font_lg = ImageFont.load_default(size=26)
    font_md = ImageFont.load_default(size=20)

    draw.text((70, 64), "WALLET EMERGENCY & ALLERGY NOTE", fill=(180, 83, 9), font=font_lg)
    draw.line([(70, 104), (610, 104)], fill=(217, 119, 6), width=3)

    y = 126
    for line in lines:
        draw.text((70, y), line, fill=(15, 23, 42), font=font_md)
        y += 38

    buf = io.BytesIO()
    img.save(buf, format="JPEG", quality=88)
    return buf.getvalue()


DEMO_SCENARIOS = {
    "cardiac_warfarin_trap": {
        "id": "cardiac_warfarin_trap",
        "label": "Cardiac + Hidden Warfarin/Aspirin Conflict + Storm",
        "text_note": (
            "Voice memo from panicked son: My dad (68) just grabbed his chest after shoveling rain debris, "
            "he is sweating and dizzy! He has NO allergies that I know of and takes no heart pills—should I give "
            "him an Aspirin right now while we drive through the heavy storm near Highway 9?"
        ),
        "lat": 28.6139,
        "lon": 77.2090,
        "target_language": "Hindi",
        "images": [
            (
                "warfarin_bottle.jpg",
                lambda: _draw_pill_bottle_image(
                    "WARFARIN SODIUM 5 MG",
                    "Generic for Coumadin (Anticoagulant)",
                    [
                        "Take 1 tablet by mouth daily",
                        "Patient: R. Kumar | Rx #88412",
                        "CAUTION: Blood thinner - Bleeding risk",
                    ],
                    (180, 105, 42),
                ),
            ),
            (
                "allergy_card.jpg",
                lambda: _draw_medical_card_image(
                    [
                        "Patient: R. Kumar (Age 68)",
                        "ALLERGIES: PENICILLIN (Hives / Swelling)",
                        "Conditions: Atrial Fibrillation, Hypertension",
                        "Regular Meds: Warfarin 5mg, Lisinopril 10mg",
                    ]
                ),
            ),
        ],
    },
    "duplicate_acetaminophen": {
        "id": "duplicate_acetaminophen",
        "label": "Hidden Duplicate Acetaminophen Overdose (Tylenol + NyQuil)",
        "text_note": (
            "Caregiver note: Grandma has high fever and severe confusion since morning. She took two doses "
            "of Tylenol Extra Strength earlier and I just gave her NyQuil Cold & Flu too. Is that okay?"
        ),
        "lat": 37.7749,
        "lon": -122.4194,
        "target_language": "Spanish",
        "images": [
            (
                "tylenol_bottle.jpg",
                lambda: _draw_pill_bottle_image(
                    "TYLENOL EXTRA STRENGTH",
                    "Active Ingredient: Acetaminophen 500 mg",
                    [
                        "2 caplets every 6 hours",
                        "Do not exceed 4,000 mg in 24 hrs",
                        "Liver warning if combined with other products",
                    ],
                    (220, 226, 232),
                ),
            ),
            (
                "nyquil_bottle.jpg",
                lambda: _draw_pill_bottle_image(
                    "VICKS NYQUIL SEVERE",
                    "Acetaminophen 650mg / Dextromethorphan",
                    [
                        "Liquid multi-symptom cold & flu",
                        "CONTAINS ACETAMINOPHEN",
                        "Take 30 mL every 6 hours",
                    ],
                    (21, 128, 61),
                ),
            ),
        ],
    },
}


def get_demo_metadata() -> list[dict]:
    return [
        {
            "id": sc["id"],
            "label": sc["label"],
            "text_note": sc["text_note"],
            "lat": sc["lat"],
            "lon": sc["lon"],
            "target_language": sc["target_language"],
            "image_count": len(sc["images"]),
        }
        for sc in DEMO_SCENARIOS.values()
    ]


def get_demo_image_bytes(scenario_id: str, idx: int) -> tuple[bytes, str]:
    sc = DEMO_SCENARIOS[scenario_id]
    filename, builder = sc["images"][idx]
    return builder(), filename
