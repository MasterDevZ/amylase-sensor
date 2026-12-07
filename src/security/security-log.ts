export type SecurityEventName =
  | 'login-failed'
  | 'login-succeeded'
  | 'account-locked'
  | 'mfa-required'
  | 'signed-out'
  | 'device-blocked'
  | 'device-blacklisted'
  | 'ip-review-required'
  | 'blocked-request'
  | 'unsafe-upload';

/** Structured security events for CloudWatch (search for "securityEvent"). Never pass passwords or secrets. */
export interface SecurityLog {
  readonly event: (name: SecurityEventName, details: Readonly<Record<string, unknown>>) => void;
}

export const consoleSecurityLog: SecurityLog = {
  event: (name, details) => {
    console.warn(JSON.stringify({ securityEvent: name, ...details }));
  },
};
