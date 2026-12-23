/* Test doubles: a fake secacloud behind a replaced global fetch, and a Session without a browser. */
import type { Session } from "../src/session.js";

export const HOST = "seca.test";
export const ZERO = "00000000-0000-0000-0000-000000000000";

export interface Call {
  method: string;
  path: string;
  raw?: string;
  body?: any;
}

export const reply = (status: number, body: unknown) =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status,
    headers: { "content-type": typeof body === "string" ? "text/plain" : "application/json" },
  });

/** Route api.seca.test to `handler`; every other URL (e.g. a local test server) goes to the real fetch. */
export function fakeUpstream(handler: (c: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.host !== `api.${HOST}`) return real(input, init);
    const raw = typeof init?.body === "string" ? init.body : undefined;
    const c: Call = { method: init?.method ?? "GET", path: url.pathname + url.search, ...(raw ? { raw, body: JSON.parse(raw) } : {}) };
    calls.push(c);
    return handler(c);
  }) as typeof fetch;
  return { calls, restore: () => void (globalThis.fetch = real) };
}

export function fakeSession(mode: "api" | "ui" = "api") {
  let refreshes = 0;
  const s = {
    cfg: { mode, host: HOST, tenant: "T", user: "u", password: "p", pdfDir: "/nonexistent", csvDir: "/nonexistent" },
    apiHeaders: async () => ({}),
    refresh: async () => void refreshes++,
  } as unknown as Session;
  return { s, refreshes: () => refreshes };
}

/** A tenant with one patient (p-1, IDP H-A) and one measurement (id m-1, public id o-1). */
export const PATIENT = { id: "p-1", externalPatientId: "H-A", height: { value: 172, unit: "Cm" } };

export function tenant(o: {
  listPatientId?: string;
  patientId?: string | null;
  height?: number | null;
  waist?: number | null;
  /** Unit string of the stored waist, as the device wrote it (default "Cm"). */
  waistUnit?: string;
  /** Answer to a GET of additional-data instead of the state (e.g. an upstream error). */
  onGet?: () => Response;
  comment?: string | null;
  /** Answer to the n-th POST (0-based); default: apply it and say Current. */
  onPost?: (body: any, n: number, apply: () => void) => Response;
  /** Answer to every GET of additional-data after the first POST; default: current state. */
  afterGet?: (state: any) => any;
}) {
  const state: any = {
    measurementId: "m-1",
    measurements: {
      height: { value: o.height ?? null, unit: "Cm" },
      waistCircumference: { value: o.waist ?? null, unit: o.waistUnit ?? "Cm" },
      weight: { value: 70.5, unit: "Kg" },
    },
    patientId: o.patientId === undefined ? ZERO : o.patientId,
    pal: { value: null, workActivityLevel: null, leisureActivityLevel: null },
    comment: o.comment === undefined ? "" : o.comment,
    status: "Created",
  };
  let posts = 0;
  const handler = (c: Call): Response => {
    if (c.path.startsWith("/api/back-office/v1/patient/search")) return reply(200, { patients: [PATIENT] });
    if (c.path.startsWith("/api/analytics/v1/measurement?"))
      return reply(200, {
        measurementDetailsList: [
          { id: "m-1", originalMeasurementId: "o-1", measurementDate: "2026-12-22T01:00:00Z", patient: { id: o.listPatientId ?? ZERO, externalPatientId: null } },
        ],
        hasMoreData: false,
        nextItemId: null,
      });
    if (c.path === "/api/analytics/v1/measurement/additional-data/m-1") {
      if (c.method === "GET" && o.onGet) return o.onGet();
      if (c.method === "GET") return reply(200, posts && o.afterGet ? o.afterGet(structuredClone(state)) : state);
      const apply = () => {
        state.patientId = c.body.patientId;
        state.measurements = { ...c.body.measurements, waistCircumference: c.body.measurements.waistCircumference ?? { value: null, unit: "Cm" } };
        state.status = "Calculated";
      };
      const n = posts++;
      if (o.onPost) return o.onPost(c.body, n, apply);
      apply();
      return reply(200, { measurementsAffected: "Current" });
    }
    return reply(500, "unexpected request in test");
  };
  return { state, handler };
}
