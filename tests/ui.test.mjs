// Browser test of the Studio UI (needs the app on :3100 with STUDIO_USERS="rohit:pw,alice:pw2" and a
// seeded database):  node tests/ui.test.mjs [screenshot-dir]
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
let playwright;
try { playwright = require("playwright"); } catch { playwright = await import("playwright"); }
const { chromium } = playwright;

const BASE = process.env.STUDIO_URL ?? "http://127.0.0.1:3100";
const OUT = process.argv[2] ?? ".";
const results = [];
const check = (name, ok, detail = "") => { results.push(!!ok); console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok ? "" : `  → ${String(detail).slice(0, 300)}`}`); };

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));
page.on("console", (m) => { if (m.type() === "error" && !/favicon|401|ERR_TUNNEL_CONNECTION_FAILED/.test(m.text())) errors.push(m.text()); });


// A wide grid must scroll sideways inside its own box, with its scrollbar on screen, while the page
// itself never scrolls sideways.
async function checkWideGrid(label) {
  const m = await page.evaluate(() => {
    const boxes = [...document.querySelectorAll(".grid-wrap.fill")].filter((g) => g.offsetParent);
    const g = boxes[0];
    if (!g) return null;
    const before = g.scrollLeft;
    g.scrollLeft = 400;
    const r = g.getBoundingClientRect();
    return { wide: g.scrollWidth > g.clientWidth + 50, moved: g.scrollLeft > before, page: document.documentElement.scrollWidth - innerWidth,
      rightEdge: r.right <= innerWidth + 1, bottomVisible: r.bottom <= innerHeight + 1, sticky: g.querySelector("thead th").getBoundingClientRect().top >= r.top - 1 };
  });
  check(`${label}: wide grid scrolls sideways inside its box, scrollbar on screen, page doesn't`, m && m.wide && m.moved && m.page <= 0 && m.rightEdge && m.bottomVisible, JSON.stringify(m));
}

// Sign-in
await page.goto(`${BASE}/`);
check("signed-out visitors are sent to the sign-in page", page.url().includes("/login"));
await page.fill('input[aria-label="Name"]', "rohit");
await page.fill('input[aria-label="Password"]', "wrong");
await page.click("button:has-text('Sign in')");
await page.waitForSelector(".err");
check("a wrong password is refused", (await page.textContent(".err")).includes("Wrong"));
await page.fill('input[aria-label="Password"]', "pw");
await page.click("button:has-text('Sign in')");
await page.waitForURL(`${BASE}/`);
await page.evaluate(() => localStorage.clear());
await page.reload();
await page.waitForSelector(".welcome");
check("welcome page with example queries", (await page.locator(".welcome .card").count()) === 4);

// Explorer → dataset → sharded table
await page.waitForSelector(".tree-row:has-text('analytics_dmart-ready')");
await page.click(".tree-row:has-text('analytics_dmart-ready'):not(:has-text('ios'))");
const sharded = page.locator(".tree-row:has-text('events_')").first();
await sharded.waitFor();
check("date-sharded tables are grouped as events_ (N)", /events_\s*\(\d+\)/.test(await sharded.innerText()));
await sharded.click();
await page.waitForSelector("table.data .schema-name");
const schemaText = await page.locator("table.data").innerText();
check("Schema tab: fields with BigQuery types and modes", /event_params[\s\S]*RECORD[\s\S]*REPEATED/.test(schemaText) && /event_name[\s\S]*STRING/.test(schemaText), schemaText.slice(0, 200));
await page.click(".schema-name:has-text('event_params') .twist");
await page.waitForSelector(".schema-name:has-text('value')");
await page.click(".schema-name:has-text('value') .twist");
check("nested fields expand as a tree", await page.locator(".schema-name:has-text('string_value')").isVisible());
check("field descriptions from the GA4 schema", (await page.locator("table.data").innerText()).includes("The name of the event"));
await page.screenshot({ path: `${OUT}/studio-schema.png` });

await page.click(".subtab:has-text('Details')");
await page.waitForSelector(".kv");
const details = await page.locator(".kv").innerText();
check("Details tab: rows, bytes, date sharding", /Number of rows/.test(details) && /Total logical bytes/.test(details) && /daily tables/.test(details), details);
check("Details tab: indexes", (await page.locator("table.data").innerText()).includes("event_name_1"));

await page.click(".subtab:has-text('Preview')");
await page.waitForSelector("table.data td.rownum");
const firstRow = await page.locator("table.data tbody tr").first().innerText();
await page.click("button[aria-label='Next page']");
await page.waitForFunction((t) => document.querySelector("table.data tbody tr")?.innerText !== t, firstRow);
check("Preview tab: pages through stored rows", (await page.locator(".pager").innerText()).includes("51 – 100"));
await checkWideGrid("Preview");
await page.screenshot({ path: `${OUT}/studio-preview.png` });

const V = (sel) => page.locator(".tab-body > div:visible").locator(sel);
// Views have no Preview
await page.click(".tree-row:has-text('purchases_today')");
await V(".subtab:has-text('Details')").first().waitFor();
check("views have no Preview tab", (await V(".subtab:has-text('Preview')").count()) === 0);

// Query: validator, run, results tabs
await page.click(".tab-new");
await V(".cm-content").waitFor();
await V(".cm-content").click();
await page.keyboard.type("SELECT event_name, COUNT(*) AS events, COUNT(DISTINCT user_pseudo_id) AS users FROM `analytics_dmart-ready.events_*` GROUP BY 1 ORDER BY events DESC", { delay: 0 });
await V(".validator.ok").waitFor({ timeout: 15000 });
check("validator shows the dry-run bytes", /will process [\d.]+ (KB|MB|B)/.test(await V(".validator").textContent()), await V(".validator").textContent());
await page.keyboard.press("Control+Enter");
await V(".results table.data td.rownum").first().waitFor({ timeout: 30000 });
const grid = await V(".results table.data").innerText();
check("Ctrl+Enter runs the query and shows results", /screen_view/.test(grid) && /events/.test(grid), grid.slice(0, 200));
await page.screenshot({ path: `${OUT}/studio-query.png` });
await V(".subtab:has-text('Job information')").click();
const info = await V(".kv").innerText();
check("Job information: job ID, bytes processed and billed, destination table", /studio_/.test(info) && /Bytes billed/.test(info) && /_anon_studio_/.test(info), info);
await V(".subtab:has-text('Execution details')").click();
await V(".kind").first().waitFor();
const ex = await V(".pane table.data").first().innerText();
check("Execution details: READ and AGGREGATE stages", ex.includes("READ") && ex.includes("AGGREGATE"), ex);
await V(".subtab:has-text('Execution graph')").click();
await V(".stage").first().waitFor();
check("Execution graph", (await V(".stage").count()) >= 2);
await page.screenshot({ path: `${OUT}/studio-execution.png` });
await V(".subtab:has-text('JSON')").click();
check("JSON tab", (await V(".json-view").innerText()).trim().startsWith("["));

// Run again → cached
await V("button:has-text('▶ Run')").click();
await V("text=Results from cache").waitFor({ timeout: 20000 });
check("re-running the same query uses the results cache", true);

// Wide results (SELECT * of GA4 rows) scroll inside the results box; the validator stays visible.
await V(".cm-content").click();
await page.keyboard.press("Control+A");
await page.keyboard.type("SELECT * FROM `analytics_dmart-ready.events_*` LIMIT 200");
await V(".validator.ok").waitFor({ timeout: 15000 });
await V("button:has-text('▶ Run')").click();
await V(".results table.data th:has-text('event_params')").first().waitFor({ timeout: 30000 });
await checkWideGrid("Query results");
const vbox = await V(".validator").boundingBox();
check("validator stays on screen next to wide results", vbox && vbox.x + vbox.width <= 1440 + 1 && vbox.width > 50, JSON.stringify(vbox));
await page.screenshot({ path: `${OUT}/studio-wide-results.png` });

// Errors
await V(".cm-content").click();
await page.keyboard.press("Control+A");
await page.keyboard.type("SELECT event_name, platform, COUNT(*) FROM `analytics_dmart-ready.events_*` GROUP BY event_name");
await V(".validator.bad").waitFor({ timeout: 15000 });
check("validator reports errors before running", /neither grouped nor aggregated/.test(await V(".validator").textContent()));
await V(".cm-content").click();
await page.keyboard.press("Control+A");
await page.keyboard.type("SELEC event_name FROM `analytics_dmart-ready.events_*`");
await page.waitForFunction(() => /Syntax error/.test([...document.querySelectorAll(".validator")].find((v) => v.offsetParent)?.textContent ?? ""), null, { timeout: 15000 });
check("validator shows syntax errors while typing", true);

// Save query → appears in Explorer
await V(".cm-content").click();
await page.keyboard.press("Control+A");
await page.keyboard.type("SELECT platform, COUNT(*) AS n FROM `analytics_dmart-ready.events_*` GROUP BY platform");
await V("button:has-text('Save query')").click();
await V(".menu input.field").fill("Events by platform");
await V(".menu button:has-text('Save')").click();
await page.waitForSelector(".tree-row:has-text('Events by platform')");
check("saved query appears in the Explorer", true);
await page.evaluate(async () => {
  const { queries } = await (await fetch("/api/saved")).json();
  for (const q of queries.filter((x) => x.name === "Events by platform").slice(1)) await fetch(`/api/saved/${q.id}`, { method: "DELETE" });
});

// History
await page.click(".subtab:has-text('Personal history')");
await page.waitForSelector(".hrow");
check("personal history lists the jobs", (await page.locator(".hrow").count()) >= 2);
await page.screenshot({ path: `${OUT}/studio-history.png` });

// Download (the current tab holds the saved "Events by platform" query)
await V("button:has-text('▶ Run')").click();
await V(".results a:has-text('Save as CSV')").waitFor({ timeout: 20000 });
const [download] = await Promise.all([page.waitForEvent("download"), V(".results a:has-text('Save as CSV')").click()]);
const csv = Buffer.concat(await (await download.createReadStream()).toArray()).toString();
check("results download as CSV", csv.startsWith("platform,n"), csv.slice(0, 80));

// Hiding the Explorer gives the workspace the full width
await page.click("button[aria-label='Hide explorer']");
const full = await page.evaluate(() => document.querySelector(".workspace").getBoundingClientRect().width);
check("hiding the Explorer widens the workspace", full > 1400, full);
await page.click("button[aria-label='Toggle explorer']");

// Phone
const phone = await browser.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 });
await phone.context().addCookies(await page.context().cookies());
await phone.goto(`${BASE}/`);
await phone.waitForSelector(".tab-body");
check("fits a phone screen", (await phone.evaluate(() => document.documentElement.scrollWidth - innerWidth)) <= 0);
await phone.screenshot({ path: `${OUT}/studio-phone.png` });

check("no browser errors", !errors.length, errors.join(" | "));
await browser.close();
console.log(`\n${results.filter(Boolean).length}/${results.length} passed`);
process.exit(results.every(Boolean) ? 0 : 1);
