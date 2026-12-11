import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MetadataService } from "../service/metadata-service.js";
import { SqliteMetadataStore } from "../store/sqlite-adapter.js";
import type { IMetadataStore } from "../store/interface.js";
import { handleV3MetaRoute } from "./v3-meta-router.js";

let store: IMetadataStore;

beforeEach(() => {
  const sqlite = new SqliteMetadataStore(":memory:");
  sqlite.init();
  store = sqlite;
});

afterEach(() => {
  (store as SqliteMetadataStore).close();
});

async function createUser(name: string) {
  const user = await store.createUser({
    username: name,
    auth_provider: "test",
    external_id: name,
    default_key_value: `test-${name}-key`,
    user_type: "normal",
  });
  return { ...user, key: `test-${name}-key` };
}

function callAs(userKey: string) {
  const service = new MetadataService(store, "public-visibility-test");
  return async (path: string, body: unknown) => {
    let result: { status: number; body: unknown } | undefined;
    const req = new IncomingMessage(new Socket());
    req.headers["x-tdai-service-id"] = "public-visibility-test";
    req.headers["x-tdai-user-key"] = userKey;
    const handled = await handleV3MetaRoute(
      req,
      new ServerResponse(req),
      path,
      "POST",
      async <T>() => body as T,
      (_response, status, responseBody) => {
        result = { status, body: responseBody };
      },
      {
        getMetadataService: () => service,
        logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
        getSupportedAgents: () => [],
      },
    );
    expect(handled).toBe(true);
    return result!;
  };
}

async function scenario() {
  const owner = await createUser("pub-owner");
  const outsider = await createUser("pub-outsider");
  const teamA = await store.createTeam({ name: "team-a", owner_user_id: owner.user_id });
  const teamB = await store.createTeam({ name: "team-b", owner_user_id: outsider.user_id });
  const agent = await store.createAgent({
    team_id: teamB.team_id,
    owner_user_id: outsider.user_id,
    name: "team-b-agent",
    visibility: "team",
  });
  return { owner, outsider, teamA, teamB, agent };
}

const ASSET = {
  asset_id: "wiki-public-1",
  asset_type: "llm_wiki",
  name: "共享知识库",
  source_type: "uploaded",
  status: "approved",
};

async function publishAsset(ownerKey: string, teamId: string, ownerId: string) {
  const ownerCall = callAs(ownerKey);
  await ownerCall("/v3/meta/asset/create", {
    ...ASSET,
    team_id: teamId,
    owner_user_id: ownerId,
    visibility: "team",
  });
  return ownerCall("/v3/meta/asset/update", { asset_id: ASSET.asset_id, visibility: "public" });
}

describe("asset public visibility", () => {
  it("keeps team assets hidden from outsiders until made public", async () => {
    const { owner, outsider, teamA } = await scenario();
    const ownerCall = callAs(owner.key);
    await ownerCall("/v3/meta/asset/create", {
      ...ASSET,
      team_id: teamA.team_id,
      owner_user_id: owner.user_id,
      visibility: "team",
    });

    const outsiderCall = callAs(outsider.key);
    expect((await outsiderCall("/v3/meta/asset/get", { asset_id: ASSET.asset_id })).status).toBe(404);
  });

  it("lets an outsider read and bind a public asset but not write it", async () => {
    const { owner, outsider, teamA, teamB, agent } = await scenario();
    expect((await publishAsset(owner.key, teamA.team_id, owner.user_id)).status).toBe(200);

    const outsiderCall = callAs(outsider.key);
    expect((await outsiderCall("/v3/meta/asset/get", { asset_id: ASSET.asset_id })).status).toBe(200);

    const read = await outsiderCall("/v3/meta/acl/check", {
      user_key: outsider.key,
      asset_id: ASSET.asset_id,
      action: "read",
    });
    expect(read.body).toMatchObject({ data: { allowed: true } });

    const write = await outsiderCall("/v3/meta/acl/check", {
      user_key: outsider.key,
      asset_id: ASSET.asset_id,
      action: "write",
    });
    expect(write.body).toMatchObject({ data: { allowed: false } });

    const bind = await outsiderCall("/v3/meta/agent-fixed-asset/set", {
      agent_id: agent.agent_id,
      bindings: [{ asset_id: ASSET.asset_id, asset_type: "llm_wiki", created_by: outsider.user_id }],
    });
    expect(bind.status).toBe(200);

    const list = await outsiderCall("/v3/meta/agent-fixed-asset/list-with-detail", {
      agent_id: agent.agent_id,
      apply_visibility_filter: true,
    });
    const ids = (list.body as { data?: { items?: Array<{ asset_id: string }> } }).data?.items?.map(
      (item) => item.asset_id,
    );
    expect(ids).toContain(ASSET.asset_id);
    expect(teamB.team_id).toBeTruthy();
  });

  it("lists public assets for a team that does not own them", async () => {
    const { owner, outsider, teamA, teamB } = await scenario();
    await publishAsset(owner.key, teamA.team_id, owner.user_id);

    const outsiderCall = callAs(outsider.key);
    const res = await outsiderCall("/v3/meta/asset/list-accessible", {
      user_key: outsider.key,
      team_id: teamB.team_id,
      visibility: ["team", "public"],
      action: "read",
    });
    const ids = (res.body as { data?: { items?: Array<{ asset_id: string }> } }).data?.items?.map(
      (item) => item.asset_id,
    );
    expect(ids).toContain(ASSET.asset_id);
  });
});