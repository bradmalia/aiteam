import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { spawn } from 'node:child_process';
import {
  initSession,
  readSession,
  writeSession,
  startStage,
  completeStage,
  recordApproval,
  waitForApproval,
  updateTaskLedger,
  parseTaskLedgerMarkdown,
  determineAcceptanceObligations,
  checkAndInvalidateStaleTasks,
  wasPreviouslyHumanApproved
} from '../skill/lib/state-bridge.mjs';
import { computeFingerprint, verifyFingerprint } from '../skill/lib/fingerprint.mjs';
import { validateMotionEvidence } from '../skill/lib/motion-evidence.mjs';
import { createWatchServer } from '../src/watch-server.mjs';

function createMockVideoWebm(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  // Minimal EBML header for a WebM container
  const header = Buffer.from([
    0x1a, 0x45, 0xdf, 0xa3, // EBML
    0x9f, 0x42, 0x86, 0x81, 0x01, // DocType: webm
    0x42, 0xf7, 0x81, 0x01,
    0x42, 0xf2, 0x81, 0x04,
    0x42, 0xf3, 0x81, 0x08,
    0x42, 0x82, 0x84, 0x77, 0x65, 0x62, 0x6d,
    0x42, 0x87, 0x81, 0x04,
    0x42, 0x85, 0x81, 0x02
  ]);
  fs.writeFileSync(filePath, header);
}

test('1. Establishing acceptance obligations before implementation', () => {
  const ledgerContent = `
# Task Ledger

### T1: Traversal jump mechanics and goose pursuit animation
Gameplay chase encounter requiring player controls and physics motion.
Obligations: actual-input, motion-evidence, rendered-checks, human-review
- [ ] AC-1: Player Jump and Zoomies traversal completes 3 escalating cycles under actual input
- [ ] AC-2: Rendered goose feet contact floor at y=640 with zero offset
- [ ] AC-3: Chase retreat motion plays at 120 px/s with visible rearm

### T2: Backend data cache and hashing
Non-visual headless data indexing.
Obligations: automated-only
- [ ] AC-1: Cache returns SHA-256 for parsed records
`;

  const tasks = parseTaskLedgerMarkdown(ledgerContent);
  assert.equal(tasks.length, 2);

  const t1 = tasks[0];
  assert.equal(t1.id, 'T1');
  assert.equal(t1.acceptanceObligations.actualInput, true);
  assert.equal(t1.acceptanceObligations.renderedChecks, true);
  assert.equal(t1.acceptanceObligations.motionEvidence, true);
  assert.equal(t1.acceptanceObligations.humanReview, true);

  const t2 = tasks[1];
  assert.equal(t2.id, 'T2');
  assert.equal(t2.acceptanceObligations.actualInput, false);
  assert.equal(t2.acceptanceObligations.renderedChecks, false);
  assert.equal(t2.acceptanceObligations.motionEvidence, false);
  assert.equal(t2.acceptanceObligations.humanReview, false);
});

test('2. Server immutability: later updates cannot silently remove or weaken obligations', () => {
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'aiteam-immutability-test-'));
  try {
    initSession(tmpRepo, 'Obligations immutability test');
    updateTaskLedger(tmpRepo, [
      {
        id: 'T1',
        title: 'Grounded chase traversal',
        status: 'planned',
        acceptanceCriteria: ['AC-1: Chase velocity 236 px/s under actual input'],
        acceptanceObligations: {
          actualInput: true,
          renderedChecks: true,
          motionEvidence: true,
          humanReview: true
        }
      }
    ]);

    // Later attempt by specialist to update ledger with weaker interpretation
    updateTaskLedger(tmpRepo, [
      {
        id: 'T1',
        title: 'Grounded chase traversal',
        status: 'planned',
        acceptanceCriteria: ['AC-1: Chase velocity 236 px/s under actual input'],
        acceptanceObligations: {
          actualInput: false,
          renderedChecks: false,
          motionEvidence: false,
          humanReview: false
        }
      }
    ]);

    const session = readSession(tmpRepo);
    const t1 = session.taskLedger[0];
    assert.equal(t1.acceptanceObligations.actualInput, true, 'actualInput obligation was preserved');
    assert.equal(t1.acceptanceObligations.renderedChecks, true, 'renderedChecks obligation was preserved');
    assert.equal(t1.acceptanceObligations.motionEvidence, true, 'motionEvidence obligation was preserved');
    assert.equal(t1.acceptanceObligations.humanReview, true, 'humanReview obligation was preserved');
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test('3. Missing motion evidence blocks acceptance for motion-obligated task', () => {
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'aiteam-motion-missing-test-'));
  try {
    initSession(tmpRepo, 'Motion evidence test');
    recordApproval(tmpRepo, { gate: 'prd', decision: 'approved', response: 'ok' });
    recordApproval(tmpRepo, { gate: 'trd', decision: 'approved', response: 'ok' });

    updateTaskLedger(tmpRepo, [
      {
        id: 'T1',
        title: 'Goose charge and retreat animation',
        status: 'planned',
        acceptanceCriteria: ['AC-1: Goose charges at 420 px/s and retreats'],
        acceptanceObligations: {
          actualInput: true,
          renderedChecks: true,
          motionEvidence: true,
          humanReview: true
        }
      }
    ]);

    startStage(tmpRepo, 'implementation', 'T1', 'programmer', 'Programmer');
    fs.writeFileSync(path.join(tmpRepo, 'goose.gd'), 'extends Node2D\n');
    completeStage(tmpRepo, 'implementation', 'T1', {
      outcome: 'PASS',
      filesChanged: ['goose.gd'],
      summary: 'Implemented goose charge'
    });

    startStage(tmpRepo, 'code-review', 'T1', 'reviewer', 'Reviewer');
    completeStage(tmpRepo, 'code-review', 'T1', { outcome: 'PASS', summary: 'Clean code' });

    startStage(tmpRepo, 'qa', 'T1', 'qa', 'QA');
    fs.mkdirSync(path.join(tmpRepo, 'tests', 'qa'), { recursive: true });
    fs.writeFileSync(path.join(tmpRepo, 'tests', 'qa', 'T1.test.gd'), 'extends SceneTree\n');

    // Missing motion evidence submission fails with AITEAM_MOTION_EVIDENCE_MISSING
    assert.throws(
      () =>
        completeStage(tmpRepo, 'qa', 'T1', {
          outcome: 'PASS_WITH_MANUAL_VALIDATION',
          summary: 'Automated checks passed but no video was attached',
          checks: [
            {
              name: 'Rendered goose floor contact',
              executionMethod: 'rendered-measurement',
              expected: 'y=640',
              actual: 'y=640',
              passed: true
            }
          ],
          manualChecks: ['Verify retreat animation']
        }),
      /AITEAM_MOTION_EVIDENCE_MISSING/
    );
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test('4. Empty manual checks or requiresManualValidation=false cannot bypass pre-established human review', () => {
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'aiteam-bypass-conflict-test-'));
  try {
    initSession(tmpRepo, 'Bypass conflict test');
    recordApproval(tmpRepo, { gate: 'prd', decision: 'approved', response: 'ok' });
    recordApproval(tmpRepo, { gate: 'trd', decision: 'approved', response: 'ok' });

    updateTaskLedger(tmpRepo, [
      {
        id: 'T4',
        title: 'Reinforcing goose chase encounter',
        status: 'planned',
        acceptanceCriteria: ['AC-1: Chase traversal with camera pressure'],
        acceptanceObligations: {
          actualInput: true,
          renderedChecks: true,
          motionEvidence: true,
          humanReview: true
        }
      }
    ]);

    startStage(tmpRepo, 'implementation', 'T4', 'programmer', 'Programmer');
    fs.writeFileSync(path.join(tmpRepo, 'director.gd'), 'extends Node2D\n');
    completeStage(tmpRepo, 'implementation', 'T4', {
      outcome: 'PASS',
      filesChanged: ['director.gd'],
      summary: 'Implemented chase director'
    });

    startStage(tmpRepo, 'code-review', 'T4', 'reviewer', 'Reviewer');
    completeStage(tmpRepo, 'code-review', 'T4', { outcome: 'PASS', summary: 'Diff audited' });

    startStage(tmpRepo, 'qa', 'T4', 'qa', 'QA');
    fs.mkdirSync(path.join(tmpRepo, 'tests', 'qa'), { recursive: true });
    fs.writeFileSync(path.join(tmpRepo, 'tests', 'qa', 'T4.test.gd'), 'extends SceneTree\n');

    // Create a real video artifact so motion evidence exists
    const videoFile = path.join(tmpRepo, '.aiteam', 'reviews', 'w1l3', 'T4', 'chase.webm');
    createMockVideoWebm(videoFile);

    // QA attempts the Tail of Destruction T4 shortcut: outcome=PASS, requiresManualValidation=false, manualChecks=[]
    assert.throws(
      () =>
        completeStage(tmpRepo, 'qa', 'T4', {
          outcome: 'PASS',
          summary: 'QA claiming logic layer complete and bypassing human playtest',
          motionEvidence: videoFile,
          checks: [
            {
              name: 'Rendered camera bounds',
              executionMethod: 'rendered-measurement',
              expected: 'viewports visible',
              actual: 'verified',
              passed: true
            }
          ],
          requiresManualValidation: false,
          manualChecks: []
        }),
      /AITEAM_ACCEPTANCE_OBLIGATION_CONFLICT/
    );
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test('5. Valid evidence package reaches human gate, approval permits transition, and request changes routes feedback', () => {
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'aiteam-valid-gate-test-'));
  try {
    initSession(tmpRepo, 'Valid gate lifecycle test');
    recordApproval(tmpRepo, { gate: 'prd', decision: 'approved', response: 'ok' });
    recordApproval(tmpRepo, { gate: 'trd', decision: 'approved', response: 'ok' });

    updateTaskLedger(tmpRepo, [
      {
        id: 'T4',
        title: 'Reinforcing goose chase encounter',
        status: 'planned',
        acceptanceCriteria: ['AC-1: Chase traversal with camera pressure'],
        acceptanceObligations: {
          actualInput: true,
          renderedChecks: true,
          motionEvidence: true,
          humanReview: true
        }
      }
    ]);

    startStage(tmpRepo, 'implementation', 'T4', 'programmer', 'Programmer');
    fs.writeFileSync(path.join(tmpRepo, 'chase.gd'), 'extends Node2D\nvar speed = 236\n');
    completeStage(tmpRepo, 'implementation', 'T4', {
      outcome: 'PASS',
      filesChanged: ['chase.gd'],
      summary: 'Implemented chase logic'
    });

    startStage(tmpRepo, 'code-review', 'T4', 'reviewer', 'Reviewer');
    completeStage(tmpRepo, 'code-review', 'T4', { outcome: 'PASS', summary: 'Clean code' });

    startStage(tmpRepo, 'qa', 'T4', 'qa', 'QA');
    fs.mkdirSync(path.join(tmpRepo, 'tests', 'qa'), { recursive: true });
    fs.writeFileSync(path.join(tmpRepo, 'tests', 'qa', 'T4.test.gd'), 'extends SceneTree\n');

    const videoFile = path.join(tmpRepo, '.aiteam', 'reviews', 'w1l3', 'T4', 'chase.webm');
    createMockVideoWebm(videoFile);

    // Complete QA with valid evidence and manual review checklist
    completeStage(tmpRepo, 'qa', 'T4', {
      outcome: 'PASS_WITH_MANUAL_VALIDATION',
      summary: 'Verified actual-input traversal and recorded 120s motion capture clip',
      evidence: [videoFile],
      motionEvidence: [
        {
          name: 'chase-preview',
          scenario: 'normal-operation',
          caption: 'Full 120s traversal with visible trailing entries',
          videoPath: videoFile
        }
      ],
      checks: [
        {
          name: 'Rendered camera visibility and lead',
          executionMethod: 'rendered-measurement',
          expected: '98% visibility at 1280x720',
          actual: '99.5% observed',
          passed: true
        }
      ],
      manualChecks: [
        'Review chase.webm in Watcher Portal to verify rear pursuer readability under default camera',
        'Confirm goose retreat and rearm timing feels fair after a jump'
      ],
      requiresManualValidation: true
    });

    let session = readSession(tmpRepo);
    // Task is held in qa-auto-passed, pending human review
    assert.equal(session.taskLedger[0].status, 'qa-auto-passed');
    assert.equal(session.pendingUserInput?.kind, 'qa-manual');
    assert.equal(session.pendingUserInput?.taskId, 'T4');
    assert.ok(session.pendingUserInput?.motionClips?.length > 0);
    assert.ok(!session.completedTasks.includes('T4'));

    // Test Request Changes routes feedback back to implementation
    recordApproval(tmpRepo, {
      gate: 'qa',
      taskId: 'T4',
      decision: 'changes_requested',
      response: 'Pursuit velocity too slow at Gate 1; geese do not maintain pressure.'
    });

    session = readSession(tmpRepo);
    assert.equal(session.taskLedger[0].status, 'needs-rework');
    assert.equal(session.taskLedger[0].qaFailure?.decision, 'CHANGES_REQUESTED');
    assert.match(session.taskLedger[0].qaFailure?.response, /Pursuit velocity too slow/);
    assert.equal(session.currentStage, 'implementation');
    assert.equal(session.currentTaskId, 'T4');

    // Programmer fixes the defect
    startStage(tmpRepo, 'implementation', 'T4', 'programmer', 'Programmer');
    fs.writeFileSync(path.join(tmpRepo, 'chase.gd'), 'extends Node2D\nvar speed = 252\n');
    completeStage(tmpRepo, 'implementation', 'T4', {
      outcome: 'PASS',
      filesChanged: ['chase.gd'],
      summary: 'Adjusted Gate 1 pace to 252'
    });

    startStage(tmpRepo, 'code-review', 'T4', 'reviewer', 'Reviewer');
    completeStage(tmpRepo, 'code-review', 'T4', { outcome: 'PASS', summary: 'Pace fix verified' });

    startStage(tmpRepo, 'qa', 'T4', 'qa', 'QA');
    // Fresh video capture for the fix
    createMockVideoWebm(videoFile);
    completeStage(tmpRepo, 'qa', 'T4', {
      outcome: 'PASS_WITH_MANUAL_VALIDATION',
      summary: 'Re-tested at 252 px/s',
      evidence: [videoFile],
      motionEvidence: [videoFile],
      checks: [
        {
          name: 'Rendered pace at 252 px/s',
          executionMethod: 'rendered-measurement',
          expected: '252 px/s',
          actual: '252.0 px/s measured',
          passed: true
        }
      ],
      manualChecks: ['Verify 252 px/s pace'],
      requiresManualValidation: true
    });

    session = readSession(tmpRepo);
    assert.equal(session.taskLedger[0].status, 'qa-auto-passed');

    // Human approves the fix
    recordApproval(tmpRepo, {
      gate: 'qa',
      taskId: 'T4',
      decision: 'approved',
      response: 'PASS: pace and pressure confirmed'
    });

    session = readSession(tmpRepo);
    assert.equal(session.taskLedger[0].status, 'qa-passed');
    assert.ok(session.completedTasks.includes('T4'));
    assert.equal(session.currentStage, 'integration');

    // Maintainer can now integrate cleanly
    startStage(tmpRepo, 'integration', 'T4', 'maintainer', 'Maintainer');
    completeStage(tmpRepo, 'integration', 'T4', {
      outcome: 'PASS',
      commitMessage: 'feat: adjust Gate 1 chase velocity',
      summary: 'Committed T4'
    });

    session = readSession(tmpRepo);
    assert.equal(session.status, 'COMPLETE');
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test('6. Material source changes invalidate affected evidence and approval state', () => {
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'aiteam-staleness-test-'));
  try {
    initSession(tmpRepo, 'Stale evidence invalidation test');
    recordApproval(tmpRepo, { gate: 'prd', decision: 'approved', response: 'ok' });
    recordApproval(tmpRepo, { gate: 'trd', decision: 'approved', response: 'ok' });

    updateTaskLedger(tmpRepo, [
      {
        id: 'T1',
        title: 'Player controller speed',
        status: 'planned',
        acceptanceCriteria: ['AC-1: Speed is 300 px/s'],
        acceptanceObligations: { actualInput: true, renderedChecks: true, motionEvidence: false, humanReview: true }
      }
    ]);

    startStage(tmpRepo, 'implementation', 'T1', 'programmer', 'Programmer');
    const playerFile = path.join(tmpRepo, 'player.gd');
    fs.writeFileSync(playerFile, 'var speed = 300\n');
    completeStage(tmpRepo, 'implementation', 'T1', {
      outcome: 'PASS',
      filesChanged: ['player.gd'],
      summary: 'Set speed to 300'
    });

    startStage(tmpRepo, 'code-review', 'T1', 'reviewer', 'Reviewer');
    completeStage(tmpRepo, 'code-review', 'T1', { outcome: 'PASS', summary: 'ok' });

    startStage(tmpRepo, 'qa', 'T1', 'qa', 'QA');
    fs.mkdirSync(path.join(tmpRepo, 'tests', 'qa'), { recursive: true });
    fs.writeFileSync(path.join(tmpRepo, 'tests', 'qa', 'T1.test.gd'), 'extends SceneTree\n');
    completeStage(tmpRepo, 'qa', 'T1', {
      outcome: 'PASS_WITH_MANUAL_VALIDATION',
      summary: 'Passed speed test',
      checks: [{ name: 'Rendered player speed', executionMethod: 'rendered-measurement', actual: '300 px/s', passed: true }],
      manualChecks: ['Verify speed']
    });

    let session = readSession(tmpRepo);
    assert.equal(session.taskLedger[0].status, 'qa-auto-passed');
    assert.ok(session.taskLedger[0].qaFingerprint);

    // Human approves gate
    recordApproval(tmpRepo, { gate: 'qa', taskId: 'T1', decision: 'approved', response: 'looks great' });
    session = readSession(tmpRepo);
    assert.equal(session.taskLedger[0].status, 'qa-passed');

    // Material source change occurs after QA approval!
    fs.writeFileSync(playerFile, 'var speed = 999\n');

    // Staleness detection invalidates approval and routes task back to needs-rework
    const invalidated = checkAndInvalidateStaleTasks(tmpRepo, session);
    assert.equal(invalidated, true);
    assert.equal(session.taskLedger[0].status, 'needs-rework');
    assert.equal(session.taskLedger[0].qaFingerprint, null);
    assert.ok(!session.completedTasks.includes('T1'));
    assert.equal(session.approvals['qa:T1'], undefined);

    // Attempting to approve a stale task throws AITEAM_EVIDENCE_STALE
    session.taskLedger[0].status = 'qa-auto-passed';
    session.taskLedger[0].qaFingerprint = 'stale-hash';
    writeSession(tmpRepo, session);
    assert.throws(
      () => recordApproval(tmpRepo, { gate: 'qa', taskId: 'T1', decision: 'approved', response: 'ok' }),
      /AITEAM_EVIDENCE_STALE/
    );
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test('7. Broken or mismatched artifact references are detected and rejected', () => {
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'aiteam-broken-ref-test-'));
  try {
    initSession(tmpRepo, 'Broken reference test');
    recordApproval(tmpRepo, { gate: 'prd', decision: 'approved', response: 'ok' });
    recordApproval(tmpRepo, { gate: 'trd', decision: 'approved', response: 'ok' });

    updateTaskLedger(tmpRepo, [
      {
        id: 'T1',
        title: 'Artifact test task',
        status: 'planned',
        acceptanceCriteria: ['AC-1: Has working artifact links'],
        acceptanceObligations: { actualInput: false, renderedChecks: false, motionEvidence: false, humanReview: true }
      }
    ]);

    startStage(tmpRepo, 'implementation', 'T1', 'programmer', 'Programmer');
    fs.writeFileSync(path.join(tmpRepo, 'index.html'), '<h1>Test</h1>');
    completeStage(tmpRepo, 'implementation', 'T1', {
      outcome: 'PASS',
      filesChanged: ['index.html'],
      summary: 'Written index.html'
    });

    startStage(tmpRepo, 'code-review', 'T1', 'reviewer', 'Reviewer');
    completeStage(tmpRepo, 'code-review', 'T1', { outcome: 'PASS', summary: 'ok' });

    startStage(tmpRepo, 'qa', 'T1', 'qa', 'QA');
    fs.mkdirSync(path.join(tmpRepo, 'tests', 'qa'), { recursive: true });
    fs.writeFileSync(path.join(tmpRepo, 'tests', 'qa', 'T1.test.mjs'), 'export default true;\n');

    // References a non-existent artifact file
    assert.throws(
      () =>
        completeStage(tmpRepo, 'qa', 'T1', {
          outcome: 'PASS_WITH_MANUAL_VALIDATION',
          summary: 'QA reporting broken link',
          evidence: ['.aiteam/reviews/non-existent-report.json'],
          checks: [{ name: 'AC-1', passed: true }],
          manualChecks: ['Verify page']
        }),
      /AITEAM_ARTIFACT_REFERENCE_BROKEN/
    );
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test('8. Nonvisual and backend tasks retain appropriate automated completion', () => {
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'aiteam-automated-backend-test-'));
  try {
    initSession(tmpRepo, 'Headless nonvisual task');
    recordApproval(tmpRepo, { gate: 'prd', decision: 'approved', response: 'ok' });
    recordApproval(tmpRepo, { gate: 'trd', decision: 'approved', response: 'ok' });

    updateTaskLedger(tmpRepo, [
      {
        id: 'T1',
        title: 'Backend caching service and database query optimizer',
        status: 'planned',
        acceptanceCriteria: ['AC-1: Cache hit returns cached record in <5ms'],
        acceptanceObligations: {
          actualInput: false,
          renderedChecks: false,
          motionEvidence: false,
          humanReview: false
        }
      }
    ]);

    startStage(tmpRepo, 'implementation', 'T1', 'programmer', 'Programmer');
    fs.writeFileSync(path.join(tmpRepo, 'cache.js'), 'export const cache = new Map();\n');
    completeStage(tmpRepo, 'implementation', 'T1', {
      outcome: 'PASS',
      filesChanged: ['cache.js'],
      summary: 'Implemented memory cache'
    });

    startStage(tmpRepo, 'code-review', 'T1', 'reviewer', 'Reviewer');
    completeStage(tmpRepo, 'code-review', 'T1', { outcome: 'PASS', summary: 'ok' });

    startStage(tmpRepo, 'qa', 'T1', 'qa', 'QA');
    fs.mkdirSync(path.join(tmpRepo, 'tests', 'qa'), { recursive: true });
    fs.writeFileSync(path.join(tmpRepo, 'tests', 'qa', 'T1.test.mjs'), 'export default true;\n');

    // Automated bypass succeeds cleanly for backend tasks with no manual checks
    completeStage(tmpRepo, 'qa', 'T1', {
      outcome: 'PASS',
      summary: 'Automated benchmarks passed with 100% assertion coverage',
      checks: [{ name: 'Cache latency < 5ms', passed: true, actual: '1.2ms' }],
      manualChecks: []
    });

    const session = readSession(tmpRepo);
    assert.equal(session.taskLedger[0].status, 'qa-passed');
    assert.equal(session.approvals['qa:T1'].approvedBy, 'qa-automated-bypass');
    assert.equal(session.currentStage, 'integration');
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test('9. Existing session data loads safely with explicit policy for legacy tasks', () => {
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'aiteam-legacy-session-test-'));
  try {
    const sessionDir = path.join(tmpRepo, '.aiteam');
    fs.mkdirSync(sessionDir, { recursive: true });

    // Legacy session JSON lacking acceptanceObligations
    const legacySession = {
      schema: 3,
      id: 'legacy-session-id',
      status: 'ACTIVE',
      currentStage: 'implementation',
      currentTaskId: 'T1',
      phasePlan: ['intake', 'prd-review', 'architecture', 'ui-design', 'planning', 'qa-planning', 'critical-review', 'trd-review', 'environment-readiness', 'implementation', 'code-review', 'qa', 'integration'],
      completedStages: ['intake', 'prd-review', 'architecture', 'ui-design', 'planning', 'qa-planning', 'critical-review', 'trd-review', 'environment-readiness'],
      approvals: { prd: { decision: 'APPROVED' }, trd: { decision: 'APPROVED' } },
      taskLedger: [
        {
          id: 'T1',
          title: 'Legacy task without acceptanceObligations',
          status: 'planned',
          description: 'Old task from previous version',
          acceptanceCriteria: ['AC-1: Old criterion']
          // Note: acceptanceObligations is undefined
        }
      ],
      completedTasks: []
    };

    fs.writeFileSync(path.join(sessionDir, 'session.json'), JSON.stringify(legacySession, null, 2));

    const loaded = readSession(tmpRepo);
    assert.ok(loaded);
    assert.equal(loaded.id, 'legacy-session-id');
    assert.equal(loaded.taskLedger.length, 1);
    assert.equal(loaded.taskLedger[0].id, 'T1');
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test('10. Repository-specific Watcher URLs and motion artifact hosting work', async () => {
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'aiteam-watcher-video-test-'));
  let server = null;
  const testPort = 44231;

  try {
    initSession(tmpRepo, 'Watcher artifact hosting test');
    const reviewDir = path.join(tmpRepo, '.aiteam', 'reviews', 'w1l3', 'T1');
    fs.mkdirSync(reviewDir, { recursive: true });
    const videoFile = path.join(reviewDir, 'preview.webm');
    createMockVideoWebm(videoFile);

    server = createWatchServer({ repo: tmpRepo, port: testPort, host: '127.0.0.1' });
    await new Promise((resolve) => server.once('listening', resolve));

    // Request review asset video via HTTP Range request
    const res = await new Promise((resolve, reject) => {
      const req = http.request({
        hostname: '127.0.0.1',
        port: testPort,
        path: '/review-assets/w1l3/T1/preview.webm',
        method: 'GET',
        headers: { Range: 'bytes=0-10' }
      }, (r) => {
        let data = Buffer.alloc(0);
        r.on('data', chunk => data = Buffer.concat([data, chunk]));
        r.on('end', () => resolve({ statusCode: r.statusCode, headers: r.headers, body: data }));
      });
      req.on('error', reject);
      req.end();
    });

    assert.equal(res.statusCode, 206, 'HTTP 206 Partial Content returned for video byte range');
    assert.equal(res.headers['content-type'], 'video/webm');
    assert.equal(res.headers['accept-ranges'], 'bytes');
    assert.equal(res.body.length, 11);

    // Request via /api/media
    const resMedia = await new Promise((resolve, reject) => {
      const req = http.request({
        hostname: '127.0.0.1',
        port: testPort,
        path: `/api/media?path=${encodeURIComponent('.aiteam/reviews/w1l3/T1/preview.webm')}`,
        method: 'GET'
      }, (r) => {
        let data = Buffer.alloc(0);
        r.on('data', chunk => data = Buffer.concat([data, chunk]));
        r.on('end', () => resolve({ statusCode: r.statusCode, headers: r.headers, body: data }));
      });
      req.on('error', reject);
      req.end();
    });

    assert.equal(resMedia.statusCode, 200);
    assert.equal(resMedia.headers['content-type'], 'video/webm');
  } finally {
    if (server) await new Promise((r) => server.close(r));
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test('11. Rework of previously human-approved task overrides manual QA approval and preserves metadata across ledger updates', () => {
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'aiteam-rework-autoapprove-test-'));
  try {
    initSession(tmpRepo, 'Rework auto-approve test');
    recordApproval(tmpRepo, { gate: 'prd', decision: 'approved', response: 'ok' });
    recordApproval(tmpRepo, { gate: 'trd', decision: 'approved', response: 'ok' });

    const initialTasks = [
      {
        id: 'T1',
        title: 'UI dashboard widget',
        status: 'planned',
        acceptanceCriteria: ['AC-1: Renders widget in viewport'],
        acceptanceObligations: { actualInput: false, renderedChecks: true, motionEvidence: false, humanReview: true }
      }
    ];
    updateTaskLedger(tmpRepo, initialTasks);

    startStage(tmpRepo, 'implementation', 'T1', 'programmer', 'Programmer');
    const widgetFile = path.join(tmpRepo, 'widget.js');
    fs.writeFileSync(widgetFile, 'export const render = () => "v1";\n');
    completeStage(tmpRepo, 'implementation', 'T1', {
      outcome: 'PASS',
      filesChanged: ['widget.js'],
      summary: 'Initial widget'
    });

    startStage(tmpRepo, 'code-review', 'T1', 'reviewer', 'Reviewer');
    completeStage(tmpRepo, 'code-review', 'T1', { outcome: 'PASS', summary: 'Looks good' });

    startStage(tmpRepo, 'qa', 'T1', 'qa', 'QA');
    fs.mkdirSync(path.join(tmpRepo, 'tests', 'qa'), { recursive: true });
    fs.writeFileSync(path.join(tmpRepo, 'tests', 'qa', 'T1.test.mjs'), 'export default true;\n');
    completeStage(tmpRepo, 'qa', 'T1', {
      outcome: 'PASS_WITH_MANUAL_VALIDATION',
      summary: 'Initial QA pass awaiting human sign-off',
      checks: [{ name: 'Rendered widget', executionMethod: 'rendered-measurement', actual: 'rendered v1', passed: true }],
      manualChecks: ['Inspect widget rendering in browser']
    });

    let session = readSession(tmpRepo);
    assert.equal(session.taskLedger[0].status, 'qa-auto-passed');
    assert.equal(session.pendingUserInput?.kind, 'qa-manual');

    // First-time human approval
    recordApproval(tmpRepo, {
      gate: 'qa',
      taskId: 'T1',
      decision: 'approved',
      response: 'Verified in browser',
      approvedBy: 'human-portal'
    });

    session = readSession(tmpRepo);
    assert.equal(session.taskLedger[0].status, 'qa-passed');
    assert.equal(session.taskLedger[0].previouslyHumanApproved, true);
    assert.equal(session.taskLedger[0].humanApproval?.approved, true);
    assert.equal(session.taskLedger[0].humanApproval?.approvedBy, 'human-portal');
    assert.equal(wasPreviouslyHumanApproved(session.taskLedger[0]), true);

    // Source modification triggers rework via staleness detection
    fs.writeFileSync(widgetFile, 'export const render = () => "v2-rework";\n');
    const invalidated = checkAndInvalidateStaleTasks(tmpRepo, session);
    assert.equal(invalidated, true);
    assert.equal(session.taskLedger[0].status, 'needs-rework');
    assert.equal(session.taskLedger[0].reworkAutoApprove, true);
    assert.equal(session.taskLedger[0].previouslyHumanApproved, true);
    assert.equal(session.approvals['qa:T1'], undefined);
    writeSession(tmpRepo, session);

    // Verify updateTaskLedger preserves durable approval & rework metadata
    updateTaskLedger(tmpRepo, initialTasks);
    session = readSession(tmpRepo);
    assert.equal(session.taskLedger[0].previouslyHumanApproved, true);
    assert.equal(session.taskLedger[0].humanApproval?.approved, true);
    assert.equal(session.taskLedger[0].reworkAutoApprove, true);

    // Rework implementation -> code-review -> QA (even with PASS_WITH_MANUAL_VALIDATION and manualChecks)
    startStage(tmpRepo, 'implementation', 'T1', 'programmer', 'Programmer');
    fs.writeFileSync(widgetFile, 'export const render = () => "v2-fixed";\n');
    completeStage(tmpRepo, 'implementation', 'T1', {
      outcome: 'PASS',
      filesChanged: ['widget.js'],
      summary: 'Reworked widget'
    });

    startStage(tmpRepo, 'code-review', 'T1', 'reviewer', 'Reviewer');
    completeStage(tmpRepo, 'code-review', 'T1', { outcome: 'PASS', summary: 'Rework clean' });

    startStage(tmpRepo, 'qa', 'T1', 'qa', 'QA');
    completeStage(tmpRepo, 'qa', 'T1', {
      outcome: 'PASS_WITH_MANUAL_VALIDATION',
      summary: 'Re-verified widget after rework',
      checks: [{ name: 'Rendered widget', executionMethod: 'rendered-measurement', actual: 'rendered v2-fixed', passed: true }],
      manualChecks: ['Inspect widget rendering in browser']
    });

    session = readSession(tmpRepo);
    assert.equal(session.taskLedger[0].status, 'qa-passed');
    assert.equal(session.taskLedger[0].staleReason, null);
    assert.equal(session.pendingUserInput, null);
    assert.equal(session.approvals['qa:T1']?.decision, 'APPROVED');
    assert.equal(session.approvals['qa:T1']?.approvedBy, 'qa-rework-auto-approved');
    assert.equal(session.currentStage, 'integration');
    assert.equal(session.currentTaskId, 'T1');
    assert.ok(session.completedTasks.includes('T1'));

    // Integration completes cleanly
    startStage(tmpRepo, 'integration', 'T1', 'maintainer', 'Maintainer');
    completeStage(tmpRepo, 'integration', 'T1', {
      outcome: 'PASS',
      commitMessage: 'fix: rework widget',
      summary: 'Integrated reworked widget'
    });
    session = readSession(tmpRepo);
    assert.equal(session.status, 'COMPLETE');
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test('12. Rework after AITEAM_FINGERPRINT_MISMATCH allows automated QA PASS with empty manualChecks without obligation conflict', () => {
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'aiteam-rework-fingerprint-test-'));
  try {
    initSession(tmpRepo, 'Fingerprint mismatch rework test');
    recordApproval(tmpRepo, { gate: 'prd', decision: 'approved', response: 'ok' });
    recordApproval(tmpRepo, { gate: 'trd', decision: 'approved', response: 'ok' });

    updateTaskLedger(tmpRepo, [
      {
        id: 'T1',
        title: 'UI canvas component',
        status: 'planned',
        acceptanceCriteria: ['AC-1: Renders canvas'],
        acceptanceObligations: { actualInput: false, renderedChecks: true, motionEvidence: false, humanReview: true }
      }
    ]);

    startStage(tmpRepo, 'implementation', 'T1', 'programmer', 'Programmer');
    const canvasFile = path.join(tmpRepo, 'canvas.js');
    fs.writeFileSync(canvasFile, 'export const size = 100;\n');
    completeStage(tmpRepo, 'implementation', 'T1', {
      outcome: 'PASS',
      filesChanged: ['canvas.js'],
      summary: 'Implemented canvas'
    });

    startStage(tmpRepo, 'code-review', 'T1', 'reviewer', 'Reviewer');
    completeStage(tmpRepo, 'code-review', 'T1', { outcome: 'PASS', summary: 'ok' });

    startStage(tmpRepo, 'qa', 'T1', 'qa', 'QA');
    fs.mkdirSync(path.join(tmpRepo, 'tests', 'qa'), { recursive: true });
    fs.writeFileSync(path.join(tmpRepo, 'tests', 'qa', 'T1.test.mjs'), 'export default true;\n');
    completeStage(tmpRepo, 'qa', 'T1', {
      outcome: 'PASS_WITH_MANUAL_VALIDATION',
      summary: 'QA passed',
      checks: [{ name: 'Rendered canvas', executionMethod: 'rendered-measurement', actual: '100px', passed: true }],
      manualChecks: ['Inspect canvas']
    });

    recordApproval(tmpRepo, {
      gate: 'qa',
      taskId: 'T1',
      decision: 'approved',
      response: 'Approved canvas',
      approvedBy: 'human-portal'
    });

    // Modify file after human approval and fail integration with AITEAM_FINGERPRINT_MISMATCH
    fs.writeFileSync(canvasFile, 'export const size = 200;\n');
    startStage(tmpRepo, 'integration', 'T1', 'maintainer', 'Maintainer');
    assert.throws(
      () => completeStage(tmpRepo, 'integration', 'T1', { outcome: 'PASS', summary: 'Integrate' }),
      /AITEAM_FINGERPRINT_MISMATCH/
    );

    let session = readSession(tmpRepo);
    assert.equal(session.taskLedger[0].status, 'needs-rework');
    assert.equal(session.taskLedger[0].reworkAutoApprove, true);
    assert.equal(session.taskLedger[0].previouslyHumanApproved, true);

    // Rework implementation & review
    startStage(tmpRepo, 'implementation', 'T1', 'programmer', 'Programmer');
    completeStage(tmpRepo, 'implementation', 'T1', {
      outcome: 'PASS',
      filesChanged: ['canvas.js'],
      summary: 'Re-verified size 200'
    });
    startStage(tmpRepo, 'code-review', 'T1', 'reviewer', 'Reviewer');
    completeStage(tmpRepo, 'code-review', 'T1', { outcome: 'PASS', summary: 'ok' });

    // QA submits outcome="PASS", manualChecks=[], requiresManualValidation=false -> allowed on previously human-approved rework!
    startStage(tmpRepo, 'qa', 'T1', 'qa', 'QA');
    completeStage(tmpRepo, 'qa', 'T1', {
      outcome: 'PASS',
      summary: 'Automated rendered checks verified after rework',
      checks: [{ name: 'Rendered canvas', executionMethod: 'rendered-measurement', actual: '200px', passed: true }],
      manualChecks: [],
      requiresManualValidation: false
    });

    session = readSession(tmpRepo);
    assert.equal(session.taskLedger[0].status, 'qa-passed');
    assert.equal(session.approvals['qa:T1']?.approvedBy, 'qa-rework-auto-approved');
    assert.equal(session.currentStage, 'integration');
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test('13. Rework after initial human changes_requested (never approved) still requires human QA approval', () => {
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'aiteam-never-approved-rework-test-'));
  try {
    initSession(tmpRepo, 'Never approved rework test');
    recordApproval(tmpRepo, { gate: 'prd', decision: 'approved', response: 'ok' });
    recordApproval(tmpRepo, { gate: 'trd', decision: 'approved', response: 'ok' });

    updateTaskLedger(tmpRepo, [
      {
        id: 'T1',
        title: 'UI form layout',
        status: 'planned',
        acceptanceCriteria: ['AC-1: Renders form'],
        acceptanceObligations: { actualInput: false, renderedChecks: true, motionEvidence: false, humanReview: true }
      }
    ]);

    startStage(tmpRepo, 'implementation', 'T1', 'programmer', 'Programmer');
    fs.writeFileSync(path.join(tmpRepo, 'form.js'), 'export const form = 1;\n');
    completeStage(tmpRepo, 'implementation', 'T1', {
      outcome: 'PASS',
      filesChanged: ['form.js'],
      summary: 'Initial form'
    });
    startStage(tmpRepo, 'code-review', 'T1', 'reviewer', 'Reviewer');
    completeStage(tmpRepo, 'code-review', 'T1', { outcome: 'PASS', summary: 'ok' });

    startStage(tmpRepo, 'qa', 'T1', 'qa', 'QA');
    fs.mkdirSync(path.join(tmpRepo, 'tests', 'qa'), { recursive: true });
    fs.writeFileSync(path.join(tmpRepo, 'tests', 'qa', 'T1.test.mjs'), 'export default true;\n');
    completeStage(tmpRepo, 'qa', 'T1', {
      outcome: 'PASS_WITH_MANUAL_VALIDATION',
      summary: 'QA passed',
      checks: [{ name: 'Rendered form', executionMethod: 'rendered-measurement', actual: 'ok', passed: true }],
      manualChecks: ['Verify form visually']
    });

    // Human rejects / requests changes (never approved)
    recordApproval(tmpRepo, {
      gate: 'qa',
      taskId: 'T1',
      decision: 'changes_requested',
      response: 'Button alignment is off',
      approvedBy: 'human-portal'
    });

    let session = readSession(tmpRepo);
    assert.equal(session.taskLedger[0].status, 'needs-rework');
    assert.equal(wasPreviouslyHumanApproved(session.taskLedger[0]), false);

    // Rework
    startStage(tmpRepo, 'implementation', 'T1', 'programmer', 'Programmer');
    fs.writeFileSync(path.join(tmpRepo, 'form.js'), 'export const form = 2;\n');
    completeStage(tmpRepo, 'implementation', 'T1', {
      outcome: 'PASS',
      filesChanged: ['form.js'],
      summary: 'Fixed alignment'
    });
    startStage(tmpRepo, 'code-review', 'T1', 'reviewer', 'Reviewer');
    completeStage(tmpRepo, 'code-review', 'T1', { outcome: 'PASS', summary: 'ok' });

    startStage(tmpRepo, 'qa', 'T1', 'qa', 'QA');
    completeStage(tmpRepo, 'qa', 'T1', {
      outcome: 'PASS_WITH_MANUAL_VALIDATION',
      summary: 'QA re-passed',
      checks: [{ name: 'Rendered form', executionMethod: 'rendered-measurement', actual: 'aligned', passed: true }],
      manualChecks: ['Verify form visually']
    });

    session = readSession(tmpRepo);
    assert.equal(session.taskLedger[0].status, 'qa-auto-passed');
    assert.equal(session.pendingUserInput?.kind, 'qa-manual');
    assert.equal(session.pendingUserInput?.response, null);
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test('14. Legacy session with qa-manual PASS in attemptHistory auto-approves on waitForApproval and rejects stale fingerprint', async () => {
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'aiteam-legacy-rework-wait-test-'));
  try {
    initSession(tmpRepo, 'Legacy waitForApproval rework test');
    recordApproval(tmpRepo, { gate: 'prd', decision: 'approved', response: 'ok' });
    recordApproval(tmpRepo, { gate: 'trd', decision: 'approved', response: 'ok' });

    const appFile = path.join(tmpRepo, 'app.js');
    fs.writeFileSync(appFile, 'export const v = 2;\n');
    const fp = computeFingerprint(tmpRepo, ['app.js']);

    const session = readSession(tmpRepo);
    session.currentStage = 'qa-manual';
    session.currentTaskId = 'T1';
    session.taskLedger = [
      {
        id: 'T1',
        title: 'Legacy UI task',
        status: 'qa-auto-passed',
        filesChanged: ['app.js'],
        qaFingerprint: fp,
        attemptHistory: [
          { stage: 'qa-manual', at: '2026-01-01T00:00:00.000Z', outcome: 'PASS', feedback: 'First pass approved' }
        ],
        acceptanceCriteria: ['AC-1: Renders']
      }
    ];
    session.pendingUserInput = {
      kind: 'qa-manual',
      gate: 'qa',
      gateId: 'qa:T1',
      taskId: 'T1',
      questions: ['Verify UI'],
      response: null,
      openedAt: '2026-01-02T00:00:00.000Z'
    };
    writeSession(tmpRepo, session);

    const { session: updatedSession, approval } = await waitForApproval(tmpRepo, {
      gate: 'qa',
      taskId: 'T1',
      pollMs: 10,
      timeoutMs: 500
    });

    assert.equal(approval.decision, 'APPROVED');
    assert.equal(approval.approvedBy, 'qa-rework-auto-approved');
    assert.equal(updatedSession.taskLedger[0].status, 'qa-passed');
    assert.equal(updatedSession.pendingUserInput, null);
    assert.equal(updatedSession.currentStage, 'integration');

    // Now test stale fingerprint rejection on waitForApproval when still qa-auto-passed
    fs.writeFileSync(appFile, 'export const v = 3;\n');
    delete updatedSession.approvals['qa:T1'];
    updatedSession.taskLedger[0].status = 'qa-auto-passed';
    writeSession(tmpRepo, updatedSession);

    await assert.rejects(
      () => waitForApproval(tmpRepo, { gate: 'qa', taskId: 'T1', pollMs: 10, timeoutMs: 500 }),
      /AITEAM_EVIDENCE_STALE/
    );
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test('15. Integrated tasks are sealed from stale-file invalidation while unintegrated tasks remain protected', () => {
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'aiteam-sealed-integrated-test-'));
  try {
    initSession(tmpRepo, 'Sealed integrated task test');
    recordApproval(tmpRepo, { gate: 'prd', decision: 'approved', response: 'ok' });
    recordApproval(tmpRepo, { gate: 'trd', decision: 'approved', response: 'ok' });

    updateTaskLedger(tmpRepo, [
      {
        id: 'T1',
        title: 'Committed subsystem',
        status: 'planned',
        acceptanceCriteria: ['AC-1: Writes shared config'],
        acceptanceObligations: { actualInput: false, renderedChecks: false, motionEvidence: false, humanReview: false }
      },
      {
        id: 'T2',
        title: 'In-flight subsystem',
        status: 'planned',
        acceptanceCriteria: ['AC-1: Extends shared config'],
        acceptanceObligations: { actualInput: false, renderedChecks: true, motionEvidence: false, humanReview: true }
      }
    ]);

    const sharedFile = path.join(tmpRepo, 'shared.gd');
    fs.mkdirSync(path.join(tmpRepo, 'tests', 'qa'), { recursive: true });

    // T1 completes all 4 gates including integration
    startStage(tmpRepo, 'implementation', 'T1', 'programmer', 'Programmer');
    fs.writeFileSync(sharedFile, 'var step = 1\n');
    completeStage(tmpRepo, 'implementation', 'T1', { outcome: 'PASS', filesChanged: ['shared.gd'], summary: 'T1 impl' });
    startStage(tmpRepo, 'code-review', 'T1', 'reviewer', 'Reviewer');
    completeStage(tmpRepo, 'code-review', 'T1', { outcome: 'PASS', summary: 'T1 review' });
    startStage(tmpRepo, 'qa', 'T1', 'qa', 'QA');
    fs.writeFileSync(path.join(tmpRepo, 'tests', 'qa', 'T1.test.mjs'), 'export default true;\n');
    completeStage(tmpRepo, 'qa', 'T1', {
      outcome: 'PASS',
      summary: 'T1 QA pass',
      checks: [{ name: 'AC-1', passed: true }],
      manualChecks: []
    });
    startStage(tmpRepo, 'integration', 'T1', 'maintainer', 'Maintainer');
    completeStage(tmpRepo, 'integration', 'T1', {
      outcome: 'PASS',
      commitMessage: 'feat: T1 shared config',
      summary: 'Integrated T1'
    });

    // T2 edits shared.gd and reaches qa-passed, NOT yet integrated
    startStage(tmpRepo, 'implementation', 'T2', 'programmer', 'Programmer');
    fs.writeFileSync(sharedFile, 'var step = 2\n');
    completeStage(tmpRepo, 'implementation', 'T2', { outcome: 'PASS', filesChanged: ['shared.gd'], summary: 'T2 impl' });
    startStage(tmpRepo, 'code-review', 'T2', 'reviewer', 'Reviewer');
    completeStage(tmpRepo, 'code-review', 'T2', { outcome: 'PASS', summary: 'T2 review' });
    startStage(tmpRepo, 'qa', 'T2', 'qa', 'QA');
    fs.writeFileSync(path.join(tmpRepo, 'tests', 'qa', 'T2.test.mjs'), 'export default true;\n');
    completeStage(tmpRepo, 'qa', 'T2', {
      outcome: 'PASS_WITH_MANUAL_VALIDATION',
      summary: 'T2 QA pass',
      checks: [{ name: 'Rendered check', executionMethod: 'rendered-measurement', actual: 'ok', passed: true }],
      manualChecks: ['Verify shared config']
    });
    recordApproval(tmpRepo, { gate: 'qa', taskId: 'T2', decision: 'approved', response: 'ok', approvedBy: 'human-portal' });

    // Modify shared.gd after T2 QA approval
    fs.writeFileSync(sharedFile, 'var step = 3\n');
    const session = readSession(tmpRepo);
    const invalidated = checkAndInvalidateStaleTasks(tmpRepo, session);

    assert.equal(invalidated, true);
    // T1 was already integrated -> remains sealed and untouched
    assert.equal(session.taskLedger[0].status, 'qa-passed');
    assert.equal(session.taskLedger[0].integration?.integrated, true);
    assert.equal(session.approvals['qa:T1']?.decision, 'APPROVED');
    assert.ok(session.completedTasks.includes('T1'));

    // T2 was NOT integrated yet -> invalidated back to needs-rework
    assert.equal(session.taskLedger[1].status, 'needs-rework');
    assert.equal(session.approvals['qa:T2'], undefined);
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test('16. motionEvidence skips pre-assembly subsystems without explicit motion obligations and does not block approved rework', () => {
  const ledgerContent = `
# Task Ledger

### T4: InputRouter
Routes mouse and touch keyboard input to turret controller.
- [ ] AC-1: Mouse and touch input events map to normalized aim angle

### T8: Jet and Bomb Spawner
Spawns jet dive attack velocity and bomb drop timers.
Obligations: actual-input, rendered-checks
- [ ] AC-1: Jet spawns and drops bomb along trajectory

### T15: Playable Chase Encounter
Full playable chase encounter requiring video clip verification.
Obligations: motion-evidence, human-review
- [ ] AC-1: Capture playable gameplay video
`;

  const parsed = parseTaskLedgerMarkdown(ledgerContent);
  assert.equal(parsed.length, 3);
  assert.equal(parsed[0].id, 'T4');
  assert.equal(parsed[0].acceptanceObligations.motionEvidence, false);
  assert.equal(parsed[1].id, 'T8');
  assert.equal(parsed[1].acceptanceObligations.actualInput, true);
  assert.equal(parsed[1].acceptanceObligations.renderedChecks, true);
  assert.equal(parsed[1].acceptanceObligations.motionEvidence, false);
  assert.equal(parsed[2].id, 'T15');
  assert.equal(parsed[2].acceptanceObligations.motionEvidence, true);
  assert.equal(parsed[2].acceptanceObligations.humanReview, true);

  // Also verify rework of a previously human-approved motion-obligated task does not fail AITEAM_MOTION_EVIDENCE_MISSING
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'aiteam-motion-rework-test-'));
  try {
    initSession(tmpRepo, 'Motion rework test');
    recordApproval(tmpRepo, { gate: 'prd', decision: 'approved', response: 'ok' });
    recordApproval(tmpRepo, { gate: 'trd', decision: 'approved', response: 'ok' });

    updateTaskLedger(tmpRepo, [
      {
        id: 'T1',
        title: 'Chase encounter',
        status: 'planned',
        acceptanceCriteria: ['AC-1: Chase motion'],
        acceptanceObligations: { actualInput: true, renderedChecks: true, motionEvidence: true, humanReview: true }
      }
    ]);

    const chaseFile = path.join(tmpRepo, 'chase.gd');
    fs.mkdirSync(path.join(tmpRepo, 'tests', 'qa'), { recursive: true });
    fs.writeFileSync(path.join(tmpRepo, 'tests', 'qa', 'T1.test.mjs'), 'export default true;\n');
    const videoFile = path.join(tmpRepo, '.aiteam', 'reviews', 'T1', 'chase.webm');
    createMockVideoWebm(videoFile);

    startStage(tmpRepo, 'implementation', 'T1', 'programmer', 'Programmer');
    fs.writeFileSync(chaseFile, 'var v = 1\n');
    completeStage(tmpRepo, 'implementation', 'T1', { outcome: 'PASS', filesChanged: ['chase.gd'], summary: 'impl' });
    startStage(tmpRepo, 'code-review', 'T1', 'reviewer', 'Reviewer');
    completeStage(tmpRepo, 'code-review', 'T1', { outcome: 'PASS', summary: 'ok' });
    startStage(tmpRepo, 'qa', 'T1', 'qa', 'QA');
    completeStage(tmpRepo, 'qa', 'T1', {
      outcome: 'PASS_WITH_MANUAL_VALIDATION',
      summary: 'Initial QA with video',
      motionEvidence: videoFile,
      checks: [{ name: 'Rendered bounds', executionMethod: 'rendered-measurement', actual: 'ok', passed: true }],
      manualChecks: ['Verify chase clip']
    });
    recordApproval(tmpRepo, { gate: 'qa', taskId: 'T1', decision: 'approved', response: 'ok', approvedBy: 'human-portal' });

    // Simulate rework triggered on previously human-approved task
    fs.writeFileSync(chaseFile, 'var v = 2\n');
    const sess = readSession(tmpRepo);
    assert.equal(checkAndInvalidateStaleTasks(tmpRepo, sess), true);
    writeSession(tmpRepo, sess);

    startStage(tmpRepo, 'implementation', 'T1', 'programmer', 'Programmer');
    completeStage(tmpRepo, 'implementation', 'T1', { outcome: 'PASS', filesChanged: ['chase.gd'], summary: 'rework' });
    startStage(tmpRepo, 'code-review', 'T1', 'reviewer', 'Reviewer');
    completeStage(tmpRepo, 'code-review', 'T1', { outcome: 'PASS', summary: 'ok' });
    startStage(tmpRepo, 'qa', 'T1', 'qa', 'QA');
    completeStage(tmpRepo, 'qa', 'T1', {
      outcome: 'PASS',
      summary: 'Automated rendered & unit checks green on rework',
      checks: [{ name: 'Rendered bounds', executionMethod: 'rendered-measurement', actual: 'ok', passed: true }],
      manualChecks: [],
      requiresManualValidation: false
    });

    const afterQa = readSession(tmpRepo);
    assert.equal(afterQa.taskLedger[0].status, 'qa-passed');
    assert.equal(afterQa.approvals['qa:T1']?.approvedBy, 'qa-rework-auto-approved');
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});
