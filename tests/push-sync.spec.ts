import { strict as assert } from 'node:assert';
import test from 'node:test';
import { createTestHarness } from '@paperclipai/plugin-sdk/testing';
import manifest from '../src/manifest.ts';
import plugin from '../src/worker.ts';

const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { 'content-type': 'application/json' } });

test('sync leaves the description of a pushed Paperclip issue alone', async (t) => {
  const harness = createTestHarness({ manifest, config: { githubTokenRef: 'github-secret-ref' } });
  await plugin.definition.setup(harness.ctx);
  await harness.performAction('settings.saveRegistration', {
    companyId: 'company-1',
    mappings: [{ id: 'm', repositoryUrl: 'o/r', paperclipProjectName: 'E', paperclipProjectId: 'project-1', companyId: 'company-1' }]
  });
  const ticket = await harness.ctx.issues.create({ companyId: 'company-1', projectId: 'project-1', title: 'T', description: 'private steering notes' });
  (ticket as { identifier?: string }).identifier = 'DAT-1';
  await harness.ctx.issues.update(ticket.id, { identifier: 'DAT-1', status: 'in_progress' } as never, 'company-1').catch(() => {});
  const gh: any[] = [];
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async (input: any, init?: any) => {
    const url = new URL(typeof input === 'string' ? input : input.url ?? String(input));
    const method = init?.method ?? 'GET';
    if (url.pathname === '/search/issues') return json({ items: [] });
    if (url.pathname === '/repos/o/r') return json({ private: true });
    if (url.pathname === '/repos/o/r/issues' && method === 'POST') {
      const b = JSON.parse(String(init.body));
      gh.push({ id: 1, number: 1, title: b.title, body: b.body, html_url: 'https://github.com/o/r/issues/1', state: 'open', comments: 0, labels: [] });
      return json(gh[0], 201);
    }
    if (url.pathname === '/repos/o/r/issues') return json(gh);
    if (url.pathname === '/graphql') {
      const q = String(JSON.parse(String(init.body)).query);
      if (q.includes('ParentRelationships')) return json({ data: { repository: { issue_1: { number: 1, parent: null } } } });
      if (q.includes('OpenIssueLinkedPullRequests')) return json({ data: { repository: { issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } } });
      return json({ data: { repository: { issue: { number: 1, state: 'OPEN', stateReason: null, comments: { totalCount: 0 }, closedByPullRequestsReferences: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } } } });
    }
    return json([]);
  };
  const description = async () => (await harness.ctx.issues.get(ticket.id, 'company-1'))?.description;
  const sync = async () => {
    const result = await harness.performAction('sync.runNow', { companyId: 'company-1', waitForCompletion: true }) as { syncState: { status: string; createdIssuesCount?: number } };
    assert.equal(result.syncState.status, 'success');
    assert.equal(result.syncState.createdIssuesCount, 0);
  };

  await harness.performAction('issue.pushToGitHub', { companyId: 'company-1', issueId: ticket.id });
  await sync();
  assert.equal(await description(), 'private steering notes');

  // The working spec moves to the forge after the push; later edits there stay there.
  gh[0].body = `${gh[0].body}\n\nedited on GitHub`;
  await sync();
  assert.equal(await description(), 'private steering notes');
});
