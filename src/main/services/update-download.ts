import { open } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import {
  assertDownloadWithinExpectedSize,
  createDownloadProgressReporter,
  requestUpdate,
  UpdateNetworkError,
  type DownloadProgress,
  type UpdateAgentResolver,
} from './custom-updater-helpers.ts';

type DownloadOptions = {
  url: string;
  filePath: string;
  size: number;
  userAgent: string;
  resolveAgent?: UpdateAgentResolver;
  fallback?: () => Promise<string>;
  onProgress: (progress: DownloadProgress) => void;
};

const PARALLEL_THRESHOLD = 8 * 1024 * 1024;
const MAX_ATTEMPTS = 3;

const isInterrupted = (error: unknown): boolean =>
  error instanceof UpdateNetworkError ||
  ['ECONNRESET', 'ETIMEDOUT', 'ERR_STREAM_PREMATURE_CLOSE', 'EPIPE'].includes(
    (error as { code?: string })?.code ?? ''
  );

// Fixed, disjoint ranges. Each worker awaits disk writes before reading more data.
// O(size) I/O with at most four streams, including during retries.
export const downloadInstaller = async ({
  url,
  filePath,
  size,
  userAgent,
  resolveAgent,
  fallback,
  onProgress,
}: DownloadOptions): Promise<void> => {
  const file = await open(filePath, 'wx');
  const controller = new globalThis.AbortController();
  const { signal } = controller;
  const report = createDownloadProgressReporter(onProgress);
  const workers: Promise<void>[] = [];
  const partSize = size >= PARALLEL_THRESHOLD ? Math.ceil(size / 4) : size;
  let transferred = 0;
  let parallel = false;
  let alternative: Promise<string> | undefined;
  let failure: unknown;

  const transfer = async (start: number, end: number, source: string) => {
    let offset = start;
    let ranged = end < size || start > 0;
    let primaryDenied = false;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      const requestOffset = offset;
      try {
        signal.throwIfAborted();
        const headers = {
          'User-Agent': userAgent,
          Accept: 'application/octet-stream',
          'Accept-Encoding': 'identity',
          ...(ranged ? { Range: `bytes=${offset}-${end - 1}` } : {}),
        };
        const { response, url: finalUrl } = await requestUpdate(
          source,
          headers,
          resolveAgent,
          signal
        );
        try {
          const status = response.statusCode;
          if (ranged && status === 206) {
            if (response.headers['content-range'] !== `bytes ${offset}-${end - 1}/${size}`) {
              throw new Error('更新文件分段范围不匹配');
            }
          } else if (status === 200 && !parallel) {
            // Range ignored: consume this response directly. A full restart is needed only
            // if a previously interrupted single stream cannot resume.
            transferred -= offset;
            offset = 0;
            end = size;
            ranged = false;
          } else if (ranged && !parallel && [400, 416, 501].includes(status ?? 0)) {
            transferred -= offset;
            offset = 0;
            end = size;
            ranged = false;
            if (attempt === MAX_ATTEMPTS) throw new Error('服务器不支持分段下载');
            continue;
          } else {
            throw new Error(`下载失败: HTTP ${status}`);
          }

          const length = response.headers['content-length'];
          if (length !== undefined && Number(length) !== end - offset) {
            throw new Error('更新文件响应长度不匹配');
          }
          if (!parallel && end < size) {
            parallel = true;
            for (let i = partSize; i < size; i += partSize) {
              workers.push(run(i, Math.min(size, i + partSize), finalUrl));
            }
          }

          for await (const chunk of response) {
            assertDownloadWithinExpectedSize(offset + chunk.length, end);
            let written = 0;
            while (written < chunk.length) {
              signal.throwIfAborted();
              const { bytesWritten } = await file.write(
                chunk,
                written,
                chunk.length - written,
                offset
              );
              if (!bytesWritten) throw new Error('无法写入更新文件');
              written += bytesWritten;
              offset += bytesWritten;
              transferred += bytesWritten;
              report(transferred, size);
            }
          }
          if (!response.complete || offset !== end)
            throw new UpdateNetworkError('更新文件响应中断');
          return;
        } finally {
          response.destroy();
        }
      } catch (error) {
        if (signal.aborted || !isInterrupted(error) || attempt === MAX_ATTEMPTS || offset === end)
          throw error;
        const unavailable =
          error instanceof UpdateNetworkError && (error.status === 403 || error.status === 404);
        if (unavailable && !fallback) throw error;
        if (unavailable && source === url) primaryDenied = true;
        report(transferred, size, 'reconnecting');
        await delay(500 * 2 ** (attempt - 1), undefined, { signal });
        const previousSource = source;
        source = url;
        if (fallback && (unavailable || offset === start || attempt > 1)) {
          alternative ??= fallback().catch(() => url);
          const backup = await alternative;
          // Prefer an entry that made progress. An unavailable alternate must not
          // consume the last attempt when the primary had only a transient failure.
          if (previousSource !== backup || offset > requestOffset || primaryDenied) source = backup;
          if (unavailable && (source === previousSource || (primaryDenied && source === url)))
            throw error;
        }
        if (offset > start) ranged = true;
      }
    }
  };

  const run = async (start: number, end: number, source: string) => {
    try {
      await transfer(start, end, source);
    } catch (error) {
      if (!signal.aborted) {
        failure = error;
        controller.abort();
      }
    }
  };

  try {
    report(0, size);
    await run(0, partSize, url);
    await Promise.all(workers);
    if (signal.aborted) throw failure;
    if (transferred !== size) throw new Error('更新文件下载不完整');
    report(transferred, size, 'verifying');
  } finally {
    await file.close();
  }
};
