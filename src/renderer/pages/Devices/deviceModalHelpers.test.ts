import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildCredentialPayload,
  getDeviceAccessValidationError,
  getFieldsToValidate,
} from './deviceModalHelpers.ts';

test('private key passphrase survives save and preserves existing value unless explicitly cleared', () => {
  const stored = {
    authType: 'PrivateKey',
    username: 'admin',
    hasPrivateKey: true,
  };
  assert.equal(
    buildCredentialPayload({ authType: 'PrivateKey', passphrase: 'new-secret' }, stored).passphrase,
    'new-secret'
  );
  assert.equal(buildCredentialPayload({ authType: 'PrivateKey' }, stored).passphrase, undefined);
  assert.equal(
    buildCredentialPayload({ authType: 'PrivateKey', passphrase: '' }, stored).passphrase,
    ''
  );
});

test('rejects unsupported connection types before submission', () => {
  assert.equal(getDeviceAccessValidationError('HTTPS', 'Password'), 'unsupported-connection');
  assert.equal(getDeviceAccessValidationError('SSH', 'Password'), null);
});

test('builds credential payload by preferring form values over stored credential values', () => {
  const payload = buildCredentialPayload(
    {
      authType: 'Password',
      username: 'new-admin',
      password: 'new-secret',
      privateKeyPath: '',
    },
    {
      authType: 'Password',
      username: 'old-admin',
      hasPassword: true,
    }
  );

  assert.deepEqual(payload, {
    authType: 'Password',
    username: 'new-admin',
    password: 'new-secret',
  });
});

test('requires password validation fields when password auth is selected', () => {
  const fields = getFieldsToValidate(
    { host: '1.1.1.1', port: 22, username: 'admin' },
    'Password',
    null
  );

  assert.deepEqual(fields, ['host', 'port', 'username', 'password']);
});

test('requires private key path when no stored private key exists', () => {
  const fields = getFieldsToValidate(
    { host: '1.1.1.1', port: 22, username: 'admin' },
    'PrivateKey',
    null
  );

  assert.deepEqual(fields, ['host', 'port', 'username', 'privateKeyPath']);
});

test('credential drafts only carry fields of the selected method', () => {
  const input = {
    username: 'u',
    password: 'example',
    privateKeyPath: 'chosen',
    passphrase: 'example',
  };
  assert.deepEqual(buildCredentialPayload({ ...input, authType: 'Password' }, null), {
    authType: 'Password',
    username: 'u',
    password: 'example',
  });
  assert.deepEqual(buildCredentialPayload({ ...input, authType: 'PrivateKey' }, null), {
    authType: 'PrivateKey',
    username: 'u',
    privateKeyPath: 'chosen',
    passphrase: 'example',
  });
});
