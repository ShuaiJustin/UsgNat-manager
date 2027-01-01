import { app, BrowserWindow, dialog, powerMonitor } from 'electron';
import path from 'path';

import { DEFAULT_IP_CHECK_SOURCES } from './ip-check-sources';
import { registerIpcHandlers } from './ipc';
import { createTray, refreshTrayMenu } from './tray';
import { createWindow } from './window';
import { isDevMode } from './runtime-mode';
import { revealMainWindow } from './window-visibility';
import { type AutomationConfig, automationService } from './services/automation-service';
import { configService } from './services/config-service';
import { databaseService } from './services/database-service';
import type { SMTPConfig } from './services/email-service';
import { emailService } from './services/email-service';
import { ipMonitor, type IPMonitorConfig } from './services/ip-monitor';
import { logger } from './services/logger';
import { notifier } from './services/notifier';
import { disconnectPrisma, prisma } from './services/prisma-client';
import { credentialManager } from './services/credential-manager';
import { sshManager } from './services/ssh-manager';
import { assertSupportedDeviceAccess } from './ipc/handlers/shared';
import {
  createFirewallPublicIPReader,
  FIREWALL_INTERFACE_ADDRESS_COMMAND,
  FIREWALL_DEFAULT_ROUTE_COMMAND,
} from './services/firewall-public-ip';
import { customUpdater } from './services/custom-updater';
import { restoreAutomationUnlessMandatory } from './services/custom-updater-helpers';
import { mandatoryUpdateBusinessGate } from './services/mandatory-update-business-gate';
import { ConfigurationLifecycle } from './services/configuration-lifecycle';

type StoredEmailConfig = SMTPConfig & {
  enabled?: boolean;
  notifyTypes?: string[];
};

type StoredAutomationConfig = AutomationConfig & {
  ipMonitorEnabled?: boolean;
  checkInterval?: number;
  confirmCount?: number;
  checkSources?: string[];
};

type RuntimeState = {
  monitoring: boolean;
  automationRunning: boolean;
  automationConfig: AutomationConfig;
  monitorConfig: IPMonitorConfig;
};
const DEFAULT_AUTOMATION_CONFIG: StoredAutomationConfig = {
  enabled: true,
  ipMonitorEnabled: true,
  autoUpdateEnabled: true,
  triggerType: 'immediate',
  selectedDevices: [],
  managedRuleScope: 'all',
  managedRuleIds: [],
};
let runtimeBeforeMaintenance: RuntimeState | null = null;

const getErrorMessage = (error: unknown, fallback: string): string =>
  error instanceof Error ? error.message : fallback;

const userDataPath = app.getPath('userData');
const dbPath = path.join(userDataPath, 'usg-nat.db');
process.env.DATABASE_URL = `file:${dbPath}`;

// NAT management observes the firewall's WAN, independently of this computer's VPN/TUN route.
ipMonitor.setIPResolver(
  createFirewallPublicIPReader({
    getDevices: () => prisma.device.findMany({ select: { id: true, name: true, enabled: true } }),
    getSelectedDeviceIds: async () => automationService.getConfig().selectedDevices,
    enter: () => mandatoryUpdateBusinessGate.tryEnter(),
    readInterfaces: (id) =>
      sshManager.withDeviceOperation(id, async () => {
        const device = await prisma.device.findUnique({ where: { id } });
        if (!device?.enabled) throw new Error('监控设备不存在或已禁用');
        try {
          const credential = await credentialManager.getCredential(id);
          if (!credential) throw new Error(`设备 ${device.name} 未配置凭据`);
          assertSupportedDeviceAccess(device, credential);
          if (!sshManager.isConnected(id)) {
            const connected = await sshManager.connect(id, {
              host: device.host,
              port: device.port,
              username: credential.username || 'admin',
              password: credential.password,
              privateKey: credential.privateKey,
              passphrase: credential.passphrase,
            });
            if (!connected.success)
              throw new Error(`设备 ${device.name} 连接失败: ${connected.message}`);
          }
          const interfaces = await sshManager.executeCommand(
            id,
            FIREWALL_INTERFACE_ADDRESS_COMMAND
          );
          if (!interfaces.success || interfaces.complete !== true) return interfaces;
          const routing = await sshManager.executeCommand(id, FIREWALL_DEFAULT_ROUTE_COMMAND);
          return {
            ...interfaces,
            routingOutput: routing.output,
            success: routing.success,
            complete: routing.complete,
          };
        } finally {
          await sshManager.disconnect(id);
        }
      }),
  })
);

let mainWindow: BrowserWindow | null = null;

const cleanupStoredLogs = async () => {
  const settings = await configService.getConfig<{ logRetentionDays?: number }>('app');
  const days = settings?.logRetentionDays ?? 30;
  if (!Number.isInteger(days) || days < 7 || days > 365) {
    throw new Error('日志保留天数必须为 7 到 365 的整数');
  }
  await logger.cleanup(days);
};

let updaterConfigurationTask: Promise<void> = Promise.resolve();
const queueUpdaterConfiguration = () => {
  // A server check may block the mandatory gate and wait for admitted config saves to release it.
  // Complete local runtime application first, then run serialized checks in the background.
  updaterConfigurationTask = updaterConfigurationTask
    .then(() => customUpdater.startPeriodicCheck())
    .catch((error) => {
      void logger
        .error('自动更新', '更新检查配置应用失败', {
          error: getErrorMessage(error, '配置恢复失败'),
        })
        .catch(console.error);
    });
};

const applyStoredConfigurationNow = async (
  type?: string,
  duringMaintenance = false,
  runtimeOverride?: RuntimeState
) => {
  if (!type || type === 'all' || type === 'email') {
    const emailConfig = await configService.getConfig<StoredEmailConfig>('email');
    if (emailConfig) emailService.configure(emailConfig);
    else emailService.clearConfiguration();
    notifier.updateConfig({ emailNotifyEnabled: emailConfig?.enabled === true });
  }
  if (!type || type === 'all' || type === 'app') await cleanupStoredLogs();
  if (!type || type === 'all' || type === 'automation') {
    await automationService.stop();
    ipMonitor.stop();
    const storedAutomationConfig: StoredAutomationConfig | null =
      runtimeOverride?.automationConfig ??
      (await configService.getConfig<StoredAutomationConfig>('automation'));
    const automationConfig = storedAutomationConfig ?? DEFAULT_AUTOMATION_CONFIG;
    automationService.updateConfig(automationConfig);
    notifier.updateConfig({
      windowsNotifyEnabled: automationConfig?.windowsNotifyEnabled !== false,
      notifyTypes: automationConfig?.notifyTypes ?? ['ipChange', 'updateSuccess', 'updateFailed'],
    });
    const shouldMonitor = runtimeOverride
      ? runtimeOverride.monitoring
      : automationConfig.ipMonitorEnabled !== false;
    if (
      shouldMonitor &&
      runtimeOverride &&
      (!runtimeOverride.automationRunning || !runtimeOverride.automationConfig.enabled)
    ) {
      if (
        !customUpdater.isMandatoryUpdateRequired() &&
        !mandatoryUpdateBusinessGate.isBlocked('mandatory')
      ) {
        ipMonitor.updateConfig(runtimeOverride.monitorConfig);
        await ipMonitor.start();
      }
    } else if (shouldMonitor) {
      await restoreAutomationUnlessMandatory(
        () => customUpdater.isMandatoryUpdateRequired(),
        () =>
          automationService.start(
            {
              ...automationConfig,
              enabled: true,
              autoUpdateEnabled: automationConfig.autoUpdateEnabled === true,
              clientEgressConfirmed: automationConfig.clientEgressConfirmed === true,
              managedRuleScope:
                automationConfig.managedRuleScope ??
                (automationConfig.managedRuleIds?.length ? 'selected' : 'all'),
              managedRuleIds: automationConfig.managedRuleIds ?? [],
              triggerType: automationConfig.triggerType ?? 'immediate',
              selectedDevices: automationConfig.selectedDevices ?? [],
              checkSources: automationConfig.checkSources ?? [...DEFAULT_IP_CHECK_SOURCES],
            },
            { duringMaintenance }
          ),
        () => automationService.stop()
      );
    }
  }
  // Initial scheduling belongs to setMainWindow, after cleanup of old installers.
  if (type === 'all' || type === 'update') queueUpdaterConfiguration();
};

const configurationLifecycle = new ConfigurationLifecycle({
  gate: mandatoryUpdateBusinessGate,
  stop: async () => {
    await automationService.stop();
    ipMonitor.stop();
  },
  apply: applyStoredConfigurationNow,
  beforeStop: () => {
    runtimeBeforeMaintenance = {
      monitoring: ipMonitor.isMonitoring(),
      automationRunning: automationService.getStatus().isRunning,
      automationConfig: automationService.getConfig(),
      monitorConfig: ipMonitor.getConfig(),
    };
  },
  restoreAfterFailure: async () => {
    if (!runtimeBeforeMaintenance) throw new Error('缺少维护前运行状态，已保持停止');
    await applyStoredConfigurationNow('all', true, runtimeBeforeMaintenance);
  },
  reportRestoreError: (error) =>
    logger.error('数据维护', '数据操作后恢复服务失败', {
      error: getErrorMessage(error, '恢复失败'),
    }),
});

const applyStoredConfiguration = (type?: string) => configurationLifecycle.apply(type);

const runDataChange = async <T>(
  _reason: 'import' | 'reset' | 'restore',
  action: () => Promise<T>
): Promise<T> => {
  try {
    return await configurationLifecycle.runDataChange(action);
  } finally {
    refreshTrayMenu();
    if (!mandatoryUpdateBusinessGate.isBlocked() && automationService.getStatus().isRunning)
      void automationService.resume().catch((error) =>
        logger.error('自动化服务', '维护恢复后对账失败', {
          error: getErrorMessage(error, '恢复失败'),
        })
      );
  }
};

const gotTheLock = app.requestSingleInstanceLock();
app.disableHardwareAcceleration();
// Server 2016 / Windows 10 1607 and remote desktops render the UI in software.
if (
  process.platform === 'win32' &&
  (/^10\.0\.14393(?:\.|$)/.test(process.getSystemVersion()) ||
    /^RDP-/i.test(process.env.SESSIONNAME ?? ''))
) {
  app.commandLine.appendSwitch('force-prefers-reduced-motion');
}

if (!gotTheLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      revealMainWindow(mainWindow);
    }
  });

  app.whenReady().then(async () => {
    try {
      await databaseService.initialize();
    } catch (error) {
      // Keep the app bootable, but say why rules and settings will not work.
      dialog.showErrorBox(
        '数据库初始化失败',
        `${error instanceof Error ? error.message : String(error)}

规则和设置功能可能无法使用，请关闭其他占用数据库的程序后重启软件。`
      );
    }

    app.setName('华为USG防火墙NAT管理软件');
    app.setAppUserModelId('com.crystal.usg-nat-manager');

    mainWindow = createWindow();
    createTray(mainWindow, customUpdater);
    registerIpcHandlers({
      aroundDataChange: runDataChange,
      afterConfigChange: applyStoredConfiguration,
    });
    customUpdater.setMandatoryUpdateStateHandler(async (required) => {
      if (!required) {
        mandatoryUpdateBusinessGate.unblock();
        refreshTrayMenu();
        return;
      }

      mandatoryUpdateBusinessGate.block();
      refreshTrayMenu();
      try {
        await automationService.stop();
        await mandatoryUpdateBusinessGate.waitForIdle();
      } finally {
        ipMonitor.stop();
      }
    });
    customUpdater.setMainWindow(mainWindow);

    setTimeout(() => {
      void applyStoredConfiguration().catch((error) =>
        logger.error('启动恢复', '配置恢复失败', {
          error: getErrorMessage(error, '配置恢复失败'),
        })
      );
    }, 1500);
    const retentionTimer = setInterval(
      () => {
        if (configurationLifecycle.isMaintaining()) return;
        const release = mandatoryUpdateBusinessGate.tryEnter();
        if (!release) return;
        void cleanupStoredLogs()
          .catch((error) =>
            logger.error('日志清理', '自动清理失败', {
              error: getErrorMessage(error, '日志清理失败'),
            })
          )
          .finally(release);
      },
      24 * 60 * 60 * 1000
    );
    retentionTimer.unref();
    powerMonitor.on('resume', () => {
      if (!configurationLifecycle.isMaintaining())
        void automationService.resume().catch((error) =>
          logger.error('自动化服务', '恢复后对账失败', {
            error: getErrorMessage(error, '恢复失败'),
          })
        );
    });
    if (isDevMode()) {
      mainWindow.webContents.openDevTools();
    }
  });

  app.on('window-all-closed', async () => {
    if (process.platform !== 'darwin') {
      await disconnectPrisma();
      app.quit();
    }
  });

  app.on('before-quit', async (event) => {
    event.preventDefault();

    try {
      try {
        await automationService.stop();
        ipMonitor.stop();
        await logger.info('应用退出', '自动化服务已停止');
      } catch (error) {
        console.error('停止自动化服务失败:', error);
      }

      await disconnectPrisma();
    } catch (error) {
      console.error('清理资源失败:', error);
    } finally {
      app.exit(0);
    }
  });

  app.on('activate', () => {
    if (mainWindow) {
      revealMainWindow(mainWindow);
      return;
    }

    if (BrowserWindow.getAllWindows().length === 0) {
      mainWindow = createWindow();
      customUpdater.setMainWindow(mainWindow);
    }
  });
}

export { mainWindow };
