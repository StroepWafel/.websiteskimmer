import { createWriteStream, type WriteStream } from "node:fs";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type Page, type Request, type Response } from "playwright";

const CONFIG_FILENAME = "config.json";
const CONFIG_EXAMPLE_FILENAME = "config.json.example";
const DEFAULT_PROFILE = ".profiles/seqta-learn";
const DEFAULT_DEBOUNCE_MS = 800;
const DEFAULT_BODY_CAP = 1024 * 1024;

type CliConfig = {
  startUrl: string;
  primaryHost: string;
  profileDir: string;
  outputDir: string;
  debounceMs: number;
  bodyCapBytes: number;
  logOtherHosts: boolean;
};

type FileConfig = {
  startUrl?: string;
};

function loadStartUrlFromFile(projectRoot: string): string | null {
  const configPath = join(projectRoot, CONFIG_FILENAME);
  if (!existsSync(configPath)) return null;

  let parsed: FileConfig;
  try {
    parsed = JSON.parse(readFileSync(configPath, "utf8")) as FileConfig;
  } catch {
    console.error(`Invalid ${CONFIG_FILENAME} — expected JSON with a "startUrl" field.`);
    process.exit(1);
  }

  const startUrl = parsed.startUrl?.trim();
  if (!startUrl) {
    console.error(`${CONFIG_FILENAME} must include a non-empty "startUrl".`);
    process.exit(1);
  }

  return startUrl;
}

function parseArgs(argv: string[], projectRoot: string): CliConfig {
  let startUrl: string | null = null;
  let profileDir = DEFAULT_PROFILE;
  let outputDir = "";
  let debounceMs = DEFAULT_DEBOUNCE_MS;
  let bodyCapBytes = DEFAULT_BODY_CAP;
  let logOtherHosts = true;

  const args = argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--url" && args[i + 1]) {
      startUrl = args[++i];
      continue;
    }
    if (a === "--profile-dir" && args[i + 1]) {
      profileDir = args[++i];
      continue;
    }
    if (a === "--output-dir" && args[i + 1]) {
      outputDir = args[++i];
      continue;
    }
    if (a === "--debounce-ms" && args[i + 1]) {
      debounceMs = Math.max(0, Number.parseInt(args[++i], 10));
      continue;
    }
    if (a === "--body-cap" && args[i + 1]) {
      bodyCapBytes = Math.max(0, Number.parseInt(args[++i], 10));
      continue;
    }
    if (a === "--no-other-hosts") {
      logOtherHosts = false;
      continue;
    }
    if (a === "--help" || a === "-h") {
      console.log(`
Seqta domain recorder — manual browsing with persistent profile.

  Start URL: ${CONFIG_FILENAME} (copy from ${CONFIG_EXAMPLE_FILENAME}) or --url <url>

  --url <url>           Start URL (overrides ${CONFIG_FILENAME})
  --profile-dir <dir>   Chromium userDataDir (default: ${DEFAULT_PROFILE})
  --output-dir <dir>    Run folder for JSONL + snapshots (default: recordings/run-<timestamp>)
  --debounce-ms <n>     Quiet period before HTML snapshot for SPAs (default: ${DEFAULT_DEBOUNCE_MS})
  --body-cap <bytes>    Max stored response body size for primary host (default: ${DEFAULT_BODY_CAP})
  --no-other-hosts      Do not log minimal entries for non-primary requests

Ctrl+C closes the browser and stops recording.
`);
      process.exit(0);
    }
  }

  if (!startUrl) {
    startUrl = loadStartUrlFromFile(projectRoot);
  }
  if (!startUrl) {
    console.error(
      `No start URL. Copy ${CONFIG_EXAMPLE_FILENAME} to ${CONFIG_FILENAME} and set "startUrl", or pass --url <url>.`,
    );
    process.exit(1);
  }

  let primaryHost: string;
  try {
    primaryHost = new URL(startUrl).hostname;
  } catch {
    console.error("Invalid --url");
    process.exit(1);
  }

  if (!outputDir) {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    outputDir = join("recordings", `run-${stamp}`);
  }

  return {
    startUrl,
    primaryHost,
    profileDir,
    outputDir,
    debounceMs,
    bodyCapBytes,
    logOtherHosts,
  };
}

function isPrimaryHost(hostname: string, primary: string): boolean {
  return hostname === primary || hostname.endsWith("." + primary);
}

function tryHostname(url: string): string | null {
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
}

function sanitizePathForFilename(url: string): string {
  try {
    const u = new URL(url);
    const path = u.pathname + u.search;
    const cleaned = path.replace(/[^a-zA-Z0-9_-]+/g, "_").slice(0, 120);
    return cleaned || "root";
  } catch {
    return "page";
  }
}

const TEXT_TYPES =
  /^(application\/(json|javascript|xml|x-www-form-urlencoded)|text\/)/;

function shouldAttemptBody(contentType: string | undefined): boolean {
  if (!contentType) return false;
  const base = contentType.split(";")[0].trim().toLowerCase();
  return TEXT_TYPES.test(base);
}

type JsonEvent = Record<string, unknown>;

class RecorderSession {
  readonly config: CliConfig;
  readonly runDir: string;
  readonly snapshotsDir: string;
  readonly responsesDir: string;
  private readonly stream: WriteStream;
  private snapshotSeq = 0;
  private responseSeq = 0;

  constructor(config: CliConfig) {
    this.config = config;
    this.runDir = config.outputDir;
    this.snapshotsDir = join(this.runDir, "snapshots");
    this.responsesDir = join(this.runDir, "responses");

    mkdirSync(this.snapshotsDir, { recursive: true });
    mkdirSync(this.responsesDir, { recursive: true });

    const eventsPath = join(this.runDir, "events.jsonl");
    this.stream = createWriteStream(eventsPath, { flags: "a" });
    this.writeMeta();
  }

  private writeMeta(): void {
    const meta = {
      type: "session_start",
      ts: new Date().toISOString(),
      startUrl: this.config.startUrl,
      primaryHost: this.config.primaryHost,
      profileDir: this.config.profileDir,
      debounceMs: this.config.debounceMs,
      bodyCapBytes: this.config.bodyCapBytes,
      logOtherHosts: this.config.logOtherHosts,
    };
    this.writeLine(meta);
  }

  writeLine(event: JsonEvent): void {
    const line = JSON.stringify(event) + "\n";
    const ok = this.stream.write(line);
    if (!ok) {
      this.stream.once("drain", () => {});
    }
  }

  close(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.stream.end(() => resolve());
      this.stream.on("error", reject);
    });
  }

  nextSnapshotFilename(pageUrl: string): string {
    this.snapshotSeq += 1;
    const seq = String(this.snapshotSeq).padStart(5, "0");
    const slug = sanitizePathForFilename(pageUrl);
    return `${seq}-${slug}.html`;
  }

  nextResponseFilename(ext: string): string {
    this.responseSeq += 1;
    const seq = String(this.responseSeq).padStart(5, "0");
    return `${seq}.${ext}`;
  }
}

function attachPage(
  page: Page,
  session: RecorderSession,
  primaryHost: string,
  debouncedSnapshot: () => void,
): void {
  const { config } = session;

  page.on("framenavigated", (frame) => {
    if (frame !== page.mainFrame()) return;
    const url = frame.url();
    session.writeLine({
      type: "navigation",
      ts: new Date().toISOString(),
      url,
      name: frame.name(),
    });
    debouncedSnapshot();
  });

  page.on("request", (req: Request) => {
    const url = req.url();
    const host = tryHostname(url);
    const primary =
      host !== null && isPrimaryHost(host, primaryHost);
    if (!primary && !config.logOtherHosts) return;

    const entry: JsonEvent = {
      type: "request",
      ts: new Date().toISOString(),
      url,
      method: req.method(),
      resourceType: req.resourceType(),
      isPrimaryHost: primary,
    };
    if (primary) {
      const headers = req.headers();
      entry.headers = headers;
      const post = req.postData();
      if (post !== null && post.length <= config.bodyCapBytes) {
        entry.postData = post;
      } else if (post !== null) {
        entry.postDataTruncated = true;
        entry.postDataLength = post.length;
      }
    }
    session.writeLine(entry);
  });

  page.on("response", async (res: Response) => {
    const req = res.request();
    const url = res.url();
    const host = tryHostname(url);
    const primary =
      host !== null && isPrimaryHost(host, primaryHost);

    if (!primary && !config.logOtherHosts) {
      debouncedSnapshot();
      return;
    }

    const base: JsonEvent = {
      type: "response",
      ts: new Date().toISOString(),
      url,
      status: res.status(),
      method: req.method(),
      resourceType: req.resourceType(),
      isPrimaryHost: primary,
    };

    if (!primary) {
      session.writeLine(base);
      debouncedSnapshot();
      return;
    }

    const headers = res.headers();
    base.headers = headers;

    const contentLenHdr = headers["content-length"];
    if (
      contentLenHdr !== undefined &&
      Number(contentLenHdr) > config.bodyCapBytes
    ) {
      base.bodySkipped = "content_length_exceeds_cap";
      session.writeLine(base);
      debouncedSnapshot();
      return;
    }

    const ctype = headers["content-type"];
    let bodyPath: string | undefined;

    if (
      shouldAttemptBody(ctype) &&
      config.bodyCapBytes > 0
    ) {
      try {
        const buf = await res.body();
        const slice = buf.subarray(
          0,
          Math.min(buf.length, config.bodyCapBytes),
        );
        const text = slice.toString("utf8");
        const ext = ctype?.includes("json") ? "json" : "txt";
        const fname = session.nextResponseFilename(ext);
        const full = join(session.responsesDir, fname);
        writeFileSync(full, text, "utf8");
        bodyPath = join("responses", fname);
        base.bodyBytes = buf.length;
        base.bodyTruncated = buf.length > config.bodyCapBytes;
      } catch {
        base.bodyError = "could_not_read_body";
      }
    }

    if (bodyPath) base.bodyPath = bodyPath;
    session.writeLine(base);
    debouncedSnapshot();
  });

  page.on("requestfailed", (req) => {
    const url = req.url();
    const host = tryHostname(url);
    const primary =
      host !== null && isPrimaryHost(host, primaryHost);
    if (!primary && !config.logOtherHosts) return;

    const failure = req.failure();
    session.writeLine({
      type: "request_failed",
      ts: new Date().toISOString(),
      url,
      method: req.method(),
      resourceType: req.resourceType(),
      isPrimaryHost: primary,
      errorText: failure?.errorText,
    });
  });

  page.on("console", (msg) => {
    session.writeLine({
      type: "console",
      ts: new Date().toISOString(),
      level: msg.type(),
      text: msg.text(),
      location: msg.location(),
    });
  });

  page.on("pageerror", (err) => {
    session.writeLine({
      type: "pageerror",
      ts: new Date().toISOString(),
      message: String(err?.message ?? err),
      stack: err instanceof Error ? err.stack : undefined,
    });
  });
}

async function main(): Promise<void> {
  const distDir = dirname(fileURLToPath(import.meta.url));
  const projectRoot = join(distDir, "..");
  const config = parseArgs(process.argv, projectRoot);
  const resolveFromRoot = (p: string) => join(projectRoot, p);

  const profileAbsolute = resolveFromRoot(config.profileDir);
  const outputAbsolute = resolveFromRoot(config.outputDir);

  mkdirSync(profileAbsolute, { recursive: true });
  mkdirSync(dirname(outputAbsolute), { recursive: true });
  mkdirSync(outputAbsolute, { recursive: true });

  const session = new RecorderSession({
    ...config,
    profileDir: profileAbsolute,
    outputDir: outputAbsolute,
  });

  const pageHolder: { page: Page | null } = { page: null };
  let snapshotTimer: ReturnType<typeof setTimeout> | null = null;

  const debouncedSnapshot = () => {
    if (snapshotTimer) clearTimeout(snapshotTimer);
    snapshotTimer = setTimeout(() => {
      snapshotTimer = null;
      void saveSnapshotIfPrimary(pageHolder.page, session, config.primaryHost);
    }, config.debounceMs);
  };

  const context = await chromium.launchPersistentContext(profileAbsolute, {
    headless: false,
    channel: undefined,
    viewport: null,
    ignoreDefaultArgs: ["--enable-automation"],
  });

  const attach = (page: Page) => {
    pageHolder.page = page;
    attachPage(page, session, config.primaryHost, debouncedSnapshot);
  };

  context.on("page", (p) => attach(p));

  const pages = context.pages();
  if (pages.length > 0) {
    attach(pages[0]);
  }

  const page = pageHolder.page ?? (await context.newPage());
  if (!pageHolder.page) attach(page);

  await page.goto(config.startUrl, { waitUntil: "domcontentloaded" });

  const shutdown = async (signal: string) => {
    console.error(`\n${signal} — flushing and closing…`);
    if (snapshotTimer) clearTimeout(snapshotTimer);
    await session.close();
    await context.close();
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));

  console.error(
    `Recording to ${outputAbsolute}\nProfile: ${profileAbsolute}\nClose the browser or press Ctrl+C to stop.`,
  );
}

async function saveSnapshotIfPrimary(
  page: Page | null,
  session: RecorderSession,
  primaryHost: string,
): Promise<void> {
  if (!page) return;
  let url: string;
  try {
    url = page.url();
  } catch {
    return;
  }
  const host = tryHostname(url);
  if (!host || !isPrimaryHost(host, primaryHost)) return;

  try {
    const html = await page.content();
    const fname = session.nextSnapshotFilename(url);
    const full = join(session.snapshotsDir, fname);
    writeFileSync(full, html, "utf8");

    // Lightweight DOM metrics — useful for spotting blank-screen
    // navigations where the SPA changed the hash but didn't render the
    // target module. We deliberately keep this evaluation cheap so it
    // doesn't perturb timing-sensitive flows.
    let domMetrics: Record<string, unknown> = {};
    try {
      domMetrics = await page.evaluate(() => {
        const body = document.body;
        const bodyText = body?.innerText ?? "";
        const visibleText = bodyText.trim();
        const main =
          document.querySelector(
            "main, [role='main'], #content, .content, [class*='Content__'], [class*='Page__']",
          ) ?? null;
        const mainText = main instanceof HTMLElement ? main.innerText.trim() : "";
        return {
          docTitle: document.title || "",
          bodyTextLength: visibleText.length,
          mainTextLength: mainText.length,
          mainSelectorMatched:
            main instanceof Element ? main.tagName.toLowerCase() : null,
          // Heuristic: SEQTA's blank state has very little visible content
          // even though the chrome (menubar / sidebar) renders ~hundreds of
          // chars. Tag pages with under 400 visible chars as suspect.
          looksBlank: visibleText.length < 400,
          activeRoute:
            (() => {
              const hash = location.hash.replace(/^#/, "");
              if (!hash) return null;
              try {
                const params = new URLSearchParams(
                  hash.startsWith("?") ? hash : `?${hash}`,
                );
                return params.get("page");
              } catch {
                return null;
              }
            })(),
          consoleErrorCount:
            (window as unknown as { __skimmerErrCount?: number })
              .__skimmerErrCount ?? null,
        };
      });
    } catch {
      // page.evaluate can throw if the page is mid-navigation; ignore.
    }

    session.writeLine({
      type: "snapshot",
      ts: new Date().toISOString(),
      url,
      path: join("snapshots", fname),
      bytes: Buffer.byteLength(html, "utf8"),
      ...domMetrics,
    });
  } catch (e) {
    session.writeLine({
      type: "snapshot_error",
      ts: new Date().toISOString(),
      url,
      message: String(e),
    });
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
