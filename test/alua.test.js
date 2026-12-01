'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { AluaSimulator, ACCESS } = require('../src/alua');

function baseConfig(overrides = {}) {
  return {
    implicitDelay: 5,
    explicitDelay: 12,
    retry: true,
    tpgs: [
      { id: 'tpg1', state: ACCESS.ACTIVE_OPTIMIZED, preferred: true },
      { id: 'tpg2', state: ACCESS.STANDBY },
    ],
    paths: [
      { id: 'path1', tpg: 'tpg1' },
      { id: 'path2', tpg: 'tpg2' },
    ],
    ...overrides,
  };
}

test('implicit TPGS switchover: failover time, error path, recovery order', () => {
  const sim = new AluaSimulator(baseConfig());
  const report = sim.run([
    { type: 'io', t: 1, id: 'io-1' },
    { type: 'failover', t: 10, mode: 'implicit', from: 'tpg1', to: 'tpg2' },
    { type: 'io', t: 11, id: 'io-2', path: 'path1' }, // initiator still uses old path
    { type: 'io', t: 16, id: 'io-3' },
  ]);

  assert.equal(report.failovers.length, 1);
  assert.equal(report.failovers[0].mode, 'implicit');
  assert.equal(report.failovers[0].failoverTime, 5); // tpg2 optimized at t=15
  assert.ok(report.errorPaths.includes('path1'));
  assert.deepEqual(report.recoveryOrder, ['path2']);
  assert.equal(report.errors.find((e) => e.io === 'io-2').reason, 'path-unavailable');
  // path1 usable [0,10), unusable afterwards; path2 unusable until t=15
  assert.deepEqual(report.pathAvailability.path1, [
    { from: 0, to: 10, usable: true },
    { from: 10, to: 16, usable: false },
  ]);
  assert.deepEqual(report.pathAvailability.path2, [
    { from: 0, to: 15, usable: false },
    { from: 15, to: 16, usable: true },
  ]);
});

test('explicit TPGS switchover uses the explicit (SET TARGET PORT GROUPS) delay', () => {
  const sim = new AluaSimulator(baseConfig());
  const report = sim.run([
    { type: 'failover', t: 10, mode: 'explicit', from: 'tpg1', to: 'tpg2' },
    { type: 'io', t: 25, id: 'io-1' },
  ]);

  assert.equal(report.failovers[0].mode, 'explicit');
  assert.equal(report.failovers[0].failoverTime, 12); // tpg2 optimized at t=22
  assert.deepEqual(report.recoveryOrder, ['path2']);
});

test('path recovery: paths rejoin in recovery order', () => {
  const sim = new AluaSimulator(
    baseConfig({
      tpgs: [
        { id: 'tpg1', state: ACCESS.ACTIVE_OPTIMIZED, preferred: true },
        { id: 'tpg2', state: ACCESS.ACTIVE_NON_OPTIMIZED },
      ],
    }),
  );
  const report = sim.run([
    { type: 'pathState', t: 5, path: 'path1', state: 'down' },
    { type: 'pathState', t: 8, path: 'path2', state: 'down' },
    { type: 'pathState', t: 20, path: 'path1', state: 'up' },
    { type: 'pathState', t: 25, path: 'path2', state: 'up' },
  ]);

  assert.deepEqual(report.recoveryOrder, ['path1', 'path2']);
  assert.deepEqual(report.pathAvailability.path1, [
    { from: 0, to: 5, usable: true },
    { from: 5, to: 20, usable: false },
    { from: 20, to: 25, usable: true },
  ]);
});

test('late old-state report is ignored as stale', () => {
  const sim = new AluaSimulator(baseConfig());
  const report = sim.run([
    { type: 'tpgState', t: 10, tpg: 'tpg1', state: ACCESS.UNAVAILABLE, seq: 2 },
    { type: 'tpgState', t: 12, tpg: 'tpg1', state: ACCESS.ACTIVE_OPTIMIZED, seq: 1 }, // late, stale
    { type: 'io', t: 13, id: 'io-1', path: 'path1' },
  ]);

  assert.equal(report.staleStates.length, 1);
  assert.deepEqual(report.staleStates[0], {
    t: 12,
    tpg: 'tpg1',
    state: ACCESS.ACTIVE_OPTIMIZED,
    seq: 1,
  });
  // tpg1 must stay unavailable: the stale report did not roll it back
  assert.ok(report.errorPaths.includes('path1'));
  assert.equal(report.errors[0].reason, 'path-unavailable');
});

test('I/O on a non-optimized path while an optimized path exists is a violation', () => {
  const sim = new AluaSimulator(
    baseConfig({
      tpgs: [
        { id: 'tpg1', state: ACCESS.ACTIVE_OPTIMIZED, preferred: true },
        { id: 'tpg2', state: ACCESS.ACTIVE_NON_OPTIMIZED },
      ],
    }),
  );
  const report = sim.run([
    { type: 'io', t: 1, id: 'io-1', path: 'path2' }, // misbehaving initiator
  ]);

  assert.equal(report.errors.length, 0); // ALUA allows it, I/O completes
  assert.equal(report.violations.length, 1);
  assert.equal(report.violations[0].reason, 'io-on-non-optimized-path');
  assert.equal(report.violations[0].path, 'path2');
});

test('partial I/O completion after retry is reported as a duplicate', () => {
  const sim = new AluaSimulator(
    baseConfig({
      tpgs: [
        { id: 'tpg1', state: ACCESS.ACTIVE_OPTIMIZED, preferred: true },
        { id: 'tpg2', state: ACCESS.ACTIVE_NON_OPTIMIZED },
      ],
    }),
  );
  const report = sim.run([
    { type: 'io', t: 0, id: 'io-1', duration: 10 }, // pending on path1
    { type: 'pathState', t: 5, path: 'path1', state: 'down' }, // fails mid-I/O, retried on path2
    { type: 'ioComplete', t: 6, id: 'io-1', path: 'path1' }, // old path completes late
  ]);

  assert.equal(report.errors.length, 1);
  assert.equal(report.errors[0].reason, 'path-failed-mid-io');
  assert.equal(report.duplicates.length, 1);
  assert.deepEqual(report.duplicates[0], { t: 6, io: 'io-1', paths: ['path1', 'path2'] });
});

test('failover counts I/O errors that occur during the switch window', () => {
  const sim = new AluaSimulator(baseConfig());
  const report = sim.run([
    { type: 'failover', t: 10, mode: 'implicit', from: 'tpg1', to: 'tpg2' },
    { type: 'io', t: 11, id: 'io-1', path: 'path1' },
    { type: 'io', t: 12, id: 'io-2', path: 'path1' },
  ]);

  assert.equal(report.failovers[0].ioErrors, 2);
  assert.equal(report.failovers[0].failoverTime, 5);
});
