import type { IncomingMessage } from "node:http";
import { ImportIssue, importLimits, safeRelativePath } from "./policy.js";
import { permittedHttps, readJson, record, requestPublic } from "./public-http.js";
import type { ImportRequest } from "./public-http.js";
import type { PublicDisk, RemoteEntry } from "./yandex.js";

const linkHost = "drive.google.com";
const linkHosts = new Set([linkHost]);
const apiHost = "www.googleapis.com";
const apiHosts = new Set([apiHost]);
const folderMime = "application/vnd.google-apps.folder";
const fileFields = "id,name,mimeType,size,sha256Checksum,resourceKey,trashed,capabilities(canDownload)";
const identifier = /^[A-Za-z0-9_-]{1,256}$/;
const pageSize = 100;

type Resource = { id: string; resourceKey?: string };
type Link = Resource & { folder?: boolean };

export function googleDriveKey(value = process.env.FACADE_GOOGLE_DRIVE_API_KEY): string | undefined {
  const key = value?.trim();
  return key && /^[A-Za-z0-9_-]{20,128}$/.test(key) ? key : undefined;
}

function parseLink(url: URL): Link {
  if (!permittedHttps(url, linkHosts)) throw new ImportIssue("unsupported_public_url");
  const path = /^\/(file\/d|drive\/(?:u\/\d+\/)?folders)\/([A-Za-z0-9_-]{1,256})(?:\/(view|preview|edit))?\/?$/.exec(url.pathname);
  const queryLink = /^\/(?:open|uc)\/?$/.test(url.pathname);
  const id = path?.[2] ?? (queryLink ? url.searchParams.get("id") : null);
  const allowed = new Set(queryLink ? ["resourcekey", "usp", "id", "export"] : ["resourcekey", "usp"]);
  const resourceKey = url.searchParams.get("resourcekey") ?? undefined;
  if (!id || !identifier.test(id) || (resourceKey !== undefined && !identifier.test(resourceKey)) ||
    Array.from(url.searchParams.keys()).some(name => !allowed.has(name) || url.searchParams.getAll(name).length !== 1)) {
    throw new ImportIssue("unsupported_public_url");
  }
  return { id, resourceKey, folder: path ? path[1] !== "file/d" : undefined };
}

export function googleDriveShare(url: URL): string {
  const link = parseLink(url);
  const path = link.folder === undefined ? "/open" : link.folder ? `/drive/folders/${link.id}` : `/file/d/${link.id}/view`;
  const clean = new URL(`https://${linkHost}${path}`);
  if (link.folder === undefined) clean.searchParams.set("id", link.id);
  if (link.resourceKey) clean.searchParams.set("resourcekey", link.resourceKey);
  return clean.href;
}

function resourceFor(value: Record<string, unknown>): Resource {
  if (typeof value.id !== "string" || !identifier.test(value.id)) throw new ImportIssue("remote_metadata_invalid");
  const key = value.resourceKey;
  if (key !== undefined && (typeof key !== "string" || !identifier.test(key))) {
    throw new ImportIssue("remote_metadata_invalid");
  }
  return { id: value.id, resourceKey: key };
}

async function publicResponse(response: IncomingMessage): Promise<IncomingMessage> {
  const status = response.statusCode ?? 0;
  if (status === 200) {
    if ([undefined, "identity"].includes(response.headers["content-encoding"])) return response;
    response.destroy();
    throw new ImportIssue("remote_metadata_invalid");
  }
  if (status >= 300 && status < 400) {
    response.destroy();
    throw new ImportIssue("remote_destination_rejected");
  }
  const body = await readJson(response);
  const payload = body && typeof body === "object" && "error" in body ? body.error : undefined;
  const errors = payload && typeof payload === "object" && "errors" in payload ? payload.errors : undefined;
  const first = Array.isArray(errors) ? errors[0] : undefined;
  const reason = first && typeof first === "object" && "reason" in first ? first.reason : undefined;
  if (status === 429 || status >= 500 || reason === "rateLimitExceeded" || reason === "userRateLimitExceeded") {
    throw new ImportIssue("remote_unavailable", true);
  }
  if (reason === "keyInvalid" || reason === "accessNotConfigured") throw new ImportIssue("google_drive_key_unavailable");
  throw new ImportIssue("remote_inaccessible");
}

export class GoogleDrive implements PublicDisk {
  constructor(private readonly key = googleDriveKey(), private readonly send: ImportRequest = requestPublic) {}

  private async open(path: string, query: Record<string, string>, resources: readonly Resource[], signal: AbortSignal) {
    if (!this.key) throw new ImportIssue("google_drive_key_unavailable");
    const url = new URL(`https://${apiHost}/drive/v3/files${path}`);
    for (const [name, value] of Object.entries(query)) url.searchParams.set(name, value);
    const headers: Record<string, string> = { "X-Goog-Api-Key": this.key };
    const resourceKeys = new Map(resources.filter(r => r.resourceKey).map(r => [r.id, r.resourceKey]));
    if (resourceKeys.size) {
      headers["X-Goog-Drive-Resource-Keys"] = [...resourceKeys].map(([id, key]) => `${id}/${key}`).join(",");
    }
    return publicResponse(await this.send(url, apiHosts, signal, headers));
  }

  async manifest(share: string, signal: AbortSignal): Promise<RemoteEntry[]> {
    const root = parseLink(new URL(share));
    const initial = record(await readJson(await this.open("/" + root.id, {
      fields: fileFields, supportsAllDrives: "true",
    }, [root], signal)));
    const initialResource = resourceFor(initial);
    if (initialResource.id !== root.id || initial.trashed === true ||
      (root.folder !== undefined && root.folder !== (initial.mimeType === folderMime))) {
      throw new ImportIssue("remote_inaccessible");
    }

    const entries: RemoteEntry[] = [];
    const references: Resource[] = [];
    const seen = new Set<string>();
    let bytes = 0;
    const add = (metadata: Record<string, unknown>, resource: Resource, parent: number | null) => {
      if (entries.length >= importLimits.sourceEntries) throw new ImportIssue("source_entry_limit");
      if (seen.has(resource.id) || metadata.trashed === true) throw new ImportIssue("remote_inventory_changed");
      if (typeof metadata.name !== "string" || /[\\/]/.test(metadata.name)) throw new ImportIssue("invalid_source_path");
      if (typeof metadata.mimeType !== "string" || metadata.mimeType.length > 255) {
        throw new ImportIssue("remote_metadata_invalid");
      }
      const mime = metadata.mimeType;
      const folder = mime === folderMime;
      const capabilities = metadata.capabilities;
      const canDownload = capabilities && typeof capabilities === "object" && "canDownload" in capabilities
        ? capabilities.canDownload : undefined;
      const restriction = folder ? undefined : mime.startsWith("application/vnd.google-apps.")
        ? "google_drive_unsupported_file" : canDownload === false ? "remote_inaccessible" : undefined;
      const size = folder || restriction ? 0 : Number(metadata.size);
      if (!Number.isSafeInteger(size) || size < 0 || (!folder && !restriction && (typeof metadata.size !== "string" || !/^\d+$/.test(metadata.size)))) {
        throw new ImportIssue("remote_metadata_invalid");
      }
      bytes += size;
      if (bytes > importLimits.sourceBytes) throw new ImportIssue("source_byte_limit");
      const name = safeRelativePath(metadata.name);
      const path = parent === null ? name : safeRelativePath(`${entries[parent].path}/${name}`);
      const sha256 = metadata.sha256Checksum;
      entries.push({
        path, remotePath: resource.resourceKey ? `${resource.id}/${resource.resourceKey}` : resource.id,
        parent, size, kind: folder ? "directory" : "file", mediaType: folder ? null : mime,
        sha256: typeof sha256 === "string" && /^[a-f0-9]{64}$/i.test(sha256) ? sha256.toLowerCase() : null,
        restriction,
      });
      references.push(resource);
      seen.add(resource.id);
    };

    const source = { ...root, resourceKey: root.resourceKey ?? initialResource.resourceKey };
    add(initial, source, null);
    for (let parent = 0; parent < entries.length; parent++) {
      const folder = entries[parent];
      if (folder.kind !== "directory") continue;
      if (folder.path.split("/").length > importLimits.folderDepth) {
        folder.restriction = "source_folder_depth_limit";
        continue;
      }
      const resource = references[parent];
      try {
        const tokens = new Set<string>();
        let token: string | undefined;
        do {
          const page = record(await readJson(await this.open("", {
            q: `'${resource.id}' in parents and trashed = false`,
            fields: `files(${fileFields}),nextPageToken,incompleteSearch`,
            pageSize: String(pageSize), supportsAllDrives: "true", includeItemsFromAllDrives: "true",
            ...(token ? { pageToken: token } : {}),
          }, [source, resource], signal)));
          if (!Array.isArray(page.files) || page.files.length > pageSize || page.incompleteSearch === true) {
            throw new ImportIssue("remote_inventory_changed");
          }
          for (const value of page.files) {
            const child = record(value);
            add(child, resourceFor(child), parent);
          }
          const next = page.nextPageToken;
          if (next !== undefined && (typeof next !== "string" || !next || next.length > 2048 ||
            tokens.has(next) || tokens.size >= importLimits.sourceEntries)) {
            throw new ImportIssue("remote_inventory_changed");
          }
          token = next;
          if (token) tokens.add(token);
        } while (token);
      } catch (error) {
        if (parent === 0 || !(error instanceof ImportIssue) || error.code !== "remote_inaccessible") throw error;
        folder.restriction = error.code;
      }
    }
    return entries;
  }

  async download(share: string, entry: RemoteEntry, signal: AbortSignal): Promise<IncomingMessage> {
    const root = parseLink(new URL(share));
    const [id, resourceKey, ...rest] = entry.remotePath.split("/");
    if (!identifier.test(id) || (resourceKey !== undefined && !identifier.test(resourceKey)) || rest.length) {
      throw new ImportIssue("remote_metadata_invalid");
    }
    return this.open("/" + id, { alt: "media", supportsAllDrives: "true" }, [root, { id, resourceKey }], signal);
  }
}
