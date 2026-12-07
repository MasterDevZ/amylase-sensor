import { z } from 'zod';
import { isUnsafeFileName, isUnsafeText } from '../security/file-scanner';
import { IMAGE_TYPES } from '../storage/object-storage';

const channel = z.number().finite().min(0).max(255);
const fraction = z.number().finite().min(0).max(1);

export const gridSchema = z
  .object({
    cols: z.number().int().min(2).max(24),
    rows: z.number().int().min(2).max(24),
    cells: z
      .array(
        z.tuple([
          channel,
          channel,
          channel,
          z.number().finite().min(0).max(255),
          fraction,
          fraction,
        ]),
      )
      .max(576),
  })
  .refine((grid) => grid.cells.length === grid.cols * grid.rows, {
    message: 'The colour measurement grid looks incomplete. Please try analysing the photo again.',
  });

const dimension = z.number().int().positive().max(20000);
const coordinate = z.number().int().nonnegative().max(20000);
const UNSAFE = 'Some characters or code you entered are not allowed. Please use plain text.';
const safeText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .refine((value) => !isUnsafeText(value), UNSAFE);

export const photoSchema = z
  .object({
    kind: z.enum(['white', 'blank', 'sample']),
    file: z.object({
      name: z
        .string()
        .trim()
        .min(1)
        .max(200)
        .refine((value) => !isUnsafeFileName(value), UNSAFE),
      type: z.enum(IMAGE_TYPES),
      size: z
        .number()
        .int()
        .positive()
        .max(30 * 1024 * 1024),
      previewSize: z
        .number()
        .int()
        .positive()
        .max(5 * 1024 * 1024)
        .optional(),
      source: z.enum(['camera', 'upload']),
    }),
    image: z.object({ width: dimension, height: dimension }),
    region: z
      .object({ x: coordinate, y: coordinate, width: dimension, height: dimension })
      .optional(),
    grid: gridSchema,
    sample: z
      .object({
        label: safeText(60).pipe(z.string().min(1)),
        notes: safeText(500).default(''),
      })
      .optional(),
  })
  .refine((photo) => photo.kind !== 'sample' || photo.sample !== undefined, {
    message: 'Please add sample details before saving this photo.',
    path: ['sample'],
  })
  .refine(
    ({ region, image }) =>
      region === undefined ||
      (region.x + region.width <= image.width && region.y + region.height <= image.height),
    { message: 'Please select an area inside the image.', path: ['region'] },
  );

export const loginSchema = z.object({
  username: z
    .string()
    .trim()
    .min(1, 'Please enter your username.')
    .max(64)
    .refine((value) => !isUnsafeText(value), UNSAFE),
  password: z.string().min(1, 'Please enter your password.').max(256),
  totpCode: z
    .string()
    .trim()
    .regex(/^\d{6}$/, 'Please enter the 6-digit code from your authenticator app.')
    .optional(),
  timeZone: z.string().max(64).optional(),
});

const b64url = z
  .string()
  .min(1)
  .max(8192)
  .regex(/^[A-Za-z0-9_-]+$/);

export const passkeyOptionsSchema = z.object({
  username: z
    .string()
    .trim()
    .max(64)
    .refine((value) => value === '' || !isUnsafeText(value), UNSAFE)
    .optional(),
});

export const passkeyLoginVerifySchema = z.object({
  challengeToken: z.string().min(10).max(4096),
  credentialId: b64url,
  clientDataJSON: b64url,
  authenticatorData: b64url,
  signature: b64url,
  timeZone: z.string().max(64).optional(),
});

export const passkeyRegisterOptionsSchema = z.object({});

export const passkeyRegisterVerifySchema = z.object({
  challengeToken: z.string().min(10).max(4096),
  clientDataJSON: b64url,
  attestationObject: b64url.optional(),
  authenticatorData: b64url.optional(),
  label: safeText(60).optional(),
});
