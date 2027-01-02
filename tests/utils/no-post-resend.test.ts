import dns from "dns";
import IntegrationSdk from "../../src/integrationSdk";
import SharetribeSdk from "../../src/sdk";
import {maySendAgain} from "../../src/utils/retry-policy";
import MemoryStore from "../../src/utils/stores/MemoryStore";
import {Reply, SeenRequest, startScriptedServer} from "../helpers/scripted-server";

/**
 * A POST whose connection breaks may have been processed already. Sending it
 * again can create a second message or transaction, so the SDK only repeats it
 * when it certainly never arrived. Runs against a real HTTP server: a mocked
 * adapter would hide how the real one reports a broken connection.
 */
const SEND = "/v1/api/messages/send";
const INITIATE = "/v1/api/transactions/initiate";
const TRANSITION = "/v1/api/transactions/transition";
const INTEG_TRANSITION = "/v1/integration_api/transactions/transition";
const UPLOAD = "/v1/api/images/upload";
const SHOW = "/v1/api/current_user/show";
const TOKEN = "/v1/auth/token";
const REVOKE = "/v1/auth/revoke";
const IDP_LOGIN = "/v1/auth/auth_with_idp";

const ok: Reply = { status: 200, body: '{"data":{"id":"done"}}' };
const cutOk: Reply = { ...ok, cutAfter: 8 };

const token = (accessToken: string) => ({
  access_token: accessToken,
  token_type: "bearer",
  scope: "user",
  refresh_token: "refresh-token",
  expires_in: 86400,
});

const sdkConfig = (baseUrl: string, storedToken?: object) => {
  const tokenStore = new MemoryStore();
  if (storedToken) {
    tokenStore.setToken(storedToken as any);
  }
  return { clientId: "test-client-id", clientSecret: "test-client-secret", baseUrl, tokenStore } as any;
};
const createSdk = (baseUrl: string, storedToken?: object) =>
  new SharetribeSdk(sdkConfig(baseUrl, storedToken));
const signedIn = (baseUrl: string) => createSdk(baseUrl, token("valid"));
const integration = (baseUrl: string) => new IntegrationSdk(sdkConfig(baseUrl, token("valid")));

const message = { transactionId: "tx-1", content: "hello" } as any;
const booking = { processAlias: "booking/release-1", transition: "transition/request", params: {} } as any;
const transition = { id: "tx-1", transition: "transition/accept", params: {} } as any;

describe("a POST is not sent twice", () => {
  const closers: (() => Promise<void>)[] = [];
  const serve = async (
    routes: Record<string, (attempt: number, request: SeenRequest) => Reply>,
    port?: number
  ) => {
    const server = await startScriptedServer(routes, port);
    closers.push(server.close);
    return server;
  };

  beforeEach(() => {
    jest.spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await Promise.all(closers.splice(0).map((close) => close()));
  });

  const writes: [string, string, (url: string) => Promise<unknown>][] = [
    ["message", SEND, (url) => signedIn(url).messages.send(message)],
    ["transaction", INITIATE, (url) => signedIn(url).transactions.initiate(booking)],
    ["transition", TRANSITION, (url) => signedIn(url).transactions.transition(transition)],
    ["integration transition", INTEG_TRANSITION, (url) => integration(url).transactions.transition(transition)],
    ["upload", UPLOAD, (url) => signedIn(url).images.upload({ image: new Blob(["x"]) } as any)],
  ];

  it.each(writes)("%s: connection dropped without an answer", async (_name, path, send) => {
    const server = await serve({ [path]: () => "drop" });

    await expect(send(server.url)).rejects.toMatchObject({
      name: "SharetribeApiError",
      status: undefined,
    });
    expect(server.at(path)).toHaveLength(1);
  });

  it.each(writes)("%s: connection dropped in the middle of the answer", async (_name, path, send) => {
    const server = await serve({ [path]: () => cutOk });

    await expect(send(server.url)).rejects.toMatchObject({
      name: "SharetribeApiError",
    });
    expect(server.at(path)).toHaveLength(1);
  });

  it("still sends a POST again when the first connection was refused", async () => {
    const placeholder = await startScriptedServer({});
    await placeholder.close();

    const sent = createSdk(placeholder.url, token("valid")).messages.send(message);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const server = await serve({ [SEND]: () => ok }, placeholder.port);

    await expect(sent).resolves.toMatchObject({ status: 200 });
    expect(server.at(SEND)).toHaveLength(1);
  });

  it("still sends a POST again when the host name could not be resolved", async () => {
    const lookup = jest.spyOn(dns, "lookup").mockImplementation(((_host: string, ...args: any[]) =>
      args[args.length - 1](
        Object.assign(new Error("getaddrinfo EAI_AGAIN"), { code: "EAI_AGAIN", syscall: "getaddrinfo" })
      )) as any);

    await expect(
      createSdk("http://api.example.com", token("valid")).messages.send(message)
    ).rejects.toMatchObject({ name: "SharetribeApiError" });
    expect(lookup).toHaveBeenCalledTimes(4);
  });

  it("sends a rejected POST again after the token refresh, but not after a later drop", async () => {
    const server = await serve({
      [SEND]: (attempt) => (attempt === 1 ? { status: 401, body: "{}" } : "drop"),
      [TOKEN]: () => ({ status: 200, body: JSON.stringify(token("fresh")) }),
    });

    await expect(createSdk(server.url, token("stale")).messages.send(message)).rejects.toMatchObject({
      name: "SharetribeApiError",
    });
    expect(server.at(SEND).map((request) => request.authorization)).toEqual(["bearer stale", "bearer fresh"]);
    expect(server.at(SEND)[1].body).toBe(server.at(SEND)[0].body);
    expect(server.at(TOKEN)).toHaveLength(1);
  });

  it.each([401, 403])("a cut-off %i is still a rejection: renews the token and sends the POST again", async (status) => {
    const server = await serve({
      [SEND]: (attempt) => (attempt === 1 ? { status, body: '{"errors":[]}', cutAfter: 4 } : ok),
      [TOKEN]: () => ({ status: 200, body: JSON.stringify(token("fresh")) }),
    });

    await expect(createSdk(server.url, token("stale")).messages.send(message)).resolves.toMatchObject({ status: 200 });
    expect(server.at(SEND).map((request) => request.authorization)).toEqual(["bearer stale", "bearer fresh"]);
    expect(server.at(TOKEN)).toHaveLength(1);
  });

  it("a cut-off 403 from the token endpoint ends the call after one token request", async () => {
    const server = await serve({
      [SEND]: () => ({ status: 401, body: "{}" }),
      [TOKEN]: () => ({ status: 403, body: '{"errors":[]}', cutAfter: 4 }),
    });

    await expect(signedIn(server.url).messages.send(message)).rejects.toMatchObject({
      status: 403,
      failedRequest: "token",
    });
    expect(server.at(TOKEN)).toHaveLength(1);
    expect(server.at(SEND)).toHaveLength(1);
  });

  const repeatable: [string, string, (url: string) => Promise<unknown>, Reply][] = [
    ["GET", SHOW, (url) => signedIn(url).currentUser.show(), ok],
    ["speculative initiate", `${INITIATE}_speculative`, (url) => signedIn(url).transactions.initiateSpeculative(booking), ok],
    ["speculative transition", `${TRANSITION}_speculative`, (url) => signedIn(url).transactions.transitionSpeculative(transition), ok],
    [
      "integration speculative transition",
      `${INTEG_TRANSITION}_speculative`,
      (url) => integration(url).transactions.transitionSpeculative(transition),
      ok,
    ],
    [
      "login with an identity provider",
      IDP_LOGIN,
      (url) => createSdk(url).loginWithIdp({ idpId: "google", idpClientId: "id", idpToken: "idp-token" } as any),
      { status: 200, body: JSON.stringify(token("fresh")) },
    ],
    // logout() drops the local token either way, so nobody would revoke it later.
    ["revoke", REVOKE, (url) => signedIn(url).logout(), { status: 200, body: '{"revoked":true}' }],
  ];

  it.each(repeatable)("repeats %s: dropped without an answer", async (_name, path, call, answer) => {
    const server = await serve({ [path]: (attempt) => (attempt === 1 ? "drop" : answer) });

    await expect(call(server.url)).resolves.toMatchObject({ status: 200 });
    expect(server.at(path)).toHaveLength(2);
    // The repeated body is the original one, not serialized twice.
    expect(server.at(path)[1].body).toBe(server.at(path)[0].body);
  });

  it.each(repeatable)("repeats %s: dropped in the middle of the answer", async (_name, path, call, answer) => {
    const server = await serve({ [path]: (attempt) => (attempt === 1 ? cutOk : answer) });

    await expect(call(server.url)).resolves.toMatchObject({ status: 200 });
    expect(server.at(path)).toHaveLength(2);
    // The repeated body is the original one, not serialized twice.
    expect(server.at(path)[1].body).toBe(server.at(path)[0].body);
  });

  it("repeats the token request, then sends the POST once", async () => {
    const server = await serve({
      [TOKEN]: (attempt) =>
        attempt === 1 ? "drop" : { status: 200, body: JSON.stringify(token("fresh")) },
      [SEND]: () => ok,
    });

    await expect(createSdk(server.url).messages.send(message)).resolves.toMatchObject({ status: 200 });
    expect(server.at(TOKEN)).toHaveLength(2);
    expect(server.at(SEND)).toHaveLength(1);
  });

  it("repeats only reading calls when the reason is hidden, as in a browser", async () => {
    const sdk = createSdk("https://api.example.com", token("valid"));
    const transport = jest.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("Failed to fetch"));

    await expect(sdk.messages.send(message)).rejects.toMatchObject({ name: "SharetribeApiError" });
    expect(transport).toHaveBeenCalledTimes(1);

    transport.mockClear();
    await expect(sdk.currentUser.show()).rejects.toMatchObject({ name: "SharetribeApiError" });
    expect(transport).toHaveBeenCalledTimes(4);
  });
});

/** Failures a local server cannot produce on demand. */
describe("maySendAgain for a writing POST", () => {
  const send = { method: "post", url: `https://api.example.com${SEND}` };
  const connectTimeout = { code: "ETIMEDOUT", syscall: "connect" };
  const reset = { code: "ECONNRESET", syscall: "read" };

  it.each([
    ["connecting timed out", connectTimeout, true],
    ["connecting timed out in fetch", { cause: { code: "UND_ERR_CONNECT_TIMEOUT" } }, true],
    ["no address of the host could be reached", { cause: { errors: [connectTimeout, connectTimeout] } }, true],
    ["only some addresses could not be reached", { cause: { errors: [connectTimeout, reset] } }, false],
    ["reading timed out", { code: "ETIMEDOUT", syscall: "read" }, false],
    ["the connection was reset", reset, false],
  ])("%s", (_name, error, expected) => {
    expect(maySendAgain(error, send)).toBe(expected);
  });
});
