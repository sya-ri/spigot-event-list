import { glob, readFile } from "node:fs/promises";
import path from "node:path";
import { buffer } from "node:stream/consumers";
import { load } from "cheerio";
import { tgz } from "compressing";
import type EventType from "@spigot-event-list/catalog/types/event-type";
import { fetchStream } from "../http.ts";

const javaRoot = "api/src/main/java";

function parseBungeeEvent(linkBase: string, file: string, source: string): EventType {
  const name = path.basename(file, ".java");
  const declaration = /^\s*public\s+((?:(?:abstract|final)\s+)*)class\s+(\w+)\b/m.exec(source);
  if (!declaration || declaration[2] !== name) throw new Error(`Invalid BungeeCord event: ${file}`);
  const header = source.slice(0, declaration.index);
  const annotations = header.split("*/").at(-1) ?? "";
  const comment =
    header
      .match(/\/\*\*[\s\S]*?\*\//g)
      ?.at(-1)
      ?.slice(3, -2) ?? "";
  const summary = comment
    .replace(/^\s*\* ?/gm, "")
    .split(/^\s*@/m)[0]
    .replace(/\{@(?:link|code)\s+([^}]+)\}/g, "$1");
  const $ = load(summary);
  $("p, br, li").before(" ").after(" ");
  const status = /@(?:[\w.]+\.)?(Experimental|Beta|Deprecated)\b/.exec(annotations);
  const href = file.replace(/\.java$/, ".html");
  return {
    name,
    source: "bungee",
    href,
    link: linkBase + href,
    description: { en: "", ja: "" },
    javadoc: $.text().replace(/\s+/g, " ").trim(),
    abstract: declaration[1].includes("abstract") || undefined,
    deprecate: status ? `@${status[1]}` : undefined,
  };
}

// GitHub releases include the sources, but the Maven Javadoc snapshot can lag behind.
export async function loadBungeeEvents(tag: string, directory: string, linkBase: string) {
  const { stream } = await fetchStream(
    `https://codeload.github.com/SpigotMC/BungeeCord/tar.gz/refs/tags/${tag}`,
  );
  await tgz.uncompress(await buffer(stream), directory);
  const events: Record<string, EventType> = {};
  for await (const entry of glob(`*/${javaRoot}/net/md_5/bungee/api/**/*Event.java`, {
    cwd: directory,
  })) {
    const file = entry.split(path.sep).join("/").split(`/${javaRoot}/`)[1];
    const event = parseBungeeEvent(
      linkBase,
      file,
      await readFile(path.join(directory, entry), "utf8"),
    );
    events[event.name + event.source] = event;
  }
  if (!events.Eventbungee || Object.keys(events).length < 2) {
    throw new Error(`Missing BungeeCord event sources for ${tag}`);
  }
  return events;
}
