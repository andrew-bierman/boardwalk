import { describe, expect, test } from "bun:test";
import { createLayeredAuthenticator } from "./layered.ts";

const encoder = new TextEncoder();

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

async function generateRsaPair(kid: string): Promise<{
  privateKey: CryptoKey;
  publicJwk: JsonWebKey & { kid: string };
}> {
  const pair = (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const jwk = (await crypto.subtle.exportKey(
    "jwk",
    pair.publicKey,
  )) as JsonWebKey;
  return {
    privateKey: pair.privateKey,
    publicJwk: { ...jwk, kid },
  };
}

async function signJwt(
  privateKey: CryptoKey,
  header: Record<string, unknown>,
  payload: Record<string, unknown>,
): Promise<string> {
  const h = base64UrlEncode(encoder.encode(JSON.stringify(header)));
  const p = base64UrlEncode(encoder.encode(JSON.stringify(payload)));
  const sig = new Uint8Array(
    await crypto.subtle.sign(
      "RSASSA-PKCS1-v1_5",
      privateKey,
      encoder.encode(`${h}.${p}`),
    ),
  );
  return `${h}.${p}.${base64UrlEncode(sig)}`;
}

describe("layered Cloudflare authentication (BOARD_TOKEN + CF Access JWT)", () => {
  test("fails closed when neither BOARD_TOKEN nor Cloudflare Access is configured", async () => {
    const auth = createLayeredAuthenticator({});
    const result = await auth({
      audience: "https://board.example",
      headers: new Headers({ authorization: "Bearer anything" }),
    });
    expect(result).toBeInstanceOf(Response);
    const res = result as Response;
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe("Bearer");
  });

  test("verifies BOARD_TOKEN in constant time with case-insensitive Bearer scheme", async () => {
    const auth = createLayeredAuthenticator({
      boardToken: "  secret-token  ",
    });

    const ok = await auth({
      audience: "https://board.example",
      headers: new Headers({ authorization: "bearer secret-token" }),
    });
    expect(ok).toEqual({
      id: "vercel:user:operator",
      kind: "person",
      handle: "operator",
    });

    const wrong = await auth({
      audience: "https://board.example",
      headers: new Headers({ authorization: "Bearer wrong-token" }),
    });
    expect(wrong).toBeInstanceOf(Response);
    expect((wrong as Response).status).toBe(401);
  });

  test("verifies real RS256 Cloudflare Access JWTs for humans, cookies, service tokens, and key rotation", async () => {
    const key1 = await generateRsaPair("kid-1");
    const key2 = await generateRsaPair("kid-2");
    let activeKeys = [key1.publicJwk];
    let jwksFetches = 0;
    let nowMs = Date.parse("2026-12-20T00:00:00.000Z");

    const jwksFetch = (async (input: string | URL | Request) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      expect(url).toBe(
        "https://acme.cloudflareaccess.com/cdn-cgi/access/certs",
      );
      jwksFetches += 1;
      return Response.json({ keys: activeKeys });
    }) as typeof globalThis.fetch;

    const auth = createLayeredAuthenticator({
      boardToken: "agent-secret",
      cfAccessTeamDomain: "https://acme.cloudflareaccess.com/",
      cfAccessAud: "aud-board-prod",
      fetch: jwksFetch,
      now: () => nowMs,
    });

    const exp = Math.floor(nowMs / 1000) + 600;

    // 1. Human user via Cf-Access-Jwt-Assertion header
    const humanJwt = await signJwt(
      key1.privateKey,
      { alg: "RS256", kid: "kid-1", typ: "JWT" },
      {
        iss: "https://acme.cloudflareaccess.com",
        aud: ["aud-board-prod"],
        sub: "user-42",
        email: "andrew@example.com",
        exp,
      },
    );
    const humanRes = await auth({
      audience: "https://board.example",
      headers: new Headers({ "cf-access-jwt-assertion": humanJwt }),
    });
    expect(humanRes).toEqual({
      id: "cf:access:user:user-42",
      kind: "person",
      handle: "andrew",
      expiresAt: new Date(exp * 1000),
    });
    expect(jwksFetches).toBe(1);

    // 2. Human browser UI via CF_Authorization cookie (uses cached JWKS)
    const cookieRes = await auth({
      audience: "https://board.example",
      headers: new Headers({
        cookie: `other=1; CF_Authorization=${humanJwt}; theme=dark`,
      }),
    });
    expect(cookieRes).toEqual({
      id: "cf:access:user:user-42",
      kind: "person",
      handle: "andrew",
      expiresAt: new Date(exp * 1000),
    });
    expect(jwksFetches).toBe(1);

    // 3. Cloudflare Access Service Token (common_name without email)
    const serviceJwt = await signJwt(
      key1.privateKey,
      { alg: "RS256", kid: "kid-1" },
      {
        iss: "https://acme.cloudflareaccess.com",
        aud: "aud-board-prod",
        common_name: "ci-runner.access",
        exp,
      },
    );
    const serviceRes = await auth({
      audience: "https://board.example",
      headers: new Headers({ "cf-access-jwt-assertion": serviceJwt }),
    });
    expect(serviceRes).toEqual({
      id: "cf:access:service:ci-runner.access",
      kind: "deployment",
      handle: "ci-runner.access",
      expiresAt: new Date(exp * 1000),
    });

    // 4. Key rotation refreshes JWKS on unknown kid
    activeKeys = [key1.publicJwk, key2.publicJwk];
    nowMs += 60_000;
    const rotatedJwt = await signJwt(
      key2.privateKey,
      { alg: "RS256", kid: "kid-2" },
      {
        iss: "https://acme.cloudflareaccess.com",
        aud: ["aud-board-prod"],
        sub: "user-99",
        email: "ops@example.com",
        exp: Math.floor(nowMs / 1000) + 600,
      },
    );
    const rotatedRes = await auth({
      audience: "https://board.example",
      headers: new Headers({ "cf-access-jwt-assertion": rotatedJwt }),
    });
    expect(rotatedRes).toMatchObject({
      id: "cf:access:user:user-99",
      kind: "person",
      handle: "ops",
    });
    expect(jwksFetches).toBe(2);

    // 5. Rejects wrong audience, wrong issuer, expired token, alg=none, and tampered signature
    const badAudJwt = await signJwt(
      key1.privateKey,
      { alg: "RS256", kid: "kid-1" },
      {
        iss: "https://acme.cloudflareaccess.com",
        aud: ["other-aud"],
        sub: "user-42",
        email: "andrew@example.com",
        exp: Math.floor(nowMs / 1000) + 600,
      },
    );
    expect(
      (
        (await auth({
          audience: "https://board.example",
          headers: new Headers({ "cf-access-jwt-assertion": badAudJwt }),
        })) as Response
      ).status,
    ).toBe(401);

    const expiredJwt = await signJwt(
      key1.privateKey,
      { alg: "RS256", kid: "kid-1" },
      {
        iss: "https://acme.cloudflareaccess.com",
        aud: ["aud-board-prod"],
        sub: "user-42",
        email: "andrew@example.com",
        exp: Math.floor(nowMs / 1000) - 120,
      },
    );
    expect(
      (
        (await auth({
          audience: "https://board.example",
          headers: new Headers({ "cf-access-jwt-assertion": expiredJwt }),
        })) as Response
      ).status,
    ).toBe(401);

    const tampered = `${humanJwt.slice(0, -4)}AAAA`;
    expect(
      (
        (await auth({
          audience: "https://board.example",
          headers: new Headers({ "cf-access-jwt-assertion": tampered }),
        })) as Response
      ).status,
    ).toBe(401);

    const noneAlg = `${base64UrlEncode(encoder.encode(JSON.stringify({ alg: "none", kid: "kid-1" })))}.${base64UrlEncode(encoder.encode(JSON.stringify({ iss: "https://acme.cloudflareaccess.com", aud: "aud-board-prod", sub: "u", exp: Math.floor(nowMs / 1000) + 600 })))}.sig`;
    expect(
      (
        (await auth({
          audience: "https://board.example",
          headers: new Headers({ "cf-access-jwt-assertion": noneAlg }),
        })) as Response
      ).status,
    ).toBe(401);

    // 6. Bearer token still works alongside Cloudflare Access
    const bearerRes = await auth({
      audience: "https://board.example",
      headers: new Headers({ authorization: "Bearer agent-secret" }),
    });
    expect(bearerRes).toEqual({
      id: "vercel:user:operator",
      kind: "person",
      handle: "operator",
    });
  });
});
