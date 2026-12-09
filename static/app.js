const state = {
  photos: [], // { name, blob, url }
  audioBlob: null,
  audioUrl: null,
  lat: null,
  lon: null,
  brief: null,
  clarifyAnswers: {},
  resolvedAlertIds: [],
  activeTab: 'all',
  mediaRecorder: null,
  audioChunks: [],
  waveRaf: null,
  audioCtx: null,
  ttlTimer: null,
  leafletMap: null,
};

const LANG_CODES = {
  English: 'en-US',
  Hindi: 'hi-IN',
  Spanish: 'es-ES',
  French: 'fr-FR',
  Arabic: 'ar-SA',
  Bengali: 'bn-IN',
  Tamil: 'ta-IN',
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
    clockEl.textContent = now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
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
      card.style.transform = `rotateX(${(-y * 3.5).toFixed(2)}deg) rotateY(${(x * 3.5).toFixed(2)}deg)`;
    });
    card.addEventListener('mouseleave', () => {
      card.style.transform = 'rotateX(0deg) rotateY(0deg)';
    });
  });
}

function bindDropzone() {
  const dz = el('photoDropzone');
  if (!dz) return;
  ['dragenter', 'dragover'].forEach((evt) => {
    dz.addEventListener(evt, (e) => {
      e.preventDefault();
      dz.classList.add('drag-over');
    });
  });
  ['dragleave', 'drop'].forEach((evt) => {
    dz.addEventListener(evt, (e) => {
      e.preventDefault();
      dz.classList.remove('drag-over');
    });
  });
  dz.addEventListener('drop', (e) => {
    const files = e.dataTransfer?.files || [];
    for (const f of files) {
      if (f.type.startsWith('image/')) addPhotoBlob(f, f.name);
    }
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
    const bars = 30;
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

function setRecordLabel(recording) {
  const btn = el('recordBtn');
  const lbl = btn.querySelector('.tile-label');
  const sub = btn.querySelector('.tile-sub');
  if (recording) {
    btn.classList.add('recording');
    if (lbl) lbl.textContent = 'Recording... Tap to Stop';
    if (sub) sub.textContent = 'Capturing Audio + Cues';
  } else {
    btn.classList.remove('recording');
    if (lbl) lbl.textContent = 'Tap to Speak';
    if (sub) sub.textContent = 'Voice + Distress Cues';
  }
}

async function toggleRecording() {
  const status = el('audioStatus');

  if (state.mediaRecorder && state.mediaRecorder.state === 'recording') {
    state.mediaRecorder.stop();
    setRecordLabel(false);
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
      if (state.audioUrl) URL.revokeObjectURL(state.audioUrl);
      const mime = rec.mimeType || 'audio/webm';
      state.audioBlob = new Blob(state.audioChunks, { type: mime });
      state.audioUrl = URL.createObjectURL(state.audioBlob);

      status.classList.remove('hidden');
      status.innerHTML = `
        <div style="display:flex; justify-content:space-between; align-items:center; gap:8px;">
          <span>Voice note captured (${Math.max(1, Math.round(state.audioBlob.size / 1024))} KB) — ready for Gemini audio cues.</span>
          <button type="button" id="clearAudioBtn" style="padding:4px 9px; font-size:0.78rem;">Remove</button>
        </div>
        <audio class="audio-player" controls src="${state.audioUrl}"></audio>
      `;
      el('clearAudioBtn').onclick = () => {
        if (state.audioUrl) URL.revokeObjectURL(state.audioUrl);
        state.audioBlob = null;
        state.audioUrl = null;
        status.classList.add('hidden');
      };
    };

    rec.start();
    setRecordLabel(true);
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
    (errorMsg ? `<div style="color:var(--red); font-weight:700; font-size:0.84rem;">${esc(errorMsg)}</div>` : '');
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
          renderStepper(0, `Error: ${evt.message}`);
        } else if (evt.type === 'result') {
          renderStepper(5);
          state.brief = evt.data;
          state.clarifyAnswers = {};
          state.resolvedAlertIds = [];
          state.activeTab = 'all';
          renderBrief(evt.data);
        }
      }
    }
  } catch (err) {
    renderStepper(0, `Failed: ${err.message}`);
  } finally {
    analyzeBtn.disabled = false;
  }
}

async function syncClarify() {
  if (!state.brief) return;
  try {
    const resp = await fetch('/api/clarify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        session_id: state.brief.session_id,
        answers: state.clarifyAnswers,
        resolved_alert_ids: state.resolvedAlertIds,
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

function submitClarification(qid, option) {
  state.clarifyAnswers[qid] = option;
  syncClarify();
}

function resolveAlert(alertId) {
  if (!state.resolvedAlertIds.includes(alertId)) {
    state.resolvedAlertIds.push(alertId);
  }
  syncClarify();
}

function speakSbarText(sbar, langName = 'English') {
  if (!('speechSynthesis' in window)) {
    alert('Text-to-speech is not supported in this browser.');
    return;
  }
  window.speechSynthesis.cancel();
  const text = `Situation: ${sbar.situation}. Background: ${sbar.background}. Assessment: ${sbar.assessment}. Recommendation: ${sbar.recommendation}.`;
  const utter = new SpeechSynthesisUtterance(text);
  utter.lang = LANG_CODES[langName] || 'en-US';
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
  const sourcePhoto =
    med.photo_index !== null && med.photo_index !== undefined
      ? state.photos[med.photo_index]
      : null;
  const b = med.bounding_box;

  const fullPhotoStage =
    sourcePhoto && b
      ? `<div>
           <div class="label-sm">Original Photo #${med.photo_index + 1} with Gemini Spatial Bounding Box</div>
           <div class="bbox-stage">
             <img src="${sourcePhoto.url}" alt="Original photo with bounding box" />
             <svg class="bbox-svg" viewBox="0 0 1000 1000" preserveAspectRatio="none">
               <rect class="bbox-rect"
                 x="${b.xmin}" y="${b.ymin}"
                 width="${Math.max(20, b.xmax - b.xmin)}"
                 height="${Math.max(20, b.ymax - b.ymin)}"
                 rx="12" />
             </svg>
           </div>
         </div>`
      : '';

  modal.innerHTML = `
    <div class="modal-card">
      <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:12px;">
        <strong>Visual Grounding &amp; Proof-Crop: ${esc(med.brand_or_written_name)}</strong>
        <button type="button" id="closeCropBtn">Close</button>
      </div>
      <div style="display:grid; grid-template-columns:${fullPhotoStage ? '1.35fr 1fr' : '1fr'}; gap:12px; align-items:start;">
        ${fullPhotoStage}
        <div>
          <div class="label-sm">Extracted Label Crop</div>
          <img src="${med.proof_crop_data_url}" alt="Zoomed bottle proof crop" />
        </div>
      </div>
      <div style="margin-top:12px; font-size:0.86rem; color:var(--muted); display:flex; flex-direction:column; gap:4px;">
        <div><strong>Active Ingredients:</strong> ${esc(med.active_ingredients.join(', '))}</div>
        <div><strong>RxNorm CUI:</strong> <span class="mono">${esc(med.rxnorm_cui || 'Formulary Match')}</span> • <strong>Source:</strong> ${esc(med.verification_source)}</div>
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
  el('mobileBar').classList.add('hidden');
  renderStepper(0, 'Session permanently wiped from volatile RAM.');
}

function renderSbarLines(sbar) {
  const rows = [
    ['S', 'Situation', sbar.situation],
    ['B', 'Background', sbar.background],
    ['A', 'Assessment', sbar.assessment],
    ['R', 'Recommendation', sbar.recommendation],
  ];
  return rows
    .map(
      ([k, title, val]) => `
    <div class="sbar-line">
      <span class="sbar-key" title="${title}">${k}</span>
      <div>${esc(val)}</div>
    </div>`
    )
    .join('');
}

function renderHospitalMap(brief) {
  const mapEl = document.getElementById('hospitalMap');
  if (!mapEl) return;
  if (typeof window.L === 'undefined') {
    mapEl.classList.add('hidden');
    return;
  }

  const pts = (brief.hospitals || []).filter((h) => h.lat != null && h.lon != null);
  const centerLat = (brief.weather && brief.weather.lat) ?? state.lat ?? (pts[0] && pts[0].lat);
  const centerLon = (brief.weather && brief.weather.lon) ?? state.lon ?? (pts[0] && pts[0].lon);

  if (centerLat == null || centerLon == null) {
    mapEl.classList.add('hidden');
    return;
  }

  if (state.leafletMap) {
    state.leafletMap.remove();
    state.leafletMap = null;
  }

  const map = window.L.map(mapEl, { scrollWheelZoom: false }).setView([centerLat, centerLon], 13);
  state.leafletMap = map;
  window.L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 18,
    attribution: '&copy; OpenStreetMap',
  }).addTo(map);

  const bounds = [];
  if (state.lat != null && state.lon != null) {
    window.L.circleMarker([state.lat, state.lon], {
      radius: 8,
      color: '#dc2626',
      fillColor: '#ef4444',
      fillOpacity: 0.9,
    })
      .addTo(map)
      .bindPopup('<strong>Patient GPS Location</strong>');
    bounds.push([state.lat, state.lon]);
  }

  pts.forEach((h) => {
    window.L.marker([h.lat, h.lon])
      .addTo(map)
      .bindPopup(`<strong>${esc(h.name)}</strong><br/>${esc(h.capability_match)}`);
    bounds.push([h.lat, h.lon]);
  });

  if (bounds.length >= 2) {
    map.fitBounds(bounds, { padding: [24, 24] });
  }
}

function applyResultTab(tabKey) {
  state.activeTab = tabKey;
  document.querySelectorAll('.tab-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.tab === tabKey);
  });
  document.querySelectorAll('[data-section]').forEach((sec) => {
    const allowed = tabKey === 'all' || sec.dataset.section === tabKey;
    sec.classList.toggle('hidden', !allowed);
  });
  if ((tabKey === 'all' || tabKey === 'hospitals') && state.leafletMap) {
    setTimeout(() => state.leafletMap.invalidateSize(), 80);
  }
}

function renderMobileBar(brief) {
  const bar = el('mobileBar');
  bar.classList.remove('hidden');
  bar.innerHTML = `
    <a href="tel:911" style="text-decoration:none;"><button type="button" class="btn-danger" style="width:100%;">Call 911</button></a>
    <button type="button" id="mobFlashBtn">Flashcard</button>
    <button type="button" id="mobQrBtn" class="btn-primary">QR Handoff</button>
  `;
  el('mobFlashBtn').onclick = () => openFlashcards(brief);
  el('mobQrBtn').onclick = () => {
    applyResultTab('handoff');
    const qrSec = document.getElementById('qrSection');
    if (qrSec) qrSec.scrollIntoView({ behavior: 'smooth' });
  };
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
  const ringColor = pct >= 100 ? '#059669' : pct >= 60 ? '#0284c7' : '#d97706';
  const r = 29;
  const circ = 2 * Math.PI * r;
  const offset = circ - (pct / 100) * circ;
  const summary = brief.verification_summary || {};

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
        <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px; margin-top:8px;">
          <span class="badge badge-info">${esc(a.verification_source)}</span>
          ${
            a.blocks_action
              ? `<button type="button" class="resolve-btn no-print" data-alert-id="${esc(a.id)}">Confirm Checked &amp; Clear</button>`
              : ''
          }
        </div>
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
    : '<div class="status-box" style="margin-top:0; background:var(--green-soft); border-color:#a7f3d0;"><span class="badge badge-verified">All Protocol Questions Complete</span></div>';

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
            ${m.rxnorm_cui ? ` <span class="mono">(RxCUI ${esc(m.rxnorm_cui)})</span>` : ''}
          </div>
          <div style="font-size:0.78rem; color:var(--muted); margin-top:3px;">
            Source: ${esc(m.verification_source)} • Quote: "${esc(m.evidence_quote)}"
          </div>
        </div>
        ${
          m.proof_crop_data_url
            ? `<div style="text-align:center;">
                 <img class="proof-crop-img" data-med-idx="${idx}" src="${m.proof_crop_data_url}" alt="Proof crop" title="Click to inspect full photo + bounding box" />
                 <div style="font-size:0.7rem; color:var(--blue); font-weight:700; margin-top:3px;">Inspect BBox + Crop</div>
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
      <div style="font-size:0.75rem; color:var(--navy); font-weight:700; margin-top:4px;">Verified by: ${esc(c.verification_badge)}</div>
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
      <div style="flex:1; min-width:250px;">
        <span class="badge ${urgencyBadge}">Acuity: ${esc(brief.urgency_level)} • Protocol: ${esc(brief.suspected_protocol)}</span>
        <h2 style="margin:8px 0 4px; font-size:1.24rem; color:var(--navy);">${esc(brief.chief_complaint)}</h2>
        <div style="font-size:0.86rem; color:var(--muted);">
          ${brief.patient_age_or_profile ? `Patient: <strong>${esc(brief.patient_age_or_profile)}</strong> • ` : ''}
          Onset / LKW: <strong>${esc(brief.symptom_onset_time || 'MISSING — answer below')}</strong>
        </div>
        <div class="kpi-row">
          <span class="kpi-chip">Meds Verified: ${esc(summary.meds_verified ?? 0)}/${esc(summary.meds_total ?? 0)}</span>
          <span class="kpi-chip">Critical Conflicts: ${esc(summary.critical_conflicts ?? 0)}</span>
          <span class="kpi-chip">Missing Signals: ${esc(summary.missing_signals ?? 0)}</span>
        </div>
        ${audioCueHtml}
      </div>

      <div class="ring-wrap">
        <div style="position:relative; width:72px; height:72px;">
          <svg class="ring-svg" viewBox="0 0 72 72">
            <circle class="ring-bg" cx="36" cy="36" r="${r}" />
            <circle class="ring-fg" cx="36" cy="36" r="${r}" style="stroke:${ringColor};" stroke-dasharray="${circ}" stroke-dashoffset="${offset}" />
          </svg>
          <div style="position:absolute; inset:0; display:grid; place-items:center; font-size:0.86rem; font-weight:800; color:var(--navy);">
            ${pct}%
          </div>
        </div>
        <div class="no-print" style="display:flex; flex-direction:column; gap:7px;">
          <button type="button" id="speakBtn">Speak SBAR</button>
          <button type="button" id="flashBtn" class="btn-danger">Flashcard Mode</button>
        </div>
      </div>
    </div>

    <div class="result-tabs no-print" role="tablist">
      <button type="button" class="tab-btn active" data-tab="all">All Panels</button>
      <button type="button" class="tab-btn" data-tab="safety">Safety &amp; Checklist</button>
      <button type="button" class="tab-btn" data-tab="meds">Meds &amp; Proof</button>
      <button type="button" class="tab-btn" data-tab="handoff">SBAR &amp; QR</button>
      <button type="button" class="tab-btn" data-tab="hospitals">Hospitals &amp; Map</button>
    </div>

    <div class="results-bento two-col" data-section="safety">
      <div class="card card-bounce" style="animation-delay:0.05s;">
        <div class="section-head"><div><span class="step-kicker">Step 02 • Safety Gate</span><h2>Safety Verification &amp; Contradictions</h2></div></div>
        ${alertsHtml}
      </div>

      <div class="card card-bounce no-print" style="animation-delay:0.09s;">
        <div class="section-head"><div><span class="step-kicker">Step 03 • Protocol Completeness</span><h2>Missing-Signal Blind-Spot Check</h2></div></div>
        ${missingHtml}
      </div>
    </div>

    <div class="card card-bounce" data-section="safety" style="animation-delay:0.13s;">
      <div class="section-head"><div><span class="step-kicker">Step 04 • Verified Plan</span><h2>Action Checklist</h2></div></div>
      ${checklistHtml}
    </div>

    <div class="card card-bounce" data-section="meds" style="animation-delay:0.17s;">
      <div class="section-head"><div><span class="step-kicker">Evidence-Pinned Labels</span><h2>Medications &amp; Proof-Crop Verification</h2></div></div>
      ${medsHtml}
      ${
        brief.allergies.length
          ? `<div style="margin-top:10px; font-size:0.88rem;">
               <strong>Allergies:</strong> ${brief.allergies.map((a) => `<span class="badge badge-critical">${esc(a.substance)}</span>`).join(' ')}
             </div>`
          : ''
      }
    </div>

    <div class="results-bento two-col" data-section="handoff">
      <div class="card card-bounce" style="animation-delay:0.21s;">
        <div class="section-head"><div><span class="step-kicker">Dual-Language Responder Brief</span><h2>Paramedic / ER SBAR Handoff</h2></div></div>
        <div class="sbar-grid">
          <div class="sbar-box">
            <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:10px;">
              <h3 style="margin:0;">Responder View (English)</h3>
              <button type="button" id="speakEnBtn" class="speak-mini-btn no-print">Speak EN</button>
            </div>
            ${renderSbarLines(brief.sbar_english)}
          </div>
          <div class="sbar-box">
            <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:10px;">
              <h3 style="margin:0;">Caregiver View (${esc(brief.caregiver_language_name)})</h3>
              <button type="button" id="speakCareBtn" class="speak-mini-btn no-print">Speak ${esc(brief.caregiver_language_name)}</button>
            </div>
            ${renderSbarLines(brief.sbar_caregiver_language)}
          </div>
        </div>
      </div>

      <div id="qrSection" class="card card-bounce" style="animation-delay:0.25s;">
        <div class="section-head">
          <div><span class="step-kicker">Ephemeral Responder Share</span><h2>Zero-Trace QR Handoff</h2></div>
          <span id="ttlCountdown" class="badge badge-info mono">Auto-wipe active</span>
        </div>
        <div class="qr-panel">
          <img src="/api/handoff/${encodeURIComponent(brief.handoff_token)}/qr" alt="Paramedic QR Code" />
          <div style="flex:1; min-width:200px;">
            <div style="font-weight:800; margin-bottom:4px;">Scan with any Paramedic / ER phone</div>
            <div style="font-size:0.83rem; color:var(--muted); margin-bottom:10px;">
              Zero-login responder sheet. Expires at <code class="mono">${esc(brief.expires_at_iso)}</code>.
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
    </div>

    <div class="card card-bounce" data-section="hospitals" style="animation-delay:0.29s;">
      <div class="section-head"><div><span class="step-kicker">Live Hazard &amp; Capability Routing</span><h2>Hospitals &amp; Weather Map</h2></div></div>
      ${
        brief.weather
          ? `<div class="weather-chip-bar ${brief.weather.hazard_flag ? 'hazard' : ''}">
               <strong>${brief.weather.hazard_flag ? 'Weather Hazard:' : 'Live Weather:'}</strong>
               <span>${esc(brief.weather.summary)}</span>
               <span class="badge badge-info">${esc(brief.weather.source)}</span>
             </div>`
          : ''
      }
      <div id="hospitalMap" class="hospital-map no-print"></div>
      ${hospitalsHtml}
    </div>
  `;

  el('speakBtn').onclick = () => speakSbarText(brief.sbar_english, 'English');
  el('speakEnBtn').onclick = () => speakSbarText(brief.sbar_english, 'English');
  el('speakCareBtn').onclick = () => speakSbarText(brief.sbar_caregiver_language, brief.caregiver_language_name);
  el('flashBtn').onclick = () => openFlashcards(brief);
  el('wipeBtn').onclick = () => wipeSession(brief.handoff_token);

  startTtlCountdown(brief.expires_at_iso);
  renderHospitalMap(brief);
  renderMobileBar(brief);
  applyResultTab(state.activeTab || 'all');

  out.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.onclick = () => applyResultTab(btn.dataset.tab);
  });
  out.querySelectorAll('.quick-opt-btn').forEach((btn) => {
    btn.onclick = () => submitClarification(btn.dataset.qid, btn.dataset.opt);
  });
  out.querySelectorAll('.resolve-btn').forEach((btn) => {
    btn.onclick = () => resolveAlert(btn.dataset.alertId);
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
  bindDropzone();
  bind3DTilt([el('emptyState')]);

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
