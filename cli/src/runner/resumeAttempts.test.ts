import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ResumeAttemptStore } from './resumeAttempts';

describe('ResumeAttemptStore', () => {
  const dirs: string[] = [];
  const makeFilePath = () => {
    const dir = mkdtempSync(join(tmpdir(), 'hapi-resume-attempts-'));
    dirs.push(dir);
    return join(dir, 'runner.state.json.resume-attempts.json');
  };

  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fences unseen attempts on disk and blocks delayed spawns across runner restarts', () => {
    const filePath = makeFilePath();
    const store1 = new ResumeAttemptStore({
      filePath,
      probeGeneration: () => 'exited',
      isProcessAlive: () => false,
    });

    // Hub crashed before dispatching attempt-1; probe fences it and reports never_started.
    expect(store1.checkAttempt('attempt-1', 'session-1')).toBe('never_started');
    expect(store1.beginAttempt('attempt-1', 'session-1')).toBe(false);
    expect(store1.markSpawning('attempt-1')).toBe(false);

    // Fence survives runner restart so a delayed SpawnHappySession can never launch it.
    const store2 = new ResumeAttemptStore({
      filePath,
      probeGeneration: () => 'exited',
      isProcessAlive: () => false,
    });
    expect(store2.checkAttempt('attempt-1', 'session-1')).toBe('never_started');
    expect(store2.beginAttempt('attempt-1', 'session-1')).toBe(false);
  });

  it('reports starting and live children non-destructively, then ended after child exit', () => {
    const filePath = makeFilePath();
    let pidAlive = true;
    const store = new ResumeAttemptStore({
      filePath,
      probeGeneration: () => (pidAlive ? 'verified' : 'exited'),
      isProcessAlive: () => pidAlive,
    });

    expect(store.beginAttempt('attempt-live', 'session-1')).toBe(true);
    // In-flight pre-exec is reported as running without killing or fencing.
    expect(store.checkAttempt('attempt-live', 'session-1')).toBe('running');
    expect(store.markSpawning('attempt-live')).toBe(true);
    expect(store.checkAttempt('attempt-live', 'session-1')).toBe('running');

    store.markStarted('attempt-live', {
      pid: 4242,
      processStartMarker: 'marker-4242',
      bootId: 'boot-1',
    });
    expect(store.checkAttempt('attempt-live', 'session-1')).toBe('running');

    // Once the child exits (observed via onChildExited/stop), probe reports ended.
    pidAlive = false;
    store.markEndedByPid(4242);
    expect(store.checkAttempt('attempt-live', 'session-1')).toBe('ended');
  });

  it('recovers live, quarantined, exited, and mid-exec attempts across runner restarts', () => {
    const filePath = makeFilePath();
    let liveGen: 'verified' | 'quarantined' | 'exited' = 'verified';
    let quarantinedGen: 'verified' | 'quarantined' | 'exited' = 'quarantined';
    const store1 = new ResumeAttemptStore({
      filePath,
      probeGeneration: (pid) => (pid === 1001 ? liveGen : pid === 1002 ? quarantinedGen : 'exited'),
      isProcessAlive: (pid) => pid === 1001 || pid === 1002,
    });

    // 1. Live child persisted with marker
    expect(store1.beginAttempt('a-live', 's-1')).toBe(true);
    expect(store1.markSpawning('a-live')).toBe(true);
    store1.markStarted('a-live', { pid: 1001, processStartMarker: 'm-1001', bootId: 'b-1' });

    // 2. Quarantined child (live PID, marker check inconclusive)
    expect(store1.beginAttempt('a-quar', 's-2')).toBe(true);
    expect(store1.markSpawning('a-quar')).toBe(true);
    store1.markStarted('a-quar', { pid: 1002, processStartMarker: 'm-1002', bootId: 'b-1' });

    // 3. Crashed mid-exec between markSpawning and markStarted
    expect(store1.beginAttempt('a-mid', 's-3')).toBe(true);
    expect(store1.markSpawning('a-mid')).toBe(true);

    // 4. Crashed during pre-exec before markSpawning (not persisted)
    expect(store1.beginAttempt('a-pre', 's-4')).toBe(true);

    // Simulate runner restart
    const store2 = new ResumeAttemptStore({
      filePath,
      probeGeneration: (pid) => (pid === 1001 ? liveGen : pid === 1002 ? quarantinedGen : 'exited'),
      isProcessAlive: (pid) => pid === 1001 || pid === 1002,
    });

    expect(store2.checkAttempt('a-live', 's-1')).toBe('running');
    expect(store2.checkAttempt('a-quar', 's-2')).toBe('running');
    expect(store2.checkAttempt('a-mid', 's-3')).toBe('unknown');
    expect(store2.checkAttempt('a-pre', 's-4')).toBe('never_started');

    // Once the recovered live child exits, checkAttempt observes exited -> ended.
    liveGen = 'exited';
    expect(store2.checkAttempt('a-live', 's-1')).toBe('ended');
  });
});
