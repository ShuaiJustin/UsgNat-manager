export type ManagedSelection = {
  selectedDevices: string[];
  managedRuleIds: string[];
  managedRuleScope?: 'all' | 'selected';
};

type RuleScopeCandidate = {
  selectedDevices: string[];
  managedRuleIds: string[];
  managedRuleScope: 'all' | 'selected';
};

// Older builds stored every currently visible rule as an explicit list even when the user
// intended the default "all enabled rules" scope. Convert that exact case to the dynamic scope
// so newly added rules are included without another manual selection.
export const normalizeManagedRuleScope = ({
  selectedDevices,
  managedRuleIds,
  managedRuleScope,
  enabledRules,
}: RuleScopeCandidate & {
  enabledRules: { id: string; deviceId: string }[];
}): RuleScopeCandidate => {
  if (managedRuleScope !== 'selected') {
    return { selectedDevices, managedRuleIds, managedRuleScope };
  }

  const selectedDeviceIds = new Set(selectedDevices);
  const enabledRuleIds = enabledRules
    .filter((rule) => selectedDeviceIds.has(rule.deviceId))
    .map((rule) => rule.id);
  const selectedRuleIds = new Set(managedRuleIds);
  const coversEveryEnabledRule =
    enabledRuleIds.length > 0 &&
    enabledRuleIds.length === selectedRuleIds.size &&
    enabledRuleIds.every((id) => selectedRuleIds.has(id));

  return coversEveryEnabledRule
    ? { selectedDevices, managedRuleIds: [], managedRuleScope: 'all' }
    : { selectedDevices, managedRuleIds, managedRuleScope };
};

// Checking a device selects all of its enabled rules (the usual intent); unchecking drops them,
// so a saved selection never keeps rules of a device that is no longer managed.
export const toggleManagedDevice = (
  current: ManagedSelection,
  deviceId: string,
  checked: boolean,
  deviceRuleIds: string[]
): [string[], string[]] => {
  const otherRules = current.managedRuleIds.filter((id) => !deviceRuleIds.includes(id));
  if (!checked) return [current.selectedDevices.filter((id) => id !== deviceId), otherRules];
  return [
    current.selectedDevices.includes(deviceId)
      ? current.selectedDevices
      : [...current.selectedDevices, deviceId],
    [...otherRules, ...deviceRuleIds],
  ];
};

export const resolveManagedRuleSelection = ({
  allRuleIds,
  currentDeviceRuleIds,
  nextDeviceRuleIds,
}: {
  allRuleIds: string[];
  currentDeviceRuleIds: string[];
  nextDeviceRuleIds: string[];
}): { managedRuleIds: string[]; managedRuleScope: 'all' | 'selected' } => {
  const currentDeviceIds = new Set(currentDeviceRuleIds);
  const nextIds = [...allRuleIds.filter((id) => !currentDeviceIds.has(id)), ...nextDeviceRuleIds];
  const uniqueNextIds = [...new Set(nextIds)];
  const allSelected =
    uniqueNextIds.length === allRuleIds.length &&
    allRuleIds.every((id) => uniqueNextIds.includes(id));
  return allSelected
    ? { managedRuleIds: [], managedRuleScope: 'all' }
    : { managedRuleIds: uniqueNextIds, managedRuleScope: 'selected' };
};

// Devices that are selected but have no managed rule; saving them would do nothing.
export const getDevicesWithoutManagedRules = (
  selection: ManagedSelection,
  rules: { id: string; deviceId: string }[]
): string[] => {
  const allEnabled =
    selection.managedRuleScope === 'all' ||
    (selection.managedRuleScope === undefined && selection.managedRuleIds.length === 0);
  return selection.selectedDevices.filter(
    (deviceId) =>
      !rules.some(
        (rule) =>
          rule.deviceId === deviceId && (allEnabled || selection.managedRuleIds.includes(rule.id))
      )
  );
};

const MONITOR_FIELDS = ['ipMonitorEnabled', 'checkInterval', 'confirmCount', 'checkSources'];

// Which tab of the automation page holds a form field, used to reveal validation errors.
export const getAutomationFieldTab = (field: string): 'update' | 'monitor' | 'notify' =>
  MONITOR_FIELDS.includes(field)
    ? 'monitor'
    : /^(smtp|sender|recipient|emailNotify|windowsNotify|notifyTypes)/.test(field)
      ? 'notify'
      : 'update';
