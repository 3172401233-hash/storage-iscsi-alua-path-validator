'use strict';

// ALUA access states (SPC-4 asymmetric logical unit access).
const ACCESS = Object.freeze({
  ACTIVE_OPTIMIZED: 'active_optimized',
  ACTIVE_NON_OPTIMIZED: 'active_non_optimized',
  STANDBY: 'standby',
  UNAVAILABLE: 'unavailable',
  OFFLINE: 'offline',
  TRANSITIONING: 'transitioning',
});

const USABLE_STATES = new Set([
  ACCESS.ACTIVE_OPTIMIZED,
  ACCESS.ACTIVE_NON_OPTIMIZED,
]);

/**
 * Event-driven ALUA multipath simulator.
 *
 * Pure in-memory model: no iSCSI session, no SCSI commands, no kernel
 * device-mapper interaction. It consumes a scenario (target port groups,
 * initiator paths, I/O submissions and switchover events) and computes
 * per-path availability, failover timing and I/O anomalies.
 */
class AluaSimulator {
  /**
   * @param {object} config
   * @param {Array<{id:string,state:string,preferred?:boolean}>} config.tpgs
   * @param {Array<{id:string,tpg:string,state?:string}>} config.paths
   * @param {number} [config.implicitDelay] time for target-driven (implicit) failover
   * @param {number} [config.explicitDelay] time for initiator-driven (explicit, SET TARGET PORT GROUPS) failover
   * @param {boolean} [config.retry] retry failed I/O on another path
   */
  constructor(config) {
    if (!config || !Array.isArray(config.tpgs) || !Array.isArray(config.paths)) {
      throw new Error('config requires tpgs[] and paths[]');
    }
    this.implicitDelay = config.implicitDelay ?? 5;
    this.explicitDelay = config.explicitDelay ?? 10;
    this.retryEnabled = config.retry ?? true;

    this.tpgs = new Map();
    for (const t of config.tpgs) {
      this._assertAccessState(t.state);
      this.tpgs.set(t.id, {
        id: t.id,
        state: t.state,
        preferred: Boolean(t.preferred),
        seq: 0, // last applied state sequence; late (older) reports are stale
      });
    }
    this.paths = new Map();
    for (const p of config.paths) {
      if (!this.tpgs.has(p.tpg)) throw new Error(`path ${p.id} references unknown tpg ${p.tpg}`);
      this.paths.set(p.id, { id: p.id, tpg: p.tpg, state: p.state ?? 'up' });
    }

    this.now = 0;
    this.ios = new Map(); // id -> {id, attempts:[{path,submittedAt,status}], status}
    this.queue = []; // pending events, sorted by (t, insertion order)
    this.insertion = 0;
    this.openFailover = null;

    this.report = {
      errors: [], // {t, io, path, reason}
      errorPaths: [], // unique path ids that saw I/O errors
      duplicates: [], // {t, io, paths}
      violations: [], // {t, io, path, reason} e.g. I/O on non-optimized path while optimized exists
      staleStates: [], // {t, tpg, state, seq} late old-state reports that were ignored
      recoveryOrder: [], // path ids in the order they became usable (after t=0)
      failovers: [], // {t, mode, from, to, failoverTime, ioErrors}
      transitions: [], // {t, path, usable}
    };

    this._usable = new Set();
    for (const p of this.paths.values()) {
      if (this._isUsable(p)) this._usable.add(p.id);
    }
  }

  _assertAccessState(state) {
    if (!Object.values(ACCESS).includes(state)) {
      throw new Error(`unknown ALUA access state: ${state}`);
    }
  }

  _isUsable(path) {
    return path.state === 'up' && USABLE_STATES.has(this.tpgs.get(path.tpg).state);
  }

  _isOptimized(path) {
    return path.state === 'up' && this.tpgs.get(path.tpg).state === ACCESS.ACTIVE_OPTIMIZED;
  }

  /** Pick the best path: optimized+preferred, then optimized, then non-optimized. */
  _pickPath(exclude = new Set()) {
    const candidates = [...this.paths.values()].filter(
      (p) => this._isUsable(p) && !exclude.has(p.id),
    );
    if (candidates.length === 0) return null;
    const score = (p) => {
      const tpg = this.tpgs.get(p.tpg);
      return (tpg.state === ACCESS.ACTIVE_OPTIMIZED ? 2 : 0) + (tpg.preferred ? 1 : 0);
    };
    candidates.sort((a, b) => score(b) - score(a) || a.id.localeCompare(b.id));
    return candidates[0].id;
  }

  _refreshUsability(t) {
    for (const p of this.paths.values()) {
      const usable = this._isUsable(p);
      const was = this._usable.has(p.id);
      if (usable === was) continue;
      if (usable) {
        this._usable.add(p.id);
        if (!this.report.recoveryOrder.includes(p.id)) {
          this.report.recoveryOrder.push(p.id);
        }
      } else {
        this._usable.delete(p.id);
      }
      this.report.transitions.push({ t, path: p.id, usable });
    }
    if (this.openFailover && this.openFailover.failoverTime === null) {
      const hasOptimized = [...this.paths.values()].some((p) => this._isOptimized(p));
      if (hasOptimized) {
        this.openFailover.failoverTime = t - this.openFailover.t;
      }
    }
  }

  _setTpgState(tpgId, state, t) {
    const tpg = this.tpgs.get(tpgId);
    tpg.state = state;
    tpg.seq += 1; // internally applied changes invalidate older external reports
    this._refreshUsability(t);
  }

  _recordError(t, ioId, pathId, reason) {
    this.report.errors.push({ t, io: ioId, path: pathId, reason });
    if (pathId && !this.report.errorPaths.includes(pathId)) {
      this.report.errorPaths.push(pathId);
    }
    if (this.openFailover && this.openFailover.failoverTime === null) {
      this.openFailover.ioErrors += 1;
    }
  }

  _getIo(id) {
    if (!this.ios.has(id)) this.ios.set(id, { id, attempts: [], status: 'pending' });
    return this.ios.get(id);
  }

  _failAttempt(t, io, attempt, reason) {
    attempt.status = 'failed';
    this._recordError(t, io.id, attempt.path, reason);
    if (!this.retryEnabled) {
      io.status = 'failed';
      return;
    }
    const tried = new Set(io.attempts.map((a) => a.path));
    const next = this._pickPath(tried);
    if (next === null) {
      io.status = 'failed';
      return;
    }
    this._submitOnPath(t, io, next, 0);
  }

  _submitOnPath(t, io, pathId, duration) {
    const attempt = { path: pathId, submittedAt: t, status: 'pending' };
    io.attempts.push(attempt);
    const path = this.paths.get(pathId);
    if (!path || !this._isUsable(path)) {
      this._failAttempt(t, io, attempt, path ? 'path-unavailable' : 'unknown-path');
      return;
    }
    // Initiator sending I/O down a non-optimized path while an optimized
    // path exists: allowed by ALUA but flagged as a policy violation.
    if (this.tpgs.get(path.tpg).state === ACCESS.ACTIVE_NON_OPTIMIZED) {
      const optimizedExists = [...this.paths.values()].some((p) => this._isOptimized(p));
      if (optimizedExists) {
        this.report.violations.push({
          t,
          io: io.id,
          path: pathId,
          reason: 'io-on-non-optimized-path',
        });
      }
    }
    if (duration <= 0) {
      attempt.status = 'completed';
      io.status = 'completed';
    } else {
      this._push({ type: '_ioDone', t: t + duration, io: io.id, attempt });
    }
  }

  _submitIo(ev) {
    const io = this._getIo(ev.id);
    io.status = 'pending';
    const pathId = ev.path ?? this._pickPath();
    if (pathId === null) {
      this._recordError(ev.t, io.id, null, 'no-path-available');
      io.status = 'failed';
      return;
    }
    this._submitOnPath(ev.t, io, pathId, ev.duration ?? 0);
  }

  _failPendingOnUnusable(t) {
    for (const io of this.ios.values()) {
      for (const attempt of io.attempts) {
        if (attempt.status !== 'pending') continue;
        const path = this.paths.get(attempt.path);
        if (!path || this._isUsable(path)) continue;
        this._failAttempt(t, io, attempt, 'path-failed-mid-io');
      }
    }
  }

  _handleFailover(ev) {
    const rec = {
      t: ev.t,
      mode: ev.mode,
      from: ev.from,
      to: ev.to,
      failoverTime: null,
      ioErrors: 0,
    };
    this.report.failovers.push(rec);
    this.openFailover = rec;
    // Old group drops immediately; new group comes up after the mode-specific
    // delay (implicit: target transitions on its own; explicit: initiator
    // must issue SET TARGET PORT GROUPS first).
    this._setTpgState(ev.from, ACCESS.UNAVAILABLE, ev.t);
    this._failPendingOnUnusable(ev.t);
    const delay = ev.mode === 'explicit' ? this.explicitDelay : this.implicitDelay;
    this._push({
      type: '_tpgState',
      t: ev.t + delay,
      tpg: ev.to,
      state: ACCESS.ACTIVE_OPTIMIZED,
      failover: rec,
    });
  }

  _handleTpgState(ev) {
    const tpg = this.tpgs.get(ev.tpg);
    if (!tpg) throw new Error(`unknown tpg ${ev.tpg}`);
    // Late old-state report: a sequence number at or below the last applied
    // one is stale and must not roll the group back.
    if (ev.seq !== undefined && ev.seq <= tpg.seq) {
      this.report.staleStates.push({ t: ev.t, tpg: ev.tpg, state: ev.state, seq: ev.seq });
      return;
    }
    this._assertAccessState(ev.state);
    tpg.state = ev.state;
    if (ev.seq !== undefined) tpg.seq = ev.seq;
    else tpg.seq += 1;
    this._refreshUsability(ev.t);
    this._failPendingOnUnusable(ev.t);
  }

  _handlePathState(ev) {
    const path = this.paths.get(ev.path);
    if (!path) throw new Error(`unknown path ${ev.path}`);
    path.state = ev.state;
    this._refreshUsability(ev.t);
    this._failPendingOnUnusable(ev.t);
  }

  _handleIoDone(ev) {
    const io = this.ios.get(ev.io);
    if (!io || ev.attempt.status !== 'pending') return;
    const path = this.paths.get(ev.attempt.path);
    if (!path || !this._isUsable(path)) return; // already failed at state-change time
    ev.attempt.status = 'completed';
    io.status = 'completed';
  }

  _handleIoComplete(ev) {
    // A completion arriving from the target for an I/O the initiator has
    // already finished elsewhere (or given up on) is a duplicate.
    const io = this.ios.get(ev.id);
    if (!io) return;
    const completedElsewhere = io.attempts.some(
      (a) => a.status === 'completed' && a.path !== ev.path,
    );
    const alreadyDoneHere = io.attempts.some(
      (a) => a.status === 'completed' && a.path === ev.path,
    );
    if (alreadyDoneHere) return;
    const attempt = io.attempts.find((a) => a.path === ev.path);
    if (attempt) attempt.status = 'completed';
    if (completedElsewhere) {
      const paths = [...new Set(io.attempts.map((a) => a.path))];
      this.report.duplicates.push({ t: ev.t, io: ev.id, paths });
    }
    if (io.status !== 'completed') io.status = 'completed';
  }

  _push(ev) {
    ev._order = this.insertion++;
    this.queue.push(ev);
  }

  _dispatch(ev) {
    this.now = ev.t;
    switch (ev.type) {
      case 'io': return this._submitIo(ev);
      case 'tpgState': return this._handleTpgState(ev);
      case 'pathState': return this._handlePathState(ev);
      case 'failover': return this._handleFailover(ev);
      case 'ioComplete': return this._handleIoComplete(ev);
      case '_tpgState': {
        this._setTpgState(ev.tpg, ev.state, ev.t);
        this._failPendingOnUnusable(ev.t);
        return;
      }
      case '_ioDone': return this._handleIoDone(ev);
      default: throw new Error(`unknown event type ${ev.type}`);
    }
  }

  /** Run a scenario event list and return the analysis report. */
  run(events) {
    for (const ev of events) this._push({ ...ev });
    while (this.queue.length > 0) {
      this.queue.sort((a, b) => a.t - b.t || a._order - b._order);
      this._dispatch(this.queue.shift());
    }
    return this._finalize();
  }

  _finalize() {
    const end = this.now;
    const availability = {};
    for (const p of this.paths.keys()) {
      const transitions = this.report.transitions.filter((tr) => tr.path === p);
      const initiallyUsable = transitions.length === 0
        ? this._usable.has(p)
        : !transitions[0].usable;
      const intervals = [];
      let cursor = 0;
      let state = initiallyUsable;
      for (const tr of transitions) {
        intervals.push({ from: cursor, to: tr.t, usable: state });
        cursor = tr.t;
        state = tr.usable;
      }
      intervals.push({ from: cursor, to: end, usable: state });
      availability[p] = intervals;
    }
    return { ...this.report, pathAvailability: availability, simulatedUntil: end };
  }
}

module.exports = { AluaSimulator, ACCESS, USABLE_STATES };
