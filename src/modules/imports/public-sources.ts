import { GoogleDrive, googleDriveKey, googleDriveShare } from "./google-drive.js";
import { ImportIssue } from "./policy.js";
import { publicShare as yandexShare, YandexDisk } from "./yandex.js";
import type { PublicDisk } from "./yandex.js";

export function publicShare(value: unknown): string {
  if (typeof value !== "string" || value.length > 2048) throw new ImportIssue("invalid_public_url");
  let url: URL;
  try { url = new URL(value); }
  catch { throw new ImportIssue("invalid_public_url"); }
  if (url.hostname === "drive.google.com") {
    const share = googleDriveShare(url);
    if (!googleDriveKey()) throw new ImportIssue("google_drive_key_unavailable");
    return share;
  }
  return yandexShare(value);
}

export function publicDisks(): PublicDisk {
  const yandex = new YandexDisk();
  const google = new GoogleDrive();
  const provider = (share: string) => new URL(share).hostname === "drive.google.com" ? google : yandex;
  return {
    manifest: (share, signal) => provider(share).manifest(share, signal),
    download: (share, entry, signal) => provider(share).download(share, entry, signal),
  };
}
