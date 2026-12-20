import assert from 'node:assert/strict';
import test from 'node:test';

import {
  canonicalBase,
  hostPattern,
  matchHost,
  parseSites,
  sameSites,
  sitePermissions,
} from '../core/config.js';

test('canonicalBase normalizes valid URLs and context paths', () => {
  assert.equal(canonicalBase(''), '');
  assert.equal(canonicalBase('   '), '');
  assert.equal(canonicalBase('https://jira.example.com'), 'https://jira.example.com');
  assert.equal(canonicalBase('https://jira.example.com/'), 'https://jira.example.com');
  assert.equal(canonicalBase('https://jira.example.com/jira///'), 'https://jira.example.com/jira');
  assert.equal(canonicalBase('http://localhost:8000/'), 'http://localhost:8000');
  assert.equal(canonicalBase('http://127.0.0.1:8080/wbs/'), 'http://127.0.0.1:8080/wbs');
});

test('canonicalBase rejects credentials, query, hash, wildcards, invalid schemes, and port 0', () => {
  const invalid = [
    'ftp://jira.example.com',
    'javascript:alert(1)',
    'https://user:pass@jira.example.com',
    'https://user@jira.example.com',
    'https://jira.example.com?foo=bar',
    'https://jira.example.com#frag',
    'https://*.example.com',
    'https://jira.example.com:0',
    'https://jira.example.com:0/jira',
    'https://jira.example.com:000',
    'not a url',
  ];
  for (const raw of invalid) {
    assert.throws(() => canonicalBase(raw), `Expected rejection for ${raw}`);
  }
});

test('parseSites and sameSites handle defaults and normalization', () => {
  const a = parseSites({
    ganttBaseUrl: 'http://localhost:8000/',
    jiraBaseUrl: 'https://jira.example.com/jira/',
    confluenceBaseUrl: '  ',
  });
  const b = parseSites({
    ganttBaseUrl: 'http://localhost:8000',
    jiraBaseUrl: 'https://jira.example.com/jira',
    confluenceBaseUrl: '',
  });
  assert.deepEqual(a, {
    ganttBaseUrl: 'http://localhost:8000',
    jiraBaseUrl: 'https://jira.example.com/jira',
    confluenceBaseUrl: '',
  });
  assert.equal(sameSites(a, b), true);
  assert.equal(sameSites(a, { ...b, jiraBaseUrl: 'https://other.example.com' }), false);
  assert.equal(sameSites(a, null), false);
});

test('hostPattern and sitePermissions deduplicate and omit empty entries', () => {
  assert.equal(hostPattern(''), '');
  assert.equal(hostPattern('https://jira.example.com'), 'https://jira.example.com/*');
  assert.equal(hostPattern('https://jira.example.com/jira/'), 'https://jira.example.com/jira/*');

  const perms = sitePermissions({
    ganttBaseUrl: 'https://app.example.com/gantt',
    jiraBaseUrl: 'https://app.example.com/gantt/',
    confluenceBaseUrl: '',
  });
  assert.deepEqual(perms, ['https://app.example.com/gantt/*']);
});

test('matchHost enforces exact origin and context path boundary', () => {
  assert.equal(matchHost('https://jira.example.com/browse/ABC-1', 'https://jira.example.com'), true);
  assert.equal(matchHost('https://jira.example.com:443/browse/ABC-1', 'https://jira.example.com'), true);
  assert.equal(matchHost('http://jira.example.com/browse/ABC-1', 'https://jira.example.com'), false);
  assert.equal(matchHost('https://jira.example.com.evil/browse/ABC-1', 'https://jira.example.com'), false);

  // Context path boundary check: /jira must NOT match /jira2
  assert.equal(matchHost('https://corp.example.com/jira', 'https://corp.example.com/jira'), true);
  assert.equal(matchHost('https://corp.example.com/jira/browse/ENG-1', 'https://corp.example.com/jira'), true);
  assert.equal(matchHost('https://corp.example.com/jira2/browse/ENG-1', 'https://corp.example.com/jira'), false);
  assert.equal(matchHost('invalid', 'https://corp.example.com/jira'), false);
});
