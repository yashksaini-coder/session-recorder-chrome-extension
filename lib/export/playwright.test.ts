import { describe, it, expect } from 'vitest';
import ts from 'typescript';

import { REDACTED } from '@/lib/capture/redaction';
import { SessionBuilder, buildSampleSession } from '@/lib/fixtures/session-builder';
import type {
  EventPayloadMap,
  EventType,
  Session,
  SessionEvent,
} from '@/lib/session/types';
import { buildBundle, type ExportFile } from './bundle';
import { buildPlaywrightRepro, locatorFor, playwrightKey } from './playwright';

let seq = 0;
function ev<T extends EventType>(
  type: T,
  t: number,
  payload: EventPayloadMap[T],
  tabId = 1,
): SessionEvent {
  return { id: `x_${++seq}`, sessionId: 'sess_fixture', t, tabId, type, importance: 1, payload } as SessionEvent;
}

function repro(session: Session, events: SessionEvent[], hasHar = false): string {
  const out = buildPlaywrightRepro(session, events, { hasHar });
  expect(out).not.toBeNull();
  return out!.text;
}

/** Syntax diagnostics of the generated file, as TypeScript reports them. */
function syntaxErrors(text: string): string[] {
  const out = ts.transpileModule(text, {
    reportDiagnostics: true,
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  });
  return (out.diagnostics ?? []).map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'));
}

/** Every call expression in the generated file, as source text. */
function calls(text: string): string[] {
  const file = ts.createSourceFile('repro.spec.ts', text, ts.ScriptTarget.ES2022, true);
  const found: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node)) found.push(node.expression.getText(file));
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

function reproFile(files: ExportFile[]): string | undefined {
  return files.find((f) => f.path === 'repro.spec.ts')?.text;
}

describe('buildPlaywrightRepro', () => {
  it('returns null when there is nothing to replay or check', () => {
    const { session, events } = new SessionBuilder().marker('start').build();
    expect(buildPlaywrightRepro(session, events, { hasHar: false })).toBeNull();
  });

  it('opens the recorded page and replays clicks, fills and keys in order', () => {
    const { session, events } = new SessionBuilder().click('Apply coupon').input('code', 'SAVE10').build();
    events.push(
      ev('key', 9_000, {
        key: 'Enter',
        modifiers: [],
        descriptor: { tag: 'input', name: 'code', selector: 'input[name="code"]' },
      }),
    );
    const out = buildPlaywrightRepro(session, events, { hasHar: false })!;

    expect(out.steps).toBe(4);
    const body = out.text.slice(out.text.indexOf('test('));
    const order = [
      'await page.goto(at("https://app.example.com/dashboard"));',
      'await page.getByRole("button", { name: "Apply coupon", exact: true }).click();',
      'await page.locator("input[name=\\"code\\"]").fill("SAVE10");',
      'await page.locator("input[name=\\"code\\"]").press("Enter");',
    ].map((line) => body.indexOf(line));
    expect(order.every((i) => i > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(syntaxErrors(out.text)).toEqual([]);
  });

  it('reads a redacted input from an environment variable and never writes the value', () => {
    const { session, events } = new SessionBuilder()
      .input('password', REDACTED, { redacted: true, inputType: 'password' })
      .input('password', REDACTED, { redacted: true, inputType: 'password' })
      .build();
    const out = buildPlaywrightRepro(session, events, { hasHar: false })!;

    expect(out.secrets).toEqual(['REPRO_SECRET_PASSWORD']);
    expect(out.text).toContain('.fill(secret("REPRO_SECRET_PASSWORD"));');
    expect(out.text).toContain('//   REPRO_SECRET_PASSWORD');
    expect(out.text).not.toContain(REDACTED);
    // The secret is typed only after the page is checked to be on the recorded origin.
    expect(out.text).toContain(
      'await expect(page).toHaveURL((url) => url.origin === new URL(at("https://app.example.com/")).origin);\n  await page.locator("input[name=\\"password\\"]").fill(secret("REPRO_SECRET_PASSWORD"));',
    );
    expect(syntaxErrors(out.text)).toEqual([]);
  });

  it('checks the origin of the page the recording typed the secret on', () => {
    const { session } = new SessionBuilder().build();
    const text = repro(session, [
      ev('nav', 1_000, { url: 'https://login.example.net/signin', transitionType: 'link' }),
      ev('input', 2_000, {
        descriptor: { tag: 'input', id: 'pw', selector: '#pw' },
        value: REDACTED,
        redacted: true,
        inputType: 'password',
      }),
    ]);
    expect(text).toContain('url.origin === new URL(at("https://login.example.net/")).origin');
  });

  it('checks an uncaught exception that has no message', () => {
    const { session, events } = new SessionBuilder().error('Uncaught Error').build();
    const out = buildPlaywrightRepro(session, events, { hasHar: false })!;
    expect(out.text).toContain(".toContain('');");
    expect(out.checks).toBe(1);
  });

  it('selects an option in a select even without its input type', () => {
    const { session } = new SessionBuilder().build();
    const text = repro(session, [
      ev('input', 2_000, { descriptor: { tag: 'select', id: 'size', selector: '#size' }, value: 'M', redacted: false }),
    ]);
    expect(text).toContain('await page.locator("#size").selectOption("M");');
  });

  it('checks for the exceptions, console errors and failed requests the recording saw', () => {
    const { session, events } = new SessionBuilder()
      .click('Apply coupon')
      .net('POST', 'https://api.example.com/cart/coupon?dry=1', { status: 500 })
      .net('POST', 'https://api.example.com/cart/coupon?dry=2', { status: 500 })
      .net('GET', 'https://api.example.com/cart', { status: 200 })
      .consoleLog('error', 'Coupon service unavailable')
      .error('TypeError: Cannot read properties of undefined (reading \'total\')')
      .build();
    events.push(
      ev('net-request', 20_000, {
        requestId: 'r_failed',
        method: 'GET',
        url: 'https://api.example.com/prices',
        requestHeaders: [],
        responseHeaders: [],
        failed: true,
        failureReason: 'net::ERR_CONNECTION_RESET',
      }),
    );
    const out = buildPlaywrightRepro(session, events, { hasHar: false })!;

    expect(out.checks).toBe(4); // the two identical 500s are one check
    expect(out.text).toContain(
      'toContainEqual(expect.objectContaining({ origin: new URL(at("https://api.example.com/")).origin, method: "POST", path: "/cart/coupon", status: 500 }))',
    );
    expect(out.text).toContain(
      'toContainEqual(expect.objectContaining({ origin: new URL(at("https://api.example.com/")).origin, method: "GET", path: "/prices", failed: true }))',
    );
    expect(out.text).toContain(
      'seen.consoleErrors, { message: "console error: Coupon service unavailable" }',
    );
    // Playwright's pageerror message drops the error name that capture keeps.
    expect(out.text).toContain(
      'expect.stringContaining("Cannot read properties of undefined (reading \'total\')")',
    );
    expect(out.text).not.toContain('path: "/cart", status: 200');
    expect(syntaxErrors(out.text)).toEqual([]);
  });

  it('keeps recorded text out of code, even with line separators in it', () => {
    const hostile = 'done\u2028process.exit(1)\n*/ require("child_process")';
    const { session, events } = new SessionBuilder({ name: 'x"); process.exit(2);\u2029("' })
      .click(hostile)
      .note(hostile)
      .marker(hostile)
      .consoleLog('error', hostile)
      .build();
    events.push(
      ev('annotation', 30_000, {
        shapes: [{ tool: 'text', color: '#f00', strokeWidth: 2, text: hostile }],
        viewport: { w: 1, h: 1 },
      }),
      ev('voice-segment', 31_000, { tStart: 31_000, tEnd: 32_000, transcript: hostile }),
    );
    const text = repro(session, events);

    expect(syntaxErrors(text)).toEqual([]);
    const called = calls(text);
    expect(called).toContain('page.goto'); // the walk does see the real calls
    expect(called).not.toContain('process.exit');
    expect(called).not.toContain('require');
    for (const line of text.split(/\r\n|[\n\r\u2028\u2029]/)) {
      if (line.includes('process.exit')) expect(line.trim()).toMatch(/^\/\/|"/);
    }
    expect(text).toContain('] Note: done process.exit(1) */ require("child_process")');
    expect(text).not.toMatch(/[\u2028\u2029]/);
  });

  it('skips the click the browser echoes onto a label control, and toggle inputs', () => {
    const { session } = new SessionBuilder().build();
    const box = { tag: 'input', id: 'agree', selector: '#agree' };
    const events = [
      ev('click', 1_500, { descriptor: { tag: 'label', text: 'I agree', selector: 'label' }, modifiers: [] }),
      ev('click', 1_510, { descriptor: box, modifiers: [] }),
      ev('input', 1_520, { descriptor: box, value: 'on', redacted: false, inputType: 'checkbox' }),
      ev('click', 4_000, { descriptor: box, modifiers: [] }),
    ];
    const text = repro(session, events);

    expect(text.match(/\.click\(/g)).toHaveLength(2); // the label, then the later direct click
    expect(text).not.toContain('.fill("on")');
  });

  it('keeps the control click when the label before it could not be found', () => {
    const { session } = new SessionBuilder().build();
    const box = { tag: 'input', id: 'agree', selector: '#agree' };
    const text = repro(session, [
      ev('click', 1_500, { descriptor: { tag: 'label' }, modifiers: [] }),
      ev('click', 1_510, { descriptor: box, modifiers: [] }),
    ]);
    expect(text).toContain('await page.locator("#agree").click();');
  });

  it('keeps only the last of back-to-back fills of one field', () => {
    const { session, events } = new SessionBuilder()
      .input('code', 'SAV')
      .input('code', 'SAVE10')
      .click('Apply')
      .input('code', 'SAVE20')
      .build();
    const out = buildPlaywrightRepro(session, events, { hasHar: false })!;
    expect(out.text).not.toContain('.fill("SAV")');
    expect(out.text.match(/\.fill\(/g)).toHaveLength(2);
    const fills = [...out.text.matchAll(/^ {2}await (.+)\.fill\((.+)\);$/gm)].map((m) => [m[1], m[2]]);
    expect(fills).toEqual([
      ['page.locator("input[name=\\"code\\"]")', '"SAVE10"'],
      ['page.locator("input[name=\\"code\\"]")', '"SAVE20"'],
    ]);
    const click = out.text.indexOf('.click(');
    expect(out.text.indexOf('.fill("SAVE10");')).toBeLessThan(click);
    expect(out.text.indexOf('.fill("SAVE20");')).toBeGreaterThan(click);
    expect(out.steps).toBe(4);
  });

  it('collapses a field\'s fills even when another field\'s report lands between them', () => {
    const { session, events } = new SessionBuilder()
      .input('user', 'ada')
      .input('pass', 'hun')
      .input('user', 'ada lovelace')
      .input('pass', 'hunter2')
      .click('Log in')
      .build();
    const out = buildPlaywrightRepro(session, events, { hasHar: false })!;
    const fills = [...out.text.matchAll(/^ {2}await (.+)\.fill\((.+)\);$/gm)].map((m) => [m[1], m[2]]);
    expect(fills).toEqual([
      ['page.locator("input[name=\\"user\\"]")', '"ada lovelace"'],
      ['page.locator("input[name=\\"pass\\"]")', '"hunter2"'],
    ]);
    expect(out.steps).toBe(4);
  });

  it('gives one secret to a field that has nothing but its locator to key on', () => {
    const { session } = new SessionBuilder().build();
    const field = { tag: 'textarea', ariaLabel: 'PIN' };
    const text = repro(session, [
      ev('input', 1_000, { descriptor: field, value: REDACTED, redacted: true }),
      ev('click', 2_000, { descriptor: { tag: 'button', id: 'next', selector: '#next' }, modifiers: [] }),
      ev('input', 3_000, { descriptor: field, value: REDACTED, redacted: true }),
    ]);
    expect(text.match(/secret\("REPRO_SECRET_PIN"\)/g)).toHaveLength(2);
    expect(text).not.toContain('REPRO_SECRET_PIN_2');
  });

  it('does not count a secret name that only a note mentions', () => {
    const { session, events } = new SessionBuilder()
      .input('password', REDACTED, { redacted: true, inputType: 'password' })
      .input('password', 'typed-later', { inputType: 'password' })
      .note('secret("REPRO_SECRET_PASSWORD")')
      .click('Sign in')
      .build();
    expect(buildPlaywrightRepro(session, events, { hasHar: false })!.secrets).toEqual([]);
  });

  it('lists only the secrets that the replay still reads', () => {
    const { session, events } = new SessionBuilder()
      .input('password', REDACTED, { redacted: true, inputType: 'password' })
      .input('password', 'typed-later', { inputType: 'password' })
      .click('Sign in')
      .build();
    const out = buildPlaywrightRepro(session, events, { hasHar: false })!;
    expect(out.text).toContain('.fill("typed-later");');
    expect(out.secrets).toEqual([]);
    expect(out.text).not.toContain('REPRO_SECRET_');
  });

  it('selects an option instead of filling a select', () => {
    const { session } = new SessionBuilder().build();
    const text = repro(session, [
      ev('input', 2_000, {
        descriptor: { tag: 'select', name: 'country', selector: 'form > select' },
        value: 'DE',
        redacted: false,
        inputType: 'select',
      }),
    ]);
    expect(text).toContain('await page.locator("select[name=\\"country\\"]").selectOption("DE");');
    expect(text).toContain('Select an option in');
    expect(text).not.toContain('] Fill ');
  });

  it('finds a labelled text input by its label', () => {
    expect(locatorFor({ tag: 'input', ariaLabel: 'Coupon code', selector: 'form > input:nth-child(2)' })).toBe(
      'page.getByLabel("Coupon code", { exact: true })',
    );
  });

  it('waits for the fragment after a Back the page did itself', () => {
    const { session } = new SessionBuilder().build();
    const text = repro(session, [
      ev('spa-route', 1_000, { url: 'https://app.example.com/dashboard#a', method: 'replaceState' }),
      ev('spa-route', 2_000, { url: 'https://app.example.com/dashboard#b', method: 'replaceState' }),
      ev('click', 3_000, { descriptor: { tag: 'button', text: 'Back', selector: '#back' }, modifiers: [] }),
      ev('spa-route', 3_200, { url: 'https://app.example.com/dashboard#a', method: 'popstate' }),
    ]);
    expect(text).toContain('url.pathname === "/dashboard" && url.hash === "#a"');
  });

  it('never looks a form control up by its text', () => {
    expect(locatorFor({ tag: 'select', text: 'Small Medium Large' })).toBeUndefined();
    expect(locatorFor({ tag: 'textarea', text: 'hello' })).toBeUndefined();
  });

  it('never names a select by its option text', () => {
    expect(locatorFor({ tag: 'select', name: 'size', text: 'Small Medium Large', selector: 'form > select' })).toBe(
      'page.locator("select[name=\\"size\\"]")',
    );
    // A multiple select is a listbox, not a combobox, so the label finds it.
    expect(locatorFor({ tag: 'select', ariaLabel: 'Size', text: 'Small Medium Large' })).toBe(
      'page.getByLabel("Size", { exact: true })',
    );
    expect(locatorFor({ tag: 'select', role: 'listbox', ariaLabel: 'Size' })).toBe(
      'page.getByRole("listbox", { name: "Size", exact: true })',
    );
  });

  it('waits for navigations the page caused and goes to ones the user typed', () => {
    const { session } = new SessionBuilder().build();
    const text = repro(session, [
      ev('nav', 300, { url: 'https://app.example.com/dashboard', transitionType: 'typed' }),
      ev('click', 2_000, { descriptor: { tag: 'a', text: 'Checkout', selector: 'nav > a' }, modifiers: [] }),
      ev('nav', 2_500, { url: 'https://app.example.com/checkout?step=1', transitionType: 'link' }),
      ev('spa-route', 3_000, { url: 'https://app.example.com/checkout/pay', method: 'pushState' }),
      ev('nav', 5_000, { url: 'https://app.example.com/orders', transitionType: 'typed' }),
      ev('nav', 6_000, { url: 'https://app.example.com/orders', transitionType: 'reload' }),
    ]);

    expect(text.match(/page\.goto\(/g)).toHaveLength(2); // the opening load is not repeated
    expect(text).toContain('await page.getByRole("link", { name: "Checkout", exact: true }).click();');
    expect(text).toContain('await expect(page).toHaveURL((url) => url.pathname === "/checkout");');
    expect(text).toContain('await expect(page).toHaveURL((url) => url.pathname === "/checkout/pay");');
    expect(text).toContain('await page.goto(at("https://app.example.com/orders"));');
    expect(text).toContain('await page.reload();');
  });

  it('replays Back and Forward as history moves, and opens entries it never saw', () => {
    const { session } = new SessionBuilder().build();
    const back = { transitionType: 'link', transitionQualifiers: ['forward_back'] };
    const text = repro(session, [
      ev('click', 1_000, { descriptor: { tag: 'a', text: 'Help', selector: 'nav > a' }, modifiers: [] }),
      ev('nav', 1_200, { url: 'https://app.example.com/help', transitionType: 'link' }),
      ev('spa-route', 2_000, { url: 'https://app.example.com/help/faq', method: 'pushState' }),
      ev('spa-route', 3_000, { url: 'https://app.example.com/help', method: 'popstate' }),
      ev('nav', 4_000, { url: 'https://app.example.com/dashboard', ...back }),
      ev('nav', 5_000, { url: 'https://app.example.com/help', ...back }),
      ev('nav', 6_000, { url: 'https://app.example.com/start', ...back }),
    ]);
    const steps = [...text.matchAll(/^ {2}\/\/ \[\d\d:\d\d\] (.+)$/gm)].map((m) => m[1]);
    expect(steps).toEqual([
      'Open https://app.example.com/dashboard',
      'Click a "Help"',
      'Wait for /help',
      'Wait for /help/faq',
      'Go Back to https://app.example.com/help',
      'Go Back to https://app.example.com/dashboard',
      'Go Forward to https://app.example.com/help',
      'Back or Forward to https://app.example.com/start, an entry the recording does not hold, so open it',
    ]);
    expect(text).toContain('Go Back to https://app.example.com/help\n  await page.goBack();\n  await expect(page).toHaveURL((url) => url.pathname === "/help");');
    expect(text).toContain('await page.goBack();\n  await expect(page).toHaveURL((url) => url.pathname === "/dashboard");');
    expect(text).toContain('await page.goForward();');
    expect(text).toContain('await page.goto(at("https://app.example.com/start"));');
  });

  it('replays a Back to the opening address even in the first second', () => {
    const { session } = new SessionBuilder().build();
    const text = repro(session, [
      ev('nav', 300, { url: 'https://app.example.com/other', transitionType: 'typed' }),
      ev('nav', 800, { url: 'https://app.example.com/dashboard', transitionType: 'typed', transitionQualifiers: ['forward_back'] }),
    ]);
    expect(text).toContain('Go Back to https://app.example.com/dashboard');
  });

  it('only promises checks it has', () => {
    const { session, events } = new SessionBuilder().click('Save').build();
    const text = repro(session, events);
    expect(text).not.toContain('While the bug exists the test');
    expect(text).toContain('The export found no');
  });

  it('does not go Back again after the page\'s own Back button', () => {
    const { session } = new SessionBuilder().build();
    const back = { transitionType: 'link', transitionQualifiers: ['forward_back'] };
    const text = repro(session, [
      ev('nav', 1_000, { url: 'https://app.example.com/a', transitionType: 'typed' }),
      ev('nav', 2_000, { url: 'https://app.example.com/b', transitionType: 'typed' }),
      ev('click', 3_000, { descriptor: { tag: 'button', text: 'Back', selector: '#back' }, modifiers: [] }),
      ev('nav', 3_300, { url: 'https://app.example.com/a', ...back }),
      // The browser's own Back, later, is still a history move.
      ev('nav', 6_000, { url: 'https://app.example.com/dashboard', ...back }),
    ]);
    expect(text.match(/page\.goBack\(\)/g)).toHaveLength(1);
    expect(text).toContain('Wait for /a (the page went Back or Forward itself)');
    expect(text).toContain('url.pathname === "/a" && url.hash === ""');
    expect(text).toContain('Go Back to https://app.example.com/dashboard');
  });

  it('opens the address when Back and Forward lead to the same one', () => {
    const { session } = new SessionBuilder().build();
    const back = { transitionType: 'link', transitionQualifiers: ['forward_back'] };
    const text = repro(session, [
      ev('nav', 1_000, { url: 'https://app.example.com/a', transitionType: 'typed' }),
      ev('nav', 2_000, { url: 'https://app.example.com/dashboard', transitionType: 'typed' }),
      ev('nav', 3_000, { url: 'https://app.example.com/a', ...back }),
      ev('nav', 4_000, { url: 'https://app.example.com/dashboard', ...back }),
    ]);
    expect(text).toContain('Go Back to https://app.example.com/a\n');
    // From /a, both neighbours are /dashboard, and the recording can't say which.
    expect(text).toContain('Back or Forward to https://app.example.com/dashboard, both neighbouring entries have this address, so open it');
    expect(text.match(/page\.goBack\(\)/g)).toHaveLength(1);
    expect(text).not.toContain('goForward');
  });

  it('replays a quick return to the opening address', () => {
    const { session } = new SessionBuilder().build();
    const text = repro(session, [
      ev('nav', 200, { url: 'https://app.example.com/dashboard', transitionType: 'typed' }),
      ev('nav', 400, { url: 'https://app.example.com/other', transitionType: 'typed' }),
      ev('nav', 900, { url: 'https://app.example.com/dashboard', transitionType: 'typed' }),
    ]);
    // The opening load is skipped once; the return is replayed.
    expect(text.match(/page\.goto\(at\("https:\/\/app\.example\.com\/dashboard"\)\)/g)).toHaveLength(2);
  });

  it('replays a reload of the opening address even in the first second', () => {
    const { session } = new SessionBuilder().build();
    const text = repro(session, [
      ev('nav', 700, { url: 'https://app.example.com/dashboard', transitionType: 'reload' }),
    ]);
    expect(text).toContain('await page.reload();');
  });

  it('checks a console error whose first line is blank', () => {
    const { session } = new SessionBuilder().build();
    const out = buildPlaywrightRepro(session, [
      ev('console', 2_000, { level: 'error', text: '\n  Payment failed\nat pay.js:1' } as EventPayloadMap['console']),
    ], { hasHar: false });
    expect(out?.text).toContain('console error: Payment failed');
  });

  it('lets the opening load fail when the recording saw it fail', () => {
    const { session } = new SessionBuilder().build();
    const text = repro(session, [
      ev('net-request', 300, {
        requestId: 'r_doc',
        method: 'GET',
        url: 'https://app.example.com/dashboard',
        requestHeaders: [],
        responseHeaders: [],
        failed: true,
        failureReason: 'net::ERR_NAME_NOT_RESOLVED',
      }),
    ]);
    expect(text).toContain(".catch((error: Error) => { if (!error.message.includes('net::ERR_')) throw error; });");
    expect(syntaxErrors(text)).toEqual([]);
  });

  it('moves only addresses on the recorded origin to REPRO_BASE_URL', () => {
    const { session, events } = new SessionBuilder({ initialUrl: 'http://localhost:5319/app' })
      .click('Save')
      .build();
    const text = repro(session, events);
    const start = text.indexOf('const RECORDED_ORIGIN');
    const end = text.indexOf('\n}\n', start) + 3;
    const js = ts.transpile(text.slice(start, end), { target: ts.ScriptTarget.ES2022 });
    const at = (base: string | undefined) =>
      new Function('process', `${js}\nreturn at;`)({ env: { REPRO_BASE_URL: base } }) as (u: string) => string;

    const moved = at('http://127.0.0.1:9000/');
    expect(moved('http://localhost:5319/app?x=1#top')).toBe('http://127.0.0.1:9000/app?x=1#top');
    expect(moved('http://localhost:53190/app')).toBe('http://localhost:53190/app');
    expect(moved('https://api.example.com/v1')).toBe('https://api.example.com/v1');
    expect(at(undefined)('http://localhost:5319/app')).toBe('http://localhost:5319/app');
  });

  it('leaves redacted query parameters out of addresses it opens', () => {
    const { session } = new SessionBuilder({
      initialUrl: `https://app.example.com/reset?token=${REDACTED}&lang=en`,
    }).build();
    const text = repro(session, [
      ev('click', 1_000, { descriptor: { tag: 'button', id: 'go', selector: '#go' }, modifiers: [] }),
    ]);
    expect(text).toContain('await page.goto(at("https://app.example.com/reset?lang=en"));');
    expect(text).toContain('// Redacted query parameters were left out of this address.');
    expect(text).not.toContain(REDACTED);
  });

  it('says a later address lost parameters only when one was removed', () => {
    const { session } = new SessionBuilder({
      initialUrl: `https://app.example.com/files/${encodeURIComponent(REDACTED)}`,
    }).build();
    const text = repro(session, [
      ev('nav', 2_000, { url: `https://app.example.com/reset?token=${REDACTED}`, transitionType: 'typed' }),
    ]);
    expect(text).not.toContain('Redacted query parameters were left out of this address.');
    expect(text).toContain('Go to https://app.example.com/reset (redacted query parameters left out)');
    expect(text).toContain('await page.goto(at("https://app.example.com/reset"));');
  });

  it('replays only the first tab and says where the recording left it', () => {
    const { session } = new SessionBuilder().build();
    const text = repro(session, [
      ev('click', 1_000, { descriptor: { tag: 'button', id: 'open', selector: '#open' }, modifiers: [] }),
      ev('click', 2_000, { descriptor: { tag: 'button', id: 'other', selector: '#other' }, modifiers: [] }, 2),
    ]);
    expect(text).toContain('#open');
    expect(text).not.toContain('#other');
    expect(text).toContain('The recording continued in another tab here');
  });

  it('routes from network.har only when the bundle has one', () => {
    const { session, events } = new SessionBuilder().click('Save').build();
    const withHar = repro(session, events, true);
    // Routing is opt-in: the call sits inside the REPRO_HAR check.
    expect(withHar).toContain("if (process.env.REPRO_HAR === '1') {\n    await page.routeFromHAR(path.join(path.dirname(test.info().file), 'network.har')");
    // Service workers would answer requests before the HAR could.
    expect(withHar).toContain("test.use({ serviceWorkers: process.env.REPRO_HAR === '1' ? 'block' : 'allow' });");
    const without = repro(session, events, false);
    expect(without).not.toContain('serviceWorkers');
    expect(without).not.toContain('routeFromHAR');
    expect(without).not.toContain("import path from 'node:path';");
  });

  it('turns a full sample recording into a file TypeScript parses', () => {
    const { session, events } = buildSampleSession();
    const out = buildPlaywrightRepro(session, events, { hasHar: true });
    expect(out).not.toBeNull();
    expect(syntaxErrors(out!.text)).toEqual([]);
  });
});

describe('locatorFor', () => {
  it('prefers an id or test id, then role and name, then form name, then the path', () => {
    expect(locatorFor({ tag: 'div', selector: '#cart' })).toBe('page.locator("#cart")');
    expect(locatorFor({ tag: 'div', selector: '[data-testid="cart"]' })).toBe(
      'page.locator("[data-testid=\\"cart\\"]")',
    );
    expect(locatorFor({ tag: 'button', text: 'Pay', selector: 'form > button' })).toBe(
      'page.getByRole("button", { name: "Pay", exact: true })',
    );
    expect(locatorFor({ tag: 'input', name: 'q', text: 'shoes', selector: 'header > input' })).toBe(
      'page.locator("input[name=\\"q\\"]")',
    );
    expect(locatorFor({ tag: 'div', selector: 'main > div:nth-of-type(2)' })).toBe(
      'page.locator("main > div:nth-of-type(2)")',
    );
  });

  it('falls back to text at the Minimal level and gives up on a bare tag', () => {
    expect(locatorFor({ tag: 'span', text: 'Total' })).toBe('page.getByText("Total", { exact: true })');
    expect(locatorFor({ tag: 'span', text: 'x'.repeat(80) })).toBe(`page.getByText("${'x'.repeat(80)}")`);
    expect(locatorFor({ tag: 'span' })).toBeUndefined();
  });
});

describe('playwrightKey', () => {
  it('maps recorder chords to Playwright key names', () => {
    expect(playwrightKey('Enter')).toBe('Enter');
    expect(playwrightKey('Ctrl+K')).toBe('Control+k');
    expect(playwrightKey('Ctrl+Shift+P')).toBe('Control+Shift+P');
    expect(playwrightKey('Meta+Enter')).toBe('Meta+Enter');
    expect(playwrightKey('Ctrl++')).toBe('Control++');
  });
});

describe('repro.spec.ts in the export bundle', () => {
  function recording() {
    return new SessionBuilder()
      .click('Apply coupon')
      .net('POST', 'https://api.example.com/cart/coupon', { status: 500, resBody: '{"error":"x"}' })
      .build();
  }

  it('is included and named in report.md', async () => {
    const files = await buildBundle({ ...recording(), level: 'L0' });
    const spec = reproFile(files);
    expect(spec).toContain('test("Fixture session"');
    expect(spec).toContain('REPRO_HAR=1');
    const report = files.find((f) => f.path === 'report.md')!.text!;
    expect(report).toContain('- **Playwright repro:** `repro.spec.ts` (2 step(s), 1 check(s) for the problems seen)');
  });

  it('still finds elements at the Minimal level, which keeps only tag and text', async () => {
    const files = await buildBundle({ ...recording(), level: 'L3' });
    const spec = reproFile(files)!;
    expect(spec).toContain('page.getByRole("button", { name: "Apply coupon", exact: true }).click();');
    expect(spec).not.toContain('button.apply-coupon');
  });

  it('does not route from network.har when the bundle has none', async () => {
    const clicks = new SessionBuilder().click('Save').build();
    const files = await buildBundle({ ...clicks, level: 'L0' });
    const spec = reproFile(files);
    expect(spec).toBeDefined();
    expect(files.some((f) => f.path === 'network.har')).toBe(false);
    expect(spec).not.toContain('routeFromHAR');
    expect(spec).not.toContain('REPRO_HAR');
  });

  it('is omitted when there is nothing to replay', async () => {
    const quiet = new SessionBuilder().marker('nothing happened').build();
    const files = await buildBundle({ ...quiet, level: 'L0' });
    expect(reproFile(files)).toBeUndefined();
    expect(files.find((f) => f.path === 'report.md')!.text).not.toContain('Playwright repro');
  });
});

