'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const dgram = require('node:dgram');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const qr = require('../shared/qr-svg.cjs');
const { createSyncStore } = require('../shared/sync-store.cjs');

function encodeVarint(value) {
  let n = BigInt(value);
  const bytes = [];
  do {
    let b = Number(n & 0x7fn);
    n >>= 7n;
    if (n > 0n) b |= 0x80;
    bytes.push(b);
  } while (n > 0n);
  return Buffer.from(bytes);
}

function encodeStringField(fn, text) {
  const payload = Buffer.from(String(text), 'utf8');
  return Buffer.concat([encodeVarint((BigInt(fn) << 3n) | 2n), encodeVarint(payload.length), payload]);
}

function createConvDb(dbPath, { cid, tid, source, projectId, workspaceUri, stepCount }) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE trajectory_meta (
      trajectory_id text PRIMARY KEY,
      cascade_id text,
      trajectory_type integer,
      source integer
    );
    CREATE TABLE steps (
      idx integer PRIMARY KEY,
      step_type integer NOT NULL DEFAULT 0,
      status integer NOT NULL DEFAULT 0,
      has_subtrajectory numeric NOT NULL DEFAULT false,
      metadata blob,
      error_details blob,
      permissions blob,
      task_details blob,
      render_info blob,
      step_payload blob,
      step_format integer NOT NULL DEFAULT 0
    );
    CREATE TABLE gen_metadata (
      idx integer PRIMARY KEY,
      data blob,
      size integer NOT NULL DEFAULT 0
    );
    CREATE TABLE executor_metadata (idx integer PRIMARY KEY, data blob);
    CREATE TABLE parent_references (idx integer PRIMARY KEY, data blob);
    CREATE TABLE trajectory_metadata_blob (id text PRIMARY KEY, data blob);
    CREATE TABLE battle_mode_infos (idx integer PRIMARY KEY, data blob);
  `);
  db.prepare('INSERT INTO trajectory_meta (trajectory_id, cascade_id, trajectory_type, source) VALUES (?, ?, 4, ?)').run(
    tid,
    cid,
    source
  );
  const metaBlob = Buffer.concat([
    encodeStringField(6, cid),
    ...(workspaceUri ? [encodeStringField(7, workspaceUri)] : []),
    encodeStringField(18, projectId),
  ]);
  db.prepare("INSERT INTO trajectory_metadata_blob (id, data) VALUES ('main', ?)").run(metaBlob);
  const insStep = db.prepare('INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, 3, ?)');
  for (let i = 0; i < stepCount; i += 1) {
    insStep.run(i, i % 2 === 0 ? 14 : 15, Buffer.from(`step-${i}`, 'utf8'));
  }
  db.close();
}

function seedSummaryDb(rootDir, row) {
  const sumPath = path.join(rootDir, 'conversation_summaries.db');
  const db = new DatabaseSync(sumPath);
  db.exec(`
    CREATE TABLE IF NOT EXISTS conversation_summaries (
      conversation_id text PRIMARY KEY,
      title text NOT NULL DEFAULT "",
      preview text NOT NULL DEFAULT "",
      step_count integer NOT NULL DEFAULT 0,
      last_modified_time datetime NOT NULL,
      workspace_uris text NOT NULL,
      status text NOT NULL DEFAULT "",
      source text NOT NULL DEFAULT "",
      project_id text NOT NULL DEFAULT "",
      agent_name text NOT NULL DEFAULT "",
      parent_conversation_id text NOT NULL DEFAULT "",
      nesting_depth integer NOT NULL DEFAULT 0,
      battle_id text NOT NULL DEFAULT "",
      winning_conversation_id text NOT NULL DEFAULT "",
      not_fully_idle numeric NOT NULL DEFAULT false,
      killed numeric NOT NULL DEFAULT false,
      last_user_input_time datetime NOT NULL,
      last_user_input_step_index integer NOT NULL DEFAULT -1,
      app_data_dir text NOT NULL DEFAULT "",
      raw_summary blob,
      group_id text NOT NULL DEFAULT ""
    );
  `);
  db.prepare(`
    INSERT OR REPLACE INTO conversation_summaries (
      conversation_id, title, preview, step_count, last_modified_time,
      workspace_uris, status, source, project_id, nesting_depth,
      not_fully_idle, killed, last_user_input_time, last_user_input_step_index,
      app_data_dir, raw_summary, group_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, '', ?, 0, 0, 0, ?, 0, ?, ?, '')
  `).run(
    row.cid,
    row.title,
    row.title,
    row.stepCount,
    '2026-12-18 00:00:00.0000000+00:00',
    row.workspaceUris,
    row.status || 'CASCADE_RUN_STATUS_IDLE',
    row.projectId,
    '2026-12-18 00:00:00.0000000+00:00',
    row.appDataDir,
    Buffer.alloc(0)
  );
  db.close();
}

test('QR matrix, SVG/terminal rendering, and agypad:// pairing URI round-trip', () => {
  const secretHex = crypto.randomBytes(32).toString('hex');
  const uri = qr.buildPairingUri({
    ip: '192.168.31.88',
    port: 4403,
    secretHex,
    pcName: 'Workstation-01',
  });
  assert.ok(uri.startsWith('agypad://pair?'));

  const parsed = qr.parsePairingUri(uri);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.ip, '192.168.31.88');
  assert.equal(parsed.port, 4403);
  assert.equal(parsed.secretHex, secretHex);
  assert.equal(parsed.pcName, 'Workstation-01');

  const matrix = qr.encodeQrMatrix(uri);
  assert.equal(matrix.modules.length, matrix.size);
  assert.equal(matrix.size, 17 + 4 * matrix.version);
  // Top-left 7x7 finder outer border + dark module
  assert.equal(matrix.modules[0][0], true);
  assert.equal(matrix.modules[1][1], false);
  assert.equal(matrix.modules[3][3], true);
  assert.equal(matrix.modules[matrix.size - 8][8], true);

  const svg = qr.renderQrSvg(uri);
  assert.ok(svg.startsWith('<svg '));
  assert.ok(svg.includes('<path d="M'));

  const term = qr.renderQrTerminal(uri);
  assert.ok(term.includes('█'));
});

test('ECDH + AES-256-GCM 6-digit PIN pairing succeeds over UDP and rejects wrong PIN', async () => {
  const secretHex = crypto.randomBytes(32).toString('hex');
  const session = qr.createPcPairSession({ pcName: 'TestPC', ttlMs: 30000 });
  const wrongPin = session.pin === '000000' ? '111111' : '000000';

  const offer = qr.parsePairOfferPacket(session.packet);
  assert.ok(offer);
  assert.equal(offer.pcName, 'TestPC');
  assert.equal(qr.verifyPairOfferPin(offer, wrongPin), false);
  assert.equal(qr.createPadPairClaim(offer, wrongPin), null);
  assert.equal(qr.verifyPairOfferPin(offer, session.pin), true);

  // Forged claim rejected
  const badRes = qr.completePcPairOffer(
    session,
    `AGY_PAIR_CLAIM:${session.offerId}:${'04' + 'ab'.repeat(64)}:${'00'.repeat(32)}`,
    secretHex
  );
  assert.equal(badRes.ok, false);

  // Real UDP exchange on localhost ephemeral ports
  const pcUdp = dgram.createSocket('udp4');
  const padUdp = dgram.createSocket('udp4');

  try {
    await new Promise((res) => pcUdp.bind(0, '127.0.0.1', res));
    await new Promise((res) => padUdp.bind(0, '127.0.0.1', res));
    const pcPort = pcUdp.address().port;

    pcUdp.on('message', (msg, rinfo) => {
      const done = qr.completePcPairOffer(session, msg.toString('utf8'), secretHex);
      if (done.ok) {
        pcUdp.send(Buffer.from(done.packet, 'utf8'), rinfo.port, rinfo.address);
      }
    });

    const claim = qr.createPadPairClaim(offer, session.pin);
    assert.ok(claim);

    const recovered = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('UDP pairing timed out')), 2000);
      padUdp.on('message', (msg) => {
        const out = qr.decryptPadPairDone(msg.toString('utf8'), claim.offerId, claim.aesKey);
        if (out) {
          clearTimeout(timer);
          resolve(out);
        }
      });
      padUdp.send(Buffer.from(claim.packet, 'utf8'), pcPort, '127.0.0.1');
    });

    assert.equal(recovered, secretHex);
  } finally {
    pcUdp.close();
    padUdp.close();
  }
});

test('Bidirectional SQLite + Protobuf sync updates steps and restores Windows workspace metadata', () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'agypad-sync-test-'));
  try {
    const desktopRoot = path.join(tmpBase, 'desktop', 'antigravity');
    const cliRoot = path.join(tmpBase, 'tablet', 'antigravity-cli');
    const desktopState = path.join(tmpBase, 'desktop-state');
    const cliState = path.join(tmpBase, 'cli-state');

    const cid1 = '11111111-1111-4111-8111-111111111111';
    const tid1 = '22222222-2222-4222-8222-222222222222';
    const cid2 = '33333333-3333-4333-8333-333333333333';
    const tid2 = '44444444-4444-4444-8444-444444444444';

    // 1. Seed Desktop conversation cid1 (4 steps, Windows project)
    createConvDb(path.join(desktopRoot, 'conversations', `${cid1}.db`), {
      cid: cid1,
      tid: tid1,
      source: 1,
      projectId: 'proj-win-99',
      workspaceUri: 'file:///c%3A/Users/Tester/MyRepo',
      stepCount: 4,
    });
    fs.mkdirSync(path.join(desktopRoot, 'annotations'), { recursive: true });
    fs.writeFileSync(path.join(desktopRoot, 'annotations', `${cid1}.pbtxt`), 'title:"桌面发起的会话"\n', 'utf8');
    fs.mkdirSync(path.join(desktopRoot, 'brain', cid1, '.system_generated'), { recursive: true });
    fs.writeFileSync(path.join(desktopRoot, 'brain', cid1, 'artifact.md'), '# hello\n', 'utf8');
    fs.writeFileSync(path.join(desktopRoot, 'brain', cid1, '.system_generated', 'secret.log'), 'skip-me', 'utf8');
    seedSummaryDb(desktopRoot, {
      cid: cid1,
      title: '桌面发起的会话',
      stepCount: 4,
      workspaceUris: '["file:///c%3A/Users/Tester/MyRepo"]',
      projectId: 'proj-win-99',
      appDataDir: 'antigravity',
    });

    const desktopStore = createSyncStore({ clientId: 'desktop', clientRoot: desktopRoot, stateDir: desktopState });
    const cliStore = createSyncStore({ clientId: 'cli', clientRoot: cliRoot, stateDir: cliState });

    // 2. Sync Desktop -> CLI
    const deskManifest = desktopStore.listManifest();
    assert.equal(deskManifest.ok, true);
    assert.equal(deskManifest.items.length, 1);
    assert.equal(deskManifest.items[0].cid, cid1);
    assert.equal(deskManifest.items[0].stepCount, 4);

    const exp1 = desktopStore.exportConversation(cid1);
    assert.equal(exp1.ok, true);
    const impCli1 = cliStore.importConversation(exp1);
    assert.equal(impCli1.ok, true);
    assert.equal(impCli1.stepCount, 4);

    // Check CLI stripped Windows workspace URI, copied artifact.md, skipped .system_generated
    assert.equal(fs.existsSync(path.join(cliRoot, 'brain', cid1, 'artifact.md')), true);
    assert.equal(fs.existsSync(path.join(cliRoot, 'brain', cid1, '.system_generated', 'secret.log')), false);
    const cliSum = new DatabaseSync(path.join(cliRoot, 'conversation_summaries.db'), { readOnly: true });
    const cliRow = cliSum.prepare('SELECT project_id, workspace_uris, app_data_dir FROM conversation_summaries WHERE conversation_id = ?').get(cid1);
    cliSum.close();
    assert.equal(cliRow.project_id, 'default-cli-project');
    assert.equal(cliRow.workspace_uris, '[]');
    assert.equal(cliRow.app_data_dir, 'antigravity-cli');

    // 3. Continue cid1 on CLI (+3 steps = 7) AND create new cid2 on CLI (2 steps)
    const cliConv1 = new DatabaseSync(path.join(cliRoot, 'conversations', `${cid1}.db`));
    const ins = cliConv1.prepare('INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, 3, ?)');
    for (let i = 4; i < 7; i += 1) ins.run(i, i % 2 === 0 ? 14 : 15, Buffer.from(`cli-step-${i}`, 'utf8'));
    cliConv1.close();

    createConvDb(path.join(cliRoot, 'conversations', `${cid2}.db`), {
      cid: cid2,
      tid: tid2,
      source: 17,
      projectId: 'default-cli-project',
      workspaceUri: '',
      stepCount: 2,
    });
    fs.mkdirSync(path.join(cliRoot, 'annotations'), { recursive: true });
    fs.writeFileSync(path.join(cliRoot, 'annotations', `${cid2}.pbtxt`), 'title:"平板新建会话"\n', 'utf8');

    // 4. Sync CLI -> Desktop
    const cliManifest = cliStore.listManifest();
    assert.equal(cliManifest.items.length, 2);

    const expBack1 = cliStore.exportConversation(cid1);
    assert.equal(expBack1.stepCount, 7);
    const impDesk1 = desktopStore.importConversation(expBack1);
    assert.equal(impDesk1.ok, true);
    assert.equal(impDesk1.updatedExisting, true);
    assert.equal(impDesk1.stepCount, 7);

    const expNew2 = cliStore.exportConversation(cid2);
    const impDesk2 = desktopStore.importConversation(expNew2);
    assert.equal(impDesk2.ok, true);
    assert.equal(impDesk2.updatedExisting, false);

    // Check Desktop restored Windows project_id & workspace_uris on cid1 and set outside-of-project on cid2
    const deskSum = new DatabaseSync(path.join(desktopRoot, 'conversation_summaries.db'), { readOnly: true });
    const dRow1 = deskSum.prepare('SELECT step_count, project_id, workspace_uris, app_data_dir FROM conversation_summaries WHERE conversation_id = ?').get(cid1);
    const dRow2 = deskSum.prepare('SELECT step_count, project_id, workspace_uris, app_data_dir FROM conversation_summaries WHERE conversation_id = ?').get(cid2);
    deskSum.close();

    assert.equal(dRow1.step_count, 7);
    assert.equal(dRow1.project_id, 'proj-win-99');
    assert.equal(dRow1.workspace_uris, '["file:///c%3A/Users/Tester/MyRepo"]');
    assert.equal(dRow1.app_data_dir, 'antigravity');

    assert.equal(dRow2.step_count, 2);
    assert.equal(dRow2.project_id, 'outside-of-project');
    assert.equal(dRow2.app_data_dir, 'antigravity');

    // 5. Guards: reject older payload over newer local steps, and skip running target
    const staleSkip = desktopStore.importConversation({ ...expNew2, stepCount: 1 });
    assert.equal(staleSkip.skipped, true);
    assert.equal(staleSkip.reason, 'local_newer');

    const deskWriteSum = new DatabaseSync(path.join(desktopRoot, 'conversation_summaries.db'));
    deskWriteSum.prepare("UPDATE conversation_summaries SET status = 'CASCADE_RUN_STATUS_RUNNING' WHERE conversation_id = ?").run(cid2);
    deskWriteSum.close();
    const runningSkip = desktopStore.importConversation({ ...expNew2, stepCount: 5 });
    assert.equal(runningSkip.skipped, true);
    assert.equal(runningSkip.reason, 'target_running');
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});
