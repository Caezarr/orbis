import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CALENDAR_POLICY, CALENDAR_TOOLS } from "@/lib/integrations/calendar";
import { ORBI_LABELS } from "@/lib/integrations/mailbox-labels";

/*
 * The legal pages are plain JSX: these checks pin what they disclose to what
 * the code can do, so an option added to the product cannot stay silent there.
 */
const page = (name: string) =>
  readFileSync(new URL(`./${name}/page.tsx`, import.meta.url), "utf8").replace(/\s+/g, " ");
const cgu = page("cgu");
const privacy = page("confidentialite");
const subprocessors = page("sous-traitants");

describe("legal pages disclose the opt-in calendar read", () => {
  it("names both minimal calendar scopes in the terms", () => {
    expect(Object.keys(CALENDAR_TOOLS).sort()).toEqual(["googlecalendar", "outlookcalendar"]);
    expect(cgu).toContain("<code>calendar.freebusy</code>");
    expect(cgu).toContain("<code>Calendars.ReadBasic</code>");
  });

  it("says no event is ever created, matching the calendar policy", () => {
    expect(CALENDAR_POLICY.createEvents).toBe(false);
    expect(CALENDAR_POLICY.externalWrites).toEqual([]);
    expect(cgu).toContain("Aucun événement n’est créé, modifié ou supprimé");
    expect(privacy).toContain("Aucun événement n’est créé, modifié ou supprimé dans votre agenda");
  });

  it("describes the calendar data in the privacy policy and the Composio row", () => {
    expect(privacy).toContain("Agenda (option désactivée par défaut)");
    expect(privacy).toContain("Plages occupées de l’agenda (option)");
    expect(privacy).toContain("révoque les connexions de messagerie et d’agenda");
    expect(subprocessors).toContain("plages occupées de Google Agenda ou du calendrier Outlook");
  });
});

describe("legal pages disclose the opt-in Orbi labels", () => {
  it("lists every label name Orbis can write, in the terms and the privacy policy", () => {
    for (const name of Object.values(ORBI_LABELS)) {
      expect(cgu).toContain(`« ${name} »`);
      expect(privacy).toContain(`« ${name} »`);
    }
  });

  it("no longer says drafts are the only change made in the mailbox", () => {
    expect(cgu).toContain("les brouillons et, si vous avez activé l’option, les libellés Orbi");
    expect(cgu).toContain("<code>gmail.modify</code>");
    expect(subprocessors).toContain("libellés Orbi si l’option est activée");
  });
});

describe("privacy policy states what the 30-day inbox purge really erases", () => {
  const migration = readFileSync(
    new URL("../../../migrations/017-retention-citations-slots.sql", import.meta.url),
    "utf8",
  );

  it("purges previews, questions, citations and slots, not ids, hashes or classification", () => {
    const update = /UPDATE public\.inbox_messages SET ([^;]+?) WHERE/.exec(migration)?.[1] ?? "";
    for (const column of ["subject_preview", "draft_preview", "questions", "citations", "proposed_slots"])
      expect(update).toContain(column);
    for (const column of ["message_id", "thread_id", "content_hash", "classification"])
      expect(update).not.toContain(column);
  });

  it("no longer says every stored element of a processed e-mail is erased after 30 days", () => {
    expect(privacy).not.toContain("Ces éléments sont effacés après 30 jours");
    expect(privacy).toContain(
      "Les aperçus, les questions, les extraits cités et les créneaux sont effacés après 30 jours",
    );
    expect(privacy).toContain("Les identifiants techniques, les empreintes et le classement sont gardés pendant la durée de vie de l’espace");
    expect(privacy).toContain("Identifiants, empreintes et classement des e-mails traités");
  });
});
