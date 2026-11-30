const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');

const filename = path.resolve(__dirname, '../dist/main/main/main.js');
const requireMain = createRequire(filename);
const profile = { id: 'test', name: 'Repo', sources: {} };
const initial = { profiles: [profile], globalExclusions: [], outputDirectory: '' };
const activeToken = 'active-review';
const events = [];
let stored = structuredClone(initial);
let token = activeToken;
let rejectSave = false;
let saveBarrier;
let dialogResponse = 1;
let invoke;
let windowObject;

class SettingsStore {
  async load() {}
  get() { return structuredClone(stored); }
  async save(next) {
    events.push('save');
    await saveBarrier;
    if (rejectSave) throw new Error('Не удалось сохранить настройки.');
    stored = next;
    return this.get();
  }
}

class Engine {
  async recover() {}
  invalidate() { events.push('invalidate'); token = undefined; }
  async previewCode(currentToken) {
    if (currentToken !== token) throw new Error('Просмотр устарел');
    return { before: 'old', after: 'new' };
  }
}

class AppUpdater {
  status() { return { phase: 'idle' }; }
  async inspect() {}
}

class BrowserWindow {
  constructor() {
    windowObject = this;
    this.webContents = {
      mainFrame: {},
      setWindowOpenHandler() {},
      on() {},
      session: { setPermissionRequestHandler() {}, webRequest: { onBeforeRequest() {} } },
    };
  }
  on() {}
  async loadFile() {}
}

// Run the compiled Main with Electron and the store's I/O controlled by the fixture.
const overrides = {
  electron: {
    app: {
      on() {},
      getPath() { return '/fixture'; },
      getAppPath() { return '/fixture'; },
      requestSingleInstanceLock() { return true; },
      whenReady() { return Promise.resolve(); },
    },
    BrowserWindow,
    ipcMain: { handle(_name, handler) { invoke = handler; } },
    dialog: { async showMessageBox() { return { response: dialogResponse }; } },
    shell: {},
  },
  './infra/settings': { SettingsStore, parseRules: value => value, parseProfile: value => value },
  './infra/appUpdate': { AppUpdater },
  './engine': { Engine },
};
vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
  exports: {},
  process: { platform: process.platform, arch: process.arch, env: {}, on() {} },
  Error,
  __dirname: path.dirname(filename),
  require: key => overrides[key] ?? requireMain(key),
}, { filename });

function reset() {
  stored = structuredClone(initial);
  token = activeToken;
  events.length = 0;
}

async function run() {
  await new Promise(resolve => setImmediate(resolve));
  const event = { sender: windowObject.webContents, senderFrame: windowObject.webContents.mainFrame };
  const preview = () => invoke(event, 'previewCode', [activeToken, 'file.txt']);
  const cases = [
    ['saveFilters', [['*.tmp']]],
    ['saveProfile', [{ ...profile, name: 'Renamed' }]],
    ['deleteProfile', [profile.id]],
  ];
  for (const [command, args] of cases) {
    reset();
    rejectSave = true;
    assert.match((await invoke(event, command, args)).error, /Не удалось сохранить настройки/);
    assert.equal((await preview()).ok, true, command);
    assert.deepEqual(stored, initial);
    assert.deepEqual(events, ['save']);

    reset();
    rejectSave = false;
    let finishSave;
    saveBarrier = new Promise(resolve => { finishSave = resolve; });
    const result = invoke(event, command, args);
    try {
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(events, ['save']);
      assert.equal(token, activeToken);
      assert.match((await preview()).error, /Дождитесь/);
    } finally {
      finishSave();
      saveBarrier = undefined;
    }
    assert.equal((await result).ok, true, command);
    assert.equal((await preview()).ok, false, command);
    assert.notDeepEqual(stored, initial);
    assert.deepEqual(events, ['save', 'invalidate']);
    console.log(`${command}: failed save preserves preview, slow save locks IPC, success invalidates`);
  }

  reset();
  dialogResponse = 0;
  assert.equal((await invoke(event, 'deleteProfile', [profile.id])).ok, true);
  assert.equal((await preview()).ok, true);
  assert.deepEqual(stored, initial);
  assert.deepEqual(events, []);
  console.log('cancelled delete preserves settings and preview');
}

run().catch(error => { console.error(error); process.exitCode = 1; });
