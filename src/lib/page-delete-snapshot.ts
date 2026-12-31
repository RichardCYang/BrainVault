import { createHmac, type KeyObject } from "node:crypto";

export type PageDeletionSnapshotPage = {
  id: string;
  parent_page_id: string | null;
  edit_version: number;
  content_version: number;
};

export type PageDeletionSnapshotBlock = {
  id: string;
  page_id: string;
  edit_version: number;
};

export type PageDeletionSnapshotCollectionMembership = {
  page_id: string;
  collection_id: string;
};

export type PageDeletionSnapshotShare = {
  page_id: string;
  user_id: string;
  permission: string;
  generation: string;
};

export type PageDeletionSnapshotCollaborationState = {
  page_id: string;
  document_epoch: string;
};

export type PageDeletionSnapshotCustomIconPublication = {
  page_id: string;
  owner_id: string;
  file_path: string;
};

export type PageDeletionSnapshotNavigationCollapsed = {
  page_id: string;
};

export type PageDeletionSnapshotNavigationOrder = {
  page_id: string;
  sort_order: number;
};

export type PageDeletionSnapshotComment = {
  id: string;
  page_id: string;
  user_id: string;
  edit_version: number;
  body_hash: string;
};

export type PageDeletionSnapshotDeletedComment = {
  id: string;
  page_id: string;
  row_hash: string;
};

export type PageDeletionSnapshotVersionHistory = {
  id: string;
  page_id: string;
  revision: string;
  row_hash: string;
};

export type PageDeletionSnapshotWorkspace = {
  ownerId: string;
  generation: number;
};

function compareText(left: string, right: string) {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function hasPageDeletionMembershipOutsideSubtree(
  pages: readonly Pick<PageDeletionSnapshotPage, "id">[],
  collectionMemberships: readonly PageDeletionSnapshotCollectionMembership[]
) {
  const subtreePageIds = new Set(pages.map((page) => page.id));
  return collectionMemberships.some(
    (membership) =>
      subtreePageIds.has(membership.collection_id)
      && !subtreePageIds.has(membership.page_id)
  );
}

export function hasPageDeletionMembershipOutsideCollectionScope(
  pages: readonly Pick<PageDeletionSnapshotPage, "id">[],
  collectionMemberships: readonly PageDeletionSnapshotCollectionMembership[],
  collectionId: string
) {
  const subtreePageIds = new Set(pages.map((page) => page.id));
  const membershipByPageId = new Map(
    collectionMemberships
      .filter((membership) => subtreePageIds.has(membership.page_id))
      .map((membership) => [membership.page_id, membership.collection_id])
  );
  return pages.some((page) => membershipByPageId.get(page.id) !== collectionId);
}

export function createPageDeletionSnapshot(
  secret: string | KeyObject,
  pages: readonly PageDeletionSnapshotPage[],
  blocks: readonly PageDeletionSnapshotBlock[],
  shares: readonly PageDeletionSnapshotShare[],
  collaborationStates: readonly PageDeletionSnapshotCollaborationState[],
  comments: readonly PageDeletionSnapshotComment[],
  collectionMemberships: readonly PageDeletionSnapshotCollectionMembership[],
  versionHistory: readonly PageDeletionSnapshotVersionHistory[],
  workspace: PageDeletionSnapshotWorkspace,
  customIconPublications: readonly PageDeletionSnapshotCustomIconPublication[] = [],
  ownerNavigationCollapsed: readonly PageDeletionSnapshotNavigationCollapsed[] = [],
  ownerNavigationOrder: readonly PageDeletionSnapshotNavigationOrder[] = [],
  deletedComments: readonly PageDeletionSnapshotDeletedComment[] = []
) {
  if (!workspace?.ownerId || !Number.isSafeInteger(workspace.generation) || workspace.generation < 1) {
    throw new Error("Invalid page deletion workspace generation");
  }
  if (typeof secret === "string" ? secret.length < 32 : (secret?.symmetricKeySize ?? 0) < 32) {
    throw new Error("Invalid page deletion snapshot secret");
  }
  // Delegated admins can preview deletion but cannot read owner-only history.
  // A keyed digest prevents offline guesses of that hidden state. Keep the key
  // stable across instances/restarts and separate this use from other HMACs.
  const hash = createHmac("sha256", secret);
  hash.update("brainvault:page-deletion-snapshot:v1\0");
  // A restore can recreate the same stable page/block/share identifiers and versions.
  // Bind destructive intent to the exact owner workspace generation so a stale
  // collection-admin confirmation cannot delete the newly restored generation.
  hash.update(`workspace\0${workspace.ownerId}\0${workspace.generation}\n`);
  for (const page of [...pages].sort((left, right) => compareText(left.id, right.id))) {
    hash.update(
      `page\0${page.id}\0${page.parent_page_id ?? ""}\0${Number(page.edit_version ?? 1)}\0${Number(page.content_version ?? 1)}\n`
    );
  }
  for (const membership of [...collectionMemberships].sort((left, right) =>
    compareText(left.page_id, right.page_id)
      || compareText(left.collection_id, right.collection_id)
  )) {
    hash.update(`membership\0${membership.page_id}\0${membership.collection_id}\n`);
  }
  for (const block of [...blocks].sort((left, right) => compareText(left.id, right.id))) {
    hash.update(`block\0${block.id}\0${block.page_id}\0${Number(block.edit_version ?? 1)}\n`);
  }
  for (const share of [...shares].sort((left, right) =>
    compareText(left.page_id, right.page_id)
      || compareText(left.user_id, right.user_id)
      || compareText(left.permission, right.permission)
      || compareText(left.generation, right.generation)
  )) {
    hash.update(
      `share\0${share.page_id}\0${share.user_id}\0${share.permission}\0${share.generation}\n`
    );
  }
  for (const state of [...collaborationStates].sort((left, right) =>
    compareText(left.page_id, right.page_id)
  )) {
    hash.update(`collaboration\0${state.page_id}\0${state.document_epoch}\n`);
  }
  for (const publication of [...customIconPublications].sort((left, right) =>
    compareText(left.page_id, right.page_id)
      || compareText(left.owner_id, right.owner_id)
      || compareText(left.file_path, right.file_path)
  )) {
    // Owner-controlled custom-icon publication is authorization state that
    // cascades with the page. A publication created after the delete preview
    // must therefore make the destructive snapshot stale just like a new share.
    hash.update(
      `custom-icon-publication\0${JSON.stringify([
        publication.page_id,
        publication.owner_id,
        publication.file_path
      ])}\n`
    );
  }
  for (const preference of [...ownerNavigationCollapsed].sort((left, right) =>
    compareText(left.page_id, right.page_id)
  )) {
    // Owner navigation preferences are user-visible workspace state and cascade
    // with the page. A post-preview interaction must make an old destructive
    // confirmation stale rather than silently deleting that newer state.
    hash.update(
      `navigation-collapsed\0${JSON.stringify([preference.page_id])}\n`
    );
  }
  for (const preference of [...ownerNavigationOrder].sort((left, right) =>
    compareText(left.page_id, right.page_id)
      || Number(left.sort_order) - Number(right.sort_order)
  )) {
    hash.update(
      `navigation-order\0${JSON.stringify([
        preference.page_id,
        Number(preference.sort_order)
      ])}\n`
    );
  }
  for (const comment of [...comments].sort((left, right) =>
    compareText(left.page_id, right.page_id) || compareText(left.id, right.id)
  )) {
    // JSON framing keeps row identity unambiguous. The database-side
    // SHA-256 digest avoids transporting every comment body during subtree preview.
    hash.update(
      `comment\0${JSON.stringify([
        comment.page_id,
        comment.id,
        comment.user_id,
        Number(comment.edit_version ?? 1),
        comment.body_hash
      ])}\n`
    );
  }
  for (const row of [...deletedComments].sort((left, right) =>
    compareText(left.page_id, right.page_id) || compareText(left.id, right.id)
  )) {
    hash.update(`deleted-comment\0${JSON.stringify([row.page_id, row.id, row.row_hash])}\n`);
  }
  for (const version of [...versionHistory].sort((left, right) =>
    compareText(left.page_id, right.page_id)
      || compareText(left.id, right.id)
      || compareText(left.revision, right.revision)
      || compareText(left.row_hash, right.row_hash)
  )) {
    // Version history is immutable user data that cascades with its page. Hash
    // a database-side row digest so reset/append operations invalidate stale
    // permanent-delete intent without returning the stored history payload.
    hash.update(
      `history\0${JSON.stringify([
        version.page_id,
        version.id,
        version.revision,
        version.row_hash
      ])}\n`
    );
  }
  return hash.digest("hex");
}
