import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { Buffer } from 'node:buffer';
import { setImmediate } from 'node:timers';
import vm from 'node:vm';
import ts from 'typescript';
import * as helpers from './ssh-manager-helpers.ts';
import { MandatoryUpdateBusinessGate } from './mandatory-update-business-gate.ts';
import { deviceRuleSnapshots } from './device-rule-snapshots.ts';
import * as ruleHelpers from '../ipc/handlers/rule-handler-helpers.ts';
import * as parser from './usg-parser.ts';

/* eslint-disable @typescript-eslint/no-explicit-any -- VM fixture reflects transpiled exports and a fake ssh2 stream. */

// A VRP-like shell: prompt after login, honours `screen-length 0 temporary`, otherwise pages
// long output at "---- More ----" and waits for a space.
const fakeVrpShell = (
  lines: string[],
  options: { pagingSupported: boolean; redrawBeforeEcho?: boolean; stallWith?: string }
) => {
  const written: string[] = [];
  let pagingOff = false;
  const stream: any = new EventEmitter();
  stream.stderr = new EventEmitter();
  let pending: string[] = [];
  const send = (text: string) => setImmediate(() => stream.emit('data', Buffer.from(text)));
  const page = () => {
    const chunk = pending.splice(0, pagingOff ? pending.length : 3);
    send(chunk.map((line) => line + '\r\n').join(''));
    send(pending.length ? '  ---- More ----' : '<usg6300>');
  };
  stream.write = (text: string) => {
    written.push(text);
    const line = text.replace(/\n$/, '');
    if (text === ' ') {
      send('\x1b[16D                \x1b[16D');
      page();
    } else if (line === helpers.DISABLE_PAGING_COMMAND) {
      pagingOff = options.pagingSupported;
      if (options.redrawBeforeEcho) send('\r\n<usg6300>');
      send(
        line +
          '\r\n' +
          (options.pagingSupported
            ? 'Info: takes effect on this terminal.'
            : 'Error: Unrecognized command') +
          '\r\n<usg6300>'
      );
    } else if (options.stallWith) {
      send(line + '\r\n' + options.stallWith);
    } else {
      send(line + '\r\n');
      pending = [...lines];
      page();
    }
    return true;
  };
  stream.end = () => setImmediate(() => stream.emit('close'));
  setImmediate(() => send('Info: The max number of VTY users is 5.\r\n<usg6300>'));
  return { stream, written };
};

const loadManager = (Client = class {}) => {
  const source = readFileSync(new URL('./ssh-manager.ts', import.meta.url), 'utf8');
  const compiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
  }).outputText;
  const exports: any = {};
  const noop = async () => {};
  const modules: Record<string, unknown> = {
    ssh2: { Client },
    events: { EventEmitter },
    buffer: { Buffer },
    './logger': { logger: { info: noop, warning: noop, error: noop, success: noop } },
    './prisma-client': { prisma: { config: { findUnique: async () => null } } },
    './ssh-manager-helpers': helpers,
  };
  vm.runInNewContext(compiled, {
    exports,
    require: (name: string) => {
      if (!(name in modules)) throw new Error(`Unexpected dependency ${name}`);
      return modules[name];
    },
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    setImmediate,
    Buffer,
  });
  return exports;
};

const interfaceLines = Array.from({ length: 10 }, (_, index) =>
  index === 0
    ? 'Dialer0                           203.0.113.7/32       up         up(s)'
    : `GigabitEthernet0/0/${index}             192.168.${index}.1/24       up         up`
);

for (const pagingSupported of [true, false]) {
  test(`a long read completes ${pagingSupported ? 'with paging turned off' : 'by paging through More'}`, async () => {
    const { SSHManager } = loadManager();
    const manager = new SSHManager();
    const shell = fakeVrpShell(interfaceLines, { pagingSupported });
    manager.connections.set('d', { shell: (callback: any) => callback(undefined, shell.stream) });
    const result = await manager.executeCommand(
      'd',
      'display ip interface brief | include /',
      5000
    );
    assert.equal(result.success, true, result.error);
    assert.equal(result.complete, true);
    assert.equal(shell.written[0], helpers.DISABLE_PAGING_COMMAND + '\n');
    assert.match(result.output, /203\.0\.113\.7\/32/);
    assert.match(result.output, /192\.168\.9\.1\/24/);
    assert.doesNotMatch(result.output, /More/);
  });
}

test('a shell that never opens times out saying so, without device output', async () => {
  const { SSHManager } = loadManager();
  const manager = new SSHManager();
  manager.connections.set('d', { shell: () => {} });
  const result = await manager.executeCommand('d', 'display ip interface brief | include /', 50);
  assert.equal(result.success, false);
  assert.match(result.error, /VTY/);
});
test('a prompt redrawn before the paging echo does not leak its error into the result', async () => {
  const { SSHManager } = loadManager();
  const manager = new SSHManager();
  const shell = fakeVrpShell(interfaceLines, { pagingSupported: false, redrawBeforeEcho: true });
  manager.connections.set('d', { shell: (callback: any) => callback(undefined, shell.stream) });
  const result = await manager.executeCommand('d', 'display ip interface brief | include /', 5000);
  assert.equal(result.success, true, result.error);
  assert.doesNotMatch(result.output, /Unrecognized/);
});

test('a read that stalls mid-output reports the stage but never the device output', async () => {
  const { SSHManager } = loadManager();
  const manager = new SSHManager();
  const shell = fakeVrpShell([], {
    pagingSupported: true,
    stallWith: ' ike peer x\r\n  pre-shared-key %^%#secret%^%#\r\n',
  });
  manager.connections.set('d', { shell: (callback: any) => callback(undefined, shell.stream) });
  const result = await manager.executeCommand('d', 'display current-configuration', 300);
  assert.equal(result.success, false);
  assert.match(result.error, /命令已发送/);
  assert.doesNotMatch(result.error, /secret|pre-shared/);
});
test('a shell the device never opens is retried once on a fresh connection', async () => {
  const { SSHManager } = loadManager();
  const manager = new SSHManager();
  let reconnects = 0;
  manager.connections.set('d', { shell: () => {}, end: () => {} });
  manager.connectionConfigs.set('d', { host: 'h', port: 22, username: 'u' });
  manager.connect = async (id: string) => {
    reconnects += 1;
    // The device only greets once the channel exists, so the fake shell starts here.
    const shell = fakeVrpShell(interfaceLines, { pagingSupported: true });
    manager.connections.set(id, {
      shell: (callback: any) => callback(undefined, shell.stream),
      end: () => {},
    });
    return { success: true, message: 'ok' };
  };
  const result = await manager.executeCommand('d', 'display ip interface brief | include /', 10000);
  assert.equal(reconnects, 1);
  assert.equal(result.success, true, result.error);
  assert.match(result.output, /203\.0\.113\.7\/32/);
});

test('a finished command closes its channel instead of only sending EOF', async () => {
  const { SSHManager } = loadManager();
  const manager = new SSHManager();
  const shell = fakeVrpShell(interfaceLines, { pagingSupported: true });
  let closed = false;
  shell.stream.close = () => {
    closed = true;
  };
  manager.connections.set('d', { shell: (callback: any) => callback(undefined, shell.stream) });
  const result = await manager.executeCommand('d', 'display ip interface brief | include /', 5000);
  assert.equal(result.success, true, result.error);
  assert.equal(closed, true);
});
test('a device that drops the connection after each command is logged in to again', async () => {
  const { SSHManager } = loadManager();
  const manager = new SSHManager();
  let logins = 0;
  const login = () => {
    logins += 1;
    const shell = fakeVrpShell(interfaceLines, { pagingSupported: true });
    // VRP ends the SSH connection once the command's channel is closed.
    shell.stream.close = () => manager.connections.delete('d');
    manager.connections.set('d', {
      shell: (callback: any) => callback(undefined, shell.stream),
      end: () => {},
    });
  };
  login();
  manager.connectionConfigs.set('d', { host: 'h', port: 22, username: 'u' });
  manager.connect = async () => {
    login();
    return { success: true, message: 'ok' };
  };
  const first = await manager.executeCommand('d', 'display ip interface brief | include /', 5000);
  const second = await manager.executeCommand('d', 'display ip interface brief | include /', 5000);
  assert.equal(first.success, true, first.error);
  assert.equal(second.success, true, second.error);
  assert.equal(logins, 2);
  // After an explicit disconnect the manager must not log in again on its own.
  await manager.disconnect('d');
  const after = await manager.executeCommand('d', 'display ip interface brief | include /', 500);
  assert.equal(after.success, false);
  assert.equal(logins, 2);
});

test('a refused channel is retried on a new connection right away', async () => {
  const { SSHManager } = loadManager();
  const manager = new SSHManager();
  manager.connections.set('d', {
    shell: (callback: any) => callback(new Error('Channel open failure')),
    end: () => {},
  });
  manager.connectionConfigs.set('d', { host: 'h', port: 22, username: 'u' });
  manager.connect = async (id: string) => {
    const shell = fakeVrpShell(interfaceLines, { pagingSupported: true });
    manager.connections.set(id, {
      shell: (callback: any) => callback(undefined, shell.stream),
      end: () => {},
    });
    return { success: true, message: 'ok' };
  };
  const started = Date.now();
  const result = await manager.executeCommand('d', 'display ip interface brief | include /', 10000);
  assert.equal(result.success, true, result.error);
  assert.ok(Date.now() - started < 2500);
});
test('a connection that is closing (shell throws) is replaced, not left running in the background', async () => {
  const { SSHManager } = loadManager();
  const manager = new SSHManager();
  let logins = 0;
  manager.connections.set('d', {
    shell: () => {
      throw new Error('Not connected');
    },
    end: () => {},
  });
  manager.connectionConfigs.set('d', { host: 'h', port: 22, username: 'u' });
  manager.connect = async (id: string) => {
    logins += 1;
    const shell = fakeVrpShell(interfaceLines, { pagingSupported: true });
    manager.connections.set(id, {
      shell: (callback: any) => callback(undefined, shell.stream),
      end: () => {},
    });
    return { success: true, message: 'ok' };
  };
  const result = await manager.executeCommand('d', 'display ip interface brief | include /', 5000);
  assert.equal(result.success, true, result.error);
  // Nothing may log in again after the command has finished.
  await new Promise((resolve) => setTimeout(resolve, 3300));
  assert.equal(logins, 1);
});

const connectionFixture = () => {
  const clients: MockClient[] = [];
  class MockClient extends EventEmitter {
    connect() {
      clients.push(this);
      setImmediate(() => this.emit('ready'));
    }
    end() {}
    shell?: (callback: any) => void;
    reset() {
      this.emit('error', new Error('The connection is closed by SSH server'));
      this.emit('error', new Error('read ECONNRESET'));
    }
  }
  const { sshManager: manager } = loadManager(MockClient);
  const errors: string[] = [];
  manager.on('error', (_id: string, error: Error) => errors.push(error.message));
  const login = async () => {
    const result = await manager.connect('d', { host: 'test', port: 22, username: 'test' });
    assert.equal(result.success, true);
    return clients[clients.length - 1];
  };
  return { manager, errors, login, clients };
};

test('one reset per connection, even when an older client closes late', async () => {
  const { manager, login, errors } = connectionFixture();
  const old = await login();
  await manager.disconnect('d');
  const current = await login();
  current.reset();
  assert.equal(errors.length, 1);
  old.emit('close');
  old.reset();
  assert.equal(errors.length, 1);
  current.emit('close');
  (await login()).reset();
  assert.equal(errors.length, 2);
});

test('intentional channel close is quiet but the next command can still fail', async () => {
  const { manager, login, errors } = connectionFixture();
  const client = await login();
  const shell = fakeVrpShell(interfaceLines, { pagingSupported: true });
  client.shell = (cb) => cb(null, shell.stream);
  shell.stream.close = () => client.reset();
  assert.equal((await manager.executeCommand('d', 'display ip interface brief')).success, true);
  assert.deepEqual(errors, []);
  const next = fakeVrpShell([], { pagingSupported: true, stallWith: 'partial' });
  client.shell = (cb) => cb(null, next.stream);
  const result = manager.executeCommand('d', 'display current-configuration', 1000);
  await new Promise((resolve) => setImmediate(resolve));
  client.reset();
  next.stream.emit('close');
  assert.equal((await result).success, false);
  assert.equal(errors.length, 1);
});

test('a closed batch ignores late data and never sends another command', async () => {
  const { manager, login, clients, errors } = connectionFixture();
  const client = await login();
  const stream: any = new EventEmitter();
  stream.stderr = new EventEmitter();
  const sent: string[] = [];
  stream.write = (line: string) => sent.push(line);
  client.shell = (cb) => cb(null, stream);
  const result = manager.executeBatchCommands('d', ['save', 'y'], 1000);
  await new Promise((resolve) => setImmediate(resolve));
  stream.emit('data', Buffer.from('<usg>'));
  client.reset();
  stream.emit('close');
  stream.emit('data', Buffer.from('save\r\nContinue? [Y/N]'));
  assert.equal((await result).success, false);
  assert.equal(clients.length, 1);
  assert.deepEqual(sent, ['save\n']);
  assert.equal(errors.length, 1);
});

function comparisonFixture() {
  const { sshManager: manager } = loadManager();
  const gate = new MandatoryUpdateBusinessGate();
  const device = { id: 'd', host: 'old', port: 22 };
  const saved: Array<parser.ParsedNatRule & { id: string }> = [];
  const reads: string[] = [];
  deviceRuleSnapshots.invalidate('d');
  manager.connect = async (_id: string, config: { host: string }) => {
    reads.push(config.host);
    return { success: true };
  };
  manager.executeCommand = async () => ({ success: true, complete: true, output: '' });
  const handlers: Record<string, any> = {};
  const modules: Record<string, unknown> = {
    electron: { ipcMain: { handle: (name: string, fn: any) => (handlers[name] = fn) } },
    '../../services/prisma-client': {
      prisma: {
        device: { findUnique: async () => ({ ...device }) },
        natRule: { findMany: async () => saved.map((row) => ({ ...row })) },
      },
    },
    '../../services/credential-manager': { credentialManager: { getCredential: async () => ({}) } },
    '../../services/ssh-manager': { sshManager: manager },
    '../../services/mandatory-update-business-gate': { mandatoryUpdateBusinessGate: gate },
    '../../services/device-rule-snapshots': { deviceRuleSnapshots },
    '../../services/usg-parser': parser,
    './rule-handler-helpers': ruleHelpers,
    './shared': { assertSupportedDeviceAccess: () => {} },
  };
  const source = readFileSync(new URL('../ipc/handlers/rule-handlers.ts', import.meta.url), 'utf8');
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports: any = {};
  vm.runInNewContext(compiled, { exports, require: (name: string) => modules[name] ?? {} });
  exports.registerRuleHandlers();
  return {
    manager,
    device,
    gate,
    reads,
    saved,
    getAll: () => handlers['rule:getAll']({}, 'd'),
    compare: (force = false) => handlers['rule:compareWithDevice']({}, 'd', force),
  };
}

test('rule comparisons wait together for the monitor, re-read the target and keep writes exclusive', async () => {
  const { manager, device, compare, reads } = comparisonFixture();
  let release!: () => void;
  const busy = manager.withDeviceOperation(
    'd',
    () => new Promise<void>((done) => (release = done))
  );
  const results = Promise.all([compare(), compare(true), compare(true)]);
  const completed = assert.doesNotReject(results);
  await assert.rejects(
    manager.withDeviceOperation('d', async () => {}),
    /设备任务正在进行/
  );
  await manager.withDeviceOperation('other', async () => {});
  device.host = 'new';
  release();
  await busy;
  await completed;
  await compare();
  assert.deepEqual(reads, ['new']);
  await compare(true);
  assert.deepEqual(reads, ['new', 'new']);
});

test('a queued comparison returns the same IP it classified after an automated update', async () => {
  const { manager, compare, getAll, saved } = comparisonFixture();
  const output = 'nat server web protocol tcp global 1.2.3.4 80 inside 192.168.1.2 80';
  const [rule] = parser.usgParser.parseNatServerSnapshot(output, true);
  saved.push({ ...rule, id: 'web', globalIp: '1.2.3.3' });
  manager.executeCommand = async () => ({ success: true, complete: true, output });
  let pending;
  await manager.withDeviceOperation('d', async () => {
    pending = compare();
    assert.equal((await getAll())[0].globalIp, '1.2.3.3');
    saved[0].globalIp = '1.2.3.4';
  });
  const result = await pending;
  assert.equal(result.states.web, 'synced');
  assert.equal(result.localRules[0].globalIp, '1.2.3.4');
});

test('maintenance during a queued comparison prevents a new SSH login', async () => {
  const { manager, compare, gate, reads } = comparisonFixture();
  let release!: () => void;
  const busy = manager.withDeviceOperation(
    'd',
    () => new Promise<void>((done) => (release = done))
  );
  const blocked = assert.rejects(compare(), /暂时停止|维护/);
  gate.block();
  release();
  await busy;
  await blocked;
  await gate.waitForIdle();
  assert.deepEqual(reads, []);
});
test('an expired wait never takes the lock or runs later', async () => {
  const { sshManager: manager } = loadManager();
  let ran = false;
  await manager.withDeviceOperation('d', async () => {
    await assert.rejects(
      manager.withDeviceOperation(
        'd',
        async () => {
          ran = true;
        },
        20
      ),
      /稍后重试比对/
    );
    assert.equal(manager.isDeviceBusy('d'), true);
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(manager.isDeviceBusy('d'), false);
  assert.equal(ran, false);
});

test('a failed forced comparison discards the formerly valid snapshot and permits a retry', async () => {
  const { manager, compare, reads } = comparisonFixture();
  await compare();
  const execute = manager.executeCommand;
  manager.executeCommand = async () => ({ success: true, output: '', complete: false });
  await assert.rejects(compare(true));
  manager.executeCommand = execute;
  await compare();
  assert.equal(reads.length, 3);
});

test('a fragmented configuration handles split pager markers, escapes and prompt', async () => {
  const { sshManager: manager } = loadManager();
  const stream: any = new EventEmitter();
  stream.stderr = new EventEmitter();
  const sent: string[] = [];
  stream.write = (text: string) => sent.push(text);
  stream.end = () => stream.emit('close');
  manager.connections.set('d', { shell: (cb: any) => cb(null, stream) });
  const command = 'display current-configuration';
  const read = manager.executeCommand('d', command, 2000);
  await new Promise((resolve) => setImmediate(resolve));
  const send = (text: string) => stream.emit('data', Buffer.from(text));
  send('<usg>');
  send(helpers.DISABLE_PAGING_COMMAND + '\r\n<usg>');
  send(command + '\r\n');
  for (let i = 0; i < 1000; i++) send('rule-' + i + '\r\n');
  send(' ---- Mo');
  send('re ----');
  send('\x1b[16');
  send('Dlast rule\r\n<us');
  send('g>');
  const result = await read;
  assert.equal(result.complete, true);
  assert.equal(result.output.split('\n').length, 1001);
  assert.match(result.output, /rule-999\nlast rule$/);
  assert.deepEqual(sent, [helpers.DISABLE_PAGING_COMMAND + '\n', command + '\n', ' ']);
});

test('authentication rejection stays visible and a late ready event cannot restore the login', async () => {
  class Denied extends EventEmitter {
    connect() {
      this.emit('error', Object.assign(new Error('denied'), { level: 'client-authentication' }));
      this.emit('ready');
    }
  }
  const { sshManager: manager } = loadManager(Denied);
  const errors: string[] = [];
  manager.on('error', (_id: string, error: Error) => errors.push(error.message));
  const config = { host: 'test', username: 'test', port: 22 };
  manager.connectionConfigs.set('d', config);
  assert.equal((await manager.connect('d', config)).success, false);
  assert.equal(manager.isConnected('d'), false);
  assert.deepEqual(errors, ['denied']);
  assert.equal(manager.connectionConfigs.has('d'), false);
});
/* eslint-enable @typescript-eslint/no-explicit-any */
