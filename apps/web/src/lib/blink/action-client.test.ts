import { describe, expect, it } from "vitest";
import {
  ActionGetResponse,
  type ActionParameter,
  ActionPostResponse,
  actionUrlOf,
  BlinkError,
  buttonsOf,
  fetchActionGet,
  fillHref,
  postAction,
  resolveHref,
  sameOriginUrl,
  solanaActionUri,
  validateParameter,
  validateParameters,
} from "./action-client";

const ORIGIN = "https://rugactuary.com";
const MINT = "D1Lwiy2FivhQWqSGrAzB1obxFftqvzYwid5XVSBQouYs";
const ACTION_URL = actionUrlOf(ORIGIN, MINT);
const ACCOUNT = "9wFFyRfZBsuAha4YcuxcXLKwMxJR43S7fPfQLusDBzvT";

/** The shape our worker returns for an in-scope token (worker/actions.ts blinkMetadata). */
const META = {
  type: "action",
  icon: `${ORIGIN}/og/t/${MINT}.square.png`,
  title: "Rug Actuary · D1Lw…ouYs",
  description: "P(dead at hour 72) 44%. Rug Actuary estimate, not financial advice.",
  label: "ape (capped)",
  links: {
    actions: [
      { type: "transaction", href: `${ACTION_URL}?budget=10`, label: "$10 max loss if it dies · ape $10.00 (capped)" },
      {
        type: "transaction",
        href: `${ACTION_URL}?budget={budget}&avg_loss={avg_loss}`,
        label: "ape (capped)",
        parameters: [
          { type: "number", name: "budget", label: "max loss", required: true, min: 1, max: 1000 },
          { type: "number", name: "avg_loss", label: "average loss", required: false, min: 1, max: 1000 },
        ],
      },
    ],
  },
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

describe("ActionGetResponse (client schema)", () => {
  it("parses our worker's metadata", () => {
    const m = ActionGetResponse.parse(META);
    expect(m.links?.actions).toHaveLength(2);
    expect(m.links?.actions[1]?.parameters?.[0]).toMatchObject({ name: "budget", required: true, min: 1 });
  });

  it("parses the disabled + error state with no links", () => {
    const m = ActionGetResponse.parse({
      ...META,
      links: undefined,
      disabled: true,
      error: { message: "sizing available with the first trained model." },
    });
    expect(m.disabled).toBe(true);
    expect(m.error?.message).toContain("first trained model");
    expect(buttonsOf(m, ACTION_URL)).toEqual([{ type: "transaction", href: ACTION_URL, label: "ape (capped)" }]);
  });

  it("is lenient: unknown keys are dropped, a missing linked-action type means transaction", () => {
    const m = ActionGetResponse.parse({
      ...META,
      extra: 1,
      links: { actions: [{ href: "/api/x", label: "go", future: true }] },
    });
    expect(m).not.toHaveProperty("extra");
    expect(m.links?.actions[0]).toEqual({ type: "transaction", href: "/api/x", label: "go" });
  });

  it("rejects non-spec metadata: missing title, non-http icon, unknown action type", () => {
    expect(ActionGetResponse.safeParse({ ...META, title: undefined }).success).toBe(false);
    expect(ActionGetResponse.safeParse({ ...META, icon: "javascript:alert(1)" }).success).toBe(false);
    expect(
      ActionGetResponse.safeParse({ ...META, links: { actions: [{ type: "swap", href: "/x", label: "x" }] } }).success,
    ).toBe(false);
  });
});

describe("ActionPostResponse (client schema)", () => {
  it("parses a transaction response with a message", () => {
    expect(ActionPostResponse.parse({ type: "transaction", transaction: "AQID", message: "capped at $10" })).toEqual({
      type: "transaction",
      transaction: "AQID",
      message: "capped at $10",
    });
  });

  it("accepts links.next without following it", () => {
    const r = ActionPostResponse.parse({ type: "transaction", transaction: "AQID", links: { next: { type: "post" } } });
    expect(r.links?.next).toEqual({ type: "post" });
  });

  it("rejects responses that are not a transaction", () => {
    expect(ActionPostResponse.safeParse({ type: "message", data: "x" }).success).toBe(false);
    expect(ActionPostResponse.safeParse({ type: "transaction", transaction: "" }).success).toBe(false);
    expect(ActionPostResponse.safeParse({ transaction: "AQID" }).success).toBe(false);
  });
});

describe("fillHref", () => {
  it("fills placeholders with URL-encoded values", () => {
    expect(fillHref(`${ACTION_URL}?budget={budget}&avg_loss={avg_loss}`, { budget: "25", avg_loss: "10" })).toBe(
      `${ACTION_URL}?budget=25&avg_loss=10`,
    );
    expect(fillHref("/a?q={q}", { q: "a b&c=d/é" })).toBe("/a?q=a%20b%26c%3Dd%2F%C3%A9");
  });

  it("leaves an optional placeholder empty when no value is given", () => {
    expect(fillHref("/a?budget={budget}&avg_loss={avg_loss}", { budget: "5" })).toBe("/a?budget=5&avg_loss=");
  });

  it("does not touch hrefs without placeholders", () => {
    expect(fillHref(`${ACTION_URL}?budget=10`, {})).toBe(`${ACTION_URL}?budget=10`);
  });
});

describe("resolveHref", () => {
  it("resolves absolute and relative hrefs on the allowed origin", () => {
    expect(resolveHref(`${ACTION_URL}?budget=10`, ACTION_URL, ORIGIN).toString()).toBe(`${ACTION_URL}?budget=10`);
    const path = new URL(ACTION_URL).pathname;
    expect(resolveHref(`${path}?budget=1`, ACTION_URL, ORIGIN).toString()).toBe(`${ORIGIN}${path}?budget=1`);
  });

  it("refuses another path on the same origin, and origin tricks", () => {
    const bad = [
      "/api/actions/size/x?budget=1",
      `${ACTION_URL}/..?budget=1`,
      `${ACTION_URL}/%2e%2e?budget=1`,
      "/api/buy/build",
      "/\\evil.example/x",
      `${ORIGIN}@evil.example${new URL(ACTION_URL).pathname}`,
      `${ORIGIN}.evil.example${new URL(ACTION_URL).pathname}`,
      "data:text/plain,hi",
      "javascript:alert(1)",
    ];
    for (const href of bad) expect(() => resolveHref(href, ACTION_URL, ORIGIN), href).toThrow(BlinkError);
  });

  it("refuses another origin", () => {
    expect(() => resolveHref("https://evil.example/api", ACTION_URL, ORIGIN)).toThrow(BlinkError);
    expect(() => resolveHref("https://www.rugactuary.com/api", ACTION_URL, ORIGIN)).toThrow(/only follows actions/);
  });

  it("sameOriginUrl", () => {
    expect(sameOriginUrl(META.icon, ORIGIN)).toBe(true);
    expect(sameOriginUrl("https://cdn.example/i.png", ORIGIN)).toBe(false);
    expect(sameOriginUrl("not a url", ORIGIN)).toBe(false);
  });
});

describe("validateParameter", () => {
  const budget: ActionParameter = {
    type: "number",
    name: "budget",
    label: "max loss",
    required: true,
    min: 1,
    max: 1000,
  };
  const avg: ActionParameter = { type: "number", name: "avg_loss", required: false, min: 1, max: 1000 };

  it("checks required, number and bounds", () => {
    expect(validateParameter(budget, "")).toBe("max loss: required.");
    expect(validateParameter(budget, "abc")).toBe("max loss: enter a number.");
    expect(validateParameter(budget, "0.5")).toBe("max loss: at least 1.");
    expect(validateParameter(budget, "1001")).toBe("max loss: at most 1000.");
    expect(validateParameter(budget, " 25 ")).toBeNull();
    expect(validateParameter(avg, "")).toBeNull();
  });

  it("checks a pattern as a full match and select options", () => {
    const code = { name: "code", pattern: "[a-z]{3}", patternDescription: "three letters." };
    expect(validateParameter(code, "abc")).toBeNull();
    expect(validateParameter(code, "abcd")).toBe("code: three letters.");
    expect(validateParameter({ name: "bad", pattern: "(" }, "x")).toBeNull();
    const pick: ActionParameter = { type: "select", name: "pick", options: [{ label: "A", value: "a" }] };
    expect(validateParameter(pick, "a")).toBeNull();
    expect(validateParameter(pick, "b")).toBe("pick: pick one of the options.");
  });

  it("validateParameters collects errors by name", () => {
    expect(validateParameters([budget, avg], { budget: "", avg_loss: "5000" })).toEqual({
      budget: "max loss: required.",
      avg_loss: "avg_loss: at most 1000.",
    });
    expect(validateParameters([budget, avg], { budget: "10" })).toEqual({});
  });
});

describe("solanaActionUri", () => {
  it("keeps a plain URL and encodes one with a query string", () => {
    expect(solanaActionUri(ACTION_URL)).toBe(`solana-action:${ACTION_URL}`);
    expect(solanaActionUri(`${ACTION_URL}?budget=10`)).toBe(
      `solana-action:${encodeURIComponent(`${ACTION_URL}?budget=10`)}`,
    );
  });
});

describe("fetchActionGet / postAction", () => {
  it("GET parses metadata and sends the Actions accept headers", async () => {
    let seen: Headers | null = null;
    const m = await fetchActionGet(ACTION_URL, async (_url, init) => {
      seen = new Headers(init?.headers);
      return jsonResponse(META);
    });
    expect(m.title).toBe(META.title);
    expect((seen as Headers | null)?.get("x-accept-action-version")).toBe("2.4");
  });

  it("GET surfaces an ActionError message with the status", async () => {
    const err = await fetchActionGet(ACTION_URL, async () => jsonResponse({ message: "not a mint." }, 400)).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(BlinkError);
    expect((err as BlinkError).message).toBe("not a mint.");
    expect((err as BlinkError).status).toBe(400);
  });

  it("GET rejects a body that is not an Action", async () => {
    await expect(fetchActionGet(ACTION_URL, async () => jsonResponse({ hello: 1 }))).rejects.toThrow(/Actions spec/);
  });

  it("POST sends { account } as JSON and parses the transaction", async () => {
    let body: unknown = null;
    const r = await postAction(new URL(`${ACTION_URL}?budget=10`), ACCOUNT, async (_url, init) => {
      expect(init?.method).toBe("POST");
      body = JSON.parse(String(init?.body));
      return jsonResponse({ type: "transaction", transaction: "AQID", message: "ok" });
    });
    expect(body).toEqual({ account: ACCOUNT });
    expect(r.transaction).toBe("AQID");
  });

  it("POST turns the fixtures refusal (422 ActionError) into a readable error", async () => {
    await expect(
      postAction(new URL(ACTION_URL), ACCOUNT, async () =>
        jsonResponse({ message: "fixtures: no transaction is built in the offline demo." }, 422),
      ),
    ).rejects.toThrow(/^fixtures: no transaction/);
    await expect(
      postAction(new URL(ACTION_URL), ACCOUNT, async () => new Response("oops", { status: 502 })),
    ).rejects.toThrow("the action failed (502).");
  });
});
