import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { after, afterEach, before, test } from "node:test";
import { createApiServer } from "../src/server.js";
import { type Call, fakeSession, fakeUpstream, reply, tenant, ZERO } from "./fake.js";

const MARKER = "UPSTREAM-BODY-MARKER-91.7kg";
let up: ReturnType<typeof fakeUpstream> | undefined;
let route: (c: Call) => Response = () => reply(500, MARKER);
const session = fakeSession();
const server = createApiServer(session.s);
let base = "";
let logged = "";
const realError = console.error;

before(async () => {
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  up = fakeUpstream((c) => route(c));
  console.error = (...a: unknown[]) => void (logged += `${a.map(String).join(" ")}\n`);
});
after(() => {
  up?.restore();
  console.error = realError;
  server.close();
});
afterEach(() => {
  up && (up.calls.length = 0);
  logged = "";
});

const link = (body: unknown) =>
  fetch(`${base}/measurements/o-1/link`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

for (const [label, value] of [
  ["null", null],
  ["82.5", 82.5],
  ["29", 29],
  ["201", 201],
  ['"82"', "82"],
] as const) {
  test(`link: waistCircumference ${label} → 400 and the message does not repeat it`, async () => {
    route = tenant({}).handler;
    const r = await link({ externalPatientId: "H-A", waistCircumference: value });
    assert.equal(r.status, 400);
    const text = await r.text();
    assert.match(text, /integer from 30 to 200/);
    assert.ok(!text.includes(String(value)), text);
    assert.equal(up?.calls.length, 0, "nothing sent upstream");
  });
}

for (const w of [30, 200]) {
  test(`link: waistCircumference ${w} is accepted → waistApplied true`, async () => {
    route = tenant({}).handler;
    const r = await link({ externalPatientId: "H-A", waistCircumference: w });
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), { measurementId: "o-1", externalPatientId: "H-A", waistApplied: true });
  });
}

test("link without waistCircumference: reply has no waistApplied (as before)", async () => {
  route = tenant({}).handler;
  const r = await link({ externalPatientId: "H-A" });
  assert.deepEqual(await r.json(), { measurementId: "o-1", externalPatientId: "H-A" });
});

test("link: an upstream error body is never echoed in the 502 or the log", async () => {
  const t = tenant({ onPost: () => reply(500, MARKER) });
  route = t.handler;
  const r = await link({ externalPatientId: "H-A", waistCircumference: 82 });
  assert.equal(r.status, 502);
  const text = await r.text();
  assert.ok(!text.includes(MARKER), text);
  assert.ok(!logged.includes(MARKER), logged);
  assert.match(text, /-> 500/);
});

/* GET /measurements/{id}/results */
const bia = (tag: string) => ({ vat: { value: 1, unit: "L", normValues: [{ normType: "Normal", label: "Normal", start: { value: 0, unit: "L" }, end: { value: 2.3, unit: "L" } }] }, tag });
const results = (o: { linked?: boolean; entries?: { originalMeasurementId: string; biaCalculations: unknown }[]; surround?: () => Response }) => {
  const list = reply(200, {
    measurementDetailsList: [{ id: "m-1", originalMeasurementId: "o-1", measurementDate: "2026-12-22T01:00:00Z", patient: { id: o.linked === false ? ZERO : "p-1", externalPatientId: "H-A" } }],
    hasMoreData: false,
  });
  return (c: Call): Response => {
    if (c.path.startsWith("/api/analytics/v1/measurement?")) return list.clone();
    if (c.path === "/api/analytics/v1/measurement/patient/p-1/surrounding/o-1?take=25")
      return o.surround ? o.surround() : reply(200, { pageInfo: { take: 25, offset: 0, totalCount: 3 }, measurements: o.entries ?? [] });
    return reply(500, MARKER);
  };
};

test("results: picks the one entry whose originalMeasurementId matches, out of several", async () => {
  route = results({ entries: [{ originalMeasurementId: "o-0", biaCalculations: bia("before") }, { originalMeasurementId: "o-1", biaCalculations: bia("this") }, { originalMeasurementId: "o-2", biaCalculations: bia("after") }] });
  const r = await fetch(`${base}/measurements/o-1/results`);
  assert.equal(r.status, 200);
  const j = (await r.json()) as { measurementId: string; biaCalculations: { tag: string } };
  assert.equal(j.measurementId, "o-1");
  assert.equal(j.biaCalculations.tag, "this");
});

test("results: no matching entry → 404, never the first or middle one", async () => {
  route = results({ entries: [{ originalMeasurementId: "o-0", biaCalculations: bia("before") }, { originalMeasurementId: "o-2", biaCalculations: bia("after") }] });
  const r = await fetch(`${base}/measurements/o-1/results`);
  assert.equal(r.status, 404);
});

test("results: two matching entries → 404", async () => {
  route = results({ entries: [{ originalMeasurementId: "o-1", biaCalculations: bia("a") }, { originalMeasurementId: "o-1", biaCalculations: bia("b") }] });
  assert.equal((await fetch(`${base}/measurements/o-1/results`)).status, 404);
});

test("results: unlinked measurement → 409, surrounding not called", async () => {
  route = results({ linked: false });
  assert.equal((await fetch(`${base}/measurements/o-1/results`)).status, 409);
  assert.ok(!up?.calls.some((c) => c.path.includes("surrounding")));
});

test("results: an upstream error body is not echoed (502)", async () => {
  route = results({ surround: () => reply(500, MARKER) });
  const r = await fetch(`${base}/measurements/o-1/results`);
  assert.equal(r.status, 502);
  const text = await r.text();
  assert.ok(!text.includes(MARKER) && !logged.includes(MARKER));
});

test("results: a 401 refreshes the session and replays once", async () => {
  let first = true;
  const before = session.refreshes();
  route = results({ surround: () => (first ? ((first = false), reply(401, "")) : reply(200, { measurements: [{ originalMeasurementId: "o-1", biaCalculations: bia("this") }] })) });
  const r = await fetch(`${base}/measurements/o-1/results`);
  assert.equal(r.status, 200);
  assert.equal(session.refreshes() - before, 1);
});
