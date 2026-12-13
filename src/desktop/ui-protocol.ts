/** What the desktop window and the agent say over the window's control socket. */
import type { ActivityEntry, SessionView } from '../agent.js';
import type { Settings } from '../config.js';
import type { ScannedNetwork } from '../protocol.js';

export type { ActivityEntry, ListenerView, SerialView, SessionView } from '../agent.js';
export type { Settings } from '../config.js';

export interface UiState {
  readonly version: string;
  readonly port: number;
  readonly sessions: readonly SessionView[];
  readonly activity: readonly ActivityEntry[];
  /** Client ids on the MQTT broker (boards, programs). */
  readonly mqttClients: readonly string[];
  /** Pages allowed without pairing. */
  readonly approved: readonly string[];
  readonly settings: Settings;
  readonly wifi: { readonly networks: readonly ScannedNetwork[]; readonly scanning: boolean; readonly error?: string };
  /** Running from the installed copy (Start with Windows needs it). */
  readonly installed: boolean;
  /** A newer release, once found: offered, downloading, or failed (then offered again). */
  readonly update?: {
    readonly version: string;
    readonly state: 'available' | 'downloading' | 'failed';
    readonly error?: string;
  };
}

export type UiCommand =
  | { cmd: 'approve'; session: number }
  | { cmd: 'deny'; session: number }
  | { cmd: 'revoke'; origin: string }
  | { cmd: 'rescan' }
  /** Open KahrabaLab in its fast window. */
  | { cmd: 'open-lab' }
  /** Download the newer release and install it. */
  | { cmd: 'update' }
  | { cmd: 'setting'; key: keyof Settings; value: boolean }
  /** Close the window to the tray. */
  | { cmd: 'hide' }
  | { cmd: 'quit' };
