import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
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
  const tools = output().match(/^tools=(.+)\nmode=standalone\n$/m)?.[1];
  assert.ok(tools);
  run('Stop job Rust container', { TOOLS: tools });
});

const cid = 'a'.repeat(64);
const network = 'b'.repeat(64);
const stop = `stop --timeout 5 ${cid}`;
const remove = `network rm ${network}`;

function dockerFixture(t: TestContext, failure = '', setupStatus = 0) {
  const { dir, run, stub, output } = fixture(t);
  stub('sleep', 'echo "sleep $*" >> calls');
  stub('docker', `echo "$*" >> calls
  case "$1 $2" in
    "version "*) exit 0 ;;
    "network create")
      test "$FAIL" != create || exit 13
      echo "$7" > owner
      if test "$FAIL" = invalid-network; then echo invalid; exit 0; fi
      echo ${network} ;;
    "run "*)
      test "$5" = --cidfile || exit 2
      test "$FAIL" != run || exit 14
      if test "$FAIL" = cancel; then : > "$6"; exit 130; fi
      if test "$FAIL" = invalid-cid; then echo invalid > "$6"; exit 0; fi
      printf %s ${cid} > "$6" ;;
    "exec ${cid}")
      case "$3 $4" in
        "rustc +1.100.1") echo 'rustc 1.100.1 (test)' ;;
        "cargo clippy") exit 0 ;;
        "cargo test") exit 17 ;;
        *) exit 4 ;;
      esac ;;
    "container inspect"|"network inspect")
      case "$1 $5" in "container ${cid}"|"network ${network}") ;; *) exit 5 ;; esac
      if test "$FAIL" = "$1"; then echo foreign; else cat owner; fi ;;
    "stop "*) test "$FAIL" != stop ;;
    "network rm")
      test "$FAIL" != rm || exit 6
      if test "$FAIL" = retry && ! test -e retried; then : > retried; exit 7; fi ;;
    *) exit 8 ;;
  esac`);
  run('Select Rust environment', { FAIL: failure }, setupStatus);
  const tools = output().match(/^tools=(.+)$/m)?.[1];
  assert.ok(tools);
  const calls = () => readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n');
  function cleanup(expected = 0) {
    const start = calls().length;
    run('Stop job Rust container', { TOOLS: tools, FAIL: failure }, expected);
    return calls().slice(start).filter(line => !line.includes(' inspect '));
  }
  return { dir, run, output, tools, calls, cleanup };
}

test('isolated Cargo uses a job bridge, forwards failure and releases only its resources in order', t => {
  const { dir, run, output, tools, calls, cleanup } = dockerFixture(t);
  assert.match(output(), /mode=docker\n$/);
  const job = basename(tools);
  assert.equal(calls()[1], `network create --driver bridge --label talrine.rust-ci=${job} ${job}`);
  assert.ok(calls()[2].includes(` --network ${network} `));
  assert.ok(calls()[2].includes(` --label talrine.rust-ci=${job} `));
  assert.equal(readFileSync(join(dir, 'path'), 'utf8').trim(), tools);
  const PATH = tools + ':' + dir;
  run('Run clippy', { PATH, CLIPPY_ARGS: '--workspace --all-targets -- -D warnings' });
  run('Run tests', { PATH, TEST_ARGS: '--workspace --locked' }, 17);
  assert.deepEqual(cleanup(), [stop, remove]);
});

for (const [failure, setupStatus, cleanupStatus, calls] of [
  ['create', 13, 0, []],
  ['run', 14, 0, [remove]],
  ['cancel', 130, 0, [remove]],
  ['invalid-network', 1, 1, []],
  ['invalid-cid', 1, 1, [remove]],
  ['container', 0, 1, [remove]],
  ['network', 0, 1, [stop]],
  ['stop', 0, 1, [stop, remove]],
  ['retry', 0, 0, [stop, remove, 'sleep 1', remove]],
  ['rm', 0, 1, [stop, remove, 'sleep 1', remove, 'sleep 1', remove]],
] as const) {
  test(`job cleanup: ${failure}`, t => {
    const f = dockerFixture(t, failure, setupStatus);
    assert.deepEqual(f.cleanup(cleanupStatus), calls);
    assert.ok(f.calls().every(line => !line.includes('invalid')));
  });
}

test('incomplete registry checks cannot pass audit with a zero exit code', t => {
  const { run, stub } = fixture(t);
  stub('cargo-audit', 'exit 0');
  stub('cargo', `echo "warning: couldn't update crates.io index" >&2`);
  run('Run cargo audit', { MODE: 'native' }, 1);
});
