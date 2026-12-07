const MIN_LENGTH = 12;
const MAX_LENGTH = 256;
const PASSPHRASE_LENGTH = 20;

const COMMON_WEAK = new Set([
  'password1234',
  '123456789012',
  'qwertyuiop12',
  'letmeinplease',
  'amylasesensor',
  'correcthorse',
]);

/** Checks password strength: 12+ chars, no obvious weak patterns, and 3+ character classes (or 20+ char passphrase). */
export const validatePassword = (password: string, username?: string): string | undefined => {
  if (password.length < MIN_LENGTH) {
    return `The password must have at least ${String(MIN_LENGTH)} characters.`;
  }
  if (password.length > MAX_LENGTH) {
    return `The password must have at most ${String(MAX_LENGTH)} characters.`;
  }
  const lower = password.toLowerCase();
  if (COMMON_WEAK.has(lower)) {
    return 'Choose a less common password.';
  }
  if (username !== undefined && username.length >= 3 && lower.includes(username.toLowerCase())) {
    return 'The password must not contain the username.';
  }
  const uniqueChars = new Set(password).size;
  if (uniqueChars < 5) {
    return 'The password uses too few distinct characters.';
  }
  if (password.length >= PASSPHRASE_LENGTH) {
    return undefined;
  }
  const classes = [
    /[a-z]/.test(password),
    /[A-Z]/.test(password),
    /[0-9]/.test(password),
    /[^A-Za-z0-9]/.test(password),
  ].filter(Boolean).length;
  if (classes < 3) {
    return 'Use at least 3 of: lowercase, uppercase, numbers, and symbols (or a 20+ character passphrase).';
  }
  return undefined;
};
