import type { CheckStatus, QualityIssue } from './types';

export const failure = (code: string, message: string): QualityIssue => ({
  severity: 'fail',
  code,
  message,
});

export const warning = (code: string, message: string): QualityIssue => ({
  severity: 'warn',
  code,
  message,
});

export const statusFromIssues = (issues: readonly QualityIssue[]): CheckStatus => {
  if (issues.some((issue) => issue.severity === 'fail')) {
    return 'fail';
  }
  if (issues.some((issue) => issue.severity === 'warn')) {
    return 'warn';
  }
  return 'pass';
};
