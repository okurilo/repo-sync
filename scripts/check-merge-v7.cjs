const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { Engine } = require('../dist/main/main/engine.js');
const { SettingsStore } = require('../dist/main/main/infra/settings.js');
const { decode, loadTransport } = require('../dist/main/main/transport.js');

const git = (cwd, args) => execFileSync('git', args, { cwd, stdio: 'pipe' }).toString().trim();
const commit = (cwd, message) => { git(cwd, ['add', '.']); git(cwd, ['-c', 'user.name=QA', '-c', 'user.email=qa@example.invalid', 'commit', '-m', message]); };
const profile = (id, name, role, location, branch, outputDirectory = '') => ({ id, name, role, sources: { internal: { kind: 'local', location, branch } }, exclusions: [], includeIgnored: [], maxPartMB: 64, transportMode: 'compact', outputDirectory });
async function storeAt(directory, item, outputDirectory) {
  const store = new SettingsStore(directory); await store.load();
  await store.save({ schemaVersion: 6, globalExclusions: [], profiles: [item], outputDirectory, lastRepositories: [] }); return store;
}
async function runCase(root, conflicting, keepLocal = false, twoConflicts = false) {
  const suffix = twoConflicts ? 'conflict-twice' : conflicting ? keepLocal ? 'local' : 'conflict' : 'clean';
  const source = path.join(root, `source-${suffix}`); const target = path.join(root, `target-${suffix}`);
  await fs.mkdir(source); git(source, ['init', '-b', 'main']);
  const lines = Array.from({ length: 24 }, (_, index) => `line-${index + 1}`);
  lines[9] = '=======';
  const doc = values => `\uFEFF${values.join('\r\n')}\r\n`; await fs.writeFile(path.join(source, 'doc.txt'), doc(lines)); await fs.writeFile(path.join(source, 'asset.bin'), Buffer.from([0, 1, 2, 3])); await fs.writeFile(path.join(source, 'metadata.txt'), 'contact: first.last@example.com\n'); commit(source, 'A');
  const base = git(source, ['rev-parse', 'HEAD']);
  const incomingLines = lines.map((line, index) => index === 1 || (twoConflicts && index === 18) ? 'inner-change' : line);
  await fs.writeFile(path.join(source, 'doc.txt'), doc(incomingLines)); await fs.writeFile(path.join(source, 'asset.bin'), Buffer.from([0, 1, 2, 9])); await fs.writeFile(path.join(source, 'metadata.txt'), 'contact removed\n'); commit(source, 'B');
  const end = git(source, ['rev-parse', 'HEAD']); await fs.mkdir(target); git(target, ['init', '-b', 'main']); await fs.writeFile(path.join(target, 'doc.txt'), doc(lines)); await fs.writeFile(path.join(target, 'asset.bin'), Buffer.from([0, 1, 2, 3])); await fs.writeFile(path.join(target, 'metadata.txt'), 'contact: first.last@example.com\n'); commit(target, 'independent A');
  const external = doc(lines.map((line, index) => index === (conflicting ? 1 : 18) || (twoConflicts && index === 18) ? 'external-change' : line));
  await fs.writeFile(path.join(target, 'doc.txt'), external); commit(target, 'external work');
  const outputDirectory = path.join(root, `out-${suffix}`); await fs.mkdir(outputDirectory);
  const sender = profile(crypto.randomUUID(), 'sender', 'internal', source, 'main'); sender.transportMode = conflicting ? 'compact' : 'readable';
  const senderStore = await storeAt(path.join(root, `settings-sender-${suffix}`), sender, outputDirectory); const senderEngine = new Engine(senderStore);
  const analysis = await senderEngine.analyze(sender.id, 'outgoing', undefined, { mode: 'compare', fromBranch: 'main', fromCommit: base, toBranch: 'main', toCommit: end });
  assert.equal(analysis.sourceState, base); assert.equal(analysis.state, end); assert(analysis.entries.some(entry => entry.path === 'doc.txt'));
  const review = await senderEngine.selectExport(analysis.token, ['doc.txt', 'asset.bin', 'metadata.txt']);
  assert(review.findings.some(finding => finding.path === 'metadata.txt' && finding.reason.includes('исходная версия для слияния') && !finding.canReplace));
  const packageFiles = await senderEngine.exportPackage(analysis.token, review.findings.map(finding => finding.id), false);
  const markdown = await fs.readFile(packageFiles[0], 'utf8'); assert.match(markdown, /^# RepoSync transport v7/m); assert(!markdown.includes('"encoding":"BASE64"'));
  const receiver = profile(crypto.randomUUID(), 'receiver', 'external', target, 'main');
  const receiverStore = await storeAt(path.join(root, `settings-receiver-${suffix}`), receiver, ''); const receiverEngine = new Engine(receiverStore);
  const comparison = await receiverEngine.loadPackage(packageFiles[0], receiver.id);
  const prepared = await receiverEngine.preparePackage(comparison.token, ['doc.txt', 'asset.bin', 'metadata.txt']);
  if (conflicting) {
    assert.equal(prepared.conflicts?.length, 1);
    await assert.rejects(receiverEngine.applyImport(prepared.token), /разрешите конфликты/i);
    const resolved = keepLocal
      ? await receiverEngine.preparePackage(comparison.token, ['asset.bin', 'metadata.txt'])
      : await receiverEngine.preparePackage(comparison.token, ['doc.txt', 'asset.bin', 'metadata.txt'], ['doc.txt']);
    await receiverEngine.applyImport(resolved.token);
    const result = await fs.readFile(path.join(target, 'doc.txt'), 'utf8');
    assert.equal(result.includes('inner-change'), !keepLocal);
    assert.equal(result.includes('external-change'), keepLocal);
  } else {
    assert.equal(prepared.conflicts?.length, 0);
    const preview = await receiverEngine.previewCode(prepared.token, 'doc.txt');
    assert(preview.after.includes('inner-change')); assert(preview.after.includes('external-change'));
    assert.equal(preview.source?.after, doc(lines)); assert.equal(preview.sourceLabel, 'Исходная версия A');
    await receiverEngine.applyImport(prepared.token);
    const result = await fs.readFile(path.join(target, 'doc.txt'), 'utf8'); assert(result.includes('inner-change')); assert(result.includes('external-change'));
    assert(result.includes('\r\n=======\r\n'), 'literal separator must survive a clean merge');
  }
  assert.deepEqual(await fs.readFile(path.join(target, 'asset.bin')), Buffer.from([0, 1, 2, 9]));
  assert((await fs.readFile(path.join(target, 'doc.txt'))).subarray(0, 3).equals(Buffer.from([239, 187, 191])));
  assert((await fs.readFile(path.join(target, 'doc.txt'))).includes(Buffer.from('\r\n')));
  assert.equal(await fs.readFile(path.join(target, 'metadata.txt'), 'utf8'), 'contact removed\n');
}

async function runWorkingCase(root) {
  const source = path.join(root, 'source-working'); const outputDirectory = path.join(root, 'out-working');
  await fs.mkdir(source); await fs.mkdir(outputDirectory); git(source, ['init', '-b', 'main']);
  await fs.writeFile(path.join(source, 'doc.txt'), 'base\n'); commit(source, 'A');
  const store = await storeAt(path.join(root, 'settings-working'), profile(crypto.randomUUID(), 'working sender', 'internal', source, 'main'), outputDirectory);
  const engine = new Engine(store); await fs.writeFile(path.join(source, 'doc.txt'), 'working B\n');
  const analysis = await engine.analyze(store.get().profiles[0].id, 'outgoing', undefined, { mode: 'compare', fromBranch: 'main', toBranch: 'main', toWorking: true });
  assert.match(analysis.state, /^content:/); assert(analysis.entries.some(entry => entry.path === 'doc.txt'));
  await engine.selectExport(analysis.token, ['doc.txt']); await engine.exportPackage(analysis.token, [], false);
}

async function runReviewMasksCase(root) {
  const source = path.join(root, 'source-masks'); const outputDirectory = path.join(root, 'out-masks');
  await fs.mkdir(source); await fs.mkdir(outputDirectory); git(source, ['init', '-b', 'review-masks']);
  const beforeText = '\uFEFFcontact: info@example.invalid\r\nbefore';
  const afterText = '\uFEFFcontact: info@example.invalid\r\nafter';
  const beforeBinary = Buffer.from([0, 254, 0, 253]);
  const afterBinary = Buffer.concat([Buffer.from([0, 254]), Buffer.from('password=example-value\n'), Buffer.from([253, 0])]);
  await fs.writeFile(path.join(source, 'contact.txt'), beforeText);
  await fs.writeFile(path.join(source, 'asset.bin'), beforeBinary);
  commit(source, 'A'); const a = git(source, ['rev-parse', 'HEAD']);
  await fs.writeFile(path.join(source, 'contact.txt'), afterText);
  await fs.writeFile(path.join(source, 'asset.bin'), afterBinary);
  const overlappingText = "fullName: 'Alice Smith'\n";
  await fs.writeFile(path.join(source, 'name.txt'), overlappingText);
  commit(source, 'B'); const b = git(source, ['rev-parse', 'HEAD']);
  const item = profile(crypto.randomUUID(), 'review sender', 'internal', source, 'review-masks');
  const engine = new Engine(await storeAt(path.join(root, 'settings-masks'), item, outputDirectory));
  const analysis = await engine.analyze(item.id, 'outgoing', undefined, { mode: 'compare', fromBranch: 'review-masks', fromCommit: a, toBranch: 'review-masks', toCommit: b });
  const selected = ['contact.txt', 'asset.bin', 'name.txt'];
  const original = await engine.selectExport(analysis.token, selected);
  const current = original.findings.find(finding => finding.path === 'contact.txt' && !finding.id.startsWith('base-'));
  const base = original.findings.find(finding => finding.path === 'contact.txt' && finding.id.startsWith('base-'));
  const binary = original.findings.find(finding => finding.path === 'asset.bin');
  assert(current?.canReplace && base && binary);
  assert.equal(binary.canReplace, false, 'invalid UTF-8 in an attachment prevents replacement');
  assert.equal(base.canReplace, false);
  const overlappingIds = original.findings.filter(finding => finding.path === 'name.txt').map(finding => finding.id);
  assert.equal(overlappingIds.length, 2);
  const overlap = await engine.selectExport(analysis.token, selected, [overlappingIds[0]]);
  assert.deepEqual(new Set(overlap.redactedIds), new Set(overlappingIds), 'two findings can represent the same span');
  const review = await engine.selectExport(analysis.token, selected, [current.id]);
  assert.deepEqual(review.redactedIds, [current.id], 'overlapping offsets in version A do not count as a replacement');
  assert(review.findings.some(finding => finding.id === base.id), 'version A still needs an explicit decision');
  await assert.rejects(engine.selectExport(analysis.token, selected, [binary.id]), /нельзя заменить/i);
  await assert.rejects(engine.selectExport(analysis.token, selected, [base.id]), /нельзя заменить/i);
  const files = await engine.exportPackage(analysis.token, [binary.id, base.id, ...overlappingIds], true);
  const transport = await loadTransport(files[0]);
  const text = transport.records.find(record => record.path === 'contact.txt');
  const asset = transport.records.find(record => record.path === 'asset.bin');
  assert.deepEqual(decode(text), Buffer.from(afterText.replace('info@example.invalid', '*'.repeat('info@example.invalid'.length))));
  assert.deepEqual(decode(text.mergeBase), Buffer.from(beforeText));
  assert.deepEqual(decode(asset), afterBinary);
  assert.deepEqual(decode(asset.mergeBase), beforeBinary);
  assert.deepEqual(decode(transport.records.find(record => record.path === 'name.txt')), Buffer.from(overlappingText));
}

async function runAtomicRenameCase(root) {
  const source = path.join(root, 'source-rename'); const target = path.join(root, 'target-rename');
  const output = path.join(root, 'out-rename'); const branch = 'review-rename';
  await fs.mkdir(source); await fs.mkdir(output); git(source, ['init', '-b', branch]);
  const address = 'info@example.invalid';
  await fs.writeFile(path.join(source, 'old.txt'), `${address}\n`);
  commit(source, 'A'); const a = git(source, ['rev-parse', 'HEAD']);
  git(root, ['clone', source, target]);
  git(source, ['mv', 'old.txt', 'new.txt']);
  commit(source, 'B'); const b = git(source, ['rev-parse', 'HEAD']);

  const sender = profile(crypto.randomUUID(), 'sender', 'internal', source, branch);
  const senderEngine = new Engine(await storeAt(path.join(root, 'settings-rename-sender'), sender, output));
  const analysis = await senderEngine.analyze(sender.id, 'outgoing', undefined, { mode: 'compare', fromBranch: branch, fromCommit: a, toBranch: branch, toCommit: b });
  assert.equal(analysis.entries[0].operation, 'RENAME');
  const original = await senderEngine.selectExport(analysis.token, ['new.txt']);
  const current = original.findings.find(finding => !finding.id.startsWith('base-'));
  const base = original.findings.find(finding => finding.id.startsWith('base-'));
  assert(current && base);
  assert.equal(current.canReplace, false, 'a rename cannot be split by masking');
  assert.equal(base.canReplace, false);
  await assert.rejects(senderEngine.selectExport(analysis.token, ['new.txt'], [current.id]), /нельзя заменить/i);
  await assert.rejects(senderEngine.exportPackage(analysis.token, [], false), /Рассмотрите каждое/);
  const files = await senderEngine.exportPackage(analysis.token, [current.id, base.id], false);

  const receiver = profile(crypto.randomUUID(), 'receiver', 'external', target, branch);
  const store = await storeAt(path.join(root, 'settings-rename-receiver'), receiver, '');
  const receiverEngine = new Engine(store);
  for (const excluded of ['new.txt', 'old.txt']) {
    const settings = store.get(); settings.globalExclusions = [excluded]; await store.save(settings);
    const comparison = await receiverEngine.loadPackage(files[0], receiver.id);
    assert.deepEqual(comparison.entries.map(entry => [entry.operation, entry.path, entry.oldPath]), [['RENAME', 'new.txt', 'old.txt']]);
    assert.equal(comparison.entries[0].excludedBy, excluded);
    const selected = comparison.entries.filter(entry => !entry.excludedBy).map(entry => entry.path);
    await assert.rejects(receiverEngine.preparePackage(comparison.token, selected), /список выбранных файлов/i);
    assert.equal(await fs.readFile(path.join(target, 'old.txt'), 'utf8'), `${address}\n`);
  }
  const settings = store.get(); settings.globalExclusions = []; await store.save(settings);
  const comparison = await receiverEngine.loadPackage(files[0], receiver.id);
  const preview = await receiverEngine.preparePackage(comparison.token, ['new.txt']);
  assert.equal(preview.conflicts.length, 0);
  await receiverEngine.applyImport(preview.token);
  await assert.rejects(fs.readFile(path.join(target, 'old.txt')), { code: 'ENOENT' });
  assert.equal(await fs.readFile(path.join(target, 'new.txt'), 'utf8'), `${address}\n`);
}

async function runUnavailableAttachmentsCase(root) {
  const source = path.join(root, 'unavailable-source'); const target = path.join(root, 'unavailable-target');
  const output = path.join(root, 'unavailable-out'); const branch = 'review-attachments';
  const asset = Buffer.from([0, 254, 255]);
  await fs.mkdir(source); await fs.mkdir(output); git(source, ['init', '-b', branch]);
  await fs.writeFile(path.join(source, 'doc.txt'), 'before\n');
  await fs.writeFile(path.join(source, 'old.md'), asset);
  commit(source, 'A'); const a = git(source, ['rev-parse', 'HEAD']);
  git(root, ['clone', source, target]);
  git(source, ['mv', 'old.md', 'new.md']);
  await fs.writeFile(path.join(source, 'doc.txt'), 'after\n');
  commit(source, 'B'); const b = git(source, ['rev-parse', 'HEAD']);
  const sender = profile(crypto.randomUUID(), 'sender', 'internal', source, branch);
  const senderEngine = new Engine(await storeAt(path.join(root, 'unavailable-sender'), sender, output));
  const analysis = await senderEngine.analyze(sender.id, 'outgoing', undefined, { mode: 'compare', fromBranch: branch, fromCommit: a, toBranch: branch, toCommit: b });
  const selected = ['doc.txt', 'new.md'];
  await senderEngine.selectExport(analysis.token, selected);
  const files = await senderEngine.exportPackage(analysis.token, [], false);
  const receiver = profile(crypto.randomUUID(), 'receiver', 'external', target, branch);
  const receiverEngine = new Engine(await storeAt(path.join(root, 'unavailable-receiver'), receiver, ''));
  const attachments = files.filter(file => /\.(?:base)?binary\d+\.md$/.test(file));
  assert.equal(attachments.length, 2, 'binary rename has attachments for both versions');
  const allSelected = await receiverEngine.loadPackage([...attachments, ...files.filter(file => !attachments.includes(file))], receiver.id);
  assert.deepEqual(allSelected.entries.map(entry => entry.path).sort(), ['doc.txt', 'new.md']);
  for (const filename of attachments) {
    await fs.rm(filename);
    const comparison = await receiverEngine.loadPackage(files[0], receiver.id);
    assert.deepEqual(comparison.unavailablePaths, ['new.md']);
    assert.deepEqual(comparison.entries.map(entry => entry.path), ['doc.txt']);
    const preview = await receiverEngine.preparePackage(comparison.token, ['doc.txt']);
    await receiverEngine.applyImport(preview.token);
    assert.equal(await fs.readFile(path.join(target, 'doc.txt'), 'utf8'), 'after\n');
    assert.deepEqual(await fs.readFile(path.join(target, 'old.md')), asset);
    await assert.rejects(fs.readFile(path.join(target, 'new.md')), { code: 'ENOENT' });
    git(target, ['restore', '--', 'doc.txt']);

    await fs.writeFile(filename, Buffer.from([0, 254, 1]));
    await assert.rejects(receiverEngine.loadPackage(files[0], receiver.id), /вложение повреждено/i);
    await fs.writeFile(filename, asset);
  }
  await senderEngine.discardPending(sender.id);
  const binaryOnly = await senderEngine.analyze(sender.id, 'outgoing', undefined, { mode: 'compare', fromBranch: branch, fromCommit: a, toBranch: branch, toCommit: b });
  await senderEngine.selectExport(binaryOnly.token, ['new.md']);
  const binaryFiles = await senderEngine.exportPackage(binaryOnly.token, [], false);
  await fs.rm(binaryFiles.find(file => /\.basebinary\d+\.md$/.test(file)));
  const empty = await receiverEngine.loadPackage(binaryFiles[0], receiver.id);
  assert.deepEqual(empty.entries, []);
  assert.deepEqual(empty.unavailablePaths, ['new.md']);
  await assert.rejects(receiverEngine.preparePackage(empty.token, []), /нужны вложения/i);
  await assert.rejects(receiverEngine.preflight(binaryFiles[0], target, receiver.id), /нужны вложения/i);
  assert.deepEqual(await fs.readFile(path.join(target, 'old.md')), asset);
}

async function runCombinedFindingLimit(root) {
  const source = path.join(root, 'source-finding-limit'); const output = path.join(root, 'out-finding-limit');
  await fs.mkdir(source); await fs.mkdir(output); git(source, ['init', '-b', 'main']);
  const fixture = 'sample@example.invalid\n';
  await fs.writeFile(path.join(source, 'contacts.txt'), fixture.repeat(5000));
  commit(source, 'A'); const a = git(source, ['rev-parse', 'HEAD']);
  await fs.appendFile(path.join(source, 'contacts.txt'), fixture);
  commit(source, 'B'); const b = git(source, ['rev-parse', 'HEAD']);
  const sender = profile(crypto.randomUUID(), 'sender', 'internal', source, 'main');
  const engine = new Engine(await storeAt(path.join(root, 'finding-limit-sender'), sender, output));
  const analysis = await engine.analyze(sender.id, 'outgoing', undefined, { mode: 'compare', fromBranch: 'main', fromCommit: a, toBranch: 'main', toCommit: b });
  await assert.rejects(engine.selectExport(analysis.token, ['contacts.txt']), /10[\s\u00a0]000/);
}

async function runVersionGuards(root) {
  const source = path.join(root, 'source-guards'); const outputDirectory = path.join(root, 'out-guards');
  await fs.mkdir(source); await fs.mkdir(outputDirectory); git(source, ['init', '-b', 'main']);
  await fs.writeFile(path.join(source, 'doc.txt'), 'A\n'); commit(source, 'A'); const a = git(source, ['rev-parse', 'HEAD']);
  await fs.writeFile(path.join(source, 'doc.txt'), 'B\n'); commit(source, 'B'); const b = git(source, ['rev-parse', 'HEAD']);
  const item = profile(crypto.randomUUID(), 'guard sender', 'internal', source, 'main'); const store = await storeAt(path.join(root, 'settings-guards'), item, outputDirectory); const engine = new Engine(store);
  const same = await engine.analyze(item.id, 'outgoing', undefined, { mode: 'compare', fromBranch: 'main', toBranch: 'main' });
  assert.equal(same.entries.length, 0);
  const pinned = await engine.analyze(item.id, 'outgoing', undefined, { mode: 'compare', fromBranch: 'main', fromCommit: a, toBranch: 'main', toCommit: b });
  await engine.selectExport(pinned.token, ['doc.txt']); await fs.writeFile(path.join(source, 'doc.txt'), 'C\n'); commit(source, 'C');
  await engine.exportPackage(pinned.token, [], false);
  const floatingProfile = { ...item, id: crypto.randomUUID() }; const floatingStore = await storeAt(path.join(root, 'settings-floating'), floatingProfile, outputDirectory); const floatingEngine = new Engine(floatingStore);
  const floating = await floatingEngine.analyze(floatingProfile.id, 'outgoing', undefined, { mode: 'compare', fromBranch: 'main', fromCommit: a, toBranch: 'main' });
  await floatingEngine.selectExport(floating.token, ['doc.txt']); await fs.writeFile(path.join(source, 'doc.txt'), 'D\n'); commit(source, 'D');
  await assert.rejects(floatingEngine.exportPackage(floating.token, [], false), /Источник изменился/i);
}

(async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'reposync-merge-v7-'));
  try {
    await runReviewMasksCase(root);
    await runAtomicRenameCase(root);
    await runUnavailableAttachmentsCase(root);
    await runCombinedFindingLimit(root);
    await runCase(root, false); await runCase(root, true); await runCase(root, true, true); await runCase(root, true, false, true); await runWorkingCase(root); await runVersionGuards(root);
    console.log('Transport v7 / three-way merge checks passed: independent Git histories, working-copy B, branch guards, source/local/incoming preview, CRLF/BOM preservation, DLP for A, Markdown attachment selection, binary attachment integrity and omission, atomic rename, literal separator, conflict blocks, incoming choice and keep-local exclusion.');
  }
  finally { await fs.rm(root, { recursive: true, force: true }); }
})().catch(error => { console.error(error); process.exitCode = 1; });
