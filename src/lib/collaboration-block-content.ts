import {
  getBookmarkData,
  summarizeBookmarkData
} from "./bookmark.js";
import { getAiChatData, summarizeAiChatData } from "./ai-chat.js";
import { getAccordionData, summarizeAccordionData } from "./accordion.js";
import { getTreeViewData, summarizeTreeViewData } from "./treeview.js";
import type { BlockRow } from "../types/domain.js";

export function prepareBlockContent(type: BlockRow["type"], markdown: string, metadata: unknown) {
  if (type === "BOOKMARK") {
    return {
      markdown: summarizeBookmarkData(getBookmarkData(metadata)),
      metadata
    };
  }
  if (type === "AI_CHAT") {
    return {
      markdown: summarizeAiChatData(getAiChatData(metadata)),
      metadata
    };
  }
  if (type === "ACCORDION") {
    return {
      markdown: summarizeAccordionData(getAccordionData(metadata)),
      metadata
    };
  }
  if (type === "TREEVIEW") {
    return {
      markdown: summarizeTreeViewData(getTreeViewData(metadata)),
      metadata
    };
  }
  return { markdown, metadata };
}
