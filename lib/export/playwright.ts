/**
 * Builds `repro.spec.ts`: a Playwright test that replays a recording's clicks,
 * inputs, keys and navigations in the primary tab, then checks that the
 * problems the recording saw (uncaught exceptions, console errors, failed
 * requests) happen again.
 *
 * It reads the same trimmed, already-redacted events as `session.json`, so the
 * script never holds more than the rest of the zip. A redacted input becomes an
 * environment variable the reader sets; the recorded value is never written.
 *
 * Everything that came from the page or the user (text, URLs, notes,
 * narration) reaches the script only through `JSON.stringify` string literals
 * or through `//` comments stripped of every JavaScript line terminator, so
 * recorded content cannot end a comment or a string and become code.
 */

import { REDACTED } from '@/lib/capture/redaction';
import { isDictatedSpeech } from '@/lib/session/events';
import type {
  ElementDescriptor,
  Session,
  SessionEvent,
} from '@/lib/session/types';

export interface PlaywrightRepro {
  text: string;
  /** Replayed actions (goto, click, fill, press, ...), not counting checks. */
  steps: number;
  /** Problems the script checks for at the end. */
  checks: number;
  /** Environment variables the script reads for redacted inputs. */
  secrets: string[];
}

const COMMENT_CAP = 200;
const MAX_CHECKS = 20;
/** `visibleText` caps text at 80 chars, so a text that long may be cut. */
const TEXT_CAP = 80;
/** A browser-synthesized click on a label's control lands within this gap. */
const LABEL_ECHO_MS = 50;

/**
 * A history move this soon after a click or key press, with no step between,
 * came from the page's own Back or Forward control, which the replayed action
 * repeats; a second move would go one entry too far.
 */
const PAGE_HISTORY_MS = 1000;

/** Transitions that the user started directly rather than through the page. */
const DIRECT_TRANSITIONS = new Set([
  'typed',
  'auto_bookmark',
  'generated',
  'keyword',
  'keyword_generated',
  'start_page',
]);

const IMPLICIT_ROLES: Record<string, string> = {
  button: 'button',
  a: 'link',
  summary: 'button',
  textarea: 'textbox',
};

const TOGGLE_INPUTS = new Set(['checkbox', 'radio']);

/** Form controls: their text is their content or options, never their name. */
const FORM_CONTROLS = new Set(['input', 'select', 'textarea']);

// ---------------------------------------------------------------------------
// Literal and comment safety
// ---------------------------------------------------------------------------

/**
 * A TypeScript string literal for any recorded text. U+2028 and U+2029 are
 * legal inside a JSON string but end a line for older parsers and for editors,
 * so they are escaped too.
 */
const lit = (value: string): string =>
  JSON.stringify(value).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');

/** One `//` comment line: no line terminator can survive in it. */
function comment(text: string): string {
  const flat = text.replace(/[\r\n\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim();
  const capped = flat.length > COMMENT_CAP ? `${flat.slice(0, COMMENT_CAP)}…` : flat;
  return `// ${capped}`;
}

function clock(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const mm = String(Math.floor(s / 60)).padStart(2, '0');
  return `${mm}:${String(s % 60).padStart(2, '0')}`;
}

// ---------------------------------------------------------------------------
// Locators
// ---------------------------------------------------------------------------

/** True when a selector names one element by id or test id. */
function isStableSelector(selector: string): boolean {
  return /^#[^\s>+~,]+$/.test(selector) || /^\[data-testid="[^"]*"\]$/.test(selector);
}

function roleOf(d: ElementDescriptor, inputType?: string): string | undefined {
  if (d.role) return d.role;
  if (d.tag === 'input') {
    if (!inputType) return undefined;
    if (TOGGLE_INPUTS.has(inputType)) return inputType;
    if (['button', 'submit', 'reset'].includes(inputType)) return 'button';
    return undefined;
  }
  return IMPLICIT_ROLES[d.tag];
}

/**
 * Playwright locator source for a recorded element, or undefined when the
 * descriptor carries nothing to find it by (the Minimal level keeps only the
 * tag and text, and some elements have neither).
 */
export function locatorFor(d: ElementDescriptor, inputType?: string): string | undefined {
  if (d.selector && isStableSelector(d.selector)) return `page.locator(${lit(d.selector)})`;

  const role = roleOf(d, inputType);
  const name = d.ariaLabel ?? (FORM_CONTROLS.has(d.tag) ? undefined : d.text);
  if (role && name && name.length < TEXT_CAP) {
    return `page.getByRole(${lit(role)}, { name: ${lit(name)}, exact: true })`;
  }
  if (d.name && ['input', 'textarea', 'select'].includes(d.tag)) {
    return `page.locator(${lit(`${d.tag}[name="${d.name.replace(/["\\]/g, '\\$&')}"]`)})`;
  }
  // A form control whose role is unknown (a select is a combobox or a listbox;
  // a text input's role depends on its type) is still found by its label.
  if (FORM_CONTROLS.has(d.tag) && d.ariaLabel && d.ariaLabel.length < TEXT_CAP) {
    return `page.getByLabel(${lit(d.ariaLabel)}, { exact: true })`;
  }
  if (d.selector) return `page.locator(${lit(d.selector)})`;
  // A form control's text is its value or options, which could match anything.
  if (d.text && !FORM_CONTROLS.has(d.tag)) {
    return d.text.length < TEXT_CAP
      ? `page.getByText(${lit(d.text)}, { exact: true })`
      : `page.getByText(${lit(d.text)})`;
  }
  return undefined;
}

function label(d: ElementDescriptor | undefined): string {
  if (!d) return 'the page';
  const label = d.ariaLabel ?? d.text ?? d.name ?? d.selector ?? d.id;
  return label ? `${d.tag} "${label}"` : d.tag;
}

// ---------------------------------------------------------------------------
// Keys, URLs, secrets
// ---------------------------------------------------------------------------

/** `Ctrl+K` (recorder form) → `Control+k` (Playwright form). */
export function playwrightKey(key: string): string {
  const parts = key.split('+');
  // A literal "+" chord arrives as e.g. "Ctrl++".
  if (key.endsWith('++')) parts.splice(parts.length - 2, 2, '+');
  const last = parts.pop() ?? key;
  const mods = parts.map((m) => (m === 'Ctrl' ? 'Control' : m));
  const shifted = mods.includes('Shift');
  const keyName = last.length === 1 && !shifted ? last.toLowerCase() : last;
  return [...mods, keyName].join('+');
}

function hashOf(url: string): string {
  try {
    return new URL(url).hash;
  } catch {
    return '';
  }
}

function pathOf(url: string): string | undefined {
  try {
    return new URL(url).pathname;
  } catch {
    return undefined;
  }
}

/** Drop query parameters whose values capture redacted. */
function withoutRedactedParams(url: string): { url: string; dropped: boolean } {
  if (!url.includes(REDACTED) && !url.includes(encodeURIComponent(REDACTED))) {
    return { url, dropped: false };
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { url, dropped: false };
  }
  let dropped = false;
  for (const [key, value] of [...parsed.searchParams]) {
    if (value === REDACTED) {
      parsed.searchParams.delete(key);
      dropped = true;
    }
  }
  return dropped ? { url: parsed.toString(), dropped } : { url, dropped };
}

function secretName(d: ElementDescriptor, used: Map<string, string>, key: string): string {
  const existing = used.get(key);
  if (existing) return existing;
  const base = (d.name ?? d.id ?? d.ariaLabel ?? 'input')
    .replace(/([a-z\d])([A-Z])/g, '$1_$2')
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toUpperCase()
    .slice(0, 40);
  let name = `REPRO_SECRET_${base || 'INPUT'}`;
  const taken = new Set(used.values());
  for (let i = 2; taken.has(name); i += 1) name = `REPRO_SECRET_${base || 'INPUT'}_${i}`;
  used.set(key, name);
  return name;
}

// ---------------------------------------------------------------------------
// Problems to check
// ---------------------------------------------------------------------------

interface Check {
  key: string;
  line: string;
}

function firstLine(text: string, cap = 120): string {
  const line = text.split(/[\r\n\u2028\u2029]/).map((l) => l.trim()).find(Boolean) ?? '';
  return line.length > cap ? line.slice(0, cap) : line;
}

function checkFor(e: SessionEvent): Check | undefined {
  if (e.type === 'error' && e.payload.origin === 'exception') {
    // Capture keeps "TypeError: x is not a function"; Playwright's pageerror
    // carries only the message after the error name.
    const msg = firstLine(e.payload.message.replace(/^(?:Uncaught\s+)?(?:\w*(?:Error|Exception)(?::\s*|\s*$))?/, ''));
    if (!msg) {
      // An error thrown with no message reaches pageerror with an empty one.
      return {
        key: 'exception:',
        line: "await expect.poll(() => seen.pageErrors, { message: 'uncaught exception with no message' }).toContain('');",
      };
    }
    return {
      key: `exception:${msg}`,
      line: `await expect.poll(() => seen.pageErrors, { message: ${lit(`uncaught exception: ${msg}`)} }).toContainEqual(expect.stringContaining(${lit(msg)}));`,
    };
  }
  if (e.type === 'console' && e.payload.level === 'error') {
    const msg = firstLine(e.payload.text);
    if (!msg) return undefined;
    return {
      key: `console:${msg}`,
      line: `await expect.poll(() => seen.consoleErrors, { message: ${lit(`console error: ${msg}`)} }).toContainEqual(expect.stringContaining(${lit(msg)}));`,
    };
  }
  if (e.type === 'net-request' && !e.payload.websocket) {
    const p = e.payload;
    const path = pathOf(p.url);
    if (!path) return undefined;
    // The origin goes through at(), so REPRO_BASE_URL moves it with the page.
    const origin = originOf(p.url);
    const where = `${origin}${path}`;
    const match = `${origin ? `origin: new URL(at(${lit(`${origin}/`)})).origin, ` : ''}method: ${lit(p.method)}, path: ${lit(path)}`;
    if (p.failed && !p.status) {
      return {
        key: `failed:${p.method} ${where}`,
        line: `await expect.poll(() => seen.requests, { message: ${lit(`${p.method} ${where} failed`)} }).toContainEqual(expect.objectContaining({ ${match}, failed: true }));`,
      };
    }
    if (p.status !== undefined && p.status >= 400) {
      return {
        key: `status:${p.method} ${where} ${p.status}`,
        line: `await expect.poll(() => seen.requests, { message: ${lit(`${p.method} ${where} answered ${p.status}`)} }).toContainEqual(expect.objectContaining({ ${match}, status: ${p.status} }));`,
      };
    }
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Builder
// ---------------------------------------------------------------------------

/**
 * Returns null when the primary tab has nothing to replay and nothing to
 * check: no interaction or navigation survived the export level, and the
 * recording saw no exception, console error or failed request. A problem seen
 * on load is enough for a repro that only opens the page.
 */
export function buildPlaywrightRepro(
  session: Session,
  events: SessionEvent[],
  options: { hasHar: boolean },
): PlaywrightRepro | null {
  const primary =
    session.tabs.find((t) => t.role === 'primary')?.tabId ?? session.tabs[0]?.tabId;
  const inPrimary = (e: SessionEvent) =>
    primary === undefined || e.tabId === undefined || e.tabId === primary;

  const body: string[] = [];
  const secrets = new Map<string, string>();
  const checks = new Map<string, string>();
  let steps = 0;
  let otherTabs = false;
  let lastClick: { t: number; tag: string; emitted: boolean } | undefined;
  let lastAction: { t: number; steps: number } | undefined;
  let openingPending = true;
  let expectedPath = pathOf(session.initialUrl);

  // A field reports input more than once while it is typed in (debounce,
  // blur), and those reports can interleave with another field's. Within a run
  // of fills with no other step between them, a field's later fill replaces
  // its earlier one.
  let fills = new Map<string, number>();
  const step = (t: number, what: string, code: string) => {
    body.push('', comment(`[${clock(t)}] ${what}`), code);
    steps += 1;
    fills = new Map();
  };
  const note = (t: number, what: string) => body.push('', comment(`[${clock(t)}] ${what}`));

  const start = withoutRedactedParams(session.initialUrl);

  // The tab's history as recorded, so Back and Forward replay as history moves.
  // Capture labels some replaceState calls as pushes, so the model can hold an
  // entry the browser does not; a move it cannot place for certain opens the
  // address instead.
  const trail = [session.initialUrl];
  let pos = 0;
  const visit = (url: string) => {
    trail.splice(pos + 1, trail.length, url);
    pos = trail.length - 1;
  };
  const waitFor = (path: string) => `await expect(page).toHaveURL((url) => url.pathname === ${lit(path)});`;
  const traverse = (t: number, url: string, target: { url: string; dropped: boolean }) => {
    const path = pathOf(target.url);
    const back = trail[pos - 1] === url;
    const forward = trail[pos + 1] === url;
    const byPage = lastAction !== undefined && lastAction.steps === steps && t - lastAction.t <= PAGE_HISTORY_MS;
    if (back !== forward) pos += back ? -1 : 1;
    else visit(url);
    if (byPage) {
      // Waiting for the fragment too makes a wrong guess fail here, not later.
      const hash = hashOf(target.url);
      if (path) {
        step(
          t,
          `Wait for ${path}${hash} (the page went Back or Forward itself)`,
          `await expect(page).toHaveURL((url) => url.pathname === ${lit(path)} && url.hash === ${lit(hash)});`,
        );
      }
      return;
    }
    if (back !== forward) {
      step(t, `Go ${back ? 'Back' : 'Forward'} to ${target.url}`, back ? 'await page.goBack();' : 'await page.goForward();');
      if (path) body.push(waitFor(path));
      return;
    }
    // History events do not say which way the browser went, so with the same
    // address on both sides the move is opened rather than guessed.
    const why = back ? 'both neighbouring entries have this address' : 'an entry the recording does not hold';
    const omitted = target.dropped ? ' (redacted query parameters left out)' : '';
    step(
      t,
      `Back or Forward to ${target.url}, ${why}, so open it${omitted}`,
      `await page.goto(at(${lit(target.url)}));`,
    );
  };
  body.push(
    comment(`[00:00] Open ${start.url}`),
    ...(start.dropped ? [comment('Redacted query parameters were left out of this address.')] : []),
    `await page.goto(at(${lit(start.url)}));`,
  );
  const openAt = body.length - 1;
  steps += 1;

  for (const e of events) {
    if (!inPrimary(e)) {
      if (!otherTabs && ['click', 'input', 'key', 'nav'].includes(e.type)) {
        otherTabs = true;
        note(e.t, 'The recording continued in another tab here; this test replays only the first tab.');
      }
      continue;
    }
    const check = checkFor(e);
    if (check && !checks.has(check.key)) checks.set(check.key, check.line);

    switch (e.type) {
      case 'click': {
        const d = e.payload.descriptor;
        // Skip the echo only when the label's own click was replayed.
        const echo =
          lastClick?.tag === 'label' &&
          lastClick.emitted &&
          d.tag === 'input' &&
          e.t - lastClick.t <= LABEL_ECHO_MS;
        const loc = echo || d.tag === 'option' ? undefined : locatorFor(d);
        lastClick = { t: e.t, tag: d.tag, emitted: loc !== undefined };
        if (echo || d.tag === 'option') break;
        if (!loc) {
          note(e.t, `Clicked ${label(d)}, but the export kept nothing to find it by.`);
          break;
        }
        const mods = e.payload.modifiers.map((m) =>
          m.toLowerCase() === 'ctrl' ? 'Control' : m.charAt(0).toUpperCase() + m.slice(1),
        );
        const button =
          e.payload.button === 1 ? 'middle' : e.payload.button === 2 ? 'right' : undefined;
        const opts = [
          ...(mods.length ? [`modifiers: ${JSON.stringify(mods)}`] : []),
          ...(button ? [`button: ${lit(button)}`] : []),
        ];
        step(
          e.t,
          `Click ${label(d)}`,
          `await ${loc}.click(${opts.length ? `{ ${opts.join(', ')} }` : ''});`,
        );
        lastAction = { t: e.t, steps };
        break;
      }
      case 'input': {
        const { descriptor: d, inputType } = e.payload;
        // The click on a checkbox or radio already toggled it.
        if (inputType && TOGGLE_INPUTS.has(inputType)) break;
        if (inputType === 'file') {
          note(e.t, `Chose a file in ${label(d)}; attach it with setInputFiles if the bug needs it.`);
          break;
        }
        const loc = locatorFor(d, inputType);
        if (!loc) {
          note(e.t, `Typed into ${label(d)}, but the export kept nothing to find it by.`);
          break;
        }
        let value = lit(e.payload.value);
        let guard = '';
        if (e.payload.redacted || e.payload.value === REDACTED) {
          const key = d.selector
            ? `selector:${d.selector}`
            : d.name
              ? `name:${d.name}`
              : d.id
                ? `id:${d.id}`
                : `locator:${loc}`;
          value = `secret(${lit(secretName(d, secrets, key))})`;
          // A supplied secret goes only to the origin the recording typed it on,
          // even if the replay was redirected somewhere else.
          const origin = originOf(trail[pos] ?? session.initialUrl);
          if (origin) {
            guard = `await expect(page).toHaveURL((url) => url.origin === new URL(at(${lit(`${origin}/`)})).origin);\n  `;
          }
        }
        const action = inputType === 'select' || d.tag === 'select' ? 'selectOption' : 'fill';
        const code = `${guard}await ${loc}.${action}(${value});`;
        const earlier = fills.get(loc);
        if (earlier !== undefined) {
          body[earlier] = code;
          break;
        }
        const run = fills;
        step(e.t, `${action === 'selectOption' ? 'Select an option in' : 'Fill'} ${label(d)}`, code);
        fills = run;
        fills.set(loc, body.length - 1);
        break;
      }
      case 'key': {
        const key = playwrightKey(e.payload.key);
        const loc = e.payload.descriptor && e.payload.descriptor.tag !== 'body'
          ? locatorFor(e.payload.descriptor)
          : undefined;
        step(
          e.t,
          `Press ${e.payload.key}${e.payload.descriptor ? ` in ${label(e.payload.descriptor)}` : ''}`,
          loc ? `await ${loc}.press(${lit(key)});` : `await page.keyboard.press(${lit(key)});`,
        );
        lastAction = { t: e.t, steps };
        break;
      }
      case 'nav': {
        const target = withoutRedactedParams(e.payload.url);
        const path = pathOf(target.url);
        const transition = e.payload.transitionType ?? '';
        const qualifiers = e.payload.transitionQualifiers ?? [];
        // Back and Forward keep the original transition type; the qualifier
        // says the browser moved through history with no action on the page.
        const backOrForward = qualifiers.includes('forward_back');
        const reload = !backOrForward && transition === 'reload';
        const opening = openingPending && !backOrForward && !reload && target.url === start.url && e.t <= 1000;
        openingPending = false;
        if (opening) break; // the opening load
        if (backOrForward) {
          traverse(e.t, e.payload.url, target);
        } else if (reload) {
          step(e.t, 'Reload the page', 'await page.reload();');
        } else {
          if (qualifiers.includes('client_redirect')) trail[pos] = e.payload.url;
          else visit(e.payload.url);
          if (DIRECT_TRANSITIONS.has(transition)) {
            const omitted = target.dropped ? ' (redacted query parameters left out)' : '';
            step(e.t, `Go to ${target.url}${omitted}`, `await page.goto(at(${lit(target.url)}));`);
          } else if (path) {
            step(e.t, `Wait for ${path}`, waitFor(path));
          }
        }
        if (path) expectedPath = path;
        break;
      }
      case 'spa-route': {
        const path = pathOf(e.payload.url);
        if (e.payload.method === 'popstate') {
          traverse(e.t, e.payload.url, withoutRedactedParams(e.payload.url));
          if (path) expectedPath = path;
          break;
        }
        if (e.payload.url !== trail[pos]) visit(e.payload.url);
        // Only the path is compared: query strings often carry volatile values,
        // so a change of query or fragment alone is not waited for.
        if (path && path !== expectedPath) {
          step(e.t, `Wait for ${path}`, waitFor(path));
          expectedPath = path;
        }
        break;
      }
      case 'scroll': {
        if (e.payload.container !== 'window') break;
        const { x, y } = e.payload.to;
        step(e.t, `Scroll to ${x}, ${y}`, `await page.evaluate(([x, y]) => window.scrollTo(x, y), [${x}, ${y}]);`);
        break;
      }
      case 'marker':
        note(e.t, `Marker: ${e.payload.name}`);
        break;
      case 'note':
        note(e.t, `Note: ${e.payload.text}`);
        break;
      case 'annotation': {
        for (const shape of e.payload.shapes) {
          if (shape.text) {
            const on = shape.targetDescriptor ? ` on ${label(shape.targetDescriptor)}` : '';
            note(e.t, `Annotation${on}: ${shape.text}`);
          }
        }
        break;
      }
      case 'voice-segment':
        if (!isDictatedSpeech(e) && e.payload.transcript) {
          note(e.t, `Narration: ${e.payload.transcript}`);
        }
        break;
      default:
        break;
    }
  }

  // Opening the page alone, with nothing to check, reproduces nothing.
  if (steps === 1 && checks.size === 0) return null;

  // When the recording saw the page itself fail to load, goto rejects before
  // the check for that failure can run, so only a network failure is let through.
  const openPath = pathOf(session.initialUrl);
  if (openPath && checks.has(`failed:GET ${originOf(session.initialUrl)}${openPath}`)) {
    body[openAt] =
      `await page.goto(at(${lit(start.url)})).catch((error: Error) => { if (!error.message.includes('net::ERR_')) throw error; }); // the recording saw this load fail`;
  }

  const checkLines = [...checks.values()];
  const kept = checkLines.slice(0, MAX_CHECKS);
  // A plain fill can replace a redacted one, so list only the names still read.
  const replay = body.filter((line) => !line.startsWith('//')).join('\n');
  const secretNames = [...new Set(secrets.values())].filter((name) =>
    replay.includes(`secret(${lit(name)})`),
  );
  const lines: string[] = [];

  lines.push(
    comment(`Generated by Session Recorder by Proofline from "${session.name}", recorded ${new Date(session.startedAt).toISOString()}.`),
    '//',
    ...(kept.length
      ? [
          '// It replays the recording\'s steps in the first tab, then checks that the',
          '// problems the recording saw happen again. While the bug exists the test',
          '// passes; once it is fixed, the checks at the end fail. Turn them into',
          '// assertions of the behavior you expect.',
        ]
      : [
          '// It replays the recording\'s steps in the first tab. The export found no',
          '// problem to check, so add an assertion of the behavior you expect at the',
          '// end; without one the test passes whether or not the bug is fixed.',
        ]),
    '//',
    '// Put it in a folder your Playwright config tests (its testDir), then run:',
    '//   npx playwright test repro.spec.ts',
    '//',
    '// REPRO_BASE_URL=http://localhost:3000 replays against another origin.',
  );
  if (options.hasHar) {
    lines.push(
      '// REPRO_HAR=1 answers recorded requests from network.har, kept next to this',
      '// file. Export at Full for complete bodies; lower levels cut or summarize',
      '// them. The HAR holds the recorded addresses, so with REPRO_BASE_URL',
      '// requests to the new origin reach the live server instead.',
    );
  }
  if (secretNames.length) {
    lines.push('//', '// Redacted inputs are read from these environment variables:');
    for (const name of secretNames) lines.push(`//   ${name}`);
  }
  lines.push(
    '',
    ...(options.hasHar ? ["import path from 'node:path';"] : []),
    "import { expect, test } from '@playwright/test';",
    '',
    `const RECORDED_ORIGIN = ${lit(originOf(session.initialUrl))};`,
    '',
    '/** The recorded address, moved to REPRO_BASE_URL when it is on the recorded origin. */',
    'function at(url: string): string {',
    '  const base = process.env.REPRO_BASE_URL;',
    '  if (!base || !RECORDED_ORIGIN) return url;',
    '  const target = new URL(url);',
    '  if (target.origin !== RECORDED_ORIGIN) return url;',
    "  return base.replace(/\\/$/, '') + target.pathname + target.search + target.hash;",
    '}',
  );
  if (options.hasHar) {
    lines.push(
      '',
      '// Playwright answers from the HAR only requests that no service worker caught first.',
      "test.use({ serviceWorkers: process.env.REPRO_HAR === '1' ? 'block' : 'allow' });",
    );
  }
  if (secretNames.length) {
    lines.push(
      '',
      'function secret(name: string): string {',
      '  const value = process.env[name];',
      '  if (value === undefined) throw new Error(`Set ${name}: the recording redacted this input.`);',
      '  return value;',
      '}',
    );
  }
  lines.push(
    '',
    `test(${lit(session.name || 'Recorded session')}, async ({ page }) => {`,
  );
  if (options.hasHar) {
    lines.push(
      "  if (process.env.REPRO_HAR === '1') {",
      "    await page.routeFromHAR(path.join(path.dirname(test.info().file), 'network.har'), { notFound: 'fallback' });",
      '  }',
      '',
    );
  }
  lines.push(
    '  const seen = {',
    '    pageErrors: [] as string[],',
    '    consoleErrors: [] as string[],',
    '    requests: [] as Array<{ origin: string; method: string; path: string; status?: number; failed?: boolean }>,',
    '  };',
    "  page.on('pageerror', (error) => seen.pageErrors.push(error.message));",
    "  page.on('console', (message) => {",
    "    if (message.type() === 'error') seen.consoleErrors.push(message.text());",
    '  });',
    "  page.on('response', (response) => {",
    '    const request = response.request();',
    '    const { origin, pathname } = new URL(request.url());',
    '    seen.requests.push({ origin, method: request.method(), path: pathname, status: response.status() });',
    '  });',
    "  page.on('requestfailed', (request) => {",
    '    const { origin, pathname } = new URL(request.url());',
    '    seen.requests.push({ origin, method: request.method(), path: pathname, failed: true });',
    '  });',
    '',
    ...body.map((l) => (l ? `  ${l}` : '')),
    '',
  );
  if (kept.length) {
    lines.push('  // The recording saw these problems. Each check passes while the bug still happens.');
    lines.push(...kept.map((l) => `  ${l}`));
    if (checkLines.length > kept.length) {
      lines.push(`  // ${checkLines.length - kept.length} more problems are in report.md.`);
    }
  } else {
    lines.push(
      '  // The export found no problem to check. Add an assertion for what should',
      '  // have happened, for example:',
      "  // await expect(page.getByRole('alert')).toBeHidden();",
    );
  }
  lines.push('});', '');

  return {
    text: lines.join('\n'),
    steps,
    checks: kept.length,
    secrets: secretNames,
  };
}

function originOf(url: string): string {
  try {
    const { origin } = new URL(url);
    return origin === 'null' ? '' : origin;
  } catch {
    return '';
  }
}
