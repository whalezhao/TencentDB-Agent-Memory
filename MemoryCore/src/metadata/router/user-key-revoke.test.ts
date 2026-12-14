/**
 * user-key/revoke 软删除行为测试。
 *
 * 背景：2026-12-14 有用户误吊销唯一 user key 后无法登录，旧实现是硬删除
 * （deleteOne），只能靠 Mongo oplog 恢复。现改为 status='revoked' +
 * revoked_at，行和 key_value 保留；认证路径只认 status='active'。
 */
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MetadataService } from "../service/metadata-service.js";
import { SqliteMetadataStore } from "../store/sqlite-adapter.js";
import type { IMetadataStore } from "../store/interface.js";
import { handleV3MetaRoute } from "./v3-meta-router.js";

let store: IMetadataStore;
let service: MetadataService;

beforeEach(() => {
  const sqlite = new SqliteMetadataStore(":memory:");
  sqlite.init();
  store = sqlite;
  service = new MetadataService(store, "user-key-revoke-test");
});

afterEach(() => {
  (store as SqliteMetadataStore).close();
});

async function createUser(name: string, userType: "normal" | "system_admin" = "normal") {
  const user = await store.createUser({
    username: name,
    auth_provider: "test",
    external_id: name,
    default_key_value: `test-${name}-key`,
    user_type: userType,
  });
  return { ...user, key: `test-${name}-key` };
}

function callAs(userKey: string) {
  return async (path: string, body: unknown) => {
    let result: { status: number; body: unknown } | undefined;
    const req = new IncomingMessage(new Socket());
    req.headers["x-tdai-service-id"] = "user-key-revoke-test";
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

type KeyItem = {
  key_id: string;
  user_id: string;
  username?: string | null;
  key_prefix: string;
  status: string;
  is_default: boolean;
  revoked_at?: string | null;
};

async function createKeyAsAdmin(adminKey: string, userId: string) {
  const res = await callAs(adminKey)("/v3/meta/user-key/create", { user_id: userId });
  expect(res.status).toBe(200);
  return (res.body as { data: KeyItem & { key_value: string } }).data;
}

describe("user-key revoke soft delete", () => {
  it("revoked key no longer authenticates but the row and key_value are retained", async () => {
    const admin = await createUser("admin", "system_admin");
    const user = await createUser("alice");
    const created = await createKeyAsAdmin(admin.key, user.user_id);

    const res = await callAs(user.key)("/v3/meta/user-key/revoke", { key_id: created.key_id });
    expect(res.status).toBe(200);

    // 认证路径只认 active：verifyAuth 与 /auth/verify 都应判无效。
    expect(await service.verifyAuth(created.key_value)).toBeNull();
    const verify = await callAs("")("/v3/meta/auth/verify", { user_key: created.key_value });
    expect(verify.status).toBe(200);
    expect((verify.body as { data: { valid: boolean } }).data.valid).toBe(false);

    // 行仍在，status / revoked_at / key_value 都保留。
    const row = await store.getUserKeyById(created.key_id);
    expect(row).not.toBeNull();
    expect(row!.status).toBe("revoked");
    expect(row!.revoked_at).toBeTruthy();
    expect(row!.key_value).toBe(created.key_value);

    // 重复吊销保持旧语义：视为不存在，而不是静默成功。
    const again = await callAs(user.key)("/v3/meta/user-key/revoke", { key_id: created.key_id });
    expect(again.status).toBe(404);

    // 默认 list 不返回 revoked；admin 显式 include_revoked 才可见。
    const selfList = await callAs(user.key)("/v3/meta/user-key/list", {});
    expect(selfList.status).toBe(200);
    const selfItems = (selfList.body as { data: { items: KeyItem[] } }).data.items;
    expect(selfItems.map((k) => k.key_id)).not.toContain(created.key_id);

    const adminList = await callAs(admin.key)("/v3/meta/user-key/list", {
      include_revoked: true,
    });
    expect(adminList.status).toBe(200);
    const adminItems = (adminList.body as { data: { items: KeyItem[] } }).data.items;
    const revoked = adminItems.find((k) => k.key_id === created.key_id);
    expect(revoked).toMatchObject({
      status: "revoked",
      user_id: user.user_id,
      username: "alice",
    });
  });

  it("keeps default-key promotion unchanged when the default key is revoked", async () => {
    const user = await createUser("bob");
    const second = await service.createUserKey(user.user_id, { name: "second" });
    expect(second.key_value).toBeTruthy();

    const before = await store.getDefaultUserKey(user.user_id);
    expect(before!.key_value).toBe(user.key);

    await service.revokeUserKey(before!.key_id);

    const after = await store.getDefaultUserKey(user.user_id);
    expect(after?.key_id).toBe(second.key_id);
    expect(after?.is_default).toBe(true);

    const revokedRow = await store.getUserKeyById(before!.key_id);
    expect(revokedRow!.status).toBe("revoked");
    // 让位后 revoked 行不应还挂着 is_default。
    expect(revokedRow!.is_default).toBe(false);
  });

  it("only admins can list keys across users or include revoked rows", async () => {
    const admin = await createUser("root", "system_admin");
    const alice = await createUser("carol");
    const bob = await createUser("dave");

    // 普通用户不传 user_id 时回落为本人，保持既有自助页行为。
    const ownList = await callAs(alice.key)("/v3/meta/user-key/list", {});
    expect(ownList.status).toBe(200);
    const ownItems = (ownList.body as { data: { items: KeyItem[] } }).data.items;
    expect(ownItems.length).toBeGreaterThan(0);
    expect(ownItems.every((k) => k.user_id === alice.user_id)).toBe(true);

    // 普通用户传 include_revoked 也不生效（只有 admin 能看到已吊销行）。
    const includeRevoked = await callAs(alice.key)("/v3/meta/user-key/list", {
      include_revoked: true,
    });
    expect(includeRevoked.status).toBe(200);
    const stillOwn = (includeRevoked.body as { data: { items: KeyItem[] } }).data.items;
    expect(stillOwn.every((k) => k.status === "active")).toBe(true);

    const all = await callAs(admin.key)("/v3/meta/user-key/list", { include_revoked: true });
    expect(all.status).toBe(200);
    const allItems = (all.body as { data: { items: KeyItem[] } }).data.items;
    const owners = new Set(allItems.map((k) => k.user_id));
    expect(owners).toContain(alice.user_id);
    expect(owners).toContain(bob.user_id);
    expect(allItems.every((k) => k.username)).toBe(true);
    // 任何列表接口都不下发明文 key。
    expect(allItems.every((k) => !("key_value" in k))).toBe(true);
  });
});
