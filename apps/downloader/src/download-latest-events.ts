import MultiProgress from "multi-progress";
import { access, mkdir, readFile, rm } from "fs/promises";
import { zip } from "compressing";
import path from "path";
import { downloadArtifact } from "./maven.ts";
import { getSourceType, type JavadocSource, type Source } from "./sources/sources.ts";
import type EventType from "@spigot-event-list/catalog/types/event-type";
import { load } from "cheerio";
import type SourceType from "@spigot-event-list/catalog/types/source-type";
import { createDataPaths } from "@spigot-event-list/catalog/data-paths";
import { fetchText } from "./http.ts";
import { reuseEventMetadata } from "./event-metadata.ts";
import { extractJavadocText } from "./javadoc-text.ts";
import { reuseUnchangedPaperEvents } from "./sources/paper-event-sources.ts";
import { sourceNames, verifyNewMirrorLinks } from "./server-javadoc-links.ts";

const { proxyDataPath, readLatestServerEvents, readLatestServerVersions } = createDataPaths(
  path.resolve(process.cwd(), "../../data"),
);

const javadocPath = (filename: string) => path.join("javadoc", filename);
const allClassesCandidates = [
  "allclasses-index.html",
  "allclasses-noframe.html",
  "allclasses-frame.html",
];
const deprecationTranslations = new Map<string, string>([
  [
    "Bukkit has added EntityTransformEvent, you should start using that",
    "Bukkit に EntityTransformEvent が追加されたので、そちらを使うこと。",
  ],
  [
    "Use PlayerSpawnLocationEvent, Duplicate API",
    "PlayerSpawnLocationEvent を使うこと。重複した API。",
  ],
  [
    "Replaced by PlayerLocaleChangeEvent upstream",
    "upstream の PlayerLocaleChangeEvent に置き換えられた。",
  ],
  ["draft API", "ドラフト API。"],
  [
    "no longer used, see StructuresLocateEvent",
    "もう使われていない。StructuresLocateEvent を参照すること。",
  ],
  ["renamed to RegistryComposeEvent", "RegistryComposeEvent に名前が変更された。"],
  ["no longer needed", "もう不要。"],
]);
const staleDeprecateDescriptions = new Map<string, { ja: string; en: string }>([
  ["@Deprecated", { ja: "非推奨。", en: "Deprecated." }],
  ["@Experimental", { ja: "実験段階。", en: "Experimental phase." }],
  ["@Beta", { ja: "ベータ段階。", en: "Beta phase." }],
]);

type SourceReader = {
  readAllClasses: (preferred: string) => Promise<string>;
  readPage: (href: string) => Promise<string>;
};

type DownloadLatestEventsOptions = {
  mirrorDirectoryBySourceName?: Partial<Record<string, string>>;
  linkBaseBySourceType?: Partial<Record<SourceType, string>>;
};

const downloadLatestEvents = async (
  sources: Record<string, Source>,
  options: DownloadLatestEventsOptions = {},
): Promise<[string[], Record<string, EventType>]> => {
  const javadocs: Record<string, JavadocSource> = {};
  const loaders = [];
  for (const [name, source] of Object.entries(sources)) {
    if ("loadEvents" in source) loaders.push(() => source.loadEvents(javadocPath(name)));
    else javadocs[name] = source;
  }
  const readers = await prepareSourceReaders(javadocs, options);
  const [lang, lastEvents] = await getLastEvents();
  const events = await getJavadocEvents(javadocs, readers, lastEvents, lang, options);
  const excluded = new Set(await readExcludeEvents());
  for (const key of excluded) delete events[key];
  await applyToSources(events, readers);
  for (const loadEvents of loaders) {
    for (const [key, event] of Object.entries(await loadEvents())) {
      if (excluded.has(key)) continue;
      const previous = lastEvents[key];
      if (event.deprecate && event.deprecate === previous?.deprecate) {
        event.deprecateDescription = previous.deprecateDescription;
      }
      events[key] = event;
    }
  }
  const latest = !options.mirrorDirectoryBySourceName;
  const previous = latest ? await readLatestServerVersions().catch(() => null) : null;
  if (latest) {
    await verifyNewMirrorLinks(sources, events, lastEvents);
  }
  for (const [key, event] of Object.entries(events)) {
    const name = sourceNames[event.source];
    const source = javadocs[name];
    events[key] = reuseEventMetadata(
      event,
      lastEvents[key],
      source && previous
        ? {
            previousLabel: previous[name],
            version: source.versionLabel,
            number: source.buildNumber,
          }
        : undefined,
    );
  }
  if (javadocs.Paper && latest) {
    await reuseUnchangedPaperEvents(
      javadocs.Paper,
      previous?.Paper,
      events,
      lastEvents,
      javadocPath("PaperSources"),
    );
  }
  return [lang, events];
};

const prepareSourceReaders = async (
  sources: Record<string, JavadocSource>,
  options: DownloadLatestEventsOptions,
): Promise<Record<string, SourceReader>> => {
  console.info("Download Javadoc:");
  const multiProgress = new MultiProgress();
  await rm(javadocPath(""), { recursive: true, force: true });
  await mkdir(javadocPath(""));
  const readers = await Promise.all(
    Object.entries(sources).map(async ([name, source]) => [
      name,
      await prepareSourceReader(
        multiProgress,
        name,
        source,
        options.mirrorDirectoryBySourceName?.[name],
      ),
    ]),
  );
  return Object.fromEntries(readers);
};

const getLastEvents = async (): Promise<[string[], Record<string, EventType>]> => {
  const [data, proxyText] = await Promise.all([
    readLatestServerEvents().catch(
      () =>
        ({
          lang: ["en", "ja"],
          events: [],
        }) as { lang: string[]; events: EventType[] },
    ),
    readFile(proxyDataPath("events.json"), "utf8").catch(() => null),
  ]);
  const proxyData: { lang: string[]; events: EventType[] } | null = proxyText
    ? JSON.parse(proxyText)
    : null;
  const allEvents = [...data.events, ...(proxyData?.events ?? [])];
  return [
    data.lang,
    Object.fromEntries(allEvents.map((event) => [event.name + event.source, event])),
  ];
};

const getJavadocEvents = async (
  sources: Record<string, JavadocSource>,
  readers: Record<string, SourceReader>,
  lastEvents: Record<string, EventType>,
  lang: string[],
  options: DownloadLatestEventsOptions,
): Promise<Record<string, EventType>> => {
  const events: Record<string, EventType> = {};
  await Promise.all(
    Object.entries(sources).map(async ([name, source]) =>
      readers[name].readAllClasses(source.allClasses).then((body) => {
        const $ = load(body);
        $("a").each((_, element) => {
          const a = $(element);
          const href = a.prop("href");
          if (href && href.endsWith("Event.html")) {
            const eventName = href
              .substring(0, href.length - 5)
              .split("/")
              .pop();
            const sourceType = getSourceType(href);
            if (sourceType) {
              if (!source.downloadSources.includes(sourceType)) return;
              if (!events[eventName + sourceType]) {
                const lastEvent = lastEvents[eventName + sourceType];
                events[eventName + sourceType] = {
                  deprecateDescription: {
                    ...Object.fromEntries(lang.map((key) => [key, ""])),
                    ...(lastEvent && lastEvent.deprecateDescription),
                  },
                  description: Object.fromEntries(lang.map((key) => [key, ""])),
                  href: href,
                  link: (options.linkBaseBySourceType?.[sourceType] ?? source.javadocUrl) + href,
                  name: eventName || "",
                  source: sourceType,
                  sourceName: name,
                };
              }
            } else {
              console.error(`Not found source type: ${href}`);
            }
          }
        });
      }),
    ),
  );
  return events;
};

const readExcludeEvents = async (): Promise<string[]> => {
  const text = await readFile("../../data/excludeEvents.json", "utf8");
  return JSON.parse(text);
};

const applyToSources = (
  sources: Record<string, EventType>,
  readers: Record<string, SourceReader>,
) => {
  return Promise.all(
    Object.values(sources).map(async (eventType) => {
      const sourceName = eventType.sourceName ?? sourceNames[eventType.source];
      const body = await readers[sourceName].readPage(eventType.href);
      try {
        const $ = load(body);
        const [descriptionSelector, typeSignatureSelector] = getJavadocSelectors($);
        const javadoc = extractJavadocText($, descriptionSelector);
        if (javadoc) {
          eventType.javadoc = javadoc;
        } else {
          delete eventType.javadoc;
        }
        const abstract = $(`${descriptionSelector} ${typeSignatureSelector}`)
          .text()
          .includes("abstract");
        if (abstract) {
          eventType.abstract = true;
        }
        const annotations = $(
          `${descriptionSelector} ${typeSignatureSelector} .annotations`,
        ).text();
        const deprecateDescription = extractDeprecationDescription($, descriptionSelector);
        if (annotations.includes("@Deprecated")) {
          eventType.deprecate = "@Deprecated";
          applyDeprecationDescription(eventType, deprecateDescription, "@Deprecated");
        } else if (annotations.includes("@Experimental")) {
          eventType.deprecate = "@Experimental";
          applyDeprecationDescription(eventType, deprecateDescription, "@Experimental");
        } else if (annotations.includes("@Beta")) {
          eventType.deprecate = "@Beta";
          applyDeprecationDescription(eventType, deprecateDescription, "@Beta");
        } else {
          delete eventType.deprecate;
          delete eventType.deprecateDescription;
        }
      } catch (e) {
        console.error(e);
      }
    }),
  );
};

const normalizeText = (value: string | undefined) => (value ?? "").replace(/\s+/g, " ").trim();

const extractDeprecationDescription = ($: ReturnType<typeof load>, descriptionSelector: string) => {
  const blocks = [
    `${descriptionSelector} .deprecation-block`,
    `${descriptionSelector} .deprecationBlock`,
    `${descriptionSelector} .block:has(.deprecated-label)`,
    `${descriptionSelector} .block:has(.deprecatedLabel)`,
  ];
  for (const selector of blocks) {
    const element = $(selector).first();
    if (element.length === 0) {
      continue;
    }
    const comment = normalizeText(
      element.find(".deprecation-comment, .deprecationComment").first().text(),
    );
    if (comment) {
      return comment;
    }
    const text = normalizeText(element.text().replace(/^Deprecated\.\s*/i, ""));
    if (text) {
      return text;
    }
  }
  return undefined;
};

const applyDeprecationDescription = (
  eventType: EventType,
  extractedText: string | undefined,
  deprecate: string,
) => {
  if (!extractedText) {
    return;
  }
  const currentJa = normalizeText(eventType.deprecateDescription?.ja);
  const currentEn = normalizeText(eventType.deprecateDescription?.en);
  const stale = staleDeprecateDescriptions.get(deprecate);
  const shouldReplaceJa =
    !currentJa || currentJa === currentEn || (stale != null && currentJa === stale.ja);
  const shouldReplaceEn = !currentEn || (stale != null && currentEn === stale.en);
  eventType.deprecateDescription = {
    ja: shouldReplaceJa ? localizeDeprecationDescription(extractedText) : currentJa,
    en: shouldReplaceEn ? extractedText : currentEn,
  };
};

const localizeDeprecationDescription = (text: string) => deprecationTranslations.get(text) ?? "";

const resolveAllClassesPath = async (name: string, preferred: string) => {
  const candidates = [preferred, ...allClassesCandidates].filter(
    (value, index, self) => self.indexOf(value) === index,
  );
  for (const candidate of candidates) {
    const candidatePath = javadocPath([name, candidate].join("/"));
    try {
      await access(candidatePath);
      return candidatePath;
    } catch {}
  }
  throw new Error(`All classes file not found for ${name}`);
};

const resolveAllClassesBody = async (rootUrl: string, preferred: string) => {
  const candidates = [preferred, ...allClassesCandidates].filter(
    (value, index, self) => self.indexOf(value) === index,
  );
  for (const candidate of candidates) {
    try {
      return await fetchText(new URL(candidate, rootUrl).toString());
    } catch {}
  }
  throw new Error(`All classes file not found for ${rootUrl}`);
};

const prepareSourceReader = async (
  multiProgress: MultiProgress,
  name: string,
  source: JavadocSource,
  mirrorDirectory?: string,
): Promise<SourceReader> => {
  if (source.location.kind === "remote") {
    const { rootUrl } = source.location;
    return {
      readAllClasses: (preferred: string) => resolveAllClassesBody(rootUrl, preferred),
      readPage: (href: string) => fetchText(new URL(href, rootUrl).toString()),
    };
  }
  await downloadArtifact(
    multiProgress,
    name,
    source.location.artifact,
    javadocPath(`${name}.jar`),
    source.location.repository,
  );
  const extractedDirectory = mirrorDirectory ?? javadocPath(name);
  await rm(extractedDirectory, { recursive: true, force: true });
  await mkdir(path.dirname(extractedDirectory), { recursive: true });
  await zip.uncompress(javadocPath(`${name}.jar`), extractedDirectory);
  if (mirrorDirectory) {
    return {
      readAllClasses: (preferred: string) =>
        resolveAllClassesPathFromRoot(extractedDirectory, preferred).then((filePath) =>
          readFile(filePath, "utf8"),
        ),
      readPage: (href: string) => readFile(path.join(extractedDirectory, href), "utf8"),
    };
  }
  return {
    readAllClasses: (preferred: string) =>
      resolveAllClassesPath(name, preferred).then((filePath) => readFile(filePath, "utf8")),
    readPage: (href: string) => readFile(javadocPath([name, href].join("/")), "utf8"),
  };
};

const resolveAllClassesPathFromRoot = async (rootPath: string, preferred: string) => {
  const candidates = [preferred, ...allClassesCandidates].filter(
    (value, index, self) => self.indexOf(value) === index,
  );
  for (const candidate of candidates) {
    const candidatePath = path.join(rootPath, candidate);
    try {
      await access(candidatePath);
      return candidatePath;
    } catch {}
  }
  throw new Error(`All classes file not found for ${rootPath}`);
};

const getJavadocSelectors = ($: ReturnType<typeof load>) => {
  if ($("#class-description").length > 0) {
    return ["#class-description", ".type-signature"] as const;
  }
  return [".description", "pre"] as const;
};

export default downloadLatestEvents;
