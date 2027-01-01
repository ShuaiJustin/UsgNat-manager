import React, { useCallback, useEffect, useState } from 'react';
import { Alert, App, Button, Form, Space, Tabs, Typography } from 'antd';
import { useTranslation } from 'react-i18next';

import type { Device, NatRule } from '@/types';
import {
  hasSelectedAutomationDevices,
  normalizeAutomationCheckSources,
} from '@/utils/automationConfig';
import { ensureIpcSuccess } from '@/utils/ipcResult';
import { DEFAULT_AUTOMATION_FORM_VALUES } from './automationDefaults';
import {
  buildAutomationFormSnapshot,
  buildAutomationToggleValues,
  buildStoredAutomationSettings,
  createAutomationFormSnapshot,
  type AutomationFormSnapshot,
  type AutomationFormValues,
  type StoredAutomationConfig,
  type StoredEmailConfig,
} from './automationFormState';
import {
  buildAutomationEmailConfig,
  buildAutomationTestEmailConfig,
} from './automationNotification';
import {
  getAutomationFieldTab,
  getDevicesWithoutManagedRules,
  normalizeManagedRuleScope,
} from './automationSelection';
import { formatScheduledTime } from './automationTime';
import AutomationMonitorSection from './components/AutomationMonitorSection';
import AutomationNotifySection from './components/AutomationNotifySection';
import AutomationStatusBanner from './components/AutomationStatusBanner';
import AutomationUpdateSection from './components/AutomationUpdateSection';

const getErrorMessage = (error: unknown, fallback: string): string =>
  error instanceof Error ? error.message : fallback;

const Automation: React.FC = () => {
  const { t } = useTranslation();
  const { message } = App.useApp();
  const [form] = Form.useForm<AutomationFormValues>();
  const [emailNotifyEnabled, setEmailNotifyEnabled] = useState(false);
  const [devices, setDevices] = useState<Device[]>([]);
  const [managedRules, setManagedRules] = useState<NatRule[]>([]);
  const [loading, setLoading] = useState(false);
  const [hasUnsavedChanges, setHasUnsavedChanges] = useState(false);
  // Saving over a configuration that failed to load would replace it with defaults.
  const [loadError, setLoadError] = useState<string | null>(null);
  const [deviceLoadError, setDeviceLoadError] = useState<string | null>(null);
  const [statusRefreshKey, setStatusRefreshKey] = useState(0);
  const [activeTab, setActiveTab] = useState('update');
  const [initialLoading, setInitialLoading] = useState(true);
  const [deviceLoadRetrying, setDeviceLoadRetrying] = useState(false);
  // Set when saved devices/rules were dropped because they are now disabled.
  const [prunedNotice, setPrunedNotice] = useState<string | null>(null);
  const [formValues, setFormValues] = useState<AutomationFormValues>({
    ...DEFAULT_AUTOMATION_FORM_VALUES,
  });
  const [resetSnapshot, setResetSnapshot] = useState<AutomationFormSnapshot>(() =>
    buildAutomationFormSnapshot({})
  );

  const loadDevicesAndRules = useCallback(async () => {
    const api = window.electronAPI;
    let enabledDevices: Device[] = [];
    let enabledRules: NatRule[] = [];
    let scopeComplete = false;
    setDeviceLoadError(null);

    try {
      if (api?.device?.getAll) {
        enabledDevices = (await api.device.getAll()).filter((device) => device.enabled);
        // One unreachable device must not hide the rules of the others.
        const rulesByDevice = await Promise.allSettled(
          enabledDevices.map((device) => api.rule.getAll(device.id))
        );
        enabledRules = rulesByDevice
          .flatMap((result) => (result.status === 'fulfilled' ? result.value : []))
          .filter((rule) => rule.enabled);
        scopeComplete = rulesByDevice.every((result) => result.status === 'fulfilled');
        const rejectedRules = rulesByDevice.flatMap((result, index) =>
          result.status === 'rejected'
            ? `${enabledDevices[index]?.name || enabledDevices[index]?.id || '未知设备'}：${getErrorMessage(result.reason, '读取规则失败')}`
            : []
        );
        if (rejectedRules.length)
          setDeviceLoadError(`部分设备规则读取失败：${rejectedRules.join('；')}`);
        setDevices(enabledDevices);
        setManagedRules(enabledRules);
      }
    } catch (error) {
      setDeviceLoadError(getErrorMessage(error, '读取设备和规则失败'));
    }

    return { enabledDevices, enabledRules, scopeComplete };
  }, []);

  useEffect(() => {
    const loadData = async () => {
      const api = window.electronAPI;
      // Only a complete device and rule read may prune the saved selection.
      const { enabledDevices, enabledRules, scopeComplete } = await loadDevicesAndRules();

      try {
        if (!api?.config?.get) throw new Error('config API 未就绪');

        const [automationConfig, emailConfig] = await Promise.all([
          api.config.get<StoredAutomationConfig>('automation'),
          api.config.get<StoredEmailConfig>('email'),
        ]);

        const snapshot = buildAutomationFormSnapshot({
          automationConfig,
          emailConfig,
        });
        const savedDevices = snapshot.formValues.selectedDevices ?? [];
        const savedRules = snapshot.formValues.managedRuleIds ?? [];
        const savedScope =
          snapshot.formValues.managedRuleScope ?? (savedRules.length ? 'selected' : 'all');
        // Disabled devices and rules are not shown and could never be unselected, and the
        // service refuses a batch that names them, so they are dropped and the user asked to save.
        let keptDevices = scopeComplete
          ? savedDevices.filter((id) => enabledDevices.some((device) => device.id === id))
          : savedDevices;
        const keptRules = scopeComplete
          ? savedScope === 'selected'
            ? savedRules.filter((id) =>
                enabledRules.some((rule) => keptDevices.includes(rule.deviceId) && rule.id === id)
              )
            : []
          : savedRules;
        const normalizedRuleSelection = scopeComplete
          ? normalizeManagedRuleScope({
              selectedDevices: keptDevices,
              managedRuleIds: keptRules,
              managedRuleScope: savedScope,
              enabledRules,
            })
          : {
              selectedDevices: keptDevices,
              managedRuleIds: keptRules,
              managedRuleScope: savedScope,
            };
        const droppedDevices = Math.max(0, savedDevices.length - keptDevices.length);
        const droppedRules = Math.max(0, savedRules.length - keptRules.length);
        const sameScope = (left: string[], right: string[]) =>
          JSON.stringify([...left].sort()) === JSON.stringify([...right].sort());
        const scopeChanged =
          !sameScope(savedDevices, normalizedRuleSelection.selectedDevices) ||
          !sameScope(savedRules, normalizedRuleSelection.managedRuleIds) ||
          snapshot.formValues.managedRuleScope !== normalizedRuleSelection.managedRuleScope;
        const normalizedSnapshot: AutomationFormSnapshot = {
          ...snapshot,
          formValues: {
            ...snapshot.formValues,
            selectedDevices: normalizedRuleSelection.selectedDevices,
            managedRuleIds: normalizedRuleSelection.managedRuleIds,
            managedRuleScope: normalizedRuleSelection.managedRuleScope,
          },
        };

        form.resetFields();
        form.setFieldsValue(normalizedSnapshot.formValues);
        setResetSnapshot(normalizedSnapshot);
        setEmailNotifyEnabled(snapshot.emailNotifyEnabled);
        setFormValues(form.getFieldsValue(true) as AutomationFormValues);
        const pruned = droppedDevices > 0 || droppedRules > 0;
        setHasUnsavedChanges(pruned || scopeChanged);
        const notices = [];
        if (pruned)
          notices.push(
            `已移除 ${droppedDevices} 台已禁用的设备、${droppedRules} 条已禁用或已删除的规则`
          );
        if (
          scopeChanged &&
          snapshot.formValues.autoUpdateEnabled &&
          normalizedRuleSelection.managedRuleScope === 'all'
        )
          notices.push('自动更新规则范围已切换为所选设备的全部启用规则');
        setPrunedNotice(notices.length ? `${notices.join('；')}，保存后生效。` : null);
        setLoadError(null);
      } catch (error) {
        setLoadError(getErrorMessage(error, '读取配置失败'));
      } finally {
        setInitialLoading(false);
      }
    };

    void loadData();
  }, [form, loadDevicesAndRules]);

  const handleRetryDeviceLoad = async () => {
    setDeviceLoadRetrying(true);
    try {
      await loadDevicesAndRules();
    } finally {
      setDeviceLoadRetrying(false);
    }
  };

  const handleSelectionChange = (
    selectedDevices: string[],
    managedRuleIds: string[],
    managedRuleScope: 'all' | 'selected' = 'all'
  ) => {
    form.setFieldsValue({ selectedDevices, managedRuleIds, managedRuleScope });
    setFormValues(form.getFieldsValue(true) as AutomationFormValues);
    setHasUnsavedChanges(true);
  };

  const handleAutoUpdateEnabledChange = (enabled: boolean) => {
    const current = form.getFieldsValue(true) as AutomationFormValues;
    const nextValues = buildAutomationToggleValues(current, enabled);
    form.setFieldsValue(nextValues);
    setFormValues({ ...form.getFieldsValue(true), ...nextValues } as AutomationFormValues);
    setHasUnsavedChanges(true);
  };

  const handleReset = () => {
    form.resetFields();
    form.setFieldsValue(resetSnapshot.formValues);
    setFormValues(resetSnapshot.formValues);
    setEmailNotifyEnabled(resetSnapshot.emailNotifyEnabled);
    setHasUnsavedChanges(false);
  };

  const handleSave = async () => {
    try {
      setLoading(true);
      await form.validateFields();
      // validateFields() only returns mounted fields; the store holds every tab's values.
      const values = form.getFieldsValue(true) as AutomationFormValues;
      const api = window.electronAPI;

      if (!api?.config?.save) {
        throw new Error('config API 未就绪');
      }

      const scheduledTime = formatScheduledTime(values.scheduledTime);
      const ipMonitorEnabled = values.ipMonitorEnabled !== false;
      const normalizedCheckSources = normalizeAutomationCheckSources(values.checkSources);

      if (values.autoUpdateEnabled) {
        const selection = {
          selectedDevices: values.selectedDevices ?? [],
          managedRuleIds: values.managedRuleIds ?? [],
          managedRuleScope: values.managedRuleScope ?? 'all',
        };
        if (!selection.selectedDevices.length)
          throw new Error('请在“自动更新策略”中勾选至少一台设备。');
        const empty = getDevicesWithoutManagedRules(selection, managedRules);
        if (empty.length)
          throw new Error(
            `设备 ${empty
              .map((id) => devices.find((device) => device.id === id)?.name || id)
              .join('、')} 没有可自动更新的启用规则，请先在规则管理中读取设备规则或取消该设备。`
          );
      }

      if (
        ipMonitorEnabled &&
        !hasSelectedAutomationDevices(!!values.autoUpdateEnabled, values.selectedDevices)
      ) {
        message.warning(t('automation.selectDevices'));
        return;
      }

      const automationConfig: StoredAutomationConfig = {
        ...buildStoredAutomationSettings(values),
        scheduledTime,
        checkSources: normalizedCheckSources,
        emailNotifyEnabled,
        wechatNotifyEnabled: false,
      };

      const emailConfig = buildAutomationEmailConfig(values, emailNotifyEnabled);
      if (api?.email?.configure) {
        ensureIpcSuccess(await api.email.configure(emailConfig), '保存邮件配置失败');
      } else {
        ensureIpcSuccess(await api.config.save('email', emailConfig), '保存邮件配置失败');
      }

      ensureIpcSuccess(await api.config.save('automation', automationConfig), '保存自动化配置失败');
      message.success('已保存');
      setPrunedNotice(null);
      setStatusRefreshKey((key) => key + 1);

      const nextSnapshot = createAutomationFormSnapshot(
        form.getFieldsValue(true) as AutomationFormValues,
        {
          emailNotifyEnabled,
          wechatNotifyEnabled: false,
          wechatType: 'work',
        }
      );

      setResetSnapshot(nextSnapshot);
      setFormValues(nextSnapshot.formValues);
      setHasUnsavedChanges(false);
    } catch (error) {
      const firstField = (error as { errorFields?: { name: (string | number)[] }[] })
        .errorFields?.[0]?.name?.[0];
      if (firstField !== undefined) {
        // The invalid field may sit on a tab the user is not looking at.
        setActiveTab(getAutomationFieldTab(String(firstField)));
        message.error('请检查标红的必填项');
        return;
      }
      message.error(`${t('common.error')}: ${getErrorMessage(error, t('common.error'))}`);
    } finally {
      setLoading(false);
    }
  };

  const handleSendTestEmail = async () => {
    try {
      if (!emailNotifyEnabled) {
        message.warning(t('common.warning'));
        return;
      }

      try {
        // Point at the missing or malformed field instead of a bare "error".
        await form.validateFields([
          'smtpServer',
          'smtpPort',
          'smtpUsername',
          'smtpPassword',
          'senderEmail',
          'recipientEmails',
        ]);
      } catch {
        message.error('请先补全标红的邮件配置项');
        return;
      }
      const values = form.getFieldsValue(true) as AutomationFormValues;
      const testConfig = buildAutomationTestEmailConfig(values);
      if (!testConfig) {
        message.error('邮件配置不完整，请检查服务器、账号、密码、发件人和收件人');
        return;
      }

      const api = window.electronAPI;
      if (!api?.email?.sendTestWithConfig) {
        message.error(t('common.error'));
        return;
      }

      message.loading({
        content: t('common.loading'),
        key: 'testEmail',
        duration: 0,
      });

      const result = await api.email.sendTestWithConfig(testConfig);
      if (result.success) {
        message.success({
          content: `${t('common.success')}! ${testConfig.to.join(', ')}`,
          key: 'testEmail',
          duration: 5,
        });
        return;
      }

      message.error({
        content: (
          <div>
            <div>{t('common.error')}</div>
            <div style={{ fontSize: 12, marginTop: 4 }}>{result.error || t('common.error')}</div>
          </div>
        ),
        key: 'testEmail',
        duration: 8,
      });
    } catch (error) {
      message.error({
        content: `${t('common.error')}: ${getErrorMessage(error, t('common.error'))}`,
        key: 'testEmail',
        duration: 6,
      });
    }
  };

  // Auto-update is what users come here for, so it leads; detection tuning comes second.
  const tabItems = [
    {
      key: 'update',
      forceRender: true,
      label: t('automation.autoUpdate'),
      children: (
        <AutomationUpdateSection
          devices={devices}
          rules={managedRules}
          deviceLoadError={deviceLoadError}
          deviceLoadRetrying={deviceLoadRetrying}
          autoUpdateEnabled={formValues.autoUpdateEnabled === true}
          selectedDeviceIds={formValues.selectedDevices || []}
          managedRuleScope={formValues.managedRuleScope || 'all'}
          managedRuleIds={formValues.managedRuleIds || []}
          onSelectionChange={handleSelectionChange}
          onAutoUpdateEnabledChange={handleAutoUpdateEnabledChange}
          onRetryDeviceLoad={() => void handleRetryDeviceLoad()}
          t={t}
        />
      ),
    },
    {
      key: 'monitor',
      forceRender: true,
      label: t('automation.ipMonitoring'),
      children: <AutomationMonitorSection t={t} />,
    },
    {
      key: 'notify',
      forceRender: true,
      label: t('automation.notificationManagement'),
      children: (
        <AutomationNotifySection
          emailNotifyEnabled={emailNotifyEnabled}
          onEmailNotifyEnabledChange={(enabled) => {
            setEmailNotifyEnabled(enabled);
            setHasUnsavedChanges(true);
          }}
          onSendTestEmail={handleSendTestEmail}
        />
      ),
    },
  ];

  return (
    <div>
      <Form
        form={form}
        layout="vertical"
        disabled={initialLoading}
        onValuesChange={(_changedValues, allValues) => {
          setHasUnsavedChanges(true);
          setFormValues(allValues);
        }}
        initialValues={DEFAULT_AUTOMATION_FORM_VALUES}
      >
        <AutomationStatusBanner refreshKey={statusRefreshKey} />
        {prunedNotice && (
          <Alert
            type="warning"
            showIcon
            closable
            style={{ marginBottom: 16 }}
            message={prunedNotice}
            onClose={() => setPrunedNotice(null)}
          />
        )}
        {loadError && (
          <Alert
            type="error"
            showIcon
            style={{ marginBottom: 16 }}
            message="读取已保存的配置失败，为避免覆盖已有配置，暂时无法保存"
            description={loadError}
          />
        )}

        <Tabs activeKey={activeTab} onChange={setActiveTab} items={tabItems} />

        {/* Always reachable save bar; it only asks for attention when something changed. */}
        <div
          style={{
            position: 'sticky',
            bottom: -24,
            margin: '16px -24px -24px',
            padding: '12px 24px',
            background: '#fff',
            borderTop: '1px solid #f0f0f0',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'flex-end',
            gap: 12,
            zIndex: 10,
          }}
        >
          <Typography.Text type={hasUnsavedChanges ? 'warning' : 'secondary'}>
            {hasUnsavedChanges ? '有未保存的修改' : '所有修改已保存'}
          </Typography.Text>
          <Space>
            <Button onClick={handleReset} disabled={loading || !hasUnsavedChanges}>
              放弃修改
            </Button>
            <Button
              type="primary"
              onClick={() => void handleSave()}
              loading={loading}
              disabled={!hasUnsavedChanges || Boolean(loadError) || initialLoading}
            >
              {t('settings.saveSettings')}
            </Button>
          </Space>
        </div>
      </Form>
    </div>
  );
};

export default Automation;
