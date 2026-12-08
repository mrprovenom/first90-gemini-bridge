"""Application configuration and environment loading."""

import os
from pathlib import Path
from dotenv import load_dotenv

BASE_DIR = Path(__file__).resolve().parent.parent
load_dotenv(BASE_DIR / ".env")


class Settings:
    APP_NAME: str = "First90 — Gemini Life Bridge"
    GEMINI_API_KEY: str = os.getenv("GEMINI_API_KEY", "").strip()
    # Default model; can be overridden via GEMINI_MODEL env var
    GEMINI_MODEL: str = os.getenv("GEMINI_MODEL", "gemini-3.8-flash").strip()
    HANDOFF_TTL_MINUTES: int = int(os.getenv("HANDOFF_TTL_MINUTES", "30"))
    HANDOFF_SECRET: str = os.getenv("HANDOFF_SECRET", "").strip()
    OPENFDA_API_KEY: str = os.getenv("OPENFDA_API_KEY", "").strip()
    PORT: int = int(os.getenv("PORT", "8080"))


settings = Settings()
