import { isDeepStrictEqual } from "node:util";
import { changedAccordionImages } from "./accordion-image-references.js";
import { parentPort } from "node:worker_threads";
import {
  materializeCollaborationUpdates,
  validateCollaborationCandidate,
  type CollaborationMaterialization
} from "./collaboration-materialization.js";
import { attachmentTombstoneBytes, CollaborationDocumentError } from "./collaboration-document.js";
import { ApiError } from "./http.js";
import { renderBlockHtml } from "./markdown.js";
import { prepareBlockContent } from "./collaboration-block-content.js";
import { addPageBlockUsage, emptyPageResourceUsage } from "./page-resource-limits.js";
import {
  applyValidatedYjsStateUpdate,
  createValidatedYjsStateUpdate,
  InvalidYjsUpdateError
} from "./yjs-validation.js";

// Rendering every block on tiny pages is unnecessary overhead because even worst-case
// syntax-highlighting expansion (<32x) cannot approach the 8 MiB html_cache limit
// until raw markdown + metadata crosses 256 KiB.
const htmlCacheValidationSourceThresholdBytes = 256 * 1024;

function assertCollaborationRenderedPageResourceBudget(blocks: CollaborationMaterialization["blocks"]) {
  let rawSourceBytes = 0;
  for (const block of blocks) {
    rawSourceBytes += Buffer.byteLength(block.markdown, "utf8");
    if (block.metadata !== null) {
      rawSourceBytes += Buffer.byteLength(JSON.stringify(block.metadata), "utf8");
    }
  }
  const usage = emptyPageResourceUsage();
  for (const block of blocks) {
    const htmlCache = rawSourceBytes < htmlCacheValidationSourceThresholdBytes
      ? "" : renderBlockHtml(block.type, block.markdown, block.checked, block.metadata);
    try {
      addPageBlockUsage(usage, {
        markdown: block.markdown,
        metadata: block.metadata,
        htmlCache
      });
    } catch (error) {
      if (error instanceof ApiError) {
        throw new CollaborationDocumentError("INVALID_COLLABORATION_DOCUMENT", error.message);
      }
      throw error;
    }
  }
}

type CollaborationUpdateValidationRequest = {
  id: number;
  kind: "validation";
  currentState: Uint8Array;
  update: Uint8Array;
  maxStateBytes: number;
  includeMaterialization: boolean;
};

type CollaborationHistoryReplayRequest = {
  id: number;
  kind: "history-replay";
  updates: Uint8Array[];
  maxStateBytes: number;
};

type CollaborationHistoryMaterializationRequest = {
  id: number;
  kind: "history-materialization";
  updates: Uint8Array[];
};

type CollaborationWorkerRequest =
  | CollaborationUpdateValidationRequest
  | CollaborationHistoryReplayRequest
  | CollaborationHistoryMaterializationRequest;

type CollaborationUpdateValidationSuccess = {
  id: number;
  kind: "validation";
  ok: true;
  stateUpdate: Uint8Array;
  incrementalUpdate: Uint8Array;
  changed: boolean;
  /** Blocks a merge repair added to hold text a limit would have cut off. */
  relocatedBlocks: number;
  workspaceChange: {
    contentDelta: number;
    nonAttachmentCount: number;
    addedBlockIds: string[];
    repairIds?: string[];
    addedAttachments?: CollaborationMaterialization["blocks"];
  } | null;
  newAccordionImages: string[];
  materialization: CollaborationMaterialization | null;
};

function projectedDocument(document: CollaborationMaterialization) {
  const blocks = document.blocks.map((block) => ({
    ...block,
    markdown: prepareBlockContent(block.type, block.markdown, block.metadata).markdown
  }));
  let bytes = Buffer.byteLength(document.title) + attachmentTombstoneBytes(document.deletedAttachmentIds);
  for (const block of blocks) {
    // Uploads are charged directly in SQL. Mere absence from Yjs never frees
    // space. Credit an explicit deletion only after its SQL checkpoint.
    if (block.type === "ATTACHMENT") continue;
    bytes += 384 + Buffer.byteLength(JSON.stringify(block.markdown));
    if (block.metadata) bytes += Buffer.byteLength(JSON.stringify(JSON.stringify(block.metadata)));
  }
  return { blocks, bytes };
}

type CollaborationHistoryReplaySuccess = {
  id: number;
  kind: "history-replay";
  ok: true;
  stateUpdate: Uint8Array;
};

type CollaborationHistoryMaterializationSuccess = {
  id: number;
  kind: "history-materialization";
  ok: true;
  materialization: CollaborationMaterialization;
};

type CollaborationWorkerFailure = {
  id: number;
  task: CollaborationWorkerRequest["kind"];
  ok: false;
  errorKind: "invalid-yjs" | "invalid-document" | "internal";
  code?: string;
  message: string;
};

const workerParentPort = parentPort;
if (!workerParentPort) throw new Error("Collaboration validation worker requires a parent port");

function toFailure(request: CollaborationWorkerRequest, error: unknown): CollaborationWorkerFailure {
  if (error instanceof InvalidYjsUpdateError) {
    return {
      id: request.id,
      task: request.kind,
      ok: false,
      errorKind: "invalid-yjs",
      message: error.message
    };
  }
  if (error instanceof CollaborationDocumentError) {
    return {
      id: request.id,
      task: request.kind,
      ok: false,
      errorKind: "invalid-document",
      code: error.code,
      message: error.message
    };
  }
  return {
    id: request.id,
    task: request.kind,
    ok: false,
    errorKind: "internal",
    message: error instanceof Error ? error.message : "Collaboration validation failed"
  };
}

workerParentPort.on("message", (request: CollaborationWorkerRequest) => {
  if (request.kind === "history-materialization") {
    try {
      const response: CollaborationHistoryMaterializationSuccess = {
        id: request.id,
        kind: "history-materialization",
        ok: true,
        materialization: materializeCollaborationUpdates(request.updates)
      };
      workerParentPort.postMessage(response);
    } catch (error) {
      workerParentPort.postMessage(toFailure(request, error));
    }
    return;
  }

  if (request.kind === "history-replay") {
    try {
      const stateUpdate = Uint8Array.from(
        createValidatedYjsStateUpdate(request.updates, request.maxStateBytes)
      );
      const response: CollaborationHistoryReplaySuccess = {
        id: request.id,
        kind: "history-replay",
        ok: true,
        stateUpdate
      };
      workerParentPort.postMessage(response, [stateUpdate.buffer]);
    } catch (error) {
      workerParentPort.postMessage(toFailure(request, error));
    }
    return;
  }

  let candidate: ReturnType<typeof applyValidatedYjsStateUpdate> | null = null;
  try {
    candidate = applyValidatedYjsStateUpdate(
      request.currentState,
      request.update,
      request.maxStateBytes
    );
    let materialization: CollaborationMaterialization | null = null;
    let relocatedBlocks = 0;
    let repairIds: string[] | undefined;
    if (candidate.changed || request.includeMaterialization) {
      // A merge of two valid concurrent edits can break a document rule. Repair
      // it inside this update (never on the bootstrap write, which must match
      // the saved page exactly) instead of rejecting this peer forever.
      const validated = validateCollaborationCandidate(candidate, {
        maxStateBytes: request.maxStateBytes,
        allowRepair: !request.includeMaterialization
      });
      candidate = validated.candidate;
      materialization = validated.materialization;
      relocatedBlocks = validated.relocatedBlocks;
      repairIds = validated.repairIds;
    }
    const images = new Set<string>();
    let workspaceChange: CollaborationUpdateValidationSuccess["workspaceChange"] = null;
    if (materialization && !request.includeMaterialization) {
      const projected = projectedDocument(materialization);
      assertCollaborationRenderedPageResourceBudget(projected.blocks);
      const prior = materializeCollaborationUpdates([request.currentState]);
      const previous = new Map(prior.blocks.map((block) => [block.id, block]));
      const addedAttachments: CollaborationMaterialization["blocks"] = [];
      for (const block of materialization.blocks) {
        const previousBlock = previous.get(block.id);
        if (previousBlock && (previousBlock.type === "ATTACHMENT") !== (block.type === "ATTACHMENT")) {
          throw new CollaborationDocumentError(
            "ATTACHMENT_TYPE_IMMUTABLE",
            "Attachment blocks cannot be converted to or from another block type"
          );
        }
        if (block.type === "ATTACHMENT") {
          if (!previousBlock) addedAttachments.push(block);
          else if (block.markdown !== previousBlock.markdown || block.checked !== previousBlock.checked
            || !isDeepStrictEqual(block.metadata, previousBlock.metadata)) {
            throw new CollaborationDocumentError("ATTACHMENT_READ_ONLY", "Attachment content is read-only");
          }
        }
      }
      workspaceChange = {
        contentDelta: projected.bytes - projectedDocument(prior).bytes,
          nonAttachmentCount: projected.blocks.reduce((count, block) => count + Number(block.type !== "ATTACHMENT"), 0),
        repairIds,
        addedBlockIds: materialization.blocks.filter((block) => !previous.has(block.id)).map((block) => block.id),
        ...(addedAttachments.length ? { addedAttachments } : {})
      };
      for (const block of materialization.blocks) {
        for (const image of changedAccordionImages(block.type, block.metadata, previous.get(block.id)?.metadata)) {
          if (!image.startsWith("image:/upload/icons/")) throw new CollaborationDocumentError("INVALID_COLLABORATION_DOCUMENT", "Upload the accordion icon before using it");
          images.add(image);
        }
      }
    }
    const stateUpdate = Uint8Array.from(candidate.stateUpdate);
    const incrementalUpdate = Uint8Array.from(candidate.incrementalUpdate);
    const response: CollaborationUpdateValidationSuccess = {
      id: request.id,
      kind: "validation",
      ok: true,
      stateUpdate,
      incrementalUpdate,
      changed: candidate.changed,
      relocatedBlocks,
      workspaceChange,
      newAccordionImages: [...images],
      materialization: request.includeMaterialization ? materialization : null
    };
    workerParentPort.postMessage(response, [stateUpdate.buffer, incrementalUpdate.buffer]);
  } catch (error) {
    workerParentPort.postMessage(toFailure(request, error));
  } finally {
    candidate?.document.destroy();
  }
});
