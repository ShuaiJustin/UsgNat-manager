type SupportedConnectionType = 'SSH' | 'HTTPS';
type SupportedAuthType = 'Password' | 'PrivateKey';

type StoredCredential = {
  authType?: string;
  username?: string;
  hasPrivateKey?: boolean;
  hasPassword?: boolean;
} | null;

type DeviceFormValues = {
  host?: string;
  port?: number;
  username?: string;
  password?: string;
  privateKeyPath?: string;
  authType?: SupportedAuthType;
  passphrase?: string;
};

export type CredentialPayload = {
  authType: SupportedAuthType;
  username?: string;
  password?: string;
  privateKeyPath?: string;

  passphrase?: string;
};

export const getDeviceAccessValidationError = (
  connectionType: SupportedConnectionType,
  authType: SupportedAuthType
): 'unsupported-connection' | null => {
  void authType;

  if (connectionType !== 'SSH') {
    return 'unsupported-connection';
  }

  return null;
};

export const buildCredentialPayload = (
  values: DeviceFormValues,
  storedCredential: StoredCredential
): CredentialPayload => {
  const selectedAuthType = values.authType || 'Password';

  const username = values.username || storedCredential?.username;
  return selectedAuthType === 'Password'
    ? { authType: selectedAuthType, username, password: values.password || undefined }
    : {
        authType: selectedAuthType,
        username,
        privateKeyPath: values.privateKeyPath || undefined,
        passphrase: values.passphrase,
      };
};

export const getFieldsToValidate = (
  values: DeviceFormValues,
  authType: SupportedAuthType,
  storedCredential: StoredCredential
): string[] => {
  const fieldsToValidate = ['host', 'port', 'username'];

  if (authType === 'Password') {
    fieldsToValidate.push('password');
  }

  if (
    authType === 'PrivateKey' &&
    !values.privateKeyPath &&
    !(storedCredential?.authType === 'PrivateKey' && storedCredential.hasPrivateKey)
  ) {
    fieldsToValidate.push('privateKeyPath');
  }

  return fieldsToValidate;
};
