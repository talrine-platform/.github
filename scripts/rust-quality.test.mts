import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

const workflow = readFileSync(new URL('../.github/workflows/reusable-rust-quality.yml', import.meta.url), 'utf8');

// Run the actual Bash steps without relying on the developer's installed toolchain or daemon.
function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'rust-quality-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const tool of ['mktemp', 'realpath', 'cat', 'id', 'grep', 'chmod', 'tee']) {
    symlinkSync(execFileSync('which', [tool], { encoding: 'utf8' }).trim(), join(dir, tool));
  }
  const env = {
    PATH: dir, RUNNER_TEMP: dir, GITHUB_WORKSPACE: dir, RUNNER_OS: 'Linux', RUNNER_ARCH: 'X64',
    GITHUB_OUTPUT: join(dir, 'output'), GITHUB_PATH: join(dir, 'path'), BUILD: 'true', INPUT_TOOLCHAIN: '',
  };
  function run(name: string, extra = {}, expected = 0, cwd = dir) {
    const step = workflow.split('      - name: ').find(s => s.startsWith(name + '\n'));
    const script = step?.split('        run: |\n')[1]?.replace(/^          /gm, '');
    assert.ok(script, name);
    const result = spawnSync('/bin/bash', ['-eo', 'pipefail', '-c', script], {
      cwd, env: { ...env, ...extra }, encoding: 'utf8',
    });
    assert.equal(result.status, expected, result.stdout + result.stderr);
  }
  function stub(name: string, body: string) {
    writeFileSync(join(dir, name), '#!/bin/sh\n' + body + '\n', { mode: 0o755 });
  }
  return { dir, run, stub, output: () => readFileSync(env.GITHUB_OUTPUT, 'utf8') };
}

test('native rustup takes precedence and component failures block the build', t => {
  const { dir, run, stub, output } = fixture(t);
  stub('rustup', 'test "$1" = component && exit 9; exit 8');
  writeFileSync(join(dir, 'rust-toolchain.toml'), '[toolchain]\nchannel = "1.100.1"\n');
  run('Select Rust environment');
  assert.equal(output(), 'mode=native\n');
  mkdirSync(join(dir, 'crate'));
  run('Setup Rust toolchain', { MODE: 'native' }, 9, join(dir, 'crate'));
});

test('missing Docker blocks builds but not standalone audit selection', t => {
  const { run, output } = fixture(t);
  run('Select Rust environment', {}, 1);
  run('Select Rust environment', { BUILD: 'false' });
  assert.match(output(), /mode=standalone\n$/);
});

test('isolated Cargo forwards failure and cleanup targets only the job container', t => {
  const { dir, run, stub, output } = fixture(t);
  stub('docker', `case "$1" in
    version) exit 0 ;;
    run) test "$5" = --cidfile || exit 2; echo job-id > "$6" ;;
    exec) test "$2" = job-id || exit 3
      case "$3" in rustc) echo 'rustc 1.100.1 (test)' ;; cargo) exit 17 ;; *) exit 4 ;; esac ;;
    stop) test "$4" = job-id && echo stopped > stopped ;;
    *) exit 5 ;;
  esac`);
  run('Select Rust environment');
  assert.match(output(), /mode=docker\n$/);
  const tools = readFileSync(join(dir, 'path'), 'utf8').trim();
  run('Run tests', { PATH: tools + ':' + dir, TEST_ARGS: '--workspace --locked' }, 17);
  run('Stop job Rust container', { TOOLS: tools });
  assert.equal(readFileSync(join(dir, 'stopped'), 'utf8'), 'stopped\n');
});

test('incomplete registry checks cannot pass audit with a zero exit code', t => {
  const { run, stub } = fixture(t);
  stub('cargo-audit', 'exit 0');
  stub('cargo', `echo "warning: couldn't update crates.io index" >&2`);
  run('Run cargo audit', { MODE: 'native' }, 1);
});
