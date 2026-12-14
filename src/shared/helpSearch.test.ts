/**
 * The help catalogue and its search.
 *
 * The catalogue is content, so what is worth pinning is its shape: ids unique (they are the
 * MCP `help_read` argument and the resource URI), every topic filed under a known category,
 * and no empty body. The search rules are the ones the Help tab and the MCP tool share, so
 * a change of ranking is a change in both surfaces at once.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HELP_CATEGORIES, HELP_TOPICS, findHelpTopic } from './helpTopics';
import { helpMatchesQuery, helpTokens, searchHelp } from './helpSearch';

test('catalogue: ids are unique and every topic is complete', () => {
  const ids = HELP_TOPICS.map((topic) => topic.id);
  assert.equal(new Set(ids).size, ids.length, 'two topics share an id');
  for (const topic of HELP_TOPICS) {
    assert.match(topic.id, /^[a-z][a-z0-9-]*$/, `bad id: ${topic.id}`);
    assert.ok(topic.title.length > 3, `empty title: ${topic.id}`);
    assert.ok(topic.summary.length > 10, `empty summary: ${topic.id}`);
    assert.ok(topic.body.trim().length > 100, `empty body: ${topic.id}`);
    assert.ok(topic.keywords.length > 0, `no keywords: ${topic.id}`);
    assert.ok(HELP_CATEGORIES.includes(topic.category), `unknown category: ${topic.id}`);
  }
});

test('catalogue: every category has at least one topic', () => {
  for (const category of HELP_CATEGORIES) {
    assert.ok(
      HELP_TOPICS.some((topic) => topic.category === category),
      `category has no topics: ${category}`,
    );
  }
});

test('catalogue: findHelpTopic resolves by id and refuses the rest', () => {
  assert.equal(findHelpTopic('modes')?.title, 'How much beeCode decides');
  assert.equal(findHelpTopic('modes-nope'), undefined);
  assert.equal(findHelpTopic(''), undefined);
});

test('tokens: a query becomes lowercase words, punctuation dropped', () => {
  assert.deepEqual(helpTokens('Approve a shell command?'), ['approve', 'a', 'shell', 'command']);
  assert.deepEqual(helpTokens('   '), []);
  assert.deepEqual(helpTokens('mcp__help__help_search'), ['mcp__help__help_search']);
});

test('search: an empty query returns nothing, not everything', () => {
  assert.deepEqual(searchHelp(''), []);
  assert.deepEqual(searchHelp('   '), []);
});

test('search: a title match outranks a body match', () => {
  const hits = searchHelp('slates');
  assert.ok(hits.length > 0);
  assert.equal(hits[0]?.id, 'slates');
});

test('search: every word of the query has to appear', () => {
  const hits = searchHelp('approval policy');
  assert.ok(hits.some((hit) => hit.id === 'approvals'), 'approvals should match');
  // "policy" and "approval" both appear; a word that appears nowhere kills the query.
  assert.deepEqual(searchHelp('approval zzzznotaword'), []);
});

test('search: the MCP topic answers for help-over-mcp questions', () => {
  const hits = searchHelp('mcp help server', 5);
  assert.equal(hits[0]?.id, 'help-mcp');
});

test('search: the hit carries a body snippet, not the whole body', () => {
  const hits = searchHelp('policy.json', 5);
  assert.ok(hits.length > 0);
  for (const hit of hits) {
    assert.ok(hit.snippet.length > 0);
    assert.ok(hit.snippet.length <= 160, `snippet too long: ${hit.snippet.length}`);
    assert.ok(!hit.snippet.includes('\n'), 'snippet must be one line');
  }
});

test('search: the limit is honoured but never returns more than the catalogue', () => {
  assert.equal(searchHelp('beeCode', 2).length, 2);
  assert.ok(searchHelp('beeCode', 500).length <= HELP_TOPICS.length);
  assert.ok(searchHelp('beeCode', 0).length >= 1, 'a zero limit still answers');
});

test('filter: helpMatchesQuery is the AND rule the Help tab filters on', () => {
  const helpMcp = findHelpTopic('help-mcp');
  const modes = findHelpTopic('modes');
  assert.ok(helpMcp && modes);
  assert.equal(helpMatchesQuery(helpMcp, 'help_search'), true);
  assert.equal(helpMatchesQuery(helpMcp, 'help_search zzzznotaword'), false);
  assert.equal(helpMatchesQuery(modes, ''), true, 'an empty query filters nothing out');
});
