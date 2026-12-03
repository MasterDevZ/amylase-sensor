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
    message: 'cells must contain cols x rows entries',
  });

const dimension = z.number().int().positive().max(20000);
const coordinate = z.number().int().nonnegative().max(20000);
const UNSAFE = 'contains characters or code that are not allowed';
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
    message: 'sample details are required for sample photos',
    path: ['sample'],
  })
  .refine(
    ({ region, image }) =>
      region === undefined ||
      (region.x + region.width <= image.width && region.y + region.height <= image.height),
    { message: 'the selected area must be inside the image', path: ['region'] },
  );

export const loginSchema = z.object({
  username: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .refine((value) => !isUnsafeText(value), UNSAFE),
  password: z.string().min(1).max(256),
  timeZone: z.string().max(64).optional(),
});
