import { describe, expect, it } from "vitest";
import {
  computeFreeSlots,
  DEFAULT_HOURS,
  detectMeetingRequest,
  localDay,
  parseWorkingHours,
  slotLabel,
  validateMeetingDraft,
  workingHours,
  zonedInstant,
  type MeetingPlan,
} from "./slots";
import { guardDraft } from "@/lib/runtime/inbox-replies";

const TZ = "Europe/Paris" as const;
// Friday 2 October 2026, 15:00 Paris (13:00 UTC, CEST = UTC+2).
const NOW = new Date("2026-10-02T13:00:00Z");
const base = {
  now: NOW,
  timezone: TZ,
  hours: DEFAULT_HOURS,
  busy: [],
  durationMinutes: 60,
  bufferMinutes: 30,
  minLeadMinutes: 18 * 60,
  horizonDays: 10,
  count: 3,
};
const local = (iso: string) => {
  const d = localDay(Date.parse(iso), TZ);
  return { weekday: d.weekday, minutes: d.hour * 60 + d.minute, day: d.day };
};

describe("timezone arithmetic", () => {
  it("maps Paris wall time to UTC across the October DST change", () => {
    expect(new Date(zonedInstant(2026, 10, 7, 600, TZ)).toISOString()).toBe("2026-10-07T08:00:00.000Z");
    // 25 October 2026: clocks go back, CET = UTC+1.
    expect(new Date(zonedInstant(2026, 10, 26, 600, TZ)).toISOString()).toBe("2026-10-26T09:00:00.000Z");
    expect(new Date(zonedInstant(2026, 10, 7, 600, "Europe/Brussels")).toISOString()).toBe("2026-10-07T08:00:00.000Z");
  });
  it("labels slots in French, local time", () => {
    const s = zonedInstant(2026, 10, 7, 600, TZ);
    expect(slotLabel(s, s + 3_600_000, TZ)).toBe("mercredi 7 octobre de 10h à 11h");
    const t = zonedInstant(2026, 10, 1, 870, TZ);
    expect(slotLabel(t, t + 1_800_000, TZ)).toBe("jeudi 1er octobre de 14h30 à 15h");
  });
});

describe("working hours from the company sheet", () => {
  // One digit per day, Sunday first: 1 = the day has hours.
  const open = (...statements: string[]) => parseWorkingHours(statements)!.map((d) => (d.length ? 1 : 0)).join("");
  it("parses common French statements", () => {
    const w = parseWorkingHours(["Du lundi au vendredi de 8h à 12h et de 13h30 à 17h"])!;
    expect(w[1]).toEqual([[480, 720], [810, 1020]]);
    expect(w[5]).toEqual([[480, 720], [810, 1020]]);
    expect(w[6]).toEqual([]);
    expect(w[0]).toEqual([]);
    const v = parseWorkingHours(["Lun-sam 08:00-18:00"])!;
    expect(v[6]).toEqual([[480, 1080]]);
  });
  it("clamps to 07:00–20:00 and never opens Sunday", () => {
    const w = parseWorkingHours(["Ouvert du lundi au dimanche de 3h à 23h"])!;
    expect(w[0]).toEqual([]);
    expect(w[2]).toEqual([[420, 1200]]);
  });
  it("never opens a day the sheet says is closed or by appointment", () => {
    const weekdays = [[480, 1080]];
    for (const statement of [
      "Du lundi au vendredi de 8h à 18h, fermé le samedi",
      "Du lundi au vendredi 8h-18h, samedi sur rendez-vous",
      "Du lundi au vendredi 8h-18h samedi uniquement sur rendez-vous",
    ]) {
      const w = parseWorkingHours([statement])!;
      expect(w[5]).toEqual(weekdays);
      expect(w[6]).toEqual([]);
    }
    const sauf = parseWorkingHours(["Du lundi au samedi de 9h à 18h sauf le mercredi"])!;
    expect(sauf[3]).toEqual([]);
    expect(sauf[6]).toEqual([[540, 1080]]);
    // A closure stated in its own sentence closes the day everywhere.
    const closed = parseWorkingHours(["Du lundi au samedi 8h-18h. Fermé le mercredi."])!;
    expect(closed[3]).toEqual([]);
    expect(parseWorkingHours(["Fermés les samedis et dimanches", "Lun-sam 8h-18h"])![6]).toEqual([]);
    // Hours of a closure are not opening hours.
    expect(parseWorkingHours(["Fermé le lundi de 12h à 14h"])).toBeNull();
  });
  it("reads a closure whatever the word order", () => {
    const noWednesday = "0110110";
    for (const statement of [
      "Lun-ven 8h-18h, mercredi fermé",
      "Lun-ven 8h-18h, mercredi : fermé",
      "Lun-ven 8h-18h (mercredi fermé)",
      "Lun-ven 8h-18h. Mercredi : fermé",
      "Lun-ven 8h-18h. Le mercredi est fermé.",
      "Lun-ven 8h-18h. Pas d'intervention le mercredi",
      "Lun-ven 8h-18h, jamais le mercredi",
    ])
      expect([statement, open(statement)]).toEqual([statement, noWednesday]);
    expect(open("Du lundi au samedi 8h-18h, mercredi fermé et samedi 9h-12h")).toBe("0110111");
    expect(open("Lun-sam 8h-18h", "Fermé du samedi au lundi")).toBe("0011110");
  });
  it("keeps a list of closed days closed after a comma", () => {
    expect(open("Lun-sam 8h-18h", "Fermé le lundi, le mardi et le dimanche")).toBe("0001111");
    expect(open("Du lundi au samedi 8h-18h sauf mercredi, samedi et dimanche")).toBe("0110110");
    // Hours follow: those days are open.
    expect(open("Fermé le lundi, mardi et jeudi de 9h à 12h")).toBe("0010100");
    expect(open("Fermé le dimanche, du lundi au samedi, 8h-18h")).toBe("0111111");
  });
  it("does not close days a closure does not name", () => {
    // « marchés » is not « mar » (Tuesday).
    expect(open("Lun-ven 8h-18h, hors marchés publics")).toBe("0111110");
    expect(open("Lun-ven 8h-18h, vendredi fermé à 17h")).toBe("0111110");
    expect(open("Du lundi au samedi fermé le dimanche, 8h-18h")).toBe("0111111");
    expect(open("Lun-sam 8h-18h, pas de fermeture le mercredi")).toBe("0111111");
    expect(open("Du lundi au vendredi 8h-18h, fermé en août")).toBe("0111110");
  });
  // Opening hours of a day, « 8-12 14-18 ».
  const hours = (day: number, ...statements: string[]) =>
    parseWorkingHours(statements)![day].map((range) => range.map((m) => m / 60).join("-")).join(" ");
  it.each([
    "Lun-ven 8h-18h, fermé le mercredi après-midi",
    "Lun-ven 8h-18h, mercredi après-midi fermé",
    "Lun-ven 8h-18h, mercredi après-midi : fermé",
    "Lun-ven 8h-18h sauf le mercredi après-midi",
    "Lun-ven 8h-18h. Pas de rendez-vous le mercredi après-midi.",
    "Lun-ven 8h-18h, mercredi fermé l’après-midi",
    "Lun-ven 8h-18h, mercredi fermé à partir de 12h",
    "Lun-ven 8h-18h, mercredi après-midi sur rendez-vous",
    "Fermé le mercredi après-midi. Lun-ven 8h-18h",
  ])("a closed afternoon keeps the morning: %s", (statement) => {
    expect(hours(3, statement)).toBe("8-12");
    expect(hours(2, statement)).toBe("8-18");
  });
  it.each([
    "Lun-ven 8h-18h, fermé de 12h à 14h",
    "Lun-ven 8h-18h (fermé 12h-14h)",
    "Lun-ven 8h-18h, fermé entre 12h et 14h",
    "Lun-ven 8h-18h, fermé entre midi et deux",
    "Lun-ven 8h-18h, fermé le midi",
    "Lun-ven 8h-18h avec pause déjeuner de 12h à 14h",
    "Lun-ven 8h-18h sauf de 12h à 14h",
    "Lun-ven 8h-18h. Fermé de 12h à 14h.",
    "Du lundi au vendredi fermé le midi, 8h-18h",
  ])("never offers the lunch closure: %s", (statement) => {
    for (const day of [1, 2, 3, 4, 5]) expect(hours(day, statement)).toBe("8-12 14-18");
    expect(hours(6, statement)).toBe("");
  });
  it("closes the named hours of the named day only", () => {
    const lunch = "Lun-ven 8h-18h. Fermé le lundi de 12h à 14h.";
    expect([hours(1, lunch), hours(2, lunch)]).toEqual(["8-12 14-18", "8-18"]);
    const friday = "Lun-ven 8h-18h, vendredi fermé à 17h";
    expect([hours(5, friday), hours(4, friday)]).toEqual(["8-17", "8-18"]);
    const late = "Lun-ven 8h-18h. Pas de rendez-vous avant 9h le lundi";
    expect([hours(1, late), hours(2, late)]).toEqual(["9-18", "8-18"]);
  });
  it("tells closed days from closed half days in one list", () => {
    const list = "Lun-sam 8h-18h, fermé le mercredi après-midi et le samedi";
    expect([hours(3, list), hours(6, list)]).toEqual(["8-12", ""]);
    const reversed = "Lun-sam 8h-18h, fermé le samedi et le mercredi après-midi";
    expect([hours(3, reversed), hours(6, reversed)]).toEqual(["8-12", ""]);
    const both = "Lun-sam 8h-18h, fermé les mercredis et samedis après-midi";
    expect([hours(3, both), hours(6, both)]).toEqual(["8-12", "8-12"]);
    const comma = "Lun-sam 8h-18h, fermé le mercredi après-midi, le samedi matin";
    expect([hours(3, comma), hours(6, comma)]).toEqual(["8-12", "12-18"]);
  });
  it("does not cut hours when nothing is closed", () => {
    expect(hours(1, "Lun-ven 8h-18h, pas de pause le midi")).toBe("8-18");
    expect(hours(1, "Lun-ven 8h-18h, pas de fermeture le midi")).toBe("8-18");
    expect(hours(1, "Lun-ven 8h-18h sans interruption le midi")).toBe("8-18");
    expect(hours(1, "Lun-ven 8h-18h, fermé le mercredi sauf le matin")).toBe("8-18");
  });
  it.each(["lundi ", "fermé le lundi ", "lundi et mardi ", "pas le lundi après-midi ", "fermé de 12h à 14h et "])(
    "stays fast on a long repeated statement: %s",
    (words) => {
      const start = performance.now();
      parseWorkingHours([words.repeat(100)]);
      expect(performance.now() - start).toBeLessThan(1000);
    },
  );
  it("offers no slot during the closed hours", () => {
    const { weekly, assumed } = workingHours(["Lun-ven 8h-18h, fermé de 12h à 14h, fermé le mercredi après-midi"]);
    expect(assumed).toBe(false);
    const slots = computeFreeSlots({ ...base, hours: weekly, count: 100, horizonDays: 14 });
    expect(slots.length).toBeGreaterThan(20);
    for (const slot of slots) {
      const { weekday, minutes } = local(slot.start);
      expect(minutes + 60 <= 720 || minutes >= 840).toBe(true);
      if (weekday === 3) expect(minutes + 60).toBeLessThanOrEqual(720);
    }
    expect(slots.some((slot) => local(slot.start).weekday === 3)).toBe(true);
  });
  it("keeps the days of each comma-separated part", () => {
    const w = parseWorkingHours(["Du lundi au vendredi 8h-18h, samedi 9h-12h"])!;
    expect(w[2]).toEqual([[480, 1080]]);
    expect(w[6]).toEqual([[540, 720]]);
    const split = parseWorkingHours(["Lun-ven 8h-12h, 14h-18h"])!;
    expect(split[4]).toEqual([[480, 720], [840, 1080]]);
    expect(split[6]).toEqual([]);
    const list = parseWorkingHours(["Lundi, mardi et jeudi de 9h à 12h"])!;
    expect(list.map((d) => d.length)).toEqual([0, 1, 1, 0, 1, 0, 0]);
    expect(parseWorkingHours(["De 8h à 18h, du lundi au samedi"])![6]).toEqual([[480, 1080]]);
    // « mars » is a month, not « mar » (Tuesday) in the plural.
    expect(parseWorkingHours(["En mars, du lundi au vendredi 9h-17h"])![2]).toEqual([[540, 1020]]);
  });
  it("offers no slot on a closed Saturday", () => {
    const hours = workingHours(["Du lundi au vendredi de 8h à 18h, fermé le samedi"]);
    expect(hours.assumed).toBe(false);
    const slots = computeFreeSlots({ ...base, hours: hours.weekly, count: 20, horizonDays: 14 });
    expect(slots.length).toBeGreaterThan(3);
    for (const s of slots) expect(local(s.start).weekday).not.toBe(6);
  });
  it("falls back to defaults marked as assumed", () => {
    expect(workingHours(["Nous répondons vite."]).assumed).toBe(true);
    expect(workingHours([]).weekly).toBe(DEFAULT_HOURS);
    expect(workingHours(["En semaine 9h-18h"]).assumed).toBe(false);
  });
});

describe("computeFreeSlots", () => {
  it("returns 3 slots inside working hours, after the lead time, one per day first", () => {
    const slots = computeFreeSlots(base);
    expect(slots).toHaveLength(3);
    const days = new Set(slots.map((s) => local(s.start).day));
    expect(days.size).toBe(3);
    for (const s of slots) {
      const { weekday, minutes } = local(s.start);
      expect([1, 2, 3, 4, 5]).toContain(weekday);
      expect(DEFAULT_HOURS[weekday].some(([a, b]) => minutes >= a && minutes + 60 <= b)).toBe(true);
      expect(Date.parse(s.start)).toBeGreaterThanOrEqual(NOW.getTime() + 18 * 3_600_000);
    }
    // Friday 15:00 + 18h lead → nothing on the weekend → Monday 5 October 9h first.
    expect(slots[0].label).toBe("lundi 5 octobre de 9h à 10h");
  });
  it("never overlaps a busy interval, including the buffer", () => {
    const busy = [
      // Monday 9:00–10:45 busy → with a 30 min buffer the first free start is 11:15 → rounded to the 30 min grid: none before 12h end; afternoon 14h.
      { start: zonedInstant(2026, 10, 5, 540, TZ), end: zonedInstant(2026, 10, 5, 645, TZ) },
    ];
    const slots = computeFreeSlots({ ...base, busy });
    for (const s of slots)
      for (const b of busy) {
        const start = Date.parse(s.start) - 30 * 60_000;
        const end = Date.parse(s.end) + 30 * 60_000;
        expect(start < b.end && b.start < end).toBe(false);
      }
    expect(slots[0].label).toBe("lundi 5 octobre de 14h à 15h");
  });
  it("returns nothing when the whole horizon is busy (no double booking)", () => {
    const busy = [{ start: NOW.getTime(), end: NOW.getTime() + 30 * 86_400_000 }];
    expect(computeFreeSlots({ ...base, busy })).toEqual([]);
  });
  it("never offers a public holiday (11 November, Christmas, New Year)", () => {
    // Tuesday 10 November 2026, 15:00 Paris: the first possible day is Wednesday 11/11.
    const armistice = computeFreeSlots({ ...base, now: new Date("2026-11-10T14:00:00Z") });
    expect(armistice).toHaveLength(3);
    expect(armistice.map((s) => local(s.start).day)).toEqual([12, 13, 16]);
    expect(armistice.map((s) => s.label).join(" ")).not.toContain("11 novembre");
    // Wednesday 23 December 2026: 25/12 and 1/1 are skipped, the week-end too.
    const winter = computeFreeSlots({ ...base, now: new Date("2026-12-23T14:00:00Z"), count: 6 });
    const days = winter.map((s) => s.start.slice(0, 10));
    expect(days).toContain("2026-12-24");
    expect(days).not.toContain("2026-12-25");
    expect(days).not.toContain("2027-01-01");
    expect(winter).toHaveLength(6);
  });
  it("uses the holidays of the workspace country (Paris vs Brussels)", () => {
    // Tuesday 13 July 2027, 15:00 local: 14/07 is French only, 21/07 Belgian only.
    const now = new Date("2027-07-13T13:00:00Z");
    const opts = { ...base, now, count: 6 };
    const paris = computeFreeSlots(opts).map((s) => s.start.slice(0, 10));
    const brussels = computeFreeSlots({ ...opts, timezone: "Europe/Brussels" as const }).map((s) =>
      s.start.slice(0, 10),
    );
    expect(paris).not.toContain("2027-07-14");
    expect(paris).toContain("2027-07-21");
    expect(brussels).toContain("2027-07-14");
    expect(brussels).not.toContain("2027-07-21");
  });
  it("held slots (already offered to someone else) are treated as busy", () => {
    const first = computeFreeSlots(base);
    const held = first.map((s) => ({ start: Date.parse(s.start), end: Date.parse(s.end) }));
    const second = computeFreeSlots({ ...base, busy: held });
    for (const s of second) expect(first.map((f) => f.start)).not.toContain(s.start);
  });
});

describe("detectMeetingRequest", () => {
  it.each([
    ["Visite chantier", "Pourriez-vous passer voir le chantier la semaine prochaine ?", "visit"],
    ["Rendez-vous", "Je souhaiterais un rendez-vous pour un devis.", "visit"],
    ["Question", "Êtes-vous dispo pour un appel demain ?", "call"],
    ["Contact", "Can we schedule a call?", "call"],
    ["Offerte", "Kunnen we een afspraak maken?", "visit"],
  ])("detects %s", (subject, text, kind) => {
    expect(detectMeetingRequest(subject, text)).toBe(kind);
  });
  it.each([
    ["Devis", "Combien coûte le remplacement d'une fenêtre ?"],
    ["Appel d'offres", "Nous lançons un appel d'offres pour la rénovation."],
    ["Stock", "Ce modèle est-il disponible en blanc ?"],
  ])("ignores %s", (subject, text) => {
    expect(detectMeetingRequest(subject, text)).toBeNull();
  });
});

const slotsPlan: MeetingPlan = {
  mode: "slots",
  kind: "visit",
  timezone: TZ,
  hoursAssumed: false,
  simulated: false,
  slots: [
    { start: "2026-10-05T07:00:00Z", end: "2026-10-05T08:00:00Z", label: "lundi 5 octobre de 9h à 10h" },
    { start: "2026-10-06T07:00:00Z", end: "2026-10-06T08:00:00Z", label: "mardi 6 octobre de 9h à 10h" },
  ],
};
describe("validateMeetingDraft (critique step)", () => {
  it("keeps offered slots untouched", () => {
    const body =
      "Bonjour,\n\nNous pouvons passer lundi 5 octobre de 9h à 10h ou mardi 6 octobre de 9h à 10h.\n\nCordialement";
    const r = validateMeetingDraft(body, slotsPlan);
    expect(r.body).toBe(body);
    expect(r.issues).toEqual([]);
  });
  it("replaces any other date or time and keeps durations", () => {
    const body =
      "Bonjour,\n\nNous pouvons venir à 3am, ou jeudi 8 octobre à 15h, ou lundi 5 octobre de 9h à 10h. Intervention sous 2h, garantie 48h.\n\nCordialement";
    const r = validateMeetingDraft(body, slotsPlan);
    expect(r.body).not.toMatch(/3am|jeudi 8|15h/);
    expect(r.body).toContain("lundi 5 octobre de 9h à 10h");
    expect(r.body).toContain("sous 2h");
    expect(r.body).toContain("48h");
    expect(r.issues).toContain("slot_unlisted");
  });
  it("inserts the code-built slot list when the model omitted it", () => {
    const r = validateMeetingDraft("Bonjour,\n\nAvec plaisir.\n\nCordialement", slotsPlan);
    expect(r.issues).toContain("slot_missing");
    expect(r.body).toContain("- lundi 5 octobre de 9h à 10h");
    expect(r.body.endsWith("Cordialement")).toBe(true);
  });
  it("flags default hours with a placeholder and a question", () => {
    const r = validateMeetingDraft("Bonjour, lundi 5 octobre de 9h à 10h ?", { ...slotsPlan, hoursAssumed: true });
    expect(r.body).toMatch(/^\[\[À CONFIRMER : horaires/);
    expect(r.questions[0]).toMatch(/Horaires d’intervention à confirmer/);
  });
  it("ask mode: no time proposed, availability question ensured", () => {
    const ask: MeetingPlan = { mode: "ask_availability", kind: "visit", reason: "calendar_off" };
    const r = validateMeetingDraft("Bonjour,\n\nJe peux venir mardi 6 octobre à 10h30.\n\nCordialement", ask);
    expect(r.body).not.toMatch(/10h30|mardi 6/);
    expect(r.body).toContain("Pourriez-vous nous indiquer vos disponibilités ?");
    const ok = validateMeetingDraft("Bonjour, quelles sont vos disponibilités ?", ask);
    expect(ok.issues).toEqual([]);
  });
  it("slot labels survive the contact/amount guard (date check left to this step)", () => {
    const g = guardDraft(
      { body: "Bonjour, lundi 5 octobre de 9h à 10h ou mardi 6 octobre de 9h à 10h ?", questions: [], citations: [] },
      { sources: [], message: { from: { address: "c@example.com" } } as never },
      { dates: false },
    );
    expect(g.body).toContain("lundi 5 octobre de 9h à 10h");
    expect(g.issues).toEqual([]);
  });
});
