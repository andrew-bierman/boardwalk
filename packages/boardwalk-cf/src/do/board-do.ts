/// <reference types="@cloudflare/workers-types" />
/**
 * The Durable Object class: one instance per board, resolved by the Worker
 * through `binding.idFromName(name)`. It is a thin wrapper — the protocol
 * answering lives in do/core.ts, which is where every test goes, because
 * `cloudflare:workers` (imported here) exists only inside workerd and no
 * Bun-run code may import this file.
 */
import { DurableObject } from "cloudflare:workers";
import { handleAdminRequest } from "../admin/admin.ts";
import { boardStoreFor, type BoardBackend } from "../backend.ts";
import {
  createDoBackend,
  handleAlarm,
  handleBackendRequest,
  handleUploadTicketRequest,
  isBackendRequest,
  storageFromContext,
} from "./core.ts";
import { managedCatalogFromEnv } from "../routes/managed-sync.ts";
import { R2BlobStore } from "../storage/blob.ts";
import type { Storage } from "../storage/interface.ts";

export interface BoardDoEnv {
  BOARD_BLOBS?: R2Bucket;
  /** When set, `createSync` can name connector `github/boardwalk`. */
  GITHUB_WEBHOOK_SECRET?: string;
  /** When set, `createSync` can name connector `linear/boardwalk`. */
  LINEAR_WEBHOOK_SECRET?: string;
  /** When set, `createSync` can name Slack app `slack/boardwalk`. */
  SLACK_SIGNING_SECRET?: string;
}

const INVALID_REQUEST = {
  ok: false,
  status: 400,
  code: "invalid_request",
  message: "the board's Durable Object answers { method, caller, input } JSON",
} as const;

export class BoardBackendDO extends DurableObject<BoardDoEnv> {
  readonly #storage: Storage;
  readonly #blobs: R2BlobStore | null;
  #backend: BoardBackend | null;

  constructor(ctx: DurableObjectState, env: BoardDoEnv) {
    super(ctx, env);
    this.#storage = storageFromContext(ctx);
    // Scope R2 keys by the Durable Object's unique ID so multi-board tenants stay isolated.
    // When BOARD_BLOBS is unbound, pass `null` so file operations answer 501 `no_files`
    // rather than silently buffering attachments into volatile DO memory.
    this.#blobs = env?.BOARD_BLOBS
      ? new R2BlobStore(env.BOARD_BLOBS, ctx.id.toString())
      : null;
    this.#backend = this.#createBackend();
  }

  /**
   * The backend over this object's storage. A purge drops it along with the tables it was
   * built over; the next request rebuilds it, which creates the schema again.
   */
  #liveBackend(): BoardBackend {
    this.#backend ??= this.#createBackend();
    return this.#backend;
  }

  #createBackend(): BoardBackend {
    // Never pass a Worker-wide BOARD_URL here: uploadStart emits a relative `/uploads/:id`
    // path so `cf()` resolves it against the active single-board or `/boards/:slug` base URL.
    const managed = managedCatalogFromEnv(this.env ?? {});
    return createDoBackend(this.ctx, {
      blobs: this.#blobs,
      ...(managed !== undefined ? { managed } : {}),
    });
  }

  /** Fires any schedules due at or before now and re-arms the next alarm. */
  async alarm(): Promise<void> {
    await handleAlarm(this.#liveBackend());
  }

  /** Answers `{ method, caller, input }` JSON with the output, or the flat error. */
  async fetch(request: Request): Promise<Response> {
    const pathname = new URL(request.url).pathname;
    if (request.method === "DELETE" && pathname === "/__purge") {
      await this.ctx.storage.deleteAlarm();
      await this.ctx.storage.deleteAll();
      // The backend was built over tables `deleteAll()` just dropped. Forget it at once,
      // before anything else is awaited, so no request interleaving with the blob sweep
      // below can use it to write rows or arm an alarm; a later request to this instance
      // starts from a fresh schema instead of failing on a missing one.
      this.#backend = null;
      // Clear the alarm again now that the storage is empty: a request that ran between
      // the first clear and the wipe may have armed one.
      await this.ctx.storage.deleteAlarm();
      if (this.#blobs !== null) {
        await this.#blobs.deleteAll().catch(() => {});
      }
      return Response.json({ ok: true });
    }
    const backend = this.#liveBackend();
    if (request.method === "POST" && pathname === "/__upload-ticket") {
      let parsed: unknown;
      try {
        parsed = await request.json();
      } catch {
        return Response.json(INVALID_REQUEST, { status: 400 });
      }
      const answer = handleUploadTicketRequest(this.#storage, parsed);
      return Response.json(answer, { status: answer.ok ? 200 : answer.status });
    }
    if (pathname === "/__admin" || pathname.startsWith("/__admin/")) {
      const boardName = request.headers.get("x-boardwalk-board") ?? undefined;
      const actor = request.headers.get("x-boardwalk-actor") ?? undefined;
      const rawBindings = request.headers.get("x-boardwalk-bindings");
      let bindings: { d1?: boolean; r2?: boolean; assets?: boolean } = {
        r2: this.#blobs !== null,
      };
      if (rawBindings !== null) {
        try {
          const decoded = JSON.parse(rawBindings) as Record<string, unknown>;
          bindings = {
            d1: decoded.d1 === true,
            r2: decoded.r2 === true || this.#blobs !== null,
            assets: decoded.assets === true,
          };
        } catch {
          bindings = { r2: this.#blobs !== null };
        }
      }
      return handleAdminRequest(this.#storage, request, {
        ...(boardName ? { board: boardName } : {}),
        ...(actor ? { actor } : {}),
        blobs: this.#blobs,
        bindings,
        store: boardStoreFor(backend),
      });
    }
    let parsed: unknown;
    try {
      parsed = await request.json();
    } catch {
      return Response.json(INVALID_REQUEST, { status: 400 });
    }
    if (!isBackendRequest(parsed)) {
      return Response.json(INVALID_REQUEST, { status: 400 });
    }
    const answer = await handleBackendRequest(backend, parsed, request.signal);
    return Response.json(answer, { status: answer.ok ? 200 : answer.status });
  }
}
