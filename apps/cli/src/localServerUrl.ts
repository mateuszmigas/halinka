import { rm } from "node:fs/promises";
import { join } from "node:path";

import { readTextFile, replaceFile } from "@halinka/utils/fs";
import { halinkaHome } from "@halinka/utils/halinkaHome";

export const defaultPort = 7070;

const urlPath = () => join(halinkaHome(), "server.json");

const parseFile = (text: string) => {
  try {
    const { url, isEmbedded } = JSON.parse(text) as { url?: unknown; isEmbedded?: unknown };
    return typeof url === "string" ? { url, isEmbedded: isEmbedded === true } : undefined;
  } catch {
    return undefined;
  }
};

// `isEmbedded`: `halinka run` started the server for its run.
export const readLocalServer = async () => {
  const text = await readTextFile(urlPath());
  if (text === undefined) return { url: `http://127.0.0.1:${defaultPort}`, isEmbedded: false };
  const server = parseFile(text);
  if (server === undefined) throw new Error(`${urlPath()} has no server URL. Remove the file.`);
  return server;
};

export const readLocalServerUrl = async () => (await readLocalServer()).url;

export const serverHeldReason = () =>
  `Another Halinka process runs the server of ${halinkaHome()}. Stop it first.`;

export const localServerPort = (url: string) => Number(new URL(url).port) || defaultPort;

export const writeLocalServer = (url: string, isEmbedded: boolean) =>
  replaceFile(urlPath(), JSON.stringify({ url, isEmbedded }));

export const deleteLocalServerUrl = () => rm(urlPath(), { force: true });
