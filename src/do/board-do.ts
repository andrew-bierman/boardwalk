/// <reference types="@cloudflare/workers-types" />
/**
 * The Durable Object class: one instance per board, resolved by the Worker
 * through `binding.idFromName(name)`. It is a thin wrapper — the protocol
 * answering lives in do/core.ts, which is where every test goes, because
 * `cloudflare:workers` (imported here) exists only inside workerd and no
 * Bun-run code may import this file.
 */
import { DurableObject } from "cloudflare:workers";
import type { BoardBackend } from "../backend.ts";
import {
  createDoBackend,
  handleAlarm,
  handleBackendRequest,
  handleUploadTicketRequest,
  isBackendRequest,
  storageFromContext,
} from "./core.ts";
import { R2BlobStore } from "../storage/blob.ts";
import type { Storage } from "../storage/interface.ts";

export interface BoardDoEnv {
  BOARD_BLOBS?: R2Bucket;
  BOARD_URL?: string;
}

const INVALID_REQUEST = {
  ok: false,
  status: 400,
  code: "invalid_request",
  message: "the board's Durable Object answers { method, caller, input } JSON",
} as const;

export class BoardBackendDO extends DurableObject<BoardDoEnv> {
  readonly #storage: Storage;
  readonly #backend: BoardBackend;

  constructor(ctx: DurableObjectState, env: BoardDoEnv) {
    super(ctx, env);
    this.#storage = storageFromContext(ctx);
    const blobs = env?.BOARD_BLOBS
      ? new R2BlobStore(env.BOARD_BLOBS)
      : undefined;
    const uploadBaseUrl = env?.BOARD_URL?.trim() || undefined;
    this.#backend = createDoBackend(ctx, { blobs, uploadBaseUrl });
  }

  /** Fires any schedules due at or before now and re-arms the next alarm. */
  async alarm(): Promise<void> {
    await handleAlarm(this.#backend);
  }

  /** Answers `{ method, caller, input }` JSON with the output, or the flat error. */
  async fetch(request: Request): Promise<Response> {
    const pathname = new URL(request.url).pathname;
    if (request.method === "DELETE" && pathname === "/__purge") {
      await this.ctx.storage.deleteAlarm();
      await this.ctx.storage.deleteAll();
      return Response.json({ ok: true });
    }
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
    let parsed: unknown;
    try {
      parsed = await request.json();
    } catch {
      return Response.json(INVALID_REQUEST, { status: 400 });
    }
    if (!isBackendRequest(parsed)) {
      return Response.json(INVALID_REQUEST, { status: 400 });
    }
    const answer = await handleBackendRequest(
      this.#backend,
      parsed,
      request.signal,
    );
    return Response.json(answer, { status: answer.ok ? 200 : answer.status });
  }
}
