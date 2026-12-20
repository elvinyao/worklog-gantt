import assert from 'node:assert/strict';
import test from 'node:test';

import {
  AdapterError,
  COMMENT_MAX_PAGES,
  MAX_RESPONSE_BYTES,
  confluencePreview,
  getJSON,
  jiraPreview,
  parseRetryAfter,
  readJSON,
} from '../core/adapters.js';

function jsonResponse(body, { status = 200, headers = {} } = {}) {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json;charset=UTF-8', ...headers },
  });
}

test('parseRetryAfter supports integer seconds and HTTP-date', () => {
  assert.equal(parseRetryAfter(null), null);
  assert.equal(parseRetryAfter('42'), 42);
  const future = new Date(Date.now() + 10_000).toUTCString();
  const secs = parseRetryAfter(future);
  assert.ok(secs !== null && secs >= 8 && secs <= 12, `Unexpected Retry-After seconds: ${secs}`);
});

test('readJSON rejects non-JSON, oversize content-length, oversize stream, and malformed JSON', async () => {
  await assert.rejects(
    () => readJSON(new Response('<html>login</html>', { status: 200, headers: { 'content-type': 'text/html' } })),
    (err) => err instanceof AdapterError && err.code === 'protocol'
  );

  await assert.rejects(
    () =>
      readJSON(
        new Response('{}', {
          status: 200,
          headers: {
            'content-type': 'application/json',
            'content-length': String(MAX_RESPONSE_BYTES + 1),
          },
        })
      ),
    (err) => err instanceof AdapterError && err.code === 'protocol'
  );

  const bigBody = JSON.stringify({ data: 'x'.repeat(MAX_RESPONSE_BYTES + 16) });
  await assert.rejects(
    () => readJSON(new Response(bigBody, { status: 200, headers: { 'content-type': 'application/json' } })),
    (err) => err instanceof AdapterError && err.code === 'protocol'
  );

  await assert.rejects(
    () => readJSON(new Response('{invalid', { status: 200, headers: { 'content-type': 'application/json' } })),
    (err) => err instanceof AdapterError && err.code === 'protocol'
  );
});

test('getJSON enforces strict fetch options and maps HTTP error codes', async () => {
  let capturedOpts = null;
  const okData = await getJSON('https://jira.example.com/rest/api/2/issue/A-1', {
    fetchImpl: async (_url, opts) => {
      capturedOpts = opts;
      return jsonResponse({ ok: true });
    },
  });
  assert.deepEqual(okData, { ok: true });
  assert.equal(capturedOpts.credentials, 'include');
  assert.equal(capturedOpts.cache, 'no-store');
  assert.equal(capturedOpts.redirect, 'error');

  await assert.rejects(
    () => getJSON('https://x', { fetchImpl: async () => new Response('', { status: 401 }) }),
    (err) => err instanceof AdapterError && err.code === 'login_required' && err.status === 401
  );
  await assert.rejects(
    () => getJSON('https://x', { fetchImpl: async () => new Response('', { status: 403 }) }),
    (err) => err instanceof AdapterError && err.code === 'unavailable' && err.status === 403
  );
  await assert.rejects(
    () => getJSON('https://x', { fetchImpl: async () => new Response('', { status: 404 }) }),
    (err) => err instanceof AdapterError && err.code === 'unavailable' && err.status === 404
  );
  await assert.rejects(
    () =>
      getJSON('https://x', {
        fetchImpl: async () => new Response('', { status: 429, headers: { 'retry-after': '15' } }),
      }),
    (err) => err instanceof AdapterError && err.code === 'rate_limited' && err.retryAfter === 15
  );

  // Abort propagation
  const ac = new AbortController();
  ac.abort(new Error('cancelled'));
  await assert.rejects(
    () =>
      getJSON('https://x', {
        signal: ac.signal,
        fetchImpl: async (_u, opts) => {
          assert.equal(opts.signal.aborted, true);
          throw opts.signal.reason;
        },
      }),
    /cancelled/
  );
});

test('jiraPreview fetches multi-page comments and keeps newest 2 sorted descending', async () => {
  const calls = [];
  const res = await jiraPreview(
    { provider: 'jira', key: 'ENG-42', canonicalUrl: 'https://corp.example.com/jira/browse/ENG-42' },
    'https://corp.example.com/jira/',
    {
      fetchImpl: async (url) => {
        calls.push(url);
        if (url.includes('/comment?startAt=0&maxResults=50')) {
          return jsonResponse({
            total: 3,
            comments: [
              { id: '1', author: { displayName: 'Alice' }, created: '2026-12-01T09:00:00.000+0900', body: 'First' },
              { id: '2', author: { displayName: 'Bob' }, created: '2026-12-03T10:00:00.000+0900', body: 'Newest' },
            ],
          });
        }
        if (url.includes('/comment?startAt=2&maxResults=50')) {
          return jsonResponse({
            total: 3,
            comments: [
              { id: '3', author: { name: 'carol' }, created: '2026-12-02T11:00:00.000+0900', body: 'Middle' },
            ],
          });
        }
        return jsonResponse({
          key: 'ENG-42',
          fields: {
            summary: 'Fix Gantt sync',
            status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } },
            assignee: { displayName: 'Alice' },
          },
        });
      },
    }
  );

  assert.equal(calls.length, 3);
  assert.equal(res.summary, 'Fix Gantt sync');
  assert.equal(res.status, 'In Progress');
  assert.equal(res.assignee, 'Alice');
  assert.equal(res.totalComments, 3);
  assert.equal(res.commentUnavailable, false);
  assert.deepEqual(
    res.comments.map((c) => [c.id, c.author, c.body]),
    [
      ['2', 'Bob', 'Newest'],
      ['3', 'carol', 'Middle'],
    ]
  );
});

test('jiraPreview degrades gracefully on comment page-limit / budget and rejects wrong issue key', async () => {
  // Wrong issue key -> protocol error
  await assert.rejects(
    () =>
      jiraPreview({ provider: 'jira', key: 'ENG-1' }, 'https://jira.example.com', {
        fetchImpl: async () => jsonResponse({ key: 'ENG-999', fields: {} }),
      }),
    (err) => err instanceof AdapterError && err.code === 'protocol'
  );

  // Page limit exceeded -> sets commentUnavailable=true while still returning issue summary
  let commentPages = 0;
  const pageLimited = await jiraPreview({ provider: 'jira', key: 'ENG-10' }, 'https://jira.example.com', {
    fetchImpl: async (url) => {
      if (url.includes('/comment?')) {
        commentPages += 1;
        return jsonResponse({
          total: 9999,
          comments: [
            {
              id: String(commentPages),
              author: { displayName: 'User' },
              created: `2026-12-${String(commentPages).padStart(2, '0')}T10:00:00Z`,
              body: `c${commentPages}`,
            },
          ],
        });
      }
      return jsonResponse({ key: 'ENG-10', fields: { summary: 'Huge thread', status: { name: 'Open' } } });
    },
  });
  assert.equal(commentPages, COMMENT_MAX_PAGES);
  assert.equal(pageLimited.commentUnavailable, true);
  assert.equal(pageLimited.summary, 'Huge thread');
  assert.equal(pageLimited.comments.length, 2);

  // Time budget exhausted immediately -> commentUnavailable=true without calling /comment
  let clock = 1000;
  let calledComment = false;
  const budgetLimited = await jiraPreview({ provider: 'jira', key: 'ENG-11' }, 'https://jira.example.com', {
    now: () => {
      const val = clock;
      clock += 6000;
      return val;
    },
    fetchImpl: async (url) => {
      if (url.includes('/comment?')) calledComment = true;
      return jsonResponse({ key: 'ENG-11', fields: { summary: 'Slow thread', status: { name: 'Open' } } });
    },
  });
  assert.equal(calledComment, false);
  assert.equal(budgetLimited.commentUnavailable, true);
  assert.equal(budgetLimited.summary, 'Slow thread');
});

test('confluencePreview supports pageId and display lookups and maps errors cleanly', async () => {
  const byId = await confluencePreview(
    { provider: 'confluence', lookup: 'pageId', pageId: '12345', spaceKey: 'ENG' },
    'https://corp.example.com/wiki/',
    {
      fetchImpl: async (url) => {
        assert.equal(url, 'https://corp.example.com/wiki/rest/api/content/12345?expand=space');
        return jsonResponse({ id: '12345', title: 'Architecture', space: { key: 'ENG', name: 'Engineering' } });
      },
    }
  );
  assert.deepEqual(byId, {
    provider: 'confluence',
    pageId: '12345',
    title: 'Architecture',
    spaceKey: 'ENG',
    spaceName: 'Engineering',
    url: 'https://corp.example.com/wiki/pages/viewpage.action?pageId=12345',
  });

  const byDisplay = await confluencePreview(
    { provider: 'confluence', lookup: 'display', spaceKey: 'OPS', title: 'On Call Guide' },
    'https://corp.example.com/wiki',
    {
      fetchImpl: async (url) => {
        assert.equal(
          url,
          'https://corp.example.com/wiki/rest/api/content?spaceKey=OPS&title=On%20Call%20Guide&expand=space'
        );
        return jsonResponse({
          results: [{ id: '777', title: 'On Call Guide', space: { key: 'OPS', name: 'Operations' } }],
        });
      },
    }
  );
  assert.equal(byDisplay.pageId, '777');
  assert.equal(byDisplay.spaceName, 'Operations');
  assert.equal(byDisplay.url, 'https://corp.example.com/wiki/pages/viewpage.action?pageId=777');

  // Empty search results -> unavailable (404)
  await assert.rejects(
    () =>
      confluencePreview(
        { provider: 'confluence', lookup: 'display', spaceKey: 'OPS', title: 'Missing' },
        'https://corp.example.com/wiki',
        { fetchImpl: async () => jsonResponse({ results: [] }) }
      ),
    (err) => err instanceof AdapterError && err.code === 'unavailable' && err.status === 404
  );

  // Network error -> network
  await assert.rejects(
    () =>
      confluencePreview(
        { provider: 'confluence', lookup: 'pageId', pageId: '1' },
        'https://corp.example.com/wiki',
        {
          fetchImpl: async () => {
            throw new TypeError('Failed to fetch');
          },
        }
      ),
    (err) => err instanceof AdapterError && err.code === 'network'
  );
});
