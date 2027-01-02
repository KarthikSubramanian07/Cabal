/**
 * Coming back to a table: a phone that slept can hold a socket that died without saying so, so the
 * page asks it to answer as soon as it is looked at, and dials again when it does not.
 */
import { expect, test } from "@playwright/test";
import { fakeServer, fixture } from "./api.js";

test("a dead socket is replaced within seconds of returning to the table", async ({ page }) => {
  const server = await fakeServer(page);
  server.on("GET", /^\/api\/games\/Z2BSVX$/, () => ({ body: fixture("summary-Z2BSVX") }));
  const sockets: string[][] = [];
  // Every socket opens, and nothing ever answers on it.
  await page.routeWebSocket(/\/api\/games\/Z2BSVX\/ws/, (ws) => {
    const heard: string[] = [];
    sockets.push(heard);
    ws.onMessage((message) => void heard.push(String(message)));
  });
  await page.goto("/g/Z2BSVX");
  await expect.poll(() => sockets.length).toBeGreaterThan(0);
  await page.waitForTimeout(1000);
  const before = sockets.length;
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await expect.poll(() => sockets[before - 1], { timeout: 2000 }).toContain("ping");
  await expect.poll(() => sockets.length, { timeout: 8000 }).toBe(before + 1);
});
