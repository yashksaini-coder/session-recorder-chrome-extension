/**
 * Records a session on the demo page, exports it through the real UI, then runs
 * the exported `repro.spec.ts` with a separate Playwright process against the
 * same demo server. The generated test has to replay the recorded steps on the
 * live page, so its locators, its secret handling and its file layout are all
 * checked end to end, not only as text.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { unzipSync } from 'fflate';
import { test, expect, extUrl, dispatch, tabIdForUrl } from './support';

type StartRes = { ok: boolean; session?: { id: string }; error?: string };

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('exports a Playwright test that replays the recording', async ({
  context,
  background,
  extensionId,
}) => {
  test.setTimeout(150_000);

  // 1) Record a few interactions on the demo page.
  const page = await context.newPage();
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1 })).toContainText('Demo');
  const tabId = await tabIdForUrl(background, 'http://localhost:5319');
  const started = await dispatch<StartRes>(background, { kind: 'session/start', tabId });
  expect(started.ok).toBe(true);
  const sessionId = started.session!.id;
  await page.waitForTimeout(800);

  // Only page-local actions: requests to outside hosts are answered by this
  // suite's fixture while recording but not when the repro runs on its own.
  await page.fill('#f-user', 'ada lovelace');
  await page.fill('#f-pass', 'hunter2');
  await page.waitForTimeout(1000); // let the input debounce flush
  await page.click('#btn-log');
  await page.click('#btn-console-error');
  await page.click('#btn-throw');
  await page.waitForTimeout(600);
  await dispatch(background, { kind: 'session/stop' });

  // 2) Export at Full through the real Download button.
  const workspace = await context.newPage();
  await workspace.goto(extUrl(extensionId, `share.html?session=${sessionId}`));
  const opened = context.waitForEvent('page');
  await workspace.getByRole('link', { name: 'Full timeline' }).click();
  const sp = await opened;
  await expect(sp.getByRole('button', { name: /Download .zip/i })).toBeVisible();
  await sp.evaluate(() => {
    (window as any).__dl = null;
    chrome.downloads.download = (async (opts: { url: string }) => {
      const buf = await fetch(opts.url).then((r) => r.arrayBuffer());
      (window as any).__dl = Array.from(new Uint8Array(buf));
      return 1;
    }) as typeof chrome.downloads.download;
  });
  await sp.getByRole('button', { name: 'Full', exact: true }).click();
  await sp.getByRole('button', { name: /Download .zip/i }).click();
  await sp.waitForFunction(() => (window as any).__dl !== null, undefined, { timeout: 20_000 });
  const bytes = (await sp.evaluate(() => (window as any).__dl)) as number[];

  const files = unzipSync(Uint8Array.from(bytes));
  const specKey = Object.keys(files).find((k) => k.endsWith('/repro.spec.ts'));
  expect(specKey, 'zip contains repro.spec.ts').toBeTruthy();
  const spec = new TextDecoder().decode(files[specKey!]);
  const reportKey = Object.keys(files).find((k) => k.endsWith('/report.md'))!;
  expect(new TextDecoder().decode(files[reportKey])).toContain('**Playwright repro:** `repro.spec.ts`');

  // 3) The file holds the steps, and the password only as an environment variable.
  expect(spec).toContain('await page.goto(at("http://localhost:5319/"));');
  expect(spec).toContain('await page.locator("#f-user").fill("ada lovelace");');
  expect(spec).toMatch(/await page\.locator\("#f-pass"\)\.fill\(secret\("REPRO_SECRET_\w+"\)\);/);
  expect(spec).toContain('await page.locator("#btn-log").click();');
  expect(spec).toContain('await page.locator("#btn-throw").click();');
  // The message carries the file, so a failure here shows what was generated.
  expect(spec.match(/locator\("#f-pass"\)\.fill/g), spec).toHaveLength(1);
  expect(spec).not.toContain('hunter2');
  // With deep capture the page's own errors become checks the replay must meet.
  const hasDeepCapture = spec.includes('seen.pageErrors, {');
  if (hasDeepCapture) expect(spec).toContain('demo: uncaught exception from the demo page');

  // 4) Run it in its own Playwright process against the demo server.
  const dir = path.join(root, 'test-results', 'playwright-repro-run');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  // Also check that the replay really typed the supplied password.
  const end = spec.lastIndexOf('});');
  const checked = `${spec.slice(0, end)}  await expect(page.locator('#f-pass')).toHaveValue('not-the-recorded-value');\n${spec.slice(end)}`;
  writeFileSync(path.join(dir, 'repro.spec.ts'), checked);
  writeFileSync(
    path.join(dir, 'playwright.config.mjs'),
    // outputDir is set because the default would clear this suite's test-results.
    "export default { testDir: '.', testMatch: 'repro.spec.ts', outputDir: './output', workers: 1, reporter: 'line', timeout: 30000 };\n",
  );

  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    // Leave out the outer run's worker settings so the inner run starts clean.
    if (!/^(PW_|PLAYWRIGHT_(?!BROWSERS_PATH)|TEST_|NODE_OPTIONS$)/.test(key)) env[key] = value;
  }
  for (const [, name] of spec.matchAll(/^\/\/ {3}(REPRO_SECRET_\w+)$/gm)) env[name!] = 'not-the-recorded-value';

  let output = '';
  try {
    // Node runs Playwright's CLI directly, so this also works where .bin holds .cmd shims.
    output = execFileSync(
      process.execPath,
      [path.join(root, 'node_modules', '@playwright', 'test', 'cli.js'), 'test', '--config', path.join(dir, 'playwright.config.mjs')],
      { cwd: dir, env, encoding: 'utf8', timeout: 90_000, stdio: 'pipe' },
    );
  } catch (error) {
    // A timeout or a failed spawn leaves no output, so keep the error's own message too.
    const e = error as Error & { stdout?: string; stderr?: string };
    throw new Error(
      `The exported repro failed: ${e.message}\n${e.stdout ?? ''}\n${e.stderr ?? ''}\n--- repro.spec.ts ---\n${checked}`,
      { cause: error },
    );
  }
  expect(output).toMatch(/1 passed/);
});
