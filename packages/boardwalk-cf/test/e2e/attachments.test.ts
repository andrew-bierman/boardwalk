import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { board, type Board } from "@vercel/board";
import { createBackend } from "../../src/backend.ts";
import { cf } from "../../src/cf.ts";
import { handleUploadTicketRequest } from "../../src/do/core.ts";
import {
  createBoardWorker,
  type BoardWorkerEnv,
} from "../../src/multi-board.ts";
import {
  ATTACHMENT_BYTES_MAX,
  DIRECT_UPLOAD_BYTES_MAX,
  MESSAGE_ATTACHMENTS_MAX,
} from "../../src/routes/attachments.ts";
import {
  MemoryBlobStore,
  type BlobPutOptions,
} from "../../src/storage/blob.ts";
import { ShimStorage } from "../../src/storage/shim.ts";
import {
  Client,
  codeOf,
  createStage,
  fakeBinding,
  jsonTransport,
  must,
  type Reply,
  type WireMessage,
} from "./harness.ts";

const stage = createStage();
afterEach(() => stage.cleanup());

interface WireAttachment {
  id: string;
  name: string;
  type: string;
  size: number;
}

interface WireTicket {
  id: string;
  url: string;
  headers: Record<string, string>;
  expiresAt: string;
}

/** The in-memory blob store, with a list of the objects it holds. */
class ListedBlobs extends MemoryBlobStore {
  readonly keys = new Set<string>();

  override async put(
    key: string,
    data: Uint8Array | ReadableStream<Uint8Array>,
    contentType: string,
    options?: BlobPutOptions,
  ): Promise<{ size: number }> {
    const written = await super.put(key, data, contentType, options);
    this.keys.add(key);
    return written;
  }

  override async delete(key: string): Promise<void> {
    await super.delete(key);
    this.keys.delete(key);
  }
}

/** An id of the shape the board gives out, which it never gave. */
const NEVER_STORED = "neverStoredAnywhere000";

const PEOPLE: Readonly<Record<string, string>> = {
  "token-ada": "ada",
  "token-bo": "bo",
  "token-cy": "cy",
};

/**
 * A board served with its files in a blob store the Worker side shares, as an
 * R2 binding is: `board()` answers the protocol, and the multi-board Worker
 * answers the direct-upload PUTs, both over one database.
 */
function fileBoard(): {
  url: string;
  db: Database;
  blobs: ListedBlobs;
  client(token: string | null): Client;
} {
  const db = new Database(":memory:");
  const storage = new ShimStorage(db);
  const blobs = new ListedBlobs();
  const transport = jsonTransport(createBackend({ storage, blobs }));
  const worker = createBoardWorker({
    transportFor: () => transport,
    blobsFor: () => blobs,
    verifyUploadTicket: async (_name, id, token) =>
      handleUploadTicketRequest(storage, { id, token }),
  });
  let team: Board | null = null;
  let url = "";
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      if (new URL(request.url).pathname.startsWith("/uploads/")) {
        const env: BoardWorkerEnv = {
          BOARD: fakeBinding(),
          BOARD_TOKEN: "unused-operator-token",
          BOARD_URL: url,
        };
        return worker.fetch(request, env);
      }
      return team?.fetch(request) ?? new Response(null, { status: 503 });
    },
  });
  url = `http://127.0.0.1:${server.port}`;
  team = board({
    backend: cf(fakeBinding(), { name: "files", transport, blobs }),
    url,
    authenticate: (request) => {
      const who = PEOPLE[request.credential ?? ""];
      return who === undefined
        ? new Response("unauthorized", { status: 401 })
        : { id: `vercel:user:${who}`, kind: "person" as const, handle: who };
    },
  });
  stage.defer(async () => {
    await server.stop(true);
    storage.close();
  });
  return {
    url,
    db,
    blobs,
    client: (token) => new Client(() => url, token),
  };
}

/** Bytes that differ from place to place and take every value, the same each run. */
function pattern(size: number, seed = 1): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(size);
  let state = seed >>> 0 || 1;
  for (let index = 0; index < size; index++) {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
    bytes[index] = state >>> 16;
  }
  return bytes;
}

const same = (left: Uint8Array, right: Uint8Array): boolean =>
  Buffer.compare(left, right) === 0;

/** Uploads raw bytes as `client`, with its token and headers. */
async function upload(
  url: string,
  client: Client,
  data: Uint8Array<ArrayBuffer>,
  headers: Record<string, string> = {},
): Promise<Reply<{ attachment: WireAttachment }>> {
  const response = await fetch(`${url}/attachments`, {
    method: "POST",
    headers: {
      ...client.headers,
      ...headers,
      ...(client.token === null
        ? {}
        : { authorization: `Bearer ${client.token}` }),
    },
    body: data,
  });
  const text = await response.text();
  return {
    status: response.status,
    headers: response.headers,
    body: (response.headers.get("content-type")?.includes("json")
      ? JSON.parse(text)
      : null) as { attachment: WireAttachment },
    text,
  };
}

async function uploaded(
  url: string,
  client: Client,
  data: Uint8Array<ArrayBuffer>,
  name: string,
  type = "application/octet-stream",
): Promise<WireAttachment> {
  const reply = await upload(url, client, data, {
    "content-type": type,
    "x-board-filename": encodeURIComponent(name),
  });
  return must(reply, 201, "POST /attachments").attachment;
}

async function download(
  url: string,
  client: Client,
  id: string,
): Promise<{ status: number; headers: Headers; bytes: Uint8Array }> {
  const response = await fetch(`${url}/attachments/${id}`, {
    headers: {
      ...client.headers,
      ...(client.token === null
        ? {}
        : { authorization: `Bearer ${client.token}` }),
    },
  });
  return {
    status: response.status,
    headers: response.headers,
    bytes: new Uint8Array(await response.arrayBuffer()),
  };
}

const put = (
  ticket: WireTicket,
  body: Uint8Array<ArrayBuffer>,
  headers: Record<string, string> = {},
): Promise<Response> =>
  fetch(ticket.url, {
    method: "PUT",
    headers: { ...ticket.headers, ...headers },
    body,
  });

describe("uploading and downloading a file", () => {
  test("every byte comes back at the sizes where the encoding and the limit turn, and none is stored past them", async () => {
    const h = stage.board();
    const ada = h.client("token-ada");
    // 0x8000 is the block the JSON boundary encodes by; 1 to 4 cover base64 padding.
    const sizes = [
      1,
      2,
      3,
      4,
      0x7fff,
      0x8000,
      0x8001,
      0x10000,
      ATTACHMENT_BYTES_MAX - 1,
      ATTACHMENT_BYTES_MAX,
    ];
    for (const size of sizes) {
      const data = pattern(size, size);
      const file = await uploaded(h.url, ada, data, `f-${size}.bin`);
      expect(file).toEqual({
        id: file.id,
        name: `f-${size}.bin`,
        type: "application/octet-stream",
        size,
      });
      const back = await download(h.url, ada, file.id);
      expect(back.status).toBe(200);
      expect(back.headers.get("content-length")).toBe(String(size));
      expect(`${size} ${same(back.bytes, data)}`).toBe(`${size} true`);
    }

    const empty = await upload(h.url, ada, new Uint8Array(0));
    expect([empty.status, codeOf(empty)]).toEqual([400, "invalid_request"]);
    const over = await upload(h.url, ada, pattern(ATTACHMENT_BYTES_MAX + 1));
    expect([over.status, codeOf(over)]).toEqual([413, "too_large"]);
  });

  test("a file is served sandboxed under its own name, whatever its name and type try", async () => {
    const h = stage.board();
    const ada = h.client("token-ada");
    const data = new Uint8Array(Buffer.from("<script>alert(1)</script>"));
    const cases: Array<{
      name: string;
      type: string;
      stored: [name: string, type: string];
      disposition: "inline" | "attachment";
    }> = [
      {
        name: "after.png",
        type: "image/png",
        stored: ["after.png", "image/png"],
        disposition: "inline",
      },
      {
        name: "page.html",
        type: "text/html; charset=utf-8",
        stored: ["page.html", "text/html"],
        disposition: "attachment",
      },
      {
        name: "drawing.svg",
        type: "image/svg+xml",
        stored: ["drawing.svg", "image/svg+xml"],
        disposition: "attachment",
      },
      {
        name: 'a"; filename="evil.exe\r\nset-cookie: x=1',
        type: "not a type",
        stored: [
          'a"; filename="evil.exeset-cookie: x=1',
          "application/octet-stream",
        ],
        disposition: "attachment",
      },
      {
        name: "../../etc/pass\u0000wd",
        type: "text/plain",
        stored: ["passwd", "text/plain"],
        disposition: "inline",
      },
      {
        name: "C:\\temp\\日本語 – résumé 🏖️.txt",
        type: "text/plain",
        stored: ["日本語 – résumé 🏖️.txt", "text/plain"],
        disposition: "inline",
      },
    ];
    for (const { name, type, stored, disposition } of cases) {
      const file = await uploaded(h.url, ada, data, name, type);
      expect([file.name, file.type]).toEqual(stored);
      const back = await download(h.url, ada, file.id);
      expect(back.status).toBe(200);
      expect(back.headers.get("content-type")).toBe(stored[1]);
      expect(back.headers.get("content-disposition")).toBe(
        `${disposition}; filename*=UTF-8''${encodeURIComponent(stored[0])}`,
      );
      expect(back.headers.get("content-security-policy")).toContain("sandbox");
      expect(back.headers.get("x-content-type-options")).toBe("nosniff");
      expect(back.headers.get("cache-control")).toContain("private");
      expect(back.headers.get("set-cookie")).toBeNull();
      expect(same(back.bytes, data)).toBe(true);
    }

    for (const name of [".npmrc", "dir/.env", "in\u202evoice.txt"]) {
      const refused = await upload(h.url, ada, data, {
        "x-board-filename": encodeURIComponent(name),
      });
      expect([refused.status, codeOf(refused)]).toEqual([
        400,
        "invalid_attachment",
      ]);
    }
    const unencoded = await upload(h.url, ada, data, {
      "x-board-filename": "100%.txt",
    });
    expect(unencoded.status).toBe(400);
  });

  test("a name cut inside an emoji, or holding half of one, still downloads", async () => {
    const h = fileBoard();
    const ada = h.client("token-ada");
    const data = pattern(64);

    const cut = await uploaded(h.url, ada, data, `${"a".repeat(254)}😀.txt`);
    // A direct upload's name comes in JSON, which can spell half a pair by itself.
    const ticket = await ada.write<WireTicket>("/attachments/uploads", {
      name: "ha\ud83dlf.txt",
      size: data.byteLength,
    });
    expect((await put(ticket, data)).status).toBe(200);
    const { attachment: half } = await ada.write<{
      attachment: WireAttachment;
    }>(`/attachments/uploads/${ticket.id}`, {}, 201);

    for (const file of [cut, half]) {
      const back = await download(h.url, ada, file.id);
      expect(back.status).toBe(200);
      expect(back.headers.get("content-disposition")).toBe(
        `attachment; filename*=UTF-8''${encodeURIComponent(file.name.toWellFormed())}`,
      );
      expect(same(back.bytes, data)).toBe(true);
    }
  });

  test("files uploaded at once keep their own ids, names, and bytes", async () => {
    const h = stage.board();
    const people = ["token-ada", "token-bo", "token-cy"].map((token) =>
      h.client(token),
    );
    const files = await Promise.all(
      Array.from({ length: 24 }, async (_, index) => {
        const data = pattern(20_000 + index * 997, index + 1);
        const client = people[index % people.length]!;
        const file = await uploaded(h.url, client, data, `file-${index}.bin`);
        return { index, data, file, client };
      }),
    );
    expect(new Set(files.map(({ file }) => file.id)).size).toBe(files.length);
    await Promise.all(
      files.map(async ({ index, data, file, client }) => {
        expect(file.name).toBe(`file-${index}.bin`);
        expect(file.size).toBe(data.byteLength);
        const back = await download(h.url, client, file.id);
        expect(`${index} ${same(back.bytes, data)}`).toBe(`${index} true`);
      }),
    );
  });

  test("an upload the full database refuses leaves no bytes behind", async () => {
    const h = fileBoard();
    const ada = h.client("token-ada");
    const data = pattern(256);
    const kept = [await uploaded(h.url, ada, data, "first.bin")];
    const [pages] = h.db.query("PRAGMA page_count").values()[0] as [number];
    h.db.exec(`PRAGMA max_page_count = ${pages}`);

    let refused: Reply<{ attachment: WireAttachment }> | null = null;
    for (let tries = 0; tries < 500 && refused === null; tries++) {
      const reply = await upload(h.url, ada, data, {
        "x-board-filename": "n".repeat(255),
      });
      if (reply.status === 201) kept.push(reply.body.attachment);
      else refused = reply;
    }
    expect(refused?.status).toBe(507);
    expect(refused === null ? null : codeOf(refused)).toBe("storage_full");
    expect([...h.blobs.keys].sort()).toEqual(
      kept.map(({ id }) => `board/attachments/${id}`).sort(),
    );
    // What was stored before still reads.
    const back = await download(h.url, ada, kept[0]!.id);
    expect(same(back.bytes, data)).toBe(true);
  });
});

describe("who may read a file", () => {
  test("only its uploader and readers of a live message carrying it can fetch it or post it again", async () => {
    const h = stage.board();
    const ada = h.client("token-ada");
    const reader = h.client("token-bo").narrowed("pub=read,post");
    const outsider = h.client("token-cy").narrowed("other=read,post");
    const data = pattern(512);
    const file = await uploaded(h.url, ada, data, "proof.bin");

    const statuses = async (): Promise<number[]> => [
      (await download(h.url, ada, file.id)).status,
      (await download(h.url, reader, file.id)).status,
      (await download(h.url, outsider, file.id)).status,
    ];
    /** What a refused caller learns: the same as for a file that never was. */
    const refusal = async (client: Client, id: string): Promise<string> =>
      (await client.get(`/attachments/${id}`)).text.replaceAll(id, "<id>");

    // Unposted: its uploader's alone, even when the uploader's token is narrowed.
    expect(await statuses()).toEqual([200, 404, 404]);
    const narrowedSelf = ada.narrowed("other=read");
    expect((await download(h.url, narrowedSelf, file.id)).status).toBe(200);
    expect(await refusal(reader, file.id)).toBe(
      await refusal(reader, NEVER_STORED),
    );
    const stolen = await reader.post("/messages", {
      channel: "pub",
      text: "mine now",
      attachments: [file.id],
    });
    expect([stolen.status, codeOf(stolen)]).toEqual([
      404,
      "attachment_not_found",
    ]);

    const message = await ada.say("pub", "see this", {
      attachments: [file.id],
    });
    expect(await statuses()).toEqual([200, 200, 404]);
    const seen = await reader.read<{
      message: WireMessage & { attachments: WireAttachment[] };
    }>(`/messages/${message.id}`);
    expect(seen.message.attachments).toEqual([file]);

    // A second message keeps it readable until that one goes too.
    const again = await reader.say("pub", "seconded", {
      attachments: [file.id],
    });
    await ada.write(`/messages/${message.id}/delete`);
    expect(await statuses()).toEqual([200, 200, 404]);
    await reader.write(`/messages/${again.id}/delete`);
    expect(await statuses()).toEqual([200, 404, 404]);

    expect((await download(h.url, h.client(null), file.id)).status).toBe(401);
    expect((await upload(h.url, h.client(null), data)).status).toBe(401);
    const readOnly = await upload(
      h.url,
      h.client("token-bo").narrowed("pub=read"),
      data,
    );
    expect([readOnly.status, codeOf(readOnly)]).toEqual([403, "forbidden"]);
    for (const id of ["..%2f..%2fetc", "%2e%2e%2fx", "a%00b", "-dash"]) {
      expect((await download(h.url, ada, id)).status).toBe(404);
    }
  });

  test("a message carries at most ten files, each once, and a refused post attaches nothing", async () => {
    const h = stage.board();
    const ada = h.client("token-ada");
    const reader = h.client("token-bo").narrowed("pub=read");
    const ids: string[] = [];
    for (let index = 0; index <= MESSAGE_ATTACHMENTS_MAX; index++) {
      ids.push((await uploaded(h.url, ada, pattern(8), `${index}.bin`)).id);
    }
    const tooMany = await ada.post("/messages", {
      channel: "pub",
      text: "eleven",
      attachments: ids,
    });
    expect(tooMany.status).toBe(400);
    const missing = await ada.post("/messages", {
      channel: "pub",
      text: "one is missing",
      attachments: [ids[0], NEVER_STORED],
    });
    expect([missing.status, codeOf(missing)]).toEqual([
      404,
      "attachment_not_found",
    ]);
    expect((await ada.channel("pub")).messages).toEqual([]);
    expect((await download(h.url, reader, ids[0]!)).status).toBe(404);

    const ten = ids.slice(0, MESSAGE_ATTACHMENTS_MAX);
    const full = (await ada.say("pub", "", {
      attachments: ten,
    })) as WireMessage & { attachments: WireAttachment[] };
    expect(full.attachments.map(({ id }) => id)).toEqual(ten);
    const twice = (await ada.say("pub", "same file twice", {
      attachments: [ids[1], ids[1]],
    })) as WireMessage & { attachments: WireAttachment[] };
    expect(twice.attachments.map(({ id }) => id)).toEqual([ids[1]!]);
  });
});

describe("direct uploads", () => {
  test("a file too big for one request goes up by ticket and streams back whole", async () => {
    const h = fileBoard();
    const ada = h.client("token-ada");
    const bo = h.client("token-bo").narrowed("pub=read,post");
    const data = pattern(ATTACHMENT_BYTES_MAX + 1);
    const start = {
      name: "demo.mp4",
      type: "video/mp4",
      size: data.byteLength,
      sha256: new Bun.CryptoHasher("sha256").update(data).digest("base64"),
    };
    const ticket = await ada.write<WireTicket>("/attachments/uploads", start);
    expect(ticket.url).toBe(`${h.url}/uploads/${ticket.id}`);
    const secret = ticket.headers["x-upload-token"]!;
    const finish = `/attachments/uploads/${ticket.id}`;

    // Until it is finished the id names nothing.
    const early = await ada.post(finish);
    expect([early.status, codeOf(early)]).toEqual([409, "not_uploaded"]);
    expect((await download(h.url, ada, ticket.id)).status).toBe(404);

    // Nothing but the ticket's own bytes under the ticket's own token lands.
    const changed = data.slice();
    changed[changed.length - 1]! ^= 1;
    expect((await put(ticket, data, { "x-upload-token": "no" })).status).toBe(
      401,
    );
    expect((await put(ticket, data.slice(1))).status).toBe(400);
    expect((await put(ticket, changed)).status).toBe(400);
    expect([...h.blobs.keys]).toEqual([]);

    expect((await put(ticket, data)).status).toBe(200);
    const unfinished = await ada.post("/messages", {
      channel: "pub",
      text: "too soon",
      attachments: [ticket.id],
    });
    expect(codeOf(unfinished)).toBe("attachment_not_found");
    const notTheirs = await bo.post(finish);
    expect([notTheirs.status, codeOf(notTheirs)]).toEqual([
      404,
      "upload_not_found",
    ]);

    const finished = await Promise.all([ada.post(finish), ada.post(finish)]);
    const expected = {
      attachment: {
        id: ticket.id,
        name: "demo.mp4",
        type: "video/mp4",
        size: data.byteLength,
      },
    };
    for (const reply of finished) {
      expect(reply.status).toBe(201);
      expect(reply.body).toEqual(expected);
      expect(reply.text).not.toContain(secret);
    }
    expect((await put(ticket, changed)).status).toBe(409);

    expect((await download(h.url, bo, ticket.id)).status).toBe(404);
    const posted = await ada.post("/messages", {
      channel: "pub",
      text: "demo",
      attachments: [ticket.id],
    });
    expect(posted.status).toBe(201);
    expect(posted.text).not.toContain(secret);
    const back = await download(h.url, bo, ticket.id);
    expect(back.status).toBe(200);
    expect(back.headers.get("content-length")).toBe(String(data.byteLength));
    expect(same(back.bytes, data)).toBe(true);
  });

  test("a start that says an impossible size or digest is refused", async () => {
    const h = fileBoard();
    const ada = h.client("token-ada");
    for (const body of [
      { size: 0 },
      { size: -1 },
      { size: 1.5 },
      { size: DIRECT_UPLOAD_BYTES_MAX + 1 },
      { size: 10, sha256: "nope" },
      { size: 10, name: ".env" },
    ]) {
      const reply = await ada.post("/attachments/uploads", body);
      expect(`${JSON.stringify(body)} ${reply.status}`).toMatch(/ 4(00|13)$/);
    }
    const readOnly = await ada
      .narrowed("pub=read")
      .post("/attachments/uploads", { size: 10 });
    expect(readOnly.status).toBe(403);
  });
});
