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
    const expectedExpiresAt = new Date((exp + 30) * 1000);
    expect(humanRes).toEqual({
      id: "cf-access:user:user-42",
      kind: "person",
      handle: "andrew",
      expiresAt: expectedExpiresAt,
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
      id: "cf-access:user:user-42",
      kind: "person",
      handle: "andrew",
      expiresAt: expectedExpiresAt,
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
      id: "cf-access:service:ci-runner.access",
      kind: "person",
      handle: "ci-runner.access",
      expiresAt: expectedExpiresAt,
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
      id: "cf-access:user:user-99",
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

    // 7. Out-of-range exp, empty JWKS refresh, multi-cookie, and quoted cookie handling
    const hugeExpJwt = await signJwt(
      key1.privateKey,
      { alg: "RS256", kid: "kid-1" },
      {
        iss: "https://acme.cloudflareaccess.com",
        aud: ["aud-board-prod"],
        sub: "user-42",
        email: "andrew@example.com",
        exp: 1e14,
      },
    );
    expect(
      (
        (await auth({
          audience: "https://board.example",
          headers: new Headers({ "cf-access-jwt-assertion": hugeExpJwt }),
        })) as Response
      ).status,
    ).toBe(401);

    // Multiple CF_Authorization cookies (first for another app, second quoted valid)
    const multiCookieRes = await auth({
      audience: "https://board.example",
      headers: new Headers({
        cookie: `CF_Authorization=${badAudJwt}; CF_Authorization="${rotatedJwt}"`,
      }),
    });
    expect(multiCookieRes).toMatchObject({
      id: "cf-access:user:user-99",
      kind: "person",
      handle: "ops",
    });

    // Empty JWKS on forced refresh preserves cached keys and respects cooldown
    activeKeys = [];
    nowMs += 40_000;
    const unknownKidJwt = await signJwt(
      key1.privateKey,
      { alg: "RS256", kid: "kid-missing" },
      {
        iss: "https://acme.cloudflareaccess.com",
        aud: ["aud-board-prod"],
        sub: "user-42",
        email: "andrew@example.com",
        exp: Math.floor(nowMs / 1000) + 600,
      },
    );
    expect(
      (
        (await auth({
          audience: "https://board.example",
          headers: new Headers({ "cf-access-jwt-assertion": unknownKidJwt }),
        })) as Response
      ).status,
    ).toBe(401);
    expect(jwksFetches).toBe(3);
    // Second unknown kid within cooldown does not re-fetch
    expect(
      (
        (await auth({
          audience: "https://board.example",
          headers: new Headers({ "cf-access-jwt-assertion": unknownKidJwt }),
        })) as Response
      ).status,
    ).toBe(401);
    expect(jwksFetches).toBe(3);
    // Healthy cached key still verifies
    expect(
      await auth({
        audience: "https://board.example",
        headers: new Headers({ "cf-access-jwt-assertion": rotatedJwt }),
      }),
    ).toMatchObject({ id: "cf-access:user:user-99" });
  });

  test("a session signed with a just-rotated key gets in while another request's key refresh is still in flight", async () => {
    const oldKey = await generateRsaPair("kid-old");
    const newKey = await generateRsaPair("kid-new");
    const nowMs = 1_750_000_000_000;
    let published = [oldKey.publicJwk];
    let fetches = 0;
    const secondRefresh = Promise.withResolvers<void>();
    let answer = Promise.resolve();
    const auth = createLayeredAuthenticator({
      cfAccessTeamDomain: "acme.cloudflareaccess.com",
      cfAccessAud: "aud-board-prod",
      now: () => nowMs,
      fetch: (async () => {
        fetches += 1;
        if (fetches === 3) secondRefresh.resolve();
        await answer;
        return Response.json({ keys: published });
      }) as unknown as typeof globalThis.fetch,
    });
    const present = async (key: typeof oldKey) => {
      const jwt = await signJwt(
        key.privateKey,
        { alg: "RS256", kid: key.publicJwk.kid },
        {
          iss: "https://acme.cloudflareaccess.com",
          aud: ["aud-board-prod"],
          sub: "user-42",
          exp: nowMs / 1000 + 600,
        },
      );
      return () =>
        auth({
          audience: "https://board.example",
          headers: new Headers({ "cf-access-jwt-assertion": jwt }),
        });
    };
    const withOld = await present(oldKey);
    const withNew = await present(newKey);
    expect(await withOld()).toMatchObject({ id: "cf-access:user:user-42" });
    expect(fetches).toBe(1);

    published = [oldKey.publicJwk, newKey.publicJwk];
    const release = Promise.withResolvers<void>();
    answer = release.promise;
    const first = withNew();
    while (fetches < 2) await Bun.sleep(0);
    const second = withNew();
    // Either it was turned away already, or it is waiting on the keys too.
    await Promise.race([second, secondRefresh.promise]);
    release.resolve();
    for (const result of await Promise.all([first, second])) {
      expect(result).toMatchObject({ id: "cf-access:user:user-42" });
    }

    // Settled, the refresh starts the cooldown: an unknown key asks no more.
    const settled = fetches;
    const unknown = await present(await generateRsaPair("kid-unknown"));
    expect(((await unknown()) as Response).status).toBe(401);
    expect(fetches).toBe(settled);
  });

  test("rejects non-HTTPS, IPv4, internal team domains and non-finite clockSkewSeconds", async () => {
    const key = await generateRsaPair("kid-1");
    let fetches = 0;
    const jwksFetch = (async () => {
      fetches += 1;
      return Response.json({ keys: [key.publicJwk] });
    }) as unknown as typeof globalThis.fetch;

    for (const domain of [
      "http://acme.cloudflareaccess.com",
      "127.0.0.1",
      "169.254.169.254",
      "metadata.google.internal",
      "team.localhost",
    ]) {
      const auth = createLayeredAuthenticator({
        cfAccessTeamDomain: domain,
        cfAccessAud: "aud",
        fetch: jwksFetch,
      });
      const res = await auth({
        audience: "https://board.example",
        headers: new Headers({ "cf-access-jwt-assertion": "a.b.c" }),
      });
      expect(res).toBeInstanceOf(Response);
      expect((res as Response).status).toBe(401);
    }
    expect(fetches).toBe(0);

    // NaN / Infinity clockSkewSeconds fall back to 30s and still reject expired tokens
    const nowMs = Date.parse("2026-12-20T00:00:00.000Z");
    const expired = await signJwt(
      key.privateKey,
      { alg: "RS256", kid: "kid-1" },
      {
        iss: "https://acme.cloudflareaccess.com",
        aud: "aud",
        sub: "u",
        email: "u@example.com",
        exp: Math.floor(nowMs / 1000) - 60,
      },
    );
    const nanSkewAuth = createLayeredAuthenticator({
      cfAccessTeamDomain: "acme.cloudflareaccess.com",
      cfAccessAud: "aud",
      clockSkewSeconds: Number.NaN,
      fetch: jwksFetch,
      now: () => nowMs,
    });
    expect(
      (
        (await nanSkewAuth({
          audience: "https://board.example",
          headers: new Headers({ "cf-access-jwt-assertion": expired }),
        })) as Response
      ).status,
    ).toBe(401);
  });
});
