import { ipcMain, type IpcMainInvokeEvent } from 'electron';
import fs from 'node:fs/promises';

import { credentialManager, type Credential } from '../../services/credential-manager';
import { logger } from '../../services/logger';
import { prisma } from '../../services/prisma-client';
import { deviceRuleSnapshots } from '../../services/device-rule-snapshots';
import { sshManager } from '../../services/ssh-manager';
import { mandatoryUpdateBusinessGate } from '../../services/mandatory-update-business-gate';
import {
  assertValidDeviceHost,
  assertValidDevicePort,
  type DeviceInput,
  parseDeviceInput,
} from './device-input';
import {
  requireSelection,
  assertSupportedAuthType,
  assertSupportedConnectionType,
  assertSupportedDeviceAccess,
  getErrorMessage,
} from './shared';

type DeviceCreateInput = DeviceInput & Required<Pick<DeviceInput, 'name' | 'host' | 'port'>>;

type DirectConnectionPayload = {
  deviceId?: string;
  host: string;
  port: number;
  connectionType?: string;
  authType?: string;
  username?: string;
  password?: string;
  privateKey?: string;
  privateKeyPath?: string;
  passphrase?: string;
};

type CredentialInput = Omit<Credential, 'deviceId'>;
const resolveInput = async (
  event: IpcMainInvokeEvent,
  input: CredentialInput,
  reuseDeviceId?: string
) => {
  let privateKey: string | undefined;
  if (input.authType === 'PrivateKey' && input.privateKeyPath) {
    requireSelection(event.sender, input.privateKeyPath, false);
    const handle = await fs.open(input.privateKeyPath, 'r');
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error('私钥文件无效或超过 1 MB');
      privateKey = await handle.readFile('utf8');
      if (!privateKey.trim()) throw new Error('私钥文件为空');
    } finally {
      await handle.close();
    }
  }
  return credentialManager.resolveInput(
    {
      authType: input.authType,
      username: input.username,
      password: input.password,
      passphrase: input.passphrase,
      privateKey,
    },
    reuseDeviceId
  );
};

const guardedHandle = <Args extends unknown[], Result>(
  channel: string,
  action: (event: IpcMainInvokeEvent, ...args: Args) => Promise<Result>
) =>
  ipcMain.handle(channel, async (event, ...args: Args) => {
    const release = mandatoryUpdateBusinessGate.tryEnter();
    if (!release) throw new Error('业务操作暂时停止，请稍后重试');
    try {
      return await action(event, ...args);
    } finally {
      release();
    }
  });

export function registerDeviceHandlers() {
  ipcMain.handle('device:getAll', async () => {
    return prisma.device.findMany({
      orderBy: { createdAt: 'desc' },
    });
  });

  ipcMain.handle('device:getById', async (_event, id: string) => {
    return prisma.device.findUnique({
      where: { id },
    });
  });

  guardedHandle('device:create', async (event, payload: unknown, input?: CredentialInput) => {
    const device = parseDeviceInput(payload, false) as DeviceCreateInput;
    try {
      const credential = input ? await resolveInput(event, input) : undefined;
      const newDevice = await prisma.$transaction(async (tx) => {
        const created = await tx.device.create({ data: device });
        if (credential)
          await credentialManager.saveCredential({ ...credential, deviceId: created.id }, tx);
        return created;
      });
      await logger.success('设备管理', `设备创建成功: ${device.name}`);
      return newDevice;
    } catch (error) {
      const errorMessage = getErrorMessage(error, '设备创建失败');
      await logger.error('设备管理', '设备创建失败', {
        error: errorMessage,
        device: device.name,
      });
      throw new Error(`设备创建失败: ${errorMessage}`);
    }
  });

  guardedHandle(
    'device:update',
    async (event, id: string, payload: unknown, input?: CredentialInput) => {
      const device = parseDeviceInput(payload, true);
      return sshManager.withDeviceOperation(id, async () => {
        try {
          const existingDevice = await prisma.device.findUnique({ where: { id } });
          if (!existingDevice) {
            throw new Error('设备不存在');
          }

          const moved =
            (device.host ?? existingDevice.host) !== existingDevice.host ||
            (device.port ?? existingDevice.port) !== existingDevice.port;
          const credential = input
            ? await resolveInput(event, input, moved ? undefined : id)
            : undefined;
          if (moved && !credential && (await credentialManager.hasCredential(id)))
            throw new Error('修改设备地址或端口后请重新录入凭据');
          const updatedDevice = await prisma.$transaction(async (tx) => {
            const updated = await tx.device.update({ where: { id }, data: device });
            if (moved) await tx.config.deleteMany({ where: { key: 'ssh-host:' + id } });
            if (credential)
              await credentialManager.saveCredential({ ...credential, deviceId: id }, tx);
            return updated;
          });
          if (moved || credential) {
            deviceRuleSnapshots.invalidate(id);
            await sshManager.disconnect(id);
          }

          const deviceName = device.name ?? existingDevice.name;

          await logger.success('设备管理', `设备更新成功: ${deviceName}`);
          return updatedDevice;
        } catch (error) {
          const errorMessage = getErrorMessage(error, '设备更新失败');
          await logger.error('设备管理', '设备更新失败', {
            error: errorMessage,
            deviceId: id,
          });
          throw new Error(`设备更新失败: ${errorMessage}`);
        }
      });
    }
  );

  guardedHandle('device:delete', async (_event, id: string) =>
    sshManager.withDeviceOperation(id, async () => {
      try {
        const device = await prisma.device.findUnique({ where: { id } });
        if (!device) {
          throw new Error('设备不存在');
        }

        await prisma.$transaction([
          prisma.natRule.deleteMany({ where: { deviceId: id } }),
          prisma.credentialRef.deleteMany({ where: { deviceId: id } }),
          prisma.config.deleteMany({ where: { key: `ssh-host:${id}` } }),
          prisma.device.delete({ where: { id } }),
        ]);
        await sshManager.disconnect(id);
        deviceRuleSnapshots.invalidate(id);

        await logger.success('设备管理', `设备删除成功: ${device.name}`);
      } catch (error) {
        const errorMessage = getErrorMessage(error, '设备删除失败');
        await logger.error('设备管理', '设备删除失败', {
          error: errorMessage,
          deviceId: id,
        });
        throw new Error(`设备删除失败: ${errorMessage}`);
      }
    })
  );

  guardedHandle('device:testConnection', async (_event, id: string) => {
    try {
      const device = await prisma.device.findUnique({ where: { id } });
      if (!device) {
        return { success: false, message: '设备不存在' };
      }

      const credential = await credentialManager.getCredential(id);
      if (!credential) {
        return { success: false, message: '未配置凭据' };
      }

      assertSupportedDeviceAccess(device, credential);

      await logger.info('设备测试', `开始测试设备连接: ${device.name}`);

      const result = await sshManager.testConnection(
        {
          host: device.host,
          port: device.port,
          username: credential.username || 'admin',
          password: credential.password,
          privateKey: credential.privateKey,
          passphrase: credential.passphrase,
          timeout: 20000,
        },
        id
      );

      await prisma.device.update({
        where: { id },
        data: {
          online: result.success,
          lastConnected: result.success ? new Date() : undefined,
        },
      });

      if (result.success) {
        await logger.success('设备测试', `设备 ${device.name} 连接成功`, {
          latency: result.latency,
        });
      } else {
        await logger.warning('设备测试', `设备 ${device.name} 连接失败`, {
          message: result.message,
        });
      }

      return result;
    } catch (error) {
      const errorMessage = getErrorMessage(error, '测试连接失败');
      await logger.error('设备测试', '测试连接失败', { error: errorMessage });
      return { success: false, message: errorMessage };
    }
  });

  guardedHandle('device:trustHostKey', async (_event, id: string, fingerprint: string) =>
    sshManager.withDeviceOperation(id, () => sshManager.trustHostKey(id, fingerprint))
  );
  guardedHandle('device:replaceHostKey', async (_event, id: string, fingerprint: string) =>
    sshManager.withDeviceOperation(id, () => sshManager.replaceHostKey(id, fingerprint))
  );

  guardedHandle('device:testDirectConnection', async (event, config: DirectConnectionPayload) => {
    try {
      assertValidDeviceHost(config.host);
      assertValidDevicePort(config.port);
      await logger.info('设备测试', `测试临时连接: ${config.host}:${config.port}`);

      assertSupportedConnectionType(config.connectionType);
      assertSupportedAuthType(config.authType);

      const saved = config.deviceId
        ? await prisma.device.findUnique({ where: { id: config.deviceId } })
        : null;
      const sameTarget = saved?.host === config.host && saved.port === config.port;
      const credential = await resolveInput(
        event,
        { ...config, authType: (config.authType || 'Password') as Credential['authType'] },
        sameTarget ? saved?.id : undefined
      );
      const result = await sshManager.testConnection(
        {
          host: config.host,
          port: config.port,
          ...credential,
          timeout: 20000,
        },
        sameTarget ? config.deviceId : undefined
      );

      if (result.success) {
        await logger.success('设备测试', `临时连接测试成功: ${config.host}`, {
          latency: result.latency,
        });
      } else {
        await logger.warning('设备测试', `临时连接测试失败: ${config.host}`, {
          message: result.message,
        });
      }

      return result;
    } catch (error) {
      const errorMessage = getErrorMessage(error, '临时连接测试失败');
      await logger.error('设备测试', '临时连接测试失败', { error: errorMessage });
      return { success: false, message: errorMessage };
    }
  });
}
