import { NAT_SAVE_PENDING_PREFIX } from './config-service-helpers';
import { prisma } from './prisma-client';
import { sshManager } from './ssh-manager';
import { equalDeviceRules, usgParser, type ParsedNatRule } from './usg-parser';

// Call under the device operation lock. A lost acknowledgement must survive restarts.
export const natSaveState = (deviceId: string) => {
  const key = NAT_SAVE_PENDING_PREFIX + deviceId;
  const clear = () => prisma.config.deleteMany({ where: { key } });
  return {
    clear,
    mark: () =>
      prisma.config.upsert({
        where: { key },
        create: { key, value: 'true' },
        update: { value: 'true' },
      }),
    async confirmPrevious(running: ParsedNatRule[]) {
      if (!(await prisma.config.findUnique({ where: { key } }))) return;
      const saved = await sshManager.executeCommand(
        deviceId,
        'display saved-configuration | include nat server'
      );
      if (
        !saved.success ||
        !saved.complete ||
        !equalDeviceRules(running, usgParser.parseNatServerSnapshot(saved.output || '', true))
      ) {
        throw new Error('上次下发的保存结果尚未确认，请在设备上核查启动配置后重新对账');
      }
      await clear();
    },
  };
};
