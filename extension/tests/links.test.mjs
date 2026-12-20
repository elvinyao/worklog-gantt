import assert from 'node:assert/strict';
import test from 'node:test';

import { extractResourceFromUrl, parseConfluenceUrl, parseJiraUrl } from '../core/links.js';

const SITES = {
  ganttBaseUrl: 'http://localhost:8000',
  jiraBaseUrl: 'https://corp.example.com/jira',
  confluenceBaseUrl: 'https://corp.example.com/wiki',
};

test('parseJiraUrl parses /browse/<KEY> with query/hash and enforces origin/context path', () => {
  assert.deepEqual(parseJiraUrl('https://corp.example.com/jira/browse/ENG-123', SITES.jiraBaseUrl), {
    provider: 'jira',
    key: 'ENG-123',
    canonicalUrl: 'https://corp.example.com/jira/browse/ENG-123',
  });
  assert.deepEqual(
    parseJiraUrl('https://corp.example.com/jira/browse/CORE_2-45/?focusedCommentId=9#comment-9', SITES.jiraBaseUrl),
    {
      provider: 'jira',
      key: 'CORE_2-45',
      canonicalUrl: 'https://corp.example.com/jira/browse/CORE_2-45',
    }
  );

  // Wrong origin, wrong context path, non-issue path, or invalid key
  assert.equal(parseJiraUrl('https://other.example.com/jira/browse/ENG-123', SITES.jiraBaseUrl), null);
  assert.equal(parseJiraUrl('https://corp.example.com/jira2/browse/ENG-123', SITES.jiraBaseUrl), null);
  assert.equal(parseJiraUrl('https://corp.example.com/jira/projects/ENG', SITES.jiraBaseUrl), null);
  assert.equal(parseJiraUrl('https://corp.example.com/jira/browse/not-a-key', SITES.jiraBaseUrl), null);
  assert.equal(parseJiraUrl('https://corp.example.com/jira/browse/ENG-123', ''), null);
});

test('parseConfluenceUrl parses viewpage.action, /spaces/*/pages/*, /pages/*, and /display/*', () => {
  assert.deepEqual(
    parseConfluenceUrl('https://corp.example.com/wiki/pages/viewpage.action?pageId=12345', SITES.confluenceBaseUrl),
    {
      provider: 'confluence',
      lookup: 'pageId',
      pageId: '12345',
      canonicalUrl: 'https://corp.example.com/wiki/pages/viewpage.action?pageId=12345',
    }
  );

  assert.deepEqual(
    parseConfluenceUrl(
      'https://corp.example.com/wiki/spaces/ENG/pages/67890/Release+Notes',
      SITES.confluenceBaseUrl
    ),
    {
      provider: 'confluence',
      lookup: 'pageId',
      pageId: '67890',
      spaceKey: 'ENG',
      canonicalUrl: 'https://corp.example.com/wiki/pages/viewpage.action?pageId=67890',
    }
  );

  assert.deepEqual(
    parseConfluenceUrl('https://corp.example.com/wiki/pages/54321/Design', SITES.confluenceBaseUrl),
    {
      provider: 'confluence',
      lookup: 'pageId',
      pageId: '54321',
      canonicalUrl: 'https://corp.example.com/wiki/pages/viewpage.action?pageId=54321',
    }
  );

  assert.deepEqual(
    parseConfluenceUrl(
      'https://corp.example.com/wiki/display/ENG/Release+Runbook+2026',
      SITES.confluenceBaseUrl
    ),
    {
      provider: 'confluence',
      lookup: 'display',
      spaceKey: 'ENG',
      title: 'Release Runbook 2026',
      canonicalUrl: 'https://corp.example.com/wiki/display/ENG/Release+Runbook+2026',
    }
  );

  // Non-matching or wrong context path
  assert.equal(
    parseConfluenceUrl('https://corp.example.com/wiki2/pages/viewpage.action?pageId=1', SITES.confluenceBaseUrl),
    null
  );
  assert.equal(
    parseConfluenceUrl('https://corp.example.com/wiki/pages/viewpage.action?pageId=abc', SITES.confluenceBaseUrl),
    null
  );
  assert.equal(parseConfluenceUrl('https://corp.example.com/wiki/dashboard.action', SITES.confluenceBaseUrl), null);
});

test('extractResourceFromUrl dispatches cleanly or returns null for non-matching URLs', () => {
  const j = extractResourceFromUrl('https://corp.example.com/jira/browse/OPS-7', SITES);
  assert.equal(j?.provider, 'jira');
  assert.equal(j?.key, 'OPS-7');

  const c = extractResourceFromUrl('https://corp.example.com/wiki/display/DEV/Home', SITES);
  assert.equal(c?.provider, 'confluence');
  assert.equal(c?.lookup, 'display');

  assert.equal(extractResourceFromUrl('https://example.org/docs', SITES), null);
  assert.equal(extractResourceFromUrl('https://corp.example.com/jira/browse/OPS-7', null), null);
});
