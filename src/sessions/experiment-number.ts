/**
 * An 8-digit number derived from a record's UUID, for people to read and quote (the UUID stays the
 * storage key). The same UUID always gives the same number.
 */
export const displayNumber = (uuid: string, digits = 8): string =>
  String(Number.parseInt(uuid.replace(/-/g, '').slice(0, 12), 16) % 10 ** digits).padStart(
    digits,
    '0',
  );

export const experimentNumber = (sessionId: string): string => displayNumber(sessionId);
