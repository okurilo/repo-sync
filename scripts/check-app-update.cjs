const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { execFileSync } = require('node:child_process');
const gitModule = require('../dist/main/main/infra/git.js');
const { EventEmitter } = require('node:events');
const { appVersionLabel } = require('../dist/main/shared/types.js');
const { AppUpdater, sameUpdatePath, updateManifest, appInstallScript } = require('../dist/main/main/infra/appUpdate.js');

async function checkToolDiscovery() {
  const code = await fs.readFile(path.join(__dirname, '../dist/main/main/infra/appUpdate.js'), 'utf8');
  const load = (platform, env, shellResult = '', shellError = null, nvm = [], files = []) => {
    const selectedPath = platform === 'win32' ? path.win32 : path.posix;
    const home = platform === 'win32' ? 'C:\\Users\\QA' : '/fixture';
    const calls = []; const exported = {};
    const valid = new Set(files.map(value => selectedPath.normalize(value)));
    const sandbox = {
      exports: exported, process: { platform, arch: 'arm64', env }, Buffer, setTimeout, clearTimeout,
      require: name => {
        if (name === 'node:path') return selectedPath;
        if (name === 'node:os') return { homedir: () => home };
        if (name === 'node:child_process') return { execFile: (shell, args, options, callback) => { calls.push({ shell, args, options }); callback(shellError, typeof shellResult === 'function' ? shellResult(shell, options) : shellResult); } };
        if (name === 'node:fs') return { constants: { X_OK: 1, R_OK: 4 }, access: (file, mode, callback) => { calls.push({ file, mode }); callback(valid.has(selectedPath.normalize(file)) && (selectedPath.basename(file).startsWith('node') ? mode === 1 : mode === 4) ? null : new Error('unavailable')); } };
        if (name === 'node:fs/promises') return { readdir: async () => nvm, realpath: async file => selectedPath.normalize(file) };
        if (name === './git') return {};
        if (name === '../transport') return { object: value => { if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid object'); return value; } };
        return require(name);
      },
    };
    vm.runInNewContext(code, sandbox);
    return { discover: exported.updateTools, calls };
  };
  const direct = load('darwin', { PATH: '/tools' }, '', null, [], ['/tools/node', '/tools/npm']);
  assert.equal((await direct.discover()).npm, '/tools/npm');
  assert(!direct.calls.some(call => call.shell)); // npm is readable, not necessarily executable
  const nvm = load('darwin', { PATH: '/usr/bin', NVM_DIR: '/custom/nvm' }, '', null, ['v22.14.0'], ['/custom/nvm/versions/node/v22.14.0/bin/node', '/custom/nvm/versions/node/v22.14.0/bin/npm']);
  assert.equal((await nvm.discover()).node, '/custom/nvm/versions/node/v22.14.0/bin/node');
  const shell = load('darwin', { PATH: '/usr/bin', SHELL: '/bin/zsh' }, 'startup notice\n' + JSON.stringify({node:'/login/node', PATH:'/login:/usr/bin'}) + '\n/login/npm\n', null, [], ['/login/node', '/login/npm']);
  const tools = await shell.discover();
  assert.equal(tools.node, '/login/node'); assert(tools.env.PATH.startsWith('/login'));
  const call = shell.calls.find(item => item.shell);
  assert.equal(call.options.timeout, 5000); assert.equal(call.options.killSignal, 'SIGKILL');
  assert(call.args[1].includes('process.execPath')); assert(call.args[1].endsWith('command -v npm'));
  const dir = '/Applications/Node.js/ARM/node-v22.16.0-darwin-arm64/bin';
  const profile = load('darwin', { PATH: '/usr/bin', SHELL: '/bin/zsh' }, shell => shell === '/bin/bash' ? 'Загружен .bash_profile\n' + JSON.stringify({ node: dir + '/node', PATH: dir + ':/usr/bin', NODE_EXTRA_CA_CERTS: '/fixture/cacerts.pem', NODE_TLS_REJECT_UNAUTHORIZED: '1' }) + '\n' + dir + '/npm\n' : '', null, [], [dir + '/node', dir + '/npm']);
  const profileTools = await profile.discover();
  assert.equal(profileTools.node, dir + '/node'); assert(profileTools.env.PATH.includes(dir));
  assert.equal(profileTools.env.NODE_EXTRA_CA_CERTS, '/fixture/cacerts.pem');
  assert.equal(profileTools.env.NODE_TLS_REJECT_UNAUTHORIZED, '1');
  assert.equal(profile.calls.filter(item => item.shell).map(item => item.shell).join(','), '/bin/zsh,/bin/bash');
  const unsafe = load('darwin', { PATH: '/usr/bin' }, JSON.stringify({ node: '/login/node', PATH: '/login', NODE_TLS_REJECT_UNAUTHORIZED: '0' }) + '\n/login/npm\n', null, [], ['/login/node', '/login/npm']);
  assert.equal((await unsafe.discover()).env.NODE_TLS_REJECT_UNAUTHORIZED, undefined);
  const controller = new AbortController();
  const aborted = load('darwin', {PATH:'/usr/bin'}, () => { controller.abort(); return ''; });
  await assert.rejects(aborted.discover(controller.signal), /отменено/);
  assert.equal(aborted.calls.filter(item => item.shell).length, 1);
  const failure = load('darwin', { PATH: '/usr/bin' }, '', new Error('timeout'));
  await assert.rejects(failure.discover(), /не удалось найти Node.js или npm/);
  const windows = load('win32', { PATH: 'C:\\Node', ProgramFiles: 'C:\\Program Files' }, '', null, [], ['C:\\Node\\node.exe', 'C:\\Node\\node_modules\\npm\\bin\\npm-cli.js']);
  assert.equal((await windows.discover()).node, 'C:\\Node\\node.exe');
  assert(!windows.calls.some(call => call.shell));
}

async function checkCommandOutput(directory) {
  const updater = new AppUpdater(directory, directory, 'unused-target', () => assert.fail('Unexpected quit'));
  updater.root = directory;
  await assert.rejects(updater.command(process.execPath, ['-e', "process.stdout.write('x'.repeat(10000));process.stderr.write('bootstrap missing marker');process.exitCode=1"], process.env, 'Fixture'), error => error.message.includes('bootstrap missing marker') && error.message.length < 4200);
  await assert.rejects(updater.command(process.execPath, ['-e', 'setInterval(()=>{},1000)'], process.env, 'Fixture', 100), /превышено время/);
  updater.state.phase = 'building';
  const pending = updater.command(process.execPath, ['-e', 'setInterval(()=>{},1000)'], process.env, 'Fixture');
  const rejected = assert.rejects(pending, /отменено/);
  updater.cancel(); await rejected;
}

async function checkInstaller(failInstall) {
  const folders = new Map([['target', 'old'], ['incoming', 'new']]);
  const launched = [];
  let firstRename = true;
  const fakeFs = {
    writeFile: async () => {},
    rename: async (from, to) => {
      if (from === 'target' && firstRename) {
        firstRename = false;
        throw Object.assign(new Error('temporary lock'), { code: 'EBUSY' });
      }
      if (failInstall && from === 'incoming' && to === 'target') throw new Error('replacement failed');
      assert(folders.has(from) && !folders.has(to));
      folders.set(to, folders.get(from));
      folders.delete(from);
    },
  };
  const fakeProcesses = {
    spawn: executable => {
      launched.push(executable);
      const child = new EventEmitter();
      child.unref = () => {};
      queueMicrotask(() => child.emit('spawn'));
      return child;
    },
  };
  await vm.runInNewContext(appInstallScript, {
    require: name => name === 'node:fs/promises' ? fakeFs : name === 'node:child_process' ? fakeProcesses : path,
    process: {
      argv: ['node', 'install.cjs', '99999', 'target', 'incoming', 'backup', 'report', 'RepoSync.exe'],
      platform: 'win32',
      kill: () => { throw Object.assign(new Error('exited'), { code: 'ESRCH' }); },
    },
    setTimeout: callback => setTimeout(callback, 0),
  });
  assert.equal(folders.get('target'), failInstall ? 'old' : 'new');
  assert.equal(launched[0], path.join('target', 'RepoSync.exe'));
  if (!failInstall) assert.equal(folders.get('backup'), 'old');
}

async function checkRevisionDetection(directory) {
  if (process.platform !== 'darwin' && process.platform !== 'win32') return;
  const source = path.join(directory, 'source'); const data = path.join(directory, 'data');
  const runGit = args => execFileSync('git', args, { cwd: source, stdio: 'pipe' }).toString().trim();
  const commit = () => { runGit(['add', '.']); runGit(['-c', 'user.name=QA', '-c', 'user.email=qa@example.invalid', 'commit', '-m', 'fixture']); };
  await fs.mkdir(source);
  runGit(['init', '-b', 'main']);
  await fs.copyFile(path.join(directory, 'package.json'), path.join(source, 'package.json'));
  await fs.writeFile(path.join(source, '.gitignore'), 'dist/\n'); commit();
  const installed = runGit(['rev-parse', 'HEAD']);
  await fs.mkdir(path.join(source, 'dist'));
  const revision = path.join(source, 'dist/app-revision.json');
  await fs.writeFile(revision, JSON.stringify({ schemaVersion: 2, version: '1.0.1', commit: installed, branch: 'main' }));
  runGit(['update-ref', 'refs/remotes/origin/main', installed]);
  const actualGit = gitModule.git;
  let offline = false; let failClone = false;
  gitModule.git = async (cwd, args, ...rest) => {
    if (args[0] === 'remote' && args[1] === 'get-url') return Buffer.from('https://github.com/okurilo/repo-sync.git');
    if (args[0] === 'fetch') { if (offline) throw new Error('offline fixture'); return Buffer.alloc(0); }
    if (args[0] === 'clone') {
      if (failClone) { await fs.mkdir(args.at(-1)); throw new Error('interrupted clone'); }
      return actualGit(cwd, args.map(arg => arg === 'https://github.com/okurilo/repo-sync.git' ? source : arg), ...rest);
    }
    return actualGit(cwd, args, ...rest);
  };
  try {
    const updater = new AppUpdater(data, source, 'unused-target', () => assert.fail('Unexpected quit'));
    assert.equal(updater.status().installedVersion, '1.0.1');
    let state = await updater.inspect();
    assert.equal(state.installedCommit, installed);
    assert.equal(state.heads.main, installed);
    await assert.rejects(updater.update('main'), /нет доступного обновления/);
    await fs.writeFile(path.join(source, 'new.txt'), 'new'); commit();
    const latest = runGit(['rev-parse', 'HEAD']);
    await fs.writeFile(revision, JSON.stringify({ schemaVersion: 1, commit: latest, branch: 'main' }));
    state = await updater.inspect();
    assert.equal(state.installedCommit, installed);
    assert.equal(state.heads.main, installed); // changing checkout is not an installed update
    runGit(['update-ref', 'refs/remotes/origin/main', latest]);
    state = await updater.inspect();
    assert.notEqual(state.heads.main, state.installedCommit);
    offline = true; await assert.rejects(updater.inspect(), /offline/);
    assert.equal(updater.status().phase, 'error');
    assert.equal(updater.status().installedCommit, installed);
    assert.equal(updater.status().installedVersion, '1.0.1');
    offline = false;
    const managedData = path.join(directory, 'managed-data');
    const standalone = new AppUpdater(managedData, path.join(directory, 'installed-app'), 'unused-target', () => assert.fail('Unexpected quit'), revision);
    failClone = true; await assert.rejects(standalone.inspect(), /interrupted clone/);
    assert(!(await fs.readdir(managedData)).some(name => name.startsWith('app-source')));
    failClone = false; state = await standalone.inspect();
    assert.equal(state.root, await fs.realpath(path.join(managedData, 'app-source')));
    await fs.writeFile(path.join(managedData, 'app-update-source.txt'), path.join(directory, 'removed-source'));
    state = await new AppUpdater(managedData, path.join(directory, 'installed-app'), 'unused-target', () => assert.fail('Unexpected quit'), revision).inspect();
    assert.equal(state.root, await fs.realpath(path.join(managedData, 'app-source')));
    const rejected = path.join(directory, 'wrong-checkout'); await fs.mkdir(rejected); await fs.writeFile(path.join(rejected, 'preserve.txt'), 'user file');
    await fs.writeFile(path.join(managedData, 'app-update-source.txt'), rejected);
    state = await new AppUpdater(managedData, path.join(directory, 'installed-app'), 'unused-target', () => assert.fail('Unexpected quit'), revision).inspect();
    assert.equal(state.root, await fs.realpath(path.join(managedData, 'app-source')));
    assert.equal(await fs.readFile(path.join(rejected, 'preserve.txt'), 'utf8'), 'user file');
  } finally { gitModule.git = actualGit; }
}

async function checkScopedCancellation(directory) {
  if (process.platform === 'win32') return; // native process wrapper below uses a POSIX executable
  const bin = path.join(directory, 'bin'); await fs.mkdir(bin);
  const started = path.join(directory, 'started');
  const finish = path.join(directory, 'finish');
  await fs.writeFile(path.join(bin, 'git'), `#!${process.execPath}\nconst fs=require('fs');fs.appendFileSync(${JSON.stringify(started)},'started\\n');if(process.argv.includes('owned'))setInterval(()=>{},1000);else {const timer=setInterval(()=>{if(fs.existsSync(${JSON.stringify(finish)})){clearInterval(timer);process.stdout.write('foreground completed')}},10);}`, { mode: 0o755 });
  const previousPath = process.env.PATH; process.env.PATH = bin + path.delimiter + previousPath;
  const updater = new AppUpdater(directory, directory, 'unused-target', () => assert.fail('Unexpected quit'));
  updater.root = directory; updater.state.phase = 'checking';
  const foregroundAbort = new AbortController();
  const owned = updater.repo(['owned']); const cancelled = assert.rejects(owned, /отменено/); void cancelled.catch(() => {});
  const foreground = gitModule.git(directory, ['foreground'], undefined, undefined, 10_000, foregroundAbort.signal); void foreground.catch(() => {});
  try {
    const deadline = performance.now() + 5000;
    for (;;) {
      try { if ((await fs.readFile(started, 'utf8')).split('started').length >= 3) break; } catch { /* both processes must start */ }
      assert(performance.now() < deadline, 'both Git fixtures must signal readiness'); await new Promise(resolve => setTimeout(resolve, 10));
    }
    updater.cancel(); await cancelled;
    await fs.writeFile(finish, '');
    assert.equal((await foreground).toString(), 'foreground completed');
  } finally {
    updater.cancel(); foregroundAbort.abort();
    await Promise.allSettled([cancelled, foreground]);
    process.env.PATH = previousPath;
  }
}

async function checkUpdateBuildHandoff(directory) {
  if (process.platform !== 'darwin') return;
  const branch = 'updates';
  const origin = path.join(directory, 'update-origin'); const checkout = path.join(directory, 'update-checkout');
  const target = path.join(directory, 'Installed.app'); const executable = 'Contents/MacOS/RepoSync';
  const runGit = (cwd, args) => execFileSync('git', args, { cwd, stdio: 'pipe' }).toString().trim();
  const commit = cwd => {
    runGit(cwd, ['add', '.']);
    runGit(cwd, ['-c', 'user.name=QA', '-c', 'user.email=qa@example.invalid', 'commit', '-m', 'fixture']);
    return runGit(cwd, ['rev-parse', 'HEAD']);
  };
  await fs.mkdir(origin); runGit(origin, ['init', '-b', branch]);
  await fs.copyFile(path.join(directory, 'package.json'), path.join(origin, 'package.json'));
  await fs.writeFile(path.join(origin, 'package-lock.json'), '{}');
  const installed = commit(origin);
  await fs.writeFile(path.join(origin, 'upstream.txt'), 'advertised update'); const advertised = commit(origin);
  runGit(directory, ['clone', origin, checkout]);
  await fs.writeFile(path.join(checkout, 'local.txt'), 'local commit'); const local = commit(checkout);
  await fs.mkdir(path.dirname(path.join(target, executable)), { recursive: true });
  await fs.writeFile(path.join(target, executable), 'installed executable', { mode: 0o755 });
  const canonicalCheckout = await fs.realpath(checkout);
  const newUpdater = () => {
    const updater = new AppUpdater(path.join(directory, 'update-data'), checkout, target, () => assert.fail('Invalid update must not quit'));
    Object.assign(updater.state, { phase: 'idle', branches: [branch], heads: { [branch]: advertised }, installedCommit: installed });
    updater.root = canonicalCheckout;
    return updater;
  };
  const actualGit = gitModule.git;
  const signingKeys = ['CSC_NAME', 'CSC_LINK', 'CSC_KEYCHAIN'];
  const signingEnv = signingKeys.map(key => process.env[key]);
  gitModule.git = async (cwd, args, ...rest) => args.slice(0, 2).join(' ') === 'remote get-url'
    ? Buffer.from('https://github.com/okurilo/repo-sync.git') : actualGit(cwd, args, ...rest);
  try {
    const ahead = newUpdater(); let attemptedBuild = false;
    ahead.command = async () => { attemptedBuild = true; throw new Error('Unexpected build'); };
    await assert.rejects(ahead.update(branch), /локальная ветка отличается/i);
    assert.equal(runGit(checkout, ['rev-parse', 'HEAD']), local);
    assert.equal(attemptedBuild, false);

    runGit(checkout, ['branch', 'kept-local', local]);
    runGit(checkout, ['switch', '--detach', advertised]);
    runGit(checkout, ['branch', '-f', branch, advertised]);
    runGit(checkout, ['switch', branch]);
    for (const key of signingKeys) delete process.env[key];
    for (const configuredSigner of [false, true]) {
      if (configuredSigner) process.env.CSC_NAME = 'Fixture signer';
      const updater = newUpdater(); let staging;
      updater.command = async (file, args) => {
        if (args[1] === 'run') {
          assert.equal(args.includes('--config.mac.identity=-'), !configuredSigner);
          assert.equal(args.includes('--config.mac.hardenedRuntime=false'), !configuredSigner);
          assert.equal(args.includes('--config.mac.notarize=false'), !configuredSigner);
          const output = args.find(arg => arg.startsWith('--config.directories.output=')).slice('--config.directories.output='.length);
          const appFolder = process.arch === 'arm64' ? 'mac-arm64' : 'mac';
          const builtExecutable = path.join(output, appFolder, 'RepoSync.app', executable);
          await fs.mkdir(path.dirname(builtExecutable), { recursive: true });
          await fs.writeFile(builtExecutable, 'fixture update');
        } else if (file === '/usr/bin/ditto') {
          staging = args[1];
          await fs.cp(args[0], staging, { recursive: true });
        } else if (file === '/usr/bin/codesign') {
          assert(staging);
          assert.deepEqual(args, ['--verify', '--deep', '--strict', staging]);
          assert.equal(await fs.readFile(path.join(staging, executable), 'utf8'), 'fixture update');
          throw new Error('fixture invalid signature');
        }
      };
      await assert.rejects(updater.update(branch), /fixture invalid signature/);
      assert.equal(await fs.readFile(path.join(target, executable), 'utf8'), 'installed executable');
      await assert.rejects(fs.stat(staging), { code: 'ENOENT' });
    }
  } finally {
    gitModule.git = actualGit;
    for (const [index, key] of signingKeys.entries()) {
      if (signingEnv[index] === undefined) delete process.env[key]; else process.env[key] = signingEnv[index];
    }
  }
}

(async () => {
  await checkToolDiscovery();
  assert(sameUpdatePath('C:/Users/Oleg/repo-sync', 'c:\\Users\\oleg\\repo-sync', 'win32'));
  assert(!sameUpdatePath('C:/Users/Oleg/other', 'C:\\Users\\Oleg\\repo-sync', 'win32'));
  assert(!sameUpdatePath('/tmp/RepoSync', '/tmp/reposync', 'darwin'));
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'reposync-update-check-'));
  try {
    const manifest = { version: '1.0.1', name: 'reposync', build: { appId: 'local.reposync.desktop', productName: 'RepoSync' }, scripts: { 'dist:mac': 'electron-builder --mac', 'dist:win': 'electron-builder --win' } };
    await fs.writeFile(path.join(root, 'package.json'), JSON.stringify(manifest));
    assert.equal((await updateManifest(root, 'darwin')).script, 'dist:mac');
    assert.equal((await updateManifest(root, 'win32')).script, 'dist:win');
    await fs.mkdir(path.join(root, 'dist'));
    const revision = path.join(root, 'dist/app-revision.json');
    const installed = 'a'.repeat(40);
    for (const schemaVersion of [1, 2]) {
      await fs.writeFile(revision, JSON.stringify({ schemaVersion, version: '1.2.3', branch: 'feature/windows', commit: installed }));
      const updater = new AppUpdater(root, root, 'unused-target', () => assert.fail('Unexpected quit'), revision);
      assert.equal(updater.status().installedCommit, installed);
      assert.equal(updater.status().installedVersion, schemaVersion === 1 ? '1.0.1' : '1.2.3');
      assert.equal(appVersionLabel(updater.status()), `v${schemaVersion === 1 ? '1.0.1' : '1.2.3'} · feature/windows`);
      await fs.writeFile(revision, '{}');
      assert.equal(updater.status().installedCommit, installed);
    }
    for (const data of ['{', JSON.stringify({ schemaVersion: 3, commit: installed, version: '99.0.0' })]) {
      await fs.writeFile(revision, data);
      const state = new AppUpdater(root, root, 'unused-target', () => {}, revision).status();
      assert.equal(state.installedVersion, '1.0.1'); assert.equal(state.installedCommit, undefined);
    }
    assert.equal(appVersionLabel({ installedVersion: '1.0.1', installedBranch: 'main' }), 'v1.0.1');
    assert.equal(appVersionLabel(null), 'Версия не определена');
    await checkRevisionDetection(root);
    await checkScopedCancellation(root);
    await checkCommandOutput(root);
    await checkUpdateBuildHandoff(root);
    await fs.writeFile(path.join(root, 'package.json'), JSON.stringify({ ...manifest, name: 'other' }));
    await assert.rejects(updateManifest(root, 'win32'), /исходников RepoSync/);
    await checkInstaller(false);
    await checkInstaller(true);
    console.log('App update checks passed: Node/npm discovery, Windows paths, platform scripts, update revision, macOS signature handoff, scoped cancellation, locks, backup and rollback. Native apps were not launched.');
  } finally { await fs.rm(root, { recursive: true, force: true }); }
})().catch(error => { console.error(error); process.exitCode = 1; });
