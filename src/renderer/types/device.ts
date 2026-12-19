export interface Device {
  id: string;
  name: string;
  host: string;
  port: number;
  connectionType: 'SSH' | 'HTTPS';
  description?: string;
  enabled: boolean;
  online: boolean;
  lastConnected?: Date;
  createdAt: Date;
  updatedAt: Date;
}

export interface Credential {
  deviceId: string;
  authType: 'Password' | 'PrivateKey' | 'Certificate' | 'MultiFactor';
  username?: string;
  hasPassword: boolean;
  hasPrivateKey: boolean;
  hasPassphrase: boolean;
}

export interface ConnectionTestResult {
  success: boolean;
  latency: number;
  message: string;
  hostKey?: {
    fingerprint: string;
    host: string;
    port: number;
    changed: boolean;
    algorithm?: string;
    trustedFingerprint?: string;
  };
}
