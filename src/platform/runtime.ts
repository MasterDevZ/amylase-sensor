import { randomUUID } from 'node:crypto';

export interface Clock {
  now(): Date;
}

export const systemClock: Clock = {
  now: () => new Date(),
};

export interface IdGenerator {
  uuid(): string;
}

export const randomIds: IdGenerator = {
  uuid: () => randomUUID(),
};
