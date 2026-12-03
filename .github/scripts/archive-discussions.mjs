import { spawnSync } from 'node:child_process';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repository = 'bareboat-necessities/lysmarine_gen';
const pageInfo = 'pageInfo { endCursor hasNextPage }';
const categoryFields = 'id name slug emojiHTML description isAnswerable';
const reactionFields = 'reactionGroups { content reactors { totalCount } }';
const commentFields = `id url bodyHTML bodyText createdAt isAnswer isMinimized
  author { login avatarUrl url } ${reactionFields}`;
const replyConnection = `${pageInfo} nodes { ${commentFields} }`;
const commentConnection = `${pageInfo} nodes {
  ${commentFields}
  replies(first: 20) { ${replyConnection} }
}`;

async function graphql(query, variables) {
  const response = await fetch('https://api.github.com/graphql', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${process.env.GITHUB_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ query, variables }),
    signal: AbortSignal.timeout(60_000),
  });
  if (!response.ok) throw new Error(`GitHub GraphQL returned HTTP ${response.status}`);

  const result = await response.json();
  if (result.errors?.length) {
    throw new Error(result.errors.map((error) => error.message).join('\n'));
  }
  return result.data;
}

async function collectPages(connection, nextPage) {
  const entries = new Map();
  const visitedCursors = new Set();
  for (;;) {
    for (const entry of connection.nodes) {
      if (entry) entries.set(entry.id, entry);
    }
    const { endCursor, hasNextPage } = connection.pageInfo;
    if (!hasNextPage) return Array.from(entries.values());
    if (!endCursor || visitedCursors.has(endCursor)) {
      throw new Error('GitHub GraphQL returned an invalid pagination cursor');
    }
    visitedCursors.add(endCursor);
    connection = await nextPage(endCursor);
  }
}

async function loadRepository(owner, name) {
  const { repository: source } = await graphql(`query ($owner: String!, $name: String!) {
    repository(owner: $owner, name: $name) {
      nameWithOwner visibility hasDiscussionsEnabled
      pinnedDiscussions(first: 10) { nodes { discussion { id } } }
    }
  }`, { owner, name });

  if (source?.nameWithOwner !== repository || source.visibility !== 'PUBLIC' || !source.hasDiscussionsEnabled) {
    throw new Error(`Expected public Discussions to be enabled for ${repository}`);
  }

  async function loadCategories(after) {
    const data = await graphql(`query ($owner: String!, $name: String!, $after: String) {
      repository(owner: $owner, name: $name) {
        discussionCategories(first: 50, after: $after) {
          ${pageInfo} nodes { ${categoryFields} }
        }
      }
    }`, { owner, name, after });
    return data.repository.discussionCategories;
  }

  async function loadThreads(after) {
    const data = await graphql(`query ($owner: String!, $name: String!, $after: String) {
      repository(owner: $owner, name: $name) {
        discussions(first: 20, after: $after, orderBy: { field: CREATED_AT, direction: DESC }) {
          ${pageInfo}
          nodes {
            id number title body bodyHTML url createdAt updatedAt lastEditedAt upvoteCount locked closed
            author { login avatarUrl url }
            category { ${categoryFields} }
            ${reactionFields}
            comments(first: 20) { ${commentConnection} }
          }
        }
      }
    }`, { owner, name, after });
    return data.repository.discussions;
  }

  const categories = await collectPages(await loadCategories(null), loadCategories);
  const discussions = await collectPages(await loadThreads(null), loadThreads);
  const pinned = source.pinnedDiscussions.nodes.map(({ discussion }) => discussion.id);
  return { categories, discussions, pinned };
}

async function loadComments(id, after) {
  const { node } = await graphql(`query ($id: ID!, $after: String) {
    node(id: $id) { ... on Discussion { comments(first: 50, after: $after) { ${commentConnection} } } }
  }`, { id, after });
  if (!node) throw new Error('A discussion was removed while synchronizing');
  return node.comments;
}

async function loadReplies(id, after) {
  const { node } = await graphql(`query ($id: ID!, $after: String) {
    node(id: $id) { ... on DiscussionComment { replies(first: 50, after: $after) { ${replyConnection} } } }
  }`, { id, after });
  if (!node) throw new Error('A discussion comment was removed while synchronizing');
  return node.replies;
}

function neutralReactions(reactionGroups) {
  return reactionGroups.map((group) => ({ ...group, viewerHasReacted: false }));
}

function archiveReply(reply) {
  const { isMinimized, bodyText, reactionGroups, ...publicFields } = reply;
  return { ...publicFields, reactionGroups: neutralReactions(reactionGroups) };
}

async function archiveThread(thread) {
  const { comments, reactionGroups, ...fields } = thread;
  const allComments = await collectPages(comments, (after) => loadComments(thread.id, after));
  const nodes = [];
  const searchEntries = [];
  for (const comment of allComments) {
    if (comment.isMinimized) continue;
    const { replies, ...replyFields } = comment;
    const allReplies = await collectPages(replies, (after) => loadReplies(comment.id, after));
    const publicReplies = allReplies.filter((reply) => !reply.isMinimized);
    const archivedReplies = publicReplies.map(archiveReply);
    searchEntries.push(comment, ...publicReplies);
    nodes.push({
      ...archiveReply(replyFields),
      replies: { totalCount: archivedReplies.length, nodes: archivedReplies },
    });
  }

  return {
    thread: {
      ...fields,
      viewerHasUpvoted: false,
      reactionGroups: neutralReactions(reactionGroups),
      comments: { totalCount: nodes.length, pageInfo: { endCursor: null, hasNextPage: false }, nodes },
    },
    searchComments: searchEntries
      .map(({ id, bodyText }) => ({ id, text: bodyText }))
      .filter(({ text }) => text.trim()),
  };
}

function listItem(thread) {
  const { id, number, title, body, url, createdAt, updatedAt, upvoteCount, author, category, comments, closed } = thread;
  return {
    id, number, title, body, url, createdAt, updatedAt, upvoteCount, author, category, closed,
    comments: { totalCount: comments.totalCount },
    answered: comments.nodes.some((comment) =>
      comment.isAnswer || comment.replies.nodes.some((reply) => reply.isAnswer)),
  };
}

async function writeJson(destination, value) {
  await mkdir(dirname(destination), { recursive: true });
  await writeFile(destination, `${JSON.stringify(value)}\n`);
}

// GitHub's GraphQL discussion categories do not include section membership.
async function loadSections(owner, categories) {
  const pageUrl = `https://github.com/orgs/${owner}/discussions`;
  try {
    const response = await fetch(pageUrl, {
      headers: { Accept: 'text/html' },
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error(`GitHub Discussions returned HTTP ${response.status}`);

    const parser = fileURLToPath(new URL('./parse-discussion-sections.py', import.meta.url));
    const result = spawnSync('python3', [parser], {
      input: JSON.stringify({
        pageUrl,
        html: await response.text(),
        categorySlugs: categories.map(({ slug }) => slug),
      }),
      encoding: 'utf8',
      env: { PATH: process.env.PATH, PYTHONIOENCODING: 'utf-8' },
      timeout: 5_000,
    });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(result.stderr.trim() || 'The GitHub sections parser failed');
    return JSON.parse(result.stdout);
  } catch (error) {
    console.warn(`Could not read GitHub discussion sections: ${error.message}`);
    return undefined;
  }
}

async function main() {
  if (process.env.GITHUB_REPOSITORY !== repository || !process.env.GITHUB_TOKEN) {
    throw new Error(`Set GITHUB_REPOSITORY to ${repository} and supply GITHUB_TOKEN`);
  }
  if (!process.env.OUT_DIR) throw new Error('Supply an empty output directory through OUT_DIR');
  const outDir = resolve(process.env.OUT_DIR);
  await mkdir(outDir, { recursive: true });
  if ((await readdir(outDir)).length) throw new Error('OUT_DIR must be empty');

  const [owner, name] = repository.split('/');
  const { categories, discussions, pinned } = await loadRepository(owner, name);
  const sections = loadSections(owner, categories);
  const byId = new Map();
  const comments = {};
  let commentCount = 0;
  let replyCount = 0;
  for (const discussion of discussions) {
    const { thread, searchComments } = await archiveThread(discussion);
    const summary = listItem(thread);
    byId.set(thread.id, summary);
    if (searchComments.length) comments[thread.number] = searchComments;
    commentCount += thread.comments.totalCount;
    for (const comment of thread.comments.nodes) replyCount += comment.replies.totalCount;
    await writeJson(join(outDir, 'posts', String(thread.number), 'content.json'), thread);
  }

  const archivedAt = new Date().toISOString();
  const pinnedThreads = pinned.map((id) => byId.get(id)).filter(Boolean);
  const newest = Array.from(byId.values()).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  await writeJson(join(outDir, 'meta.json'), { archivedAt, categories, pinned: pinnedThreads, sections: await sections });
  await writeJson(join(outDir, 'posts', 'index.json'), { archivedAt, discussions: newest });
  await writeJson(join(outDir, 'posts', 'comment-index.json'), { archivedAt, comments });
  console.log(`Archived ${byId.size} discussions, ${commentCount} comments, and ${replyCount} replies`);
}

await main();
