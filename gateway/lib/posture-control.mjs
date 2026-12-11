// Scoped Seated-Initialization & Posture Controller for Luka (A2 Ultra).
//
// Follows the same safety & lease discipline as head-control.mjs:
//   - Exclusive expiring LeaseManager lease (10 s TTL, 2 s browser heartbeat)
//   - Explicit StopLatch ("SOFTWARE STOP", certified: false — factory E-Stop is authoritative)
//   - Double physical-write interlock: LUKA_ALLOW_POSTURE_WRITE=1 AND protocol.verified === true
//   - Built-in SimulatedPostureTransport so operators can rehearse the full
//     seated -> init -> stand -> demo-servo -> sit sequence before touching hardware,
//     with lease revocation whenever switching between simulator and hardware.

import net from 'node:net';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { LeaseManager } from './lease.mjs';
import { StopLatch } from './safety.mjs';
import { GatewayError, badRequest, conflict, unavailable } from './errors.mjs';

const TTL_MS = 10_000;
const VALID_STEPS = new Set([
  'seated_servo',
  'stand_up',
  'standing_servo',
  'balanced_stand',
  'sit_down',
  'passive_standby',
]);

const shellQuote = (value) => `'${String(value).replace(/'/g, "'\\''")}'`;

/**
 * Probe whether Orin's direct AP IP (192.168.88.88:22) is immediately reachable
 * (e.g. MacBook Wi-Fi is joined to Robot-A2-B-A-00716), avoiding a dead X86 jump.
 */
export async function detectOrinDirectReachable({
  orinHost = '192.168.88.88',
  port = 22,
  timeoutMs = 350,
} = {}) {
  // Fast local subnet check first: if an active NIC is on 192.168.88.0/24, probe immediately;
  // otherwise still allow a quick TCP check in case a static route exists.
  const nics = os.networkInterfaces();
  let onApSubnet = false;
  for (const list of Object.values(nics)) {
    for (const addr of list || []) {
      if (!addr.internal && addr.family === 'IPv4' && addr.address.startsWith('192.168.88.')) {
        onApSubnet = true;
      }
    }
  }
  const waitMs = onApSubnet ? timeoutMs : Math.min(180, timeoutMs);
  return new Promise((resolve) => {
    const sock = new net.Socket();
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(waitMs);
    sock.once('connect', () => finish(true));
    sock.once('timeout', () => finish(false));
    sock.once('error', () => finish(false));
    sock.connect(port, orinHost);
  });
}

/**
 * Build SSH arguments that automatically prefer direct Orin AP (agi@192.168.88.88)
 * when reachable, falling back to ProxyCommand via JUMP -> TARGET on LAN.
 */
export async function resolveAdaptiveOrinSshArgs({
  sshKey,
  jump = 'agi@192.168.1.46',
  target = 'agi@192.168.100.110',
  orinApHost = '192.168.88.88',
  orinUser = 'agi',
  forceDirect = process.env.LUKA_DIRECT_ORIN === '1',
  serverAliveSec = 3,
  probe = detectOrinDirectReachable,
} = {}) {
  const direct = forceDirect || await probe({ orinHost: orinApHost });
  const base = [
    '-T',
    '-o', 'BatchMode=yes',
    '-o', 'ConnectTimeout=5',
    '-o', `ServerAliveInterval=${serverAliveSec}`,
    '-o', 'ServerAliveCountMax=2',
    '-o', 'StrictHostKeyChecking=accept-new',
  ];
  if (direct) {
    return {
      route: 'direct-orin-ap',
      label: `${orinUser}@${orinApHost} (direct Robot AP)`,
      args: [
        ...base,
        '-o', 'ControlMaster=auto',
        '-o', 'ControlPath=/tmp/luka-ssh-orin-ap',
        '-o', 'ControlPersist=60',
        '-i', sshKey,
        `${orinUser}@${orinApHost}`,
      ],
    };
  }
  const proxyCmd = `ProxyCommand=ssh -o BatchMode=yes -o ConnectTimeout=5 -o ControlMaster=auto -o ControlPath=/tmp/luka-ssh-jump -o ControlPersist=60 -i ${sshKey} -W %h:%p ${jump}`;
  return {
    route: 'x86-lan-jump',
    label: `${target} via ${jump}`,
    args: [
      ...base,
      '-o', 'ControlMaster=auto',
      '-o', 'ControlPath=/tmp/luka-ssh-orin',
      '-o', 'ControlPersist=60',
      '-i', sshKey,
      '-o', proxyCmd,
      target,
    ],
  };
}

export class SshPostureTransport {
  constructor({
    sshArgs,
    resolveSsh,
    workerPath = new URL('../../tools/luka-posture-worker.py', import.meta.url),
  }) {
    this.sshArgs = sshArgs || null;
    this.resolveSsh = resolveSsh || (async () => ({ route: 'static', label: 'ssh', args: this.sshArgs }));
    this.workerPath = workerPath;
    this.child = null;
    this.starting = null;
    this.pending = new Map();
    this.closed = false;
    this.robotClockOffset = null;
    this.routeInfo = { route: 'unprobed', label: 'checking…' };
  }

  async start() {
    if (this.closed) throw unavailable('Posture connection is shutting down');
    if (this.child) return;
    if (this.starting) return this.starting;
    this.starting = (async () => {
      const [source, resolved] = await Promise.all([
        readFile(this.workerPath, 'utf8'),
        this.resolveSsh(),
      ]);
      this.routeInfo = { route: resolved.route, label: resolved.label };
      const child = spawn('ssh', [...resolved.args, `python3 -u -c ${shellQuote(source)}`], {
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      this.child = child;
      let buffer = '';
      let stderr = '';
      const fail = (error) => {
        if (this.child === child) this.child = null;
        for (const [id, item] of this.pending) {
          if (item.child !== child) continue;
          clearTimeout(item.timer);
          item.reject(error);
          this.pending.delete(id);
        }
      };
      child.stdout.on('data', (chunk) => {
        buffer += chunk.toString('utf8');
        let newline;
        while ((newline = buffer.indexOf('\n')) !== -1) {
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          let packet;
          try { packet = JSON.parse(line); } catch { continue; }
          const item = this.pending.get(packet.id);
          if (!item) continue;
          this.pending.delete(packet.id);
          clearTimeout(item.timer);
          if (packet.ok) {
            if (Number.isFinite(packet.result?.clockMs)) {
              this.robotClockOffset = packet.result.clockMs - (item.sentAt + Date.now()) / 2;
            }
            item.resolve(packet.result);
          } else {
            const code = packet.error?.code || 'posture_unavailable';
            const status = code === 'posture_unavailable' ? 503 : 409;
            item.reject(new GatewayError(status, code, packet.error?.message || 'Posture request failed'));
          }
        }
        if (buffer.length > 128 * 1024) {
          child.kill();
          fail(unavailable('Invalid posture worker response'));
        }
      });
      child.stderr.on('data', (chunk) => {
        stderr = (stderr + chunk.toString('utf8')).slice(-400);
      });
      child.stdin.on('error', () => {});
      child.on('error', (error) => fail(unavailable(error.message)));
      child.on('close', () => fail(unavailable(stderr.trim() || 'Posture SSH connection closed')));
    })();
    try { await this.starting; } finally { this.starting = null; }
  }

  async request(operation, args = {}) {
    await this.start();
    if (this.pending.size >= 8) throw conflict('posture_busy', 'Posture worker is busy');
    const child = this.child;
    const id = randomUUID();
    if (operation === 'init_seated' || operation === 'command_step') {
      if (!Number.isFinite(this.robotClockOffset)) {
        throw unavailable('Read fresh Luka posture feedback before sending commands');
      }
      args = { ...args, deadlineMs: args.deadlineMs + this.robotClockOffset };
    }
    const timeoutMs = args.step === 'stand_up' ? 14_000 : 8_000;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        child.kill('SIGTERM');
        reject(unavailable('Posture request timed out'));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, child, sentAt: Date.now() });
      child.stdin.write(`${JSON.stringify({ id, operation, args })}\n`, (error) => {
        if (!error || !this.pending.has(id)) return;
        clearTimeout(timer);
        this.pending.delete(id);
        reject(unavailable('Could not write to posture worker'));
      });
    });
  }

  async close() {
    this.closed = true;
    if (this.starting) await this.starting.catch(() => {});
    const child = this.child;
    if (!child) return;
    await new Promise((resolve) => {
      const timer = setTimeout(() => { child.kill('SIGTERM'); resolve(); }, 4000);
      child.once('close', () => { clearTimeout(timer); resolve(); });
      child.stdin.end();
    });
  }
}

/**
 * Kinematic dry-run posture simulator matching Luka's real seated & standing
 * encoder geometry so the operator can rehearse the full 4-step workflow anytime.
 */
export class SimulatedPostureTransport {
  constructor({ now = Date.now } = {}) {
    this.now = now;
    this.routeInfo = { route: 'simulator', label: 'Kinematic Dry-Run Simulator' };
    this.leaseId = null;
    this.expiresAt = 0;
    this.initializedSeated = false;
    this.lastStep = null;
    this.currentAction = 'McAction_DEFAULT';
    this.hipRad = -0.884;   // -50.6° (measured seated Luka average)
    this.kneeRad = 1.370;   // +78.5° (measured seated Luka average)
    this.targetHip = -0.884;
    this.targetKnee = 1.370;
    this.transitionStartedAt = 0;
    this.transitionDurationMs = 2200;
    this.fromHip = -0.884;
    this.fromKnee = 1.370;
    this.pendingFollowupAction = null;
    this.batteryPct = 78;
    this.note = 'Simulator seated in McAction_DEFAULT (ready for dry-run)';
  }

  _advance() {
    const t = this.now();
    if (this.leaseId && t >= this.expiresAt) {
      this.leaseId = null;
      this.initializedSeated = false;
      this.note = 'Simulator lease expired';
    }
    if (this.transitionStartedAt > 0) {
      const u = Math.min(1, Math.max(0, (t - this.transitionStartedAt) / this.transitionDurationMs));
      const smooth = u * u * (3 - 2 * u);
      this.hipRad = this.fromHip + (this.targetHip - this.fromHip) * smooth;
      this.kneeRad = this.fromKnee + (this.targetKnee - this.fromKnee) * smooth;
      if (u >= 1) {
        this.transitionStartedAt = 0;
        if (this.pendingFollowupAction) {
          this.currentAction = this.pendingFollowupAction;
          this.pendingFollowupAction = null;
        }
      }
    }
  }

  _startTransition(toHip, toKnee, durationMs, followupAction = null) {
    this._advance();
    this.fromHip = this.hipRad;
    this.fromKnee = this.kneeRad;
    this.targetHip = toHip;
    this.targetKnee = toKnee;
    this.transitionDurationMs = durationMs;
    this.transitionStartedAt = this.now();
    this.pendingFollowupAction = followupAction;
  }

  _snapshot() {
    this._advance();
    const moving = this.transitionStartedAt > 0;
    const speed = moving ? 0.42 : 0.003;
    const kneeProg = Math.max(0, Math.min(1, (1.36 - this.kneeRad) / (1.36 - 0.25)));
    const hipProg = Math.max(0, Math.min(1, (this.hipRad - (-0.88)) / ((-0.08) - (-0.88))));
    const progress = Number((0.5 * (kneeProg + hipProg)).toFixed(3));

    let stance = 'TRANSITION';
    let reason = 'Simulated posture transition in progress';
    if (!moving && this.hipRad <= -0.50 && this.kneeRad >= 0.90) {
      stance = 'SEATED';
      reason = `Simulated seated geometry (hip ${(this.hipRad * 180 / Math.PI).toFixed(1)}°, knee ${(this.kneeRad * 180 / Math.PI).toFixed(1)}°)`;
    } else if (!moving && this.hipRad >= -0.32 && this.kneeRad <= 0.55) {
      stance = this.currentAction === 'McAction_DEFAULT' ? 'STRAIGHT_PASSIVE' : 'STANDING';
      reason = `Simulated upright standing (hip ${(this.hipRad * 180 / Math.PI).toFixed(1)}°, knee ${(this.kneeRad * 180 / Math.PI).toFixed(1)}°)`;
    }

    const actionCode = this.currentAction.replace(/^McAction_/, '');
    const seatedOk = stance === 'SEATED';
    const standingOk = stance === 'STANDING';

    return {
      connected: true,
      source: 'simulated',
      action: {
        currentAction: this.currentAction,
        rawAction: this.currentAction,
        extAction: actionCode === 'DEFAULT' ? '' : actionCode,
        actionCode,
        status: 'McActionStatus_RUNNING',
      },
      kinematics: {
        stance,
        standProgress: progress,
        reason,
        leftHipPitchRad: Number(this.hipRad.toFixed(4)),
        rightHipPitchRad: Number(this.hipRad.toFixed(4)),
        meanHipPitchRad: Number(this.hipRad.toFixed(4)),
        leftKneeRad: Number(this.kneeRad.toFixed(4)),
        rightKneeRad: Number(this.kneeRad.toFixed(4)),
        meanKneeRad: Number(this.kneeRad.toFixed(4)),
        asymmetryRad: 0,
        maxLegSpeedRadS: speed,
        maxLegEffortNm: stance === 'STANDING' ? 14.2 : 1.1,
      },
      heartbeat: {
        freshAgeSec: 0.1,
        isConnectable: true,
        smState: { curState: 'Manual', curStatus: 'SystemStatus_IN_READY' },
        mcHeartbeat: {
          workState: 'McWorkState_ENABLED',
          controlSource: 'ControlSource_MANUAL',
          robotInitState: 'McRobotInitState_SITTING',
        },
        bms: {
          percentage: this.batteryPct,
          voltageV: 49.4,
          currentA: -3.8,
          temperatureC: 29.5,
          isCharging: false,
        },
      },
      availableActions: [
        'DEFAULT',
        'PASSIVE_UPPER_BODY_JOINT_SERVO',
        'RL_STAND_UP',
        'RL_LOCOMOTION_DEFAULT',
        'RL_LOCOMOTION_ARM_EXT_JOINT_SERVO',
        'RL_SIT_DOWN',
      ],
      preflight: {
        readyForSeatedInit: seatedOk,
        readyForStand: Boolean(this.leaseId && this.initializedSeated && seatedOk),
        readyForStandingServo: standingOk,
        readyForSitDown: standingOk,
        blockers: [],
        seatedBlockers: seatedOk ? [] : [`Simulated stance is ${stance}, not SEATED`],
        warnings: ['Simulator dry-run mode — no physical robot commands are sent'],
      },
      sessionActive: Boolean(this.leaseId),
      initializedSeated: Boolean(this.leaseId && this.initializedSeated),
      dryValidated: true,
      lastStep: this.lastStep,
      note: this.note,
      clockMs: this.now(),
    };
  }

  async request(operation, args = {}) {
    this._advance();
    if (operation === 'state') return this._snapshot();
    if (operation === 'acquire') {
      if (this.leaseId) throw conflict('lease_held', 'Simulator posture lease is already active');
      this.leaseId = args.leaseId;
      this.expiresAt = this.now() + (args.ttlMs || TTL_MS);
      this.initializedSeated = false;
      this.lastStep = 'acquired';
      this.note = 'Simulator lease acquired — check Pre-Flight boxes to initialize';
      return this._snapshot();
    }
    if (operation === 'heartbeat') {
      if (!this.leaseId || args.leaseId !== this.leaseId) throw conflict('lease_required', 'Acquire posture lease first');
      this.expiresAt = this.now() + (args.ttlMs || TTL_MS);
      return { renewed: true };
    }
    if (operation === 'release') {
      this.leaseId = null;
      this.initializedSeated = false;
      this.note = 'Simulator posture lease released';
      return this._snapshot();
    }
    if (!this.leaseId || args.leaseId !== this.leaseId) {
      throw conflict('lease_required', 'Acquire posture lease before commanding');
    }
    const checklist = args.checklist || {};
    const snap = this._snapshot();
    const stance = snap.kinematics.stance;

    if (operation === 'init_seated') {
      if (!checklist.estopConfirmed) throw conflict('estop_unconfirmed', 'Confirm factory E-Stop in hand');
      if (!checklist.clearanceConfirmed) throw conflict('clearance_unconfirmed', 'Confirm front clearance');
      if (stance !== 'SEATED') throw conflict('preflight_refused', `Requires SEATED stance (current: ${stance})`);
      this.initializedSeated = true;
      this.lastStep = 'init_seated';
      this.note = 'Simulator seated initialization complete — hold Stand Up to rise';
      return this._snapshot();
    }

    if (operation === 'command_step') {
      const step = args.step;
      if (step === 'stand_up') {
        if (!this.initializedSeated) throw conflict('not_initialized', 'Complete Step 1 (Initialize Seated) first');
        if (!checklist.holdConfirmed) throw conflict('hold_required', 'Hold-to-Stand confirmation required');
        if (stance !== 'SEATED') throw conflict('stance_mismatch', `Requires SEATED stance (current: ${stance})`);
        this.currentAction = 'McAction_RL_STAND_UP';
        this._startTransition(-0.084, 0.253, 1800, 'McAction_RL_LOCOMOTION_DEFAULT');
        this.lastStep = 'stand_up';
        this.note = 'Simulator rising: RL_STAND_UP → RL_LOCOMOTION_DEFAULT';
        return this._snapshot();
      }
      if (step === 'seated_servo') {
        if (!this.initializedSeated) throw conflict('not_initialized', 'Complete Step 1 (Initialize Seated) first');
        if (stance !== 'SEATED') throw conflict('stance_mismatch', `Requires SEATED stance (current: ${stance})`);
        this.currentAction = 'McAction_PASSIVE_UPPER_BODY_JOINT_SERVO';
        this.lastStep = 'seated_servo';
        this.note = 'Simulator seated upper-body servo active (legs passive)';
        return this._snapshot();
      }
      if (step === 'standing_servo') {
        if (stance !== 'STANDING') throw conflict('stance_mismatch', `Requires STANDING stance (current: ${stance})`);
        this.currentAction = 'McAction_RL_LOCOMOTION_ARM_EXT_JOINT_SERVO';
        this.lastStep = 'standing_servo';
        this.note = 'Simulator standing demo servo active (head + voice + arms ready)';
        return this._snapshot();
      }
      if (step === 'balanced_stand') {
        if (stance !== 'STANDING') throw conflict('stance_mismatch', `Requires STANDING stance (current: ${stance})`);
        this.currentAction = 'McAction_RL_LOCOMOTION_DEFAULT';
        this.lastStep = 'balanced_stand';
        this.note = 'Simulator in balanced standing (RL_LOCOMOTION_DEFAULT)';
        return this._snapshot();
      }
      if (step === 'sit_down') {
        if (stance !== 'STANDING') throw conflict('stance_mismatch', `Requires STANDING stance (current: ${stance})`);
        if (!checklist.chairConfirmed) throw conflict('chair_unconfirmed', 'Confirm chair is positioned squarely behind Luka');
        this.currentAction = 'McAction_RL_SIT_DOWN';
        this._startTransition(-0.884, 1.370, 1800, 'McAction_RL_SIT_DOWN');
        this.lastStep = 'sit_down';
        this.note = 'Simulator sitting down onto chair (RL_SIT_DOWN)';
        return this._snapshot();
      }
      if (step === 'passive_standby') {
        if (stance !== 'SEATED') {
          throw conflict('unsafe_passive_transition', `Refusing passive standby (DEFAULT) while ${stance} — would collapse upright legs`);
        }
        this.currentAction = 'McAction_DEFAULT';
        this.lastStep = 'passive_standby';
        this.note = 'Simulator in seated passive standby (McAction_DEFAULT)';
        return this._snapshot();
      }
      throw badRequest(`Unknown posture step: ${step}`);
    }

    throw badRequest(`Unknown posture operation: ${operation}`);
  }

  async close() {
    this.leaseId = null;
  }
}

export class PostureController {
  constructor({
    hardwareTransport,
    simTransport = new SimulatedPostureTransport(),
    protocolPath = new URL('../../config/luka-posture-protocol.json', import.meta.url),
    allowPhysicalWrite = process.env.LUKA_ALLOW_POSTURE_WRITE === '1',
    defaultMode = 'hardware',
    now = Date.now,
  }) {
    this.hardwareTransport = hardwareTransport;
    this.simTransport = simTransport;
    this.protocolPath = protocolPath;
    this.allowPhysicalWrite = Boolean(allowPhysicalWrite);
    this.mode = defaultMode === 'sim' ? 'sim' : 'hardware';
    this.now = now;
    this.leases = new LeaseManager({ now, defaultTtlMs: TTL_MS, maxTtlMs: TTL_MS });
    this.stopLatch = new StopLatch({ now });
    this.snapshot = null;
    this.lastError = null;
    this.refreshing = null;
    this.chain = Promise.resolve();
    this.mutations = 0;
    this.ownedToken = null;
    this.commands = new Map();
    this.cancelVersion = 0;
    this.protocolCache = null;
  }

  get activeTransport() {
    return this.mode === 'sim' ? this.simTransport : this.hardwareTransport;
  }

  async loadProtocol() {
    try {
      const raw = await readFile(this.protocolPath, 'utf8');
      this.protocolCache = JSON.parse(raw);
    } catch {
      this.protocolCache = {
        schemaVersion: 1,
        verified: false,
        verificationNote: 'Protocol config missing or unreadable',
        minBatteryPct: 30,
        controlSource: 'ControlSource_MANUAL',
      };
    }
    return this.protocolCache;
  }

  view() {
    const lease = this.leases.get('luka-posture');
    const latch = this.stopLatch.state('luka-posture');
    const proto = this.protocolCache || { verified: false, minBatteryPct: 30 };
    const routeInfo = this.activeTransport?.routeInfo || { route: 'unknown', label: 'unknown' };
    return {
      ...(this.snapshot || { connected: false }),
      mode: this.mode,
      route: routeInfo,
      busy: this.mutations > 0,
      lastError: this.lastError,
      stopLatch: latch,
      writeGates: {
        allowPhysicalWrite: this.mode === 'sim' ? true : this.allowPhysicalWrite,
        protocolVerified: this.mode === 'sim' ? true : Boolean(proto.verified),
        physicalReady: this.mode === 'sim' ? true : (this.allowPhysicalWrite && Boolean(proto.verified)),
        controlSource: proto.controlSource || 'ControlSource_MANUAL',
        minBatteryPct: proto.minBatteryPct ?? 30,
        verificationNote: proto.verificationNote || null,
      },
      lease: lease ? { holder: lease.holder, expiresAt: lease.expiresAt, ttlMs: lease.ttlMs } : null,
      serverNow: this.now(),
    };
  }

  remember(state) {
    this.snapshot = { ...state, sampledAt: this.now() };
    this.lastError = null;
    return this.view();
  }

  async inspect() {
    await this.loadProtocol();
    if (this.snapshot && this.snapshot.mode === this.mode && (this.mutations || this.now() - this.snapshot.sampledAt < 250)) {
      return this.view();
    }
    if (!this.refreshing) {
      const proto = this.protocolCache;
      this.refreshing = this.activeTransport
        .request('state', {
          minBatteryPct: proto?.minBatteryPct ?? 30,
          kinematics: proto?.kinematics,
        })
        .then((state) => this.remember({ ...state, mode: this.mode }))
        .catch((err) => {
          this.lastError = { code: err.code || 'posture_unavailable', message: err.message };
          this.snapshot = { connected: false, mode: this.mode, sampledAt: this.now() };
          throw err;
        })
        .finally(() => { this.refreshing = null; });
    }
    return this.refreshing;
  }

  mutate(fn, queue = false) {
    if (this.mutations && !queue) {
      throw conflict('posture_busy', 'Wait for the current posture transition to finish');
    }
    this.mutations++;
    const run = this.chain.then(fn, fn).finally(() => { this.mutations--; });
    this.chain = run.catch(() => {});
    return run;
  }

  assertNotLatched() {
    const latch = this.stopLatch.state('luka-posture');
    if (latch.latched) {
      throw new GatewayError(
        423,
        'stop_latched',
        `Software stop is latched (${latch.reason}). Clear latch before initializing or moving Luka.`,
      );
    }
  }

  checkDeadline(deadlineMs) {
    if (!Number.isFinite(deadlineMs) || deadlineMs <= this.now() || deadlineMs > this.now() + 6000) {
      throw conflict('command_expired', 'Posture command expired; retry with fresh feedback');
    }
  }

  async setMode(nextMode) {
    if (!['hardware', 'sim'].includes(nextMode)) {
      throw badRequest('Mode must be "hardware" or "sim"');
    }
    if (nextMode === this.mode) return { state: await this.inspect().catch(() => this.view()) };
    this.cancelVersion++;
    return this.mutate(async () => {
      if (this.ownedToken) {
        await this.activeTransport.request('release', { leaseId: this.ownedToken }).catch(() => {});
        this.leases.revoke('luka-posture', 'mode_switch');
        this.ownedToken = null;
        this.commands.clear();
      }
      this.mode = nextMode;
      this.snapshot = null;
      this.lastError = null;
      await this.loadProtocol();
      try {
        const state = await this.activeTransport.request('state', {
          minBatteryPct: this.protocolCache?.minBatteryPct ?? 30,
          kinematics: this.protocolCache?.kinematics,
        });
        this.remember({ ...state, mode: this.mode });
      } catch (err) {
        this.lastError = { code: err.code || 'posture_unavailable', message: err.message };
      }
      return { state: this.view() };
    }, true);
  }

  async acquire(holder) {
    this.assertNotLatched();
    if (typeof holder !== 'string' || !holder.trim() || holder.length > 100) {
      throw badRequest('A controller holder ID is required');
    }
    await this.loadProtocol();
    return this.mutate(async () => {
      this.assertNotLatched();
      if (this.leases.get('luka-posture')) {
        throw conflict('lease_held', 'Another operator console already holds posture control');
      }
      const lease = this.leases.acquire('luka-posture', {
        holder,
        mode: this.mode === 'sim' ? 'simulate' : 'manual',
        capabilities: ['legs.posture'],
      });
      this.ownedToken = lease.leaseId;
      try {
        const state = await this.activeTransport.request('acquire', {
          leaseId: lease.leaseId,
          ttlMs: TTL_MS,
        });
        this.commands.clear();
        this.remember({ ...state, mode: this.mode });
        return { leaseId: lease.leaseId, state: this.view() };
      } catch (err) {
        this.leases.revoke('luka-posture', 'acquire_failed');
        this.ownedToken = null;
        throw err;
      }
    });
  }

  async heartbeat(leaseId) {
    this.assertNotLatched();
    this.leases.require('luka-posture', leaseId);
    await this.activeTransport.request('heartbeat', { leaseId, ttlMs: TTL_MS });
    this.leases.renew('luka-posture', leaseId);
    return { state: this.view() };
  }

  async release(leaseId) {
    if (!leaseId || leaseId !== this.ownedToken) {
      throw conflict('lease_mismatch', 'This console does not hold the posture lease');
    }
    this.cancelVersion++;
    return this.mutate(async () => {
      try {
        const state = await this.activeTransport.request('release', { leaseId });
        this.remember({ ...state, mode: this.mode });
      } finally {
        this.leases.revoke('luka-posture', 'released');
        this.ownedToken = null;
        this.commands.clear();
      }
      return { state: this.view() };
    }, true);
  }

  async initSeated({ leaseId, commandId, deadlineMs, estopConfirmed, clearanceConfirmed }) {
    this.assertNotLatched();
    this.leases.require('luka-posture', leaseId);
    if (typeof commandId !== 'string' || !commandId || commandId.length > 100) {
      throw badRequest('A commandId is required');
    }
    if (this.commands.has(commandId)) return this.commands.get(commandId);
    this.checkDeadline(deadlineMs);
    const protocol = await this.loadProtocol();
    const version = this.cancelVersion;

    const run = this.mutate(async () => {
      this.assertNotLatched();
      this.leases.require('luka-posture', leaseId);
      this.checkDeadline(deadlineMs);
      if (version !== this.cancelVersion) throw conflict('command_cancelled', 'Cancelled by release or stop');
      const state = await this.activeTransport.request('init_seated', {
        leaseId,
        deadlineMs,
        checklist: {
          estopConfirmed: estopConfirmed === true,
          clearanceConfirmed: clearanceConfirmed === true,
        },
        protocol,
        allowWrite: this.mode === 'sim' ? true : this.allowPhysicalWrite,
      });
      this.remember({ ...state, mode: this.mode });
      return { state: this.view() };
    });
    this.commands.set(commandId, run);
    if (this.commands.size > 64) this.commands.delete(this.commands.keys().next().value);
    return run;
  }

  async commandStep({ leaseId, commandId, deadlineMs, step, holdConfirmed, chairConfirmed }) {
    this.assertNotLatched();
    this.leases.require('luka-posture', leaseId);
    if (!VALID_STEPS.has(step)) {
      throw badRequest(`Invalid posture step "${step}"`);
    }
    if (typeof commandId !== 'string' || !commandId || commandId.length > 100) {
      throw badRequest('A commandId is required');
    }
    if (this.commands.has(commandId)) return this.commands.get(commandId);
    this.checkDeadline(deadlineMs);
    const protocol = await this.loadProtocol();
    const version = this.cancelVersion;

    const run = this.mutate(async () => {
      this.assertNotLatched();
      this.leases.require('luka-posture', leaseId);
      this.checkDeadline(deadlineMs);
      if (version !== this.cancelVersion) throw conflict('command_cancelled', 'Cancelled by release or stop');
      const state = await this.activeTransport.request('command_step', {
        leaseId,
        step,
        deadlineMs,
        checklist: {
          holdConfirmed: holdConfirmed === true,
          chairConfirmed: chairConfirmed === true,
        },
        protocol,
        allowWrite: this.mode === 'sim' ? true : this.allowPhysicalWrite,
      });
      this.remember({ ...state, mode: this.mode });
      return { state: this.view() };
    });
    this.commands.set(commandId, run);
    if (this.commands.size > 64) this.commands.delete(this.commands.keys().next().value);
    return run;
  }

  async softwareStop({ reason = 'operator software stop' } = {}) {
    this.cancelVersion++;
    const latch = this.stopLatch.latch('luka-posture', { reason: String(reason).slice(0, 140), actor: 'dashboard' });
    const token = this.ownedToken;
    this.ownedToken = null;
    this.leases.revoke('luka-posture', 'software_stop');
    this.commands.clear();
    if (token) {
      await this.activeTransport.request('release', { leaseId: token }).catch(() => {});
    }
    return {
      latched: true,
      certified: false,
      supported: false,
      delivered: false,
      latch,
      note: 'Software stop latched: posture lease revoked and further gateway commands blocked. Physical factory E-Stop remains the only certified emergency stop.',
      state: this.view(),
    };
  }

  async rearm({ confirm }) {
    const cleared = this.stopLatch.clear('luka-posture', { confirm, actor: 'dashboard' });
    return { ...cleared, state: this.view() };
  }

  async close() {
    if (this.ownedToken) {
      await this.activeTransport.request('release', { leaseId: this.ownedToken }).catch(() => {});
      this.ownedToken = null;
    }
    await Promise.all([
      this.hardwareTransport?.close?.().catch(() => {}),
      this.simTransport?.close?.().catch(() => {}),
    ]);
  }
}

export function createPostureHandler(controller) {
  return async (req, res, url) => {
    const send = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(body));
    };
    try {
      if (req.headers.origin) {
        let origin;
        try { origin = new URL(req.headers.origin); }
        catch { throw new GatewayError(403, 'origin_refused', 'Posture controls require the dashboard origin'); }
        if (origin.host !== req.headers.host || !['http:', 'https:'].includes(origin.protocol)) {
          throw new GatewayError(403, 'origin_refused', 'Posture controls must be used from this dashboard');
        }
      }
      if (req.headers['sec-fetch-site'] === 'cross-site') {
        throw new GatewayError(403, 'origin_refused', 'Posture controls require same-origin requests');
      }

      if (req.method === 'GET' && url.pathname === '/posture/state') {
        try {
          const state = await controller.inspect();
          return send(200, { ok: true, state });
        } catch (err) {
          // Still return 200 with connected:false + writeGates + mode so UI can render diagnostics or switch to sim
          return send(200, {
            ok: true,
            state: controller.view(),
            warning: { code: err.code || 'posture_unavailable', message: err.message },
          });
        }
      }

      const routes = {
        '/posture/mode': ['mode'],
        '/posture/acquire': ['holder'],
        '/posture/heartbeat': ['leaseId'],
        '/posture/release': ['leaseId'],
        '/posture/init-seated': ['leaseId', 'commandId', 'deadlineMs', 'estopConfirmed', 'clearanceConfirmed'],
        '/posture/step': ['leaseId', 'commandId', 'deadlineMs', 'step', 'holdConfirmed', 'chairConfirmed'],
        '/posture/stop': ['reason'],
        '/posture/rearm': ['confirm'],
      };

      if (req.method !== 'POST' || !Object.hasOwn(routes, url.pathname)) {
        throw new GatewayError(404, 'not_found', 'Posture route not found');
      }
      if (req.headers['content-type']?.split(';')[0].trim() !== 'application/json') {
        throw new GatewayError(415, 'json_required', 'Posture controls require JSON');
      }

      let text = '';
      for await (const chunk of req) {
        text += chunk.toString('utf8');
        if (text.length > 8192) throw badRequest('Posture request body too large');
      }
      let body;
      try { body = text ? JSON.parse(text) : {}; }
      catch { throw badRequest('Invalid posture JSON'); }
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw badRequest('Posture request must be a JSON object');
      }
      const allowed = routes[url.pathname];
      if (Object.keys(body).some((k) => !allowed.includes(k))) {
        throw badRequest('Unknown field in posture request');
      }

      let result;
      if (url.pathname === '/posture/mode') result = await controller.setMode(body.mode);
      else if (url.pathname === '/posture/acquire') result = await controller.acquire(body.holder);
      else if (url.pathname === '/posture/heartbeat') result = await controller.heartbeat(body.leaseId);
      else if (url.pathname === '/posture/release') result = await controller.release(body.leaseId);
      else if (url.pathname === '/posture/init-seated') result = await controller.initSeated(body);
      else if (url.pathname === '/posture/step') result = await controller.commandStep(body);
      else if (url.pathname === '/posture/stop') result = await controller.softwareStop(body);
      else if (url.pathname === '/posture/rearm') result = await controller.rearm(body);

      return send(200, { ok: true, ...result });
    } catch (error) {
      return send(error.status || 503, {
        ok: false,
        error: {
          code: error.code || 'posture_unavailable',
          message: error.message,
        },
      });
    }
  };
}
