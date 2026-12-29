import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { getDatabaseData } from "../src/lib/database.ts";
import { metadataSchema } from "../src/utils/schemas.ts";
import { getAiChatAnswerMaxLength } from "../src/config/ai-chat-limits.ts";
import {
  assertStructuredBlockMetadataIntegrity,
  bookmarkLimits,
  StructuredMetadataIntegrityError
} from "../src/lib/structured-metadata-integrity.ts";

const aiChatAnswerMaxLength = getAiChatAnswerMaxLength();

function expectIntegrityFailure(type, metadata, expectedPath) {
  assert.throws(
    () => assertStructuredBlockMetadataIntegrity(type, metadata),
    (error) => error instanceof StructuredMetadataIntegrityError && error.path === expectedPath
  );
}


test("non-structured metadata accepts only bounded, known scalar fields", () => {
  assert.doesNotThrow(() => assertStructuredBlockMetadataIntegrity("CODE", {
    textAlign: "center",
    codeLanguage: "typescript"
  }));
  assert.doesNotThrow(() => assertStructuredBlockMetadataIntegrity("CALLOUT", {
    calloutType: "warning",
    textAlign: "right"
  }));
  expectIntegrityFailure("CODE", {
    junk: { nested: { payload: "x" } }
  }, "metadata.junk");
  expectIntegrityFailure("MARKDOWN", {
    table: { rows: [["hidden structured payload"]] }
  }, "metadata.table");
});

test("structured metadata rejects unknown fields at every validated object boundary", () => {
  expectIntegrityFailure("TABLE", {
    table: { rows: [["ok"]], headerRow: false, headerColumn: false, junk: "x" }
  }, "metadata.table.junk");
  expectIntegrityFailure("KANBAN", {
    kanban: {
      title: "Board",
      columns: [{ id: "todo", title: "Todo", color: "gray", cards: [], junk: true }]
    }
  }, "metadata.kanban.columns[0].junk");
  expectIntegrityFailure("DATABASE", {
    database: {
      properties: [{ id: "title", name: "Name", type: "title", options: [] }],
      rows: [{ id: "row-1", values: { title: "ok", junk: "hidden" } }],
      views: []
    }
  }, "metadata.database.rows[0].values.junk");
  expectIntegrityFailure("TREEVIEW", {
    treeView: {
      title: "Outline",
      nodes: [{ id: "root", parentId: null, title: "Root", note: "", expanded: true, junk: true }]
    }
  }, "metadata.treeView.nodes[0].junk");
});

test("metadata envelope rejects dangerous keys, excessive depth, and oversized payloads", () => {
  const dangerous = JSON.parse('{"__proto__":{"polluted":true}}');
  assert.equal(metadataSchema.safeParse(dangerous).success, false);

  let deep = { value: "leaf" };
  for (let index = 0; index < 14; index += 1) deep = { child: deep };
  assert.equal(metadataSchema.safeParse(deep).success, false);

  const oversized = { textAlign: "left", padding: "x".repeat(4 * 1024 * 1024) };
  assert.equal(metadataSchema.safeParse(oversized).success, false);
});

test("metadata keys and dynamic identifiers that could become prototype keys fail closed", () => {
  expectIntegrityFailure("MARKDOWN", JSON.parse('{"__proto__":{"polluted":true}}'), "metadata.__proto__");
  expectIntegrityFailure("DATABASE", {
    database: {
      properties: [{ id: "constructor", name: "Unsafe", type: "text", options: [] }],
      rows: [],
      views: []
    }
  }, "metadata.database.properties[0].id");
});

test("normalized structured metadata remains accepted at exact limits", () => {
  assert.doesNotThrow(() => assertStructuredBlockMetadataIntegrity("TABLE", {
    table: { rows: [["x".repeat(4_000)]], headerRow: true, headerColumn: false }
  }));
  assert.doesNotThrow(() => assertStructuredBlockMetadataIntegrity("KANBAN", {
    kanban: {
      title: "Project board",
      columns: [{
        id: "todo",
        title: "To do",
        color: "gray",
        cards: [{ id: "card-1", title: "Task", description: "", icon: "", color: "default", tags: [] }]
      }]
    }
  }));
  assert.doesNotThrow(() => assertStructuredBlockMetadataIntegrity("DATABASE", {
    database: {
      title: "Database",
      properties: [{ id: "title", name: "Name", type: "title", options: [] }],
      rows: [{ id: "row-1", values: { title: "" } }],
      views: [{
        id: "table-view",
        name: "Table",
        type: "table",
        filters: [],
        sorts: [],
        groupPropertyId: null,
        hiddenPropertyIds: []
      }],
      activeViewId: "table-view"
    }
  }));
  assert.doesNotThrow(() => assertStructuredBlockMetadataIntegrity("TREEVIEW", {
    treeView: {
      title: "Product plan",
      nodes: [
        { id: "root", parentId: null, title: "Root", note: "Overview", expanded: true },
        { id: "child", parentId: "root", title: "Child", note: "Details", expanded: false }
      ]
    }
  }));
  assert.doesNotThrow(() => assertStructuredBlockMetadataIntegrity("ACCORDION", {
    accordion: {
      title: "FAQ",
      showOrder: true,
      items: [{ id: "accordion-1", icon: "icon:document", title: "Question", content: "Answer", open: true }]
    }
  }));
  assert.doesNotThrow(() => assertStructuredBlockMetadataIntegrity("TIMETABLE", {
    timetable: {
      title: "Workday",
      date: "2026-08-01",
      interval: 1,
      entries: [{
        id: "slot-1",
        start: "09:00",
        end: "10:00",
        title: "Planning",
        note: "Bring notes",
        completed: false
      }]
    }
  }));
  assert.doesNotThrow(() => assertStructuredBlockMetadataIntegrity("GANTT", {
    gantt: {
      title: "Project timeline",
      scale: "month",
      viewStart: "2026-08-01",
      showWeekends: true,
      tasks: [{
        id: "task-1",
        title: "Build",
        start: "2026-08-03",
        end: "2026-08-08",
        progress: 55,
        status: "in_progress",
        assignee: "Mina"
      }]
    }
  }));
  assert.doesNotThrow(() => assertStructuredBlockMetadataIntegrity("BOOKMARK", {
    bookmark: {
      title: "Bookmarks",
      view: "gallery",
      maxItems: 50,
      items: [{
        id: "bookmark-1",
        url: "https://example.com/",
        title: "Example",
        description: "",
        imageUrl: "https://example.com/image.png",
        faviconUrl: "https://example.com/favicon.ico",
        siteName: "example.com"
      }]
    }
  }));
  assert.doesNotThrow(() => assertStructuredBlockMetadataIntegrity("AI_CHAT", {
    aiChat: {
      title: "t".repeat(120),
      provider: "chatgpt",
      model: "gpt-test",
      layout: "paginated",
      hideAnswerBorder: true,
      turns: [{
        answeredAt: "2026-07-30T09:28",
        question: "q".repeat(8_000),
        answer: "a".repeat(aiChatAnswerMaxLength)
      }]
    }
  }));
});



test("tree view metadata rejects missing parents, duplicate ids, and hierarchy cycles", () => {
  expectIntegrityFailure("TREEVIEW", {
    treeView: {
      title: "Tree",
      nodes: [{ id: "child", parentId: "missing", title: "Child", note: "", expanded: true }]
    }
  }, "metadata.treeView.nodes.child.parentId");

  expectIntegrityFailure("TREEVIEW", {
    treeView: {
      title: "Tree",
      nodes: [
        { id: "same", parentId: null, title: "One", note: "", expanded: true },
        { id: "same", parentId: null, title: "Two", note: "", expanded: true }
      ]
    }
  }, "metadata.treeView.nodes");

  expectIntegrityFailure("TREEVIEW", {
    treeView: {
      title: "Tree",
      nodes: [
        { id: "a", parentId: "b", title: "A", note: "", expanded: true },
        { id: "b", parentId: "a", title: "B", note: "", expanded: true }
      ]
    }
  }, "metadata.treeView.nodes");
});

test("bookmark metadata validates list column counts from one through five", () => {
  assert.doesNotThrow(() => assertStructuredBlockMetadataIntegrity("BOOKMARK", {
    bookmark: { title: "Bookmarks", view: "list", listColumns: 1, items: [] }
  }));
  assert.doesNotThrow(() => assertStructuredBlockMetadataIntegrity("BOOKMARK", {
    bookmark: { title: "Bookmarks", view: "list", listColumns: 5, items: [] }
  }));
  expectIntegrityFailure("BOOKMARK", {
    bookmark: { title: "Bookmarks", view: "list", listColumns: 0, items: [] }
  }, "metadata.bookmark.listColumns");
  expectIntegrityFailure("BOOKMARK", {
    bookmark: { title: "Bookmarks", view: "list", listColumns: 6, items: [] }
  }, "metadata.bookmark.listColumns");
  expectIntegrityFailure("BOOKMARK", {
    bookmark: { title: "Bookmarks", view: "list", listColumns: 2.5, items: [] }
  }, "metadata.bookmark.listColumns");
});

test("bookmark metadata validates per-block maximum bookmark counts", () => {
  assert.doesNotThrow(() => assertStructuredBlockMetadataIntegrity("BOOKMARK", {
    bookmark: { title: "Bookmarks", view: "gallery", maxItems: 1, items: [] }
  }));
  assert.doesNotThrow(() => assertStructuredBlockMetadataIntegrity("BOOKMARK", {
    bookmark: { title: "Bookmarks", view: "gallery", maxItems: 500, items: [] }
  }));
  expectIntegrityFailure("BOOKMARK", {
    bookmark: { title: "Bookmarks", view: "gallery", maxItems: 0, items: [] }
  }, "metadata.bookmark.maxItems");
  expectIntegrityFailure("BOOKMARK", {
    bookmark: { title: "Bookmarks", view: "gallery", maxItems: 501, items: [] }
  }, "metadata.bookmark.maxItems");
  expectIntegrityFailure("BOOKMARK", {
    bookmark: { title: "Bookmarks", view: "gallery", maxItems: 2.5, items: [] }
  }, "metadata.bookmark.maxItems");
});

test("bookmark metadata validates the block title without normalizing it", () => {
  assert.doesNotThrow(() => assertStructuredBlockMetadataIntegrity("BOOKMARK", {
    bookmark: { title: "x".repeat(120), view: "gallery", items: [] }
  }));
  expectIntegrityFailure("BOOKMARK", {
    bookmark: { title: "x".repeat(121), view: "gallery", items: [] }
  }, "metadata.bookmark.title");
  expectIntegrityFailure("BOOKMARK", {
    bookmark: { title: " leading", view: "gallery", items: [] }
  }, "metadata.bookmark.title");
});

test("bookmark metadata rejects private IP literals in stored page and asset URLs", () => {
  const item = {
    id: "bookmark-private",
    url: "https://example.com/",
    title: "Example",
    description: "",
    imageUrl: "https://example.com/image.png",
    faviconUrl: "https://example.com/favicon.ico",
    siteName: "example.com"
  };
  const metadata = (overrides) => ({ bookmark: { view: "gallery", items: [{ ...item, ...overrides }] } });

  expectIntegrityFailure("BOOKMARK", metadata({ imageUrl: "http://192.168.1.1/admin.png" }), "metadata.bookmark.items[0].imageUrl");
  expectIntegrityFailure("BOOKMARK", metadata({ faviconUrl: "http://[::1]/favicon.ico" }), "metadata.bookmark.items[0].faviconUrl");
  expectIntegrityFailure("BOOKMARK", metadata({ imageUrl: "http://[::ffff:192.168.1.1]/admin.png" }), "metadata.bookmark.items[0].imageUrl");
  expectIntegrityFailure("BOOKMARK", metadata({ url: "http://127.0.0.1/" }), "metadata.bookmark.items[0].url");
  expectIntegrityFailure("BOOKMARK", metadata({ url: "http://[fec0::1]/" }), "metadata.bookmark.items[0].url");
  expectIntegrityFailure("BOOKMARK", metadata({ url: "https://user:pass@example.com/private" }), "metadata.bookmark.items[0].url");
  expectIntegrityFailure("BOOKMARK", metadata({ url: "javascript://user:pass@example.com/%0Aalert(1)" }), "metadata.bookmark.items[0].url");
  assert.doesNotThrow(() => assertStructuredBlockMetadataIntegrity("BOOKMARK", metadata({ imageUrl: "https://cdn.example.com/image.png" })));
  assert.doesNotThrow(() => assertStructuredBlockMetadataIntegrity("BOOKMARK", metadata({ imageUrl: "http://[::ffff:808:808]/image.png" })));
});

test("JSON text metadata is decoded and serialized exactly once", () => {
  const metadata = {
    aiChat: {
      provider: "chatgpt",
      model: "gpt-test",
      answeredAt: "2026-07-30T09:28",
      question: "Question",
      answer: "Answer"
    }
  };
  const encoded = JSON.stringify(metadata);
  const validated = assertStructuredBlockMetadataIntegrity("AI_CHAT", encoded);
  assert.deepEqual(validated, metadata);
  assert.equal(JSON.stringify(validated), encoded);
  assert.notEqual(JSON.stringify(validated), JSON.stringify(encoded));
});

test("database fallback views never retain references to missing properties", () => {
  const normalized = getDatabaseData({ database: {} });
  const propertyIds = new Set(normalized.properties.map((property) => property.id));
  for (const view of normalized.views) {
    assert.ok(!view.groupPropertyId || propertyIds.has(view.groupPropertyId));
    assert.ok(view.hiddenPropertyIds.every((propertyId) => propertyIds.has(propertyId)));
  }
  assert.doesNotThrow(() => assertStructuredBlockMetadataIntegrity("DATABASE", { database: normalized }));
});

test("database identifiers that normalizers would trim are rejected before references can be lost", () => {
  expectIntegrityFailure("DATABASE", {
    database: {
      properties: [
        { id: "title", name: "Name", type: "title", options: [] },
        { id: " status ", name: "Status", type: "text", options: [] }
      ],
      rows: [{ id: "row-1", values: { title: "Task", " status ": "KEEP-ME" } }],
      views: []
    }
  }, "metadata.database.properties[1].id");
});

test("database duplicate-id repair keeps its distinguishing suffix inside the id limit", () => {
  const longId = "p".repeat(64);
  const normalized = getDatabaseData({
    database: {
      properties: [{
        id: longId,
        name: "Long property",
        type: "select",
        options: [
          { id: longId, name: "First", color: "gray" },
          { id: longId, name: "Second", color: "blue" }
        ]
      }],
      rows: [],
      views: []
    }
  });
  const normalizedProperty = normalized.properties.find((property) => property.id === longId);
  assert.ok(normalizedProperty);
  const optionIds = normalizedProperty.options.map((option) => option.id);
  assert.equal(optionIds.length, 2);
  assert.equal(optionIds[0], longId);
  assert.equal(optionIds[1].length, 64);
  assert.match(optionIds[1], /-1$/);
  assert.notEqual(optionIds[0], optionIds[1]);
});

test("AI metadata that the old save path silently truncated is rejected atomically", () => {
  expectIntegrityFailure("AI_CHAT", {
    aiChat: { provider: "chatgpt", model: "", answeredAt: "", question: "", answer: "a".repeat(aiChatAnswerMaxLength + 1) }
  }, "metadata.aiChat.answer");
});

test("multi-turn AI metadata enforces title, turn, and per-turn limits", () => {
  expectIntegrityFailure("AI_CHAT", {
    aiChat: {
      title: "t".repeat(121),
      provider: "chatgpt",
      model: "",
      turns: [{ answeredAt: "", question: "", answer: "" }]
    }
  }, "metadata.aiChat.title");

  expectIntegrityFailure("AI_CHAT", {
    aiChat: {
      title: "",
      provider: "chatgpt",
      model: "",
      turns: Array.from({ length: 51 }, () => ({ answeredAt: "", question: "", answer: "" }))
    }
  }, "metadata.aiChat.turns");

  expectIntegrityFailure("AI_CHAT", {
    aiChat: {
      title: "",
      provider: "chatgpt",
      model: "",
      turns: [{ answeredAt: "", question: "", answer: "a".repeat(aiChatAnswerMaxLength + 1) }]
    }
  }, "metadata.aiChat.turns[0].answer");
});

test("AI chat display layout is losslessly validated while legacy single-turn metadata remains compatible", () => {
  assert.doesNotThrow(() => assertStructuredBlockMetadataIntegrity("AI_CHAT", {
    aiChat: {
      provider: "chatgpt",
      model: "",
      layout: "stacked",
      turns: [{ answeredAt: "", question: "Question", answer: "Answer" }]
    }
  }));
  assert.doesNotThrow(() => assertStructuredBlockMetadataIntegrity("AI_CHAT", {
    aiChat: {
      provider: "gemini",
      model: "Gemini Test",
      layout: "paginated",
      answeredAt: "2026-08-25T15:28",
      question: "Legacy question",
      answer: "Legacy answer"
    }
  }));
  expectIntegrityFailure("AI_CHAT", {
    aiChat: {
      provider: "chatgpt",
      model: "",
      layout: "carousel",
      turns: [{ answeredAt: "", question: "Question", answer: "Answer" }]
    }
  }, "metadata.aiChat.layout");

  assert.doesNotThrow(() => assertStructuredBlockMetadataIntegrity("AI_CHAT", {
    aiChat: {
      provider: "chatgpt",
      model: "",
      hideAnswerBorder: true,
      turns: [{ answeredAt: "", question: "Question", answer: "Answer" }]
    }
  }));
  expectIntegrityFailure("AI_CHAT", {
    aiChat: {
      provider: "chatgpt",
      model: "",
      hideAnswerBorder: "true",
      turns: [{ answeredAt: "", question: "Question", answer: "Answer" }]
    }
  }, "metadata.aiChat.hideAnswerBorder");
});


test("collection overflows that editor normalizers would discard fail closed", () => {
  expectIntegrityFailure("TABLE", {
    table: { rows: Array.from({ length: 51 }, () => [""]), headerRow: false, headerColumn: false }
  }, "metadata.table.rows");

  expectIntegrityFailure("KANBAN", {
    kanban: {
      title: "board",
      columns: Array.from({ length: 13 }, (_, index) => ({
        id: `column-${index}`,
        title: "column",
        color: "gray",
        cards: []
      }))
    }
  }, "metadata.kanban.columns");

  expectIntegrityFailure("DATABASE", {
    database: {
      properties: [{ id: "title", name: "Name", type: "title", options: [] }],
      rows: Array.from({ length: 201 }, (_, index) => ({ id: `row-${index}`, values: { title: "" } })),
      views: []
    }
  }, "metadata.database.rows");

  expectIntegrityFailure("TIMETABLE", {
    timetable: {
      title: "Workday",
      date: "2026-08-01",
      interval: 30,
      entries: Array.from({ length: 201 }, (_, index) => ({
        id: `slot-${index}`,
        start: "09:00",
        end: "10:00",
        title: "Task",
        note: "",
        completed: false
      }))
    }
  }, "metadata.timetable.entries");

  expectIntegrityFailure("GANTT", {
    gantt: {
      title: "Timeline",
      scale: "month",
      viewStart: "2026-08-01",
      showWeekends: true,
      tasks: Array.from({ length: 201 }, (_, index) => ({
        id: `task-${index}`,
        title: "Task",
        start: "2026-08-01",
        end: "2026-08-01",
        progress: 0,
        status: "not_started",
        assignee: ""
      }))
    }
  }, "metadata.gantt.tasks");

  expectIntegrityFailure("BOOKMARK", {
    bookmark: {
      view: "gallery",
      items: Array.from({ length: bookmarkLimits.maxMaxItems + 1 }, (_, index) => ({
        id: `bookmark-${index}`,
        url: `https://example.com/${index}`,
        title: `Example ${index}`,
        description: "",
        imageUrl: "",
        faviconUrl: "",
        siteName: "example.com"
      }))
    }
  }, "metadata.bookmark.items");
});


test("timetable metadata rejects invalid dates, intervals, time ranges, and duplicate IDs", () => {
  const baseEntry = {
    id: "slot-1",
    start: "09:00",
    end: "10:00",
    title: "Task",
    note: "",
    completed: false
  };
  const root = (entries, overrides = {}) => ({
    timetable: {
      title: "Workday",
      date: "2026-08-01",
      interval: 30,
      entries,
      ...overrides
    }
  });

  assert.doesNotThrow(() => assertStructuredBlockMetadataIntegrity("TIMETABLE", root([baseEntry], { interval: 15 })));
  expectIntegrityFailure("TIMETABLE", root([baseEntry], { date: "2026-02-30" }), "metadata.timetable.date");
  expectIntegrityFailure("TIMETABLE", root([baseEntry], { interval: 20 }), "metadata.timetable.interval");
  expectIntegrityFailure("TIMETABLE", root([{ ...baseEntry, start: "9:00" }]), "metadata.timetable.entries[0].start");
  expectIntegrityFailure("TIMETABLE", root([{ ...baseEntry, end: "09:00" }]), "metadata.timetable.entries[0].end");
  expectIntegrityFailure("TIMETABLE", root([baseEntry, { ...baseEntry }]), "metadata.timetable.entries");
});

test("Gantt metadata rejects invalid dates, progress, statuses, and duplicate task IDs", () => {
  const baseTask = {
    id: "task-1",
    title: "Task",
    start: "2026-08-01",
    end: "2026-08-05",
    progress: 25,
    status: "in_progress",
    assignee: ""
  };
  const root = (tasks) => ({
    gantt: {
      title: "Timeline",
      scale: "month",
      viewStart: "2026-08-01",
      showWeekends: true,
      tasks
    }
  });

  expectIntegrityFailure("GANTT", root([{ ...baseTask, start: "2026-02-30" }]), "metadata.gantt.tasks[0].start");
  expectIntegrityFailure("GANTT", root([{ ...baseTask, end: "2026-07-31" }]), "metadata.gantt.tasks[0].end");
  expectIntegrityFailure("GANTT", root([{ ...baseTask, progress: 25.5 }]), "metadata.gantt.tasks[0].progress");
  expectIntegrityFailure("GANTT", root([{ ...baseTask, status: "paused" }]), "metadata.gantt.tasks[0].status");
  expectIntegrityFailure("GANTT", root([baseTask, { ...baseTask }]), "metadata.gantt.tasks");
});

test("save routes preserve authoritative metadata instead of storing normalized projections", async () => {
  const blockRoute = (await readFile(new URL("../src/routes/block.routes.ts", import.meta.url), "utf8")).replace(/\r\n/g, "\n");
  const collaborationRoute = (await readFile(new URL("../src/routes/collaboration.routes.ts", import.meta.url), "utf8")).replace(/\r\n/g, "\n");

  const projection = await readFile(new URL("../src/lib/collaboration-block-content.ts", import.meta.url), "utf8");
  assert.match(collaborationRoute, /import \{ prepareBlockContent \} from "\.\.\/lib\/collaboration-block-content\.js"/);
  for (const [label, source] of [["block", blockRoute], ["collaboration", collaborationRoute + projection]]) {
    assert.doesNotMatch(source, /normalizeBookmarkMetadata\(metadata\)/, `${label} route still stores normalized bookmark metadata`);
    assert.doesNotMatch(source, /normalizeAiChatMetadata\(metadata\)/, `${label} route still stores normalized AI metadata`);
    assert.match(source, /summarizeBookmarkData\(getBookmarkData\(metadata\)\)/);
    assert.match(source, /summarizeAiChatData\(getAiChatData\(metadata\)\)/);
    assert.match(source, /assertLosslessStructuredMetadata/);
  }

  const createStart = blockRoute.indexOf('blockRouter.post("/pages/:pageId/blocks"');
  const createEnd = blockRoute.indexOf('blockRouter.patch("/blocks/:blockId"', createStart);
  const createRoute = blockRoute.slice(createStart, createEnd);
  assert.ok(
    createRoute.indexOf("assertLosslessStructuredMetadata(body.type, body.metadata)")
      < createRoute.indexOf("INSERT INTO blocks"),
    "direct-create integrity guard must run before the database insert"
  );
  assert.ok(
    blockRoute.includes('if (body.metadata !== undefined) {\n        fields.push("metadata = ?")'),
    "metadata must only be rewritten when the request supplied metadata"
  );
  assert.doesNotMatch(
    blockRoute,
    /body\.metadata !== undefined \|\| \(contentChanged && \(nextType === "BOOKMARK" \|\| nextType === "AI_CHAT"\)\)/,
    "metadata that was read as JSON text must not be serialized again during an unrelated content update"
  );

  const materializeStart = collaborationRoute.indexOf('"/pages/:pageId/collaboration/snapshot"');
  const materializeRoute = collaborationRoute.slice(materializeStart);
  assert.ok(
    materializeRoute.indexOf("assertLosslessStructuredMetadata(block.type, block.metadata)")
      < materializeRoute.indexOf("DELETE FROM blocks"),
    "collaboration integrity guard must run before destructive materialization"
  );
});
