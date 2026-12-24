import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { loadEnvironment } from '../src/env/environment.js';
import { environmentDown, processStart } from '../src/env/processes.js';
import { runCli } from '../src/index.js';

const repoRoot = resolve(import.meta.dirname, '../../../..');
const hasReleaseManager = existsSync(join(repoRoot, 'kits/assurance/release-manager/src'));

const BASE_KITS = [
  '@neusym/kit-tenancy@0.1.0',
  '@neusym/kit-secrets@0.1.0',
  '@neusym/kit-injection-guard@0.1.0',
  '@neusym/kit-tasks@0.1.0',
  '@neusym/kit-budget@0.1.0',
  '@neusym/kit-tool-gateway@0.1.0',
  '@neusym/kit-goals@0.1.0',
  '@neusym/kit-artifacts@0.1.0',
  '@neusym/kit-validators@0.1.0',
  '@neusym/kit-completion-gate@0.1.0',
];

/** A workspace folder: `extraKits` on the base set, with its kit configs, seeds and binding overrides. */
function workspace(
  root: string,
  name: string,
  opts: { extraKits?: string[]; kitConfigs?: object; budgetScopes?: object[]; agentDefs?: object[]; bindingOverrides?: object; level?: string } = {}
): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'workspace.json'),
    JSON.stringify({
      level: opts.level ?? 'draft',
      profile: 'test',
      kits: [...BASE_KITS, ...(opts.extraKits ?? [])],
      grants: { systemStore: ['tenancy'], ...((opts.extraKits ?? []).some((k) => k.includes('worker-pool')) ? { contextIssuer: ['worker-pool'] } : {}) },
      ...(opts.kitConfigs !== undefined ? { kitConfigs: opts.kitConfigs } : {}),
      ...(opts.bindingOverrides !== undefined ? { bindingOverrides: opts.bindingOverrides } : {}),
      ...(opts.budgetScopes !== undefined || opts.agentDefs !== undefined
        ? {
            domain: {
              seeds: {
                ...(opts.budgetScopes !== undefined ? { budgetScopes: opts.budgetScopes } : {}),
                ...(opts.agentDefs !== undefined ? { agentDefs: opts.agentDefs } : {}),
              },
            },
          }
        : {}),
    })
  );
  return dir;
}

const pool = (role: string) => ({
  extraKits: ['@neusym/kit-procedure-executor@0.1.0', '@neusym/kit-worker-pool@0.1.0'],
  kitConfigs: { 'worker-pool': { allowedRoles: [role] }, tasks: { allowedCreateRoles: ['*'] } },
});

/** A free TCP port on a loopback address. */
const freePort = (host = '127.0.0.1'): Promise<number> =>
  new Promise((done, fail) => {
    const srv = createServer();
    srv.listen(0, host, () => {
      const port = (srv.address() as { port: number }).port;
      srv.close(() => done(port));
    });
    srv.on('error', fail);
  });

describe('@neusym/cli env', () => {
  it('plans an environment of several workspaces and catches what keeps them from being one', async () => {
    const root = mkdtempSync(join(tmpdir(), 'neusym-env-plan-'));
    try {
      workspace(root, 'control', {
        extraKits: ['@neusym/kit-independent-review@0.1.0'],
        kitConfigs: { 'independent-review': { reviewerRole: 'checker' } },
        budgetScopes: [{ scopeId: 'shared', maxTokens: 1000 }],
      });
      workspace(root, 'writer', { ...pool('writer'), budgetScopes: [{ scopeId: 'shared', maxTokens: 1000 }] });
      workspace(root, 'checker', pool('checker'));
      workspace(root, 'writer-own-store', { ...pool('writer'), bindingOverrides: { store: { driver: '@neusym/driver-store-sqlite@0.1.0', config: { path: 'own.db' } } } });
      workspace(root, 'writer-other-seed', { ...pool('other'), budgetScopes: [{ scopeId: 'shared', maxTokens: 5 }] });
      const envFile = (name: string, members: object[], extra: object = {}) => {
        const file = join(root, `${name}.env.json`);
        writeFileSync(file, JSON.stringify({ name, members, ...extra }));
        return file;
      };
      const plan = async (file: string) => {
        const res = await runCli(['env', 'plan', file, '--json'], repoRoot, { env: {} });
        return { exitCode: res.exitCode, plan: JSON.parse(res.stdout) as { ok: boolean; findings: { check: string; members: string[]; message: string }[] } };
      };
      const control = { id: 'control', workspace: 'control', run: 'server' };
      const writer = { id: 'writer', workspace: 'writer', run: 'worker' };
      const checker = { id: 'checker', workspace: 'checker', run: 'worker' };

      const good = await plan(envFile('good', [control, writer, checker]));
      assert.deepEqual([good.exitCode, good.plan.ok, good.plan.findings], [0, true, []]);
      const text = (await runCli(['env', 'plan', join(root, 'good.env.json')], repoRoot, { env: {} })).stdout;
      assert.match(text, /environment good: 3 member\(s\) · ok/);

      const checksOf = async (file: string) => (await plan(file)).plan.findings.map((f) => f.check);
      assert.deepEqual(await checksOf(envFile('store', [control, { id: 'w2', workspace: 'writer-own-store', run: 'worker' }, checker])), ['shared_binding']);
      assert.deepEqual(await checksOf(envFile('servers', [control, { ...writer, run: 'server' }, checker])), ['one_server']);
      assert.deepEqual(await checksOf(envFile('roles', [control, writer, { id: 'writer-2', workspace: 'writer', run: 'worker' }, checker])), ['role_served_once']);
      assert.deepEqual(await checksOf(envFile('shared-ok', [control, writer, { id: 'writer-2', workspace: 'writer', run: 'worker' }, checker], { sharedRoles: ['writer'] })), []);
      assert.deepEqual(await checksOf(envFile('reviewers', [control, writer])), ['reviewer_role_served']);
      const seeds = await plan(envFile('seeds', [control, writer, checker, { id: 'other', workspace: 'writer-other-seed', run: 'worker' }]));
      assert.deepEqual(seeds.plan.findings.map((f) => [f.check, f.members]), [['seed_conflict', ['control', 'writer', 'other']]]);
      assert.equal(seeds.exitCode, 1);
      assert.match(seeds.plan.findings[0]!.message, /budget-scope:shared/);

      // Saying what a seed means without it (`activate: true`) is no other content; `false` is.
      const agent = { name: 'scribe', instructions: 'Write notes.' };
      workspace(root, 'agent-plain', { extraKits: ['@neusym/kit-harness@0.1.0'], agentDefs: [agent] });
      workspace(root, 'agent-active', { extraKits: ['@neusym/kit-harness@0.1.0'], agentDefs: [{ ...agent, activate: true }] });
      workspace(root, 'agent-held', { extraKits: ['@neusym/kit-harness@0.1.0'], agentDefs: [{ ...agent, activate: false }] });
      const agentMember = (id: string) => ({ id, workspace: id, run: 'worker' });
      assert.deepEqual(await checksOf(envFile('same-agent', [agentMember('agent-plain'), agentMember('agent-active')])), []);
      assert.deepEqual(await checksOf(envFile('held-agent', [agentMember('agent-plain'), agentMember('agent-held')])), ['seed_conflict']);

      // The seeds of every member, each opened with its own environment.
      const seedsOfAll = await runCli(['seeds', 'status', join(root, 'good.env.json')], repoRoot, { env: {} });
      assert.equal(seedsOfAll.exitCode, 0);
      assert.match(seedsOfAll.stdout, /^environment good:\nmember control:\n {2}seeds · tenant default · nothing differs from the store; 1 not stored yet/);
      assert.match(seedsOfAll.stdout, /member writer:/);
      assert.match(seedsOfAll.stdout, /member checker:\n {2}This workspace declares no seeds\./);
      const seedsJson = JSON.parse((await runCli(['seeds', 'status', join(root, 'good.env.json'), '--json'], repoRoot, { env: {} })).stdout) as { members: { id: string; drift: number }[] };
      assert.deepEqual(seedsJson.members.map((m) => [m.id, m.drift]), [['control', 0], ['writer', 0], ['checker', 0]]);

      // A set that does not plan is never started.
      await assert.rejects(runCli(['env', 'up', join(root, 'servers.env.json')], repoRoot, { env: {} }), /does not plan, so nothing was started/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('checks that canaries and eval trials reach the members that run agents', { skip: !hasReleaseManager && 'EE release-manager kit not present in OSS checkout' }, async () => {
    const root = mkdtempSync(join(tmpdir(), 'neusym-env-routing-'));
    try {
      workspace(root, 'control', {
        extraKits: ['@neusym/kit-independent-review@0.1.0'],
        kitConfigs: { 'independent-review': { reviewerRole: 'checker' } },
      });
      workspace(root, 'writer', pool('writer'));
      workspace(root, 'checker', pool('checker'));
      const envFile = (name: string, members: object[]) => {
        const file = join(root, `${name}.env.json`);
        writeFileSync(file, JSON.stringify({ name, members }));
        return file;
      };
      const plan = async (file: string) => {
        const res = await runCli(['env', 'plan', file, '--json'], repoRoot, { env: {} });
        return { exitCode: res.exitCode, plan: JSON.parse(res.stdout) as { ok: boolean; findings: { check: string; members: string[]; message: string }[] } };
      };
      const checksOf = async (file: string) => (await plan(file)).plan.findings.map((f) => f.check);
      const control = { id: 'control', workspace: 'control', run: 'server' };
      const writer = { id: 'writer', workspace: 'writer', run: 'worker' };
      const checker = { id: 'checker', workspace: 'checker', run: 'worker' };

      // A member that runs agents with no releases@1 while another starts canaries; trials served only above draft.
      workspace(root, 'releaser', {
        extraKits: ['@neusym/kit-harness@0.1.0', '@neusym/kit-evals@0.1.0', '@neusym/kit-release-manager@0.1.0'],
        kitConfigs: { evals: { trialRole: 'eval' } },
      });
      workspace(root, 'agents', {
        extraKits: ['@neusym/kit-harness@0.1.0', '@neusym/kit-worker-pool@0.1.0'],
        kitConfigs: { 'worker-pool': { allowedRoles: ['eval'] } },
      });
      const agentsMember = { id: 'agents', workspace: 'agents', run: 'worker' };
      const releaser = { id: 'releaser', workspace: 'releaser', run: 'worker' };
      assert.deepEqual(await checksOf(envFile('routing', [control, writer, checker, releaser, agentsMember])), ['release_routing']);
      // The agents load release-manager, as they must; the trials then need a member at draft or below.
      const agentsKits = ['@neusym/kit-harness@0.1.0', '@neusym/kit-worker-pool@0.1.0', '@neusym/kit-evals@0.1.0', '@neusym/kit-release-manager@0.1.0'];
      workspace(root, 'agents-routed', { extraKits: agentsKits, kitConfigs: { 'worker-pool': { allowedRoles: ['eval'] } } });
      assert.deepEqual(await checksOf(envFile('routed', [control, writer, checker, releaser, { id: 'agents', workspace: 'agents-routed', run: 'worker' }])), []);
      workspace(root, 'agents-commit', {
        level: 'commit',
        extraKits: [...agentsKits, '@neusym/kit-action-gate@0.1.0', '@neusym/kit-operation-journal@0.1.0', '@neusym/kit-audit-ledger@0.1.0', '@neusym/kit-approvals@0.1.0'],
        kitConfigs: { 'worker-pool': { allowedRoles: ['eval'] } },
      });
      const atCommit = await plan(envFile('trials', [control, writer, checker, releaser, { id: 'agents', workspace: 'agents-commit', run: 'worker' }]));
      assert.deepEqual(atCommit.plan.findings.map((f) => f.check), ['trial_role_served', 'trial_role_served'], JSON.stringify(atCommit.plan.findings));
      assert.match(atCommit.plan.findings[0]!.message, /"agents" runs at commit/);

    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('starts every member as its own process, reports them, starts nothing twice, and stops them', async () => {
    const root = mkdtempSync(join(tmpdir(), 'neusym-env-up-'));
    const file = join(root, 'env.json');
    try {
      workspace(root, 'control');
      workspace(root, 'writer', pool('writer'));
      const port = await freePort();
      writeFileSync(join(root, 'control.env'), '# the operator token\nNEUSYM_OPERATOR_TOKEN="op-secret-token"\n');
      writeFileSync(
        file,
        JSON.stringify({
          name: 'small',
          runDir: 'run',
          members: [
            { id: 'control', workspace: 'control', run: 'server', envFile: 'control.env', args: ['--port', String(port)] },
            { id: 'writer', workspace: 'writer', run: 'worker' },
          ],
        })
      );
      const cli = (sub: string) => runCli(['env', sub, file], repoRoot, { env: { PATH: process.env.PATH } });
      try {
        const up = await cli('up');
        assert.match(up.stdout, /started control, writer/);
        assert.doesNotMatch(up.stdout, /op-secret-token/);
        if (process.platform !== 'win32') assert.equal(statSync(join(root, 'run')).mode & 0o777, 0o700);
        const status = (await cli('status')).stdout;
        assert.match(status, /2\/2 running/);
        assert.match(status, /control {2}server {2}running {2}pid=\d+ {2}up \d+s {2}answers/);
        assert.match(status, /writer {2}worker {2}running {2}pid=\d+/);
        // A second `up` leaves running members alone.
        assert.match((await cli('up')).stdout, /every member already runs/);
      } finally {
        const down = await cli('down');
        assert.match(down.stdout, /stopped writer, control/);
      }
      assert.match((await cli('status')).stdout, /0\/2 running/);
      assert.equal(existsSync(join(root, 'run', 'control.pid')), false);
      assert.ok(existsSync(join(root, 'run', 'control.log')));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('waits for a server on IPv6 with its own certificate, and lets one command at a time start or stop members', async () => {
    const root = mkdtempSync(join(tmpdir(), 'neusym-env-tls-'));
    const file = join(root, 'env.json');
    try {
      workspace(root, 'control');
      workspace(root, 'writer', pool('writer'));
      // `::1` where the host has it (a container may not).
      const host = await freePort('::1').then(() => '::1', () => '127.0.0.1');
      const port = await freePort(host);
      execFileSync(
        'openssl',
        ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-days', '1', '-subj', '/CN=neusym.example', '-keyout', join(root, 'tls.key'), '-out', join(root, 'tls.crt')],
        { stdio: 'ignore' }
      );
      writeFileSync(join(root, 'control.env'), `NEUSYM_OPERATOR_TOKEN=op-secret-token\nNEUSYM_TLS_CERT_FILE=${join(root, 'tls.crt')}\nNEUSYM_TLS_KEY_FILE=${join(root, 'tls.key')}\n`);
      writeFileSync(
        file,
        JSON.stringify({
          name: 'secure',
          runDir: 'run',
          members: [
            { id: 'control', workspace: 'control', run: 'server', envFile: 'control.env', args: ['--host', host, '--port', String(port)] },
            { id: 'writer', workspace: 'writer', run: 'worker' },
          ],
        })
      );
      const cli = (sub: string) => runCli(['env', sub, file], repoRoot, { env: { PATH: process.env.PATH } });
      // The hold of a command that crashed is taken over.
      mkdirSync(join(root, 'run'));
      writeFileSync(join(root, 'run', '.held'), JSON.stringify({ pid: process.pid, processStart: 'an earlier start' }));
      try {
        const [first, second] = await Promise.allSettled([cli('up'), cli('up')]);
        const results = [first, second].map((r) => (r.status === 'fulfilled' ? r.value.stdout : String(r.reason)));
        assert.equal(results.filter((r) => /started control, writer/.test(r)).length, 1, results.join('\n'));
        assert.equal(results.filter((r) => /Another command \(pid \d+\) is starting or stopping the members of environment "secure"/.test(r)).length, 1, results.join('\n'));
        assert.match((await cli('status')).stdout, /2\/2 running\n {2}control .* answers\n/);
        assert.match((await cli('up')).stdout, /every member already runs/, 'the first command let go');
        assert.match((await cli('down')).stdout, /stopped writer, control/);
      } finally {
        await cli('down');
      }
      assert.deepEqual(readdirSync(join(root, 'run')).sort(), ['control.log', 'writer.log']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('never signals a process that only has the number of an old pid file, and says when it could not stop a member', { skip: process.platform === 'win32' && 'a process start cannot be read on Windows' }, async () => {
    const root = mkdtempSync(join(tmpdir(), 'neusym-env-pid-'));
    const file = join(root, 'env.json');
    const other = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
    const realKill = process.kill;
    try {
      workspace(root, 'writer', pool('writer'));
      writeFileSync(file, JSON.stringify({ name: 'small', runDir: 'run', members: [{ id: 'writer', workspace: 'writer', run: 'worker' }] }));
      mkdirSync(join(root, 'run'));
      const pidFile = join(root, 'run', 'writer.pid');
      const cli = (sub: string) => runCli(['env', sub, file], repoRoot, { env: {} });
      // The number an ended member had, now another process's: with another start, or none on record.
      for (const old of [{ processStart: 'an earlier start' }, {}]) {
        writeFileSync(pidFile, JSON.stringify({ pid: other.pid, startedAt: '2026-01-01T00:00:00.000Z', run: 'worker', ...old }));
        assert.match((await cli('status')).stdout, /0\/1 running/);
        assert.match((await cli('down')).stdout, /nothing was running/);
        assert.equal(existsSync(pidFile), false, 'the old pid file is cleared away');
        assert.ok(processStart(other.pid!), 'the other process still runs');
      }
      // A member this user may not signal: reported, not forgotten.
      writeFileSync(pidFile, JSON.stringify({ pid: other.pid, startedAt: new Date().toISOString(), run: 'worker', processStart: processStart(other.pid!) }));
      process.kill = () => {
        throw Object.assign(new Error('not permitted'), { code: 'EPERM' });
      };
      assert.deepEqual(await environmentDown(loadEnvironment(file), { graceMs: 100 }), { stopped: [], stillRunning: ['writer'] });
      assert.ok(existsSync(pidFile));
      process.kill = realKill;
      // The process a member was started as is stopped.
      assert.deepEqual(await environmentDown(loadEnvironment(file)), { stopped: ['writer'], stillRunning: [] });
      assert.equal(processStart(other.pid!), undefined);
    } finally {
      process.kill = realKill;
      other.kill('SIGKILL');
      rmSync(root, { recursive: true, force: true });
    }
  });
});
