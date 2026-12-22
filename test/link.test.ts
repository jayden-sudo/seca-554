import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { HttpError } from "../src/errors.js";
import { linkMeasurement } from "../src/measurement.js";
import { fakeSession, fakeUpstream, PATIENT, reply, tenant } from "./fake.js";

let up: ReturnType<typeof fakeUpstream> | undefined;
afterEach(() => up?.restore());
const posts = () => (up?.calls ?? []).filter((c) => c.method === "POST");

/** The body the link POST has always sent (before waist support), written out by hand. */
const todaysBody = (o: { height: unknown; waist: unknown; comment: string }) =>
  JSON.stringify({
    patientId: PATIENT.id,
    measurements: { height: o.height, waistCircumference: o.waist, weight: { value: 70.5, unit: "Kg" } },
    pal: { value: null, workActivityLevel: null, leisureActivityLevel: null },
    comment: o.comment,
  });

test("without a waist the POST body is byte for byte the old one (null waist, height fallback)", async () => {
  const t = tenant({});
  up = fakeUpstream(t.handler);
  const r = await linkMeasurement(fakeSession().s, "H-A", "o-1");
  assert.equal(r.waistApplied, undefined);
  assert.equal(posts().length, 1);
  assert.equal(posts()[0]?.raw, todaysBody({ height: PATIENT.height, waist: null, comment: "" }));
});

test("without a waist an existing waist, the measured height and a missing comment are kept as before", async () => {
  const t = tenant({ height: 168, waist: 91, comment: null });
  up = fakeUpstream(t.handler);
  await linkMeasurement(fakeSession().s, "H-A", "o-1");
  assert.equal(posts()[0]?.raw, todaysBody({ height: { value: 168, unit: "Cm" }, waist: { value: 91, unit: "Cm" }, comment: "" }));
});

test("with a waist only waistCircumference changes, and the link and waist land in one POST", async () => {
  const t = tenant({});
  up = fakeUpstream(t.handler);
  const r = await linkMeasurement(fakeSession().s, "H-A", "o-1", 82);
  assert.equal(r.waistApplied, true);
  assert.equal(posts().length, 1);
  const expected = JSON.parse(todaysBody({ height: PATIENT.height, waist: null, comment: "" }));
  expected.measurements.waistCircumference = { value: 82, unit: "Cm" };
  assert.deepEqual(posts()[0]?.body, expected);
});

test("fresh GET shows another patient although the list said unlinked: 409 and nothing written", async () => {
  const t = tenant({ patientId: "p-2" });
  up = fakeUpstream(t.handler);
  await assert.rejects(linkMeasurement(fakeSession().s, "H-A", "o-1", 82), (e) => e instanceof HttpError && e.status === 409);
  assert.equal(posts().length, 0);
});

test("already linked to this patient with the same waist: no POST, waistApplied true", async () => {
  const t = tenant({ listPatientId: "p-1", patientId: "p-1", waist: 82 });
  up = fakeUpstream(t.handler);
  const r = await linkMeasurement(fakeSession().s, "H-A", "o-1", 82);
  assert.equal(r.waistApplied, true);
  assert.equal(posts().length, 0);
});

test("already linked to this patient, no waist asked: no POST (as before)", async () => {
  const t = tenant({ listPatientId: "p-1", patientId: "p-1", waist: 75 });
  up = fakeUpstream(t.handler);
  const r = await linkMeasurement(fakeSession().s, "H-A", "o-1");
  assert.equal(r.waistApplied, undefined);
  assert.equal(posts().length, 0);
});

test("already linked to this patient with another waist: exactly one POST", async () => {
  const t = tenant({ listPatientId: "p-1", patientId: "p-1", waist: 75 });
  up = fakeUpstream(t.handler);
  const r = await linkMeasurement(fakeSession().s, "H-A", "o-1", 82);
  assert.equal(r.waistApplied, true);
  assert.equal(posts().length, 1);
});

test("combined POST refused (400): link with the old body, then the waist alone", async () => {
  const t = tenant({ onPost: (body, n, apply) => (n === 0 ? reply(400, "no") : (apply(), reply(200, { measurementsAffected: "Current" }))) });
  up = fakeUpstream(t.handler);
  const r = await linkMeasurement(fakeSession().s, "H-A", "o-1", 82);
  assert.equal(r.waistApplied, true);
  assert.equal(posts().length, 3);
  assert.equal(posts()[1]?.raw, todaysBody({ height: PATIENT.height, waist: null, comment: "" }));
  assert.deepEqual(posts()[2]?.body.measurements.waistCircumference, { value: 82, unit: "Cm" });
});

test("combined POST and the waist alone both refused: still linked, waistApplied false", async () => {
  const t = tenant({ onPost: (body, n, apply) => (n === 1 ? (apply(), reply(200, { measurementsAffected: "Current" })) : reply(422, "no")) });
  up = fakeUpstream(t.handler);
  const r = await linkMeasurement(fakeSession().s, "H-A", "o-1", 82);
  assert.equal(r.waistApplied, false);
  assert.equal(t.state.patientId, "p-1");
});

for (const status of [401, 404, 429]) {
  test(`combined POST answered ${status} does not take the waist-less fallback`, async () => {
    // A tiny Retry-After keeps api()'s 429 backoff fast; a persistent 401 is refreshed once and then given up.
    const answer = () => new Response("no", { status, headers: { "retry-after": "0.001" } });
    const t = tenant({ onPost: answer });
    up = fakeUpstream(t.handler);
    await assert.rejects(linkMeasurement(fakeSession().s, "H-A", "o-1", 82));
    assert.equal(posts().filter((c) => !c.raw?.includes('"value":82')).length, 0, "never fell back to the old body");
  });
}

test("after the write the waist reads back different: waistApplied false, no error", async () => {
  const t = tenant({ afterGet: (st) => ({ ...st, measurements: { ...st.measurements, waistCircumference: { value: 80, unit: "Cm" } } }) });
  up = fakeUpstream(t.handler);
  const r = await linkMeasurement(fakeSession().s, "H-A", "o-1", 82);
  assert.equal(r.waistApplied, false);
});

test("after the write the patient is not ours: the link failed (error)", async () => {
  const t = tenant({ afterGet: (st) => ({ ...st, patientId: "00000000-0000-0000-0000-000000000000" }) });
  up = fakeUpstream(t.handler);
  await assert.rejects(linkMeasurement(fakeSession().s, "H-A", "o-1", 82), /was not applied/);
});

test("measurementsAffected other than Current is not an error", async () => {
  const t = tenant({ onPost: (body, n, apply) => (apply(), reply(200, { measurementsAffected: "All" })) });
  up = fakeUpstream(t.handler);
  const r = await linkMeasurement(fakeSession().s, "H-A", "o-1", 82);
  assert.equal(r.waistApplied, true);
});

test("a 401 on the POST refreshes the session and replays it once", async () => {
  let first = true;
  const t = tenant({ onPost: (body, n, apply) => (first ? ((first = false), reply(401, "")) : (apply(), reply(200, { measurementsAffected: "Current" }))) });
  up = fakeUpstream(t.handler);
  const s = fakeSession();
  const r = await linkMeasurement(s.s, "H-A", "o-1", 82);
  assert.equal(r.waistApplied, true);
  assert.equal(s.refreshes(), 1);
  assert.equal(posts().length, 2);
});

test("ui mode refuses a waist", async () => {
  await assert.rejects(linkMeasurement(fakeSession("ui").s, "H-A", undefined, 82), (e) => e instanceof HttpError && e.status === 501);
});
