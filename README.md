# First90 — From Chaos to Action: The Gemini Life Bridge

**First90** is a Gemini-powered multimodal emergency and pre-hospital triage bridge built for societal benefit and deployed on **Google Cloud Run**.

It takes messy, panicked real-world inputs—**voice memos, photos of pill bottles & handwritten medical cards, unstructured text, and live weather/location data**—and transforms them into **structured, cross-verified, life-saving actions** in seconds.

## What Makes First90 Different
1. **3-Layer Deterministic Verification Gate (Not Just LLM Self-Check):**
   - **Duplicate Active-Ingredient Detector:** Uses **NLM RxNav + OpenFDA** to spot hidden active-ingredient overlaps across brand-name bottles (e.g., *Tylenol + NyQuil* = duplicate Acetaminophen).
   - **Drug–Drug & Intended-Action Conflict Blocker:** Flags critical risks (e.g., *Warfarin + Aspirin*, *Penicillin allergy + Amoxicillin*) and blocks unsafe steps until resolved.
   - **Cross-Modal Contradiction Catcher:** Detects conflicts between what a panicked caller says vs. what appears in uploaded pill bottles or medical cards.
2. **Proof-Crop Evidence Chips:** Automatically crops normalized bounding boxes from uploaded pill photos next to each extracted medication so paramedics can visually verify in 0.5 seconds.
3. **Missing-Signal Blind-Spot Engine (SAMPLE / FAST):** Detects critical omitted details (e.g., *Last Known Well* time in stroke/cardiac cases) and surfaces 1-tap clickable clarifying cards.
4. **Native Audio Distress & Can't-Speak Modes:** Detects non-verbal urgency cues, reads out the verified SBAR summary via Text-to-Speech, or opens full-screen responder flashcards.
5. **Capability-Matched Hospital Routing + Live Weather:** Pulls live **Open-Meteo** storm/heat hazard data and matches urgency to nearby **OpenStreetMap** emergency hospitals.
6. **Zero-Trace Ephemeral QR Handoff:** Raw photos/audio live only in RAM; generates a self-destructing (30-min TTL) signed QR handoff link with a 1-tap **"Wipe Session Now"** button.

---

## Local Setup (Windows / Mac / Linux)

```bash
python -m venv .venv
# Windows:
.venv\Scripts\activate
# macOS/Linux:
source .venv/bin/activate

pip install -r requirements.txt
cp .env.example .env
# Add your GEMINI_API_KEY inside .env (never commit .env!)
uvicorn app.main:app --reload --port 8080
```

Open `http://localhost:8080` on your laptop or mobile browser.

---

## Deploy to Google Cloud Run (Project: `promptwars-517104`)

### Option A: Deploy Directly from GitHub in Google Cloud Console (Zero Local CLI Needed)
1. Push this repo (`main` branch only) to GitHub.
2. Open [Google Cloud Run Console](https://console.cloud.google.com/run) and select project **`promptwars-517104`**.
3. Click **Create Service** → **Continuously deploy from a repository (Cloud Build)**.
4. Connect `mrprovenom/first90-gemini-bridge`, branch `main`, build type **Dockerfile**.
5. Under **Variables & Secrets**, add `GEMINI_API_KEY` (your AI Studio key) and `GEMINI_MODEL=gemini-3.8-flash`.
6. Enable **Allow unauthenticated invocations** and click **Create**.

### Option B: Deploy via Google Cloud Shell / `gcloud` CLI
```bash
gcloud config set project promptwars-517104
gcloud run deploy first90 \
  --source . \
  --region us-central1 \
  --allow-unauthenticated \
  --set-env-vars "GEMINI_MODEL=gemini-3.8-flash,HANDOFF_TTL_MINUTES=30" \
  --set-env-vars "GEMINI_API_KEY=YOUR_GEMINI_API_KEY"
```

---

## Safety Disclaimer
First90 structures and cross-verifies emergency information against NLM RxNav, OpenFDA drug labels, and live weather/map context to assist caregivers and responders. It does not replace emergency medical dispatch (call **911 / 112**).
