import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createRemoteJWKSet, decodeProtectedHeader, jwtVerify } from "jose";
import { redirectUri, redirectUris, type ClientApp } from "../lib/clients";
import { pairwiseSub, sectorOf } from "../lib/subject";
import { hintedUpstream } from "../lib/login";
import { enabledUpstreams } from "../lib/upstreams";
import { BROKER, BROKER_ENV, Browser, choose, createBroker, Network, pkce, type Broker, type Identity } from "./harness";

const HEIDI: ClientApp = { id: "heidi", name: "Heidi", origin: "http://localhost:4201" };
const MOVING: ClientApp = { id: "moving", name: "Moving", origin: "http://localhost:4203", alsoOrigins: ["http://localhost:4204"] };
const SOLON: ClientApp = { id: "solon", name: "Solon", origin: "http://localhost:4202" };

const ADA: Identity = { id: "1001", login: "ada", name: "Ada Lovelace", email: "ada@example.com" };

const network = new Network();
let broker: Broker;
let discovery: Record<string, any>;

beforeAll(async () => {
  network.install();
  broker = await createBroker(network, [HEIDI, SOLON, MOVING]);
  discovery = await (await fetch(`${BROKER}/.well-known/openid-configuration`)).json();
});
afterAll(() => network.uninstall());

/** One app's whole sign-in, as the app and the browser see it. */
async function signIn(
  app: ClientApp,
  who: Identity,
  options: { browser?: Browser; provider?: string; verifier?: string; hint?: string; prompt?: string } = {},
) {
  const browser = options.browser ?? new Browser(network);
  const { verifier, challenge } = pkce();
  const state = crypto.randomUUID();
  const nonce = crypto.randomUUID();
  const authorize = new URL(discovery.authorization_endpoint);
  authorize.search = new URLSearchParams({
    response_type: "code",
    client_id: app.id,
    redirect_uri: redirectUri(app),
    scope: "openid profile email",
    state,
    nonce,
    code_challenge: challenge,
    code_challenge_method: "S256",
    ...(options.hint ? { idp_hint: options.hint } : {}),
    ...(options.prompt ? { prompt: options.prompt } : {}),
  }).toString();

  const appHost = new URL(app.origin).host;
  const atUpstreamOrApp = (u: URL) => u.host === appHost || u.hostname === "github.com" || u.hostname.endsWith("facebook.com");
  let hop = await browser.follow(authorize.toString(), atUpstreamOrApp);
  const pages: string[] = [...hop.visited];
  if (!hop.stopped) {
    // A signed-out person lands on the sign-in page and picks a provider.
    expect(new URL(hop.url).pathname).toBe("/");
    // What the app's own button named reaches the page, and the page reads it.
    if (options.hint) {
      const hinted = hintedUpstream(new URL(hop.url).searchParams, enabledUpstreams(BROKER_ENV));
      expect(hinted?.id).toBe(options.provider ?? "github");
    }
    const started = await choose(browser, hop.url, options.provider ?? "github");
    expect(started.status).toBe(303);
    const upstream = started.headers.get("location")!;
    pages.push(upstream);
    const back = network.upstreams.approve(upstream, who);
    hop = await browser.follow(back, (u) => u.host === appHost);
    pages.push(...hop.visited);
  }
  expect(hop.stopped).toBe(true);
  const callback = new URL(hop.url);
  expect(callback.origin + callback.pathname).toBe(redirectUri(app));
  expect(callback.searchParams.get("state")).toBe(state);
  const code = callback.searchParams.get("code")!;

  const token = (body: Record<string, string>) =>
    fetch(discovery.token_endpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(body).toString(),
    });
  const exchange = {
    grant_type: "authorization_code",
    code,
    redirect_uri: redirectUri(app),
    client_id: app.id,
    client_secret: broker.secrets.get(app.id)!,
    code_verifier: options.verifier ?? verifier,
  };
  return { browser, pages, code, nonce, exchange, token };
}

async function complete(app: ClientApp, who: Identity, browser?: Browser) {
  const flow = await signIn(app, who, { browser });
  const response = await flow.token(flow.exchange);
  expect(response.status).toBe(200);
  const tokens = await response.json();
  const jwks = createRemoteJWKSet(new URL(discovery.jwks_uri));
  const { payload } = await jwtVerify(tokens.id_token, jwks, {
    issuer: BROKER,
    audience: app.id,
  });
  expect(payload.nonce).toBe(flow.nonce);
  const userinfo = await (
    await fetch(discovery.userinfo_endpoint, {
      headers: { authorization: `Bearer ${tokens.access_token}` },
    })
  ).json();
  return { ...flow, tokens, idToken: payload, userinfo };
}

describe("discovery", () => {
  it("names the origin as issuer and advertises what accountkit's client needs", () => {
    expect(discovery.issuer).toBe(BROKER);
    expect(discovery.subject_types_supported).toContain("pairwise");
    expect(discovery.code_challenge_methods_supported).toEqual(["S256"]);
    expect(discovery.token_endpoint_auth_methods_supported).toContain("client_secret_post");
    expect(discovery.id_token_signing_alg_values_supported).toContain("RS256");
    expect(discovery.scopes_supported).toEqual(expect.arrayContaining(["openid", "profile", "email"]));
    expect(discovery.jwks_uri).toBe(`${BROKER}/api/auth/jwks`);
  });

  it("has no dynamic client registration", () => {
    expect(discovery.registration_endpoint).toBeUndefined();
  });
});

describe("authorization code + PKCE, end to end", () => {
  it("carries the provider an app's button named to the sign-in page, and signs in through it", async () => {
    const hinted = await signIn(HEIDI, ADA, { hint: "GitHub", prompt: "login" });
    expect((await hinted.token(hinted.exchange)).status).toBe(200);
  });

  it("signs a person in through the upstream without a consent screen", async () => {
    const result = await complete(HEIDI, ADA);
    expect(result.pages.some((p) => new URL(p).pathname === "/consent")).toBe(false);
    expect(decodeProtectedHeader(result.tokens.id_token).alg).toBe("RS256");
    expect(result.userinfo.sub).toBe(result.idToken.sub);
  });

  it("tells the app which provider the person chose, by its label and nothing else", async () => {
    const result = await complete(HEIDI, ADA);
    expect(result.idToken.idp).toBe("GitHub");
    expect(result.userinfo.idp).toBe("GitHub");
    expect(JSON.stringify(result.idToken)).not.toContain(ADA.id);
    expect(JSON.stringify(result.idToken)).not.toContain(ADA.login);
  });

  it("refuses an authorize request without PKCE", async () => {
    const browser = new Browser(network);
    const url = new URL(discovery.authorization_endpoint);
    url.search = new URLSearchParams({
      response_type: "code",
      client_id: HEIDI.id,
      redirect_uri: redirectUri(HEIDI),
      scope: "openid",
      state: "s",
    }).toString();
    const response = await browser.request(url.toString());
    const location = new URL(response.headers.get("location")!);
    expect(location.searchParams.get("error")).toBe("invalid_request");
    expect(location.searchParams.get("code")).toBeNull();
  });

  it("refuses a redirect URI that is not the registered one", async () => {
    const browser = new Browser(network);
    const { challenge } = pkce();
    const url = new URL(discovery.authorization_endpoint);
    url.search = new URLSearchParams({
      response_type: "code",
      client_id: HEIDI.id,
      redirect_uri: "https://evil.example/api/auth/callback/bitbaum-signin",
      scope: "openid",
      state: "s",
      code_challenge: challenge,
      code_challenge_method: "S256",
    }).toString();
    const response = await browser.request(url.toString());
    const location = response.headers.get("location") ?? "";
    expect(location.startsWith("https://evil.example")).toBe(false);
  });

  it("refuses the wrong code verifier, and a code used twice", async () => {
    const flow = await signIn(HEIDI, ADA);
    const wrong = await flow.token({ ...flow.exchange, code_verifier: pkce().verifier });
    expect(wrong.status).toBe(400);
    expect((await wrong.json()).access_token).toBeUndefined();

    const again = await signIn(HEIDI, ADA);
    expect((await again.token(again.exchange)).status).toBe(200);
    expect((await again.token(again.exchange)).status).not.toBe(200);
  });

  it("refuses a client secret sent to the wrong client", async () => {
    const flow = await signIn(HEIDI, ADA);
    const response = await flow.token({
      ...flow.exchange,
      client_secret: broker.secrets.get(SOLON.id)!,
    });
    expect(response.ok).toBe(false);
    const body = await response.json();
    expect(body.access_token).toBeUndefined();
  });

  it("does not hand the app the internal user id, the name or any address", async () => {
    const result = await complete(HEIDI, ADA);
    const users = await broker.db.client.query<{ id: string }>(`select id from "user"`);
    const ids = users.rows.map((r) => r.id);
    expect(ids).not.toContain(result.idToken.sub);
    expect(result.idToken.email).toBeUndefined();
    expect(result.userinfo.email).toMatch(/@signin\.invalid$/);
    expect(result.userinfo.email_verified).toBe(false);
    expect(JSON.stringify(result.userinfo)).not.toContain("Ada");
    expect(JSON.stringify(result.userinfo)).not.toContain("ada@example.com");
    // An opaque access token, not a JWT carrying the internal id.
    expect(String(result.tokens.access_token).split(".").length).not.toBe(3);
  });

  it("asks the upstream for nothing but who it is, and keeps none of its tokens", async () => {
    const flow = await signIn(HEIDI, ADA);
    const upstream = new URL(flow.pages.find((p) => p.startsWith("https://github.com/"))!);
    expect(upstream.searchParams.get("scope") ?? "").toBe("");
    const accounts = await broker.db.client.query<Record<string, unknown>>(
      `select access_token, refresh_token, id_token from account`,
    );
    for (const row of accounts.rows) expect(Object.values(row).every((v) => v === null)).toBe(true);
  });
});

describe("redirect_uri is matched exactly, before any code exists", () => {
  /** A browser that is already signed in at the broker (one app's sign-in done). */
  async function signedInBrowser() {
    const browser = new Browser(network);
    await complete(HEIDI, ADA, browser);
    return browser;
  }
  async function authorizeWith(browser: Browser, app: ClientApp, redirect_uri: string) {
    const { verifier, challenge } = pkce();
    const url = new URL(discovery.authorization_endpoint);
    url.search = new URLSearchParams({
      response_type: "code", client_id: app.id, redirect_uri,
      scope: "openid profile email", state: "s", nonce: "n",
      code_challenge: challenge, code_challenge_method: "S256",
    }).toString();
    return { verifier, response: await browser.request(url.toString()) };
  }
  /** The refusal: the error page, no code, nothing sent to the rejected address. */
  function expectRefused(response: Response, bad: string) {
    expect(response.status).toBeGreaterThanOrEqual(300);
    expect(response.status).toBeLessThan(400);
    const location = new URL(response.headers.get("location") ?? "http://missing.invalid/", BROKER);
    expect(location.origin + location.pathname).toBe(`${BROKER}/problem`);
    expect(location.searchParams.get("code")).toBeNull();
    expect(response.headers.get("location")).not.toContain("code=");
    expect(location.href.startsWith(bad)).toBe(false);
  }
  const token = (body: Record<string, string>) =>
    fetch(discovery.token_endpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(body).toString(),
    });

  it("issues no code to an unregistered address for a browser that is already signed in", async () => {
    const browser = await signedInBrowser();
    const evil = "https://evil.example/api/auth/callback/bitbaum-signin";
    const { response } = await authorizeWith(browser, HEIDI, evil);
    expectRefused(response, evil);
  });

  it("does not treat a registered address plus a path, or plus a query, as registered", async () => {
    const browser = await signedInBrowser();
    for (const bad of [
      `${redirectUri(HEIDI)}/extra`,
      `${redirectUri(HEIDI)}?next=https://evil.example`,
      `${redirectUri(HEIDI)}/../../elsewhere`,
      `${HEIDI.origin}@evil.example/api/auth/callback/bitbaum-signin`,
    ]) {
      const { response } = await authorizeWith(browser, HEIDI, bad);
      expectRefused(response, bad);
    }
  });

  it("does not take an address registered to another app, or a loopback port that was not registered", async () => {
    const browser = await signedInBrowser();
    for (const bad of [
      redirectUri(SOLON),
      redirectUri({ origin: "http://localhost:4999" }),
    ]) {
      const { response } = await authorizeWith(browser, HEIDI, bad);
      expectRefused(response, bad);
    }
  });

  it("still issues a code to each registered address, signed in", async () => {
    const browser = await signedInBrowser();
    for (const good of redirectUris(MOVING)) {
      const { response } = await authorizeWith(browser, MOVING, good);
      const location = new URL(response.headers.get("location")!);
      expect(location.origin + location.pathname).toBe(good);
      expect(location.searchParams.get("code")).toBeTruthy();
    }
  });

  it("refuses a token request whose redirect_uri differs from the one the code was issued for", async () => {
    const browser = await signedInBrowser();
    const { verifier, response } = await authorizeWith(browser, MOVING, redirectUri(MOVING));
    const code = new URL(response.headers.get("location")!).searchParams.get("code")!;
    const exchange = {
      grant_type: "authorization_code", code, client_id: MOVING.id,
      client_secret: broker.secrets.get(MOVING.id)!, code_verifier: verifier,
    };
    // Registered, but not the one this code was bound to.
    const other = await token({ ...exchange, redirect_uri: redirectUris(MOVING)[1] });
    expect(other.status).toBe(400);
    expect((await other.json()).access_token).toBeUndefined();
    // The attempt spent the code: even the right address cannot redeem it now.
    const right = await token({ ...exchange, redirect_uri: redirectUri(MOVING) });
    expect(right.status).not.toBe(200);
    // And a missing or invented one is refused too.
    const fresh = await authorizeWith(browser, MOVING, redirectUri(MOVING));
    const code2 = new URL(fresh.response.headers.get("location")!).searchParams.get("code")!;
    const body = { ...exchange, code: code2, code_verifier: fresh.verifier };
    expect((await token({ ...body, redirect_uri: "https://evil.example/cb" })).status).toBe(400);
  });

  it("lets a code live a minute at most, and only once", async () => {
    const browser = await signedInBrowser();
    const { verifier, response } = await authorizeWith(browser, HEIDI, redirectUri(HEIDI));
    const code = new URL(response.headers.get("location")!).searchParams.get("code")!;
    const rows = await broker.db.client.query<{ expires_at: Date }>(
      `select expires_at from verification order by created_at desc limit 1`,
    );
    const lifetime = (rows.rows[0].expires_at.getTime() - Date.now()) / 1000;
    expect(lifetime).toBeGreaterThan(0);
    expect(lifetime).toBeLessThanOrEqual(60);
    const exchange = {
      grant_type: "authorization_code", code, client_id: HEIDI.id, redirect_uri: redirectUri(HEIDI),
      client_secret: broker.secrets.get(HEIDI.id)!, code_verifier: verifier,
    };
    expect((await token(exchange)).status).toBe(200);
    expect((await token(exchange)).status).not.toBe(200);
  });

  it("refuses a code after its minute is up", async () => {
    const browser = await signedInBrowser();
    const { verifier, response } = await authorizeWith(browser, HEIDI, redirectUri(HEIDI));
    const code = new URL(response.headers.get("location")!).searchParams.get("code")!;
    await broker.db.client.query(`update verification set expires_at = now() - interval '1 second'`);
    const late = await token({
      grant_type: "authorization_code", code, client_id: HEIDI.id, redirect_uri: redirectUri(HEIDI),
      client_secret: broker.secrets.get(HEIDI.id)!, code_verifier: verifier,
    });
    expect(late.status).toBe(400);
    expect((await late.json()).access_token).toBeUndefined();
  });
});

describe("pairwise subject", () => {
  it("is stable for one app and different between apps", async () => {
    const browser = new Browser(network);
    const first = await complete(HEIDI, ADA, browser);
    // Same browser: the broker session signs the second app in without the upstream.
    const before = network.upstreams.seen.length;
    const other = await complete(SOLON, ADA, browser);
    expect(network.upstreams.seen.length).toBe(before);
    const again = await complete(HEIDI, ADA, new Browser(network));

    expect(first.idToken.sub).toBe(again.idToken.sub);

    // The subjects the provider issues are exactly lib/subject.ts's root form.
    const owner = await broker.db.client.query<{ user_id: string }>(
      `select user_id from account where provider_id = 'github' and account_id = $1`,
      [ADA.id],
    );
    const userId = owner.rows[0].user_id;
    const secret = BROKER_ENV.SIGNIN_PAIRWISE_SECRET;
    expect(first.idToken.sub).toBe(pairwiseSub({ secret, sector: sectorOf(redirectUri(HEIDI)), userId }));
    expect(other.idToken.sub).toBe(pairwiseSub({ secret, sector: sectorOf(redirectUri(SOLON)), userId }));
    expect(other.userinfo.sub).toBe(other.idToken.sub);
    expect(other.idToken.sub).not.toBe(first.idToken.sub);
    expect(other.userinfo.email).not.toBe(first.userinfo.email);
  });
});

describe("a client with two origins", () => {
  const EXTRA: ClientApp = { ...MOVING, origin: "http://localhost:4204", alsoOrigins: undefined };
  const owner = async () =>
    (await broker.db.client.query<{ user_id: string }>(
      `select user_id from account where provider_id = 'github' and account_id = $1`,
      [ADA.id],
    )).rows[0].user_id;

  it("lists the primary's redirect URI first", () => {
    expect(redirectUris(MOVING)).toEqual([redirectUri(MOVING), redirectUri(EXTRA)]);
  });

  it("signs a person in at the primary origin and at the extra one, with one subject from the primary's sector", async () => {
    const browser = new Browser(network);
    const primary = await complete(MOVING, ADA, browser);
    // The callback arrives on the extra origin: its redirect URI is registered too.
    const extra = await complete(EXTRA, ADA, new Browser(network));
    const secret = BROKER_ENV.SIGNIN_PAIRWISE_SECRET;
    const expected = pairwiseSub({ secret, sector: "localhost:4203", userId: await owner() });
    expect(primary.idToken.sub).toBe(expected);
    expect(extra.idToken.sub).toBe(expected);
  });
});

describe("a switched-off client", () => {
  it("cannot start a sign-in", async () => {
    const { adapter } = await broker.auth.$context;
    await adapter.update({ model: "oauthClient", where: [{ field: "clientId", value: SOLON.id }], update: { disabled: true } });
    try {
      const browser = new Browser(network);
      const { challenge } = pkce();
      const url = new URL(discovery.authorization_endpoint);
      url.search = new URLSearchParams({
        response_type: "code",
        client_id: SOLON.id,
        redirect_uri: redirectUri(SOLON),
        scope: "openid",
        state: "s",
        code_challenge: challenge,
        code_challenge_method: "S256",
      }).toString();
      const response = await browser.request(url.toString());
      const location = response.headers.get("location") ?? "";
      expect(location.includes("code=")).toBe(false);
      expect(new URL(location || "http://x/").pathname).not.toBe("/");
    } finally {
      await adapter.update({ model: "oauthClient", where: [{ field: "clientId", value: SOLON.id }], update: { disabled: false } });
    }
  });
});

describe("the sign-in page's post", () => {
  async function loginPage() {
    const browser = new Browser(network);
    const { challenge } = pkce();
    const url = new URL(discovery.authorization_endpoint);
    url.search = new URLSearchParams({
      response_type: "code", client_id: HEIDI.id, redirect_uri: redirectUri(HEIDI),
      scope: "openid", state: "s", code_challenge: challenge, code_challenge_method: "S256",
    }).toString();
    const hop = await browser.follow(url.toString(), () => false);
    return { browser, query: new URL(hop.url).searchParams };
  }
  const post = (browser: Browser, body: URLSearchParams, origin = BROKER) =>
    browser.request(`${BROKER}/start`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", origin },
      body: body.toString(),
    });

  it("is refused from another site", async () => {
    const { browser, query } = await loginPage();
    const { signedOAuthQuery } = await import("../lib/login");
    const response = await post(browser, new URLSearchParams({ provider: "github", oauth_query: signedOAuthQuery(query)! }), "https://evil.example");
    expect(response.headers.get("location")).toBe(`${BROKER}/problem?error=start_failed`);
  });

  it("is refused with a tampered query, and lands on a page with a way back", async () => {
    const { browser, query } = await loginPage();
    const { signedOAuthQuery } = await import("../lib/login");
    const tampered = signedOAuthQuery(query)!.replace("client_id=heidi", "client_id=solon");
    const response = await post(browser, new URLSearchParams({ provider: "github", oauth_query: tampered }));
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(`${BROKER}/problem?error=start_failed`);
  });

  it("is refused for a provider that is not switched on", async () => {
    const { browser, query } = await loginPage();
    const { signedOAuthQuery } = await import("../lib/login");
    const response = await post(browser, new URLSearchParams({ provider: "google", oauth_query: signedOAuthQuery(query)! }));
    expect(response.headers.get("location")).toBe(`${BROKER}/problem?error=unknown_provider`);
  });
});

describe("rate limits", () => {
  it("slows one visitor starting sign-ins in a loop, not the apps' token calls", async () => {
    const browser = new Browser(network);
    const statuses: number[] = [];
    for (let i = 0; i < 11; i++) {
      const response = await browser.request(`${BROKER}/start`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", origin: BROKER },
        body: "provider=github&oauth_query=x",
      });
      statuses.push(response.status);
    }
    expect(statuses.at(-1)).toBe(429);
    // Every app's server shares the box's address; the token endpoint is not counted per IP.
    for (let i = 0; i < 12; i++) {
      const response = await fetch(discovery.token_endpoint, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", "x-forwarded-for": "203.0.113.9" },
        body: "grant_type=authorization_code&code=nope",
      });
      expect(response.status).not.toBe(429);
    }
  });
});
