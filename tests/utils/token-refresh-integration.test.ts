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

  it.each([401, 400])(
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
  });
});
