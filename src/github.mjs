import { execFileSync } from 'node:child_process';

const MAX_BUFFER = 64 * 1024 * 1024;

const gh = (...args) =>
  execFileSync('gh', args, { encoding: 'utf8', maxBuffer: MAX_BUFFER });

const ghJson = (...args) => JSON.parse(gh(...args));

export const currentRepo = () => ghJson('repo', 'view', '--json', 'nameWithOwner').nameWithOwner;

const PR_FIELDS = [
  'id',
  'number',
  'title',
  'body',
  'url',
  'author',
  'baseRefName',
  'headRefName',
  'headRefOid',
  'isDraft',
  'state',
  'additions',
  'deletions',
  'changedFiles',
  'commits',
  'files',
  'reviewDecision',
  'statusCheckRollup',
].join(',');

export const pullRequest = (target) =>
  target
    ? ghJson('pr', 'view', target, '--json', PR_FIELDS)
    : ghJson('pr', 'view', '--json', PR_FIELDS);

export const listPullRequests = (limit = 30) =>
  ghJson(
    'pr',
    'list',
    '--limit',
    String(limit),
    '--json',
    'number,title,author,updatedAt,isDraft,headRefName,additions,deletions,changedFiles',
  );

export const setViewed = (pullRequestId, path, viewed) => {
  const mutation = viewed ? 'markFileAsViewed' : 'unmarkFileAsViewed';
  const input = viewed ? 'MarkFileAsViewedInput' : 'UnmarkFileAsViewedInput';
  gh(
    'api',
    'graphql',
    '-f',
    `query=mutation($input: ${input}!) { ${mutation}(input: $input) { clientMutationId } }`,
    '-F',
    `input[pullRequestId]=${pullRequestId}`,
    '-F',
    `input[path]=${path}`,
  );
};

export const viewedStates = (repo, number) => {
  const [owner, name] = repo.split('/');
  const query = `query($owner:String!,$name:String!,$number:Int!,$cursor:String){
    repository(owner:$owner,name:$name){
      pullRequest(number:$number){
        files(first:100,after:$cursor){
          nodes{path viewerViewedState}
          pageInfo{hasNextPage endCursor}
        }
      }
    }
  }`;
  const result = ghJson(
    'api',
    'graphql',
    '--paginate',
    '-f',
    `query=${query}`,
    '-F',
    `owner=${owner}`,
    '-F',
    `name=${name}`,
    '-F',
    `number=${number}`,
    '--slurp',
  );
  const pages = Array.isArray(result) ? result : [result];
  return Object.fromEntries(
    pages.flatMap((page) =>
      page.data.repository.pullRequest.files.nodes.map((node) => [
        node.path,
        node.viewerViewedState,
      ]),
    ),
  );
};

/** Existing review threads, so the UI can show conversation alongside drafts. */
export const reviewComments = (repo, number) =>
  ghJson('api', `repos/${repo}/pulls/${number}/comments?per_page=100`, '--paginate', '--slurp')
    .flat()
    .map((comment) => ({
      id: comment.id,
      path: comment.path,
      line: comment.line ?? comment.original_line,
      side: comment.side ?? 'RIGHT',
      body: comment.body,
      author: comment.user?.login,
      createdAt: comment.created_at,
      inReplyTo: comment.in_reply_to_id ?? null,
      url: comment.html_url,
    }));

export const issueComments = (repo, number) =>
  ghJson('api', `repos/${repo}/issues/${number}/comments?per_page=100`, '--paginate', '--slurp')
    .flat()
    .map((comment) => ({
      id: comment.id,
      body: comment.body,
      author: comment.user?.login,
      createdAt: comment.created_at,
    }));

export const replyToComment = (repo, number, commentId, body) =>
  JSON.parse(
    execFileSync(
      'gh',
      [
        'api',
        '--method',
        'POST',
        `repos/${repo}/pulls/${number}/comments/${commentId}/replies`,
        '-f',
        `body=${body}`,
      ],
      { encoding: 'utf8', maxBuffer: MAX_BUFFER },
    ),
  );

/**
 * Submits drafts as one GitHub review. `event` is COMMENT, APPROVE, or
 * REQUEST_CHANGES; comments anchor to the head commit's line numbers.
 */
export const submitReview = (repo, number, { event, body, comments, commitId }) => {
  const payload = {
    event,
    body: body || undefined,
    commit_id: commitId,
    comments: comments.map((comment) => ({
      path: comment.path,
      body: comment.body,
      line: comment.line,
      side: comment.side ?? 'RIGHT',
      ...(comment.startLine ? { start_line: comment.startLine, start_side: comment.side } : {}),
    })),
  };
  return JSON.parse(
    execFileSync('gh', ['api', '--method', 'POST', `repos/${repo}/pulls/${number}/reviews`, '--input', '-'], {
      encoding: 'utf8',
      input: JSON.stringify(payload),
      maxBuffer: MAX_BUFFER,
    }),
  );
};
