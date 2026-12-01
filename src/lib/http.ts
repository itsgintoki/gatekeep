import { z } from "zod";
import { createSignedUrl } from "./storage";

export const ARGON2_OPTIONS = {
  type: 2 as const,
  memoryCost: 65536,
  timeCost: 3,
  parallelism: 4,
};

export function httpError(status: number, message: string): Error {
  return Object.assign(new Error(message), { status });
}

export function param(val: string | string[]): string {
  return Array.isArray(val) ? val[0] : val;
}

export const paginationQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

export async function signAttachments<T extends { storagePath: string }>(
  items: T[]
): Promise<Array<Omit<T, "storagePath"> & { url: string }>> {
  return Promise.all(
    items.map(async ({ storagePath, ...rest }) => ({
      ...rest,
      url: await createSignedUrl(storagePath),
    }))
  );
}
