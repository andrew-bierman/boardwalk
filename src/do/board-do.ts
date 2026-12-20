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
  isBackendRequest,
} from "./core.ts";

const INVALID_REQUEST = {
  ok: false,
  status: 400,
  code: "invalid_request",
  message: "the board's Durable Object answers { method, caller, input } JSON",
} as const;

export class BoardBackendDO extends DurableObject<unknown> {
  readonly #backend: BoardBackend;

  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env);
    this.#backend = createDoBackend(ctx);
  }

  /** Fires any schedules due at or before now and re-arms the next alarm. */
  async alarm(): Promise<void> {
    await handleAlarm(this.#backend);
  }

  /** Answers `{ method, caller, input }` JSON with the output, or the flat error. */
  async fetch(request: Request): Promise<Response> {
    if (
      request.method === "DELETE" &&
      new URL(request.url).pathname === "/__purge"
    ) {
      await this.ctx.storage.deleteAlarm();
      await this.ctx.storage.deleteAll();
      return Response.json({ ok: true });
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
