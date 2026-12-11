if (!document.getElementById('posture-controls')) {
  const mount = document.getElementById('postureMount');
  if (mount) {
    const response = await fetch('/posture-panel.html', { cache: 'no-store' });
    if (!response.ok) throw new Error('Posture controls could not load');
    mount.innerHTML = await response.text();
    if (location.hash === '#posture-controls') {
      document.getElementById('posture-controls')?.scrollIntoView();
    }
  }
}

const $ = (id) => document.getElementById(id);
const HOLD_DURATION_MS = 1200;
const holder = `posture-${globalThis.crypto?.randomUUID?.() || Math.random().toString(36).slice(2)}`;

let leaseId = null;
let snapshot = null;
let receivedAt = 0;
let busy = false;
let polling = false;
let renewing = false;
let generation = 0;
let holdStart = 0;
let holdRaf = 0;

const deg = (rad) => (Number.isFinite(rad) ? `${(rad * 180 / Math.PI).toFixed(1)}°` : '—');
const ageMs = () => (snapshot?.sampledAt ? Math.max(0, (snapshot.serverNow - snapshot.sampledAt) + performance.now() - receivedAt) : Infinity);
const isConnected = () => Boolean(snapshot?.connected && ageMs() < 6000);
const isMine = () => Boolean(leaseId && snapshot?.sessionActive && snapshot?.lease?.holder === holder);

function setStatus(text, err = '') {
  if ($('postureMessage')) $('postureMessage').textContent = text;
  if ($('postureError')) {
    $('postureError').hidden = !err;
    $('postureError').textContent = err;
  }
}

function updateHeaderBadge() {
  const badge = $('postureBadge');
  if (!badge) return;
  if (snapshot?.stopLatch?.latched) {
    badge.dataset.state = 'latched';
    badge.textContent = '🛑 STOP Latched';
    return;
  }
  const simPrefix = snapshot?.mode === 'sim' ? '🧪 Sim' : '🪑 Luka';
  if (!isConnected()) {
    badge.dataset.state = 'offline';
    badge.textContent = snapshot?.mode === 'sim' ? '🧪 Sim · Ready' : '🪑 Stand · Offline';
    return;
  }
  const stance = snapshot?.kinematics?.stance || 'UNKNOWN';
  const icon = stance === 'STANDING' ? '🧍' : stance === 'TRANSITION' ? '⏳' : '🪑';
  badge.dataset.state = stance === 'STANDING' ? 'live' : stance === 'SEATED' ? 'ready' : 'setup';
  badge.textContent = `${snapshot?.mode === 'sim' ? '🧪 Sim' : `${icon} Luka`} · ${stance}`;
  void simPrefix;
}

function render() {
  if (!$('posture-controls')) return;
  const connected = isConnected();
  const owned = isMine();
  const latched = Boolean(snapshot?.stopLatch?.latched);
  const mode = snapshot?.mode || 'hardware';
  const kin = snapshot?.kinematics || {};
  const act = snapshot?.action || {};
  const hb = snapshot?.heartbeat || {};
  const bms = hb?.bms || {};
  const sm = hb?.smState || {};
  const mcHb = hb?.mcHeartbeat || {};
  const gates = snapshot?.writeGates || {};
  const pre = snapshot?.preflight || {};

  $('postureModeHw').setAttribute('aria-pressed', String(mode === 'hardware'));
  $('postureModeHw').classList.toggle('ghost', mode !== 'hardware');
  $('postureModeSim').setAttribute('aria-pressed', String(mode === 'sim'));
  $('postureModeSim').classList.toggle('ghost', mode !== 'sim');

  $('postureLatchBanner').hidden = !latched;

  const stance = connected ? (kin.stance || 'UNKNOWN') : 'OFFLINE';
  $('postureStanceChip').textContent = mode === 'sim' ? `SIM · ${stance}` : stance;
  $('postureStanceChip').dataset.stance = stance;

  $('postureAngles').textContent = connected
    ? `Hip ${deg(kin.meanHipPitchRad)} · Knee ${deg(kin.meanKneeRad)}`
    : 'No encoder stream';
  const pctProg = connected && Number.isFinite(kin.standProgress) ? Math.round(kin.standProgress * 100) : 0;
  $('postureProgressBar').style.width = `${pctProg}%`;
  $('postureStanceReason').textContent = connected
    ? `${kin.reason || stance} · ${pctProg}% upright`
    : (snapshot?.lastError?.message || 'Join Robot-A2-B-A-00716 (192.168.88.88) or switch to Simulator');

  $('postureAction').textContent = connected ? (act.actionCode || act.currentAction || '—') : '—';
  $('postureInitMode').textContent = connected
    ? `Init: ${(mcHb.robotInitState || '—').replace(/^McRobotInitState_/, '')} · Src: ${(mcHb.controlSource || '—').replace(/^ControlSource_/, '')}`
    : 'Init state: —';

  if (connected && bms.percentage != null) {
    const vText = bms.voltageV != null ? ` (${bms.voltageV.toFixed(1)}V)` : '';
    $('postureBattery').textContent = `${bms.percentage}%${vText}${bms.isCharging ? ' ⚡' : ''}`;
  } else {
    $('postureBattery').textContent = connected ? 'BMS n/a' : '—';
  }
  $('postureSmState').textContent = connected && sm.curState
    ? `SM: ${sm.curState} · ${(sm.curStatus || '').replace(/^SystemStatus_/, '')}`
    : 'SM: —';

  if (mode === 'sim') {
    $('postureGateStatus').textContent = 'Simulator Dry-Run';
  } else if (gates.physicalReady) {
    $('postureGateStatus').textContent = 'Physical Writes Armed';
  } else if (!gates.protocolVerified) {
    $('postureGateStatus').textContent = 'Read-Only (Protocol Unverified)';
  } else {
    $('postureGateStatus').textContent = 'Read-Only (Env Gate Locked)';
  }
  $('postureRouteLabel').textContent = `Route: ${snapshot?.route?.label || '—'}`;

  const blockers = [
    ...(pre.seatedBlockers || []),
  ];
  if (connected && stance === 'SEATED' && blockers.length) {
    $('postureBlockers').hidden = false;
    $('postureBlockers').textContent = `Pre-flight blockers: ${blockers.join(' · ')}`;
  } else if (!connected && mode === 'hardware') {
    $('postureBlockers').hidden = false;
    $('postureBlockers').textContent = 'Luka Orin SSH is currently unreachable on this network. Connect Mac Wi-Fi to Robot-A2-B-A-00716 (02270227) for live telemetry, or click "Simulator · Dry-Run" above to rehearse the full seated-to-stand sequence right now.';
  } else {
    $('postureBlockers').hidden = true;
  }

  $('postureAcquire').disabled = !connected || busy || latched || Boolean(leaseId || snapshot?.sessionActive || snapshot?.lease);
  $('postureRelease').disabled = !leaseId;
  $('postureLeaseLabel').textContent = owned
    ? (snapshot?.initializedSeated ? 'Lease active · Seated initialized ✓' : 'Lease active · Complete Step 1')
    : snapshot?.lease ? `Held by ${snapshot.lease.holder}` : 'No active lease';

  const estopOk = $('postureCheckEstop').checked;
  const clearOk = $('postureCheckClearance').checked;
  const chairOk = $('postureCheckChair').checked;
  const inited = Boolean(snapshot?.initializedSeated);

  $('postureInitBtn').disabled = !connected || !owned || busy || latched || stance !== 'SEATED' || !estopOk || !clearOk;
  $('postureSeatedServoBtn').disabled = !connected || !owned || busy || latched || !inited || stance !== 'SEATED';
  $('postureHoldStandBtn').disabled = !connected || !owned || busy || latched || !inited || stance !== 'SEATED';
  $('postureStandingServoBtn').disabled = !connected || !owned || busy || latched || stance !== 'STANDING' || act.actionCode === 'RL_LOCOMOTION_ARM_EXT_JOINT_SERVO';
  $('postureBalancedStandBtn').disabled = !connected || !owned || busy || latched || stance !== 'STANDING' || act.actionCode === 'RL_LOCOMOTION_DEFAULT';
  $('postureSitBtn').disabled = !connected || !owned || busy || latched || stance !== 'STANDING' || !chairOk;
  $('posturePassiveBtn').disabled = !connected || !owned || busy || latched || stance !== 'SEATED' || act.actionCode === 'DEFAULT';

  updateHeaderBadge();
}

async function api(path, body) {
  const res = await fetch(`/posture/${path}`, {
    method: body ? 'POST' : 'GET',
    cache: 'no-store',
    ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(15000),
  });
  const data = await res.json();
  if (!res.ok || !data.ok) {
    const err = new Error(data.error?.message || `Posture request failed (${res.status})`);
    err.code = data.error?.code;
    throw err;
  }
  return data;
}

function applyState(state) {
  snapshot = state;
  receivedAt = performance.now();
  render();
}

function beaconRelease(token) {
  if (!token) return;
  const body = JSON.stringify({ leaseId: token });
  const sent = navigator.sendBeacon?.('/posture/release', new Blob([body], { type: 'application/json' }));
  if (!sent) {
    fetch('/posture/release', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
      keepalive: true,
    }).catch(() => {});
  }
}

async function poll() {
  if (polling || document.hidden) return;
  polling = true;
  try {
    const data = await api('state');
    applyState(data.state);
    if (leaseId && !data.state.sessionActive) {
      leaseId = null;
      setStatus('Posture lease ended. Acquire lease again when ready.');
      render();
    } else if (!busy && $('postureError')?.hidden) {
      setStatus(data.state.note || (data.warning ? data.warning.message : 'Posture telemetry ready.'));
    }
  } catch (err) {
    setStatus('Posture bridge unavailable.', err.message);
    render();
  } finally {
    polling = false;
  }
}

async function switchMode(nextMode) {
  if (busy) return;
  cancelHold();
  busy = true;
  leaseId = null;
  generation++;
  setStatus(`Switching posture controller to ${nextMode === 'sim' ? 'Simulator Dry-Run' : 'Hardware (Luka)'}…`);
  render();
  try {
    const data = await api('mode', { mode: nextMode });
    applyState(data.state);
    setStatus(data.state.note || `Switched to ${nextMode}.`);
  } catch (err) {
    setStatus('Could not switch mode.', err.message);
  } finally {
    busy = false;
    render();
  }
}

async function acquireLease() {
  if (busy || isMine()) return;
  busy = true;
  const ver = ++generation;
  setStatus('Acquiring exclusive posture lease…');
  render();
  try {
    const data = await api('acquire', { holder });
    if (ver !== generation || document.hidden) {
      beaconRelease(data.leaseId);
      return;
    }
    leaseId = data.leaseId;
    applyState(data.state);
    setStatus('Lease acquired. Confirm both Pre-Flight safety checks, then click 1. Initialize Seated.');
  } catch (err) {
    setStatus('Could not acquire posture lease.', err.message);
  } finally {
    busy = false;
    render();
  }
}

async function releaseLease(reason = 'Posture lease released.') {
  cancelHold();
  const token = leaseId;
  if (!token) return;
  leaseId = null;
  generation++;
  render();
  try {
    const data = await api('release', { leaseId: token });
    applyState(data.state);
    setStatus(reason);
  } catch (err) {
    beaconRelease(token);
    setStatus(reason, err.message);
  } finally {
    render();
  }
}

function nextDeadlineMs() {
  const baseNow = snapshot?.serverNow ? snapshot.serverNow + (performance.now() - receivedAt) : Date.now();
  return Math.round(baseNow + 4500);
}

async function runInitSeated() {
  if (busy || !isMine()) return;
  busy = true;
  setStatus('Verifying seated leg encoders, BMS health, and SM readiness…');
  render();
  try {
    const data = await api('init-seated', {
      leaseId,
      commandId: `${holder}-init-${Date.now()}`,
      deadlineMs: nextDeadlineMs(),
      estopConfirmed: $('postureCheckEstop').checked,
      clearanceConfirmed: $('postureCheckClearance').checked,
    });
    applyState(data.state);
    setStatus(data.state.note || 'Seated initialization verified. Hold button 2 for 1.2s to stand Luka up.');
  } catch (err) {
    setStatus('Seated initialization refused.', err.message);
  } finally {
    busy = false;
    render();
  }
}

async function runStep(step, extra = {}) {
  if (busy || !isMine()) return;
  busy = true;
  setStatus(`Executing ${step.replace(/_/g, ' ')}…`);
  render();
  try {
    const data = await api('step', {
      leaseId,
      commandId: `${holder}-${step}-${Date.now()}`,
      deadlineMs: nextDeadlineMs(),
      step,
      ...extra,
    });
    applyState(data.state);
    setStatus(data.state.note || `Completed ${step}.`);
  } catch (err) {
    setStatus(`Refused ${step.replace(/_/g, ' ')}.`, err.message);
  } finally {
    busy = false;
    render();
  }
}

function cancelHold() {
  if (holdRaf) cancelAnimationFrame(holdRaf);
  holdRaf = 0;
  holdStart = 0;
  if ($('postureHoldFill')) $('postureHoldFill').style.width = '0%';
  if ($('postureHoldLabel')) $('postureHoldLabel').textContent = '2. Hold 1.2s to Stand Up';
}

function beginStandHold(ev) {
  if (ev.button !== undefined && ev.button !== 0) return;
  if ($('postureHoldStandBtn')?.disabled || holdStart) return;
  ev.preventDefault();
  $('postureHoldStandBtn').setPointerCapture?.(ev.pointerId);
  holdStart = performance.now();
  const tick = () => {
    if (!holdStart) return;
    const elapsed = performance.now() - holdStart;
    const pct = Math.min(100, (elapsed / HOLD_DURATION_MS) * 100);
    $('postureHoldFill').style.width = `${pct.toFixed(1)}%`;
    $('postureHoldLabel').textContent = `Holding… ${((HOLD_DURATION_MS - Math.min(HOLD_DURATION_MS, elapsed)) / 1000).toFixed(1)}s`;
    if (elapsed >= HOLD_DURATION_MS) {
      cancelHold();
      void runStep('stand_up', { holdConfirmed: true });
      return;
    }
    holdRaf = requestAnimationFrame(tick);
  };
  holdRaf = requestAnimationFrame(tick);
}

async function triggerSoftwareStop() {
  cancelHold();
  leaseId = null;
  generation++;
  try {
    const data = await api('stop', { reason: 'operator clicked SOFTWARE STOP' });
    applyState(data.state);
    setStatus(data.note);
  } catch (err) {
    setStatus('Software stop request failed — use physical factory E-Stop!', err.message);
  } finally {
    render();
  }
}

async function triggerRearm() {
  if (busy) return;
  busy = true;
  try {
    const data = await api('rearm', { confirm: 'rearm' });
    applyState(data.state);
    setStatus('Software stop latch cleared. Acquire a new lease when ready.');
  } catch (err) {
    setStatus('Could not clear latch.', err.message);
  } finally {
    busy = false;
    render();
  }
}

if ($('posture-controls')) {
  $('postureModeHw').addEventListener('click', () => void switchMode('hardware'));
  $('postureModeSim').addEventListener('click', () => void switchMode('sim'));
  $('postureAcquire').addEventListener('click', () => void acquireLease());
  $('postureRelease').addEventListener('click', () => void releaseLease());
  $('postureInitBtn').addEventListener('click', () => void runInitSeated());
  $('postureSeatedServoBtn').addEventListener('click', () => void runStep('seated_servo'));
  $('postureStandingServoBtn').addEventListener('click', () => void runStep('standing_servo'));
  $('postureBalancedStandBtn').addEventListener('click', () => void runStep('balanced_stand'));
  $('postureSitBtn').addEventListener('click', () => void runStep('sit_down', { chairConfirmed: $('postureCheckChair').checked }));
  $('posturePassiveBtn').addEventListener('click', () => void runStep('passive_standby'));
  $('postureStopBtn').addEventListener('click', () => void triggerSoftwareStop());
  $('postureRearm').addEventListener('click', () => void triggerRearm());

  for (const id of ['postureCheckEstop', 'postureCheckClearance', 'postureCheckChair']) {
    $(id).addEventListener('change', render);
  }

  const holdBtn = $('postureHoldStandBtn');
  holdBtn.addEventListener('pointerdown', beginStandHold);
  for (const evName of ['pointerup', 'pointercancel', 'lostpointercapture']) {
    holdBtn.addEventListener(evName, () => {
      if (holdStart) {
        cancelHold();
        setStatus('Stand hold released early — no stand command sent.');
      }
    });
  }
  holdBtn.addEventListener('contextmenu', (e) => e.preventDefault());
}

window.lukaPostureControls = Object.freeze({
  refresh: poll,
  release: () => releaseLease('Posture lease released on panel close.'),
  active: () => Boolean(leaseId),
});

setInterval(async () => {
  if (!leaseId || renewing || document.hidden) return;
  renewing = true;
  const token = leaseId;
  try {
    await api('heartbeat', { leaseId: token });
  } catch (err) {
    leaseId = null;
    setStatus('Posture heartbeat lost; lease released.', err.message);
    render();
  } finally {
    renewing = false;
  }
}, 2500);

document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    cancelHold();
    if (leaseId) void releaseLease('Posture lease released while page was hidden.');
  } else {
    void poll();
  }
});
window.addEventListener('pagehide', () => {
  cancelHold();
  if (leaseId) beaconRelease(leaseId);
});

setInterval(poll, 1000);
void poll();
