import { afterEach, describe, expect, it, vi } from "vitest";
import type { Entity } from "forward-core";
import { ServerSource } from "./server-source.js";

/** A stub server: GET /infra returns the current entities; PUT /entities/:id stores one. */
function stubServer() {
  const entities: unknown[] = [];
  let infraReads = 0;
  const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    if (method === "GET" && url.pathname.endsWith("/infra")) {
      infraReads++;
      const body = { nodes: [], edges: [], flows: [], entities: [...entities], relations: [] };
      return new Response(JSON.stringify(body), { status: 200 });
    }
    if (method === "PUT" && url.pathname.includes("/entities/")) {
      entities.push(JSON.parse(String(init?.body)));
      return new Response(null, { status: 204 });
    }
    return new Response(JSON.stringify({ message: `unexpected ${method} ${url.pathname}` }), { status: 404 });
  });
  return { fetch, reads: () => infraReads };
}

const entity: Entity = {
  id: "entity_orders",
  name: "orders",
  fields: [{ name: "id", type: "uuid", keys: ["PK"] }],
  description: "",
  x: 0,
  y: 0,
  updatedAt: new Date().toISOString(),
} as Entity;

describe("ServerSource shared /infra read", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("serves the infra and entity loops from one request, but never reuses a read from before its own write", async () => {
    const server = stubServer();
    vi.stubGlobal("fetch", server.fetch);
    const source = new ServerSource("http://127.0.0.1:4747", "p1", async () => "token", 60_000);
    const read = () => (source as unknown as { fetchInfra(): Promise<unknown> }).fetchInfra();
    const entities = async () => {
      const cfg = await (source as unknown as { cfg(): Promise<unknown> }).cfg();
      const bundle = await (source as unknown as { fetchInfraBundle(c: unknown): Promise<{ entities: Entity[] }> }).fetchInfraBundle(cfg);
      return bundle.entities.map((e) => e.id);
    };

    await read();
    expect(await entities()).toEqual([]);
    expect(server.reads()).toBe(1); // coalesced within the 100 ms window

    await source.saveEntity(entity);
    // Still inside the window: without the post-write drop this returned the pre-save read.
    expect(await entities()).toEqual(["entity_orders"]);
    expect(server.reads()).toBe(2);
  });
});
