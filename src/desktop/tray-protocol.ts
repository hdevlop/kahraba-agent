import type { TrayStatus } from './icons.js';

/** The main thread to the tray thread. */
export type ToTray =
  | { type: 'status'; status: TrayStatus; tip: string }
  | { type: 'balloon'; title: string; text: string }
  /** Bring the window titled `title` forward, or answer 'need-launch' when there is none. */
  | { type: 'show'; title: string }
  /** A window titled `title` was just launched: find it, place it, watch it. */
  | { type: 'watch'; title: string }
  | { type: 'close-window' }
  | { type: 'quit' };

/** The tray thread to the main thread. */
export type FromTray =
  | { type: 'ready' }
  | { type: 'open' }
  /** Open KahrabaLab, from the menu. */
  | { type: 'open-lab' }
  | { type: 'quit' }
  | { type: 'need-launch' }
  /** shown: found and placed; tray: minimized, so closed to the tray; closed: gone; lost: never appeared. */
  | { type: 'window'; state: 'shown' | 'tray' | 'closed' | 'lost' }
  | { type: 'error'; message: string }
  /** The icon is gone, after 'quit'. */
  | { type: 'stopped' };
