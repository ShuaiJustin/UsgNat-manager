export const assertSupportedConnectionType = (
  connectionType?: string | null,
  deviceName?: string
) => {
  if (connectionType && connectionType !== 'SSH') {
    throw new Error(
      `Device${deviceName ? ` ${deviceName}` : ''} uses unsupported connection type ${connectionType}. Only SSH is supported.`
    );
  }
};

export const assertSupportedAuthType = (authType?: string | null) => {
  if (authType && authType !== 'Password' && authType !== 'PrivateKey') {
    throw new Error('Only Password and PrivateKey auth are supported in the current version.');
  }
};

export const assertSupportedDeviceAccess = (
  device: { name?: string; connectionType?: string | null },
  credential: { authType?: string | null }
) => {
  assertSupportedConnectionType(device.connectionType, device.name);
  assertSupportedAuthType(credential.authType);
};

export type IpcSuccessResult = {
  success: true;
  message?: string;
};

export type IpcFailureResult = {
  success: false;
  error: string;
  message?: string;
  details?: string;
};

export type IpcResult = IpcSuccessResult | IpcFailureResult;

export const getErrorMessage = (error: unknown, fallback = 'Unknown error'): string =>
  error instanceof Error ? error.message : fallback;

// Selection grants belong to the originating window, never to a renderer-supplied path alone.
const selections = new WeakMap<object, string>();
export const rememberSelection = (sender: object, file: string) => selections.set(sender, file);
export const requireSelection = (sender: object, file: string, consume = true) => {
  if (!file || selections.get(sender) !== file) throw new Error('请使用文件选择窗口重新选择文件');
  if (consume) selections.delete(sender);
};
