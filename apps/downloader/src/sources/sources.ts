import SourceType from "@spigot-event-list/catalog/types/source-type";
import type EventType from "@spigot-event-list/catalog/types/event-type";
import { toSourceFromRelease } from "../discover-source-releases.ts";
import { mirrorBase } from "../server-javadoc-links.ts";
import { loadBungeeEvents } from "./bungee-events.ts";
import {
  createPaperLocation,
  resolvePurpurLatestJavadoc,
  resolveSpigotJavadoc,
  type JavadocLocation,
} from "./server-javadoc-resolver.ts";
import {
  bungeeRelease,
  paperBuildNumber,
  paperVersion,
  purpurReleaseBuildNumber,
  purpurReleaseVersion,
  spigotVersion,
  velocityBuildNumber,
  velocityVersion,
} from "./source-version.ts";

type SourceVersion = {
  versionLabel: string;
  downloadUrl: string;
  buildNumber: number | null;
};

export type JavadocSource = SourceVersion & {
  location: JavadocLocation;
  javadocUrl: string;
  allClasses: string;
  downloadSources: SourceType[];
};

export type Source =
  | JavadocSource
  | (SourceVersion & {
      loadEvents: (directory: string) => Promise<Record<string, EventType>>;
    });

const sourceLoaders = {
  Bungee: async () => {
    const { tag, versionLabel, buildNumber } = await bungeeRelease();
    return {
      versionLabel,
      buildNumber,
      downloadUrl: `https://github.com/SpigotMC/BungeeCord/releases/tag/${tag}`,
      loadEvents: (directory) =>
        loadBungeeEvents(tag, directory, mirrorBase("bungee", `${versionLabel}-${buildNumber}`)),
    };
  },
  Paper: () =>
    paperVersion().then(async (version) => ({
      location: createPaperLocation(version),
      versionLabel: version,
      allClasses: "allclasses-index.html",
      downloadSources: ["paper"],
      downloadUrl: "https://papermc.io/downloads/paper",
      javadocUrl: `https://jd.papermc.io/paper/${version}/`,
      buildNumber: await paperBuildNumber(version),
    })),
  Purpur: async () => {
    const release = await purpurReleaseVersion();
    return toSourceFromRelease(
      await resolvePurpurLatestJavadoc(release, purpurReleaseBuildNumber(release)),
    );
  },
  Spigot: () => spigotVersion().then(resolveSpigotJavadoc).then(toSourceFromRelease),
  Velocity: () =>
    velocityVersion().then(async (version) => ({
      location: {
        kind: "artifact",
        artifact: {
          groupId: "com.velocitypowered",
          artifactId: "velocity-api",
          version: version.split("-SNAPSHOT")[0],
          classifier: "javadoc",
          isSnapShot: true,
        },
        repository: "https://repo.papermc.io/repository/maven-public/",
      },
      versionLabel: version,
      allClasses: "allclasses-index.html",
      downloadSources: ["velocity"],
      downloadUrl: "https://papermc.io/downloads/velocity",
      javadocUrl: mirrorBase("velocity", version),
      buildNumber: await velocityBuildNumber(version),
    })),
} satisfies Record<string, () => Promise<Source>>;

export const getSources = async (
  names: readonly (keyof typeof sourceLoaders)[],
): Promise<Record<string, Source>> =>
  Object.fromEntries(
    await Promise.all(names.map(async (name) => [name, await sourceLoaders[name]()])),
  );

export const getSourceType = (href: string): SourceType | null => {
  if (href.startsWith("org/bukkit")) {
    return "spigot";
  } else if (href.startsWith("org/spigotmc")) {
    return "spigot";
  } else if (href.startsWith("com/destroystokyo/paper")) {
    return "paper";
  } else if (href.startsWith("io/papermc/paper")) {
    return "paper";
  } else if (href.startsWith("org/purpurmc/purpur")) {
    return "purpur";
  } else if (href.startsWith("net/pl3x/purpur")) {
    return "purpur";
  } else if (href.startsWith("net/md_5/bungee/api")) {
    return "bungee";
  } else if (href.startsWith("com/velocitypowered")) {
    return "velocity";
  } else {
    return null;
  }
};
