import { TabRecorderEngine } from './recorder-engine.js';

const els = {
  brandDot: document.getElementById('brandDot'),
  statusPill: document.getElementById('statusPill'),
  statusText: document.getElementById('statusText'),
  lookbackSelect: document.getElementById('lookbackSelect'),
  pipBtn: document.getElementById('pipBtn'),
  compatBanner: document.getElementById('compatBanner'),
  toastBanner: document.getElementById('toastBanner'),
  previewVideo: document.getElementById('previewVideo'),
  idleOverlay: document.getElementById('idleOverlay'),
  idleLookbackLabel: document.getElementById('idleLookbackLabel'),
  startMonitorBtn: document.getElementById('startMonitorBtn'),
  startDemoBtn: document.getElementById('startDemoBtn'),
  liveHud: document.getElementById('liveHud'),
  sourceBadge: document.getElementById('sourceBadge'),
  resBadge: document.getElementById('resBadge'),
  audioBadge: document.getElementById('audioBadge'),
  memBadge: document.getElementById('memBadge'),
  recBanner: document.getElementById('recBanner'),
  recTimerText: document.getElementById('recTimerText'),
  bufferLabel: document.getElementById('bufferLabel'),
  bufferReadyHint: document.getElementById('bufferReadyHint'),
  bufferProgress: document.getElementById('bufferProgress'),
  captureBtn: document.getElementById('captureBtn'),
  captureBtnLabel: document.getElementById('captureBtnLabel'),
  stopCaptureBtn: document.getElementById('stopCaptureBtn'),
  cancelCaptureBtn: document.getElementById('cancelCaptureBtn'),
  instantClipBtn: document.getElementById('instantClipBtn'),
  stopMonitorBtn: document.getElementById('stopMonitorBtn'),
  clipCount: document.getElementById('clipCount'),
  playerBox: document.getElementById('playerBox'),
  clipPlayer: document.getElementById('clipPlayer'),
  playerTitle: document.getElementById('playerTitle'),
  playerDetails: document.getElementById('playerDetails'),
  playerDownload: document.getElementById('playerDownload'),
  clipsEmpty: document.getElementById('clipsEmpty'),
  clipsList: document.getElementById('clipsList'),
};

const clips = [];
let selectedClipId = null;
let pipWindow = null;
let toastTimer = null;

function showToast(msg) {
  els.toastBanner.textContent = msg;
  els.toastBanner.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    els.toastBanner.classList.add('hidden');
  }, 4500);
}

function showError(msg) {
  els.compatBanner.textContent = msg;
  els.compatBanner.classList.remove('hidden');
}

function formatDuration(ms) {
  const totalSec = Math.max(0, ms / 1000);
  const mins = Math.floor(totalSec / 60);
  const secs = (totalSec % 60).toFixed(1).padStart(4, '0');
  return `${String(mins).padStart(2, '0')}:${secs}`;
}

function formatBytes(bytes) {
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

const engine = new TabRecorderEngine({
  onStateChange: (state) => renderState(state),
  onClipReady: (clip) => {
    clips.unshift(clip);
    renderClips();
    selectClip(clip.id);
    showToast(
      `Saved ${clip.modeLabel}: ${(clip.durationMs / 1000).toFixed(1)}s (${(clip.preRollMs / 1000).toFixed(1)}s pre-roll + ${(clip.liveMs / 1000).toFixed(1)}s live)`
    );
  },
  onError: (err) => {
    console.error(err);
    showError(err?.message || String(err));
  },
});

if (!TabRecorderEngine.isSupported()) {
  showError(
    'Your browser does not support WebCodecs + MediaStreamTrackProcessor. Please open this app in Google Chrome or Microsoft Edge.'
  );
  els.startMonitorBtn.disabled = true;
}

if (!('documentPictureInPicture' in window)) {
  els.pipBtn.classList.add('hidden');
}

function renderState(state) {
  const sec = state.lookbackSeconds;
  els.idleLookbackLabel.textContent = `${sec} seconds`;
  els.captureBtnLabel.textContent = `Capture from -${sec}s & Keep Recording`;
  els.instantClipBtn.firstElementChild.textContent = `Instant Clip (-${sec}s)`;

  els.brandDot.dataset.state = state.status;
  els.statusPill.dataset.state = state.status;

  if (state.status === 'idle') {
    els.statusText.textContent = 'Idle';
    els.idleOverlay.classList.remove('hidden');
    els.liveHud.classList.add('hidden');
    els.recBanner.classList.add('hidden');
    els.captureBtn.disabled = true;
    els.captureBtn.classList.remove('hidden');
    els.stopCaptureBtn.classList.add('hidden');
    els.cancelCaptureBtn.classList.add('hidden');
    els.instantClipBtn.disabled = true;
    els.stopMonitorBtn.classList.add('hidden');

    els.bufferLabel.textContent = `Rolling Buffer: 0.0s / ${sec}s`;
    els.bufferReadyHint.textContent = 'Select a tab to arm buffer';
    els.bufferProgress.style.width = '0%';
    els.previewVideo.srcObject = null;
  } else {
    els.idleOverlay.classList.add('hidden');
    els.liveHud.classList.remove('hidden');
    els.stopMonitorBtn.classList.remove('hidden');

    els.sourceBadge.textContent = state.sourceLabel;
    els.resBadge.textContent = state.resolution ? `${state.resolution} (${state.videoCodec})` : 'Detecting...';
    els.audioBadge.textContent = state.hasAudio ? 'Tab Audio: ON' : 'Audio: OFF';
    els.memBadge.textContent = `Buffer RAM: ${formatBytes(state.estimatedMemoryBytes)}`;

    const bufStr = state.bufferedSeconds.toFixed(1);
    els.bufferLabel.textContent = `Rolling Buffer: ${bufStr}s / ${sec}s`;
    els.bufferProgress.style.width = `${Math.round(state.bufferFillRatio * 100)}%`;

    if (state.bufferFillRatio >= 0.95) {
      els.bufferReadyHint.textContent = `Armed — past ${sec}s ready`;
    } else {
      els.bufferReadyHint.textContent = 'Warming up buffer...';
    }

    const hasFrames = state.framesEncoded > 0;
    els.instantClipBtn.disabled = !hasFrames;

    if (state.status === 'buffering') {
      els.statusText.textContent = `Buffering • Past ${sec}s Armed`;
      els.recBanner.classList.add('hidden');
      els.captureBtn.classList.remove('hidden');
      els.captureBtn.disabled = !hasFrames;
      els.stopCaptureBtn.classList.add('hidden');
      els.cancelCaptureBtn.classList.add('hidden');
    } else if (state.status === 'capturing') {
      els.statusText.textContent = `Recording from -${sec}s`;
      els.recBanner.classList.remove('hidden');
      els.captureBtn.classList.add('hidden');
      els.stopCaptureBtn.classList.remove('hidden');
      els.cancelCaptureBtn.classList.remove('hidden');

      const totalStr = formatDuration(state.captureTotalMs);
      const preStr = (state.capturePreRollMs / 1000).toFixed(1);
      const liveStr = (state.captureElapsedMs / 1000).toFixed(1);
      els.recTimerText.textContent = `REC • ${totalStr} (${preStr}s pre-roll + ${liveStr}s live)`;
    }
  }

  syncPipWindow(state);
}

function renderClips() {
  els.clipCount.textContent = String(clips.length);
  if (clips.length === 0) {
    els.clipsEmpty.classList.remove('hidden');
    els.playerBox.classList.add('hidden');
    els.clipsList.innerHTML = '';
    return;
  }

  els.clipsEmpty.classList.add('hidden');
  els.clipsList.innerHTML = '';

  for (const clip of clips) {
    const li = document.createElement('li');
    li.className = `clip-item ${clip.id === selectedClipId ? 'active' : ''}`;

    const timeStr = clip.createdAt.toLocaleTimeString();
    const totalSec = (clip.durationMs / 1000).toFixed(1);
    const preSec = (clip.preRollMs / 1000).toFixed(1);
    const liveSec = (clip.liveMs / 1000).toFixed(1);
    const filename = `tab-replay-${clip.createdAt.toISOString().replace(/[:.]/g, '-')}.webm`;

    li.innerHTML = `
      <div class="clip-top">
        <span class="clip-title">${clip.modeLabel} • ${totalSec}s</span>
        <span class="clip-sub">${timeStr}</span>
      </div>
      <div class="clip-sub">
        Past ${preSec}s + ${liveSec}s live • ${clip.width}×${clip.height} • ${formatBytes(clip.sizeBytes)} • ${clip.hasAudio ? 'Audio' : 'Video only'}
      </div>
      <div class="clip-actions">
        <button class="btn btn-secondary btn-sm js-play" type="button">Play</button>
        <a class="btn btn-primary btn-sm" href="${clip.url}" download="${filename}">Download</a>
        <button class="btn btn-ghost btn-sm js-delete" type="button">Delete</button>
      </div>
    `;

    li.querySelector('.js-play').addEventListener('click', () => selectClip(clip.id));
    li.querySelector('.js-delete').addEventListener('click', () => deleteClip(clip.id));
    els.clipsList.appendChild(li);
  }
}

function selectClip(id) {
  const clip = clips.find((c) => c.id === id);
  if (!clip) return;
  selectedClipId = id;

  const filename = `tab-replay-${clip.createdAt.toISOString().replace(/[:.]/g, '-')}.webm`;
  els.playerBox.classList.remove('hidden');
  els.clipPlayer.src = clip.url;
  els.playerTitle.textContent = `${clip.modeLabel} (${(clip.durationMs / 1000).toFixed(1)}s)`;
  els.playerDetails.textContent = `${(clip.preRollMs / 1000).toFixed(1)}s pre-roll + ${(clip.liveMs / 1000).toFixed(1)}s live • ${formatBytes(clip.sizeBytes)}`;
  els.playerDownload.href = clip.url;
  els.playerDownload.download = filename;

  renderClips();
}

function deleteClip(id) {
  const idx = clips.findIndex((c) => c.id === id);
  if (idx === -1) return;
  const [removed] = clips.splice(idx, 1);
  URL.revokeObjectURL(removed.url);

  if (selectedClipId === id) {
    selectedClipId = clips[0]?.id ?? null;
    if (selectedClipId) {
      selectClip(selectedClipId);
    } else {
      els.clipPlayer.removeAttribute('src');
      els.playerBox.classList.add('hidden');
    }
  }
  renderClips();
}

async function handleStartMonitoring() {
  els.compatBanner.classList.add('hidden');
  try {
    const stream = await engine.startMonitoring();
    els.previewVideo.srcObject = stream;
    showToast('Tab monitoring started. You can switch to any other tab — recording continues in the background.');
  } catch (err) {
    if (err?.name === 'NotAllowedError' || err?.name === 'AbortError') {
      return;
    }
    if (err?.name === 'NotSupportedError') {
      showError(
        'Tab/screen capture (getDisplayMedia) is blocked in this embedded browser view. Open http://localhost:4173 in Google Chrome or Microsoft Edge to record any real browser tab in the background, or click "Try Live Demo Stream" to test the 10s rolling buffer here.'
      );
      return;
    }
    showError(err?.message || 'Could not start tab capture.');
  }
}

async function handleStartDemo() {
  els.compatBanner.classList.add('hidden');
  try {
    const stream = await engine.startDemoMonitoring();
    els.previewVideo.srcObject = stream;
    const sec = engine.lookbackSeconds;
    showToast(`Live Demo Stream active — buffer will arm ${sec}s and you can test Capture (-${sec}s) & Instant Clip.`);
  } catch (err) {
    showError(err?.message || 'Could not start live demo stream.');
  }
}

function handleToggleCapture() {
  if (engine.status === 'buffering') {
    engine.startCapture();
  } else if (engine.status === 'capturing') {
    engine.stopCapture().catch((err) => showError(err.message));
  }
}

function handleInstantClip() {
  try {
    engine.saveInstantClip();
  } catch (err) {
    showError(err.message);
  }
}

async function openPipController() {
  if (!('documentPictureInPicture' in window)) return;
  if (pipWindow && !pipWindow.closed) {
    pipWindow.focus();
    return;
  }

  try {
    pipWindow = await window.documentPictureInPicture.requestWindow({
      width: 380,
      height: 170,
    });

    pipWindow.document.head.innerHTML = `
      <title>TabReplay Mini Controller</title>
      <style>
        body {
          margin: 0; padding: 12px; font-family: Inter, system-ui, sans-serif;
          background: #0f141e; color: #eef2f9; display: flex; flex-direction: column; gap: 10px;
        }
        .row { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
        .status { font-size: 12px; color: #94a3b8; font-weight: 600; font-variant-numeric: tabular-nums; }
        .status.rec { color: #fca5a5; }
        .btns { display: flex; gap: 8px; }
        button {
          flex: 1; border: 1px solid #263147; border-radius: 8px; padding: 10px 10px;
          font-size: 12px; font-weight: 700; cursor: pointer; color: #fff; background: #1e293b;
        }
        button:disabled { opacity: 0.45; cursor: not-allowed; }
        .cap { background: #dc2626; border-color: #ef4444; }
        .stop { background: #7f1d1d; border-color: #f87171; }
      </style>
    `;

    pipWindow.document.body.innerHTML = `
      <div class="row">
        <strong>TabReplay</strong>
        <span id="pipStatus" class="status">Idle</span>
      </div>
      <div class="btns">
        <button id="pipCapture" class="cap" type="button">Capture (-10s)</button>
        <button id="pipInstant" type="button">Instant 10s</button>
      </div>
    `;

    pipWindow.document.getElementById('pipCapture').addEventListener('click', handleToggleCapture);
    pipWindow.document.getElementById('pipInstant').addEventListener('click', handleInstantClip);
    pipWindow.addEventListener('pagehide', () => {
      pipWindow = null;
    });

    syncPipWindow(engine.getSnapshotState());
  } catch {
    showToast('Pop-out Mini Bar requires a standalone Chrome or Edge window.');
  }
}

function syncPipWindow(state) {
  if (!pipWindow || pipWindow.closed) return;
  const statusEl = pipWindow.document.getElementById('pipStatus');
  const capBtn = pipWindow.document.getElementById('pipCapture');
  const instBtn = pipWindow.document.getElementById('pipInstant');
  if (!statusEl || !capBtn || !instBtn) return;

  const sec = state.lookbackSeconds;
  instBtn.textContent = `Instant -${sec}s`;
  instBtn.disabled = state.status === 'idle' || state.framesEncoded === 0;

  if (state.status === 'idle') {
    statusEl.textContent = 'Idle — select a tab first';
    statusEl.className = 'status';
    capBtn.textContent = `Capture (-${sec}s)`;
    capBtn.className = 'cap';
    capBtn.disabled = true;
  } else if (state.status === 'buffering') {
    statusEl.textContent = `Armed: ${state.bufferedSeconds.toFixed(1)}s / ${sec}s`;
    statusEl.className = 'status';
    capBtn.textContent = `Capture (-${sec}s & Rec)`;
    capBtn.className = 'cap';
    capBtn.disabled = state.framesEncoded === 0;
  } else {
    statusEl.textContent = `REC ${formatDuration(state.captureTotalMs)}`;
    statusEl.className = 'status rec';
    capBtn.textContent = 'Stop & Save';
    capBtn.className = 'stop';
    capBtn.disabled = false;
  }
}

// Event wiring
els.startMonitorBtn.addEventListener('click', handleStartMonitoring);
els.startDemoBtn.addEventListener('click', handleStartDemo);
els.captureBtn.addEventListener('click', handleToggleCapture);
els.stopCaptureBtn.addEventListener('click', handleToggleCapture);
els.cancelCaptureBtn.addEventListener('click', () => engine.cancelCapture());
els.instantClipBtn.addEventListener('click', handleInstantClip);
els.stopMonitorBtn.addEventListener('click', () => engine.stopMonitoring());
els.pipBtn.addEventListener('click', openPipController);

els.lookbackSelect.addEventListener('change', (e) => {
  engine.setLookbackSeconds(Number(e.target.value));
});

window.addEventListener('keydown', (e) => {
  if (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT' || e.target.tagName === 'TEXTAREA') {
    return;
  }
  if (e.key.toLowerCase() === 'c' && !e.metaKey && !e.ctrlKey) {
    if (engine.status !== 'idle') {
      e.preventDefault();
      handleToggleCapture();
    }
  } else if (e.key.toLowerCase() === 's' && !e.metaKey && !e.ctrlKey) {
    if (engine.status !== 'idle') {
      e.preventDefault();
      handleInstantClip();
    }
  }
});

renderState(engine.getSnapshotState());
