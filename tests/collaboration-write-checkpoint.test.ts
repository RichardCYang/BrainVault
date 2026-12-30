import { describe, expect, it } from "vitest";
import { assessCollaborationWriteCheckpoint, currentCollaborationMaterializationVersion } from "../src/lib/collaboration-protocol.js";

describe("collaboration durable-room freshness checkpoint", () => {
  it("accepts an ordinary write only when the room includes the durable tip", () => {
    expect(assessCollaborationWriteCheckpoint({
      durableUpdateId: 9,
      roomUpdateId: 9,
      snapshot: false,
      snapshotBaseUpdateId: null
    })).toEqual({ accepted: true });

    expect(assessCollaborationWriteCheckpoint({
      durableUpdateId: 10,
      roomUpdateId: 9,
      snapshot: false,
      snapshotBaseUpdateId: null
    })).toEqual({
      accepted: false,
      currentUpdateId: 10,
      reason: "room-stale"
    });
  });

  it("rejects an ABA-style durable-tip replacement even when the row id is unchanged", () => {
    expect(assessCollaborationWriteCheckpoint({
      durableUpdateId: 9,
      durableUpdateHash: "new-payload-hash",
      roomUpdateId: 9,
      roomUpdateHash: "old-payload-hash",
      snapshot: false,
      snapshotBaseUpdateId: null
    })).toEqual({
      accepted: false,
      currentUpdateId: 9,
      reason: "room-stale"
    });

    expect(assessCollaborationWriteCheckpoint({
      durableUpdateId: 9,
      durableUpdateHash: "same-payload-hash",
      roomUpdateId: 9,
      roomUpdateHash: "same-payload-hash",
      snapshot: false,
      snapshotBaseUpdateId: null
    })).toEqual({ accepted: true });
  });

  it("rejects a stale room before considering a client snapshot checkpoint", () => {
    expect(assessCollaborationWriteCheckpoint({
      durableUpdateId: 12,
      roomUpdateId: 11,
      snapshot: true,
      snapshotBaseUpdateId: 11
    })).toEqual({
      accepted: false,
      currentUpdateId: 12,
      reason: "room-stale"
    });
  });

  it("rejects a stale snapshot base without invalidating a fresh room", () => {
    expect(assessCollaborationWriteCheckpoint({
      durableUpdateId: 12,
      roomUpdateId: 12,
      snapshot: true,
      snapshotBaseUpdateId: 11
    })).toEqual({
      accepted: false,
      currentUpdateId: 12,
      reason: "snapshot-base-mismatch"
    });

    expect(assessCollaborationWriteCheckpoint({
      durableUpdateId: 12,
      roomUpdateId: 12,
      snapshot: true,
      snapshotBaseUpdateId: 12,
      materialization: { materializedUpdateId: 12, materializationVersion: currentCollaborationMaterializationVersion }
    })).toEqual({ accepted: true });

    expect(assessCollaborationWriteCheckpoint({
      durableUpdateId: 12,
      roomUpdateId: 12,
      snapshot: true,
      snapshotBaseUpdateId: null
    })).toEqual({
      accepted: false,
      currentUpdateId: 12,
      reason: "snapshot-base-mismatch"
    });
  });

  it.each([
    undefined,
    { materializedUpdateId: 11, materializationVersion: currentCollaborationMaterializationVersion },
    { materializedUpdateId: 12, materializationVersion: 1 }
  ])("defers client compaction without a trusted SQL checkpoint (%j)", (materialization) => {
    expect(assessCollaborationWriteCheckpoint({
      durableUpdateId: 12, roomUpdateId: 12, snapshot: true, snapshotBaseUpdateId: 12, materialization
    })).toEqual({ accepted: false, currentUpdateId: 12, reason: "snapshot-not-materialized" });
  });
});
