const state = {
  photos: [], // { name, blob, url }
  audioBlob: null,
  lat: null,
  lon: null,
  brief: null,
  clarifyAnswers: {},
  mediaRecorder: null,
  audioChunks: [],
  waveRaf: null,
  audioCtx: null,
  ttlTimer: null,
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

function startLiveClock() {
  const clockEl = el('liveClock');
  const tick = () => {
    const now = new Date();
    clockEl.textContent = `Dispatch Time: ${now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}`;
  };
  tick();
  setInterval(tick, 1000);
}

function bind3DTilt(nodes) {
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  nodes.forEach((card) => {
    if (!card || card.dataset.tiltBound) return;
    card.dataset.tiltBound = '1';
    card.addEventListener('mousemove', (e) => {
      const r = card.getBoundingClientRect();
      const x = (e.clientX - r.left) / r.width - 0.5;
      const y = (e.clientY - r.top) / r.height - 0.5;
      card.style.transform = `rotateX(${(-y * 4.5).toFixed(2)}deg) rotateY(${(x * 4.5).toFixed(2)}deg)`;
    });
    card.addEventListener('mouseleave', () => {
      card.style.transform = 'rotateX(0deg) rotateY(0deg)';
    });
  });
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
  el('gpsStatus').textContent = `Demo GPS pinned: ${demo.lat.toFixed(4)}, ${demo.lon.toFixed(4)}`;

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

function stopWaveform() {
  if (state.waveRaf) cancelAnimationFrame(state.waveRaf);
  state.waveRaf = null;
  if (state.audioCtx) {
    state.audioCtx.close().catch(() => {});
    state.audioCtx = null;
  }
  el('waveBox').classList.add('hidden');
}

function startWaveform(stream) {
  const waveBox = el('waveBox');
  const canvas = el('audioWave');
  const ctx = canvas.getContext('2d');
  waveBox.classList.remove('hidden');

  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtx) return;
  const audioCtx = new AudioCtx();
  state.audioCtx = audioCtx;
  const source = audioCtx.createMediaStreamSource(stream);
  const analyser = audioCtx.createAnalyser();
  analyser.fftSize = 64;
  source.connect(analyser);

  const data = new Uint8Array(analyser.frequencyBinCount);
  const draw = () => {
    state.waveRaf = requestAnimationFrame(draw);
    analyser.getByteFrequencyData(data);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    const bars = 28;
    const barW = canvas.width / bars;
    for (let i = 0; i < bars; i++) {
      const v = data[i % data.length] / 255;
      const h = Math.max(4, v * (canvas.height - 6));
      ctx.fillStyle = v > 0.55 ? '#dc2626' : '#0284c7';
      ctx.beginPath();
      ctx.roundRect(i * barW + 2, (canvas.height - h) / 2, barW - 4, h, 3);
      ctx.fill();
    }
  };
  draw();
}

async function toggleRecording() {
  const btn = el('recordBtn');
  const status = el('audioStatus');

  if (state.mediaRecorder && state.mediaRecorder.state === 'recording') {
    state.mediaRecorder.stop();
    btn.classList.remove('recording');
    btn.textContent = 'Tap to Speak';
    stopWaveform();
    return;
  }

  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    state.audioChunks = [];
    const rec = new MediaRecorder(stream);
    state.mediaRecorder = rec;
    startWaveform(stream);

    rec.ondataavailable = (ev) => {
      if (ev.data.size > 0) state.audioChunks.push(ev.data);
    };
    rec.onstop = () => {
      stream.getTracks().forEach((t) => t.stop());
      stopWaveform();
      const mime = rec.mimeType || 'audio/webm';
      state.audioBlob = new Blob(state.audioChunks, { type: mime });
      status.classList.remove('hidden');
      status.innerHTML = `
        <div style="display:flex; justify-content:space-between; align-items:center; gap:8px;">
          <span>Voice note captured (${Math.max(1, Math.round(state.audioBlob.size / 1024))} KB) — ready for Gemini audio cues.</span>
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
    stopWaveform();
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
  gpsStatus.textContent = 'Pinning GPS coordinates...';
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

function renderStepper(activeStep, errorMsg = null) {
  const labels = [
    'Live weather & hazard context',
    'Gemini multimodal extraction & proof-crops',
    'NLM RxNav / OpenFDA drug & conflict check',
    'Protocol blind-spots & zero-trace QR card',
  ];
  const box = el('pipelineStepper');
  box.classList.remove('hidden');
  box.innerHTML =
    labels
      .map((lbl, idx) => {
        const n = idx + 1;
        const cls = activeStep > n ? 'done' : activeStep === n ? 'active' : '';
        const icon = activeStep > n ? '✓' : n;
        return `<div class="step-row ${cls}"><span class="step-dot">${icon}</span><span>${esc(lbl)}</span></div>`;
      })
      .join('') +
    (errorMsg ? `<div style="color:var(--red); font-weight:700; font-size:0.84rem;">Error: ${esc(errorMsg)}</div>` : '');
}

async function runAnalyzeStream() {
  const analyzeBtn = el('analyzeBtn');
  renderStepper(1);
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
          renderStepper(Number(evt.step) || 1);
        } else if (evt.type === 'error') {
          renderStepper(0, evt.message);
        } else if (evt.type === 'result') {
          renderStepper(5);
          state.brief = evt.data;
          state.clarifyAnswers = {};
          renderBrief(evt.data);
        }
      }
    }
  } catch (err) {
    renderStepper(0, err.message);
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
    <div class="flashcard-big" style="border-color:#38bdf8; background:#09182e;">ALLERGIES: ${esc(allergyText)}</div>
    <div class="flashcard-big" style="border-color:#10b981; background:#07241a;">MEDS: ${esc(medText)}</div>
  `;
  overlay.classList.remove('hidden');
  el('closeFlashBtn').onclick = () => overlay.classList.add('hidden');
}

function openCropModal(med) {
  const modal = el('cropModal');
  modal.innerHTML = `
    <div class="modal-card">
      <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:10px;">
        <strong>Proof-Crop Verification: ${esc(med.brand_or_written_name)}</strong>
        <button type="button" id="closeCropBtn">Close</button>
      </div>
      <img src="${med.proof_crop_data_url}" alt="Zoomed bottle proof crop" />
      <div style="margin-top:10px; font-size:0.86rem; color:var(--muted);">
        <div><strong>Active Ingredients:</strong> ${esc(med.active_ingredients.join(', '))}</div>
        <div><strong>RxNorm CUI:</strong> ${esc(med.rxnorm_cui || 'Matched via formulary')} • <strong>Source:</strong> ${esc(med.verification_source)}</div>
        <div><strong>Verbatim Label Quote:</strong> "${esc(med.evidence_quote)}"</div>
      </div>
    </div>
  `;
  modal.classList.remove('hidden');
  el('closeCropBtn').onclick = () => modal.classList.add('hidden');
  modal.onclick = (e) => {
    if (e.target === modal) modal.classList.add('hidden');
  };
}

function startTtlCountdown(expiresIso) {
  if (state.ttlTimer) clearInterval(state.ttlTimer);
  const target = new Date(expiresIso).getTime();
  const update = () => {
    const ttlEl = document.getElementById('ttlCountdown');
    if (!ttlEl) return;
    const diff = Math.max(0, Math.floor((target - Date.now()) / 1000));
    const m = String(Math.floor(diff / 60)).padStart(2, '0');
    const s = String(diff % 60).padStart(2, '0');
    ttlEl.textContent = diff > 0 ? `Auto-wipe in ${m}:${s}` : 'Session expired';
  };
  update();
  state.ttlTimer = setInterval(update, 1000);
}

async function wipeSession(token) {
  if (state.ttlTimer) clearInterval(state.ttlTimer);
  await fetch(`/api/handoff/${encodeURIComponent(token)}`, { method: 'DELETE' });
  state.brief = null;
  el('resultsContainer').classList.add('hidden');
  el('resultsContainer').innerHTML = '';
  el('emptyState').classList.remove('hidden');
  el('printBtn').classList.add('hidden');
  renderStepper(0, 'Session permanently wiped from volatile memory.');
}

function renderBrief(brief) {
  el('emptyState').classList.add('hidden');
  el('printBtn').classList.remove('hidden');
  const out = el('resultsContainer');
  out.classList.remove('hidden');

  const totalSignals = Math.max(1, brief.missing_signals.length + 2);
  const answeredSignals =
    2 + brief.missing_signals.filter((ms) => Boolean(ms.answered_value)).length;
  const pct = Math.min(100, Math.round((answeredSignals / totalSignals) * 100));
  const r = 27;
  const circ = 2 * Math.PI * r;
  const offset = circ - (pct / 100) * circ;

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
    : `<div class="status-box" style="margin-top:0; border-color:#a7f3d0; background:var(--green-soft);">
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
          (m, idx) => `
      <div class="med-card">
        <div>
          <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
            <strong>${esc(m.brand_or_written_name)}</strong>
            ${m.dosage_text ? `<span class="badge badge-info">${esc(m.dosage_text)}</span>` : ''}
            <span class="badge ${m.status === 'conflict' ? 'badge-critical' : m.status === 'verified' ? 'badge-verified' : 'badge-warning'}">
              ${esc(m.status)}
            </span>
          </div>
          <div style="font-size:0.85rem; margin-top:4px;">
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
                 <img class="proof-crop-img" data-med-idx="${idx}" src="${m.proof_crop_data_url}" alt="Proof crop" title="Click to magnify label" />
                 <div style="font-size:0.7rem; color:var(--muted); margin-top:3px;">Click to zoom Proof-Crop</div>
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
      <div style="font-size:0.88rem; color:var(--muted);">${esc(c.detail)}</div>
      <div style="font-size:0.75rem; color:var(--navy); font-weight:600; margin-top:4px;">Verified by: ${esc(c.verification_badge)}</div>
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
          <div style="font-size:0.83rem; color:var(--blue); font-weight:700;">${esc(h.capability_match)}</div>
          <div style="font-size:0.79rem; color:var(--muted);">
            ${h.distance_km != null ? `${h.distance_km} km • ~${h.estimated_drive_min} min drive` : ''}
            ${h.address ? ` • ${esc(h.address)}` : ''}
          </div>
          ${h.warning_note ? `<div style="font-size:0.78rem; color:var(--amber); font-weight:600; margin-top:2px;">${esc(h.warning_note)}</div>` : ''}
        </div>
        <a href="${esc(h.maps_url)}" target="_blank" rel="noopener noreferrer" class="no-print">
          <button type="button" class="btn-primary">Route</button>
        </a>
      </div>`
        )
        .join('')
    : '<p style="color:var(--muted); margin:0;">Pin GPS to match nearby Emergency / Stroke / Cardiac hospitals.</p>';

  const audioCueHtml =
    brief.audio_cues && brief.audio_cues.breathing_or_distress_cue
      ? `<div class="status-box" style="margin-top:10px; border-color:#fcd34d; background:var(--amber-soft);">
           <strong>Audio Context Cue (${esc(brief.audio_cues.detected_language)}):</strong>
           ${esc(brief.audio_cues.breathing_or_distress_cue)}
         </div>`
      : '';

  out.innerHTML = `
    <div class="acuity-banner ${esc(brief.urgency_level)} card-bounce">
      <div style="flex:1; min-width:240px;">
        <span class="badge ${urgencyBadge}">Acuity: ${esc(brief.urgency_level)} • Protocol: ${esc(brief.suspected_protocol)}</span>
        <h2 style="margin:8px 0 4px; font-size:1.2rem; color:var(--navy);">${esc(brief.chief_complaint)}</h2>
        <div style="font-size:0.86rem; color:var(--muted);">
          ${brief.patient_age_or_profile ? `Patient: <strong>${esc(brief.patient_age_or_profile)}</strong> • ` : ''}
          Onset / LKW: <strong>${esc(brief.symptom_onset_time || 'MISSING — tap question below')}</strong>
        </div>
        ${audioCueHtml}
      </div>

      <div class="ring-wrap">
        <div style="position:relative; width:68px; height:68px;">
          <svg class="ring-svg" viewBox="0 0 68 68">
            <circle class="ring-bg" cx="34" cy="34" r="${r}" />
            <circle class="ring-fg" cx="34" cy="34" r="${r}" stroke-dasharray="${circ}" stroke-dashoffset="${offset}" />
          </svg>
          <div style="position:absolute; inset:0; display:grid; place-items:center; font-size:0.84rem; font-weight:800; color:var(--navy);">
            ${pct}%
          </div>
        </div>
        <div class="no-print" style="display:flex; flex-direction:column; gap:6px;">
          <button type="button" id="speakBtn">Speak SBAR</button>
          <button type="button" id="flashBtn" class="btn-danger">Flashcard Mode</button>
        </div>
      </div>
    </div>

    <div class="card card-bounce" style="animation-delay:0.06s;">
      <h2>2. Safety Verification &amp; Contradictions</h2>
      ${alertsHtml}
    </div>

    ${
      missingHtml
        ? `<div class="card card-bounce no-print" style="animation-delay:0.1s;">
             <h2>3. Missing-Signal Blind-Spot Check (Tap to Complete)</h2>
             ${missingHtml}
           </div>`
        : ''
    }

    <div class="card card-bounce" style="animation-delay:0.14s;">
      <h2>Verified Action Checklist</h2>
      ${checklistHtml}
    </div>

    <div class="card card-bounce" style="animation-delay:0.18s;">
      <h2>Medications &amp; Proof-Crop Evidence</h2>
      ${medsHtml}
      ${
        brief.allergies.length
          ? `<div style="margin-top:10px; font-size:0.88rem;">
               <strong>Allergies:</strong> ${brief.allergies.map((a) => `<span class="badge badge-critical">${esc(a.substance)}</span>`).join(' ')}
             </div>`
          : ''
      }
    </div>

    <div class="card card-bounce" style="animation-delay:0.22s;">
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

    <div class="card card-bounce" style="animation-delay:0.26s;">
      <h2>Capability-Matched Hospitals &amp; Weather Context</h2>
      ${
        brief.weather
          ? `<div class="status-box" style="margin-top:0; margin-bottom:10px;">
               <strong>Live Weather:</strong> ${esc(brief.weather.summary)} (${esc(brief.weather.source)})
             </div>`
          : ''
      }
      ${hospitalsHtml}
    </div>

    <div class="card card-bounce" style="animation-delay:0.3s;">
      <h2>
        Zero-Trace Ephemeral QR Handoff
        <span id="ttlCountdown" class="badge badge-info">Auto-wipe active</span>
      </h2>
      <div class="qr-panel">
        <img src="/api/handoff/${encodeURIComponent(brief.handoff_token)}/qr" alt="Paramedic QR Code" />
        <div style="flex:1; min-width:220px;">
          <div style="font-weight:800; margin-bottom:4px;">Scan with any Paramedic / ER phone</div>
          <div style="font-size:0.84rem; color:var(--muted); margin-bottom:10px;">
            Zero-login responder sheet. Expires automatically at <code>${esc(brief.expires_at_iso)}</code>.
          </div>
          <div class="no-print" style="display:flex; gap:8px; flex-wrap:wrap;">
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
  startTtlCountdown(brief.expires_at_iso);

  out.querySelectorAll('.quick-opt-btn').forEach((btn) => {
    btn.onclick = () => submitClarification(btn.dataset.qid, btn.dataset.opt);
  });
  out.querySelectorAll('.proof-crop-img').forEach((img) => {
    img.onclick = () => {
      const med = brief.medications[Number(img.dataset.medIdx)];
      if (med) openCropModal(med);
    };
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
  startLiveClock();
  loadDemos();
  checkHandoffRoute();
  bind3DTilt([el('intakePanel'), el('emptyState')]);

  el('contrastBtn').onclick = () => document.body.classList.toggle('high-contrast');
  el('printBtn').onclick = () => window.print();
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
