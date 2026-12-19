import type { Config, CredentialRef, Device, Log, NatRule, PrismaClient } from '@prisma/client';

import { assertValidDeviceHost } from '../ipc/handlers/device-input.ts';
import { usgParser, parseStoredRuleSyntax, type ParsedNatRule } from './usg-parser.ts';

import {
  SSH_HOST_KEY_PREFIX,
  NAT_SAVE_PENDING_PREFIX,
  replaceableConfigFilter,
} from './config-service-helpers.ts';

export interface BackupData {
  devices: Device[];
  rules: NatRule[];
  logs: Log[];
  configs: Config[];
  credentials: CredentialRef[];
}

export async function replaceBackupData(client: PrismaClient, data: BackupData): Promise<void> {
  // SSH 主机指纹只能经首次信任流程写入：恢复时跳过备份中的指纹并保留本机已有指纹。
  const configs = data.configs.filter(
    ({ key }) => !key.startsWith(SSH_HOST_KEY_PREFIX) && !key.startsWith(NAT_SAVE_PENDING_PREFIX)
  );
  await client.$transaction(
    async (tx) => {
      await tx.natRule.deleteMany({});
      await tx.credentialRef.deleteMany({});
      await tx.device.deleteMany({});
      await tx.log.deleteMany({});
      await tx.config.deleteMany({
        where: replaceableConfigFilter,
      });
      if (data.devices.length) await tx.device.createMany({ data: data.devices });
      if (data.rules.length) await tx.natRule.createMany({ data: data.rules });
      if (data.credentials.length) await tx.credentialRef.createMany({ data: data.credentials });
      if (data.logs.length) await tx.log.createMany({ data: data.logs });
      if (configs.length) await tx.config.createMany({ data: configs });
      // An older backup must not erase a later unconfirmed device save.
      for (const { key } of data.configs) {
        if (key.startsWith(NAT_SAVE_PENDING_PREFIX)) {
          await tx.config.upsert({
            where: { key },
            create: { key, value: 'true' },
            update: { value: 'true' },
          });
        }
      }
    },
    { timeout: 30000 }
  );
}

type RecordValue = Record<string, unknown>;
const record = (value: unknown): value is RecordValue =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
type FieldType =
  | 'string'
  | 'nullableString'
  | 'boolean'
  // Added after older backups were written; missing means false.
  | 'optionalBoolean'
  | 'optionalRuleSyntax'
  | 'port'
  | 'date'
  | 'nullableDate';
const dates = { createdAt: 'date', updatedAt: 'date' } as const;
const schemas: Record<keyof BackupData, Record<string, FieldType>> = {
  devices: {
    id: 'string',
    name: 'string',
    host: 'string',
    port: 'port',
    connectionType: 'string',
    description: 'nullableString',
    enabled: 'boolean',
    online: 'boolean',
    lastConnected: 'nullableDate',
    ...dates,
  },
  rules: {
    id: 'string',
    deviceId: 'string',
    ruleName: 'string',
    protocol: 'string',
    globalIp: 'string',
    globalPort: 'string',
    insideIp: 'string',
    insidePort: 'string',
    enabled: 'boolean',
    description: 'nullableString',
    noReverse: 'boolean',
    unrRoute: 'optionalBoolean',
    addSyntax: 'optionalRuleSyntax',
    ...dates,
  },
  logs: {
    id: 'string',
    level: 'string',
    operation: 'string',
    message: 'string',
    details: 'nullableString',
    createdAt: 'date',
  },
  configs: { id: 'string', key: 'string', value: 'string', ...dates },
  credentials: {
    id: 'string',
    deviceId: 'string',
    authType: 'string',
    username: 'nullableString',
    secretRef: 'nullableString',
    privateKey: 'nullableString',
    certificate: 'nullableString',
    mfaType: 'nullableString',
    ...dates,
  },
};

/** O(n) validation using sets for identifiers and ownership references. No data is deleted here. */
export function validateBackupPayload(payload: unknown): {
  data: BackupData;
  keyFingerprint?: string;
} {
  if (
    !record(payload) ||
    !['1.0.2', '1.1.0'].includes(String(payload.version)) ||
    !record(payload.data)
  ) {
    throw new Error('无效的备份文件格式或版本');
  }
  const result: Partial<BackupData> = {};
  for (const [table, schema] of Object.entries(schemas)) {
    const rows = payload.data[table];
    if (!Array.isArray(rows)) throw new Error(`备份缺少完整数据表: ${table}`);
    const ids = new Set<string>();
    const output = rows.map((row: unknown) => {
      if (!record(row) || Object.keys(row).some((key) => !(key in schema)))
        throw new Error(`备份字段无效: ${table}`);
      const normalized: RecordValue = {};
      for (const [field, type] of Object.entries(schema)) {
        const value = row[field];
        if (type === 'optionalBoolean' && value === undefined) {
          normalized[field] = false;
          continue;
        }
        if (type === 'optionalRuleSyntax') {
          if (value != null && !['direct-name', 'name-keyword', 'endpoint'].includes(String(value)))
            throw new Error('备份规则语法身份无效');
          normalized[field] = value ?? null;
          continue;
        }
        const nullable = type.startsWith('nullable');
        if (value === null && nullable) {
          normalized[field] = null;
          continue;
        }
        let valid = false;
        if (type === 'string' || type === 'nullableString') valid = typeof value === 'string';
        if (type === 'boolean' || type === 'optionalBoolean') valid = typeof value === 'boolean';
        if (type === 'port')
          valid =
            typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= 65535;
        if (type === 'date' || type === 'nullableDate') {
          valid =
            (typeof value === 'string' || value instanceof Date) &&
            !Number.isNaN(new Date(value as string | Date).getTime());
        }
        if (!valid) throw new Error(`备份字段类型无效: ${table}.${field}`);
        normalized[field] =
          type === 'date' || type === 'nullableDate' ? new Date(value as string | Date) : value;
      }
      if (!normalized.id || ids.has(normalized.id as string))
        throw new Error(`备份重复或空标识: ${table}`);
      ids.add(normalized.id as string);
      return normalized;
    });
    (result as RecordValue)[table] = output;
  }
  const data = result as BackupData;
  const devices = new Set(data.devices.map((device) => device.id));
  for (const device of data.devices) {
    assertValidDeviceHost(device.host);
    if (!device.name.trim() || device.connectionType !== 'SSH')
      throw new Error('备份设备名称无效或连接类型不受支持');
  }
  const uniqueRules = new Set<string>();
  for (const rule of data.rules) {
    const unique = JSON.stringify([rule.deviceId, rule.ruleName]);
    if (
      !devices.has(rule.deviceId) ||
      uniqueRules.has(unique) ||
      !rule.ruleName ||
      !['TCP', 'UDP', 'ALL'].includes(rule.protocol)
    )
      throw new Error('备份规则关联、名称或协议无效');
    usgParser.assertWritableNatRule({
      ...rule,
      protocol: rule.protocol as ParsedNatRule['protocol'],
      description: rule.description ?? undefined,
      addSyntax: parseStoredRuleSyntax(rule.addSyntax),
    });
    uniqueRules.add(unique);
  }
  const credentialDevices = new Set<string>();
  for (const credential of data.credentials) {
    if (
      !devices.has(credential.deviceId) ||
      credentialDevices.has(credential.deviceId) ||
      !['Password', 'PrivateKey'].includes(credential.authType) ||
      (credential.authType === 'PrivateKey'
        ? !credential.privateKey?.trim()
        : !credential.secretRef)
    )
      throw new Error('备份凭据关联或认证类型无效');
    credentialDevices.add(credential.deviceId);
  }
  const configKeys = new Set<string>();
  for (const config of data.configs) {
    if (!config.key || configKeys.has(config.key)) throw new Error('备份配置键重复或无效');
    configKeys.add(config.key);
    try {
      JSON.parse(config.value);
    } catch {
      throw new Error(`备份配置JSON无效: ${config.key}`);
    }
  }
  if (data.logs.some((log) => !['INFO', 'SUCCESS', 'WARNING', 'ERROR'].includes(log.level)))
    throw new Error('备份日志级别无效');
  const protection = payload.protection;
  if (
    protection !== undefined &&
    (!record(protection) ||
      typeof protection.keyFingerprint !== 'string' ||
      !/^[a-f\d]{64}$/i.test(protection.keyFingerprint))
  )
    throw new Error('备份密钥指纹无效');
  return {
    data,
    keyFingerprint: record(protection) ? (protection.keyFingerprint as string) : undefined,
  };
}
