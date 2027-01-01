import assert from 'node:assert/strict';
import test from 'node:test';

import {
  getAutomationFieldTab,
  getDevicesWithoutManagedRules,
  normalizeManagedRuleScope,
  resolveManagedRuleSelection,
  toggleManagedDevice,
} from './automationSelection.ts';

test('checking a device selects all its rules and unchecking removes only its rules', () => {
  const start = { selectedDevices: ['a'], managedRuleIds: ['a1'] };
  const [devices, rules] = toggleManagedDevice(start, 'b', true, ['b1', 'b2']);
  assert.deepEqual(devices, ['a', 'b']);
  assert.deepEqual(rules, ['a1', 'b1', 'b2']);
  assert.deepEqual(
    toggleManagedDevice({ selectedDevices: devices, managedRuleIds: rules }, 'b', false, [
      'b1',
      'b2',
    ]),
    [['a'], ['a1']]
  );
});

test('all-rule scope keeps every rule selected and only becomes explicit when one is excluded', () => {
  assert.deepEqual(
    resolveManagedRuleSelection({
      allRuleIds: ['a', 'b', 'c'],
      currentDeviceRuleIds: ['a', 'b'],
      nextDeviceRuleIds: ['a'],
    }),
    { managedRuleIds: ['c', 'a'], managedRuleScope: 'selected' }
  );
  assert.deepEqual(
    resolveManagedRuleSelection({
      allRuleIds: ['a', 'b', 'c'],
      currentDeviceRuleIds: ['a', 'b'],
      nextDeviceRuleIds: ['a', 'b'],
    }),
    { managedRuleIds: [], managedRuleScope: 'all' }
  );
});

test('selected devices without any managed rule are reported', () => {
  assert.deepEqual(
    getDevicesWithoutManagedRules({ selectedDevices: ['a', 'b'], managedRuleIds: ['a1'] }, [
      { id: 'a1', deviceId: 'a' },
      { id: 'b1', deviceId: 'b' },
    ]),
    ['b']
  );
  assert.deepEqual(
    getDevicesWithoutManagedRules(
      { selectedDevices: ['a', 'b'], managedRuleIds: [], managedRuleScope: 'all' },
      [{ id: 'a1', deviceId: 'a' }]
    ),
    ['b']
  );
});

test('migrates an explicit list that covers every enabled rule to dynamic all-rule scope', () => {
  assert.deepEqual(
    normalizeManagedRuleScope({
      selectedDevices: ['a'],
      managedRuleIds: ['a1', 'a2'],
      managedRuleScope: 'selected',
      enabledRules: [
        { id: 'a1', deviceId: 'a' },
        { id: 'a2', deviceId: 'a' },
        { id: 'b1', deviceId: 'b' },
      ],
    }),
    { selectedDevices: ['a'], managedRuleIds: [], managedRuleScope: 'all' }
  );
});

test('keeps explicit exclusions so they remain excluded', () => {
  assert.deepEqual(
    normalizeManagedRuleScope({
      selectedDevices: ['a'],
      managedRuleIds: ['a1'],
      managedRuleScope: 'selected',
      enabledRules: [
        { id: 'a1', deviceId: 'a' },
        { id: 'a2', deviceId: 'a' },
      ],
    }),
    { selectedDevices: ['a'], managedRuleIds: ['a1'], managedRuleScope: 'selected' }
  );
});

test('validation errors map to the tab that shows the field', () => {
  assert.equal(getAutomationFieldTab('checkSources'), 'monitor');
  assert.equal(getAutomationFieldTab('smtpServer'), 'notify');
  assert.equal(getAutomationFieldTab('delayMinutes'), 'update');
});
