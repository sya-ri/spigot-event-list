import { load } from "cheerio";
import type { ReleaseDiscovery } from "./discover-source-releases.ts";
import { fetchText } from "./http.ts";
import type EventType from "@spigot-event-list/catalog/types/event-type";
import type { Source } from "./sources/sources.ts";
import type SourceType from "@spigot-event-list/catalog/types/source-type";

const artifactNames = {
  Paper: "paper-api",
  Spigot: "Spigot-API",
  Purpur: "purpur-api",
  Velocity: "velocity-api",
  Bungee: "BungeeCord-API",
};

export const sourceNames = {
  paper: "Paper",
  spigot: "Spigot",
  purpur: "Purpur",
  velocity: "Velocity",
  bungee: "Bungee",
} as const satisfies Record<SourceType, keyof typeof artifactNames>;

const mirror = "https://spigot-javadoc.s7a.dev/";
export const mirrorBase = (source: SourceType, version: string) => `${mirror}${source}/${version}/`;

function matchesTitle(
  title: string,
  name: keyof typeof artifactNames,
  version: string,
  build: number | null,
) {
  const match = title.match(
    /\(([\w-]+-api) (\d+(?:\.\d+)*(?:-SNAPSHOT)?)(?:\.build\.(\d+))?(?=[ -])/i,
  );
  return (
    match?.[1].toLowerCase() === artifactNames[name].toLowerCase() &&
    match[2] === version &&
    (!match[3] || Number(match[3]) === build)
  );
}

const readPage = (url: string) => fetchText(url, { signal: AbortSignal.timeout(15_000) });

// A new release can appear before its mirror. Check one class index per changed
// mirror instead of publishing unverified URLs or fetching every class page.
export async function verifyNewMirrorLinks(
  sources: Record<string, Source>,
  events: Record<string, EventType>,
  previous: Record<string, EventType>,
  readIndex = readPage,
) {
  const indexes = new Map<string, Set<string>>();
  for (const [key, event] of Object.entries(events)) {
    if (event.link === previous[key]?.link || !event.link.startsWith(mirror)) continue;
    const base = event.link.slice(0, -event.href.length);
    let paths = indexes.get(base);
    if (!paths) {
      const name = sourceNames[event.source];
      const source = sources[name];
      const $ = load(await readIndex(base + "allclasses-index.html"));
      if (
        !source ||
        !matchesTitle($("title").text(), name, source.versionLabel, source.buildNumber)
      ) {
        throw new Error(`Javadoc version mismatch at ${base}`);
      }
      paths = new Set(
        $("a[href]")
          .map((_, a) => $(a).attr("href"))
          .get(),
      );
      indexes.set(base, paths);
    }
    if (!paths.has(event.href)) throw new Error(`Missing mirrored Javadoc: ${event.link}`);
  }
}

// Spigot and Purpur publish moving latest URLs. Check their actual document version
// at generation time; release/build API metadata alone does not bind those pages.
export const getServerJavadocLinkBases = async (
  releases: Pick<
    ReleaseDiscovery,
    "sourceName" | "minecraftVersion" | "downloadSources" | "javadocUrl" | "buildNumber"
  >[],
  readIndex: (url: string) => Promise<string> = readPage,
): Promise<Partial<Record<SourceType, string>>> => {
  const entries = await Promise.all(
    releases.map(async (release) => {
      let officialMatches = false;
      try {
        const title = load(await readIndex(release.javadocUrl))("title").text();
        officialMatches = matchesTitle(
          title,
          release.sourceName,
          release.minecraftVersion,
          release.buildNumber,
        );
      } catch {
        // An unavailable or unidentifiable official page is not version evidence.
      }
      return release.downloadSources.map((source) => [
        source,
        officialMatches ? release.javadocUrl : mirrorBase(source, release.minecraftVersion),
      ]);
    }),
  );
  return Object.fromEntries(entries.flat());
};
