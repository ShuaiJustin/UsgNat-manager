import { Client, ConnectConfig } from 'ssh2';
import { EventEmitter } from 'events';
import { Buffer } from 'buffer';
import { logger } from './logger';
import { prisma } from './prisma-client';
import {
  getBatchShellOpenRecoveryAction,
  getBatchShellStartupAction,
  getDeviceCommandError,
  getShellCommandFinishAction,
  formatBatchCommandError,
  hasBatchCommandResponse,
  isBenignSshDisconnectError,
  isCliPromptReady,
  isDevicePromptReady,
  describeCommandTimeout,
  describeConnectionFailure,
  describeHostKeyRejection,
  isHostKeyRejection,
  isValidHostKeyReplacement,
  type HostKeyChallenge,
  DISABLE_PAGING_COMMAND,
  type CommandStage,
  isConfirmationPromptPending,
  isHrpStandbyPrompt,
  isPagerPromptPending,
  stripPagerArtifacts,
  createHostKeyVerifier,
  getSingleCommandCloseResult,
  isValidFirstHostKeyTrust,
  isBatchCloseComplete,
} from './ssh-manager-helpers';

const BATCH_PROMPT_NUDGE_DELAY_MS = 300;
const BATCH_COMMAND_START_FALLBACK_MS = 1200;
const BATCH_SHELL_OPEN_RECOVERY_MS = 3000;
const SHELL_OPEN_RECOVERY_MS = 3000;

const getErrorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/**
 * SSH连接配置
 */
export interface SSHConfig {
  host: string;
  port: number;
  username: string;
  password?: string;
  privateKey?: Buffer | string;
  passphrase?: string;
  timeout?: number;
}

/**
 * SSH连接结果
 */
export interface SSHConnectionResult {
  success: boolean;
  message: string;
  latency?: number;
  error?: Error;
  hostKey?: {
    fingerprint: string;
    algorithm?: string;
    host: string;
    port: number;
    changed: boolean;
    trustedFingerprint?: string;
  };
}

/**
 * SSH命令执行结果
 */
export interface SSHCommandResult {
  success: boolean;
  output: string;
  error?: string;
  exitCode?: number;
  complete?: boolean;
}

/**
 * SSH连接管理器
 * 负责管理SSH连接、执行命令、连接池等
 */
export class SSHManager extends EventEmitter {
  private connections: Map<string, Client> = new Map();
  private connectionStatus: Map<string, boolean> = new Map();
  private connectionConfigs: Map<string, SSHConfig> = new Map();
  private expectedDisconnects = new WeakSet<Client>();
  private deviceOperations = new Map<string, Set<() => void>>();
  isDeviceBusy(deviceId: string): boolean {
    return this.deviceOperations.has(deviceId);
  }
  async withDeviceOperation<T>(deviceId: string, action: () => Promise<T>, waitMs = 0): Promise<T> {
    // Only passive reads opt into waiting. Never queue a write or replay a command.
    const deadline = Date.now() + waitMs;
    while (this.deviceOperations.has(deviceId)) {
      if (!waitMs) throw new Error('设备任务正在进行，请等待完成后重试');
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error('设备仍在执行其他任务，请稍后重试比对');
      const current = this.deviceOperations.get(deviceId)!;
      await new Promise<void>((resolve, reject) => {
        const wake = () => {
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(() => {
          current.delete(wake);
          reject(new Error('设备仍在执行其他任务，请稍后重试比对'));
        }, remaining);
        current.add(wake);
      });
    }
    const waiting = new Set<() => void>();
    this.deviceOperations.set(deviceId, waiting);
    try {
      return await action();
    } finally {
      this.deviceOperations.delete(deviceId);
      for (const wake of waiting) wake();
    }
  }
  private pendingHostKeys = new Map<string, HostKeyChallenge>();

  private async getTrustedHostKey(
    deviceId: string,
    config: SSHConfig
  ): Promise<string | undefined> {
    const stored = await prisma.config.findUnique({ where: { key: `ssh-host:${deviceId}` } });
    if (!stored) return undefined;
    const trust = JSON.parse(stored.value) as { host: string; port: number; fingerprint: string };
    if (trust.host !== config.host || trust.port !== config.port) {
      throw new Error('SSH目标地址已变化，请重新保存设备并核对主机指纹');
    }
    return trust.fingerprint;
  }

  async trustHostKey(deviceId: string, fingerprint: string): Promise<SSHConnectionResult> {
    const challenge = this.pendingHostKeys.get(deviceId);
    const device = await prisma.device.findUnique({ where: { id: deviceId } });
    if (!isValidFirstHostKeyTrust(challenge, device, fingerprint) || !device) {
      return {
        success: false,
        message: '主机指纹确认已过期、目标变化或指纹不匹配，请重新测试连接',
      };
    }
    // A changed key can never be approved through the first-trust workflow.
    const existing = await prisma.config.findUnique({ where: { key: `ssh-host:${deviceId}` } });
    if (existing)
      return { success: false, message: '设备已有主机信任，禁止覆盖；请管理员调查主机指纹变化' };
    await prisma.config.create({
      data: {
        key: `ssh-host:${deviceId}`,
        value: JSON.stringify({ host: device.host, port: device.port, fingerprint }),
      },
    });
    this.pendingHostKeys.delete(deviceId);
    return { success: true, message: '已保存管理员确认的主机指纹，请重新测试连接' };
  }

  // An administrator-confirmed replacement of a changed host key. It needs a "changed"
  // challenge the main process observed in a real handshake during the last five minutes
  // (from a test connection or any other login) and is always logged.
  async replaceHostKey(deviceId: string, fingerprint: string): Promise<SSHConnectionResult> {
    const challenge = this.pendingHostKeys.get(deviceId);
    const device = await prisma.device.findUnique({ where: { id: deviceId } });
    const existing = await prisma.config.findUnique({ where: { key: `ssh-host:${deviceId}` } });
    if (!existing || !device || !isValidHostKeyReplacement(challenge, device, fingerprint)) {
      return {
        success: false,
        message: '指纹替换确认已过期、目标变化或指纹不匹配，请重新测试连接后再确认',
      };
    }
    const previous = (JSON.parse(existing.value) as { fingerprint?: string }).fingerprint;
    if (challenge?.trustedFingerprint !== previous)
      return { success: false, message: '已信任的指纹在确认期间发生了变化，请重新测试连接' };
    await prisma.config.update({
      where: { key: `ssh-host:${deviceId}` },
      data: { value: JSON.stringify({ host: device.host, port: device.port, fingerprint }) },
    });
    this.pendingHostKeys.delete(deviceId);
    await logger.warning('设备安全', `设备 ${device.name} 的 SSH 主机指纹已由管理员替换`, {
      deviceId,
      previous,
      current: fingerprint,
    });
    return { success: true, message: '已替换为新的主机指纹，请重新测试连接' };
  }

  private observeHostKey(
    deviceId: string | undefined,
    config: SSHConfig,
    trustedFingerprint: string | undefined,
    fingerprint: string,
    algorithm?: string
  ) {
    const hostKey = {
      fingerprint,
      ...(algorithm ? { algorithm } : {}),
      host: config.host,
      port: config.port,
      changed: Boolean(trustedFingerprint && trustedFingerprint !== fingerprint),
      ...(trustedFingerprint && trustedFingerprint !== fingerprint ? { trustedFingerprint } : {}),
    };
    if (deviceId && trustedFingerprint !== fingerprint) {
      this.pendingHostKeys.set(deviceId, { ...hostKey, expiresAt: Date.now() + 5 * 60 * 1000 });
    }
    return hostKey;
  }

  constructor() {
    super();
    // 设置默认的error处理器，避免未捕获的错误
    this.on('error', (deviceId: string, err: Error) => {
      logger.error('SSH错误', `设备 ${deviceId}`, { error: err.message }).catch(() => {});
    });

    // 设置最大监听器数量，避免内存泄漏警告
    this.setMaxListeners(50);
  }

  /**
   * 测试SSH连接
   */
  async testConnection(config: SSHConfig, deviceId?: string): Promise<SSHConnectionResult> {
    const startTime = Date.now();
    const trustedFingerprint = deviceId
      ? await this.getTrustedHostKey(deviceId, config)
      : undefined;
    if (deviceId) this.pendingHostKeys.delete(deviceId);

    return new Promise((resolve) => {
      const client = new Client();
      let connected = false;
      let hostKey: SSHConnectionResult['hostKey'];

      // 设置超时
      const timeout = setTimeout(() => {
        if (!connected) {
          client.end();
          resolve({
            success: false,
            message: '连接超时',
          });
        }
      }, config.timeout || 15000);

      client
        .on('ready', () => {
          connected = true;
          clearTimeout(timeout);
          const latency = Date.now() - startTime;
          client.end();
          resolve({
            success: true,
            message: '连接成功',
            latency,
          });
        })
        .on('error', (err) => {
          connected = true;
          clearTimeout(timeout);
          resolve({
            success: false,
            message: isHostKeyRejection(err)
              ? describeHostKeyRejection(hostKey)
              : `连接失败: ${describeConnectionFailure(err.message)}`,
            error: err,
            hostKey,
          });
        })
        .connect(
          this.buildConnectConfig(config, trustedFingerprint, (fingerprint, algorithm) => {
            const observed = this.observeHostKey(
              deviceId,
              config,
              trustedFingerprint,
              fingerprint,
              algorithm
            );
            hostKey = trustedFingerprint !== fingerprint ? observed : undefined;
          })
        );
    });
  }

  /**
   * 创建并保持SSH连接
   */
  // keep() lets a background reconnect give up if its operation finished meanwhile, so a late
  // login never replaces the connection of the next operation on this device.
  async connect(
    deviceId: string,
    config: SSHConfig,
    keep?: () => boolean
  ): Promise<SSHConnectionResult> {
    const trustedFingerprint = await this.getTrustedHostKey(deviceId, config);
    this.pendingHostKeys.delete(deviceId);
    // 如果已存在连接，先断开
    if (this.connections.has(deviceId)) {
      await this.disconnect(deviceId);
    }

    return new Promise((resolve) => {
      const client = new Client();
      const startTime = Date.now();
      let settled = false;
      let disconnectReported = false;
      let hostKey: SSHConnectionResult['hostKey'];

      const timeout = setTimeout(() => {
        if (!settled) {
          settled = true;
          this.expectedDisconnects.add(client);
          client.end();
          resolve({
            success: false,
            message: '连接超时',
          });
        }
      }, config.timeout || 15000);

      client
        .on('ready', () => {
          if (settled) return;
          settled = true;
          clearTimeout(timeout);
          if (keep && !keep()) {
            this.expectedDisconnects.add(client);
            client.end();
            resolve({ success: false, message: '操作已结束，放弃本次重新连接' });
            return;
          }
          this.connections.set(deviceId, client);
          this.connectionConfigs.set(deviceId, { ...config });
          this.connectionStatus.set(deviceId, true);

          const latency = Date.now() - startTime;
          this.emit('connected', deviceId);

          resolve({
            success: true,
            message: '连接成功',
            latency,
          });
        })
        .on('error', (err) => {
          // A rejected login will not succeed on retry; forgetting it stops automatic re-logins
          // from counting against the device's failed-login lockout.
          const current = this.connections.get(deviceId);
          if (
            (!current || current === client) &&
            (err as Error & { level?: string }).level === 'client-authentication'
          )
            this.connectionConfigs.delete(deviceId);
          if (!settled) {
            // 连接阶段的错误
            settled = true;
            clearTimeout(timeout);
            if (!current) this.connectionStatus.set(deviceId, false);

            resolve({
              success: false,
              message: isHostKeyRejection(err)
                ? describeHostKeyRejection(hostKey)
                : `连接失败: ${describeConnectionFailure(err.message)}`,
              error: err,
              hostKey,
            });
          }
          // ssh2 can report both a server disconnect and ECONNRESET for one socket.
          if (isBenignSshDisconnectError(err)) {
            if (this.expectedDisconnects.has(client) || disconnectReported) return;
            disconnectReported = true;
          }
          this.emit('error', deviceId, err);
        })
        .on('end', () => {
          if (this.connections.get(deviceId) === client) {
            this.connections.delete(deviceId);
            this.connectionStatus.set(deviceId, false);
          }
        })
        .on('close', () => {
          if (!settled) {
            settled = true;
            clearTimeout(timeout);
            resolve({ success: false, message: 'SSH 登录完成前连接已关闭' });
          }
          const isCurrentConnection = this.connections.get(deviceId) === client;
          if (isCurrentConnection) {
            this.connections.delete(deviceId);
            this.connectionStatus.set(deviceId, false);
          } else if (!this.connections.has(deviceId)) {
            this.connectionStatus.set(deviceId, false);
          }
          if (isCurrentConnection || !this.connections.has(deviceId)) {
            this.emit('disconnected', deviceId);
          }
        })
        .connect(
          this.buildConnectConfig(config, trustedFingerprint, (fingerprint, algorithm) => {
            const observed = this.observeHostKey(
              deviceId,
              config,
              trustedFingerprint,
              fingerprint,
              algorithm
            );
            hostKey = trustedFingerprint !== fingerprint ? observed : undefined;
          })
        );
    });
  }

  /**
   * 断开SSH连接
   */
  async disconnect(deviceId: string): Promise<void> {
    const client = this.connections.get(deviceId);
    // Forget the login even when the device already dropped the connection, so commands after
    // an explicit disconnect never log in again on their own.
    this.connectionConfigs.delete(deviceId);
    if (client) {
      this.expectedDisconnects.add(client);
      client.end();
      this.connections.delete(deviceId);
      this.connectionStatus.set(deviceId, false);
    }
  }

  // VRP can end the whole SSH connection once a command's session channel closes. The next
  // command then finds no connection; it logs in again with the remembered settings. An
  // explicit disconnect() forgets those settings, so a caller that is done is never reconnected.
  private async ensureClient(deviceId: string): Promise<Client | undefined> {
    const existing = this.connections.get(deviceId);
    if (existing) return existing;
    const config = this.connectionConfigs.get(deviceId);
    if (!config) return undefined;
    try {
      const result = await this.connect(deviceId, config);
      return result.success ? this.connections.get(deviceId) : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * 执行SSH命令（使用shell交互模式，适用于华为USG等设备）
   */
  async executeCommand(
    deviceId: string,
    command: string,
    timeout: number = 30000
  ): Promise<SSHCommandResult> {
    const client = await this.ensureClient(deviceId);

    if (!client) {
      return {
        success: false,
        output: '',
        error: '设备未连接，重新登录也未成功',
      };
    }

    return new Promise((resolve) => {
      let output = '';
      let commandExecuted = false;
      let activeStream: { end: () => void; close?: () => void } | null = null;
      let activeClient = client;
      // Progress markers for a timeout message that says where the read stalled without
      // echoing device output (which may contain configuration secrets) into logs.
      let stage: CommandStage = 'opening';
      let receivedBytes = 0;
      let pagerPages = 0;
      let pendingResult: SSHCommandResult | null = null;
      let waitingForStreamClose = false;
      let streamCloseFallbackTimer: ReturnType<typeof setTimeout> | null = null;

      const finish = (result: SSHCommandResult) => {
        clearTimeout(timer);
        clearTimeout(shellRecoveryTimer);
        const action = getShellCommandFinishAction({
          resolved: commandExecuted,
          waitingForStreamClose,
          hasActiveStream: Boolean(activeStream),
        });

        if (action === 'ignore') {
          return;
        }

        if (action === 'wait-for-stream-close') {
          pendingResult = result;
          waitingForStreamClose = true;
          streamCloseFallbackTimer = setTimeout(() => {
            resolvePendingResult(result);
          }, 1500);
          this.expectedDisconnects.add(activeClient);
          activeStream?.end();
          // end() only sends EOF; VRP may keep the channel (and its VTY) open until the client
          // closes it, which then blocks the next shell on this connection.
          activeStream?.close?.();
          return;
        }

        commandExecuted = true;
        resolve(result);
      };

      const resolvePendingResult = (fallback: SSHCommandResult) => {
        if (commandExecuted) {
          return;
        }

        clearTimeout(timer);
        if (streamCloseFallbackTimer) {
          clearTimeout(streamCloseFallbackTimer);
          streamCloseFallbackTimer = null;
        }
        commandExecuted = true;
        activeStream = null;
        waitingForStreamClose = false;
        resolve(pendingResult || fallback);
      };

      const timer = setTimeout(() => {
        finish({
          success: false,
          output,
          error: describeCommandTimeout({
            stage,
            receivedBytes,
            pagerPages,
            confirmationPending: isConfirmationPromptPending(output),
          }),
        });
      }, timeout);

      // Some VRP versions never answer a second channel request on a connection; after a
      // short wait the connection is rebuilt once with the stored login and the shell retried.
      const reconnectConfig = this.connectionConfigs.get(deviceId);
      let shellAttempt = 0;
      const recoverShell = () => {
        if (commandExecuted || stage !== 'opening' || !reconnectConfig || shellAttempt > 0)
          return false;
        shellAttempt += 1;
        stage = 'reconnecting';
        const attempt = shellAttempt;
        void this.disconnect(deviceId)
          .then(() => this.connect(deviceId, reconnectConfig, () => !commandExecuted))
          .then((connected) => {
            const fresh = this.connections.get(deviceId);
            if (commandExecuted || attempt !== shellAttempt) return;
            if (!connected.success || !fresh) {
              finish({
                success: false,
                output: '',
                error: `打开命令会话失败，重新连接也未成功: ${connected.message}`,
              });
              return;
            }
            stage = 'opening';
            tryOpenShell(fresh, attempt);
          })
          .catch((error: unknown) => {
            if (!commandExecuted)
              finish({
                success: false,
                output: '',
                error: `打开命令会话失败: ${error instanceof Error ? error.message : String(error)}`,
              });
          });
        return true;
      };
      const shellRecoveryTimer = setTimeout(() => void recoverShell(), SHELL_OPEN_RECOVERY_MS);

      // 使用shell模式而不是exec模式，适用于需要交互式登录的设备
      const openShell = (target: Client, attempt: number) =>
        target.shell((err, stream) => {
          if (commandExecuted || attempt !== shellAttempt) {
            stream?.end();
            stream?.close?.();
            return;
          }
          clearTimeout(shellRecoveryTimer);

          if (err) {
            clearTimeout(shellRecoveryTimer);
            if (recoverShell()) return;
            finish({
              success: false,
              output: '',
              error: err.message,
            });
            return;
          }

          activeStream = stream;
          stage = 'waiting-prompt';
          let waitForPrompt = true;
          let pagingDisabled = false;
          let commandSent = false;
          let completed = false;
          let lastLine = '';

          stream
            .on('close', () => {
              if (pendingResult) {
                resolvePendingResult(pendingResult);
                return;
              }
              resolvePendingResult({
                ...getSingleCommandCloseResult(commandSent && completed, output),
                output: this.cleanOutput(output),
              });
            })
            .on('error', (err: Error) => {
              if (!commandExecuted) {
                finish({
                  success: false,
                  output: output,
                  error: `Stream错误: ${err.message}`,
                });
              }
            })
            .on('data', (data: Buffer) => {
              if (commandExecuted || waitingForStreamClose) return;
              const text = data.toString();
              output += text;
              receivedBytes += data.length;

              // 检测到命令提示符后，发送命令
              if (waitForPrompt && isDevicePromptReady(output)) {
                // A prompt redrawn before the echo is not the end of the paging command; waiting
                // for the echo keeps its Info/Error lines out of the real command's result.
                if (stage === 'disabling-pager' && !output.includes(DISABLE_PAGING_COMMAND)) return;
                output = '';
                if (!pagingDisabled) {
                  // Turn off VTY paging for this session only; long reads then never stop at
                  // "---- More ----". An unsupported command just prints an error and a prompt.
                  pagingDisabled = true;
                  stage = 'disabling-pager';
                  stream.write(DISABLE_PAGING_COMMAND + '\n');
                  return;
                }
                waitForPrompt = false;
                stage = 'running';
                stream.write(command + '\n');
                commandSent = true;
                return;
              }

              if (!commandSent) return;
              // Detect split prompts without rescanning the whole configuration on every packet.
              // Keep the original response intact until the final prompt, then clean it once.
              const tail = lastLine + text;
              lastLine = tail.slice(tail.lastIndexOf('\n') + 1);
              if (isPagerPromptPending(tail)) {
                lastLine = stripPagerArtifacts(lastLine);
                pagerPages += 1;
                stream.write(' ');
                return;
              }

              // A redrawn prompt can arrive before the echo; only the echoed command starts a read.
              if (isDevicePromptReady(stripPagerArtifacts(tail))) {
                output = stripPagerArtifacts(output);
                if (!isDevicePromptReady(output) || !output.includes(command.slice(0, 20))) return;
                completed = true;
                const commandError = getDeviceCommandError(output);
                finish({
                  success: commandError === null,
                  output: this.cleanOutput(output),
                  error: commandError || undefined,
                  exitCode: commandError === null ? 0 : 1,
                  complete: true,
                });
              }
            })
            .stderr.on('data', (data: Buffer) => {
              output += data.toString();
            });
        });
      const tryOpenShell = (target: Client, attempt: number) => {
        activeClient = target;
        this.expectedDisconnects.delete(target);
        try {
          openShell(target, attempt);
        } catch (error) {
          // A connection that is closing throws "Not connected"; log in again once.
          clearTimeout(shellRecoveryTimer);
          if (!recoverShell())
            finish({
              success: false,
              output: '',
              error: `打开命令会话失败: ${error instanceof Error ? error.message : String(error)}`,
            });
        }
      };
      tryOpenShell(client, shellAttempt);
    });
  }

  /**
   * 检测是否已经显示命令提示符
   */
  private isPromptReady(text: string): boolean {
    return isCliPromptReady(text);
  }

  /**
   * 清理命令输出，移除提示符和命令回显
   */
  private cleanOutput(output: string): string {
    let cleaned = output;

    // 移除ANSI转义序列
    // eslint-disable-next-line no-control-regex
    cleaned = cleaned.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '');

    // 移除回车符
    cleaned = cleaned.replace(/\r/g, '');

    // 按行分割
    const lines = cleaned.split('\n');
    const resultLines: string[] = [];

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();

      // 跳过空行、提示符行、命令回显行、quit命令
      if (
        line === '' ||
        /^[<[].*[>\]]#?\s*$/.test(line) ||
        line.startsWith('display current-configuration') ||
        line.startsWith('display saved-configuration') ||
        line === 'quit' ||
        line === 'return' ||
        /^[>#$]/.test(line)
      ) {
        continue;
      }

      resultLines.push(line);
    }

    return resultLines.join('\n').trim();
  }

  /**
   * 执行多条命令（串行）
   */
  async executeCommands(
    deviceId: string,
    commands: string[],
    timeout: number = 30000
  ): Promise<SSHCommandResult[]> {
    const results: SSHCommandResult[] = [];

    for (const command of commands) {
      const result = await this.executeCommand(deviceId, command, timeout);
      results.push(result);

      // 如果某条命令失败，停止执行后续命令
      if (!result.success) {
        break;
      }
    }

    return results;
  }

  /**
   * 在同一个shell会话中执行批量命令（适用于配置同步等场景）
   */
  async executeBatchCommands(
    deviceId: string,
    commands: string[],
    timeout: number = 90000
  ): Promise<SSHCommandResult> {
    const client = await this.ensureClient(deviceId);
    let activeClient = client;
    const reconnectConfig = this.connectionConfigs.get(deviceId);

    if (!client) {
      return {
        success: false,
        output: '',
        error: '设备未连接，重新登录也未成功',
      };
    }

    return new Promise((resolve) => {
      let output = '';
      let commandExecuted = false;
      let currentCommandIndex = 0;
      let waitForPrompt = true;
      let lastDataTime = Date.now();
      let startupCheckInterval: ReturnType<typeof setInterval> | null = null;
      let shellOpenCheckInterval: ReturnType<typeof setInterval> | null = null;
      let activeCommand: string | null = null;
      let activeCommandOutput = '';
      let nextCommandTimer: ReturnType<typeof setTimeout> | null = null;
      let completionTimer: ReturnType<typeof setTimeout> | null = null;
      let shellOpened = false;
      let attemptedShellRecovery = false;
      let shellRecoveryInProgress = false;
      let shellOpenStartedAt = Date.now();
      let shellOpenAttempt = 0;
      let activeCommandNumber = 0;

      const timer = setTimeout(() => {
        if (!commandExecuted) {
          clearBatchTimers();
          commandExecuted = true;
          resolve({
            success: false,
            output,
            error: `批量命令执行超时，已执行 ${currentCommandIndex}/${commands.length} 条命令`,
          });
        }
      }, timeout);

      // 每5秒检查一次是否有数据更新
      const dataCheckInterval = setInterval(() => {
        const now = Date.now();
        if (now - lastDataTime > 30000 && !commandExecuted) {
          // 30秒内没有收到数据，可能设备无响应
          clearBatchTimers();
          commandExecuted = true;
          resolve({
            success: false,
            output,
            error: `设备无响应，已执行 ${currentCommandIndex}/${commands.length} 条命令`,
          });
        }
      }, 5000);

      const clearBatchTimers = () => {
        clearTimeout(timer);
        clearInterval(dataCheckInterval);
        if (startupCheckInterval) {
          clearInterval(startupCheckInterval);
          startupCheckInterval = null;
        }
        if (shellOpenCheckInterval) {
          clearInterval(shellOpenCheckInterval);
          shellOpenCheckInterval = null;
        }
        if (nextCommandTimer) {
          clearTimeout(nextCommandTimer);
          nextCommandTimer = null;
        }
        if (completionTimer) {
          clearTimeout(completionTimer);
          completionTimer = null;
        }
      };

      const openBatchShell = () => {
        shellOpenAttempt++;
        const attempt = shellOpenAttempt;
        const target = activeClient;
        if (!target) return;
        this.expectedDisconnects.delete(target);

        try {
          target.shell((err, stream) => {
            if (attempt !== shellOpenAttempt || commandExecuted) {
              stream?.end();
              stream?.close();
              return;
            }

            shellOpened = true;
            if (shellOpenCheckInterval) {
              clearInterval(shellOpenCheckInterval);
              shellOpenCheckInterval = null;
            }

            if (err) {
              clearBatchTimers();
              commandExecuted = true;
              resolve({
                success: false,
                output: '',
                error: `创建shell失败: ${err.message}`,
              });
              return;
            }

            const closeChannel = () => {
              this.expectedDisconnects.add(target);
              stream.end();
              stream.close();
            };
            const sendNextCommand = (): boolean => {
              if (currentCommandIndex >= commands.length) {
                return false;
              }

              activeCommand = commands[currentCommandIndex];
              activeCommandNumber = currentCommandIndex + 1;
              activeCommandOutput = '';
              stream.write(activeCommand + '\n');
              currentCommandIndex++;
              return true;
            };
            const shellPromptWaitStartedAt = Date.now();
            let promptNudged = false;

            startupCheckInterval = setInterval(() => {
              if (commandExecuted || !waitForPrompt) {
                if (startupCheckInterval) {
                  clearInterval(startupCheckInterval);
                  startupCheckInterval = null;
                }
                return;
              }

              const action = getBatchShellStartupAction({
                waitForPrompt,
                currentCommandIndex,
                commandCount: commands.length,
                elapsedMs: Date.now() - shellPromptWaitStartedAt,
                promptNudged,
                nudgeAfterMs: BATCH_PROMPT_NUDGE_DELAY_MS,
                startAfterMs: BATCH_COMMAND_START_FALLBACK_MS,
              });

              if (action === 'nudge-prompt') {
                stream.write('\n');
                promptNudged = true;
                return;
              }

              if (action === 'start-command') {
                waitForPrompt = false;
                output = '';
                sendNextCommand();
                if (startupCheckInterval) {
                  clearInterval(startupCheckInterval);
                  startupCheckInterval = null;
                }
              }
            }, 100);

            stream
              .on('close', () => {
                if (!commandExecuted) {
                  clearBatchTimers();
                  commandExecuted = true;
                  const commandError = getDeviceCommandError(output);
                  resolve({
                    success:
                      isBatchCloseComplete(currentCommandIndex, commands.length, activeCommand) &&
                      commandError === null,
                    output: this.cleanOutput(output),
                    error: commandError
                      ? formatBatchCommandError({
                          error: commandError,
                          commandNumber: activeCommandNumber,
                          commandCount: commands.length,
                          command: activeCommand,
                        })
                      : undefined,
                    exitCode:
                      commandError === null &&
                      isBatchCloseComplete(currentCommandIndex, commands.length, activeCommand)
                        ? 0
                        : 1,
                  });
                }
              })
              .on('error', (err: Error) => {
                if (!commandExecuted) {
                  clearBatchTimers();
                  commandExecuted = true;
                  resolve({
                    success: false,
                    output: output,
                    error: `Stream错误: ${err.message}`,
                  });
                }
              })
              .on('data', (data: Buffer) => {
                if (commandExecuted) return;
                const text = data.toString();
                output += text;
                if (activeCommand) {
                  activeCommandOutput += text;
                }
                lastDataTime = Date.now();

                // 首次等待提示符出现
                if (waitForPrompt && this.isPromptReady(output)) {
                  if (isHrpStandbyPrompt(output)) {
                    clearBatchTimers();
                    commandExecuted = true;
                    closeChannel();
                    resolve({
                      success: false,
                      output: this.cleanOutput(output),
                      error: '设备是双机热备的备机（HRP_S），禁止直接修改配置，请连接主机',
                      exitCode: 1,
                    });
                    return;
                  }
                  waitForPrompt = false;
                  output = '';

                  // 开始发送第一条命令
                  if (currentCommandIndex < commands.length) {
                    sendNextCommand();
                  }
                }
                // 后续命令：检测到提示符就发送下一条
                else if (!waitForPrompt && this.isPromptReady(output)) {
                  if (
                    activeCommand &&
                    !hasBatchCommandResponse(activeCommandOutput, activeCommand)
                  ) {
                    return;
                  }

                  const activeCommandError = getDeviceCommandError(activeCommandOutput);
                  // Re-checked at every prompt: the startup fallback can send before the first prompt
                  // was recognized, so the first-prompt check alone is not enough.
                  if (isHrpStandbyPrompt(output)) {
                    clearBatchTimers();
                    commandExecuted = true;
                    closeChannel();
                    resolve({
                      success: false,
                      output: this.cleanOutput(output),
                      error: formatBatchCommandError({
                        error: '设备是双机热备的备机（HRP_S），禁止直接修改配置，请连接主机',
                        commandNumber: activeCommandNumber,
                        commandCount: commands.length,
                        command: activeCommand,
                      }),
                      exitCode: 1,
                    });
                    return;
                  }
                  const nextCommand = commands[currentCommandIndex] ?? '';
                  const unexpectedConfirmation =
                    isConfirmationPromptPending(activeCommandOutput) &&
                    !/^[yn]$/i.test(nextCommand);
                  if (unexpectedConfirmation) stream.write('n\n');
                  if (activeCommandError || unexpectedConfirmation) {
                    clearBatchTimers();
                    commandExecuted = true;
                    closeChannel();
                    resolve({
                      success: false,
                      output: this.cleanOutput(output),
                      error: formatBatchCommandError({
                        error: activeCommandError || '设备出现意外的确认提示，已回答 N 并中止',
                        commandNumber: activeCommandNumber,
                        commandCount: commands.length,
                        command: activeCommand,
                      }),
                      exitCode: 1,
                    });
                    return;
                  }

                  activeCommand = null;
                  activeCommandOutput = '';
                  activeCommandNumber = 0;

                  if (currentCommandIndex < commands.length) {
                    if (nextCommandTimer) {
                      return;
                    }

                    // 短暂延迟，确保设备准备好接收下一条命令
                    nextCommandTimer = setTimeout(() => {
                      nextCommandTimer = null;
                      if (!commandExecuted && currentCommandIndex < commands.length) {
                        sendNextCommand();
                      }
                    }, 200);
                  } else {
                    if (completionTimer) {
                      return;
                    }

                    // 所有命令执行完毕，等待一下再退出
                    completionTimer = setTimeout(() => {
                      completionTimer = null;
                      if (!commandExecuted) {
                        clearBatchTimers();
                        commandExecuted = true;
                        closeChannel();
                        const commandError = getDeviceCommandError(output);
                        resolve({
                          success: commandError === null,
                          output: this.cleanOutput(output),
                          error: commandError
                            ? formatBatchCommandError({
                                error: commandError,
                                commandNumber: activeCommandNumber,
                                commandCount: commands.length,
                                command: activeCommand,
                              })
                            : undefined,
                          exitCode: commandError === null ? 0 : 1,
                        });
                      }
                    }, 2000);
                  }
                }
              })
              .stderr.on('data', (data: Buffer) => {
                output += data.toString();
                lastDataTime = Date.now();
              });
          });
        } catch {
          // A closing connection throws here; the shell-open check below reconnects once.
        }
      };

      shellOpenCheckInterval = setInterval(() => {
        if (shellRecoveryInProgress) {
          return;
        }

        const action = getBatchShellOpenRecoveryAction({
          shellOpened,
          commandExecuted,
          attemptedRecovery: attemptedShellRecovery,
          hasReconnectConfig: Boolean(reconnectConfig),
          elapsedMs: Date.now() - shellOpenStartedAt,
          recoverAfterMs: BATCH_SHELL_OPEN_RECOVERY_MS,
        });

        if (action === 'wait') {
          return;
        }

        if (action === 'fail') {
          clearBatchTimers();
          commandExecuted = true;
          resolve({
            success: false,
            output,
            error: `创建shell无响应，已执行 ${currentCommandIndex}/${commands.length} 条命令`,
          });
          return;
        }

        attemptedShellRecovery = true;
        shellRecoveryInProgress = true;
        shellOpened = false;
        shellOpenStartedAt = Date.now();
        shellOpenAttempt++;
        this.disconnect(deviceId)
          .then(() => {
            if (commandExecuted || !reconnectConfig) {
              return undefined;
            }

            return this.connect(deviceId, reconnectConfig, () => !commandExecuted);
          })
          .then((connectResult) => {
            shellRecoveryInProgress = false;

            if (commandExecuted || !connectResult) {
              return;
            }

            if (!connectResult.success) {
              clearBatchTimers();
              commandExecuted = true;
              resolve({
                success: false,
                output,
                error: `重新连接失败: ${connectResult.message}`,
              });
              return;
            }

            activeClient = this.connections.get(deviceId);
            if (!activeClient) {
              clearBatchTimers();
              commandExecuted = true;
              resolve({
                success: false,
                output,
                error: '重新连接后设备未连接',
              });
              return;
            }

            shellOpenStartedAt = Date.now();
            openBatchShell();
          })
          .catch((error: unknown) => {
            shellRecoveryInProgress = false;

            if (commandExecuted) {
              return;
            }

            clearBatchTimers();
            commandExecuted = true;
            resolve({
              success: false,
              output,
              error: `重新连接异常: ${getErrorMessage(error)}`,
            });
          });
      }, 250);

      openBatchShell();
    });
  }

  /**
   * 检查连接状态
   */
  isConnected(deviceId: string): boolean {
    return this.connectionStatus.get(deviceId) || false;
  }

  /**
   * 获取所有活动连接
   */
  getActiveConnections(): string[] {
    return Array.from(this.connections.keys());
  }

  /**
   * 断开所有连接
   */
  async disconnectAll(): Promise<void> {
    const deviceIds = Array.from(this.connections.keys());
    await Promise.all(deviceIds.map((id) => this.disconnect(id)));
  }

  /**
   * 构建SSH连接配置
   */
  private buildConnectConfig(
    config: SSHConfig,
    trustedFingerprint?: string,
    onObserved?: (fingerprint: string, algorithm?: string) => void
  ): ConnectConfig {
    const connectConfig: ConnectConfig = {
      host: config.host,
      port: config.port,
      username: config.username,
      readyTimeout: config.timeout || 15000,
      keepaliveInterval: 10000,
      keepaliveCountMax: 3,
      hostVerifier: createHostKeyVerifier(trustedFingerprint, onObserved),
      // 添加更广泛的算法支持以兼容不同版本的SSH服务器
      algorithms: {
        kex: [
          'curve25519-sha256',
          'curve25519-sha256@libssh.org',
          'ecdh-sha2-nistp256',
          'ecdh-sha2-nistp384',
          'ecdh-sha2-nistp521',
          'diffie-hellman-group-exchange-sha256',
          'diffie-hellman-group14-sha256',
          'diffie-hellman-group14-sha1',
          'diffie-hellman-group1-sha1',
        ],
        cipher: [
          'aes128-ctr',
          'aes192-ctr',
          'aes256-ctr',
          'aes128-gcm',
          'aes128-gcm@openssh.com',
          'aes256-gcm',
          'aes256-gcm@openssh.com',
          'aes256-cbc',
          'aes192-cbc',
          'aes128-cbc',
          '3des-cbc',
        ],
        serverHostKey: [
          'ssh-ed25519',
          'ecdsa-sha2-nistp256',
          'ecdsa-sha2-nistp384',
          'ecdsa-sha2-nistp521',
          'rsa-sha2-512',
          'rsa-sha2-256',
          'ssh-rsa',
          'ssh-dss',
        ],
        hmac: ['hmac-sha2-256', 'hmac-sha2-512', 'hmac-sha1'],
      },
    };

    if (config.password) {
      connectConfig.password = config.password;
    }

    if (config.privateKey) {
      connectConfig.privateKey = config.privateKey;
      if (config.passphrase) {
        connectConfig.passphrase = config.passphrase;
      }
    }

    return connectConfig;
  }
}

// 导出单例
export const sshManager = new SSHManager();
