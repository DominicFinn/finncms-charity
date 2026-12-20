import { DEFAULT_ORG_SETTINGS, normalisePhone } from "@ccm/shared";
import { describe, expect, it } from "vitest";
import { callTwiml, twilioProvider, twilioSignature } from "../src/alerts/twilio.js";
import { alertProvider } from "../src/alerts/index.js";

const config = { accountSid: "AC_test", authToken: "test-token", from: "+441150000000" };
const url = "https://charity.example.org/api/visit-alerts/provider?t=abc";

describe("phone numbers", () => {
  it("puts UK and international numbers in one format", () => {
    expect(normalisePhone("07700 900000")).toBe("+447700900000");
    expect(normalisePhone("+44 (0)7700 900-000")).toBe("+447700900000");
    expect(normalisePhone("00353 85 000 0000")).toBe("+353850000000");
    for (const bad of ["", undefined, "900000", "not a number", "0770"]) expect(normalisePhone(bad)).toBeUndefined();
  });
});

describe("twilio", () => {
  function signed(params: Record<string, string>) {
    return { url, params, headers: { "x-twilio-signature": twilioSignature(config.authToken, url, params) } };
  }
  const provider = twilioProvider(() => config);

  it("matches the signature example in Twilio's documentation", () => {
    const params = { CallSid: "CA1234567890ABCDE", Caller: "+14158675310", Digits: "1234", From: "+14158675310", To: "+18005551212" };
    expect(twilioSignature("12345", "https://example.com/myapp.php?foo=1&bar=2", params)).toBe("L/OH5YylLD5NRKLltdqwSvS0BnU=");
  });

  it("refuses callbacks that aren't signed with the account's token", () => {
    const good = signed({ Digits: "1" });
    expect(provider.parseCallback(good)?.event).toBe("confirmed");
    expect(provider.parseCallback({ ...good, headers: {} })).toBeNull();
    expect(provider.parseCallback({ ...good, params: { Digits: "1", extra: "x" } })).toBeNull();
    expect(provider.parseCallback({ ...good, url: `${url}d` })).toBeNull();
    const unset = twilioProvider(() => ({ ...config, authToken: "" }));
    expect(unset.parseCallback({ url, params: {}, headers: { "x-twilio-signature": twilioSignature("", url, {}) } })).toBeNull();
  });

  it("only counts pressing 1 as a confirmation", () => {
    const event = (p: Record<string, string>) => provider.parseCallback(signed(p))?.event;
    expect(event({ Digits: "2", CallStatus: "in-progress" })).toBe("ignored");
    expect(event({ CallStatus: "completed" })).toBe("ignored");
    expect(event({ CallStatus: "no-answer" })).toBe("unanswered");
    expect(event({ MessageStatus: "undelivered" })).toBe("failed");
    expect(event({ MessageStatus: "delivered" })).toBe("delivered");
  });

  it("escapes names in the spoken message", () => {
    expect(callTwiml(`A <b> & "C"`, url)).toContain("A &#60;b&#62; &#38; &#34;C&#34;");
  });

  it("sends with the account's details and keeps phone numbers out of errors", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const ok = twilioProvider(() => config, (async (u: string, init: RequestInit) => {
      calls.push({ url: u, init });
      return new Response(JSON.stringify({ sid: "SM1" }), { status: 201 });
    }) as typeof fetch);
    expect(await ok.sendSms({ to: "+447700900000", body: "Hi", statusUrl: url })).toEqual({ ref: "SM1" });
    expect(calls[0].url).toBe("https://api.twilio.com/2010-04-01/Accounts/AC_test/Messages.json");
    expect(Object.fromEntries(calls[0].init.body as URLSearchParams)).toEqual({ To: "+447700900000", From: config.from, Body: "Hi", StatusCallback: url });

    const bad = twilioProvider(() => config, (async () => new Response(JSON.stringify({ code: 21211, message: "+447700900000 is invalid" }), { status: 400 })) as typeof fetch);
    const err = await bad.sendSms({ to: "+447700900000", body: "Hi", statusUrl: url }).catch((e: Error) => e.message);
    expect(err).toContain("21211");
    expect(err).not.toContain("7700900000");
  });
});

describe("choosing a provider", () => {
  it("won't use the log provider on a live system", () => {
    const before = { ...process.env };
    try {
      delete process.env.FUNCTIONS_EMULATOR;
      process.env.ALERT_PROVIDER = "log";
      expect(alertProvider().missingConfig()[0]).toContain("only works in local development");
      process.env.ALERT_PROVIDER = "";
      expect(alertProvider().missingConfig()).toEqual(["ALERT_PROVIDER isn't set."]);
    } finally {
      process.env = before;
    }
  });

  it("leaves visit check-ins off by default", () => {
    expect(DEFAULT_ORG_SETTINGS.visitCheckInEnabled).toBe(false);
  });
});
