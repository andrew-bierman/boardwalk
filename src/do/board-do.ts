/// <reference types="@cloudflare/workers-types" />
/**
 * The Durable Object class: one instance per board, resolved by the Worker
 * through `binding.idFromName(name)`. It is a thin wrapper — the protocol
 * answering lives in do/core.ts, which is where every test goes, because
 * `cloudflare:workers` (imported here) exists only inside workerd and no
 * Bun-run code may import this file.
 */
import { DurableObject } from "cloudflare:workers";
import type { Backend } from "@vercel/board";
import { createDoBackend, handleBackendRequest } from "./core.ts";
import type { BackendRequest } from "./core.ts";

/** The Worker env the DO reads: the binding that reaches it. */
interface Env {
  BOARD: DurableObjectNamespace;
}

export class BoardBackendDO extends DurableObject<Env> {
  readonly #backend: Backend;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.#backend = createDoBackend(ctx);
    void env;
  }

  /** Answers `{ method, caller, input }` JSON with the output, or the flat error. */
  async fetch(request: Request): Promise<Response> {
    let parsed: BackendRequest;
    try {
      parsed = (await request.json()) as BackendRequest;
    } catch {
      return Response.json(
        {
          ok: false,
          status: 400,
          code: "invalid_request",
          message:
            "the board's Durable Object answers { method, caller, input } JSON",
        },
        { status: 400 },
      );
    }
    const answer = await handleBackendRequest(this.#backend, parsed);
    return Response.json(answer, { status: answer.ok ? 200 : answer.status });
  }
}
