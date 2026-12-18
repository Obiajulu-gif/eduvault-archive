import { act, renderHook, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useDraftAutosave } from "../useDraftAutosave";
import { DRAFT_STORAGE_PREFIX } from "@/lib/drafts/draftConflictRecovery";
import { installLocalStorageStub } from "../../../test/mocks/local-storage";

// In-process stand-in for BroadcastChannel so two hook instances can talk.
class FakeChannel {
  static channels = new Set();
  constructor(name) {
    this.name = name;
    this.onmessage = null;
    FakeChannel.channels.add(this);
  }
  postMessage(data) {
    for (const channel of FakeChannel.channels) {
      if (channel !== this && channel.name === this.name) channel.onmessage?.({ data: structuredClone(data) });
    }
  }
  close() {
    FakeChannel.channels.delete(this);
  }
}

const ENDPOINT = "/api/creator/materials/draft";
const base = { title: "Algebra", price: 5 };

function json(status, body) {
  return Promise.resolve({ ok: status >= 200 && status < 300, status, json: async () => body });
}

function useDraftHarness(initial, options = {}) {
  const [value, setValue] = useState(initial);
  const draft = useDraftAutosave({
    draftId: "d1",
    value,
    onRestore: setValue,
    debounceMs: 5,
    endpoint: ENDPOINT,
    ...options,
  });
  return { value, setValue, draft };
}

function putBodies(fetchMock) {
  return fetchMock.mock.calls.filter(([, init]) => init?.method === "PUT").map(([, init]) => JSON.parse(init.body));
}

beforeEach(() => {
  installLocalStorageStub();
  FakeChannel.channels.clear();
  vi.stubGlobal("BroadcastChannel", FakeChannel);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("useDraftAutosave multi-tab recovery (#1275)", () => {
  it("sends the base revision and records the server's new revision", async () => {
    const fetchMock = vi.fn((url, init) =>
      init?.method === "PUT" ? json(200, { success: true, revision: 4 }) : json(200, { draft: { value: base, revision: 3 } }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const { result } = renderHook(() => useDraftHarness(base));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    act(() => result.current.setValue({ ...base, title: "Algebra I" }));
    await waitFor(() => expect(result.current.draft.status).toBe("saved"));
    expect(putBodies(fetchMock)[0]).toMatchObject({ draftId: "d1", baseRevision: 3, value: { title: "Algebra I" } });
    const snapshot = JSON.parse(window.localStorage.getItem(`${DRAFT_STORAGE_PREFIX}d1`));
    expect(snapshot).toMatchObject({ revision: 4, value: { title: "Algebra I" }, baseValue: { title: "Algebra I" } });
  });

  it("auto-merges a non-overlapping edit from another tab after a 409 and retries", async () => {
    let puts = 0;
    const fetchMock = vi.fn((url, init) => {
      if (init?.method !== "PUT") return json(200, { draft: { value: base, revision: 1 } });
      puts += 1;
      if (puts === 1) return json(409, { code: "DRAFT_REVISION_CONFLICT", current: { value: { ...base, price: 9 }, revision: 2 } });
      return json(200, { success: true, revision: 3 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const { result } = renderHook(() => useDraftHarness(base));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    act(() => result.current.setValue({ ...base, title: "Mine" }));
    await waitFor(() => expect(result.current.draft.status).toBe("saved"));

    const bodies = putBodies(fetchMock);
    expect(bodies).toHaveLength(2);
    expect(bodies[1]).toMatchObject({ baseRevision: 2, value: { title: "Mine", price: 9 } });
    expect(result.current.value).toEqual({ title: "Mine", price: 9 });
    expect(result.current.draft.conflict).toBeNull();
  });

  it("surfaces an overlapping edit as a conflict and saves nothing until resolved", async () => {
    let puts = 0;
    const fetchMock = vi.fn((url, init) => {
      if (init?.method !== "PUT") return json(200, { draft: { value: base, revision: 1 } });
      puts += 1;
      if (puts === 1) return json(409, { code: "DRAFT_REVISION_CONFLICT", current: { value: { ...base, title: "Theirs" }, revision: 2 } });
      return json(200, { success: true, revision: 3 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const { result } = renderHook(() => useDraftHarness(base));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    act(() => result.current.setValue({ ...base, title: "Mine" }));
    await waitFor(() => expect(result.current.draft.status).toBe("conflict"));
    expect(result.current.draft.conflict.fields).toEqual(["title"]);

    // Further typing while the conflict is open is kept locally, not saved.
    act(() => result.current.setValue({ ...base, title: "Mine, edited" }));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(putBodies(fetchMock)).toHaveLength(1);

    await act(async () => {
      await result.current.draft.resolveConflict("remote");
    });
    await waitFor(() => expect(result.current.draft.status).toBe("saved"));
    expect(result.current.value).toEqual({ ...base, title: "Theirs" });
    expect(putBodies(fetchMock)[1]).toMatchObject({ baseRevision: 2, value: { title: "Theirs" } });
  });

  it("keeping local changes after a conflict saves them on top of the newer revision", async () => {
    let puts = 0;
    const fetchMock = vi.fn((url, init) => {
      if (init?.method !== "PUT") return json(200, { draft: { value: base, revision: 1 } });
      puts += 1;
      if (puts === 1) return json(409, { current: { value: { title: "Theirs", price: 7 }, revision: 2 } });
      return json(200, { success: true, revision: 3 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const { result } = renderHook(() => useDraftHarness(base));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    act(() => result.current.setValue({ ...base, title: "Mine" }));
    await waitFor(() => expect(result.current.draft.status).toBe("conflict"));
    await act(async () => {
      await result.current.draft.resolveConflict("local");
    });
    await waitFor(() => expect(result.current.draft.status).toBe("saved"));
    // Local title wins; the other tab's non-conflicting price change is kept.
    expect(putBodies(fetchMock)[1]).toMatchObject({ baseRevision: 2, value: { title: "Mine", price: 7 } });
  });

  it("recovers unsaved edits from a crashed tab by merging them onto newer server work", async () => {
    window.localStorage.setItem(
      `${DRAFT_STORAGE_PREFIX}d1`,
      JSON.stringify({ value: { ...base, title: "Unsaved" }, baseValue: base, revision: 1, tabId: "dead-tab" }),
    );
    const fetchMock = vi.fn((url, init) =>
      init?.method === "PUT"
        ? json(200, { success: true, revision: 3 })
        : json(200, { draft: { value: { ...base, price: 12 }, revision: 2 } }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const { result } = renderHook(() => useDraftHarness({}));
    await waitFor(() => expect(result.current.value).toEqual({ title: "Unsaved", price: 12 }));
    await waitFor(() => expect(putBodies(fetchMock)).toHaveLength(1));
    expect(putBodies(fetchMock)[0]).toMatchObject({ baseRevision: 2, value: { title: "Unsaved", price: 12 } });
  });

  it("surfaces a server error without losing the local copy (failure path)", async () => {
    const fetchMock = vi.fn((url, init) =>
      init?.method === "PUT" ? json(500, { error: "boom" }) : json(200, { draft: null }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const { result } = renderHook(() => useDraftHarness(base));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    act(() => result.current.setValue({ ...base, title: "Keep me" }));
    await waitFor(() => expect(result.current.draft.status).toBe("error"));
    const snapshot = JSON.parse(window.localStorage.getItem(`${DRAFT_STORAGE_PREFIX}d1`));
    expect(snapshot.value.title).toBe("Keep me");
  });

  it("an idle tab adopts a newer save announced by another tab", async () => {
    let revision = 1;
    const fetchMock = vi.fn((url, init) => {
      if (init?.method === "PUT") {
        revision += 1;
        return json(200, { success: true, revision });
      }
      return json(200, { draft: { value: base, revision: 1 } });
    });
    vi.stubGlobal("fetch", fetchMock);

    const tabA = renderHook(() => useDraftHarness(base));
    const tabB = renderHook(() => useDraftHarness(base));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

    act(() => tabA.result.current.setValue({ ...base, price: 20 }));
    await waitFor(() => expect(tabA.result.current.draft.status).toBe("saved"));
    await waitFor(() => expect(tabB.result.current.value).toEqual({ ...base, price: 20 }));
    // Adopting the other tab's save must not echo a save back.
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(putBodies(fetchMock)).toHaveLength(1);
  });

  it("a busy tab with an overlapping edit enters conflict when another tab saves", async () => {
    let revision = 1;
    const fetchMock = vi.fn((url, init) => {
      if (init?.method === "PUT") {
        revision += 1;
        return json(200, { success: true, revision });
      }
      return json(200, { draft: { value: base, revision: 1 } });
    });
    vi.stubGlobal("fetch", fetchMock);

    const tabA = renderHook(() => useDraftHarness(base));
    const tabB = renderHook(() => useDraftHarness(base, { debounceMs: 10_000 }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

    act(() => tabB.result.current.setValue({ ...base, title: "B's title" }));
    act(() => tabA.result.current.setValue({ ...base, title: "A's title" }));
    await waitFor(() => expect(tabA.result.current.draft.status).toBe("saved"));
    await waitFor(() => expect(tabB.result.current.draft.status).toBe("conflict"));
    expect(tabB.result.current.draft.conflict.fields).toEqual(["title"]);
    expect(tabB.result.current.value.title).toBe("B's title");
  });
});
