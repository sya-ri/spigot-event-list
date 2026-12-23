import assert from "node:assert/strict";
import { test } from "node:test";
import {
  getServerJavadocLinkBases,
  mirrorBase,
  verifyNewMirrorLinks,
} from "./server-javadoc-links.ts";
import { resolvePurpurLatestJavadoc } from "./sources/server-javadoc-resolver.ts";

const releases = [
  {
    sourceName: "Spigot" as const,
    buildNumber: 11,
    minecraftVersion: "26.3",
    javadocUrl: "https://hub.spigotmc.org/javadocs/spigot/",
    downloadSources: ["spigot" as const],
  },
  {
    sourceName: "Paper" as const,
    buildNumber: 142,
    minecraftVersion: "26.3",
    javadocUrl: "https://jd.papermc.io/paper/26.3/",
    downloadSources: ["paper" as const],
  },
  {
    sourceName: "Purpur" as const,
    buildNumber: 2642,
    minecraftVersion: "26.3",
    javadocUrl: "https://purpurmc.org/javadoc/",
    downloadSources: ["purpur" as const],
  },
];

const titles = new Map([
  [releases[0].javadocUrl, "Overview (Spigot-API 26.3-R0.1-SNAPSHOT API)"],
  [releases[1].javadocUrl, "Overview (paper-api 26.3.build.142-beta API)"],
  [releases[2].javadocUrl, "Overview (purpur-api 26.3.build.2642-experimental API)"],
]);
const readIndex = async (url: string) => `<title>${titles.get(url)}</title>`;

test("new mirror links require the right API index and all event classes", async () => {
  const base = mirrorBase("bungee", "26.1-2119");
  const sources = {
    Bungee: {
      versionLabel: "26.1",
      buildNumber: 2119,
      downloadUrl: "",
      loadEvents: async () => ({}),
    },
  };
  const event = (name: string) => ({
    source: "bungee" as const,
    name,
    href: name + ".html",
    link: base + name + ".html",
    description: {},
  });
  const events = { one: event("FirstEvent"), two: event("SecondEvent") };
  const index =
    "<title>All Classes (BungeeCord-API 26.1-R0.1-SNAPSHOT API)</title>" +
    '<a href="FirstEvent.html"></a><a href="SecondEvent.html"></a>';
  let reads = 0;
  const read = async (url: string) => {
    assert.equal(url, base + "allclasses-index.html");
    reads++;
    return index;
  };
  await verifyNewMirrorLinks(sources, events, {}, read);
  await verifyNewMirrorLinks(sources, events, events, read);
  assert.equal(reads, 1);
  await assert.rejects(
    verifyNewMirrorLinks(sources, events, {}, async () => index.replace("26.1", "26.2")),
    /version mismatch/,
  );
  await assert.rejects(
    verifyNewMirrorLinks(sources, events, {}, async () =>
      index.replace("SecondEvent", "OtherEvent"),
    ),
    /Missing mirrored Javadoc/,
  );
});

test("26.3 reference links use matching official Javadoc for all server sources", async () => {
  assert.deepEqual(await getServerJavadocLinkBases(releases, readIndex), {
    spigot: releases[0].javadocUrl,
    paper: releases[1].javadocUrl,
    purpur: releases[2].javadocUrl,
  });
});

test("historical 26.2 keeps Spigot/Purpur mirrors and uses versioned official Paper", async () => {
  const historical = releases.map((release) => ({
    ...release,
    buildNumber: release.sourceName === "Paper" ? 129 : release.buildNumber,
    minecraftVersion: "26.2",
    javadocUrl: release.javadocUrl.replace("/26.3/", "/26.2/"),
  }));
  const links = await getServerJavadocLinkBases(historical, async (url) =>
    url.includes("/paper/26.2/")
      ? "<title>Overview (paper-api 26.2.build.129-stable API)</title>"
      : readIndex(url),
  );
  assert.deepEqual(links, {
    spigot: "https://spigot-javadoc.s7a.dev/spigot/26.2/",
    paper: "https://jd.papermc.io/paper/26.2/",
    purpur: "https://spigot-javadoc.s7a.dev/purpur/26.2/",
  });
});

test("a stable Purpur release keeps its own version when the official page advances", async () => {
  const release = await resolvePurpurLatestJavadoc("26.3.build.2662-stable", 2662);
  assert.equal(release.minecraftVersion, "26.3");
  assert.equal(release.versionLabel, "26.3");
  assert.equal(release.downloadPageUrl, "https://purpurmc.org/download/purpur/26.3");
  const links = await getServerJavadocLinkBases(
    [release],
    async () => "<title>Overview (purpur-api 26.4.1.build.2668-experimental API)</title>",
  );
  assert.equal(links.purpur, "https://spigot-javadoc.s7a.dev/purpur/26.3/");
});

test("the right Minecraft version with a different API build needs a mirror", async () => {
  const links = await getServerJavadocLinkBases(releases, async (url) =>
    (await readIndex(url)).replace(".142-", ".143-").replace(".2642-", ".2643-"),
  );
  assert.equal(links.paper, "https://spigot-javadoc.s7a.dev/paper/26.3/");
  assert.equal(links.purpur, "https://spigot-javadoc.s7a.dev/purpur/26.3/");
});

test("does not bind fixed snapshots to official docs after their latest version advances", async () => {
  const links = await getServerJavadocLinkBases(releases, async (url) =>
    (await readIndex(url)).replace(/26\.3/g, "26.4"),
  );
  assert.deepEqual(links, {
    spigot: "https://spigot-javadoc.s7a.dev/spigot/26.3/",
    paper: "https://spigot-javadoc.s7a.dev/paper/26.3/",
    purpur: "https://spigot-javadoc.s7a.dev/purpur/26.3/",
  });
});

test("unavailable, empty, wrong-source or different patch docs do not qualify as official references", async () => {
  for (const response of [
    "",
    "<title>404 Not Found</title>",
    "<title>Overview (paper-api 26.3.build.142-beta API)</title>",
    "<title>Overview (Spigot-API 26.3.1-R0.1-SNAPSHOT API)</title>",
    null,
  ]) {
    const links = await getServerJavadocLinkBases([releases[0]], async () => {
      if (response === null) throw new Error("HTTP 404");
      return response;
    });
    assert.equal(links.spigot, "https://spigot-javadoc.s7a.dev/spigot/26.3/");
  }
});
