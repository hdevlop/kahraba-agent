import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { COMMAND, LEGACY_NAME } from './brand.js';

export const CONFIG_PATH = join(homedir(), `.${COMMAND}`, 'config.json');
/** Where espagent, the agent's former name, kept the same file. */
export const LEGACY_CONFIG_PATH = join(homedir(), `.${LEGACY_NAME}`, 'config.json');

/**
 * Starts from espagent's allowed pages and settings, the first time, so a page paired with it
 * stays paired. Returns whether it copied them.
 */
export function adoptLegacyConfig(path = CONFIG_PATH, legacy = LEGACY_CONFIG_PATH): boolean {
  if (existsSync(path) || !existsSync(legacy)) return false;
  try {
    mkdirSync(dirname(path), { recursive: true });
    copyFileSync(legacy, path);
    return true;
  } catch {
    // Unreadable: pages pair again.
    return false;
  }
}

/** What the desktop app's Settings change. */
export interface Settings {
  startWithWindows: boolean;
  /** Pages may open ESP pages to phones and other computers on the network. */
  allowLan: boolean;
  /** Sketches may reach this computer's 127.0.0.1. */
  allowLoopback: boolean;
  /** Pages may open this computer's COM ports. */
  allowSerial: boolean;
  /** Run the MQTT broker sketches reach at broker.kahraba:1883. */
  allowMqtt: boolean;
}

export const DEFAULT_SETTINGS: Settings = { startWithWindows: false, allowLan: true, allowLoopback: false, allowSerial: true, allowMqtt: true };

interface ConfigFile {
  /** Web origins allowed to use the agent, e.g. "https://example.com". */
  origins: string[];
  settings: Settings;
}

/** "https://Example.com/app/" -> "https://example.com"; undefined when not a web origin. */
export function normalizeOrigin(text: string): string | undefined {
  try {
    const url = new URL(text);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
    return url.origin;
  } catch {
    return undefined;
  }
}

/** The pages approved to use the agent, kept in a JSON file. */
export class ConfigStore {
  private data: ConfigFile = { origins: [], settings: { ...DEFAULT_SETTINGS } };
  /** The file's modification time when last read, to notice other writers (the CLI). */
  private readAt = -1;

  /** No path: kept in memory only (tests). */
  constructor(private readonly path?: string) {
    this.refresh();
  }

  /** Reads the file again when something else changed it. */
  private refresh(): void {
    if (!this.path) return;
    let mtime: number;
    try {
      mtime = statSync(this.path).mtimeMs;
    } catch {
      return;
    }
    if (mtime === this.readAt) return;
    this.readAt = mtime;
    const data: ConfigFile = { origins: [], settings: { ...DEFAULT_SETTINGS } };
    try {
      const parsed = JSON.parse(readFileSync(this.path, 'utf8')) as Partial<ConfigFile>;
      if (Array.isArray(parsed.origins)) data.origins = parsed.origins.filter((o) => typeof o === 'string');
      for (const key of Object.keys(DEFAULT_SETTINGS) as (keyof Settings)[]) {
        const value = parsed.settings?.[key];
        if (typeof value === 'boolean') data.settings[key] = value;
      }
    } catch {
      // Unreadable: start empty.
    }
    this.data = data;
  }

  settings(): Readonly<Settings> {
    this.refresh();
    return this.data.settings;
  }

  setSetting(key: keyof Settings, value: boolean): void {
    this.refresh();
    this.data.settings[key] = value;
    this.save();
  }

  origins(): readonly string[] {
    this.refresh();
    return this.data.origins;
  }

  isApproved(origin: string): boolean {
    return this.origins().includes(origin);
  }

  approve(origin: string): void {
    if (this.isApproved(origin)) return;
    this.data.origins.push(origin);
    this.save();
  }

  /** Returns whether it was there. */
  revoke(origin: string): boolean {
    this.refresh();
    const before = this.data.origins.length;
    this.data.origins = this.data.origins.filter((o) => o !== origin);
    if (this.data.origins.length === before) return false;
    this.save();
    return true;
  }

  private save(): void {
    if (!this.path) return;
    mkdirSync(dirname(this.path), { recursive: true });
    const temporary = `${this.path}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(this.data, null, 2)}\n`);
    renameSync(temporary, this.path);
    this.readAt = statSync(this.path).mtimeMs;
  }
}
