import { z } from 'zod';
import { NotFoundError, ValidationError } from './errors';

/**
 * Validates `data` against a zod schema.
 * Returns the parsed (typed, trimmed, defaulted) value, or throws a 400 ValidationError.
 */
export function parse<T extends z.ZodType>(schema: T, data: unknown): z.infer<T> {
  const result = schema.safeParse(data);
  if (!result.success) {
    throw new ValidationError(
      result.error.issues.map((issue) => ({
        path: issue.path.join('.'),
        message: issue.message,
      })),
    );
  }
  return result.data;
}

const uuidSchema = z.uuid();

/**
 * Validates an `:id` route param. A malformed id can never match a row,
 * so we answer 404 instead of letting Postgres throw an "invalid uuid" error.
 */
export function parseId(id: unknown, resource: string): string {
  const result = uuidSchema.safeParse(id);
  if (!result.success) throw new NotFoundError(resource);
  return result.data;
}
