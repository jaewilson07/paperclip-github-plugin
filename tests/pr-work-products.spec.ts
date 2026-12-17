import { strict as assert } from 'node:assert';
import test from 'node:test';

import {
  PR_WORK_PRODUCT_SOURCE,
  attachPullRequestWorkProducts,
  discoverAndAttachPullRequests,
  extractIssueIdentifiers,
  type NewPullRequestWorkProduct,
  type PullRequestSnapshot,
  type PullRequestSource,
  type ResolvedIssue,
  type WorkProductClient,
  type WorkProductRecord
} from '../src/pr-work-products.ts';

const COMPANY = 'company-a';

function fakeHost(issues: Record<string, ResolvedIssue>, products: Record<string, WorkProductRecord[]> = {}) {
  const writes: Array<{ op: 'create' | 'update'; target: string; body: unknown }> = [];
  let nextId = 1;
  const client: WorkProductClient = {
    async resolveIssue(identifier) {
      return issues[identifier] ?? null;
    },
    async listWorkProducts(issueId) {
      return products[issueId] ?? [];
    },
    async createWorkProduct(issueId, input: NewPullRequestWorkProduct) {
      writes.push({ op: 'create', target: issueId, body: input });
      (products[issueId] ??= []).push({ id: `wp-${nextId++}`, ...input });
    },
    async updateWorkProduct(id, patch) {
      writes.push({ op: 'update', target: id, body: patch });
      for (const list of Object.values(products)) {
        const hit = list.find((p) => p.id === id);
        if (hit) Object.assign(hit, patch);
      }
    }
  };
  return { client, writes, products };
}

function pr(overrides: Partial<PullRequestSnapshot> = {}): PullRequestSnapshot {
  return {
    repository: 'jaewilson07/comfyui-server',
    number: 195,
    url: 'https://github.com/jaewilson07/comfyui-server/pull/195',
    title: 'post-render QA gate',
    body: '',
    headRef: 'main-fix',
    state: 'open',
    merged: false,
    draft: false,
    ...overrides
  };
}

const issues = { 'DAT-2251': { id: 'issue-2251', companyId: COMPANY } };
const run = (client: WorkProductClient, snapshot: PullRequestSnapshot) =>
  attachPullRequestWorkProducts({ pr: snapshot, companyId: COMPANY, issuePrefix: 'DAT', client });

test('AC1: identifier in title, body or branch attaches a pull_request work product', async () => {
  for (const named of [
    { title: 'DAT-2251: QA gate' },
    { body: 'Paperclip: DAT-2251' },
    { headRef: 'feat/dat-2251-qa-gate' }
  ]) {
    const host = fakeHost(issues);
    const result = await run(host.client, pr(named));
    assert.deepEqual(result.created, ['DAT-2251']);
    assert.equal(host.writes.length, 1);
    const body = host.writes[0]!.body as NewPullRequestWorkProduct;
    assert.equal(host.writes[0]!.target, 'issue-2251');
    assert.equal(body.type, 'pull_request');
    assert.equal(body.url, 'https://github.com/jaewilson07/comfyui-server/pull/195');
    assert.equal(body.status, 'active');
    assert.equal(body.metadata.source, PR_WORK_PRODUCT_SOURCE);
  }
});

test('AC1: discovery attaches from a repo nobody mapped, and maps nothing', async () => {
  const host = fakeHost(issues);
  const source: PullRequestSource = {
    async listRepositoriesPushedSince() {
      return ['jaewilson07/comfyui-server'];
    },
    async listPullRequestsUpdatedSince() {
      return [pr({ title: 'DAT-2251 QA gate' }), pr({ number: 7, url: 'https://github.com/jaewilson07/comfyui-server/pull/7' })];
    }
  };
  const result = await discoverAndAttachPullRequests({
    source, companyId: COMPANY, issuePrefix: 'DAT', client: host.client, since: '2026-12-01T00:00:00Z'
  });
  assert.equal(result.repositoriesScanned, 1);
  assert.equal(result.pullRequestsScanned, 2);
  assert.deepEqual(result.created, ['DAT-2251']);
  assert.equal(host.writes.length, 1);
});

test('AC2: re-sync and a PR edit never create a duplicate', async () => {
  const host = fakeHost(issues);
  await run(host.client, pr({ title: 'DAT-2251 QA gate' }));
  await run(host.client, pr({ title: 'DAT-2251 QA gate' }));
  await run(host.client, pr({ title: 'DAT-2251 QA gate v2', body: 'DAT-2251 again, DAT-2251' }));
  assert.equal(host.writes.filter((w) => w.op === 'create').length, 1);
  assert.equal(host.products['issue-2251']!.length, 1);
});

test('AC3: open, draft, merged and closed update the existing work product', async () => {
  const host = fakeHost(issues);
  const named = { title: 'DAT-2251 QA gate' };
  await run(host.client, pr({ ...named, draft: true }));
  assert.equal(host.products['issue-2251']![0]!.status, 'draft');
  await run(host.client, pr({ ...named }));
  assert.equal(host.products['issue-2251']![0]!.status, 'active');
  await run(host.client, pr({ ...named, state: 'closed', merged: true }));
  assert.equal(host.products['issue-2251']![0]!.status, 'merged');
  await run(host.client, pr({ ...named, state: 'closed', merged: false }));
  assert.equal(host.products['issue-2251']![0]!.status, 'closed');
  assert.equal(host.products['issue-2251']!.length, 1);
});

test('AC4: no identifier, unknown identifier, wrong prefix and foreign company attach nothing and do not throw', async () => {
  const host = fakeHost({ ...issues, 'DAT-9': { id: 'issue-foreign', companyId: 'company-b' } });
  for (const named of [
    { title: 'no id here', headRef: 'fix/typo' },
    { title: 'DAT-99999 unknown' },
    { title: 'XDAT-2251 not ours', headRef: 'abc-dat-2251x' },
    { title: 'DAT-9 belongs to another company' }
  ]) {
    const result = await run(host.client, pr(named));
    assert.deepEqual(result.created, []);
    assert.deepEqual(result.errors, []);
  }
  assert.equal(host.writes.length, 0);
});

test('AC4: a host failure is reported on the result, not thrown', async () => {
  const host = fakeHost(issues);
  host.client.listWorkProducts = async () => {
    throw new Error('host 500');
  };
  const result = await run(host.client, pr({ title: 'DAT-2251' }));
  assert.deepEqual(result.errors, [{ identifier: 'DAT-2251', message: 'host 500' }]);
});

test('AC5: a work product attached by hand is neither duplicated nor overwritten', async () => {
  const byHand: WorkProductRecord = {
    id: 'hand-1',
    type: 'pull_request',
    url: 'https://github.com/jaewilson07/comfyui-server/pull/195',
    title: 'comfyui-server PR #195: post-render QA gate',
    status: 'ready_for_review',
    metadata: null
  };
  const host = fakeHost(issues, { 'issue-2251': [{ ...byHand }] });
  await run(host.client, pr({ title: 'DAT-2251 QA gate', state: 'closed', merged: true }));
  assert.equal(host.writes.length, 0);
  assert.deepEqual(host.products['issue-2251'], [byHand]);
});

test('identifier matching is case-insensitive, boundary-safe and de-duplicated', () => {
  assert.deepEqual(extractIssueIdentifiers({ title: 'dat-5 and DAT-5', body: 'DAT-6.', headRef: 'feat/dat-7-x' }, 'DAT'), [
    'DAT-5',
    'DAT-6',
    'DAT-7'
  ]);
  assert.deepEqual(extractIssueIdentifiers({ title: 'XDAT-5 DAT-5x', body: null, headRef: null }, 'DAT'), []);
});
