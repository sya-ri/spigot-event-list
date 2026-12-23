import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { load } from "cheerio";
import { extractJavadocText } from "./javadoc-text.ts";
import { reuseEventMetadata } from "./event-metadata.ts";
import { fillMissingDescriptionsInData } from "./fill-missing-descriptions.ts";
import { extractClassJavadoc } from "./purpur-patch-events.ts";
import type EventType from "@spigot-event-list/catalog/types/event-type";

const base: EventType = {
  name: "SampleEvent",
  source: "paper",
  href: "sample/SampleEvent.html",
  link: "https://example.test/1/sample/SampleEvent.html",
  javadoc: "Fired before loading.",
  description: {
    ja: "読み込み前に呼び出される。",
    en: "Fired before loading.",
  },
  keywords: { ja: ["読み込み", "開始前"], en: ["loading", "before"] },
};

test("reuse preserves keywords and version-specific edits only with matching evidence", () => {
  const fresh = {
    ...base,
    description: { ja: "", en: "" },
    keywords: undefined,
  };
  assert.deepEqual(reuseEventMetadata(fresh, base).keywords, base.keywords);
  assert.deepEqual(
    reuseEventMetadata({ ...fresh, javadoc: "Fired\nbefore loading." }, base).description,
    base.description,
  );
  assert.equal(
    reuseEventMetadata({ ...fresh, javadoc: "Fired after loading." }, base).description.ja,
    "",
  );
  assert.equal(
    reuseEventMetadata({ ...fresh, href: "other/SampleEvent.html" }, base).description.ja,
    "",
  );
  assert.equal(
    reuseEventMetadata(
      {
        ...fresh,
        javadoc: undefined,
        link: "https://example.test/2/sample/SampleEvent.html",
      },
      { ...base, javadoc: undefined },
    ).description.ja,
    "",
  );
});

test("switching mirrors for the same recorded build preserves undocumented classes only", () => {
  const previous = { ...base, source: "purpur" as const, javadoc: undefined };
  const fresh = {
    ...previous,
    link: "https://spigot-javadoc.s7a.dev/purpur/26.3/sample/SampleEvent.html",
    description: { ja: "", en: "" },
    keywords: undefined,
  };
  const build = { previousLabel: "26.3 - #2662", version: "26.3", number: 2662 };
  const retained = reuseEventMetadata(fresh, previous, build);
  assert.deepEqual(retained.description, previous.description);
  assert.deepEqual(retained.keywords, previous.keywords);
  assert.equal(retained.link, fresh.link);
  assert.equal(reuseEventMetadata(fresh, previous, { ...build, number: 2663 }).keywords, undefined);
  assert.equal(
    reuseEventMetadata(fresh, previous, { ...build, version: "26.4" }).keywords,
    undefined,
  );
  assert.equal(
    reuseEventMetadata({ ...fresh, javadoc: "New summary" }, previous, build).keywords,
    undefined,
  );
  assert.equal(
    reuseEventMetadata({ ...fresh, href: "other/SampleEvent.html" }, previous, build).keywords,
    undefined,
  );
});

test("switching equivalent versioned Paper references preserves review without class prose", () => {
  const previous = {
    ...base,
    javadoc: undefined,
    link: "https://spigot-javadoc.s7a.dev/paper/26.2/sample/SampleEvent.html",
  };
  const fresh = {
    ...previous,
    description: { ja: "", en: "" },
    keywords: undefined,
    link: "https://jd.papermc.io/paper/26.2/sample/SampleEvent.html",
  };
  assert.deepEqual(reuseEventMetadata(fresh, previous).description, base.description);
  assert.deepEqual(reuseEventMetadata(fresh, previous).keywords, base.keywords);
  assert.equal(
    reuseEventMetadata(
      {
        ...fresh,
        link: "https://jd.papermc.io/paper/26.3/sample/SampleEvent.html",
      },
      previous,
    ).description.ja,
    "",
  );
});

test("Javadoc extraction separates class prose from deprecation and preserves word boundaries", () => {
  const $ = load(
    '<section id="class-description"><div class="deprecation-block"><div class="block">Use AnotherEvent.</div></div><div class="block">Called when a block\nchanges.<p>Second paragraph.</p></div></section>',
  );
  assert.equal(
    extractJavadocText($, "#class-description"),
    "Called when a block changes. Second paragraph.",
  );
  const legacy = load(
    '<div class="description"><div class="block"><span class="deprecatedLabel">Deprecated.</span>Duplicate notice</div><div class="block">Actual summary.</div></div>',
  );
  assert.equal(extractJavadocText(legacy, ".description"), "Actual summary.");
  assert.equal(
    extractClassJavadoc(
      "/** Called when a cooldown is applied. */\npublic final class PlayerItemCooldownEvent {}",
    ),
    "Called when a cooldown is applied.",
  );
});

test("cleaning duplicated legacy deprecation notices preserves reviewed metadata", () => {
  const previous = {
    ...base,
    deprecate: "@Deprecated",
    deprecateDescription: {
      en: "Use OtherEvent.",
      ja: "OtherEvent を使用する。",
    },
    javadoc: "Deprecated. Use OtherEvent.Use OtherEvent.Fired before loading.",
  };
  const fresh = {
    ...previous,
    javadoc: base.javadoc,
    description: { ja: "", en: "" },
    keywords: undefined,
  };
  assert.deepEqual(reuseEventMetadata(fresh, previous).description, base.description);
  assert.equal(
    reuseEventMetadata({ ...fresh, javadoc: "Fired after loading." }, previous).description.ja,
    "",
  );
});

test("filling missing metadata never inserts English into Japanese or crosses evidence", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "event-metadata-"));
  try {
    await mkdir(path.join(root, "history"));
    const write = (file: string, events: EventType[]) =>
      writeFile(path.join(root, file), JSON.stringify({ lang: ["ja", "en"], events }));
    await write("events.json", [base]);
    await write("history/events.json", [
      { ...base, description: { ja: "", en: "" }, keywords: undefined },
      {
        ...base,
        name: "ChangedEvent",
        href: "sample/ChangedEvent.html",
        javadoc: "A new event.",
        description: { ja: "A new event.", en: "" },
        keywords: undefined,
      },
      {
        ...base,
        href: "changed/SampleEvent.html",
        description: { ja: "", en: "" },
        keywords: undefined,
        deprecate: "@Experimental",
      },
    ]);
    await fillMissingDescriptionsInData(root);
    const { events } = JSON.parse(await readFile(path.join(root, "history/events.json"), "utf8"));
    assert.deepEqual(events[0].description, base.description);
    assert.deepEqual(events[0].keywords, base.keywords);
    assert.deepEqual(events[1].description, { ja: "", en: "" });
    assert.equal(events[2].description.ja, "");
    assert.equal(events[2].deprecateDescription.ja, "実験段階。");
    const before = await readFile(path.join(root, "history/events.json"), "utf8");
    await fillMissingDescriptionsInData(root);
    assert.equal(await readFile(path.join(root, "history/events.json"), "utf8"), before);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
