import FetchMockAdapter from "../helpers/FetchMockAdapter";
import SharetribeSdk from "../../src/sdk";
import IntegrationSdk from "../../src/integrationSdk";
import MemoryStore from "../../src/utils/stores/MemoryStore";

/**
 * Integration test for the reactive 401 -> refresh -> retry flow.
 *
 * Unlike the unit tests for `handleResponseFailure`, this drives a *real*
 * http client instance with the SDK interceptors installed, so it exercises
 * how the client actually dispatches the value returned from the response
 * error interceptor.
 *
 * Regression guard (originated as axios#7349 in the pre-4.0 axios client):
 * the promise returned from a response interceptor's onRejected handler MUST
 * be awaited by the client. The SDK's refresh relies on returning
 * `sdk.httpClient(originalRequest)` from that handler; if the client ignored
 * it, an expired access token would surface the original 401 to the caller
 * instead of the transparently-refreshed retry ("401 after idle" bug).
 */
describe("token refresh integration (real interceptor chain)", () => {
  it("transparently refreshes an expired token and resolves with the retried response", async () => {
    const tokenStore = new MemoryStore();
    tokenStore.setToken({
      access_token: "expired-access-token",
      token_type: "bearer",
      scope: "user",
      refresh_token: "valid-refresh-token",
      expires_in: 86400,
    } as any);

    const sdk = new SharetribeSdk({
      clientId: "test-client-id",
      baseUrl: "https://flex-api.example.com",
      tokenStore,
    } as any);

    // Isolate the test to the interceptor-return regression: stub the refresh
    // request itself so it deterministically yields a fresh user token.
    sdk.auth.token = jest.fn().mockResolvedValue({
      data: {
        access_token: "fresh-access-token",
        token_type: "bearer",
        scope: "user",
        refresh_token: "valid-refresh-token",
        expires_in: 86400,
      },
    }) as any;

    const mock = new FetchMockAdapter(sdk.axios);
    // First hit with the stale token -> 401. Retry after refresh -> 200.
    mock.onGet("/protected").replyOnce(401, { errors: [{ code: "unauthorized" }] });
    mock.onGet("/protected").replyOnce(200, { data: { id: "ok" } });

    const response = await sdk.axios.get("/protected");

    expect(response.status).toBe(200);
    expect(response.data).toEqual({ data: { id: "ok" } });
    expect(sdk.auth.token).toHaveBeenCalledWith({
      client_id: "test-client-id",
      grant_type: "refresh_token",
      refresh_token: "valid-refresh-token",
    });
  });
});

/**
 * Regression: Sharetribe sometimes rejects the refresh of a shared
 * Integration API token (client credentials). The SDK used to reject every
 * waiting parallel request with that 401. For the Integration SDK it must
 * instead drop the token, fetch a fresh `client_credentials` grant and retry
 * each waiting request exactly once. User tokens (Marketplace SDK) keep the
 * old behaviour: a rejected refresh surfaces as an error.
 */
describe("rejected token refresh", () => {
  const parseForm = (data: unknown) =>
    Object.fromEntries(new URLSearchParams(String(data ?? "")));

  const integToken = (accessToken: string, refreshToken: string) => ({
    access_token: accessToken,
    token_type: "bearer",
    scope: "integ",
    refresh_token: refreshToken,
    expires_in: 86400,
  });

  const createIntegrationSdk = () => {
    const tokenStore = new MemoryStore();
    tokenStore.setToken(integToken("stale-access-token", "stale-refresh-token") as any);
    const sdk = new IntegrationSdk({
      clientId: "integ-client-id",
      clientSecret: "integ-client-secret",
      baseUrl: "https://flex-integ-api.example.com",
      tokenStore,
    } as any);
    const tokenUrl = `${sdk.apisConfigs.auth(sdk.sdkConfig).baseUrl}/token`;
    return { sdk, tokenStore, tokenUrl, mock: new FetchMockAdapter(sdk.httpClient) };
  };

  const authErrorBody = { error: "invalid_grant" };
  const jsonHeaders = { "content-type": "application/json" };

  it.each([401, 400, 403])(
    "integration SDK: falls back to client_credentials when refresh is rejected (%i) and retries all parallel requests once",
    async (refreshStatus) => {
      const { sdk, tokenStore, tokenUrl, mock } = createIntegrationSdk();
      const grants: Record<string, string>[] = [];

      mock.onPost(tokenUrl).reply((config) => {
        const form = parseForm(config.data);
        grants.push(form);
        if (form.grant_type === "refresh_token") {
          return [refreshStatus, authErrorBody, jsonHeaders];
        }
        return [200, integToken("fresh-access-token", "fresh-refresh-token"), jsonHeaders];
      });
      mock.onGet("/protected").reply((config) =>
        String(config.headers.Authorization).endsWith("fresh-access-token")
          ? [200, { data: { id: "ok" } }]
          : [401, { errors: [{ code: "unauthorized" }] }]
      );

      const results = await Promise.allSettled([
        sdk.httpClient.get("/protected"),
        sdk.httpClient.get("/protected"),
        sdk.httpClient.get("/protected"),
        sdk.httpClient.get("/protected"),
      ]);

      expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled", "fulfilled", "fulfilled"]);
      results.forEach((r) => {
        expect((r as PromiseFulfilledResult<any>).value.status).toBe(200);
      });

      const clientCredentialGrants = grants.filter((g) => g.grant_type === "client_credentials");
      expect(clientCredentialGrants).toHaveLength(1);
      expect(clientCredentialGrants[0]).toEqual({
        client_id: "integ-client-id",
        client_secret: "integ-client-secret",
        grant_type: "client_credentials",
        scope: "integ",
      });
      // Each request: one failed attempt + exactly one retry.
      expect(mock.history.get).toHaveLength(8);
      expect((await tokenStore.getToken())?.access_token).toBe("fresh-access-token");
    }
  );

  it("integration SDK: retries only once when the fresh token is rejected too (no loop)", async () => {
    const { sdk, tokenUrl, mock } = createIntegrationSdk();
    mock.onPost(tokenUrl).reply((config) =>
      parseForm(config.data).grant_type === "refresh_token"
        ? [401, authErrorBody, jsonHeaders]
        : [200, integToken("fresh-access-token", "fresh-refresh-token"), jsonHeaders]
    );
    mock.onGet("/protected").reply(401, { errors: [{ code: "unauthorized" }] });

    await expect(sdk.httpClient.get("/protected")).rejects.toMatchObject({ status: 401 });
    expect(mock.history.get.length).toBe(2);
  });

  it("integration SDK: rejects all waiting requests when the client_credentials fallback fails too", async () => {
    const { sdk, tokenUrl, mock } = createIntegrationSdk();
    mock.onPost(tokenUrl).reply(401, authErrorBody, jsonHeaders);
    mock.onGet("/protected").reply(401, { errors: [{ code: "unauthorized" }] });

    const results = await Promise.allSettled([
      sdk.httpClient.get("/protected"),
      sdk.httpClient.get("/protected"),
    ]);

    expect(results.map((r) => r.status)).toEqual(["rejected", "rejected"]);
    // Bounded: no request is re-issued endlessly.
    expect(mock.history.get.length).toBeLessThanOrEqual(2);
    expect(mock.history.post.length).toBeLessThanOrEqual(4);
  });

  it("integration SDK: a 401 with an integ token without refresh_token fetches a new integ grant (not public-read)", async () => {
    const { sdk, tokenStore, tokenUrl, mock } = createIntegrationSdk();
    const { refresh_token, ...withoutRefresh } = integToken("stale-access-token", "unused");
    tokenStore.setToken(withoutRefresh as any);
    const grants: Record<string, string>[] = [];
    mock.onPost(tokenUrl).reply((config) => {
      grants.push(parseForm(config.data));
      return [200, integToken("fresh-access-token", "fresh-refresh-token"), jsonHeaders];
    });
    mock.onGet("/protected").reply((config) =>
      String(config.headers.Authorization).endsWith("fresh-access-token")
        ? [200, { data: { id: "ok" } }]
        : [401, { errors: [{ code: "unauthorized" }] }]
    );

    await expect(sdk.httpClient.get("/protected")).resolves.toMatchObject({ status: 200 });
    expect(grants).toEqual([
      {
        client_id: "integ-client-id",
        client_secret: "integ-client-secret",
        grant_type: "client_credentials",
        scope: "integ",
      },
    ]);
  });

  it("marketplace SDK: a rejected refresh of a user token still surfaces as 401 (no client_credentials fallback)", async () => {
    const tokenStore = new MemoryStore();
    tokenStore.setToken({
      access_token: "expired-user-token",
      token_type: "bearer",
      scope: "user",
      refresh_token: "revoked-refresh-token",
      expires_in: 86400,
    } as any);
    const sdk = new SharetribeSdk({
      clientId: "test-client-id",
      baseUrl: "https://flex-api.example.com",
      tokenStore,
    } as any);
    const tokenUrl = `${sdk.apisConfigs.auth(sdk.sdkConfig).baseUrl}/token`;
    const mock = new FetchMockAdapter(sdk.httpClient);
    const grants: Record<string, string>[] = [];
    mock.onPost(tokenUrl).reply((config) => {
      grants.push(parseForm(config.data));
      return [401, authErrorBody, jsonHeaders];
    });
    mock.onGet("/protected").reply(401, { errors: [{ code: "unauthorized" }] });

    await expect(sdk.httpClient.get("/protected")).rejects.toMatchObject({ status: 401 });
    expect(grants.map((g) => g.grant_type)).toEqual(["refresh_token"]);
    expect(await tokenStore.getToken()).toBeNull();
  });
});

/**
 * Regression: the failure handler refreshes on 401 *and* 403, but only a 401
 * from the token endpoint itself used to end the flow. A 403 there made the
 * SDK request a token to be allowed to request a token: endlessly for client
 * credentials, and as a deadlock (the refresh waiting for itself) when a
 * refresh token was stored.
 *
 * Error bodies are mocked as text, the way the fetch transport delivers them.
 */
describe("token endpoint failures end the request", () => {
  // Keeps a regression from running forever: past the cap the mocked token
  // endpoint answers 500, which the SDK never answers with another token call.
  const TOKEN_CALL_CAP = 10;
  const jsonHeaders = { "content-type": "application/json" };
  const forbiddenToken = { error: "forbidden" };
  const forbiddenRoute = { errors: [{ code: "forbidden", detail: "missing rights" }] };

  const userToken = {
    access_token: "user-access-token",
    token_type: "bearer",
    scope: "user",
    refresh_token: "user-refresh-token",
    expires_in: 86400,
  };
  const anonymousToken = {
    access_token: "anonymous-access-token",
    token_type: "bearer",
    scope: "public-read",
    expires_in: 86400,
  };

  const setup = (Sdk: typeof SharetribeSdk | typeof IntegrationSdk, storedToken?: object) => {
    const tokenStore = new MemoryStore();
    if (storedToken) {
      tokenStore.setToken(storedToken as any);
    }
    const sdk = new Sdk({
      clientId: "test-client-id",
      clientSecret: "test-client-secret",
      baseUrl: "https://flex-api.example.com",
      tokenStore,
    } as any);
    const tokenUrl = `${sdk.apisConfigs.auth(sdk.sdkConfig as any).baseUrl}/token`;
    const mock = new FetchMockAdapter(sdk.httpClient);
    const replyToTokenCalls = (
      status: number,
      body: object | string = forbiddenToken,
      headers: Record<string, string> = jsonHeaders
    ) =>
      mock.onPost(tokenUrl).reply(() =>
        mock.history.post.length > TOKEN_CALL_CAP
          ? [500, "{}", jsonHeaders]
          : [status, typeof body === "string" ? body : JSON.stringify(body), headers]
      );
    return { sdk, tokenStore, tokenUrl, mock, replyToTokenCalls };
  };

  const settle = async (request: Promise<unknown>) => {
    let timer: NodeJS.Timeout;
    const deadline = new Promise((resolve) => {
      timer = setTimeout(() => resolve({ status: "never settled" }), 4000);
    });
    const outcome = request.then(
      () => ({ status: "fulfilled" }),
      (error) => ({
        status: error.status,
        statusText: error.statusText,
        message: error.message,
        data: error.data,
      })
    );
    return Promise.race([outcome, deadline]).finally(() => clearTimeout(timer));
  };

  beforeEach(() => {
    jest.spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it.each([
    ["marketplace", SharetribeSdk],
    ["integration", IntegrationSdk],
  ])("%s SDK: 403 without a stored token asks for a token once", async (_name, Sdk) => {
    const { sdk, tokenStore, mock, replyToTokenCalls } = setup(Sdk);
    replyToTokenCalls(403);
    mock.onGet("/route").reply(200, "{}", jsonHeaders);

    expect(await settle(sdk.httpClient.get("/route"))).toMatchObject({ status: 403, data: forbiddenToken });
    expect(mock.history.post).toHaveLength(1);
    expect(mock.history.get).toHaveLength(0);
    expect(await tokenStore.getToken()).toBeNull();
  });

  it.each([
    ["empty JSON", "application/json", ""],
    ["broken JSON", "application/json", "<html>blocked</html>"],
    ["empty transit", "application/transit+json", ""],
    ["broken transit", "application/transit+json", "<html>blocked</html>"],
  ])("403 with an unreadable body (%s) still surfaces the 403", async (_name, contentType, body) => {
    for (const token of [undefined, userToken]) {
      const { sdk, mock, replyToTokenCalls } = setup(SharetribeSdk, token);
      replyToTokenCalls(403, body, { "content-type": contentType });
      mock.onGet("/route").reply(401, "");

      expect(await settle(sdk.httpClient.get("/route"))).toMatchObject({ status: 403, data: body });
      expect(mock.history.post).toHaveLength(1);
    }
  });

  it("marketplace SDK: 403 while renewing an anonymous token asks for a token once", async () => {
    const { sdk, mock, replyToTokenCalls } = setup(SharetribeSdk, anonymousToken);
    replyToTokenCalls(403);
    mock.onGet("/route").reply(401, "");

    expect(await settle(sdk.httpClient.get("/route"))).toMatchObject({ status: 403, data: forbiddenToken });
    expect(mock.history.post).toHaveLength(1);
    expect(mock.history.get).toHaveLength(1);
  });

  it("marketplace SDK: 403 on a user token refresh rejects all waiting requests and keeps the session", async () => {
    const { sdk, tokenStore, mock, replyToTokenCalls } = setup(SharetribeSdk, userToken);
    replyToTokenCalls(403);
    mock.onGet("/route").reply(401, "");

    const outcomes = await Promise.all([
      settle(sdk.httpClient.get("/route")),
      settle(sdk.httpClient.get("/route")),
    ]);

    expect(outcomes).toEqual([
      expect.objectContaining({ status: 403, data: forbiddenToken }),
      expect.objectContaining({ status: 403, data: forbiddenToken }),
    ]);
    expect(mock.history.post).toHaveLength(1);
    // Unlike a 401, a 403 does not prove that the refresh token is invalid.
    expect(await tokenStore.getToken()).toEqual(userToken);

    // The refresh lock is released: a later request can refresh again.
    replyToTokenCalls(200, { ...userToken, access_token: "fresh-access-token" });
    mock.onGet("/route").reply((config) =>
      String(config.headers?.Authorization).endsWith("fresh-access-token")
        ? [200, "{}", jsonHeaders]
        : [401, ""]
    );
    expect(await settle(sdk.httpClient.get("/route"))).toEqual({ status: "fulfilled" });
  });

  it("integration SDK: 403 on refresh and on the client_credentials fallback ends after both", async () => {
    const { sdk, tokenStore, mock, replyToTokenCalls } = setup(IntegrationSdk, { ...userToken, scope: "integ" });
    replyToTokenCalls(403);
    mock.onGet("/route").reply(401, "");

    expect(await settle(sdk.httpClient.get("/route"))).toMatchObject({ status: 403, data: forbiddenToken });
    expect(mock.history.post).toHaveLength(2);
    expect(mock.history.get).toHaveLength(1);
    // The rejected token is dropped before the fallback.
    expect(await tokenStore.getToken()).toBeNull();
  });

  it("marketplace SDK: 403 on a login leaves the stored session alone", async () => {
    const { sdk, tokenStore, mock, replyToTokenCalls } = setup(SharetribeSdk, userToken);
    replyToTokenCalls(403);

    const login = sdk.auth.token({
      client_id: "test-client-id",
      grant_type: "password",
      username: "someone",
      password: "secret",
      scope: "user",
    } as any);

    expect(await settle(login)).toMatchObject({ status: 403, data: forbiddenToken });
    expect(mock.history.post).toHaveLength(1);
    expect(await tokenStore.getToken()).toEqual(userToken);
  });

  it.each([
    ["anonymous", anonymousToken],
    ["user", userToken],
  ])("403 on a normal route renews the %s token once, then surfaces the route's own error", async (_name, token) => {
    const { sdk, mock, replyToTokenCalls } = setup(SharetribeSdk, token);
    replyToTokenCalls(200, { ...token, access_token: "fresh-access-token" });
    mock.onGet("/route").reply(403, JSON.stringify(forbiddenRoute), jsonHeaders);

    expect(await settle(sdk.httpClient.get("/route"))).toMatchObject({
      status: 403,
      data: forbiddenRoute,
      message: expect.stringContaining("missing rights"),
    });
    expect(mock.history.post).toHaveLength(1);
    expect(mock.history.get).toHaveLength(2);
  });

  it("a 401 from another auth route still renews the token and retries", async () => {
    const { sdk, tokenUrl, mock, replyToTokenCalls } = setup(SharetribeSdk, userToken);
    const revokeUrl = tokenUrl.replace(/\/token$/, "/revoke");
    replyToTokenCalls(200, { ...userToken, access_token: "fresh-access-token" });
    mock.onPost(revokeUrl).replyOnce(401, "");
    mock.onPost(revokeUrl).replyOnce(200, "{}", jsonHeaders);

    expect(await settle(sdk.auth.revoke("user-refresh-token"))).toEqual({ status: "fulfilled" });
    expect(mock.history.post.map((config) => config.url)).toEqual([revokeUrl, tokenUrl, revokeUrl]);
  });

  it.each([
    ["without a token", undefined],
    ["with a user token", userToken],
  ])("429 and 500 from the token endpoint are not repeated (%s)", async (_name, token) => {
    for (const status of [429, 500]) {
      const { sdk, mock, replyToTokenCalls } = setup(SharetribeSdk, token);
      sdk.httpClient.defaults.retries = 3;
      replyToTokenCalls(status);
      mock.onGet("/route").reply(401, "");

      expect(await settle(sdk.httpClient.get("/route"))).toMatchObject({ status, data: forbiddenToken });
      expect(mock.history.post).toHaveLength(1);
    }
  });

  it.each([
    ["JSON", "application/json", '{"errors":[{"code":"not-found","detail":"no such listing"}]}'],
    ["transit", "application/transit+json", '["^ ","~:errors",[["^ ","~:code","not-found","~:detail","no such listing"]]]'],
  ])("parses the %s text of an error response", async (_name, contentType, text) => {
    const { sdk, mock } = setup(SharetribeSdk, userToken);
    mock.onGet("/route").reply(404, text, { "content-type": contentType });

    expect(await settle(sdk.httpClient.get("/route"))).toMatchObject({
      status: 404,
      data: { errors: [{ code: "not-found", detail: "no such listing" }] },
      message: expect.stringContaining("not-found - no such listing"),
    });
  });

  it("a route that still fails after the transport retries keeps its response body", async () => {
    const { sdk, mock } = setup(SharetribeSdk, userToken);
    sdk.httpClient.defaults.retries = 3;
    const body = { errors: [{ code: "internal", detail: "boom" }] };
    mock.onGet("/route").reply(500, JSON.stringify(body), jsonHeaders);

    expect(await settle(sdk.httpClient.get("/route"))).toMatchObject({ status: 500, data: body });
    expect(mock.history.get).toHaveLength(4);
    expect(mock.history.post).toHaveLength(0);
  });

  it("a network error at the token endpoint ends after the three transport retries", async () => {
    const { sdk, tokenUrl, mock } = setup(SharetribeSdk);
    sdk.httpClient.defaults.retries = 3;
    mock.onPost(tokenUrl).networkError();

    expect(await settle(sdk.httpClient.get("/route"))).toMatchObject({
      message: "Network Error",
      statusText: "ERR_NETWORK",
    });
    expect(mock.history.post).toHaveLength(4);
  });
});
