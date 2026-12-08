const state = {
  photos: [], // { name, blob, url }
  audioBlob: null,
  lat: null,
  lon: null,
  brief: null,
  clarifyAnswers: {},
  mediaRecorder: null,
  audioChunks: [],
};

const el = (id) => document.getElementById(id);

function esc(val) {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function registerSW() {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/static/sw.js').catch(() => {});
  }
}

async function loadDemos() {
  try {
    const res = await fetch('/api/demos');
    const data = await res.json();
    const wrap = el('demoButtons');
    wrap.innerHTML = '';
    for (const d of data.demos || []) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'demo-btn';
      btn.textContent = d.label;
      btn.onclick = () => applyDemoScenario(d);
      wrap.appendChild(btn);
    }
  } catch {
    // Non-critical
  }
}

async function applyDemoScenario(demo) {
  clearPhotos();
  el('textNote').value = demo.text_note;
  el('targetLang').value = demo.target_language || 'English';
  state.lat = demo.lat;
  state.lon = demo.lon;
  el('gpsStatus').textContent = `Demo GPS set: ${demo.lat.toFixed(4)}, ${demo.lon.toFixed(4)}`;

  for (let i = 0; i < demo.image_count; i++) {
    const resp = await fetch(`/api/demos/${encodeURIComponent(demo.id)}/image/${i}`);
    const blob = await resp.blob();
    addPhotoBlob(blob, `${demo.id}_${i + 1}.jpg`);
  }
  runAnalyzeStream();
}

function addPhotoBlob(blob, name) {
  if (state.photos.length >= 6) return;
  const url = URL.createObjectURL(blob);
  state.photos.push({ name, blob, url });
  renderThumbs();
}

function clearPhotos() {
  for (const p of state.photos) URL.revokeObjectURL(p.url);
  state.photos = [];
  renderThumbs();
}

function renderThumbs() {
  const strip = el('thumbStrip');
  strip.innerHTML = '';
  state.photos.forEach((p, idx) => {
    const item = document.createElement('div');
    item.className = 'thumb-item';
    item.innerHTML = `
      <img src="${p.url}" alt="${esc(p.name)}" />
      <button type="button" class="thumb-remove" title="Remove">&times;</button>
    `;
    item.querySelector('button').onclick = () => {
      URL.revokeObjectURL(p.url);
      state.photos.splice(idx, 1);
      renderThumbs();
    };
    strip.appendChild(item);
  });
}

async function toggleRecording() {
  const btn = el('recordBtn');
  const status = el('audioStatus');

  if (state.mediaRecorder && state.mediaRecorder.state === 'recording') {
    state.mediaRecorder.stop();
    btn.classList.remove('recording');
    btn.textContent = 'Hold / Tap to Speak';
    return;
  }

  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    state.audioChunks = [];
    const rec = new MediaRecorder(stream);
    state.mediaRecorder = rec;

    rec.ondataavailable = (ev) => {
      if (ev.data.size > 0) state.audioChunks.push(ev.data);
    };
    rec.onstop = () => {
      stream.getTracks().forEach((t) => t.stop());
      const mime = rec.mimeType || 'audio/webm';
      state.audioBlob = new Blob(state.audioChunks, { type: mime });
      status.classList.remove('hidden');
      status.innerHTML = `
        <div style="display:flex; justify-content:space-between; align-items:center; gap:8px;">
          <span>Voice note recorded (${Math.max(1, Math.round(state.audioBlob.size / 1024))} KB) — ready for Gemini native audio cues.</span>
          <button type="button" id="clearAudioBtn" style="padding:4px 8px; font-size:0.78rem;">Remove</button>
        </div>
      `;
      el('clearAudioBtn').onclick = () => {
        state.audioBlob = null;
        status.classList.add('hidden');
      };
    };

    rec.start();
    btn.classList.add('recording');
    btn.textContent = 'Recording... Tap to Stop';
  } catch (err) {
    status.classList.remove('hidden');
    status.textContent = `Microphone unavailable (${err.message}). You can still type or upload photos.`;
  }
}

function requestGps() {
  const gpsStatus = el('gpsStatus');
  if (!navigator.geolocation) {
    gpsStatus.textContent = 'Geolocation not supported in this browser.';
    return;
  }
  gpsStatus.textContent = 'Fetching GPS coordinates...';
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      state.lat = pos.coords.latitude;
      state.lon = pos.coords.longitude;
      gpsStatus.textContent = `GPS active: ${state.lat.toFixed(4)}, ${state.lon.toFixed(4)}`;
    },
    () => {
      gpsStatus.textContent = 'Location permission denied. Proceeding without GPS.';
    },
    { enableHighAccuracy: true, timeout: 7000 }
  );
}

async function runAnalyzeStream() {
  const statusBox = el('streamStatus');
  const analyzeBtn = el('analyzeBtn');
  statusBox.classList.remove('hidden');
  statusBox.innerHTML = 'Starting Gemini + Verification pipeline...';
  analyzeBtn.disabled = true;

  const form = new FormData();
  form.append('text_note', el('textNote').value || '');
  form.append('target_language', el('targetLang').value || 'English');
  if (state.lat !== null && state.lon !== null) {
    form.append('lat', String(state.lat));
    form.append('lon', String(state.lon));
  }
  state.photos.forEach((p) => form.append('photos', p.blob, p.name));
  if (state.audioBlob) {
    form.append('audio', state.audioBlob, 'voice_note.webm');
  }

  try {
    const resp = await fetch('/api/analyze/stream', { method: 'POST', body: form });
    if (!resp.ok || !resp.body) {
      throw new Error(`Server responded ${resp.status}`);
    }

    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const parts = buffer.split('\n\n');
      buffer = parts.pop() || '';

      for (const chunk of parts) {
        const line = chunk.trim();
        if (!line.startsWith('data:')) continue;
        const evt = JSON.parse(line.slice(5).trim());
        if (evt.type === 'step') {
          statusBox.innerHTML = `<strong>Step ${esc(evt.step)}/4:</strong> ${esc(evt.message)}`;
        } else if (evt.type === 'error') {
          statusBox.innerHTML = `<span style="color:#fca5a5;"><strong>Error:</strong> ${esc(evt.message)}</span>`;
        } else if (evt.type === 'result') {
          state.brief = evt.data;
          state.clarifyAnswers = {};
          statusBox.innerHTML = `<span style="color:#6ee7b7;">Verified brief ready!</span>`;
          renderBrief(evt.data);
        }
      }
    }
  } catch (err) {
    statusBox.innerHTML = `<span style="color:#fca5a5;"><strong>Failed:</strong> ${esc(err.message)}</span>`;
  } finally {
    analyzeBtn.disabled = false;
  }
}

async function submitClarification(qid, option) {
  if (!state.brief) return;
  state.clarifyAnswers[qid] = option;
  try {
    const resp = await fetch('/api/clarify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        session_id: state.brief.session_id,
        answers: state.clarifyAnswers,
        resolved_alert_ids: [],
      }),
    });
    if (resp.ok) {
      state.brief = await resp.json();
      renderBrief(state.brief);
    }
  } catch {
    // Keep existing view
  }
}

function speakSbar(brief) {
  if (!('speechSynthesis' in window)) {
    alert('Text-to-speech is not supported in this browser.');
    return;
  }
  window.speechSynthesis.cancel();
  const s = brief.sbar_english;
  const text = `Emergency handoff summary. Situation: ${s.situation}. Background: ${s.background}. Assessment: ${s.assessment}. Recommendation: ${s.recommendation}.`;
  const utter = new SpeechSynthesisUtterance(text);
  utter.rate = 0.95;
  window.speechSynthesis.speak(utter);
}

function openFlashcards(brief) {
  const overlay = el('flashcardOverlay');
  const allergyText = brief.allergies.length
    ? brief.allergies.map((a) => a.substance).join(', ')
    : 'NONE REPORTED (CONFIRM)';
  const medText = brief.medications.length
    ? brief.medications.map((m) => `${m.brand_or_written_name}${m.dosage_text ? ' ' + m.dosage_text : ''}`).join(' | ')
    : 'None detected';
  const critical = brief.alerts.filter((a) => a.severity === 'critical').map((a) => a.title).join(' • ');

  overlay.innerHTML = `
    <div style="display:flex; justify-content:space-between; align-items:center;">
      <span class="badge badge-critical">CAN'T-SPEAK RESPONDER FLASHCARD</span>
      <button type="button" id="closeFlashBtn">Close Flashcard</button>
    </div>
    <div class="flashcard-big">CHIEF COMPLAINT: ${esc(brief.chief_complaint)}</div>
    ${critical ? `<div class="flashcard-big" style="border-color:#f59e0b;">CRITICAL WARNING: ${esc(critical)}</div>` : ''}
    <div class="flashcard-big" style="border-color:#3b82f6; background:#091326;">ALLERGIES: ${esc(allergyText)}</div>
    <div class="flashcard-big" style="border-color:#10b981; background:#071b16;">MEDS: ${esc(medText)}</div>
  `;
  overlay.classList.remove('hidden');
  el('closeFlashBtn').onclick = () => overlay.classList.add('hidden');
}

async function wipeSession(token) {
  await fetch(`/api/handoff/${encodeURIComponent(token)}`, { method: 'DELETE' });
  state.brief = null;
  el('resultsContainer').classList.add('hidden');
  el('resultsContainer').innerHTML = '';
  el('emptyState').classList.remove('hidden');
  el('streamStatus').innerHTML = '<span style="color:#6ee7b7;">Session permanently wiped from volatile memory.</span>';
}

function renderBrief(brief) {
  el('emptyState').classList.add('hidden');
  const out = el('resultsContainer');
  out.classList.remove('hidden');

  const urgencyBadge =
    brief.urgency_level === 'critical'
      ? 'badge-critical'
      : brief.urgency_level === 'urgent'
      ? 'badge-warning'
      : 'badge-info';

  const alertsHtml = brief.alerts.length
    ? brief.alerts
        .map(
          (a) => `
      <div class="alert-card ${a.severity === 'critical' ? 'alert-critical' : 'alert-warning'}">
        <div class="alert-title">${esc(a.title)}</div>
        <div style="font-size:0.9rem;">${esc(a.detail)}</div>
        <div style="margin-top:6px;"><span class="badge badge-info">${esc(a.verification_source)}</span></div>
      </div>`
        )
        .join('')
    : `<div class="status-box" style="margin-top:0; border-color:rgba(16,185,129,0.5);">
         <span class="badge badge-verified">No Drug/Allergy Conflicts Detected</span>
       </div>`;

  const missingHtml = brief.missing_signals.length
    ? brief.missing_signals
        .map(
          (ms) => `
      <div class="missing-card">
        <div style="display:flex; justify-content:space-between; gap:8px; flex-wrap:wrap;">
          <strong>${esc(ms.question)}</strong>
          <span class="badge badge-warning">${esc(ms.protocol)}</span>
        </div>
        <div style="font-size:0.82rem; color:var(--muted); margin-top:4px;">${esc(ms.why_it_matters)}</div>
        <div class="quick-opts">
          ${ms.quick_options
            .map(
              (opt) => `
            <button type="button"
              class="quick-opt-btn ${ms.answered_value === opt ? 'selected' : ''}"
              data-qid="${esc(ms.id)}"
              data-opt="${esc(opt)}">${esc(opt)}</button>`
            )
            .join('')}
        </div>
      </div>`
        )
        .join('')
    : '';

  const medsHtml = brief.medications.length
    ? brief.medications
        .map(
          (m) => `
      <div class="med-card">
        <div>
          <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
            <strong>${esc(m.brand_or_written_name)}</strong>
            ${m.dosage_text ? `<span class="badge badge-info">${esc(m.dosage_text)}</span>` : ''}
            <span class="badge ${m.status === 'conflict' ? 'badge-critical' : m.status === 'verified' ? 'badge-verified' : 'badge-warning'}">
              ${esc(m.status)}
            </span>
          </div>
          <div style="font-size:0.84rem; color:#cbd5e1; margin-top:4px;">
            Active ingredients: <strong>${esc(m.active_ingredients.join(', ') || 'Unknown')}</strong>
            ${m.rxnorm_cui ? ` (RxCUI ${esc(m.rxnorm_cui)})` : ''}
          </div>
          <div style="font-size:0.78rem; color:var(--muted); margin-top:3px;">
            Source: ${esc(m.verification_source)} • Quote: "${esc(m.evidence_quote)}"
          </div>
        </div>
        ${
          m.proof_crop_data_url
            ? `<div style="text-align:center;">
                 <img class="proof-crop-img" src="${m.proof_crop_data_url}" alt="Proof crop" />
                 <div style="font-size:0.68rem; color:var(--muted); margin-top:2px;">Photo #${(m.photo_index ?? 0) + 1} Proof-Crop</div>
               </div>`
            : ''
        }
      </div>`
        )
        .join('')
    : '<p style="color:var(--muted); margin:0;">No medications extracted from inputs.</p>';

  const checklistHtml = brief.action_checklist
    .map(
      (c) => `
    <div class="checklist-item ${c.priority === 'do_not' ? 'do-not' : ''}">
      <div style="display:flex; justify-content:space-between; gap:8px; flex-wrap:wrap; margin-bottom:4px;">
        <strong>${esc(c.title)}</strong>
        <span class="badge ${c.status === 'verified' ? 'badge-verified' : c.status === 'blocked_until_confirmed' ? 'badge-critical' : 'badge-warning'}">
          ${esc(c.status.replace(/_/g, ' '))}
        </span>
      </div>
      <div style="font-size:0.88rem; color:#cbd5e1;">${esc(c.detail)}</div>
      <div style="font-size:0.75rem; color:var(--muted); margin-top:4px;">Verified by: ${esc(c.verification_badge)}</div>
    </div>`
    )
    .join('');

  const hospitalsHtml = brief.hospitals.length
    ? brief.hospitals
        .map(
          (h) => `
      <div class="checklist-item" style="display:flex; justify-content:space-between; align-items:center; gap:10px; flex-wrap:wrap;">
        <div>
          <strong>${esc(h.name)}</strong>
          <div style="font-size:0.83rem; color:#93c5fd;">${esc(h.capability_match)}</div>
          <div style="font-size:0.79rem; color:var(--muted);">
            ${h.distance_km != null ? `${h.distance_km} km • ~${h.estimated_drive_min} min drive` : ''}
            ${h.address ? ` • ${esc(h.address)}` : ''}
          </div>
          ${h.warning_note ? `<div style="font-size:0.78rem; color:#fcd34d; margin-top:2px;">${esc(h.warning_note)}</div>` : ''}
        </div>
        <a href="${esc(h.maps_url)}" target="_blank" rel="noopener noreferrer">
          <button type="button" class="btn-primary">Route</button>
        </a>
      </div>`
        )
        .join('')
    : '<p style="color:var(--muted); margin:0;">Enable GPS to match nearby Emergency / Stroke / Cardiac hospitals.</p>';

  const audioCueHtml =
    brief.audio_cues && brief.audio_cues.breathing_or_distress_cue
      ? `<div class="status-box" style="margin-top:8px; border-color:rgba(245,158,11,0.45);">
           <strong>Audio Context Cue (${esc(brief.audio_cues.detected_language)}):</strong>
           ${esc(brief.audio_cues.breathing_or_distress_cue)}
         </div>`
      : '';

  out.innerHTML = `
    <div class="card">
      <div style="display:flex; justify-content:space-between; align-items:flex-start; flex-wrap:wrap; gap:10px;">
        <div>
          <span class="badge ${urgencyBadge}">Urgency: ${esc(brief.urgency_level)} • Protocol: ${esc(brief.suspected_protocol)}</span>
          <h2 style="margin-top:8px;">${esc(brief.chief_complaint)}</h2>
          <div style="font-size:0.86rem; color:var(--muted);">
            ${brief.patient_age_or_profile ? `Patient: ${esc(brief.patient_age_or_profile)} • ` : ''}
            Onset / LKW: <strong>${esc(brief.symptom_onset_time || 'MISSING — answer below')}</strong>
          </div>
        </div>
        <div style="display:flex; gap:8px; flex-wrap:wrap;">
          <button type="button" id="speakBtn">Speak SBAR</button>
          <button type="button" id="flashBtn" class="btn-danger">Flashcard Mode</button>
        </div>
      </div>
      ${audioCueHtml}
    </div>

    <div class="card">
      <h2>2. Safety Verification & Contradictions</h2>
      ${alertsHtml}
    </div>

    ${
      missingHtml
        ? `<div class="card">
             <h2>3. Missing-Signal Blind-Spot Check (Tap to Complete)</h2>
             ${missingHtml}
           </div>`
        : ''
    }

    <div class="card">
      <h2>Verified Action Checklist</h2>
      ${checklistHtml}
    </div>

    <div class="card">
      <h2>Medications & Proof-Crop Evidence</h2>
      ${medsHtml}
      ${
        brief.allergies.length
          ? `<div style="margin-top:10px; font-size:0.88rem;">
               <strong>Allergies:</strong> ${brief.allergies.map((a) => `<span class="badge badge-critical">${esc(a.substance)}</span>`).join(' ')}
             </div>`
          : ''
      }
    </div>

    <div class="card">
      <h2>Paramedic / ER Handoff (Bilingual SBAR)</h2>
      <div class="sbar-grid">
        <div class="sbar-box">
          <h3>Responder View (English)</h3>
          <p><strong>S:</strong> ${esc(brief.sbar_english.situation)}</p>
          <p><strong>B:</strong> ${esc(brief.sbar_english.background)}</p>
          <p><strong>A:</strong> ${esc(brief.sbar_english.assessment)}</p>
          <p style="margin-bottom:0;"><strong>R:</strong> ${esc(brief.sbar_english.recommendation)}</p>
        </div>
        <div class="sbar-box">
          <h3>Caregiver View (${esc(brief.caregiver_language_name)})</h3>
          <p><strong>S:</strong> ${esc(brief.sbar_caregiver_language.situation)}</p>
          <p><strong>B:</strong> ${esc(brief.sbar_caregiver_language.background)}</p>
          <p><strong>A:</strong> ${esc(brief.sbar_caregiver_language.assessment)}</p>
          <p style="margin-bottom:0;"><strong>R:</strong> ${esc(brief.sbar_caregiver_language.recommendation)}</p>
        </div>
      </div>
    </div>

    <div class="card">
      <h2>Capability-Matched Hospitals & Weather Context</h2>
      ${
        brief.weather
          ? `<div class="status-box" style="margin-top:0; margin-bottom:10px;">
               <strong>Live Weather:</strong> ${esc(brief.weather.summary)} (${esc(brief.weather.source)})
             </div>`
          : ''
      }
      ${hospitalsHtml}
    </div>

    <div class="card">
      <h2>Zero-Trace Ephemeral QR Handoff</h2>
      <div class="qr-panel">
        <img src="/api/handoff/${encodeURIComponent(brief.handoff_token)}/qr" alt="Paramedic QR Code" />
        <div style="flex:1; min-width:220px;">
          <div style="font-weight:700; margin-bottom:4px;">Scan with any Paramedic / ER phone</div>
          <div style="font-size:0.84rem; color:var(--muted); margin-bottom:10px;">
            No login required. Auto-wipes from memory at <code>${esc(brief.expires_at_iso)}</code>.
          </div>
          <div style="display:flex; gap:8px; flex-wrap:wrap;">
            <a href="${esc(brief.handoff_url)}" target="_blank" rel="noopener noreferrer">
              <button type="button" class="btn-primary">Open Handoff Link</button>
            </a>
            <button type="button" id="wipeBtn" class="btn-danger">Wipe Session Now</button>
          </div>
        </div>
      </div>
    </div>
  `;

  el('speakBtn').onclick = () => speakSbar(brief);
  el('flashBtn').onclick = () => openFlashcards(brief);
  el('wipeBtn').onclick = () => wipeSession(brief.handoff_token);

  out.querySelectorAll('.quick-opt-btn').forEach((btn) => {
    btn.onclick = () => submitClarification(btn.dataset.qid, btn.dataset.opt);
  });
}

async function checkHandoffRoute() {
  const match = window.location.pathname.match(/^\/h\/([^/]+)$/);
  if (!match) return;
  const token = decodeURIComponent(match[1]);
  el('intakePanel').classList.add('hidden');
  el('mainLayout').style.gridTemplateColumns = '1fr';
  el('handoffBanner').classList.remove('hidden');
  el('backHomeBtn').onclick = () => (window.location.href = '/');

  try {
    const res = await fetch(`/api/handoff/${encodeURIComponent(token)}`);
    if (!res.ok) throw new Error('This ephemeral handoff card has expired or been wiped.');
    const brief = await res.json();
    state.brief = brief;
    renderBrief(brief);
  } catch (err) {
    el('emptyState').innerHTML = `<h2>Handoff Unavailable</h2><p style="color:var(--muted);">${esc(err.message)}</p>`;
  }
}

document.addEventListener('DOMContentLoaded', () => {
  registerSW();
  loadDemos();
  checkHandoffRoute();

  el('contrastBtn').onclick = () => document.body.classList.toggle('high-contrast');
  el('recordBtn').onclick = toggleRecording;
  el('gpsBtn').onclick = requestGps;
  el('analyzeBtn').onclick = runAnalyzeStream;
  el('photoInput').onchange = (ev) => {
    for (const file of ev.target.files || []) {
      addPhotoBlob(file, file.name);
    }
    ev.target.value = '';
  };
});
