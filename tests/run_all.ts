import { spawn } from 'node:child_process';
import os from 'node:os';

const TESTS = [
  'tests/verify_api_profiles.ts',
  'tests/verify_block_protocol.ts',
  'tests/verify_cors_proxy.ts',
  'tests/verify_decision_model.ts',
  'tests/verify_bilingual_alignment.ts',
  'tests/verify_dom_mutation.ts',
  'tests/verify_footnote_pipeline.ts',
  'tests/verify_general_epub_parsing.ts',
  'tests/verify_glossary_filter.ts',
  'tests/verify_glossary_consistency.ts',
  'tests/verify_glossary_order.ts',
  'tests/verify_glossary_sync.ts',
  'tests/verify_glossary_tiered.ts',
  'tests/verify_heti_and_pseudo_headings.ts',
  'tests/verify_language_detection.ts',
  'tests/verify_math_svg.ts',
  'tests/verify_quality_audit.ts',
  'tests/verify_skip_and_reference.ts',
  'tests/verify_sse_streaming.ts',
  'tests/verify_style_classifier.ts',
  'tests/verify_toc_translation.ts',
  'tests/verify_translation_session.ts',
];

interface TestRunResult {
  testFile: string;
  status: number | null;
  stdout: string;
  stderr: string;
}

function runSingleTest(testFile: string): Promise<TestRunResult> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [...process.execArgv, testFile], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    child.stdout?.on('data', (chunk: Buffer) => outChunks.push(chunk));
    child.stderr?.on('data', (chunk: Buffer) => errChunks.push(chunk));
    child.on('close', (code) => {
      resolve({
        testFile,
        status: code,
        stdout: Buffer.concat(outChunks).toString('utf8'),
        stderr: Buffer.concat(errChunks).toString('utf8'),
      });
    });
    child.on('error', (err) => {
      errChunks.push(Buffer.from(String(err)));
      resolve({
        testFile,
        status: 1,
        stdout: Buffer.concat(outChunks).toString('utf8'),
        stderr: Buffer.concat(errChunks).toString('utf8'),
      });
    });
  });
}

async function main() {
  const cpuCount = typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length;
  const concurrency = Math.max(1, Math.min(cpuCount || 4, 6));
  const results = new Array<TestRunResult>(TESTS.length);
  let cursor = 0;

  const worker = async () => {
    while (cursor < TESTS.length) {
      const idx = cursor++;
      results[idx] = await runSingleTest(TESTS[idx]);
    }
  };

  await Promise.all(Array.from({ length: Math.min(concurrency, TESTS.length) }, () => worker()));

  const passed: string[] = [];
  const failed: string[] = [];

  for (const res of results) {
    console.log(`\n=== Running ${res.testFile} ===`);
    if (res.stdout) process.stdout.write(res.stdout);
    if (res.stderr) process.stderr.write(res.stderr);
    if (res.status === 0) {
      passed.push(res.testFile);
      console.log(`[PASS] ${res.testFile}`);
    } else {
      failed.push(`${res.testFile} (exit ${res.status ?? 'null'})`);
      console.error(`[FAIL] ${res.testFile} (exit ${res.status ?? 'null'})`);
    }
  }

  console.log(`\n=== Summary: ${passed.length}/${TESTS.length} passed ===`);
  if (failed.length > 0) {
    console.error(`Failed tests:\n - ${failed.join('\n - ')}`);
    process.exit(1);
  }
}

main();
