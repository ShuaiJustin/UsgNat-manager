import { createHash, timingSafeEqual } from 'node:crypto';
import { Buffer } from 'node:buffer';

export const createHostKeyVerifier =
  (
    trustedFingerprint?: string,
    onObserved?: (fingerprint: string, algorithm?: string) => void
  ): ((key: Buffer) => boolean) =>
  (key) => {
    const fingerprint = `SHA256:${createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`;
    onObserved?.(fingerprint, getHostKeyAlgorithm(key));
    if (!trustedFingerprint) return false;
    const expected = Buffer.from(trustedFingerprint);
    const actual = Buffer.from(fingerprint);
    return expected.length === actual.length && timingSafeEqual(expected, actual);
  };

// The SSH key blob starts with its algorithm name (uint32 length + name), e.g. "ssh-rsa".
export const getHostKeyAlgorithm = (key: Buffer): string | undefined => {
  if (key.length < 4) return undefined;
  const length = key.readUInt32BE(0);
  return length > 0 && length < 64 && key.length >= 4 + length
    ? key.subarray(4, 4 + length).toString('ascii')
    : undefined;
};

export const getSingleCommandCloseResult = (completed: boolean, output: string) => {
  const error = completed ? getDeviceCommandError(output) : '设备在命令完成前关闭连接，结果不完整';
  return { success: error === null, complete: completed, ...(error ? { error } : {}) };
};

export const isBatchCloseComplete = (
  sentCount: number,
  commandCount: number,
  activeCommand: string | null
): boolean => {
  return sentCount === commandCount && activeCommand === null;
};

export type HostKeyChallenge = {
  fingerprint: string;
  algorithm?: string;
  host: string;
  port: number;
  changed: boolean;
  trustedFingerprint?: string;
  expiresAt: number;
};
export const isValidFirstHostKeyTrust = (
  challenge: HostKeyChallenge | undefined,
  device: { host: string; port: number } | null,
  fingerprint: string,
  now = Date.now()
): boolean =>
  Boolean(
    challenge &&
      device &&
      !challenge.changed &&
      challenge.expiresAt >= now &&
      challenge.fingerprint === fingerprint &&
      challenge.host === device.host &&
      challenge.port === device.port
  );

const COMMAND_ERROR_PATTERNS = [
  /^error\s*:/i,
  /^% ?error/i,
  /^invalid input/i,
  /^incomplete command/i,
  /^too many parameters/i,
  /^unrecognized command/i,
  /^wrong parameter/i,
  /^command authorization failed/i,
  /^the command is not found/i,
  /^permission denied/i,
];

const BENIGN_DISCONNECT_PATTERNS = [
  /connection is closed by ssh server/i,
  /read econnreset/i,
  /econnreset/i,
];

/** Normalize the low-level socket reset into an actionable message for the UI. */
export const describeConnectionFailure = (message: string): string => {
  const normalized = message.replace(/^连接失败:\s*/i, '').trim();
  if (/econnreset/i.test(normalized)) {
    return '设备重置了 SSH 连接（ECONNRESET），请检查设备 SSH 服务、会话数和网络稳定性';
  }
  return normalized || '未知连接错误';
};

export const isTransientConnectionFailure = (message: string): boolean =>
  /econnreset|connection\s+(?:is\s+)?closed|ssh 登录完成前连接已关闭|stream错误/i.test(message);

const CONFIRMATION_PROMPT_PATTERN = /(?:\[[Yy]\/[Nn]\]|\([Yy]\/[Nn]\))\s*:?\s*$/;

export type BatchShellStartupAction = 'wait' | 'nudge-prompt' | 'start-command';
export type BatchShellOpenRecoveryAction = 'wait' | 'retry-connection' | 'fail';
export type ShellCommandFinishAction = 'ignore' | 'wait-for-stream-close' | 'resolve';

export interface BatchShellStartupState {
  waitForPrompt: boolean;
  currentCommandIndex: number;
  commandCount: number;
  elapsedMs: number;
  promptNudged: boolean;
  nudgeAfterMs: number;
  startAfterMs: number;
}

export interface BatchShellOpenRecoveryState {
  shellOpened: boolean;
  commandExecuted: boolean;
  attemptedRecovery: boolean;
  hasReconnectConfig: boolean;
  elapsedMs: number;
  recoverAfterMs: number;
}

export interface ShellCommandFinishState {
  resolved: boolean;
  waitingForStreamClose: boolean;
  hasActiveStream: boolean;
}

export interface BatchCommandErrorContext {
  error: string;
  commandNumber?: number;
  commandCount: number;
  command?: string | null;
}

export const getDeviceCommandError = (output: string): string | null => {
  const lines = output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  for (const line of lines) {
    if (COMMAND_ERROR_PATTERNS.some((pattern) => pattern.test(line))) {
      return line;
    }
  }

  return null;
};

export const formatBatchCommandError = ({
  error,
  commandNumber,
  commandCount,
  command,
}: BatchCommandErrorContext): string => {
  const position =
    commandNumber && commandNumber > 0
      ? `命令 ${commandNumber}/${commandCount}`
      : `已执行 ${commandCount} 条命令`;

  return command ? `${error} (${position}: ${command})` : `${error} (${position})`;
};

export const isCliPromptReady = (text: string): boolean => {
  return isDevicePromptReady(text) || CONFIRMATION_PROMPT_PATTERN.test(text.trimEnd());
};

// A '#' configuration separator, login banner or confirmation question is never a completed read.
// HRP_M / HRP_S (and HRP_A on some versions) prefix the prompt on firewalls in a hot-standby pair.
export const isDevicePromptReady = (text: string): boolean =>
  /(?:^|\r?\n)[ \t]*(?:HRP_[A-Z])?(?:<[^<>\r\n\s]+>|\[(?![Yy]\/[Nn]\])[^<>[\]\r\n\s]+\])[ \t]*$/.test(
    text.trimEnd()
  );

export const isConfirmationPromptPending = (text: string): boolean =>
  !isDevicePromptReady(text) && CONFIRMATION_PROMPT_PATTERN.test(text.trimEnd());

// The standby member of an HRP pair must not be configured directly.
export const isHrpStandbyPrompt = (text: string): boolean =>
  /(?:^|\r?\n)[ \t]*HRP_S[<[][^\r\n]*$/.test(text.trimEnd());

const PAGER_PROMPT_PATTERN = /[ \t]*-{2,}[ \t]*More[ \t]*-{2,}[ \t]*$/;

// VRP pages long output on VTYs that keep the default screen-length.
export const isPagerPromptPending = (text: string): boolean =>
  PAGER_PROMPT_PATTERN.test(text.trimEnd());

export const stripPagerArtifacts = (text: string): string =>
  text
    .replace(/[ \t]*-{2,}[ \t]*More[ \t]*-{2,}[ \t]*/g, '')
    // Cursor movement and line-erase sequences from the pager redraw and VTY line editing.
    // eslint-disable-next-line no-control-regex
    .replace(/\x1b\[[\d;?]*[A-Za-z]/g, '');

export const getBatchShellStartupAction = ({
  waitForPrompt,
  currentCommandIndex,
  commandCount,
  elapsedMs,
  promptNudged,
  nudgeAfterMs,
  startAfterMs,
}: BatchShellStartupState): BatchShellStartupAction => {
  if (!waitForPrompt || currentCommandIndex > 0 || commandCount === 0) {
    return 'wait';
  }

  if (elapsedMs >= startAfterMs) {
    return 'start-command';
  }

  if (!promptNudged && elapsedMs >= nudgeAfterMs) {
    return 'nudge-prompt';
  }

  return 'wait';
};

export const getBatchShellOpenRecoveryAction = ({
  shellOpened,
  commandExecuted,
  attemptedRecovery,
  hasReconnectConfig,
  elapsedMs,
  recoverAfterMs,
}: BatchShellOpenRecoveryState): BatchShellOpenRecoveryAction => {
  if (shellOpened || commandExecuted || elapsedMs < recoverAfterMs) {
    return 'wait';
  }

  if (!attemptedRecovery && hasReconnectConfig) {
    return 'retry-connection';
  }

  return 'fail';
};

export const getShellCommandFinishAction = ({
  resolved,
  waitingForStreamClose,
  hasActiveStream,
}: ShellCommandFinishState): ShellCommandFinishAction => {
  if (resolved || waitingForStreamClose) {
    return 'ignore';
  }

  if (hasActiveStream) {
    return 'wait-for-stream-close';
  }

  return 'resolve';
};

export const hasBatchCommandResponse = (output: string, command: string): boolean => {
  const lines = output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const normalizedCommand = command.trim();
  const isConfirmationAnswer = /^[yn]$/i.test(normalizedCommand);

  return lines.some((line) => {
    if (line.includes(normalizedCommand)) {
      return true;
    }

    if (COMMAND_ERROR_PATTERNS.some((pattern) => pattern.test(line))) {
      return true;
    }

    if (CONFIRMATION_PROMPT_PATTERN.test(line)) {
      return true;
    }

    if (isConfirmationAnswer && isCliPromptReady(line)) {
      return true;
    }

    return !/^[<[].*[>\]]#?\s*$/.test(line) && !/^[>#$]$/.test(line);
  });
};

export const isBenignSshDisconnectError = (error: Error): boolean => {
  const code = (error as Error & { code?: string }).code;
  const message = error.message || String(error);

  return (
    code === 'ECONNRESET' || BENIGN_DISCONNECT_PATTERNS.some((pattern) => pattern.test(message))
  );
};

export const DISABLE_PAGING_COMMAND = 'screen-length 0 temporary';

export type CommandStage =
  | 'opening'
  | 'reconnecting'
  | 'waiting-prompt'
  | 'disabling-pager'
  | 'running';

const STAGE_DESCRIPTIONS: Record<CommandStage, string> = {
  opening: '设备未打开命令会话，可能是 VTY 登录数已满',
  reconnecting: '会话打不开，重新连接设备时超时',
  'waiting-prompt': '一直没等到设备命令提示符',
  'disabling-pager': '关闭分页时设备未返回提示符',
  running: '命令已发送，但未等到执行完成',
};

// Says where a single command stalled. Device output is deliberately not included: a stalled
// configuration read can end on lines holding password hashes or pre-shared keys.
export const describeCommandTimeout = (state: {
  stage: CommandStage;
  receivedBytes: number;
  pagerPages: number;
  confirmationPending: boolean;
}): string => {
  const details = [
    STAGE_DESCRIPTIONS[state.stage],
    state.confirmationPending ? '设备正在等待 [Y/N] 确认' : '',
    state.pagerPages ? `已翻页 ${state.pagerPages} 次` : '',
    `共收到 ${state.receivedBytes} 字节`,
  ].filter(Boolean);
  return `命令执行超时（${details.join('；')}）`;
};

// ssh2 reports a rejected host key only as "Host denied (verification failed)"; say whether the
// key was never confirmed or no longer matches, which need different actions.
export const describeHostKeyRejection = (hostKey?: {
  fingerprint: string;
  algorithm?: string;
  changed: boolean;
  trustedFingerprint?: string;
}): string =>
  hostKey?.changed
    ? `设备主机指纹与已信任的不一致，已拒绝连接（已信任：${hostKey.trustedFingerprint ?? '未知'}；设备当前：${hostKey.fingerprint}${hostKey.algorithm ? `，${hostKey.algorithm}` : ''}）。如确认是设备更换了 SSH 密钥或双机切换，请到“设备管理”点“测试连接”，核实后替换指纹`
    : '尚未确认该设备的主机指纹，已拒绝连接。请到“设备管理”点“测试连接”，核对指纹后信任此设备';

// Only ssh2's hostVerifier rejection; signature failures during the handshake are different.
export const isHostKeyRejection = (error: Error): boolean => /host denied/i.test(error.message);

// Replacing a trusted key needs a fresh "changed" challenge for exactly this device address and
// the fingerprint the administrator verified.
export const isValidHostKeyReplacement = (
  challenge: HostKeyChallenge | undefined,
  device: { host: string; port: number } | null,
  fingerprint: string,
  now = Date.now()
): boolean =>
  Boolean(
    challenge &&
      device &&
      challenge.changed &&
      challenge.expiresAt >= now &&
      challenge.fingerprint === fingerprint &&
      challenge.host === device.host &&
      challenge.port === device.port
  );
