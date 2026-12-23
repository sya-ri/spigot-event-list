import { readFile } from "node:fs/promises";
import path from "node:path";
import { buffer } from "node:stream/consumers";
import { zip } from "compressing";
import type EventType from "@spigot-event-list/catalog/types/event-type";
import { fetchStream } from "../http.ts";
import { resolveArtifactUrl, resolveLatestArtifactVersion } from "../maven.ts";
import type { JavadocSource } from "./sources.ts";

// Some Paper events have no class summary. When the versioned page changes,
// only carry the reviewed metadata forward if the exact Java sources match.
export async function reuseUnchangedPaperEvents(
  paper: JavadocSource,
  previousLabel: string | undefined,
  events: Record<string, EventType>,
  previous: Record<string, EventType>,
  directory: string,
) {
  const build = previousLabel?.match(/^(\d+(?:\.\d+)*) - #(\d+)$/);
  if (!build || build[1] === paper.versionLabel || paper.location.kind !== "artifact") return;
  const { artifact, repository } = paper.location;
  if (!artifact.version.includes(".build.")) return;
  const candidates = Object.entries(events).filter(
    ([key, event]) =>
      event.source === "paper" &&
      !event.javadoc &&
      !previous[key]?.javadoc &&
      previous[key]?.href === event.href &&
      previous[key].source === "paper" &&
      /^(?:\w+\/)+\w+\.html$/.test(event.href),
  );
  if (!candidates.length) return;

  const oldVersion = await resolveLatestArtifactVersion(
    artifact,
    repository,
    `${build[1]}.build.${build[2]}-`,
  );
  const [before, after] = await Promise.all(
    [oldVersion, artifact.version].map(async (version) => {
      const url = await resolveArtifactUrl(
        { ...artifact, version, classifier: "sources" },
        repository,
      );
      const { stream } = await fetchStream(url);
      const root = path.join(directory, version === oldVersion ? "previous" : "current");
      await zip.uncompress(await buffer(stream), root);
      return root;
    }),
  );
  for (const [key, event] of candidates) {
    const file = event.href.replace(/\.html$/, ".java");
    const [oldSource, newSource] = await Promise.all(
      [before, after].map((root) => readFile(path.join(root, file)).catch(() => null)),
    );
    if (oldSource?.length && newSource && oldSource.equals(newSource)) {
      event.description = previous[key].description;
      event.keywords = previous[key].keywords;
    }
  }
}
