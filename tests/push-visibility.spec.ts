import { strict as assert } from 'node:assert';
import test from 'node:test';
import { createTestHarness } from '@paperclipai/plugin-sdk/testing';
import manifest from '../src/manifest.ts';
import plugin from '../src/worker.ts';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

for (const scenario of [
  { name: 'a public repository', repo: { private: false, visibility: 'public' }, allowed: false },
  { name: 'a repository whose visibility is not reported', repo: {}, allowed: false },
  { name: 'a private repository', repo: { private: true, visibility: 'private' }, allowed: true }
]) {
  test(`push to ${scenario.name} is ${scenario.allowed ? 'allowed' : 'refused'}`, async (t) => {
    const harness = createTestHarness({ manifest, config: { githubTokenRef: 'github-secret-ref' } });
    await plugin.definition.setup(harness.ctx);
    await harness.performAction('settings.saveRegistration', {
      companyId: 'company-1',
      mappings: [{ id: 'm', repositoryUrl: 'o/r', paperclipProjectName: 'E', paperclipProjectId: 'project-1', companyId: 'company-1' }]
    });
    const ticket = await harness.ctx.issues.create({ companyId: 'company-1', projectId: 'project-1', title: 'T', description: 'private notes' });
    (ticket as { identifier?: string }).identifier = 'DAT-1';

    const writes: string[] = [];
    const originalFetch = globalThis.fetch;
    t.after(() => { globalThis.fetch = originalFetch; });
    globalThis.fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const method = init?.method ?? 'GET';
      if (method !== 'GET') writes.push(`${method} ${url.pathname}`);
      if (url.pathname === '/repos/o/r') return json(scenario.repo);
      if (url.pathname === '/search/issues') return json({ items: [] });
      if (url.pathname === '/repos/o/r/issues' && method === 'POST') {
        return json({ id: 1, number: 1, title: 'T', body: 'b', html_url: 'https://github.com/o/r/issues/1', state: 'open', comments: 0 }, 201);
      }
      throw new Error(`Unexpected GitHub request: ${method} ${url}`);
    };

    const push = harness.performAction('issue.pushToGitHub', { companyId: 'company-1', issueId: ticket.id });
    if (scenario.allowed) {
      await push;
      assert.deepEqual(writes, ['POST /repos/o/r/issues']);
    } else {
      await assert.rejects(push, /not private/);
      assert.deepEqual(writes, []);
    }
  });
}
