import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseRepoInput } from '../src/core/repoParser.js';

describe('parseRepoInput', () => {
  it('parses owner/repo slug', () => {
    assert.deepEqual(parseRepoInput('facebook/react'), {
      owner: 'facebook',
      repo: 'react',
      fullName: 'facebook/react',
    });
  });

  it('parses HTTPS URLs with or without .git and trailing subpaths', () => {
    assert.deepEqual(parseRepoInput('https://github.com/octocat/Hello-World'), {
      owner: 'octocat',
      repo: 'Hello-World',
      fullName: 'octocat/Hello-World',
    });
    assert.deepEqual(parseRepoInput('https://github.com/octocat/Hello-World.git'), {
      owner: 'octocat',
      repo: 'Hello-World',
      fullName: 'octocat/Hello-World',
    });
    assert.deepEqual(parseRepoInput('http://github.com/octocat/Hello-World/issues/12'), {
      owner: 'octocat',
      repo: 'Hello-World',
      fullName: 'octocat/Hello-World',
    });
  });

  it('parses SSH git@github.com URLs', () => {
    assert.deepEqual(parseRepoInput('git@github.com:octocat/Hello-World.git'), {
      owner: 'octocat',
      repo: 'Hello-World',
      fullName: 'octocat/Hello-World',
    });
  });

  it('rejects empty, malformed, non-github, and traversal inputs', () => {
    assert.throws(() => parseRepoInput(''));
    assert.throws(() => parseRepoInput('just-one-part'));
    assert.throws(() => parseRepoInput('a/b/c'));
    assert.throws(() => parseRepoInput('../evil'));
    assert.throws(() => parseRepoInput('owner/..'));
    assert.throws(() => parseRepoInput('https://gitlab.com/owner/repo'));
  });
});
