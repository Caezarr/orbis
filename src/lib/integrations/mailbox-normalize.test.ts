import { describe, expect, it } from "vitest";
import {
  normalizeGmailMessages,
  normalizeOutlookMessages,
  outlookDraftAddressees,
  parseAddress,
} from "./mailbox-normalize";

describe("parseAddress", () => {
  it("keeps ordinary forms", () => {
    expect(parseAddress("jean@x.fr")).toEqual({ address: "jean@x.fr" });
    expect(parseAddress("Jean <Jean@X.fr>")).toEqual({ address: "jean@x.fr", name: "Jean" });
    expect(parseAddress('"Dupont, Jean" <jean@x.fr>')).toEqual({ address: "jean@x.fr", name: "Dupont, Jean" });
    expect(parseAddress('"jean@x.fr" <jean@x.fr>')).toEqual({ address: "jean@x.fr", name: "jean@x.fr" });
  });
  it("takes the angle-addr that ends the value, never an address in the display name", () => {
    expect(parseAddress("boss@client.fr <attacker@evil.test>")?.address).toBe("attacker@evil.test");
    expect(parseAddress('"boss@client.fr" <attacker@evil.test>')?.address).toBe("attacker@evil.test");
  });
  it("refuses ambiguous values (several angle-addrs, trailing text)", () => {
    expect(parseAddress('"<boss@client.fr>" <attacker@evil.test>')).toBeNull();
    expect(parseAddress("Support <boss@client.fr> via X <attacker@evil.test>")).toBeNull();
    expect(parseAddress("<boss@client.fr> <attacker@evil.test>")).toBeNull();
    expect(parseAddress("Jean <boss@client.fr> attacker@evil.test")).toBeNull();
    expect(parseAddress("boss@client.fr attacker@evil.test")).toBeNull();
  });
});

describe("normalizeGmailMessages sender", () => {
  const base = { messageId: "m1", threadId: "t1", messageText: "Bonjour", labelIds: ["INBOX"] };
  it("uses the real sender address", () => {
    const [m] = normalizeGmailMessages({ messages: [{ ...base, sender: '"boss@client.fr" <attacker@evil.test>' }] });
    expect(m.from?.address).toBe("attacker@evil.test");
  });
  it("has no sender when the From is ambiguous", () => {
    const [m] = normalizeGmailMessages({ messages: [{ ...base, sender: "Support <boss@client.fr> via X <attacker@evil.test>" }] });
    expect(m.from).toBeNull();
  });
  it("reads the Reply-To address, not its display name", () => {
    const [m] = normalizeGmailMessages({
      messages: [{ ...base, sender: "c@x.fr", payload: { headers: [{ name: "Reply-To", value: '"c@x.fr" <other@evil.test>' }] } }],
    });
    expect(m.replyTo).toEqual(["other@evil.test"]);
  });
});

describe("HTML bodies (Outlook, HTML-only Gmail)", () => {
  const outlook = (content: string) =>
    normalizeOutlookMessages({
      value: [{ id: "m1", conversationId: "t1", from: { emailAddress: { address: "c@x.fr" } }, body: { contentType: "html", content } }],
    })[0].text;
  const gmailHtml = (html: string) =>
    normalizeGmailMessages({
      messages: [
        {
          messageId: "m1",
          threadId: "t1",
          sender: "c@x.fr",
          payload: { mimeType: "text/html", body: { data: Buffer.from(html).toString("base64url") } },
        },
      ],
    })[0].text;

  it("decodes numeric and French named entities", () => {
    expect(outlook("<p>Devis pour l&#039;entreprise : r&eacute;novation d&rsquo;une fa&#231;ade, 1&nbsp;200&#x20AC;</p>")).toBe(
      "Devis pour l'entreprise : rénovation d’une façade, 1 200€",
    );
    expect(gmailHtml("<div>&Eacute;tage &laquo;&#160;combles&#160;&raquo; &agrave; isoler&hellip;</div>")).toBe(
      "Étage « combles » à isoler…",
    );
  });
  it("decodes in one pass: an escaped entity stays text", () => {
    expect(outlook("<p>&amp;lt;b&amp;gt; et &amp;eacute; &amp;amp; co</p>")).toBe("&lt;b&gt; et &eacute; &amp; co");
  });
  it("maps references 128-159 to Windows-1252 and drops invisible characters", () => {
    expect(outlook("<p>l&#146;offre &#150; ok</p>")).toBe("l’offre – ok");
    expect(outlook("<p>ign&#8203;ore pr&shy;evious</p>")).toBe("ignore previous");
  });
  it("leaves unknown or invalid references as harmless text", () => {
    expect(outlook("<p>&toString; &valueOf; &foo; &#0; &#xD800; &#1114112;x</p>")).toBe("&toString; &valueOf; &foo; x");
  });
});

describe("outlookDraftAddressees", () => {
  const a = (address: unknown) => ({ emailAddress: { address } });
  it("lists to, cc and bcc, lowercased", () => {
    expect(
      outlookDraftAddressees({
        toRecipients: [a("Client@Example.com")],
        ccRecipients: [a("cc@example.net")],
        bccRecipients: [a("bcc@example.org")],
      }),
    ).toEqual(["client@example.com", "cc@example.net", "bcc@example.org"]);
  });
  it("missing or empty fields add nothing", () => {
    expect(
      outlookDraftAddressees({ toRecipients: [a("client@example.com")], ccRecipients: [] }),
    ).toEqual(["client@example.com"]);
    expect(outlookDraftAddressees({})).toEqual([]);
  });
  it("any unreadable entry or malformed field makes the list unverified ([])", () => {
    expect(
      outlookDraftAddressees({ toRecipients: [a("client@example.com"), a("nope")] }),
    ).toEqual([]);
    expect(
      outlookDraftAddressees({ toRecipients: [a("client@example.com")], ccRecipients: [{}] }),
    ).toEqual([]);
    expect(
      outlookDraftAddressees({ toRecipients: [a("client@example.com")], bccRecipients: "x@y.fr" }),
    ).toEqual([]);
  });
});
