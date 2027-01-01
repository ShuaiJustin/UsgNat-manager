export type DestroyableUpdaterModal = {
  destroy: () => void;
};

export type DownloadStatus = {
  percent?: number;
  transferred?: number;
  total?: number;
  bytesPerSecond?: number;
  phase?: 'reconnecting' | 'verifying';
};

const formatBytes = (bytes: number) => {
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
};

export const formatDownloadProgress = (data?: DownloadStatus): string | null => {
  const { percent, transferred, total, bytesPerSecond, phase } = data ?? {};
  if (typeof percent !== 'number' || !Number.isFinite(percent)) return null;
  if (phase === 'verifying') return '下载完成，正在校验安装包…';
  const title = phase === 'reconnecting' ? '正在重新连接' : '正在下载更新';
  const parts = [`${title} ${Math.min(100, Math.max(0, percent)).toFixed(0)}%`];
  if (
    typeof transferred === 'number' &&
    transferred >= 0 &&
    typeof total === 'number' &&
    Number.isFinite(total) &&
    total > 0 &&
    transferred <= total
  ) {
    parts.push(`${formatBytes(transferred)} / ${formatBytes(total)}`);
  }
  if (
    !phase &&
    typeof bytesPerSecond === 'number' &&
    Number.isFinite(bytesPerSecond) &&
    bytesPerSecond > 0
  ) {
    parts.push(`${formatBytes(bytesPerSecond)}/s`);
  }
  return parts.join(' · ');
};

export type ActiveUpdaterModal = {
  current: DestroyableUpdaterModal | null;
};

export const replaceActiveUpdaterModal = (
  activeModal: ActiveUpdaterModal,
  createModal: () => DestroyableUpdaterModal
): void => {
  activeModal.current?.destroy();
  activeModal.current = createModal();
};

export const clearActiveUpdaterModal = (activeModal: ActiveUpdaterModal): void => {
  activeModal.current?.destroy();
  activeModal.current = null;
};

export const assertUpdaterActionSucceeded = (
  result: { success?: boolean; message?: string } | undefined,
  fallbackMessage: string
): void => {
  if (result?.success !== true) {
    throw new Error(result?.message || fallbackMessage);
  }
};

export const isClearUpdateDialogMessage = (message: { event?: string }): boolean =>
  message.event === 'clear-update-dialog';
