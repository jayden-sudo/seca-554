import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { HttpError, UpstreamError } from "../src/errors.js";
import { linkMeasurement } from "../src/measurement.js";
import { fakeSession, fakeUpstream, PATIENT, reply, tenant } from "./fake.js";

let up: ReturnType<typeof fakeUpstream> | undefined;
afterEach(() => up?.restore());
const posts = () => (up?.calls ?? []).filter((c) => c.method === "POST");
const dataGets = () => (up?.calls ?? []).filter((c) => c.method === "GET" && c.path.includes("/additional-data/"));

/** The body the link POST has always sent (0.1.2), written out by hand. */
const oldBody = (o: { height: unknown; waist: unknown; comment: string }) =>
  JSON.stringify({
    patientId: PATIENT.id,
    measurements: { height: o.height, waistCircumference: o.waist, weight: { value: 70.5, unit: "Kg" } },
    pal: { value: null, workActivityLevel: null, leisureActivityLevel: null },
    comment: o.comment,
  });

test("the POST body is byte for byte the 0.1.2 one (null waist, height fallback)", async () => {
  const t = tenant({});
  up = fakeUpstream(t.handler);
  const r = await linkMeasurement(fakeSession().s, "H-A", "o-1");
  assert.deepEqual(r, { id: "m-1", patient: { id: PATIENT.id, externalPatientId: "H-A" } });
  assert.equal(posts().length, 1);
  assert.equal(posts()[0]?.raw, oldBody({ height: PATIENT.height, waist: null, comment: "" }));
});

for (const unit of ["Cm", "cm", "CM", "Inch"]) {
  test(`a waist entered on the device is kept unchanged, unit string "${unit}" included (with measured height, missing comment)`, async () => {
    const t = tenant({ height: 168, waist: 91.5, waistUnit: unit, comment: null });
    up = fakeUpstream(t.handler);
    await linkMeasurement(fakeSession().s, "H-A", "o-1");
    assert.equal(posts()[0]?.raw, oldBody({ height: { value: 168, unit: "Cm" }, waist: { value: 91.5, unit }, comment: "" }));
  });
}

test("list says unlinked, fresh GET shows another patient: 409 and nothing written", async () => {
  const t = tenant({ patientId: "p-2" });
  up = fakeUpstream(t.handler);
  await assert.rejects(linkMeasurement(fakeSession().s, "H-A", "o-1"), (e) => e instanceof HttpError && e.status === 409);
  assert.equal(posts().length, 0);
});

test("list says this patient, fresh GET shows another patient: 409 (0.1.2 returned 200) and nothing written", async () => {
  const t = tenant({ listPatientId: "p-1", patientId: "p-2" });
  up = fakeUpstream(t.handler);
  await assert.rejects(linkMeasurement(fakeSession().s, "H-A", "o-1"), (e) => e instanceof HttpError && e.status === 409);
  assert.equal(posts().length, 0);
});

test("list says this patient and the fresh GET fails: an upstream error (0.1.2 returned 200 without reading)", async () => {
  const t = tenant({ listPatientId: "p-1", patientId: "p-1", onGet: () => reply(500, "no") });
  up = fakeUpstream(t.handler);
  await assert.rejects(linkMeasurement(fakeSession().s, "H-A", "o-1"), (e) => e instanceof UpstreamError && e.upstreamStatus === 500);
  assert.equal(posts().length, 0);
});

test("already linked to this patient: one GET of additional-data, no POST", async () => {
  const t = tenant({ listPatientId: "p-1", patientId: "p-1", waist: 75 });
  up = fakeUpstream(t.handler);
  await linkMeasurement(fakeSession().s, "H-A", "o-1");
  assert.equal(dataGets().length, 1);
  assert.equal(posts().length, 0);
});

test("after the write the patient is not ours: the link failed (error)", async () => {
  const t = tenant({ afterGet: (st) => ({ ...st, patientId: "00000000-0000-0000-0000-000000000000" }) });
  up = fakeUpstream(t.handler);
  await assert.rejects(linkMeasurement(fakeSession().s, "H-A", "o-1"), /was not applied/);
});

test("measurementsAffected other than Current is not an error", async () => {
  const t = tenant({ onPost: (body, n, apply) => (apply(), reply(200, { measurementsAffected: "All" })) });
  up = fakeUpstream(t.handler);
  const realError = console.error;
  let logged = "";
  console.error = (...a: unknown[]) => void (logged += a.map(String).join(" "));
  try {
    await linkMeasurement(fakeSession().s, "H-A", "o-1");
  } finally {
    console.error = realError;
  }
  assert.match(logged, /measurementsAffected=All/);
});

test("a 401 on the POST refreshes the session and replays it once", async () => {
  let first = true;
  const t = tenant({ onPost: (body, n, apply) => (first ? ((first = false), reply(401, "")) : (apply(), reply(200, { measurementsAffected: "Current" }))) });
  up = fakeUpstream(t.handler);
  const s = fakeSession();
  await linkMeasurement(s.s, "H-A", "o-1");
  assert.equal(s.refreshes(), 1);
  assert.equal(posts().length, 2);
});
