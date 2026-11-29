import { beforeAll, afterAll, describe, expect, it } from "vitest";

import {
  buildOwnerDataExport,
  deleteAllOwnerData,
  importOwnerData,
} from "@/server/services/data-privacy.service";
import { createLabel, listLabels } from "@/server/repositories/labels.repository";
import {
  claimOwnerProfile,
  completeOwnerSetup,
  requireOwnerProfile,
} from "@/server/repositories/owner-profile.repository";
import { createRule, listRules } from "@/server/repositories/rules.repository";
import { createSignature, listSignatures } from "@/server/repositories/signatures.repository";
import { createTemplate, listTemplates } from "@/server/repositories/templates.repository";
import { createTestDatabase, type TestDatabase } from "../helpers/test-database";

let database: TestDatabase;

beforeAll(async () => {
  database = await createTestDatabase();
  const owner = await claimOwnerProfile({ email: "owner@example.com" }, database.db);
  await completeOwnerSetup(owner.id, database.db);
});

afterAll(async () => {
  await database.close();
});

describe("data privacy", () => {
  it("exports labels, rules and settings without secrets", async () => {
    const parent = await createLabel({ name: "Projects", color: "#4f46e5" }, database.db);
    expect(parent.ok).toBe(true);
    if (!parent.ok) return;

    const child = await createLabel(
      { name: "Alpha", color: "#059669", parentId: parent.label.id },
      database.db,
    );
    expect(child.ok).toBe(true);
    if (!child.ok) return;

    const rule = await createRule(
      {
        name: "Alpha mail",
        enabled: true,
        match: "all",
        stopProcessing: false,
        conditions: [{ field: "subject", operator: "contains", value: "alpha" }],
        actions: [{ type: "add_label", labelId: child.label.id }],
      },
      database.db,
    );
    expect(rule.ok).toBe(true);

    const signature = await createSignature(
      { name: "Regards", bodyHtml: "<p>Kind regards</p>", isDefault: true },
      database.db,
    );
    expect(signature.ok).toBe(true);

    const template = await createTemplate(
      {
        name: "Welcome",
        subject: "Hello {{name}}",
        bodyHtml: "<p>Welcome {{name}}</p>",
        bodyText: null,
      },
      database.db,
    );
    expect(template.ok).toBe(true);

    const exported = await buildOwnerDataExport(new Date("2026-01-02T03:04:05Z"), database.db);
    expect(exported.format).toBe("mailapp-export");
    expect(exported.exportedAt).toBe("2026-01-02T03:04:05.000Z");
    expect(exported.labels.map((label) => label.name)).toEqual(
      expect.arrayContaining(["Projects", "Alpha"]),
    );
    expect(exported.labels.find((label) => label.name === "Alpha")?.parentName).toBe("Projects");
    expect(exported.rules[0]?.actions).toEqual([{ type: "add_label", labelName: "Alpha" }]);
    expect(exported.signatures).toEqual([
      { name: "Regards", bodyHtml: "<p>Kind regards</p>", isDefault: true },
    ]);
    expect(exported.templates[0]).toMatchObject({ name: "Welcome", subject: "Hello {{name}}" });

    const serialised = JSON.stringify(exported);
    expect(serialised).not.toContain("credentials");
    expect(serialised).not.toContain("password");
  });

  it("deletes owner content and restores it from an export", async () => {
    const exported = await buildOwnerDataExport(new Date(), database.db);

    await deleteAllOwnerData(database.db);
    expect(await listLabels(database.db)).toHaveLength(0);
    expect(await listRules(database.db)).toHaveLength(0);
    expect(await listSignatures(database.db)).toHaveLength(0);
    expect(await listTemplates(database.db)).toHaveLength(0);
    expect((await requireOwnerProfile(database.db)).email).toBe("owner@example.com");

    const imported = await importOwnerData(exported, database.db);
    expect(imported).toEqual({
      labelsAdded: 2,
      labelsSkipped: 0,
      rulesAdded: 1,
      rulesSkipped: 0,
      signaturesAdded: 1,
      signaturesSkipped: 0,
      templatesAdded: 1,
      templatesSkipped: 0,
      settingsApplied: true,
    });

    const labels = await listLabels(database.db);
    const parent = labels.find((label) => label.name === "Projects");
    const child = labels.find((label) => label.name === "Alpha");
    expect(parent).toBeDefined();
    expect(child?.parentId).toBe(parent?.id);
    expect((await listRules(database.db))[0]?.name).toBe("Alpha mail");

    const second = await importOwnerData(exported, database.db);
    expect(second.labelsSkipped).toBe(2);
    expect(second.rulesSkipped).toBe(1);
    expect(second.signaturesSkipped).toBe(1);
    expect(second.templatesSkipped).toBe(1);
  });

  it("rejects exports from another format or an unknown time zone", async () => {
    const exported = await buildOwnerDataExport(new Date(), database.db);
    await expect(
      importOwnerData({ ...exported, format: "other-app" }, database.db),
    ).rejects.toThrow();
    await expect(
      importOwnerData(
        { ...exported, settings: { ...exported.settings, timezone: "Mars/Olympus" } },
        database.db,
      ),
    ).rejects.toThrow();
  });
});
