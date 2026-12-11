import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { createOfflineTestHarness } from "../../../scripts/lib/workerTestHarness.mjs";
import { sha256Base64Url } from "../src/oauth.js";

const REDIRECT_URI = "https://client.test/callback";
const VERIFIER = "runtime-verifier-0123456789-0123456789-0123456789";

describe("blooio-mcp worker runtime: real Miniflare KV OAuth & proxied outbound fetch", () => {
  let server;
  let mcpWorker;
  let mcpEnv;

  before(async () => {
    server = createOfflineTestHarness({
      workers: [
        {
          configPath: "apps/mcp/wrangler.toml",
          vars: {
            ENVIRONMENT: "test",
            PUBLIC_URL: "https://mcp.blooio.com",
            UPSTREAM_BASE_URL: "https://upstream-api.test/v4",
            BLOOIO_OAUTH_CLIENT_ID: "bloapp_mcp_test",
          },
          secrets: {
            BLOOIO_OAUTH_CLIENT_SECRET: "blosec_mcp_test",
          },
        },
      ],
    });
    await server.listen();
    mcpWorker = server.getWorker("blooio-mcp");
    mcpEnv = await mcpWorker.getEnv();
  });

  after(async () => {
    await server?.close();
  });

  test("completes OAuth registration, PKCE handoff, real KV storage, and MCP tools/call", async (t) => {
    const upstreamCalls = [];
    t.mock.method(globalThis, "fetch", async (input, init = {}) => {
      const req = new Request(input, init);
      const url = new URL(req.url);
      upstreamCalls.push({ url: url.href, method: req.method });

      if (url.origin === "https://upstream-api.test" && url.pathname === "/oauth/token") {
        return Response.json({
          access_token: "blo_at_rt_1",
          refresh_token: "blo_rt_rt_1",
          expires_in: 3600,
          scope: "messages:read",
        });
      }
      if (url.origin === "https://upstream-api.test" && url.pathname === "/v4/me") {
        return Response.json({
          data: { organization_id: "org_rt", organization: { name: "Runtime Co" } },
        });
      }
      if (url.origin === "https://upstream-api.test" && url.pathname === "/v4/chats/chat_rt") {
        assert.equal(req.headers.get("authorization"), "Bearer blo_at_rt_1");
        assert.equal(req.headers.get("x-organization-id"), "org_rt");
        return Response.json({ data: { id: "chat_rt", state: "open" } });
      }
      throw new Error(`Unexpected outbound fetch: ${req.method} ${req.url}`);
    });

    // 1. Dynamic client registration persists into real Miniflare OAUTH_STORAGE KV.
    const regRes = await mcpWorker.fetch("https://mcp.blooio.com/oauth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: "Runtime Client", redirect_uris: [REDIRECT_URI] }),
    });
    assert.equal(regRes.status, 201);
    const client = await regRes.json();
    const storedClient = await mcpEnv.OAUTH_STORAGE.get(`client:${client.client_id}`, "json");
    assert.equal(storedClient.client_name, "Runtime Client");

    // 2. Authorize POST stores pending state in KV and sets the CSRF cookie.
    const params = new URLSearchParams({
      response_type: "code",
      client_id: client.client_id,
      redirect_uri: REDIRECT_URI,
      state: "client-state-rt",
      code_challenge: await sha256Base64Url(VERIFIER),
      code_challenge_method: "S256",
    });
    const handoff = await mcpWorker.fetch("https://mcp.blooio.com/oauth/authorize", {
      method: "POST",
      body: params,
      redirect: "manual",
    });
    assert.equal(handoff.status, 302);
    const upstreamRedirect = new URL(handoff.headers.get("location"));
    const cookie = handoff.headers.get("set-cookie").split(";")[0];

    // 3. Callback exchanges code against mocked upstream-api.test and redirects with client auth code.
    const callback = await mcpWorker.fetch(
      `https://mcp.blooio.com/oauth/callback?code=blo_ac_rt&state=${upstreamRedirect.searchParams.get("state")}`,
      { headers: { cookie }, redirect: "manual" },
    );
    assert.equal(callback.status, 302);
    const clientRedirect = new URL(callback.headers.get("location"));
    assert.equal(clientRedirect.searchParams.get("state"), "client-state-rt");

    // 4. Token endpoint verifies PKCE verifier and issues org-pinned token.
    const tokenRes = await mcpWorker.fetch("https://mcp.blooio.com/oauth/token", {
      method: "POST",
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: clientRedirect.searchParams.get("code"),
        client_id: client.client_id,
        redirect_uri: REDIRECT_URI,
        code_verifier: VERIFIER,
      }),
    });
    assert.equal(tokenRes.status, 200);
    const tokens = await tokenRes.json();
    assert.equal(tokens.access_token, "bmcp_org_rt.blo_at_rt_1");

    // 5. MCP JSON-RPC call routes through the Worker bundle to mocked upstream /v4/chats/chat_rt.
    const rpcRes = await mcpWorker.fetch("https://mcp.blooio.com/v4", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${tokens.access_token}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "get_chat", arguments: { chat_id: "chat_rt" } },
      }),
    });
    assert.equal(rpcRes.status, 200);
    const rpcBody = await rpcRes.json();
    assert.deepEqual(JSON.parse(rpcBody.result.content[0].text), {
      data: { id: "chat_rt", state: "open" },
    });
    assert.ok(upstreamCalls.some((c) => c.url.endsWith("/v4/chats/chat_rt")));
  });
});
