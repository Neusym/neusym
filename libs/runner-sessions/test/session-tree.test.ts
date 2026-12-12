import assert from 'node:assert/strict';
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  applyArchiveToTree,
  CODE_SESSION_ARCHIVE_CONFLICT,
  CODE_SESSION_UNSAFE_SYMLINK,
  computeTreeDigest,
  RUNNER_SESSION_ARCHIVE_FORMAT,
  validateSessionArchive,
  type RunnerSessionArchive,
  type RunnerTreeEntry,
} from '@neusym/contract-runner';
import { mergeText3Way } from '@neusym/lib-workspace-merge';
import { sha256Hex } from '@neusym/sdk';
import {
  applySessionArchivesToDir,
  applySessionArchiveToDir,
  diffTrees,
  isRelativeSymlinkWithinTree,
  readSessionFileNoFollow,
  scanTree,
  snapshotTree,
} from '../src/session-tree.js';

const codeOf = (err: unknown): unknown => (err as { code?: unknown } | null)?.code;

/** The archive a session export would produce for `baseDir` changed into `workDir`. */
function archiveBetween(baseDir: string, workDir: string): { archive: RunnerSessionArchive; base: readonly RunnerTreeEntry[] } {
  const base = scanTree(baseDir);
  const current = scanTree(workDir);
  const entries = diffTrees(base, current, (rel, max) => readSessionFileNoFollow(join(workDir, rel), max), 1 << 20);
  return {
    base,
    archive: {
      format: RUNNER_SESSION_ARCHIVE_FORMAT,
      sessionId: 'ses_' + 'd'.repeat(32),
      claimEpoch: 1,
      baseDigestSha256: computeTreeDigest(base),
      resultDigestSha256: computeTreeDigest(current),
      entries,
    },
  };
}

function symlinkArchive(links: Readonly<Record<string, string>>): RunnerSessionArchive {
  const tree: RunnerTreeEntry[] = Object.entries(links).map(([path, target]) => ({
    path,
    kind: 'symlink',
    sha256: sha256Hex(target),
    symlinkTarget: target,
  }));
  return {
    format: RUNNER_SESSION_ARCHIVE_FORMAT,
    sessionId: 'ses_' + 'e'.repeat(32),
    claimEpoch: 1,
    baseDigestSha256: computeTreeDigest([]),
    resultDigestSha256: computeTreeDigest(tree),
    entries: tree.map((e) => ({ path: e.path, kind: 'symlink', sha256: e.sha256, symlinkTarget: e.symlinkTarget! })),
  };
}

describe('runner@1 pure tree-digest and archive helpers', () => {
  it('computes deterministic tree digests, applies archives purely, and rejects traversal paths', () => {
    const base: RunnerTreeEntry[] = [
      { path: 'a.txt', kind: 'file', mode: 0o644, sha256: sha256Hex('hello') },
      { path: 'b.sh', kind: 'file', mode: 0o644, sha256: sha256Hex('echo 1') },
    ];
    const baseDigest = computeTreeDigest(base);
    // Order-independent
    assert.equal(computeTreeDigest([base[1]!, base[0]!]), baseDigest);

    const newFileHash = sha256Hex('world');
    const linkTarget = 'a.txt';
    const nextTree: RunnerTreeEntry[] = [
      { path: 'a.txt', kind: 'file', mode: 0o644, sha256: sha256Hex('hello') },
      { path: 'b.sh', kind: 'file', mode: 0o755, sha256: sha256Hex('echo 1') },
      { path: 'c.txt', kind: 'file', mode: 0o600, sha256: newFileHash },
      { path: 'link', kind: 'symlink', sha256: sha256Hex(linkTarget), symlinkTarget: linkTarget },
    ];
    const archive: RunnerSessionArchive = {
      format: RUNNER_SESSION_ARCHIVE_FORMAT,
      sessionId: 'ses_' + 'a'.repeat(32),
      claimEpoch: 1,
      baseDigestSha256: baseDigest,
      resultDigestSha256: computeTreeDigest(nextTree),
      entries: [
        { path: 'b.sh', kind: 'file', mode: 0o755, sha256: sha256Hex('echo 1') },
        {
          path: 'c.txt',
          kind: 'file',
          mode: 0o600,
          sha256: newFileHash,
          contentBase64: Buffer.from('world', 'utf8').toString('base64'),
        },
        { path: 'link', kind: 'symlink', sha256: sha256Hex(linkTarget), symlinkTarget: linkTarget },
      ],
    };

    const applied = applyArchiveToTree(base, archive);
    assert.deepEqual(applied, nextTree);

    // Reject traversal path
    assert.throws(
      () =>
        validateSessionArchive({
          ...archive,
          entries: [{ path: '../escape.txt', kind: 'deleted' }],
        }),
      /unsafe/i
    );
  });

  it('session-tree applySessionArchiveToDir rejects escaping symlinks and writes through symlink parents', () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-tree-apply-'));
    try {
      const baseDigest = computeTreeDigest([]);
      const badTarget = '../../etc/passwd';
      const badLinkEntry: RunnerTreeEntry = {
        path: 'sub/bad-link',
        kind: 'symlink',
        sha256: sha256Hex(badTarget),
        symlinkTarget: badTarget,
      };
      const escapingArchive: RunnerSessionArchive = {
        format: RUNNER_SESSION_ARCHIVE_FORMAT,
        sessionId: 'ses_' + 'b'.repeat(32),
        claimEpoch: 1,
        baseDigestSha256: baseDigest,
        resultDigestSha256: computeTreeDigest([badLinkEntry]),
        entries: [
          {
            path: 'sub/bad-link',
            kind: 'symlink',
            sha256: badLinkEntry.sha256,
            symlinkTarget: badTarget,
          },
        ],
      };
      assert.throws(
        () => applySessionArchiveToDir(dir, escapingArchive),
        (err: unknown) => (err as { code?: unknown }).code === CODE_SESSION_UNSAFE_SYMLINK
      );

      // Symlinked parent directory on disk must refuse writes
      const outside = mkdtempSync(join(tmpdir(), 'neusym-tree-outside-'));
      try {
        symlinkSync(outside, join(dir, 'linked-dir'));
        const content = Buffer.from('owned', 'utf8');
        const fileHash = sha256Hex('owned');
        const parentEscapeArchive: RunnerSessionArchive = {
          format: RUNNER_SESSION_ARCHIVE_FORMAT,
          sessionId: 'ses_' + 'c'.repeat(32),
          claimEpoch: 1,
          baseDigestSha256: baseDigest,
          resultDigestSha256: computeTreeDigest([
            { path: 'linked-dir/pwn.txt', kind: 'file', mode: 0o644, sha256: fileHash },
          ]),
          entries: [
            {
              path: 'linked-dir/pwn.txt',
              kind: 'file',
              mode: 0o644,
              sha256: fileHash,
              contentBase64: content.toString('base64'),
            },
          ],
        };
        assert.throws(
          () => applySessionArchiveToDir(dir, parentEscapeArchive),
          (err: unknown) => (err as { code?: unknown }).code === CODE_SESSION_UNSAFE_SYMLINK
        );
        assert.equal(existsSync(join(outside, 'pwn.txt')), false);
      } finally {
        rmSync(outside, { recursive: true, force: true });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('runner session trees: symlinks that only resolve outside, and file/folder changes', () => {
  it('refuses `..` after a name, which can climb through another link', () => {
    assert.equal(isRelativeSymlinkWithinTree('a/b', '..'), true);
    assert.equal(isRelativeSymlinkWithinTree('x/y/l', '../../z/w'), true);
    assert.equal(isRelativeSymlinkWithinTree('x/l', './../z'), true);
    assert.equal(isRelativeSymlinkWithinTree('c', 'a/b/..'), false);
    assert.equal(isRelativeSymlinkWithinTree('c', 'a/../b'), false);
    assert.equal(isRelativeSymlinkWithinTree('x/l', '../../z'), false);
    assert.equal(isRelativeSymlinkWithinTree('l', '/etc/passwd'), false);
  });

  it('snapshotTree does not copy a link that leaves the tree through another link', () => {
    const root = mkdtempSync(join(tmpdir(), 'neusym-snap-chain-'));
    try {
      const src = join(root, 'src');
      const dest = join(root, 'dest');
      mkdirSync(join(src, 'a'), { recursive: true });
      mkdirSync(dest);
      symlinkSync('..', join(src, 'a', 'b'));
      symlinkSync('a/b/..', join(src, 'c'));
      // The text of c normalizes to "a", but the kernel lands in the folder above src. (Node's
      // JavaScript realpathSync normalizes link text the same wrong way; the native one asks the kernel.)
      assert.equal(realpathSync.native(join(src, 'c')), realpathSync.native(root));
      const entries = snapshotTree(src, dest, { excludeDirs: new Set(), excludePatterns: [] });
      assert.deepEqual(
        entries.map((e) => e.path),
        ['a/b']
      );
      assert.equal(existsSync(join(dest, 'c')), false);
      assert.equal(lstatSync(join(dest, 'a', 'b')).isSymbolicLink(), true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('applySessionArchiveToDir refuses links that resolve outside, however they get there', () => {
    const root = mkdtempSync(join(tmpdir(), 'neusym-apply-chain-'));
    try {
      const dir = join(root, 'dir');
      const outside = join(root, 'outside');
      mkdirSync(dir);
      mkdirSync(outside);
      const unsafe = (err: unknown) => codeOf(err) === CODE_SESSION_UNSAFE_SYMLINK;

      // Two links that are each "inside" by their text: c -> a/b/.. climbs above dir through a/b -> ..
      assert.throws(() => applySessionArchiveToDir(dir, symlinkArchive({ 'a/b': '..', c: 'a/b/..' })), unsafe);
      assert.equal(existsSync(join(dir, 'a')), false, 'nothing is written before the archive is refused');

      // A link already in dir that leads outside (as a snapshot would have skipped) is not a way out either.
      symlinkSync(outside, join(dir, 'lib'));
      assert.throws(() => applySessionArchiveToDir(dir, symlinkArchive({ x: 'lib/secret' })), unsafe);
      assert.equal(existsSync(join(dir, 'x')), false);
      rmSync(join(dir, 'lib'));

      // An archive must not send a link already in dir outside by turning a folder it passes into a link.
      mkdirSync(join(dir, 'p', 'q'), { recursive: true });
      writeFileSync(join(dir, 'p', 'q', 'f.txt'), 'f', 'utf8');
      symlinkSync('p/q/../..', join(dir, 'old'));
      const baseTree: RunnerTreeEntry[] = [
        { path: 'old', kind: 'symlink', sha256: sha256Hex('p/q/../..'), symlinkTarget: 'p/q/../..' },
        { path: 'p/q/f.txt', kind: 'file', mode: lstatSync(join(dir, 'p', 'q', 'f.txt')).mode & 0o777, sha256: sha256Hex('f') },
      ];
      const redirected: RunnerTreeEntry[] = [
        baseTree[0]!,
        { path: 'p/q', kind: 'symlink', sha256: sha256Hex('..'), symlinkTarget: '..' },
      ];
      assert.throws(
        () =>
          applySessionArchiveToDir(dir, {
            format: RUNNER_SESSION_ARCHIVE_FORMAT,
            sessionId: 'ses_' + 'f'.repeat(32),
            claimEpoch: 1,
            baseDigestSha256: computeTreeDigest(baseTree),
            resultDigestSha256: computeTreeDigest(redirected),
            entries: [
              { path: 'p/q', kind: 'symlink', sha256: sha256Hex('..'), symlinkTarget: '..' },
              { path: 'p/q/f.txt', kind: 'deleted' },
            ],
          }),
        unsafe
      );
      assert.equal(readFileSync(join(dir, 'p', 'q', 'f.txt'), 'utf8'), 'f');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('applies a path that changes between file, folder and link, like applyArchiveToTree', () => {
    const root = mkdtempSync(join(tmpdir(), 'neusym-apply-kinds-'));
    try {
      const build = (dir: string): void => {
        mkdirSync(join(dir, 'folder-to-file', 'sub'), { recursive: true });
        mkdirSync(join(dir, 'folder-to-link'), { recursive: true });
        writeFileSync(join(dir, 'keep.txt'), 'keep', 'utf8');
        writeFileSync(join(dir, 'file-to-folder'), 'was a file', 'utf8');
        writeFileSync(join(dir, 'folder-to-file', 'x.txt'), 'x', 'utf8');
        writeFileSync(join(dir, 'folder-to-file', 'sub', 'y.txt'), 'y', 'utf8');
        writeFileSync(join(dir, 'folder-to-link', 'q.txt'), 'q', 'utf8');
        symlinkSync('keep.txt', join(dir, 'link-to-folder'));
      };
      const baseDir = join(root, 'base');
      const workDir = join(root, 'work');
      const targetDir = join(root, 'target');
      for (const d of [baseDir, workDir, targetDir]) build(d);

      // What the session did:
      rmSync(join(workDir, 'file-to-folder'));
      mkdirSync(join(workDir, 'file-to-folder'));
      writeFileSync(join(workDir, 'file-to-folder', 'inner.txt'), 'now a folder', 'utf8');
      rmSync(join(workDir, 'folder-to-file'), { recursive: true });
      writeFileSync(join(workDir, 'folder-to-file'), 'now a file', 'utf8');
      rmSync(join(workDir, 'folder-to-link'), { recursive: true });
      symlinkSync('keep.txt', join(workDir, 'folder-to-link'));
      rmSync(join(workDir, 'link-to-folder'));
      mkdirSync(join(workDir, 'link-to-folder'));
      writeFileSync(join(workDir, 'link-to-folder', 'z.txt'), 'z', 'utf8');

      const { archive, base } = archiveBetween(baseDir, workDir);
      const pure = applyArchiveToTree(base, archive);
      const applied = applySessionArchiveToDir(targetDir, archive);
      assert.equal(applied.resultDigestSha256, archive.resultDigestSha256);
      assert.equal(computeTreeDigest(pure), applied.resultDigestSha256);
      assert.equal(readFileSync(join(targetDir, 'file-to-folder', 'inner.txt'), 'utf8'), 'now a folder');
      assert.equal(readFileSync(join(targetDir, 'folder-to-file'), 'utf8'), 'now a file');
      assert.equal(readlinkSync(join(targetDir, 'folder-to-link')), 'keep.txt');
      assert.equal(lstatSync(join(targetDir, 'link-to-folder')).isDirectory(), true);

      // A folder that still holds something the archive does not describe (an ignored folder) is
      // never removed, and nothing else in the archive is applied either.
      const guarded = join(root, 'guarded');
      build(guarded);
      mkdirSync(join(guarded, 'folder-to-file', 'node_modules'));
      writeFileSync(join(guarded, 'folder-to-file', 'node_modules', 'dep.js'), 'dep', 'utf8');
      assert.throws(() => applySessionArchiveToDir(guarded, archive), /node_modules\/dep\.js/);
      assert.equal(readFileSync(join(guarded, 'folder-to-file', 'node_modules', 'dep.js'), 'utf8'), 'dep');
      assert.equal(readFileSync(join(guarded, 'file-to-folder'), 'utf8'), 'was a file');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });


  it('supports domain-agnostic 3-way text merge on parallel archives while failing closed on real conflicts, binary files, and deletions', () => {
    // 1. Direct unit checks on mergeText3Way
    const baseDoc = ['Section 1', 'line a', 'line b', 'Section 2', 'line c', 'line d', 'Section 3', 'line e', ''].join('\n');
    const oursDoc = ['Section 1', 'line a (edited)', 'line b', 'Section 2', 'line c', 'line d', 'Section 3', 'line e', ''].join('\n');
    const theirsDoc = ['Section 1', 'line a', 'line b', 'Section 2', 'line c', 'line d', 'Section 3', 'line e (edited)', ''].join('\n');
    const clean = mergeText3Way(baseDoc, oursDoc, theirsDoc);
    assert.equal(clean.ok, true);
    if (clean.ok) {
      assert.equal(
        clean.merged,
        ['Section 1', 'line a (edited)', 'line b', 'Section 2', 'line c', 'line d', 'Section 3', 'line e (edited)', ''].join('\n')
      );
    }
    // Identical edits converge cleanly
    assert.deepEqual(mergeText3Way(baseDoc, oursDoc, oursDoc), { ok: true, merged: oursDoc });
    // Adjacent or overlapping edits fail closed
    const adjOurs = ['Section 1', 'line a (v1)', 'line b', 'Section 2', 'line c', 'line d', 'Section 3', 'line e', ''].join('\n');
    const adjTheirs = ['Section 1', 'line a', 'line b (v2)', 'Section 2', 'line c', 'line d', 'Section 3', 'line e', ''].join('\n');
    const adjRes = mergeText3Way(baseDoc, adjOurs, adjTheirs);
    assert.equal(adjRes.ok, false);
    if (!adjRes.ok) {
      assert.ok(adjRes.conflicts.length >= 1);
    }

    // 2. Disk-level applySessionArchivesToDir tests
    const root = mkdtempSync(join(tmpdir(), 'neusym-3way-merge-'));
    try {
      const baseDir = join(root, 'base');
      mkdirSync(baseDir, { recursive: true });
      writeFileSync(join(baseDir, 'document.md'), baseDoc, 'utf8');
      writeFileSync(join(baseDir, 'other.txt'), 'untouched\n', 'utf8');
      writeFileSync(join(baseDir, 'blob.bin'), Buffer.from([0x00, 0x01, 0x02, 0x03]));
      const baseEntries = scanTree(baseDir);

      const makeArchive = (name: string, mutate: (d: string) => void): RunnerSessionArchive => {
        const work = join(root, name);
        cpSync(baseDir, work, { recursive: true });
        mutate(work);
        return archiveBetween(baseDir, work).archive;
      };

      const archTop = makeArchive('w-top', (d) => {
        writeFileSync(join(d, 'document.md'), oursDoc, 'utf8');
        writeFileSync(join(d, 'from-top.txt'), 'top\n', 'utf8');
      });
      const archBottom = makeArchive('w-bottom', (d) => {
        writeFileSync(join(d, 'document.md'), theirsDoc, 'utf8');
        writeFileSync(join(d, 'from-bottom.txt'), 'bottom\n', 'utf8');
      });

      // Default strategy ('fail') rejects overlapping paths unchanged
      const targetFail = join(root, 'target-fail');
      cpSync(baseDir, targetFail, { recursive: true });
      assert.throws(
        () => applySessionArchivesToDir(targetFail, baseEntries, [archTop, archBottom]),
        (err: unknown) => codeOf(err) === CODE_SESSION_ARCHIVE_CONFLICT
      );
      assert.equal(readFileSync(join(targetFail, 'document.md'), 'utf8'), baseDoc);
      assert.equal(existsSync(join(targetFail, 'from-top.txt')), false);

      // 'text-merge-3way' merges non-overlapping top + bottom edits cleanly and verifies tree digest
      const targetOk = join(root, 'target-ok');
      cpSync(baseDir, targetOk, { recursive: true });
      const applied = applySessionArchivesToDir(targetOk, baseEntries, [archTop, archBottom], {
        conflictStrategy: 'text-merge-3way',
      });
      assert.equal(
        readFileSync(join(targetOk, 'document.md'), 'utf8'),
        ['Section 1', 'line a (edited)', 'line b', 'Section 2', 'line c', 'line d', 'Section 3', 'line e (edited)', ''].join('\n')
      );
      assert.equal(readFileSync(join(targetOk, 'from-top.txt'), 'utf8'), 'top\n');
      assert.equal(readFileSync(join(targetOk, 'from-bottom.txt'), 'utf8'), 'bottom\n');
      assert.equal(applied.resultDigestSha256, computeTreeDigest(scanTree(targetOk)));

      // Same-line conflict -> fail-closed with zero disk mutations
      const archSameLine = makeArchive('w-same-line', (d) => {
        writeFileSync(
          join(d, 'document.md'),
          ['Section 1', 'line a (different)', 'line b', 'Section 2', 'line c', 'line d', 'Section 3', 'line e', ''].join('\n'),
          'utf8'
        );
      });
      const targetConflict = join(root, 'target-conflict');
      cpSync(baseDir, targetConflict, { recursive: true });
      assert.throws(
        () =>
          applySessionArchivesToDir(targetConflict, baseEntries, [archTop, archSameLine], {
            conflictStrategy: 'text-merge-3way',
          }),
        (err: unknown) => codeOf(err) === CODE_SESSION_ARCHIVE_CONFLICT
      );
      assert.equal(readFileSync(join(targetConflict, 'document.md'), 'utf8'), baseDoc);
      assert.equal(existsSync(join(targetConflict, 'from-top.txt')), false);

      // Binary (NUL-byte) conflict -> fail-closed
      const archBinA = makeArchive('w-bin-a', (d) => writeFileSync(join(d, 'blob.bin'), Buffer.from([0x00, 0x09, 0x02, 0x03])));
      const archBinB = makeArchive('w-bin-b', (d) => writeFileSync(join(d, 'blob.bin'), Buffer.from([0x00, 0x01, 0x02, 0x08])));
      const targetBin = join(root, 'target-bin');
      cpSync(baseDir, targetBin, { recursive: true });
      assert.throws(
        () =>
          applySessionArchivesToDir(targetBin, baseEntries, [archBinA, archBinB], {
            conflictStrategy: 'text-merge-3way',
          }),
        (err: unknown) => codeOf(err) === CODE_SESSION_ARCHIVE_CONFLICT
      );
      assert.deepEqual(readFileSync(join(targetBin, 'blob.bin')), Buffer.from([0x00, 0x01, 0x02, 0x03]));

      // Delete vs edit conflict -> fail-closed
      const archDel = makeArchive('w-del', (d) => rmSync(join(d, 'document.md')));
      const targetDel = join(root, 'target-del');
      cpSync(baseDir, targetDel, { recursive: true });
      assert.throws(
        () =>
          applySessionArchivesToDir(targetDel, baseEntries, [archTop, archDel], {
            conflictStrategy: 'text-merge-3way',
          }),
        (err: unknown) => codeOf(err) === CODE_SESSION_ARCHIVE_CONFLICT
      );
      assert.equal(readFileSync(join(targetDel, 'document.md'), 'utf8'), baseDoc);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('applySessionArchivesToDir supports ast-merge-3way and optional externalMerger hook', () => {
    const root = mkdtempSync(join(tmpdir(), 'neusym-ast-merge-'));
    try {
      const baseDir = join(root, 'base');
      mkdirSync(baseDir, { recursive: true });
      const baseJs = 'export function main() {\n  return 1;\n}\n';
      const baseJson = JSON.stringify({ currencies: ['USD'], rates: { US: 0.08 } }, null, 2) + '\n';
      writeFileSync(join(baseDir, 'service.js'), baseJs, 'utf8');
      writeFileSync(join(baseDir, 'billing.json'), baseJson, 'utf8');
      const baseEntries = scanTree(baseDir);

      const makeArchive = (name: string, mutate: (dir: string) => void): RunnerSessionArchive => {
        const work = join(root, name);
        cpSync(baseDir, work, { recursive: true });
        mutate(work);
        return archiveBetween(baseDir, work).archive;
      };

      const archA = makeArchive('w-a', (d) => {
        writeFileSync(join(d, 'service.js'), baseJs + '\nexport function alpha() {\n  return "a";\n}\n', 'utf8');
        writeFileSync(
          join(d, 'billing.json'),
          JSON.stringify({ currencies: ['USD', 'CAD'], rates: { US: 0.08, CA: 0.13 } }, null, 2) + '\n',
          'utf8'
        );
      });
      const archB = makeArchive('w-b', (d) => {
        writeFileSync(join(d, 'service.js'), baseJs + '\nexport function beta() {\n  return "b";\n}\n', 'utf8');
        writeFileSync(
          join(d, 'billing.json'),
          JSON.stringify({ currencies: ['USD', 'AUD'], rates: { US: 0.08, AU: 0.1 } }, null, 2) + '\n',
          'utf8'
        );
      });

      // text-merge-3way fails due to EOF / JSON adjacency conflict
      const targetText = join(root, 'target-text');
      cpSync(baseDir, targetText, { recursive: true });
      assert.throws(
        () => applySessionArchivesToDir(targetText, baseEntries, [archA, archB], { conflictStrategy: 'text-merge-3way' }),
        (err: unknown) => codeOf(err) === CODE_SESSION_ARCHIVE_CONFLICT
      );

      // ast-merge-3way merges both cleanly
      const targetAst = join(root, 'target-ast');
      cpSync(baseDir, targetAst, { recursive: true });
      const applied = applySessionArchivesToDir(targetAst, baseEntries, [archA, archB], {
        conflictStrategy: 'ast-merge-3way',
      });
      const mergedJs = readFileSync(join(targetAst, 'service.js'), 'utf8');
      assert.ok(mergedJs.includes('export function alpha()'));
      assert.ok(mergedJs.includes('export function beta()'));
      const mergedJson = JSON.parse(readFileSync(join(targetAst, 'billing.json'), 'utf8')) as {
        currencies: string[];
        rates: Record<string, number>;
      };
      assert.deepEqual(mergedJson.currencies, ['USD', 'CAD', 'AUD']);
      assert.deepEqual(mergedJson.rates, { US: 0.08, CA: 0.13, AU: 0.1 });
      assert.equal(applied.resultDigestSha256, computeTreeDigest(scanTree(targetAst)));

      // externalMerger hook overrides built-in merger when returning a result
      const targetExt = join(root, 'target-ext');
      cpSync(baseDir, targetExt, { recursive: true });
      const seenPaths: string[] = [];
      applySessionArchivesToDir(targetExt, baseEntries, [archA, archB], {
        conflictStrategy: 'ast-merge-3way',
        externalMerger: (input) => {
          seenPaths.push(input.path);
          if (input.path === 'service.js') {
            return { ok: true, merged: '// custom-external\n' + baseJs, strategyUsed: 'ecmascript-entity-3way' };
          }
          return undefined;
        },
      });
      assert.ok(seenPaths.includes('service.js'));
      assert.ok(seenPaths.includes('billing.json'));
      assert.ok(readFileSync(join(targetExt, 'service.js'), 'utf8').startsWith('// custom-external\n'));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('a merge takes the same change made in several parallel archives as one change', () => {
    // Parallel sessions that each start from the base plus a shared earlier archive export that
    // archive's entries again: every one of them adds, deletes or edits those paths the same way.
    const root = mkdtempSync(join(tmpdir(), 'neusym-same-change-'));
    try {
      const baseDir = join(root, 'base');
      mkdirSync(join(baseDir, 'src', 'old'), { recursive: true });
      writeFileSync(join(baseDir, 'src', 'main.ts'), 'export const main = 1;\n', 'utf8');
      writeFileSync(join(baseDir, 'src', 'gone.ts'), 'export const gone = 1;\n', 'utf8');
      writeFileSync(join(baseDir, 'src', 'old', 'inner.ts'), 'export const inner = 1;\n', 'utf8');
      writeFileSync(join(baseDir, 'logo.bin'), Buffer.from([0x00, 0x01, 0x02]));
      const baseEntries = scanTree(baseDir);

      // The shared earlier change: a new file, a new link, a deleted file, a folder that becomes a
      // file, and an edit to an existing binary file.
      const shared = (d: string): void => {
        writeFileSync(join(d, 'src', 'types.ts'), 'export interface Item { id: string }\n', 'utf8');
        symlinkSync('types.ts', join(d, 'src', 'types-link.ts'));
        rmSync(join(d, 'src', 'gone.ts'));
        rmSync(join(d, 'src', 'old'), { recursive: true });
        writeFileSync(join(d, 'src', 'old'), 'now a file\n', 'utf8');
        writeFileSync(join(d, 'logo.bin'), Buffer.from([0x00, 0x09, 0x02]));
      };
      const makeArchive = (name: string, mutate: (d: string) => void): RunnerSessionArchive => {
        const work = join(root, name);
        cpSync(baseDir, work, { recursive: true });
        mutate(work);
        return archiveBetween(baseDir, work).archive;
      };
      const archA = makeArchive('w-a', (d) => {
        shared(d);
        writeFileSync(join(d, 'src', 'a.ts'), 'export const a = 1;\n', 'utf8');
      });
      const archB = makeArchive('w-b', (d) => {
        shared(d);
        writeFileSync(join(d, 'src', 'b.ts'), 'export const b = 1;\n', 'utf8');
      });
      const archC = makeArchive('w-c', (d) => {
        shared(d);
        writeFileSync(join(d, 'src', 'main.ts'), 'export const main = 2;\n', 'utf8');
      });

      for (const strategy of ['text-merge-3way', 'ast-merge-3way'] as const) {
        const target = join(root, `target-${strategy}`);
        cpSync(baseDir, target, { recursive: true });
        const applied = applySessionArchivesToDir(target, baseEntries, [archA, archB, archC], {
          conflictStrategy: strategy,
        });
        const expected = join(root, `expected-${strategy}`);
        cpSync(baseDir, expected, { recursive: true });
        shared(expected);
        writeFileSync(join(expected, 'src', 'a.ts'), 'export const a = 1;\n', 'utf8');
        writeFileSync(join(expected, 'src', 'b.ts'), 'export const b = 1;\n', 'utf8');
        writeFileSync(join(expected, 'src', 'main.ts'), 'export const main = 2;\n', 'utf8');
        assert.equal(applied.resultDigestSha256, computeTreeDigest(scanTree(expected)), strategy);
        assert.equal(applied.resultDigestSha256, computeTreeDigest(scanTree(target)), strategy);
        assert.equal(readFileSync(join(target, 'src', 'types.ts'), 'utf8'), 'export interface Item { id: string }\n');
        assert.equal(readlinkSync(join(target, 'src', 'types-link.ts')), 'types.ts');
        assert.equal(existsSync(join(target, 'src', 'gone.ts')), false);
        assert.equal(readFileSync(join(target, 'src', 'old'), 'utf8'), 'now a file\n');
      }

      // The same path added with other bytes, or with another mode, is still a conflict, and
      // nothing is written.
      const archOther = makeArchive('w-other', (d) => {
        writeFileSync(join(d, 'src', 'types.ts'), 'export interface Item { id: number }\n', 'utf8');
      });
      const archMode = makeArchive('w-mode', (d) => {
        writeFileSync(join(d, 'src', 'types.ts'), 'export interface Item { id: string }\n', 'utf8');
        chmodSync(join(d, 'src', 'types.ts'), 0o755);
      });
      for (const other of [archOther, archMode]) {
        const target = join(root, `target-conflict-${other === archOther ? 'bytes' : 'mode'}`);
        cpSync(baseDir, target, { recursive: true });
        assert.throws(
          () => applySessionArchivesToDir(target, baseEntries, [archA, other], { conflictStrategy: 'ast-merge-3way' }),
          (err: unknown) =>
            codeOf(err) === CODE_SESSION_ARCHIVE_CONFLICT && (err as { conflictPath?: unknown }).conflictPath === 'src/types.ts'
        );
        assert.equal(existsSync(join(target, 'src', 'a.ts')), false);
        assert.equal(existsSync(join(target, 'src', 'gone.ts')), true);
      }

      // A merge still checks the bytes of a copy it skips: a corrupt duplicate is refused.
      const corrupt: RunnerSessionArchive = {
        ...archB,
        entries: archB.entries.map((e) =>
          e.path === 'src/types.ts' ? { ...e, contentBase64: Buffer.from('tampered\n').toString('base64') } : e
        ),
      };
      const targetCorrupt = join(root, 'target-corrupt');
      cpSync(baseDir, targetCorrupt, { recursive: true });
      assert.throws(
        () => applySessionArchivesToDir(targetCorrupt, baseEntries, [archA, corrupt], { conflictStrategy: 'ast-merge-3way' }),
        /sha256 mismatch/
      );
      assert.equal(existsSync(join(targetCorrupt, 'src', 'a.ts')), false);

      // `fail` keeps refusing any path two archives share, the same change or not: it is the mode
      // for archives whose leases say no two of them touch one path.
      const targetFail = join(root, 'target-fail');
      cpSync(baseDir, targetFail, { recursive: true });
      assert.throws(
        () => applySessionArchivesToDir(targetFail, baseEntries, [archA, archB]),
        (err: unknown) => codeOf(err) === CODE_SESSION_ARCHIVE_CONFLICT
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('a merge does not take an archive that replaces a folder with a file as colliding with itself', () => {
    const root = mkdtempSync(join(tmpdir(), 'neusym-own-paths-'));
    try {
      const baseDir = join(root, 'base');
      mkdirSync(join(baseDir, 'conf'), { recursive: true });
      writeFileSync(join(baseDir, 'conf', 'a.json'), '{}\n', 'utf8');
      writeFileSync(join(baseDir, 'readme.md'), 'base\n', 'utf8');
      const baseEntries = scanTree(baseDir);
      const makeArchive = (name: string, mutate: (d: string) => void): RunnerSessionArchive => {
        const work = join(root, name);
        cpSync(baseDir, work, { recursive: true });
        mutate(work);
        return archiveBetween(baseDir, work).archive;
      };
      const archFolderToFile = makeArchive('w-folder', (d) => {
        rmSync(join(d, 'conf'), { recursive: true });
        writeFileSync(join(d, 'conf'), 'flat\n', 'utf8');
      });
      const archOther = makeArchive('w-other', (d) => writeFileSync(join(d, 'notes.md'), 'notes\n', 'utf8'));
      const archInside = makeArchive('w-inside', (d) => writeFileSync(join(d, 'conf', 'b.json'), '{}\n', 'utf8'));

      for (const strategy of ['text-merge-3way', 'ast-merge-3way'] as const) {
        const target = join(root, `target-${strategy}`);
        cpSync(baseDir, target, { recursive: true });
        applySessionArchivesToDir(target, baseEntries, [archOther, archFolderToFile], { conflictStrategy: strategy });
        assert.equal(readFileSync(join(target, 'conf'), 'utf8'), 'flat\n');
        assert.equal(readFileSync(join(target, 'notes.md'), 'utf8'), 'notes\n');
      }

      // Another archive that adds a file inside the folder the first one removed still collides.
      const targetClash = join(root, 'target-clash');
      cpSync(baseDir, targetClash, { recursive: true });
      assert.throws(
        () =>
          applySessionArchivesToDir(targetClash, baseEntries, [archFolderToFile, archInside], {
            conflictStrategy: 'ast-merge-3way',
          }),
        (err: unknown) => codeOf(err) === CODE_SESSION_ARCHIVE_CONFLICT
      );
      assert.equal(lstatSync(join(targetClash, 'conf')).isDirectory(), true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('base digest across hosts', () => {
  it('is the same for the same tree in another folder with other file times, and changes with a permission bit', () => {
    const root = mkdtempSync(join(tmpdir(), 'neusym-base-digest-'));
    try {
      // Two checkouts of one revision, as two hosts would make them: other folders, other times.
      const write = (dir: string, when: number) => {
        mkdirSync(join(dir, 'src'), { recursive: true });
        mkdirSync(join(dir, 'bin'), { recursive: true });
        writeFileSync(join(dir, 'src', 'a.ts'), 'export const a = 1;\n');
        writeFileSync(join(dir, 'bin', 'run.sh'), '#!/bin/sh\necho ok\n');
        chmodSync(join(dir, 'src', 'a.ts'), 0o644);
        chmodSync(join(dir, 'bin', 'run.sh'), 0o755);
        symlinkSync('../src/a.ts', join(dir, 'bin', 'a-link.ts'));
        for (const f of ['src/a.ts', 'bin/run.sh']) utimesSync(join(dir, f), when, when);
      };
      const hostA = join(root, 'host-a', 'checkout');
      const hostB = join(root, 'host-b', 'elsewhere', 'checkout');
      write(hostA, 1_700_000_000);
      write(hostB, 1_800_000_000);
      const digestOf = (dir: string) => computeTreeDigest(scanTree(dir));
      assert.equal(digestOf(hostA), digestOf(hostB));

      // A checkout made under another umask differs by a permission bit: its digest differs, so an
      // archive made on one host is refused on the other (SESSION_BASE_CHANGED) instead of misapplied.
      chmodSync(join(hostB, 'src', 'a.ts'), 0o664);
      assert.notEqual(digestOf(hostA), digestOf(hostB));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
