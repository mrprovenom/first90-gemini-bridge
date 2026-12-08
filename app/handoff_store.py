"""Ephemeral in-memory session store, proof-crop image slicer, and QR handoff generator."""

from __future__ import annotations

import base64
import hashlib
import hmac
import io
import secrets
import time
from datetime import datetime, timedelta, timezone
from typing import Optional

import qrcode
from PIL import Image

from .config import settings
from .models import BoundingBox, ExtractedIntake, VerifiedEmergencyBrief


_SECRET = (settings.HANDOFF_SECRET or secrets.token_hex(32)).encode("utf-8")


class EphemeralSessionRecord:
    """Holds a brief and raw source intake in volatile RAM until TTL expiry."""

    def __init__(
        self,
        session_id: str,
        token: str,
        brief: VerifiedEmergencyBrief,
        raw_intake: ExtractedIntake,
        expires_at: float,
    ) -> None:
        self.session_id = session_id
        self.token = token
        self.brief = brief
        self.raw_intake = raw_intake
        self.expires_at = expires_at


class HandoffStore:
    def __init__(self) -> None:
        self._by_session: dict[str, EphemeralSessionRecord] = {}
        self._session_by_token: dict[str, str] = {}

    def _purge_expired(self) -> None:
        now = time.time()
        expired_sessions = [sid for sid, rec in self._by_session.items() if rec.expires_at <= now]
        for sid in expired_sessions:
            rec = self._by_session.pop(sid, None)
            if rec:
                self._session_by_token.pop(rec.token, None)

    @staticmethod
    def generate_ids() -> tuple[str, str, str]:
        session_id = secrets.token_urlsafe(12)
        sig = hmac.new(_SECRET, session_id.encode("utf-8"), hashlib.sha256).hexdigest()[:12]
        token = f"{session_id}.{sig}"
        ttl_seconds = max(5, settings.HANDOFF_TTL_MINUTES) * 60
        expires_dt = datetime.now(timezone.utc) + timedelta(seconds=ttl_seconds)
        return session_id, token, expires_dt.isoformat()

    def save(
        self,
        session_id: str,
        token: str,
        brief: VerifiedEmergencyBrief,
        raw_intake: ExtractedIntake,
    ) -> None:
        self._purge_expired()
        ttl_seconds = max(5, settings.HANDOFF_TTL_MINUTES) * 60
        expires_at = time.time() + ttl_seconds
        record = EphemeralSessionRecord(
            session_id=session_id,
            token=token,
            brief=brief,
            raw_intake=raw_intake,
            expires_at=expires_at,
        )
        self._by_session[session_id] = record
        self._session_by_token[token] = session_id

    def get_by_session(self, session_id: str) -> Optional[EphemeralSessionRecord]:
        self._purge_expired()
        return self._by_session.get(session_id)

    def get_by_token(self, token: str) -> Optional[EphemeralSessionRecord]:
        self._purge_expired()
        sid = self._session_by_token.get(token)
        if not sid:
            return None
        return self._by_session.get(sid)

    def wipe_by_token(self, token: str) -> bool:
        self._purge_expired()
        sid = self._session_by_token.pop(token, None)
        if not sid:
            return False
        self._by_session.pop(sid, None)
        return True

    def active_count(self) -> int:
        self._purge_expired()
        return len(self._by_session)


handoff_store = HandoffStore()


def make_proof_crop(image_bytes: bytes, bbox: Optional[BoundingBox]) -> Optional[str]:
    """Crop the normalized 0-1000 bounding box with slight padding and return a data URL."""
    if not image_bytes or bbox is None:
        return None
    try:
        with Image.open(io.BytesIO(image_bytes)) as img:
            img = img.convert("RGB")
            w, h = img.size
            pad_x = int(w * 0.04)
            pad_y = int(h * 0.04)
            left = max(0, int((bbox.xmin / 1000.0) * w) - pad_x)
            top = max(0, int((bbox.ymin / 1000.0) * h) - pad_y)
            right = min(w, int((bbox.xmax / 1000.0) * w) + pad_x)
            bottom = min(h, int((bbox.ymax / 1000.0) * h) + pad_y)
            if right - left < 12 or bottom - top < 12:
                return None
            cropped = img.crop((left, top, right, bottom))
            cropped.thumbnail((360, 200))
            buf = io.BytesIO()
            cropped.save(buf, format="JPEG", quality=82)
            b64 = base64.b64encode(buf.getvalue()).decode("ascii")
            return f"data:image/jpeg;base64,{b64}"
    except Exception:
        return None


def generate_qr_png(url: str) -> bytes:
    """Create a high-contrast QR code PNG for paramedic scanning."""
    qr = qrcode.QRCode(
        version=None,
        error_correction=qrcode.constants.ERROR_CORRECT_M,
        box_size=8,
        border=2,
    )
    qr.add_data(url)
    qr.make(fit=True)
    img = qr.make_image(fill_color="#0f172a", back_color="#ffffff")
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()
