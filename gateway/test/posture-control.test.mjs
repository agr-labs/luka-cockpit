import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { writeFile, unlink } from 'node:fs/promises';
import {
  PostureController,
  SimulatedPostureTransport,
  createPostureHandler,
  resolveAdaptiveOrinSshArgs,
} from '../lib/posture-control.mjs';

async function withServer(controller, fn) {
  const handler = createPostureHandler(controller);
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, `http://${req.headers.host}`);
    handler(req, res, url);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  try {
    await fn(base);
  } finally {
    await controller.close();
    await new Promise((resolve) => server.close(resolve));
  }
}

async function post(base, path, body, extraHeaders = {}) {
  const res = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...extraHeaders },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

test('adaptive SSH routing selects direct Orin AP when 192.168.88.88 is reachable', async () => {
  const direct = await resolveAdaptiveOrinSshArgs({
    sshKey: '/tmp/fake_key',
    jump: 'agi@192.168.1.46',
    target: 'agi@192.168.100.110',
    probe: async () => true,
  });
  assert.equal(direct.route, 'direct-orin-ap');
  assert.equal(direct.args.at(-1), 'agi@192.168.88.88');
  assert.ok(!direct.args.some((a) => a.includes('ProxyCommand')));

  const jumped = await resolveAdaptiveOrinSshArgs({
    sshKey: '/tmp/fake_key',
    jump: 'agi@192.168.4.152',
    target: 'agi@192.168.100.110',
    probe: async () => false,
  });
  assert.equal(jumped.route, 'x86-lan-jump');
  assert.equal(jumped.args.at(-1), 'agi@192.168.100.110');
  assert.ok(jumped.args.some((a) => a.includes('ProxyCommand') && a.includes('192.168.4.152')));
});

test('simulator posture lifecycle enforces checklist, hold-to-stand, anti-collapse, and stop latch', async () => {
  let clock = 1_700_000_000_000;
  const sim = new SimulatedPostureTransport({ now: () => clock });
  const controller = new PostureController({
    hardwareTransport: sim,
    simTransport: sim,
    defaultMode: 'sim',
    now: () => clock,
  });

  await withServer(controller, async (base) => {
    // Rejects cross-site origin
    const cross = await post(base, '/posture/acquire', { holder: 'op-1' }, { Origin: 'http://evil.example' });
    assert.equal(cross.status, 403);

    // Initial state is SEATED in McAction_DEFAULT
    const s0 = await (await fetch(`${base}/posture/state`)).json();
    assert.equal(s0.ok, true);
    assert.equal(s0.state.kinematics.stance, 'SEATED');
    assert.equal(s0.state.action.actionCode, 'DEFAULT');

    // Acquire lease
    const acq = await post(base, '/posture/acquire', { holder: 'operator-demo' });
    assert.equal(acq.status, 200);
    const leaseId = acq.body.leaseId;

    // Refuses stand_up before init_seated
    const earlyStand = await post(base, '/posture/step', {
      leaseId,
      commandId: 'cmd-early',
      deadlineMs: clock + 2500,
      step: 'stand_up',
      holdConfirmed: true,
    });
    assert.equal(earlyStand.status, 409);
    assert.equal(earlyStand.body.error.code, 'not_initialized');

    // Refuses init_seated without E-Stop confirmation
    const noEstop = await post(base, '/posture/init-seated', {
      leaseId,
      commandId: 'cmd-init-no-estop',
      deadlineMs: clock + 2500,
      estopConfirmed: false,
      clearanceConfirmed: true,
    });
    assert.equal(noEstop.status, 409);
    assert.equal(noEstop.body.error.code, 'estop_unconfirmed');

    // Succeeds init_seated with full checklist
    const initOk = await post(base, '/posture/init-seated', {
      leaseId,
      commandId: 'cmd-init-ok',
      deadlineMs: clock + 2500,
      estopConfirmed: true,
      clearanceConfirmed: true,
    });
    assert.equal(initOk.status, 200);
    assert.equal(initOk.body.state.initializedSeated, true);

    // Stand up -> advance simulated clock 2 seconds -> STANDING in RL_LOCOMOTION_DEFAULT
    const standStart = await post(base, '/posture/step', {
      leaseId,
      commandId: 'cmd-stand',
      deadlineMs: clock + 2500,
      step: 'stand_up',
      holdConfirmed: true,
    });
    assert.equal(standStart.status, 200);
    clock += 2200;

    const stood = await (await fetch(`${base}/posture/state`)).json();
    assert.equal(stood.state.kinematics.stance, 'STANDING');
    assert.equal(stood.state.action.actionCode, 'RL_LOCOMOTION_DEFAULT');

    // CRITICAL: Refuses passive_standby while standing!
    const collapseAttempt = await post(base, '/posture/step', {
      leaseId,
      commandId: 'cmd-collapse',
      deadlineMs: clock + 2500,
      step: 'passive_standby',
    });
    assert.equal(collapseAttempt.status, 409);
    assert.equal(collapseAttempt.body.error.code, 'unsafe_passive_transition');

    // Enable standing demo servo
    const servo = await post(base, '/posture/step', {
      leaseId,
      commandId: 'cmd-servo',
      deadlineMs: clock + 2500,
      step: 'standing_servo',
    });
    assert.equal(servo.status, 200);
    assert.equal(servo.body.state.action.actionCode, 'RL_LOCOMOTION_ARM_EXT_JOINT_SERVO');

    // Sit down requires chairConfirmed
    const sitNoChair = await post(base, '/posture/step', {
      leaseId,
      commandId: 'cmd-sit-nochair',
      deadlineMs: clock + 2500,
      step: 'sit_down',
      chairConfirmed: false,
    });
    assert.equal(sitNoChair.status, 409);
    assert.equal(sitNoChair.body.error.code, 'chair_unconfirmed');

    const sitOk = await post(base, '/posture/step', {
      leaseId,
      commandId: 'cmd-sit-ok',
      deadlineMs: clock + 2500,
      step: 'sit_down',
      chairConfirmed: true,
    });
    assert.equal(sitOk.status, 200);
    clock += 2200;

    // Now seated again -> passive_standby allowed
    const passiveOk = await post(base, '/posture/step', {
      leaseId,
      commandId: 'cmd-passive-ok',
      deadlineMs: clock + 2500,
      step: 'passive_standby',
    });
    assert.equal(passiveOk.status, 200);
    assert.equal(passiveOk.body.state.action.actionCode, 'DEFAULT');

    // Software stop latches & revokes lease with honest certified:false
    const stopped = await post(base, '/posture/stop', { reason: 'operator drill' });
    assert.equal(stopped.status, 200);
    assert.equal(stopped.body.certified, false);
    assert.equal(stopped.body.latched, true);

    const blockedAcquire = await post(base, '/posture/acquire', { holder: 'operator-demo' });
    assert.equal(blockedAcquire.status, 423);
    assert.equal(blockedAcquire.body.error.code, 'stop_latched');

    const rearmed = await post(base, '/posture/rearm', { confirm: 'rearm' });
    assert.equal(rearmed.status, 200);
    assert.equal(rearmed.body.latched, false);
  });
});

test('hardware mode exposes double write-gate state honestly and revokes lease on mode switch', async () => {
  const protoFile = `/tmp/test-posture-proto-${process.pid}.json`;
  await writeFile(protoFile, JSON.stringify({ verified: false, minBatteryPct: 35, controlSource: 'ControlSource_MANUAL' }));
  try {
    const fakeHw = {
      routeInfo: { route: 'direct-orin-ap', label: 'agi@192.168.88.88' },
      released: 0,
      async request(op) {
        if (op === 'release') this.released++;
        return {
          connected: true,
          source: 'measured',
          action: { currentAction: 'McAction_DEFAULT', actionCode: 'DEFAULT', status: 'McActionStatus_RUNNING' },
          kinematics: { stance: 'SEATED', standProgress: 0, reason: 'Seated' },
          preflight: { readyForSeatedInit: true, blockers: [], seatedBlockers: [], warnings: [] },
        };
      },
      async close() {},
    };
    const controller = new PostureController({
      hardwareTransport: fakeHw,
      protocolPath: protoFile,
      allowPhysicalWrite: false,
      defaultMode: 'hardware',
    });
    const acq = await controller.acquire('op-hw');
    assert.equal(acq.state.writeGates.allowPhysicalWrite, false);
    assert.equal(acq.state.writeGates.protocolVerified, false);
    assert.equal(acq.state.writeGates.physicalReady, false);
    assert.equal(acq.state.writeGates.minBatteryPct, 35);

    const switched = await controller.setMode('sim');
    assert.equal(fakeHw.released, 1);
    assert.equal(switched.state.mode, 'sim');
    assert.equal(switched.state.lease, null);
    assert.equal(switched.state.writeGates.physicalReady, true);
    await controller.close();
  } finally {
    await unlink(protoFile).catch(() => {});
  }
});
