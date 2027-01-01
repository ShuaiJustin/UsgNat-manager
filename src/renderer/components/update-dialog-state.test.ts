import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { formatDownloadProgress } from './update-dialog-state.ts';

test('progress shows bytes and speed, then distinguishes retries and verification', () => {
  const progress = {
    percent: 3,
    transferred: 3 * 1024 ** 2,
    total: 100 * 1024 ** 2,
    bytesPerSecond: 512 * 1024,
  };
  assert.equal(
    formatDownloadProgress(progress),
    '正在下载更新 3% · 3.0 MB / 100.0 MB · 512.0 KB/s'
  );
  assert.equal(
    formatDownloadProgress({ ...progress, phase: 'reconnecting' }),
    '正在重新连接 3% · 3.0 MB / 100.0 MB'
  );
  assert.equal(
    formatDownloadProgress({ ...progress, phase: 'verifying' }),
    '下载完成，正在校验安装包…'
  );
  assert.equal(formatDownloadProgress({ percent: 102 }), '正在下载更新 100%');
  assert.equal(formatDownloadProgress({ percent: Number.NaN }), null);
});

type DestroyableModal = { destroy: () => void };
type ActiveModal = { current: DestroyableModal | null };

const loadDialogState = async () => {
  const helperPath = path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    'update-dialog-state.ts'
  );
  assert.equal(fs.existsSync(helperPath), true, 'missing updater dialog state helper');
  return import('./update-dialog-state.ts') as Promise<{
    replaceActiveUpdaterModal: (
      activeModal: ActiveModal,
      createModal: () => DestroyableModal
    ) => void;
    clearActiveUpdaterModal: (activeModal: ActiveModal) => void;
    assertUpdaterActionSucceeded: (
      result: { success?: boolean; message?: string } | undefined,
      fallbackMessage: string
    ) => void;
    isClearUpdateDialogMessage: (message: { event?: string }) => boolean;
  }>;
};

test('each updater state replaces the previous modal and cleanup destroys the last one', async () => {
  const { clearActiveUpdaterModal, replaceActiveUpdaterModal } = await loadDialogState();
  const activeModal: ActiveModal = { current: null };
  const destroyed: string[] = [];

  replaceActiveUpdaterModal(activeModal, () => ({ destroy: () => destroyed.push('available') }));
  replaceActiveUpdaterModal(activeModal, () => ({ destroy: () => destroyed.push('downloading') }));
  replaceActiveUpdaterModal(activeModal, () => ({ destroy: () => destroyed.push('downloaded') }));
  clearActiveUpdaterModal(activeModal);

  assert.deepEqual(destroyed, ['available', 'downloading', 'downloaded']);
  assert.equal(activeModal.current, null);
});

test('mandatory updater actions reject unsuccessful IPC results so Ant Modal stays open', async () => {
  const { assertUpdaterActionSucceeded } = await loadDialogState();

  assert.doesNotThrow(() => assertUpdaterActionSucceeded({ success: true }, '下载失败'));
  assert.throws(
    () => assertUpdaterActionSucceeded({ success: false, message: 'disk full' }, '下载失败'),
    /disk full/
  );
  assert.throws(() => assertUpdaterActionSucceeded(undefined, '下载失败'), /下载失败/);
});

test('a clear state closes a stale mandatory updater modal', async () => {
  const { clearActiveUpdaterModal, isClearUpdateDialogMessage } = await loadDialogState();
  const destroyed: string[] = [];
  const activeModal: ActiveModal = {
    current: { destroy: () => destroyed.push('mandatory') },
  };

  assert.equal(isClearUpdateDialogMessage({ event: 'clear-update-dialog' }), true);
  assert.equal(isClearUpdateDialogMessage({ event: 'update-not-available' }), false);
  clearActiveUpdaterModal(activeModal);

  assert.deepEqual(destroyed, ['mandatory']);
  assert.equal(activeModal.current, null);
});
