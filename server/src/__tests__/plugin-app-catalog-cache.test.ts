import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import { getConnectableAppDefinition, pluginAppSlug, setPluginAppDefinitions } from "@paperclipai/shared";
import {
  invalidatePluginAppCatalogCache,
  loadPluginAppCatalog,
} from "../services/plugin-app-catalog.js";

type MockPluginRow = {
  pluginKey: string;
  status: string;
  manifestJson: Record<string, unknown>;
};

function makeLegacyPluginRow(pluginKey: string, displayName: string): MockPluginRow {
  return {
    pluginKey,
    status: "ready",
    manifestJson: {
      displayName,
      description: `${displayName} tools`,
      capabilities: ["agent.tools.register"],
      tools: [
        {
          name: "ping",
          displayName: "Ping",
          description: "Ping tool",
        },
      ],
    },
  };
}

function createMockDb(loader: () => Promise<MockPluginRow[]>) {
  let queryCount = 0;
  const db = {
    select: () => ({
      from: () => ({
        where: () => {
          queryCount += 1;
          return loader();
        },
      }),
    }),
  } as unknown as Db;
  return {
    db,
    getQueryCount: () => queryCount,
  };
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("loadPluginAppCatalog cache", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    setPluginAppDefinitions([]);
    invalidatePluginAppCatalogCache();
  });

  afterEach(() => {
    vi.useRealTimers();
    setPluginAppDefinitions([]);
    invalidatePluginAppCatalogCache();
  });

  it("coalesces concurrent in-flight loads into a single DB query", async () => {
    const deferred = createDeferred<MockPluginRow[]>();
    const { db, getQueryCount } = createMockDb(() => deferred.promise);

    const p1 = loadPluginAppCatalog(db);
    const p2 = loadPluginAppCatalog(db);
    const p3 = loadPluginAppCatalog(db);

    expect(getQueryCount()).toBe(1);

    deferred.resolve([makeLegacyPluginRow("acme.alpha", "Alpha")]);
    const [c1, c2, c3] = await Promise.all([p1, p2, p3]);

    expect(getQueryCount()).toBe(1);
    expect(c1).toBe(c2);
    expect(c2).toBe(c3);
    expect(c1.definitions.map((d) => d.slug)).toEqual([pluginAppSlug("acme.alpha", "default")]);
  });

  it("serves warm hits within the 30s TTL with zero DB queries and refreshes after TTL expiry", async () => {
    let rows = [makeLegacyPluginRow("acme.alpha", "Alpha")];
    const { db, getQueryCount } = createMockDb(async () => rows);

    const first = await loadPluginAppCatalog(db);
    expect(getQueryCount()).toBe(1);
    expect(first.definitions[0]?.name).toBe("Alpha");

    vi.advanceTimersByTime(29_999);
    const warm = await loadPluginAppCatalog(db);
    expect(getQueryCount()).toBe(1);
    expect(warm).toBe(first);

    rows = [makeLegacyPluginRow("acme.beta", "Beta")];
    vi.advanceTimersByTime(1);
    const refreshed = await loadPluginAppCatalog(db);
    expect(getQueryCount()).toBe(2);
    expect(refreshed.definitions.map((d) => d.slug)).toEqual([pluginAppSlug("acme.beta", "default")]);
  });

  it("invalidates per-Db and globally without affecting unrelated Db caches", async () => {
    let rowsA = [makeLegacyPluginRow("acme.a1", "A1")];
    const mockA = createMockDb(async () => rowsA);
    const mockB = createMockDb(async () => [makeLegacyPluginRow("acme.b1", "B1")]);

    await loadPluginAppCatalog(mockA.db);
    await loadPluginAppCatalog(mockB.db);
    expect(mockA.getQueryCount()).toBe(1);
    expect(mockB.getQueryCount()).toBe(1);

    rowsA = [makeLegacyPluginRow("acme.a2", "A2")];
    invalidatePluginAppCatalogCache(mockA.db);

    const nextA = await loadPluginAppCatalog(mockA.db);
    await loadPluginAppCatalog(mockB.db);
    expect(mockA.getQueryCount()).toBe(2);
    expect(mockB.getQueryCount()).toBe(1);
    expect(nextA.definitions[0]?.name).toBe("A2");

    invalidatePluginAppCatalogCache();
    await loadPluginAppCatalog(mockA.db);
    await loadPluginAppCatalog(mockB.db);
    expect(mockA.getQueryCount()).toBe(3);
    expect(mockB.getQueryCount()).toBe(2);
  });

  it("does not populate stale catalog or clobber shared definitions when invalidated mid-flight", async () => {
    const firstQuery = createDeferred<MockPluginRow[]>();
    const secondQuery = createDeferred<MockPluginRow[]>();
    let call = 0;
    const { db, getQueryCount } = createMockDb(() => {
      call += 1;
      return call === 1 ? firstQuery.promise : secondQuery.promise;
    });

    const stalePromise = loadPluginAppCatalog(db);
    expect(getQueryCount()).toBe(1);

    invalidatePluginAppCatalogCache(db);

    const freshPromise = loadPluginAppCatalog(db);
    expect(getQueryCount()).toBe(2);

    secondQuery.resolve([makeLegacyPluginRow("acme.fresh", "Fresh")]);
    const freshCatalog = await freshPromise;
    expect(freshCatalog.definitions[0]?.name).toBe("Fresh");

    firstQuery.resolve([makeLegacyPluginRow("acme.stale", "Stale")]);
    await stalePromise;

    const cachedAfter = await loadPluginAppCatalog(db);
    expect(getQueryCount()).toBe(2);
    expect(cachedAfter.definitions[0]?.name).toBe("Fresh");
    expect(getConnectableAppDefinition(pluginAppSlug("acme.fresh", "default"))?.name).toBe("Fresh");
    expect(getConnectableAppDefinition(pluginAppSlug("acme.stale", "default"))).toBeNull();
  });

  it("evicts rejected in-flight loads immediately so subsequent calls retry cleanly", async () => {
    let shouldFail = true;
    const { db, getQueryCount } = createMockDb(async () => {
      if (shouldFail) throw new Error("transient db failure");
      return [makeLegacyPluginRow("acme.recovered", "Recovered")];
    });

    await expect(loadPluginAppCatalog(db)).rejects.toThrow("transient db failure");
    expect(getQueryCount()).toBe(1);

    shouldFail = false;
    const recovered = await loadPluginAppCatalog(db);
    expect(getQueryCount()).toBe(2);
    expect(recovered.definitions[0]?.name).toBe("Recovered");
  });

  it("freezes cached catalog and definitions so callers cannot mutate them in-place", async () => {
    const { db } = createMockDb(async () => [makeLegacyPluginRow("acme.frozen", "Frozen")]);
    const catalog = await loadPluginAppCatalog(db);

    expect(Object.isFrozen(catalog)).toBe(true);
    expect(Object.isFrozen(catalog.definitions)).toBe(true);
    expect(Object.isFrozen(catalog.definitions[0])).toBe(true);
    expect(() => {
      (catalog.definitions as unknown[]).push({});
    }).toThrow(TypeError);
    expect(() => {
      (catalog.definitions[0] as { name: string }).name = "Mutated";
    }).toThrow(TypeError);
  });
});
