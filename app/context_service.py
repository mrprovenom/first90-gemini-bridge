"""Live weather and capability-matched hospital routing using free public APIs."""

from __future__ import annotations

import math
from typing import Optional
import httpx

from .models import HospitalRecommendation, WeatherContext


async def fetch_live_weather(lat: float, lon: float) -> Optional[WeatherContext]:
    """Fetch current weather from Open-Meteo (free, no API key required)."""
    url = (
        "https://api.open-meteo.com/v1/forecast"
        f"?latitude={lat}&longitude={lon}"
        "&current=temperature_2m,precipitation,rain,weather_code,wind_speed_10m"
        "&timezone=auto"
    )
    try:
        async with httpx.AsyncClient(timeout=5.0) as client:
            resp = await client.get(url)
            resp.raise_for_status()
            data = resp.json()
        cur = data.get("current", {})
        temp = cur.get("temperature_2m")
        wind = cur.get("wind_speed_10m")
        precip = cur.get("precipitation", 0.0) or 0.0
        code = cur.get("weather_code", 0) or 0

        hazard_flag = False
        hazard_msg = None
        summary_parts = []
        if temp is not None:
            summary_parts.append(f"{temp}°C")
        if wind is not None:
            summary_parts.append(f"wind {wind} km/h")
        if precip > 0:
            summary_parts.append(f"precip {precip} mm")

        # WMO storm / heavy rain / freezing / high wind codes
        if code in {65, 67, 75, 82, 86, 95, 96, 99} or precip >= 5.0 or (wind is not None and wind >= 45.0):
            hazard_flag = True
            hazard_msg = (
                "Severe weather/storm conditions detected near GPS coordinates — expect low visibility, "
                "possible road flooding, and longer ambulance/ER travel times."
            )
        elif temp is not None and (temp >= 40.0 or temp <= 0.0):
            hazard_flag = True
            hazard_msg = (
                f"Extreme temperature ({temp}°C) detected — protect patient from heat/cold exposure during transport."
            )

        summary = ", ".join(summary_parts) if summary_parts else "Live weather retrieved"
        return WeatherContext(
            summary=summary,
            temperature_c=temp,
            wind_kmh=wind,
            precipitation_mm=precip,
            hazard_flag=hazard_flag,
            hazard_message=hazard_msg,
            lat=lat,
            lon=lon,
        )
    except Exception:
        return None


def _haversine_km(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    r = 6371.0
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp = math.radians(lat2 - lat1)
    dl = math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return round(2 * r * math.atan2(math.sqrt(a), math.sqrt(1 - a)), 2)


async def fetch_capable_hospitals(
    lat: float,
    lon: float,
    suspected_protocol: str,
    urgency_level: str,
    weather: Optional[WeatherContext] = None,
) -> list[HospitalRecommendation]:
    """Query OpenStreetMap Overpass API for nearby emergency-capable hospitals."""
    high_acuity = urgency_level == "critical" or suspected_protocol in {"cardiac", "stroke", "anaphylaxis", "trauma"}
    needed_capability = {
        "cardiac": "24/7 Emergency / Cardiac Cath-Capable Hospital",
        "stroke": "24/7 Emergency / Stroke-Capable Hospital",
        "trauma": "Emergency Trauma Center",
        "anaphylaxis": "Emergency Room (Airway & Epinephrine Support)",
        "overdose": "Emergency Room & Toxicology Support",
    }.get(suspected_protocol, "Emergency Hospital")

    query = f"""
    [out:json][timeout:6];
    (
      node["amenity"="hospital"](around:15000,{lat},{lon});
      way["amenity"="hospital"](around:15000,{lat},{lon});
    );
    out center 12;
    """
    results: list[HospitalRecommendation] = []
    try:
        async with httpx.AsyncClient(timeout=6.0) as client:
            resp = await client.post("https://overpass-api.de/api/interpreter", data={"data": query})
            resp.raise_for_status()
            elements = resp.json().get("elements", [])

        seen_names: set[str] = set()
        for el in elements:
            tags = el.get("tags", {})
            name = (tags.get("name") or "").strip()
            if not name or name.lower() in seen_names:
                continue
            seen_names.add(name.lower())

            el_lat = el.get("lat") or (el.get("center") or {}).get("lat")
            el_lon = el.get("lon") or (el.get("center") or {}).get("lon")
            if el_lat is None or el_lon is None:
                continue

            dist = _haversine_km(lat, lon, float(el_lat), float(el_lon))
            has_er = tags.get("emergency") == "yes" or "hospital" in name.lower() or "medical" in name.lower()
            speed_kmh = 24.0 if (weather and weather.hazard_flag) else 34.0
            eta_min = max(3, int(round((dist / speed_kmh) * 60)))

            warn = None
            if high_acuity and tags.get("emergency") == "no":
                warn = "Listed without full ER — verify emergency capability before driving."
            elif weather and weather.hazard_flag:
                warn = "Weather hazard active — add buffer time and check main arterial roads."

            addr_parts = [tags.get("addr:street"), tags.get("addr:city")]
            addr = ", ".join(p for p in addr_parts if p) or None
            maps_url = f"https://www.google.com/maps/dir/?api=1&destination={el_lat},{el_lon}"

            results.append(
                HospitalRecommendation(
                    name=name,
                    facility_type="Emergency Hospital" if has_er else "Hospital / Medical Facility",
                    capability_match=needed_capability if has_er else "General Medical Facility (Confirm ER)",
                    distance_km=dist,
                    estimated_drive_min=eta_min,
                    address=addr,
                    warning_note=warn,
                    maps_url=maps_url,
                    lat=float(el_lat),
                    lon=float(el_lon),
                )
            )

        results.sort(key=lambda h: (1 if (h.warning_note and "without full ER" in h.warning_note) else 0, h.distance_km or 999))
        results = results[:4]
    except Exception:
        results = []

    if not results:
        maps_search = f"https://www.google.com/maps/search/emergency+hospital/@{lat},{lon},13z"
        results.append(
            HospitalRecommendation(
                name="Nearest 24/7 Emergency Department (Live Map Search)",
                facility_type="Emergency Hospital",
                capability_match=needed_capability,
                distance_km=None,
                estimated_drive_min=None,
                address=f"Near GPS ({lat:.4f}, {lon:.4f})",
                warning_note="Call 911 / 112 instead of self-driving if cardiac, stroke, or breathing symptoms are present.",
                maps_url=maps_search,
            )
        )
    return results
