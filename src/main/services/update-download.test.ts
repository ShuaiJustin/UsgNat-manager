import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type RequestListener } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { withUnverifiedDownloadCleanup, type DownloadProgress } from './custom-updater-helpers.ts';
import { downloadInstaller } from './update-download.ts';

const serve = async (t: TestContext, size: number, listener: RequestListener) => {
  const server = createServer(listener);
  const dir = mkdtempSync(join(tmpdir(), 'usg-download-test-'));
  t.after(() => {
    server.closeAllConnections();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const progress: DownloadProgress[] = [];
  const options = {
    url: `http://127.0.0.1:${address.port}/setup`,
    filePath: join(dir, 'setup.exe'),
    size,
    userAgent: 'test',
    onProgress: (value: DownloadProgress) => progress.push(value),
  };
  return { options, progress };
};

test(
  'four bounded ranges use a redirected URL, resume only missing bytes and report signed total without Content-Length',
  { timeout: 10000 },
  async (t) => {
    const data = randomBytes(8 * 1024 ** 2 + 13);
    const ranges: number[][] = [];
    const pending: Array<() => void> = [];
    let received = false;
    const releaseResponses = () => {
      if (received && pending.length === 4) pending.splice(0).forEach((finish) => finish());
    };
    let redirects = 0;
    const { options, progress } = await serve(t, data.length, (req, res) => {
      if (req.url === '/setup') {
        res.writeHead(302, { location: `/file?attempt=${++redirects}` }).end();
        return;
      }
      const match = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? '');
      assert.ok(match);
      const [, start, end] = match.map(Number);
      ranges.push([start, end]);
      res.writeHead(206, { 'Content-Range': `bytes ${start}-${end}/${data.length}` });
      res.flushHeaders();
      if (start === 0) {
        res.write(data.subarray(0, 131072));
        pending.push(() => res.destroy());
      } else if (ranges.length <= 4) {
        pending.push(() => res.end(data.subarray(start, end + 1)));
      } else {
        res.end(data.subarray(start, end + 1));
      }
      // Hold all four responses until the initial bytes reach disk, even on a busy CI runner.
      releaseResponses();
    });
    const resolved: string[] = [];
    await downloadInstaller({
      ...options,
      onProgress: (value) => {
        options.onProgress(value);
        received = value.transferred > 0;
        releaseResponses();
      },
      resolveAgent: async (url) => {
        resolved.push(url);
        return undefined;
      },
    });
    assert.equal(redirects, 2);
    assert.equal(resolved.length, 7);
    assert.equal(ranges.length, 5);
    const [resume, end] = ranges[4];
    assert.ok(resume > 0 && resume <= 131072);
    assert.equal(end, ranges[0][1]);
    assert.ok(readFileSync(options.filePath).equals(data));
    assert.ok(progress.some((p) => p.phase === 'reconnecting'));
    assert.ok(
      progress.every(
        (p, i) => p.total === data.length && p.transferred >= (progress[i - 1]?.transferred ?? 0)
      )
    );
    assert.equal(progress.at(-1)?.phase, 'verifying');
    assert.equal(progress.at(-1)?.transferred, data.length);
  }
);

test('a server ignoring ranges streams the full package once', async (t) => {
  const data = randomBytes(8 * 1024 ** 2);
  let requests = 0;
  const { options } = await serve(t, data.length, (req, res) => {
    requests++;
    assert.ok(req.headers.range);
    res.end(data);
  });
  await downloadInstaller(options);
  assert.equal(requests, 1);
  assert.ok(readFileSync(options.filePath).equals(data));
});

test('a server rejecting ranges falls back to a single plain GET', async (t) => {
  const data = Buffer.alloc(8 * 1024 ** 2, 1);
  const requested: boolean[] = [];
  const { options } = await serve(t, data.length, (req, res) => {
    requested.push(!!req.headers.range);
    if (req.headers.range) res.writeHead(416).end();
    else res.end(data);
  });
  await downloadInstaller(options);
  assert.deepEqual(requested, [true, false]);
  assert.ok(readFileSync(options.filePath).equals(data));
});

test('network failures switch to the alternate entry and resume a short single stream', async (t) => {
  const paths: string[] = [];
  const { options } = await serve(t, 6, (req, res) => {
    paths.push(req.url ?? '');
    if (req.url === '/setup' && !req.headers.range) return res.writeHead(503).end();
    if (!req.headers.range) {
      res.writeHead(200);
      res.write('abc');
      res.end();
      return;
    }
    assert.equal(req.headers.range, 'bytes=3-5');
    res.writeHead(206, { 'content-range': 'bytes 3-5/6' }).end('def');
  });
  await downloadInstaller({ ...options, fallback: async () => options.url + '/api' });
  assert.deepEqual(paths, ['/setup', '/setup/api', '/setup/api']);
  assert.equal(readFileSync(options.filePath, 'utf8'), 'abcdef');
});

test('a blocked alternate that transferred nothing leaves one retry for the primary', async (t) => {
  const paths: string[] = [];
  const { options } = await serve(t, 2, (req, res) => {
    paths.push(req.url ?? '');
    if (paths.length === 1) res.writeHead(503).end();
    else if (req.url === '/setup/api') res.writeHead(403).end();
    else res.end('ok');
  });
  await downloadInstaller({ ...options, fallback: async () => options.url + '/api' });
  assert.deepEqual(paths, ['/setup', '/setup/api', '/setup']);
  assert.equal(readFileSync(options.filePath, 'utf8'), 'ok');
});

test('wrong range cancels parallel writes before cleanup and never tries a different source', async (t) => {
  const size = 8 * 1024 ** 2;
  let fallback = 0;
  const { options } = await serve(t, size, (req, res) => {
    const range = req.headers.range?.slice('bytes='.length);
    res.writeHead(206, {
      'content-range': range?.startsWith('0-') ? `bytes ${range}/${size}` : `bytes 0-1/${size}`,
    });
    res.write('x');
  });
  await assert.rejects(
    withUnverifiedDownloadCleanup(options.filePath, () =>
      downloadInstaller({
        ...options,
        fallback: async () => {
          fallback++;
          return options.url;
        },
      })
    ),
    /分段范围/
  );
  assert.equal(fallback, 0);
  assert.equal(existsSync(options.filePath), false);
});

test('misleading lengths, extra bytes and unsafe redirects fail without retry', async (t) => {
  for (const scenario of ['length', 'extra', 'redirect']) {
    let calls = 0;
    const { options } = await serve(t, 3, (_req, res) => {
      calls++;
      if (scenario === 'length') res.end('short');
      if (scenario === 'extra') {
        res.write('abcd');
        res.end();
      }
      if (scenario === 'redirect')
        res.writeHead(302, { location: 'https://example.org/setup' }).end();
    });
    await assert.rejects(downloadInstaller(options), /响应长度|超过预期|不安全/);
    assert.equal(calls, 1);
  }
});
