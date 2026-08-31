import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

import * as review from './review.mjs';
import * as github from './github.mjs';
import * as store from './state.mjs';

const WEB_ROOT = fileURLToPath(new URL('../web/', import.meta.url));

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
};

const sendJson = (res, status, payload) => {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
};

const readBody = async (req) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
};

const serveStatic = async (res, pathname) => {
  const relative = normalize(pathname === '/' ? 'index.html' : pathname.slice(1));
  if (relative.startsWith('..')) return sendJson(res, 403, { error: 'forbidden' });
  try {
    const body = await readFile(join(WEB_ROOT, relative));
    res.writeHead(200, { 'content-type': MIME[extname(relative)] ?? 'application/octet-stream' });
    res.end(body);
  } catch {
    res.writeHead(404).end('not found');
  }
};

/** Commit views are several git spawns each, so they are cached until refresh. */
const makeCache = () => {
  let commits = null;
  return {
    commits: (session) => (commits ??= review.commitViews(session)),
    invalidate: () => {
      commits = null;
    },
  };
};

const sessionPayload = (session, cache) => ({
  repo: session.repo,
  base: session.base,
  head: session.head,
  pr: {
    number: session.pr.number,
    title: session.pr.title,
    body: session.pr.body,
    url: session.pr.url,
    author: session.pr.author?.login,
    baseRefName: session.pr.baseRefName,
    headRefName: session.pr.headRefName,
    isDraft: session.pr.isDraft,
    state: session.pr.state,
    reviewDecision: session.pr.reviewDecision,
    additions: session.pr.additions,
    deletions: session.pr.deletions,
  },
  commits: cache.commits(session),
  headFiles: review.headView(session),
  summary: review.summary(session),
  drafts: session.state.drafts,
  reviewBody: session.state.reviewBody,
});

export const startServer = async ({ target, port = 0, open = true }) => {
  let session = review.openSession(target);
  let cache = makeCache();

  const routes = {
    'GET /api/session': () => sessionPayload(session, cache),

    'GET /api/diff': (url) =>
      review.diffFor(session, {
        commit: url.searchParams.get('commit') || undefined,
        path: url.searchParams.get('path') || undefined,
        context: Number(url.searchParams.get('context') ?? 3),
      }),

    'GET /api/comments': () => ({
      review: github.reviewComments(session.repo, session.pr.number),
      issue: github.issueComments(session.repo, session.pr.number),
    }),

    'POST /api/reviewed': (url, body) => {
      const result = review.setFileReviewed(session, body);
      cache.invalidate();
      return { ...result, summary: review.summary(session) };
    },

    'POST /api/reviewed/bulk': (url, body) => {
      for (const path of body.paths) {
        review.setFileReviewed(session, { path, commit: body.commit, reviewed: body.reviewed });
      }
      cache.invalidate();
      return { summary: review.summary(session) };
    },

    'POST /api/drafts': (url, body) => {
      const id = store.addDraft(session.state, body);
      review.persist(session);
      return { id, drafts: session.state.drafts };
    },

    'POST /api/drafts/delete': (url, body) => {
      store.removeDraft(session.state, body.id);
      review.persist(session);
      return { drafts: session.state.drafts };
    },

    'POST /api/review-body': (url, body) => {
      session.state.reviewBody = body.body ?? '';
      review.persist(session);
      return { ok: true };
    },

    'POST /api/reply': (url, body) =>
      github.replyToComment(session.repo, session.pr.number, body.commentId, body.body),

    'POST /api/sync': () => review.syncViewed(session),

    'POST /api/submit': (url, body) => {
      const response = review.submit(session, body);
      return { url: response.html_url, state: response.state };
    },

    'POST /api/refresh': () => {
      session = review.openSession(target);
      cache = makeCache();
      return sessionPayload(session, cache);
    },
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const route = routes[`${req.method} ${url.pathname}`];
    if (!route) return serveStatic(res, url.pathname);
    try {
      const body = req.method === 'POST' ? await readBody(req) : null;
      sendJson(res, 200, route(url, body) ?? { ok: true });
    } catch (error) {
      sendJson(res, 500, { error: error.message, detail: error.stderr?.toString?.() });
    }
  });

  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  const address = `http://127.0.0.1:${server.address().port}`;
  console.log(`purr — ${session.repo}#${session.pr.number}: ${session.pr.title}`);
  console.log(`  ${address}`);
  if (open) {
    const { spawn } = await import('node:child_process');
    spawn('open', [address], { stdio: 'ignore', detached: true }).unref();
  }
  return server;
};
