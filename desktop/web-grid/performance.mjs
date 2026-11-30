// Run from desktop/web-grid with locked dependencies and Microsoft Edge installed.
import { build } from "vite";
import { chromium } from "playwright-core";
import { fileURLToPath } from "node:url";

const input = fileURLToPath(new URL("./performance-fixture.mjs", import.meta.url));
const bundle = await build({ logLevel: "error", build: {
  write: false, sourcemap: false, rollupOptions: { input },
} });
const assets = new Map(bundle.output.map(item => [item.fileName, item]));
const html = "<!doctype html><meta charset=utf-8>" + bundle.output.filter(x => x.fileName.endsWith(".css"))
  .map(x => '<link rel="stylesheet" href="/' + x.fileName + '">').join("") +
  '<script type="module" src="/' + bundle.output.find(x => x.isEntry).fileName + '"></script>';
const browser = await chromium.launch({ channel: "msedge" });
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.route("http://benchmark.local/**", route => {
    const path = new URL(route.request().url()).pathname.slice(1);
    const asset = assets.get(path);
    if (!path) return route.fulfill({ contentType: "text/html", body: html });
    if (!asset) return route.abort();
    return route.fulfill(asset.type === "chunk"
      ? { contentType: "text/javascript", body: asset.code }
      : { contentType: "text/css", body: asset.source });
  });
  page.on("pageerror", error => console.error(error));
  await page.goto("http://benchmark.local/");
  await page.waitForFunction(() => typeof window.sample === "function");
  await page.evaluate(() => window.sample());
  const samples = [];
  for (let i = 0; i < 15; i++) samples.push(await page.evaluate(() => window.sample()));
  const summary = {};
  for (const [group, metrics] of Object.entries(samples[0])) {
    summary[group] = {};
    for (const metric of Object.keys(metrics)) {
      const times = samples.map(row => row[group][metric]).sort((a, b) => a - b);
      summary[group][metric] = { median: times[Math.floor(times.length / 2)], p90: times[Math.ceil(times.length * 0.9) - 1] };
    }
  }
  console.log(JSON.stringify({ browser: browser.version(), unit: "ms", samples: samples.length, summary }, null, 2));
} finally {
  await browser.close();
}
