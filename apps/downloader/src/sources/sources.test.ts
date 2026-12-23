import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";
import { test } from "node:test";
import { tgz, zip } from "compressing";
import type EventType from "@spigot-event-list/catalog/types/event-type";
import { reuseUnchangedPaperEvents } from "./paper-event-sources.ts";
import { getSources } from "./sources.ts";

test("resolves only requested proxy metadata without depending on server endpoints", async (context) => {
  const urls: string[] = [];
  context.mock.method(globalThis, "fetch", async (input: string) => {
    urls.push(input);
    if (input === "https://api.github.com/repos/SpigotMC/BungeeCord/releases/latest")
      return Response.json({ tag_name: "build/b2119" });
    if (input === "https://raw.githubusercontent.com/SpigotMC/BungeeCord/build/b2119/pom.xml")
      return new Response("<project><version>26.1-R0.1-SNAPSHOT</version></project>");
    if (input.endsWith("/projects/velocity"))
      return Response.json({ versions: { "3": ["3.4.0-SNAPSHOT"] } });
    if (input.endsWith("/projects/velocity/versions/3.4.0-SNAPSHOT"))
      return Response.json({ builds: [2] });
    throw new Error(`Unexpected metadata request: ${input}`);
  });
  const result = await getSources(["Bungee", "Velocity"]);
  assert.deepEqual(Object.keys(result), ["Bungee", "Velocity"]);
  assert.equal(result.Bungee.buildNumber, 2119);
  assert.equal(result.Bungee.versionLabel, "26.1");
  assert.equal(
    result.Bungee.downloadUrl,
    "https://github.com/SpigotMC/BungeeCord/releases/tag/build/b2119",
  );
  assert.equal(result.Velocity.buildNumber, 2);
  assert.ok("javadocUrl" in result.Velocity);
  assert.equal(
    result.Velocity.javadocUrl,
    "https://spigot-javadoc.s7a.dev/velocity/3.4.0-SNAPSHOT/",
  );
  assert.equal(urls.length, 4);
});

test("rejects unrecognized BungeeCord releases before fetching their sources", async (context) => {
  context.mock.method(globalThis, "fetch", async () => Response.json({ tag_name: "latest" }));
  await assert.rejects(getSources(["Bungee"]), /Unexpected BungeeCord release tag/);
});

test("BungeeCord releases preserve event identity, class annotations and Javadoc text", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "bungee-events-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const archive = new tgz.Stream();
  const root = "BungeeCord-build-b2119/api/src/main/java/net/md_5/bungee/api";
  archive.addEntry(Buffer.from("public abstract class Event {}"), {
    relativePath: `${root}/plugin/Event.java`,
  });
  archive.addEntry(
    Buffer.from(`
    /**
     * Sent to a {@link ProxiedPlayer}.<br>Includes <b>links</b>.
     * @param <T> ignored
     */
    @Data
    @ApiStatus.Experimental
    public abstract class ExampleEvent<T> extends Event {
        /** Field comment */
        @Deprecated int field;
    }`),
    { relativePath: `${root}/event/ExampleEvent.java` },
  );
  context.mock.method(globalThis, "fetch", async (input: string) => {
    if (input.endsWith("/releases/latest")) return Response.json({ tag_name: "build/b2119" });
    if (input.endsWith("/pom.xml"))
      return new Response("<project><version>26.1-R0.1-SNAPSHOT</version></project>");
    assert.equal(
      input,
      "https://codeload.github.com/SpigotMC/BungeeCord/tar.gz/refs/tags/build/b2119",
    );
    return new Response(new Uint8Array(await buffer(archive)));
  });
  const { Bungee } = await getSources(["Bungee"]);
  assert.ok("loadEvents" in Bungee);
  const events = await Bungee.loadEvents(directory);
  assert.deepEqual(Object.keys(events).sort(), ["Eventbungee", "ExampleEventbungee"]);
  const event = events.ExampleEventbungee;
  assert.equal(event.href, "net/md_5/bungee/api/event/ExampleEvent.html");
  assert.equal(
    event.link,
    "https://spigot-javadoc.s7a.dev/bungee/26.1-2119/net/md_5/bungee/api/event/ExampleEvent.html",
  );
  assert.equal(event.javadoc, "Sent to a ProxiedPlayer. Includes links.");
  assert.equal(event.abstract, true);
  assert.equal(event.deprecate, "@Experimental");
});

test("requesting no sources performs no remote calls", async (context) => {
  context.mock.method(globalThis, "fetch", async () => {
    throw new Error("Unexpected fetch");
  });
  assert.deepEqual(await getSources([]), {});
});

test("Paper events without summaries require matching sources from the recorded builds", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "paper-events-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const oldVersion = "26.3.build.273-stable";
  const version = "26.4.1.build.83-alpha";
  context.mock.method(globalThis, "fetch", async (url: string) => {
    if (url.endsWith("/maven-metadata.xml"))
      return new Response(
        `<metadata><versioning><versions><version>${oldVersion}</version><version>26.3.build.274-stable</version></versions></versioning></metadata>`,
      );
    const release = url.includes(oldVersion) ? oldVersion : version;
    assert.equal(
      url,
      `https://example.test/io/papermc/paper/paper-api/${release}/paper-api-${release}-sources.jar`,
    );
    const archive = new zip.Stream();
    archive.addEntry(Buffer.from("class SameEvent {}"), { relativePath: "api/SameEvent.java" });
    archive.addEntry(Buffer.from(release), { relativePath: "api/ChangedEvent.java" });
    return new Response(new Uint8Array(await buffer(archive)));
  });
  const previous: Record<string, EventType> = {};
  const current: Record<string, EventType> = {};
  for (const name of ["SameEvent", "ChangedEvent", "MissingEvent"]) {
    previous[name] = {
      name,
      href: `api/${name}.html`,
      link: "old",
      source: "paper",
      description: { en: "Reviewed" },
      keywords: { en: ["keyword"] },
    };
    current[name] = {
      ...previous[name],
      link: "new",
      description: { en: "" },
      keywords: undefined,
    };
  }
  await reuseUnchangedPaperEvents(
    {
      versionLabel: "26.4.1",
      buildNumber: 83,
      downloadUrl: "",
      javadocUrl: "",
      allClasses: "",
      downloadSources: ["paper"],
      location: {
        kind: "artifact",
        repository: "https://example.test/",
        artifact: {
          groupId: "io.papermc.paper",
          artifactId: "paper-api",
          version,
          classifier: "javadoc",
        },
      },
    },
    "26.3 - #273",
    current,
    previous,
    directory,
  );
  assert.equal(current.SameEvent.description.en, "Reviewed");
  assert.deepEqual(current.SameEvent.keywords, previous.SameEvent.keywords);
  assert.equal(current.SameEvent.link, "new");
  assert.equal(current.ChangedEvent.description.en, "");
  assert.equal(current.MissingEvent.description.en, "");
});
