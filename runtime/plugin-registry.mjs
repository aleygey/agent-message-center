import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { validatePluginManifest } from "../packages/plugin-sdk/index.mjs";

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../plugins");

export async function loadPluginRegistry(root = DEFAULT_ROOT) {
  const manifests = [];
  for (const category of ["adapters", "connectors"]) {
    const categoryPath = path.join(root, category);
    let entries = [];
    try {
      entries = await readdir(categoryPath, { withFileTypes: true });
    } catch (error) {
      if (error?.code === "ENOENT") continue;
      throw error;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const manifestPath = path.join(categoryPath, entry.name, "plugin.json");
      const raw = JSON.parse(await readFile(manifestPath, "utf8"));
      const manifest = validatePluginManifest(raw);
      const resolvedEntry = manifest.entry.startsWith("builtin:")
        ? manifest.entry
        : path.resolve(path.dirname(manifestPath), manifest.entry);
      manifests.push({ ...manifest, manifestPath, resolvedEntry });
    }
  }
  return new PluginRegistry(manifests);
}

export class PluginRegistry {
  constructor(plugins = []) {
    this.plugins = [...plugins];
    this.byId = new Map(this.plugins.map((plugin) => [plugin.id, plugin]));
    this.byPlatform = new Map(
      this.plugins
        .filter((plugin) => plugin.type === "adapter" && plugin.platform)
        .map((plugin) => [plugin.platform, plugin]),
    );
  }

  list({ type } = {}) {
    return this.plugins.filter((plugin) => !type || plugin.type === type);
  }

  get(id) {
    return this.byId.get(id) || null;
  }

  adapterForPlatform(platform) {
    return this.byPlatform.get(platform) || null;
  }
}
