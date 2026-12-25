import { createBackend } from "../../../packages/boardwalk-cf/src/backend.ts";
import {
  handleBackendRequest,
  serializeCaller,
  type BackendAnswer,
  type BackendRequest,
} from "../../../packages/boardwalk-cf/src/do/core.ts";
import { ShimD1Database } from "../../../packages/boardwalk-cf/src/storage/d1-shim.ts";
import { ShimStorage } from "../../../packages/boardwalk-cf/src/storage/shim.ts";
import {
  applyDirectoryMigrations,
  handleAdminRequest,
  MemoryBlobStore,
  type AssetsFetcherLike,
  type CfBinding,
  type CfTransport,
} from "boardwalk-cf";

export interface BoardInstance {
  storage: ShimStorage;
  blobs: MemoryBlobStore;
  backend: ReturnType<typeof createBackend>;
}

export function createInProcessCluster(options: { now?: () => number } = {}) {
  const boards = new Map<string, BoardInstance>();

  const getBoard = (name: string): BoardInstance => {
    let instance = boards.get(name);
    if (!instance) {
      const storage = new ShimStorage(":memory:");
      const blobs = new MemoryBlobStore();
      const backend = createBackend({ storage, blobs });
      instance = { storage, blobs, backend };
      boards.set(name, instance);
    }
    return instance;
  };

  const binding: CfBinding = {
    idFromName(name: string) {
      return name;
    },
    get() {
      throw new Error("transportFor/adminFor handle calls in-process");
    },
  };

  const transportFor = (name: string): CfTransport => {
    const target = getBoard(name).backend;
    return async (method, caller, input, signal) => {
      const request = JSON.parse(
        JSON.stringify({ method, caller: serializeCaller(caller), input }),
      ) as BackendRequest;
      const answer = await handleBackendRequest(target, request, signal);
      return JSON.parse(JSON.stringify(answer)) as BackendAnswer;
    };
  };

  const blobsFor = (name: string) => getBoard(name).blobs;

  const adminFor = (name: string) => async (request: Request) => {
    const instance = getBoard(name);
    const boardName = request.headers.get("x-boardwalk-board") ?? name;
    const actor = request.headers.get("x-boardwalk-actor") ?? undefined;
    const rawBindings = request.headers.get("x-boardwalk-bindings");
    let bindings: { d1?: boolean; r2?: boolean; assets?: boolean } = {
      r2: true,
    };
    if (rawBindings) {
      bindings = JSON.parse(rawBindings) as {
        d1?: boolean;
        r2?: boolean;
        assets?: boolean;
      };
    }
    return handleAdminRequest(instance.storage, request, {
      board: boardName,
      actor,
      blobs: instance.blobs,
      bindings,
      now: options.now,
    });
  };

  const createD1 = async (): Promise<ShimD1Database> => {
    const d1 = new ShimD1Database(":memory:");
    await applyDirectoryMigrations(d1);
    return d1;
  };

  const assets: AssetsFetcherLike = {
    async fetch(input: Request | string): Promise<Response> {
      const url = new URL(typeof input === "string" ? input : input.url);
      if (
        url.pathname === "/inspect/app.js" ||
        url.pathname === "/inspect/engine.js" ||
        url.pathname === "/inspect/sheet-presentation.js"
      ) {
        return new Response(`// staged ${url.pathname}\nexport {};\n`, {
          status: 200,
          headers: {
            "content-type": "text/javascript; charset=utf-8",
            etag: `"etag-${url.pathname}"`,
          },
        });
      }
      return new Response("not found", { status: 404 });
    },
  };

  const closeAll = () => {
    for (const instance of boards.values()) {
      instance.storage.close();
    }
    boards.clear();
  };

  return {
    binding,
    boards,
    getBoard,
    transportFor,
    blobsFor,
    adminFor,
    createD1,
    assets,
    closeAll,
  };
}

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

/**
 * Generates an ephemeral RS256 keypair and real JWKS responder for testing
 * Cloudflare Access cookie-authenticated flows without mocks.
 */
export async function createAccessJwtFixture(options: {
  teamDomain: string;
  aud: string;
}) {
  const keyPair = (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const publicJwk = (await crypto.subtle.exportKey(
    "jwk",
    keyPair.publicKey,
  )) as JsonWebKey;
  const kid = "test-kid-1";
  const jwksPayload = JSON.stringify({
    keys: [{ ...publicJwk, kid, use: "sig", alg: "RS256" }],
  });

  const jwksFetch = (async () =>
    new Response(jwksPayload, {
      status: 200,
      headers: { "content-type": "application/json" },
    })) as unknown as typeof globalThis.fetch;

  const signJwt = async (claims: {
    email?: string;
    sub?: string;
    /** Signs a service-token JWT: Access names the token and sends no email or sub. */
    commonName?: string;
    expSeconds?: number;
  }): Promise<string> => {
    const encoder = new TextEncoder();
    const header = base64UrlEncode(
      encoder.encode(JSON.stringify({ alg: "RS256", typ: "JWT", kid })),
    );
    const nowSec = Math.floor(Date.now() / 1000);
    const payload = base64UrlEncode(
      encoder.encode(
        JSON.stringify({
          iss: `https://${options.teamDomain}`,
          aud: [options.aud],
          exp: claims.expSeconds ?? nowSec + 3600,
          iat: nowSec - 10,
          ...(claims.commonName !== undefined
            ? { common_name: claims.commonName }
            : {
                sub: claims.sub ?? "user-123",
                email: claims.email ?? "ada@example.com",
              }),
        }),
      ),
    );
    const sigBuf = await crypto.subtle.sign(
      "RSASSA-PKCS1-v1_5",
      keyPair.privateKey,
      encoder.encode(`${header}.${payload}`),
    );
    const sig = base64UrlEncode(new Uint8Array(sigBuf));
    return `${header}.${payload}.${sig}`;
  };

  return { jwksFetch, signJwt };
}
