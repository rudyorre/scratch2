import type {
  ApiErrorBody,
  AssetUploadResponse,
  AuthStatus,
  DailyNoteResponse,
  DeleteResponse,
  FilesResponse,
  FolderResponse,
  GitPullResponse,
  GitStatusResponse,
  GitSyncResponse,
  NoteResponse,
  RenameResponse,
  ResolveResponse,
  SaveDailyNoteConfigResponse,
  SaveNoteResponse,
  SearchResponse,
  TagsResponse,
  TreeResponse,
  VaultConfig,
} from "./types";

export class ApiError extends Error {
  status: number;
  code?: string;
  retryAfterSec?: number;
  currentEtag?: string;
  currentMtime?: string;

  constructor(status: number, body: ApiErrorBody) {
    super(body.error || `HTTP ${status}`);
    this.name = "ApiError";
    this.status = status;
    this.code = body.code;
    this.retryAfterSec = body.retryAfterSec;
    this.currentEtag = body.currentEtag;
    this.currentMtime = body.currentMtime;
  }
}

let onUnauthorized: (() => void) | null = null;

export function setUnauthorizedHandler(handler: () => void): void {
  onUnauthorized = handler;
}

async function request<T>(
  url: string,
  init: RequestInit = {},
  options: { ignoreUnauthorized?: boolean } = {},
): Promise<T> {
  const res = await fetch(url, {
    credentials: "same-origin",
    ...init,
  });

  if (!res.ok) {
    let body: ApiErrorBody = { error: res.statusText || `HTTP ${res.status}` };
    try {
      const parsed = (await res.json()) as Partial<ApiErrorBody>;
      if (parsed && typeof parsed.error === "string") {
        body = parsed as ApiErrorBody;
      }
    } catch {
      // non-JSON error body
    }
    if (res.status === 401 && !options.ignoreUnauthorized && onUnauthorized) {
      onUnauthorized();
    }
    throw new ApiError(res.status, body);
  }

  return (await res.json()) as T;
}

function jsonInit(method: string, payload?: unknown): RequestInit {
  return {
    method,
    headers: { "Content-Type": "application/json" },
    body: payload !== undefined ? JSON.stringify(payload) : undefined,
  };
}

export function assetUrl(relPath: string): string {
  return `/api/asset?path=${encodeURIComponent(relPath)}`;
}

/**
 * Formats `?note=<path>` keeping `/` unencoded (RFC 3986 allows `/` in query strings)
 * while percent-encoding spaces and reserved characters per path segment.
 */
export function noteQueryUrl(relPath: string): string {
  return `?note=${relPath.split("/").map(encodeURIComponent).join("/")}`;
}

export const api = {
  getAuthStatus(): Promise<AuthStatus> {
    return request<AuthStatus>("/api/auth/status", {}, { ignoreUnauthorized: true });
  },

  loginPin(pin: string): Promise<{ ok: boolean }> {
    return request<{ ok: boolean }>(
      "/api/auth/pin",
      jsonInit("POST", { pin }),
      { ignoreUnauthorized: true },
    );
  },

  logout(): Promise<{ ok: boolean }> {
    return request<{ ok: boolean }>("/api/auth/logout", jsonInit("POST"), {
      ignoreUnauthorized: true,
    });
  },

  getConfig(): Promise<VaultConfig> {
    return request<VaultConfig>("/api/config");
  },

  getTree(): Promise<TreeResponse> {
    return request<TreeResponse>("/api/tree");
  },

  getNote(path: string): Promise<NoteResponse> {
    return request<NoteResponse>(`/api/note?path=${encodeURIComponent(path)}`);
  },

  saveNote(
    path: string,
    content: string,
    opts?: { etag?: string; force?: boolean },
  ): Promise<SaveNoteResponse> {
    const payload: { content: string; etag?: string; force?: boolean } = { content };
    if (opts?.etag) payload.etag = opts.etag;
    if (opts?.force) payload.force = true;
    return request<SaveNoteResponse>(
      `/api/note?path=${encodeURIComponent(path)}`,
      jsonInit("PUT", payload),
    );
  },

  renameNote(from: string, to: string, updateLinks = true): Promise<RenameResponse> {
    return request<RenameResponse>(
      "/api/note/rename",
      jsonInit("POST", { from, to, updateLinks }),
    );
  },

  deleteNote(path: string): Promise<DeleteResponse> {
    return request<DeleteResponse>(`/api/note?path=${encodeURIComponent(path)}`, {
      method: "DELETE",
    });
  },

  createFolder(path: string): Promise<FolderResponse> {
    return request<FolderResponse>("/api/folder", jsonInit("POST", { path }));
  },

  openDailyNote(opts: {
    vault?: string;
    from?: string;
    date?: string;
    time?: string;
  } = {}): Promise<DailyNoteResponse> {
    return request<DailyNoteResponse>("/api/daily-note", jsonInit("POST", opts));
  },

  saveDailyNoteConfig(opts: {
    vault: string;
    folder: string;
    format: string;
    template: string;
  }): Promise<SaveDailyNoteConfigResponse> {
    return request<SaveDailyNoteConfigResponse>(
      "/api/daily-note/config",
      jsonInit("PUT", opts),
    );
  },

  uploadAsset(
    path: string,
    data: Blob,
    overwrite = false,
  ): Promise<AssetUploadResponse> {
    const params = new URLSearchParams({ path });
    if (overwrite) params.set("overwrite", "1");
    return request<AssetUploadResponse>(`/api/asset?${params.toString()}`, {
      method: "POST",
      headers: {
        "Content-Type": data.type || "application/octet-stream",
      },
      body: data,
    });
  },

  listFiles(query = ""): Promise<FilesResponse> {
    const qs = query ? `?q=${encodeURIComponent(query)}` : "";
    return request<FilesResponse>(`/api/files${qs}`);
  },

  search(query: string, tag = "", limit = 50): Promise<SearchResponse> {
    const params = new URLSearchParams();
    if (query) params.set("q", query);
    if (tag) params.set("tag", tag);
    params.set("limit", String(limit));
    return request<SearchResponse>(`/api/search?${params.toString()}`);
  },

  getTags(): Promise<TagsResponse> {
    return request<TagsResponse>("/api/tags");
  },

  resolve(target: string, from = ""): Promise<ResolveResponse> {
    const params = new URLSearchParams({ target });
    if (from) params.set("from", from);
    return request<ResolveResponse>(`/api/resolve?${params.toString()}`);
  },

  getGitStatus(): Promise<GitStatusResponse> {
    return request<GitStatusResponse>("/api/git/status");
  },

  gitPull(): Promise<GitPullResponse> {
    return request<GitPullResponse>("/api/git/pull", jsonInit("POST"));
  },

  gitSync(message?: string): Promise<GitSyncResponse> {
    return request<GitSyncResponse>(
      "/api/git/sync",
      jsonInit("POST", message ? { message } : {}),
    );
  },
};
