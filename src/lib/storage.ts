import { randomUUID } from "node:crypto";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { httpError } from "./http";

const SIGNED_URL_TTL_SECONDS = 15 * 60;
let cachedClient: SupabaseClient | undefined;
let cachedCredentials = "";

function config() {
  return {
    url: process.env.SUPABASE_URL?.trim() ?? "",
    key: process.env.SUPABASE_SERVICE_KEY?.trim() ?? "",
    bucket: process.env.SUPABASE_STORAGE_BUCKET?.trim() || "gatekeep",
  };
}

function storageClient(): SupabaseClient {
  const { url, key } = config();
  if (!url || !key) throw httpError(503, "Uploads are unavailable until Supabase Storage is configured.");
  const credentials = `${url}\n${key}`;
  if (!cachedClient || cachedCredentials !== credentials) {
    cachedClient = createClient(url, key, { auth: { autoRefreshToken: false, persistSession: false } });
    cachedCredentials = credentials;
  }
  return cachedClient;
}

export function storageOrigin(): string | undefined {
  const { url } = config();
  if (!url) return undefined;
  try {
    return new URL(url).origin;
  } catch {
    return undefined;
  }
}

export function storageConfigured(): boolean {
  return Boolean(config().key && storageOrigin());
}

export function createStoragePath(userId: string, noteId: string): string {
  return `${userId}/${noteId}/${randomUUID()}`;
}

export async function uploadBuffer(path: string, buffer: Buffer, contentType: string): Promise<void> {
  const { error } = await storageClient().storage.from(config().bucket).upload(path, buffer, { contentType, upsert: false });
  if (error) throw httpError(502, `Supabase Storage: ${error.message}`);
}

export async function createSignedUrl(path: string): Promise<string> {
  const { data, error } = await storageClient().storage.from(config().bucket).createSignedUrl(path, SIGNED_URL_TTL_SECONDS);
  if (error) throw httpError(502, `Supabase Storage: ${error.message}`);
  return data.signedUrl;
}

export async function deleteAssets(paths: string[]): Promise<void> {
  if (paths.length === 0) return;
  const { error } = await storageClient().storage.from(config().bucket).remove(paths);
  if (error) throw httpError(502, `Supabase Storage: ${error.message}`);
}

export async function deleteAsset(path: string): Promise<void> {
  return deleteAssets([path]);
}
